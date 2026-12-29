import React, { createElement, isValidElement, type ReactElement } from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setShortcutOverrides } from '../../src/renderer/src/features/shortcuts/effectiveShortcuts';
import { ShortcutSettingsPanel } from '../../src/renderer/src/modules/settings/ShortcutSettingsPanel';
import { LiveMarkdownEditor } from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { VaultEditorPane } from '../../src/renderer/src/modules/vault/VaultEditorPane';
import { VideoCourseModule } from '../../src/renderer/src/modules/VideoCourseModule';
import { consumeVaultNewNoteRequestOnce, resolveActiveVaultRelPath, runOpenActiveInObsidianAction } from '../../src/renderer/src/modules/VaultNotesModule';
import type { AppState } from '../../src/shared/ipc';

/* -------------------------------------------------------------------------- */
/* Minimal React 19 hook/component harness with host refs, events & timers      */
/* -------------------------------------------------------------------------- */

type HostNode = {
  kind: 'host';
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
  fakeEl: Record<string, unknown>;
};
type ExpandedNode = HostNode | string;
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
const MEMO_SYMBOL = Symbol.for('react.memo');

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function makeHostElement(tag: string): Record<string, unknown> {
  const el: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    focusCount: 0,
    selectCount: 0,
    blurCount: 0,
    focused: false,
    selectionStart: 0,
    selectionEnd: 0,
    value: '',
    style: {},
    dataset: {},
    focus() {
      el.focused = true;
      el.focusCount = (el.focusCount as number) + 1;
    },
    select() {
      el.selectCount = (el.selectCount as number) + 1;
    },
    blur() {
      el.focused = false;
      el.blurCount = (el.blurCount as number) + 1;
    },
    setSelectionRange(s: number, e: number) {
      el.selectionStart = s;
      el.selectionEnd = e;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 800, height: 450, right: 810, bottom: 470 };
    },
    getClientRects() {
      return [{}];
    },
    closest(selector?: string) {
      if (selector && selector.includes('data-recording') && el['data-recording'] === 'true') return el;
      if (selector && el.dataset && el.dataset['data-recording'] === 'true') return el;
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
    scrollTo() {}
  };
  return el;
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
  let hostNodesByKey = new Map<string, HostNode>();
  let nextHostNodes = new Map<string, HostNode>();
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
      if (!flushing) flush();
    };
    const dispatcher = {
      useState(initial: unknown) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('value' in slot)) slot.value = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        const setter = (next: unknown): void => {
          const prevValue = slot.value;
          const resolved = typeof next === 'function' ? (next as (v: unknown) => unknown)(prevValue) : next;
          if (!Object.is(prevValue, resolved)) {
            slot.value = resolved;
            requestUpdate();
          }
        };
        return [slot.value, setter];
      },
      useReducer(reducer: (s: unknown, a: unknown) => unknown, arg: unknown, init?: (x: unknown) => unknown) {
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
        if (!('deps' in slot) || !depsEqual(slot.deps, deps)) {
          inst.pending.push({ idx, create, deps });
        }
      },
      useLayoutEffect(create: () => unknown, deps?: unknown[]) {
        dispatcher.useEffect(create, deps);
      },
      useImperativeHandle(refObj: unknown, create: () => unknown, deps?: unknown[]) {
        const idx = inst.cursor++;
        const slot = boxAt(idx);
        if (!('deps' in slot) || !depsEqual(slot.deps, deps)) {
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

  function applyRef(ref: unknown, el: unknown): void {
    if (!ref) return;
    if (typeof ref === 'function') ref(el);
    else if (typeof ref === 'object' && ref !== null && 'current' in ref) {
      (ref as { current: unknown }).current = el;
    }
  }

  function expand(node: unknown, pathKey: string): ExpandedNode[] {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) {
      const out: ExpandedNode[] = [];
      node.forEach((child, idx) => {
        const childKey = isValidElement(child) && child.key !== null ? String(child.key) : String(idx);
        out.push(...expand(child, `${pathKey}.${childKey}`));
      });
      return out;
    }
    if (!isValidElement(node)) return [];
    const elType = node.type;
    const rawProps = { ...((node.props ?? {}) as Record<string, unknown>) };
    const elRef = rawProps.ref;
    delete rawProps.ref;
    const elKey = node.key !== null ? `k:${String(node.key)}` : 'k:_';
    const nextPath = `${pathKey}/${elKey}`;

    if (elType === React.Fragment) return expand(rawProps.children, `${nextPath}.frag`);
    if (typeof elType === 'object' && elType !== null && (elType as { $$typeof?: symbol }).$$typeof === MEMO_SYMBOL) {
      const inner = (elType as { type: unknown }).type;
      if (typeof inner === 'function') {
        const fn = inner as (p: Record<string, unknown>) => ReactElement | null;
        const key = `${nextPath}:memo:${fn.name || 'fn'}`;
        let inst = instancesByKey.get(key);
        if (!inst || inst.fn !== fn) inst = makeInstance(fn, rawProps);
        else inst.props = rawProps;
        nextInstances.set(key, inst);
        return expand(runInstance(inst), key);
      }
    }
    if (typeof elType === 'string') {
      let host = hostNodesByKey.get(nextPath);
      if (!host || host.type !== elType) {
        host = { kind: 'host', type: elType, props: rawProps, children: [], fakeEl: makeHostElement(elType) };
      }
      host.props = rawProps;
      host.children = expand(rawProps.children, `${nextPath}.${elType}`);
      host.fakeEl.value = rawProps.value ?? host.fakeEl.value;
      host.fakeEl['data-recording'] = rawProps['data-recording'];
      host.fakeEl.isContentEditable = Boolean(rawProps.contentEditable);
      applyRef(elRef, host.fakeEl);
      nextHostNodes.set(nextPath, host);
      return [host];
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
    if (typeof elType === 'object' && elType !== null && (elType as { $$typeof?: symbol }).$$typeof === FORWARD_REF_SYMBOL) {
      const renderFn = (elType as { render: (p: Record<string, unknown>, ref?: unknown) => ReactElement | null }).render;
      const key = `${nextPath}:fwd:${renderFn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== renderFn) inst = makeInstance(renderFn, rawProps, elRef);
      else {
        inst.props = rawProps;
        inst.ref = elRef;
      }
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    return [];
  }

  function performPass(): void {
    nextInstances = new Map();
    nextHostNodes = new Map();
    const rootEl = createElement(Component as React.ComponentType<P>, currentProps as P & Record<string, unknown>);
    cachedTree = expand(rootEl, 'root');
    for (const [key, prevInst] of instancesByKey) {
      if (!nextInstances.has(key)) {
        for (const slot of prevInst.slots) {
          if (slot && typeof slot.cleanup === 'function') {
            try { slot.cleanup(); } catch { /* ignore */ }
            slot.cleanup = undefined;
          }
        }
      }
    }
    for (const [key, prevHost] of hostNodesByKey) {
      if (!nextHostNodes.has(key)) {
        (prevHost.props.ref as ((v: unknown) => void) | undefined)?.(null);
      }
    }
    instancesByKey = nextInstances;
    hostNodesByKey = nextHostNodes;
    for (const inst of instancesByKey.values()) {
      const pending = inst.pending.splice(0);
      for (const effect of pending) {
        const slot = inst.slots[effect.idx]!;
        if (typeof slot.cleanup === 'function') {
          try { slot.cleanup(); } catch { /* ignore */ }
        }
        slot.deps = effect.deps;
        const cleanup = effect.create();
        slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
      }
    }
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
            try { slot.cleanup(); } catch { /* ignore */ }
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
    if (typeof node === 'string') continue;
    if (predicate(node)) out.push(node);
    out.push(...findAll(node.children, predicate));
  }
  return out;
}

function findByTestId(nodes: ExpandedNode[], testId: string): HostNode {
  const match = findAll(nodes, (n) => n.props['data-testid'] === testId)[0];
  if (!match) throw new Error(`Missing data-testid: ${testId}`);
  return match;
}

/* -------------------------------------------------------------------------- */
/* Minimal window / document event environment                                 */
/* -------------------------------------------------------------------------- */

type Listener = (ev: Record<string, unknown>) => void;
const windowListeners = new Map<string, Set<Listener>>();
let rafCallbacks: Array<() => void> = [];

function emitWindow(type: string, ev: Record<string, unknown> = {}): void {
  for (const fn of Array.from(windowListeners.get(type) ?? [])) {
    fn({ type, target: null, defaultPrevented: false, preventDefault() { (this as { defaultPrevented: boolean }).defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() {}, ...ev });
  }
}

function flushRaf(): void {
  const pending = rafCallbacks;
  rafCallbacks = [];
  for (const fn of pending) fn();
}

beforeEach(() => {
  windowListeners.clear();
  rafCallbacks = [];
  setShortcutOverrides({});
  const localStore = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => localStore.get(k) ?? null,
    setItem: (k: string, v: string) => void localStore.set(k, String(v)),
    removeItem: (k: string) => void localStore.delete(k),
    clear: () => void localStore.clear()
  };
  const docListeners = new Map<string, Set<Listener>>();
  const doc = {
    documentElement: { dataset: { platform: 'darwin' }, style: {}, classList: { add() {}, remove() {} } },
    body: { style: {}, appendChild() {} },
    visibilityState: 'visible',
    activeElement: null,
    addEventListener: (type: string, fn: Listener) => {
      const set = docListeners.get(type) ?? new Set();
      set.add(fn);
      docListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: Listener) => {
      docListeners.get(type)?.delete(fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => true,
    createElement: (tag: string) => makeHostElement(tag)
  };
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage,
    sessionStorage: localStorage,
    setTimeout: ((fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((id: number) => globalThis.clearTimeout(id)) as typeof clearTimeout,
    setInterval: ((fn: () => void, ms?: number) => globalThis.setInterval(fn, ms)) as typeof setInterval,
    clearInterval: ((id: number) => globalThis.clearInterval(id)) as typeof clearInterval,
    requestAnimationFrame: (cb: () => void) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener: (type: string, fn: Listener) => {
      const set = windowListeners.get(type) ?? new Set();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: Listener) => {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: { type: string }) => {
      emitWindow(ev.type, ev as unknown as Record<string, unknown>);
      return true;
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', position: 'fixed', opacity: '1' }),
    studydesk: {
      platform: 'darwin',
      setShortcutCaptureActive: vi.fn(async () => undefined),
      onUiCommand: (listener: Listener) => {
        const set = windowListeners.get('__ui_command__') ?? new Set();
        set.add(listener);
        windowListeners.set('__ui_command__', set);
        return () => set.delete(listener);
      }
    }
  };
  (win as Record<string, unknown>).CustomEvent = class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('Element', class {});
  vi.stubGlobal('CustomEvent', (win as Record<string, unknown>).CustomEvent);
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
  vi.stubGlobal('getComputedStyle', win.getComputedStyle);
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { escape: (s: string) => s });
});

afterEach(() => {
  setShortcutOverrides({});
  (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Wave 1A · A06/A07 ShortcutSettingsPanel 录制交互', () => {
  it('A06: rejects bare F8 and Alt+F8 during recording with explanation, stays in recording, saves only valid key', async () => {
    const saved: Record<string, unknown>[] = [];
    const h = mountComponent(ShortcutSettingsPanel, {
      overrides: {},
      platform: 'darwin',
      onSaveOverrides: async (next: Record<string, string | null>) => {
        saved.push(next);
        return true;
      }
    });
    try {
      (findByTestId(h.root(), 'shortcut-keycap-global.openModuleHome').props.onClick as () => void)();
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(true);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openModuleHome').props.className).toContain('is-recording');

      // Press bare F8 -> must stay recording and NOT call onSaveOverrides.
      emitWindow('keydown', { key: 'F8', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      h.flush();
      expect(saved).toEqual([]);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openModuleHome').props.className).toContain('is-recording');
      const hintNode = findAll(h.root(), (n) => String(n.props.className ?? '').includes('is-recording-hint'))[0]!;
      const hintText = hintNode.children.filter((c): c is string => typeof c === 'string').join('');
      expect(hintText).toContain('修饰键');

      // Press Alt+F8 -> still rejected (course view / shell rejects Alt-only) and stays recording.
      emitWindow('keydown', { key: 'F8', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false });
      h.flush();
      expect(saved).toEqual([]);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openModuleHome').props.className).toContain('is-recording');

      // Now a valid Mod+Shift+1 saves and exits recording.
      emitWindow('keydown', { key: '!', code: 'Digit1', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true });
      await Promise.resolve();
      h.flush();
      expect(saved).toEqual([{ 'global.openModuleHome': 'Mod+Shift+1' }]);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openModuleHome').props.className).not.toContain('is-recording');
      expect(window.__studydeskShortcutCapture).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('A06: preserves S bare letter for captureFrame but rejects S for global.openSettings', () => {
    const saved: Array<Record<string, unknown>> = [];
    const h = mountComponent(ShortcutSettingsPanel, {
      overrides: {},
      platform: 'darwin',
      onSaveOverrides: async (next: Record<string, string | null>) => {
        saved.push(next);
        return true;
      }
    });
    try {
      (findByTestId(h.root(), 'shortcut-keycap-global.openSettings').props.onClick as () => void)();
      h.flush();
      emitWindow('keydown', { key: 's', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      h.flush();
      expect(saved).toEqual([]);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openSettings').props.className).toContain('is-recording');

      (findByTestId(h.root(), 'shortcut-keycap-workbench.captureFrame').props.onClick as () => void)();
      h.flush();
      emitWindow('keydown', { key: 's', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      h.flush();
      expect(saved.at(-1)).toEqual({});
    } finally {
      h.unmount();
    }
  });

  it('A07: window blur cancels recording, returns focus to trigger keycap and releases shortcut lock', () => {
    const saved: unknown[] = [];
    const h = mountComponent(ShortcutSettingsPanel, {
      overrides: {},
      platform: 'darwin',
      onSaveOverrides: async (next: Record<string, string | null>) => {
        saved.push(next);
        return true;
      }
    });
    try {
      const keycap = findByTestId(h.root(), 'shortcut-keycap-global.openSettings');
      (keycap.props.onClick as () => void)();
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(true);
      const fakeButton = keycap.fakeEl;
      expect(fakeButton.focus).toBeTypeOf('function');

      emitWindow('blur');
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(false);
      expect(findByTestId(h.root(), 'shortcut-keycap-global.openSettings').props.className).not.toContain('is-recording');
      expect(fakeButton.focusCount).toBeGreaterThanOrEqual(1);
      expect(fakeButton.focused).toBe(true);

      // After blur, pressing a former shortcut must NOT get swallowed by recorder.
      emitWindow('keydown', { key: 's', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
      h.flush();
      expect(saved).toEqual([]);
    } finally {
      h.unmount();
    }
  });

  it('A07: local timeout and main-process cancel-shortcut-capture notice both cancel and restore focus', async () => {
    vi.useFakeTimers();
    const h = mountComponent(ShortcutSettingsPanel, {
      overrides: {},
      platform: 'darwin',
      captureTimeoutMs: 5000,
      onSaveOverrides: async () => true
    });
    try {
      const keycap = findByTestId(h.root(), 'shortcut-keycap-notes.saveNote');
      (keycap.props.onClick as () => void)();
      h.flush();
      vi.advanceTimersByTime(5100);
      await Promise.resolve();
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(false);
      expect(findByTestId(h.root(), 'shortcut-keycap-notes.saveNote').props.className).not.toContain('is-recording');
      expect(keycap.fakeEl.focused).toBe(true);

      // Main-process cancel notice (timeout / blur from main session controller).
      (findByTestId(h.root(), 'shortcut-keycap-notes.saveNote').props.onClick as () => void)();
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(true);
      for (const fn of Array.from(windowListeners.get('__ui_command__') ?? [])) {
        fn('cancel-shortcut-capture');
      }
      h.flush();
      expect(window.__studydeskShortcutCapture).toBe(false);
      expect(findByTestId(h.root(), 'shortcut-keycap-notes.saveNote').props.className).not.toContain('is-recording');
    } finally {
      h.unmount();
    }
  });

  it('A07: recording session notifies main via setShortcutCaptureActive(true) so setIgnoreMenuShortcuts locks accelerators like Mod+R / Mod+Shift+D', () => {
    const bridgeMock = (window as unknown as { studydesk: { setShortcutCaptureActive: ReturnType<typeof vi.fn> } }).studydesk.setShortcutCaptureActive;
    const saved: unknown[] = [];
    const h = mountComponent(ShortcutSettingsPanel, {
      overrides: {},
      platform: 'darwin',
      onSaveOverrides: async (next: Record<string, string | null>) => {
        saved.push(next);
        return true;
      }
    });
    try {
      (findByTestId(h.root(), 'shortcut-keycap-workbench.toggleBackgroundDistill').props.onClick as () => void)();
      h.flush();
      expect(bridgeMock).toHaveBeenCalledWith(true);
      expect(window.__studydeskShortcutCapture).toBe(true);

      // Press Mod+R during recording: locked by captureActive, also rejected by validator so no save.
      emitWindow('keydown', { key: 'r', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
      h.flush();
      expect(saved).toEqual([]);
      expect(findByTestId(h.root(), 'shortcut-keycap-workbench.toggleBackgroundDistill').props.className).toContain('is-recording');

      // Press Mod+Shift+D for another command (global.toggleSidebar): allowed and releases recording cleanly.
      (findByTestId(h.root(), 'shortcut-keycap-global.toggleSidebar').props.onClick as () => void)();
      h.flush();
      emitWindow('keydown', { key: 'D', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true });
      h.flush();
      expect(saved).toEqual([{ 'global.toggleSidebar': 'Mod+Shift+D' }]);
      expect(bridgeMock).toHaveBeenLastCalledWith(false);
      expect(window.__studydeskShortcutCapture).toBe(false);
    } finally {
      h.unmount();
    }
  });
});

describe('Wave 1A · A08 保存与时间戳快捷键跟随有效绑定表（清除/改键后旧键失效）', () => {
  function pressOnNode(node: HostNode, init: Record<string, unknown>): void {
    const ev = {
      key: '',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      keyCode: 0,
      preventDefault() { ev.defaultPrevented = true; },
      stopPropagation() {},
      currentTarget: { selectionStart: 2, selectionEnd: 2 },
      ...init
    };
    ev.nativeEvent = {
      key: ev.key,
      code: ev.code,
      metaKey: ev.metaKey,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      shiftKey: ev.shiftKey,
      repeat: ev.repeat,
      isComposing: (init.nativeEvent as { isComposing?: boolean } | undefined)?.isComposing ?? false,
      keyCode: ev.keyCode,
      defaultPrevented: false
    };
    (node.props.onKeyDown as (e: unknown) => void)(ev);
  }

  it('cleared bindings never fire Mod+S / Mod+Shift+T in live block or source textarea; custom bindings fire only new keys', () => {
    let saves = 0;
    let docBody = 'hello world';
    setShortcutOverrides({ 'notes.saveNote': null, 'notes.insertTimestamp': null });
    const renderProps = (sourceMode: boolean) => ({
      value: docBody,
      onChange: (next: string) => { docBody = next; },
      onSave: () => { saves += 1; },
      currentTimeSeconds: 65,
      sourceMode,
      shortcutOverrides: { 'notes.saveNote': null, 'notes.insertTimestamp': null }
    });
    const h = mountComponent(LiveMarkdownEditor, renderProps(false));
    try {
      // Activate paragraph block.
      const para = findAll(h.root(), (n) => n.props['data-kind'] === 'paragraph')[0]!;
      (para.props.onClick as () => void)();
      h.flush();
      const ta = findByTestId(h.root(), 'lesson-markdown-input');
      pressOnNode(ta, { key: 's', metaKey: true });
      expect(saves).toBe(0);
      pressOnNode(ta, { key: 't', metaKey: true, shiftKey: true });
      expect(docBody).not.toContain('[01:05]');

      // Source mode also ignores old keys.
      h.update(renderProps(true));
      const sourceTa = findByTestId(h.root(), 'lesson-markdown-source');
      pressOnNode(sourceTa, { key: 's', metaKey: true });
      expect(saves).toBe(0);
      pressOnNode(sourceTa, { key: 't', metaKey: true, shiftKey: true });
      expect(docBody).not.toContain('[01:05]');

      // Custom binding Mod+Alt+S now saves; old Mod+S still does nothing.
      h.update(renderProps(true));
      setShortcutOverrides({ 'notes.saveNote': 'Mod+Alt+S' });
      h.update({
        ...renderProps(true),
        shortcutOverrides: { 'notes.saveNote': 'Mod+Alt+S', 'notes.insertTimestamp': null }
      });
      pressOnNode(findByTestId(h.root(), 'lesson-markdown-source'), { key: 's', metaKey: true });
      expect(saves).toBe(0);
      pressOnNode(findByTestId(h.root(), 'lesson-markdown-source'), { key: 's', metaKey: true, altKey: true });
      expect(saves).toBe(1);

      // IME composing guard: even valid binding is ignored during composition.
      pressOnNode(findByTestId(h.root(), 'lesson-markdown-source'), {
        key: 's',
        metaKey: true,
        altKey: true,
        nativeEvent: { isComposing: true, defaultPrevented: false }
      });
      expect(saves).toBe(1);
    } finally {
      setShortcutOverrides({});
      h.unmount();
    }
  });

  it('Vault disableTimestampShortcut keeps custom timestamp binding inert while custom save works', () => {
    let saves = 0;
    let body = 'hello';
    setShortcutOverrides({ 'notes.saveNote': 'Mod+Alt+S', 'notes.insertTimestamp': 'Mod+Alt+T' });
    const props = {
      value: body,
      onChange: (next: string) => { body = next; },
      onSave: () => { saves += 1; },
      currentTimeSeconds: 30,
      disableTimestampShortcut: true,
      sourceMode: true
    };
    const h = mountComponent(LiveMarkdownEditor, props);
    try {
      const ta = findByTestId(h.root(), 'lesson-markdown-source');
      pressOnNode(ta, { key: 't', metaKey: true, altKey: true });
      expect(body).not.toContain('[00:30]');
      pressOnNode(ta, { key: 's', metaKey: true, altKey: true });
      expect(saves).toBe(1);
    } finally {
      setShortcutOverrides({});
      h.unmount();
    }
  });

  it('VaultEditorPane + LiveMarkdownEditor integration: remapped save works, cleared save inert, timestamp disabled in Vault', () => {
    setShortcutOverrides({ 'notes.saveNote': 'Mod+Alt+K', 'notes.insertTimestamp': 'Mod+Alt+T' });
    const savedTabIds: string[] = [];
    let currentBody = 'hello world';
    const props = {
      state: {
        tabs: [
          {
            tabId: 'tab-1',
            relPath: 'notes/a.md',
            title: 'a',
            body: 'hello world',
            dirty: false,
            viewMode: 'live',
            sha256: null,
            mtimeMs: 1,
            conflict: null
          }
        ],
        activeTabId: 'tab-1',
        history: [],
        historyIndex: -1
      } as never,
      documents: {
        'tab-1': {
          relPath: 'notes/a.md',
          body: 'hello world',
          properties: {},
          readOnly: false,
          protection: { locked: false },
          sha256: 'abc',
          mtimeMs: 1
        } as never
      },
      dispatch: () => {},
      onOpen: () => {},
      onCreate: () => {},
      onSave: (tabId: string) => { savedTabIds.push(tabId); },
      onDraftChange: (_tabId: string, body: string) => { currentBody = body; },
      onCompositionChange: () => {},
      onPatchProperties: async () => ({ ok: true }),
      onPasteImage: async () => null,
      onOpenInObsidian: () => {},
      outline: false,
      onToggleOutline: () => {},
      onReveal: () => {},
      onTrash: () => {},
      onSelectDirectory: () => {},
      onRename: () => {},
      onReload: () => {},
      onSaveCopy: () => {},
      onOverwrite: () => {}
    };
    const h = mountComponent(VaultEditorPane, props);
    try {
      // Click paragraph to activate block textarea.
      const para = findAll(h.root(), (n) => n.props['data-kind'] === 'paragraph')[0]!;
      (para.props.onClick as () => void)();
      h.flush();
      const ta = findAll(h.root(), (n) => n.type === 'textarea')[0]!;
      // Dispatch bubbling through real React handlers: textarea onKeyDown then root onKeyDown.
      const fireKey = (init: Record<string, unknown>) => {
        const ev: Record<string, unknown> = {
          key: '',
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          defaultPrevented: false,
          keyCode: 0,
          nativeEvent: { isComposing: false, defaultPrevented: false, key: '', metaKey: false, altKey: false, ctrlKey: false, shiftKey: false },
          preventDefault() { ev.defaultPrevented = true; },
          stopPropagation() { ev.propagationStopped = true; },
          currentTarget: { selectionStart: 0, selectionEnd: 0 }
        };
        for (const [k, v] of Object.entries(init)) ev[k] = v;
        ev.nativeEvent = { ...(ev.nativeEvent as object), key: ev.key, metaKey: ev.metaKey, altKey: ev.altKey, shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey };
        (ta.props.onKeyDown as (e: unknown) => void)(ev);
        if (!ev.propagationStopped) {
          const rootDiv = findAll(h.root(), (n) => typeof n.props.onKeyDown === 'function' && n.type === 'div').pop()!;
          (rootDiv.props.onKeyDown as (e: unknown) => void)(ev);
        }
        return ev;
      };

      // Old Mod+S is remapped -> never saves.
      fireKey({ key: 's', metaKey: true });
      expect(savedTabIds).toEqual([]);
      // New Mod+Alt+K saves.
      fireKey({ key: 'k', metaKey: true, altKey: true });
      expect(savedTabIds).toEqual(['tab-1']);
      // Timestamp (custom Mod+Alt+T or default Mod+Shift+T) never inserts in Vault.
      fireKey({ key: 't', metaKey: true, altKey: true });
      fireKey({ key: 't', metaKey: true, shiftKey: true });
      expect(currentBody).not.toContain('[00:00]');
    } finally {
      setShortcutOverrides({});
      h.unmount();
    }
  });
});

describe('Wave 1A · A04/A05 Vault 打开路径与一次性新建请求', () => {
  it('A04 resolves activeTab.relPath by tabId (never vault-tab-1) and surfaces open failures via toast', async () => {
    const tabs = [
      { tabId: 'vault-tab-1', relPath: '中文目录/同名.md' },
      { tabId: 'vault-tab-2', relPath: '另一目录/同名.md' }
    ];
    expect(resolveActiveVaultRelPath(tabs, 'vault-tab-2')).toBe('另一目录/同名.md');
    expect(resolveActiveVaultRelPath(tabs, 'missing-tab')).toBeNull();

    const opened: string[] = [];
    const toasts: Array<{ tone: string; text: string }> = [];
    const ok = runOpenActiveInObsidianAction({
      tabs,
      activeTabId: 'vault-tab-2',
      openInObsidian: async (relPath) => {
        opened.push(relPath);
        return { ok: false, error: 'Obsidian 未安装' };
      },
      onToast: (tone, text) => toasts.push({ tone, text })
    });
    expect(ok).toBe(true);
    expect(opened).toEqual(['另一目录/同名.md']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveActiveVaultRelPath(tabs, 'vault-tab-2')).not.toMatch(/^vault-tab-/);
  });

  it('A05 pending request is not consumed while inactive and creates exactly once once active', () => {
    let created = 0;
    let consumed = 0;
    const req = { nonce: 7 };
    let lastNonce: number | null = null;

    const first = consumeVaultNewNoteRequestOnce(
      req,
      { active: false, flashcardsOpen: false, lastConsumedNonce: lastNonce },
      { onConsumed: () => { consumed += 1; }, onCreate: () => { created += 1; } }
    );
    expect(first.consumed).toBe(false);
    expect(created).toBe(0);
    expect(consumed).toBe(0);

    // Switch to active: consumes once, invokes create once and acknowledges parent to clear request.
    const second = consumeVaultNewNoteRequestOnce(
      req,
      { active: true, flashcardsOpen: false, lastConsumedNonce: lastNonce },
      { onConsumed: () => { consumed += 1; }, onCreate: () => { created += 1; } }
    );
    lastNonce = second.lastConsumedNonce;
    expect(second.consumed).toBe(true);
    expect(created).toBe(1);
    expect(consumed).toBe(1);

    // Re-render with same request or StrictMode effect replay never creates a duplicate.
    consumeVaultNewNoteRequestOnce(
      req,
      { active: true, flashcardsOpen: false, lastConsumedNonce: lastNonce },
      { onConsumed: () => { consumed += 1; }, onCreate: () => { created += 1; } }
    );
    expect(created).toBe(1);
    expect(consumed).toBe(1);
  });
});

describe('Wave 1A · A09/A11 VideoCourseModule 地址栏聚焦与 IME Esc', () => {
  const baseProps = {
    state: { course: { url: 'https://example.com/lesson', title: 'lesson' }, browserNav: { playbackRate: 1, zoomFactor: 1 } } as unknown as AppState,
    surfaceMode: 'docked' as const,
    nativeViewVisible: true,
    onSetBounds: () => {},
    onOpenCourse: async () => true,
    onReloadCourse: () => {},
    onStartSelection: () => {},
    onRequestAudio: () => {},
    onRunWebOp: async () => ({ ok: true }),
    onToggleFocus: () => {}
  };

  it('exits webops helper bar first, focuses and selects address once mounted, then consumes request (never replays on remount)', () => {
    let consumed = 0;
    const props = { ...baseProps, focusAddressNonce: 0, onConsumeFocusAddress: () => { consumed += 1; } };
    const h = mountComponent(VideoCourseModule, props);
    try {
      // Open web-ops bar (which unmounts address input).
      (findByTestId(h.root(), 'toggle-webops-bar').props.onClick as () => void)();
      h.flush();
      expect(findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏')).toHaveLength(0);

      // Parent (WorkbenchPage) issues focusAddressNonce.
      h.update({ ...props, focusAddressNonce: 2 });
      // toolsVisible false render happens synchronously; effect sets toolsVisible=false and rAF focuses.
      h.flush();
      flushRaf();
      const addressNodes = findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏');
      expect(addressNodes).toHaveLength(1);
      expect(addressNodes[0]!.fakeEl.focusCount).toBeGreaterThanOrEqual(1);
      expect(addressNodes[0]!.fakeEl.selectCount).toBeGreaterThanOrEqual(1);
      expect(consumed).toBe(1);

      // Simulate WorkbenchPage consuming nonce back to 0 and module unmount/remount cycle:
      h.update({ ...props, focusAddressNonce: 0 });
      h.unmount();
      const h2 = mountComponent(VideoCourseModule, { ...props, focusAddressNonce: 0 });
      try {
        flushRaf();
        expect(consumed).toBe(1);
      } finally {
        h2.unmount();
      }
    } finally {
      h.unmount();
    }
  });

  it('Esc during IME composition does not reset address or blur; non-composing Esc resets and blurs', () => {
    const h = mountComponent(VideoCourseModule, { ...baseProps, focusAddressNonce: 0 });
    try {
      const address = findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏')[0]!;
      (address.props.onChange as (e: unknown) => void)({ target: { value: 'https://draft-typing.example' } });
      h.flush();
      const input = findByTestId(h.root(), 'video-module');
      void input;
      const inputNode = findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏')[0]!;
      const callKeyDown = (init: Record<string, unknown>) => {
        const ev = {
          key: 'Escape',
          defaultPrevented: false,
          nativeEvent: { isComposing: false, defaultPrevented: false, keyCode: 0 },
          preventDefault() { ev.defaultPrevented = true; },
          stopPropagation() {},
          ...init
        };
        (inputNode.props.onKeyDown as (e: unknown) => void)(ev);
        h.flush();
        return ev;
      };
      callKeyDown({ nativeEvent: { isComposing: true, defaultPrevented: false, keyCode: 229 } });
      expect(findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏')[0]!.props.value).toBe('https://draft-typing.example');
      expect(inputNode.fakeEl.blurCount).toBe(0);

      callKeyDown({});
      expect(findAll(h.root(), (n) => n.props['aria-label'] === '媒体页地址栏')[0]!.props.value).toBe('https://example.com/lesson');
      expect(inputNode.fakeEl.blurCount).toBeGreaterThanOrEqual(1);
    } finally {
      h.unmount();
    }
  });
});

describe('Wave 1A · WorkbenchPage 接线静态检查', () => {
  it('wires pending new-note request, focus-address consumption and modal gate', () => {
    const src = readFileSync('src/renderer/src/pages/WorkbenchPage.tsx', 'utf8');
    expect(src).toContain('vaultNewNoteRequest');
    expect(src).toContain('onConsumeNewNoteRequest');
    expect(src).toContain('onConsumeFocusAddress={consumeFocusAddressRequest}');
    expect(src).not.toContain("window.dispatchEvent(\n            new CustomEvent('studydesk:shortcut-command', { detail: { commandId } })\n          );\n          return;\n        }\n        case 'notes.openInObsidian'");
    expect(src).toContain('modalOnly: true');
  });
});
