import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { createElement, isValidElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../src/shared/ipc';
import {
  setShortcutOverrides
} from '../../src/renderer/src/features/shortcuts/effectiveShortcuts';
import type { AppState } from '../../src/shared/ipc';
import type { consumeVaultNewNoteRequestOnce as consumeVaultNewNoteRequestOnceFn } from '../../src/renderer/src/modules/VaultNotesModule';

const mocks = vi.hoisted(() => {
  const startWebDistill = vi.fn(async () => ({ ok: true }));
  const stopWebDistill = vi.fn(async () => ({ ok: true }));
  const pushToast = vi.fn();
  const shortcutListeners = new Set<(payload: { commandId: string; source?: string }) => void>();
  const uiListeners = new Set<(cmd: unknown) => void>();
  const deskState = {
    state: {
      course: { url: 'https://www.bilibili.com/video/BV1test', title: '课程', loading: false, failed: null },
      browserNav: { playbackRate: 1, zoomFactor: 1 },
      playback: { found: true, currentTime: 10, duration: 100, paused: false, playbackRate: 1 },
      settingsSummary: { shortcuts: {}, hiddenModules: [], brandLogo: 'fox' },
      autoCapture: { active: false },
      vaultPath: '/tmp/vault',
      notes: []
    } as unknown as AppState,
    cardsState: { cards: [], currentCardId: null, expandedIds: [] },
    distillTransition: null,
    startWebDistill,
    stopWebDistill,
    pushToast,
    urlEditorOpen: false,
    setUrlEditorOpen: vi.fn(),
    setCourseBounds: vi.fn(),
    openCourse: vi.fn(async () => true),
    openCourseAt: vi.fn(async () => ({ ok: true, status: 'opened' })),
    reloadCourse: vi.fn(),
    startSelection: vi.fn(),
    requestAudioGrab: vi.fn(async () => true),
    runWebOp: vi.fn(async () => ({ ok: true })),
    adjustZoom: vi.fn(async () => ({ uiZoomFactor: 1, courseZoomFactor: 1 })),
    openModuleWindow: vi.fn(async () => ({ ok: true })),
    onShortcutTriggered: (cb: (payload: { commandId: string; source?: string }) => void) => {
      shortcutListeners.add(cb);
      return () => shortcutListeners.delete(cb);
    },
    onUiCommand: (cb: (cmd: unknown) => void) => {
      uiListeners.add(cb);
      return () => uiListeners.delete(cb);
    }
  };
  return { deskState, startWebDistill, stopWebDistill, pushToast, shortcutListeners, uiListeners };
});

vi.mock('../../src/renderer/src/features/studyDesk/useStudyDesk', () => ({
  useStudyDesk: () => mocks.deskState,
  createCourseOpenFlow: () => ({ open: async () => ({ ok: true, status: 'opened' }) }),
  isLegacyCourseOpenHandled: () => true,
  updateHiddenModuleIntent: vi.fn(),
  VAULT_SWITCH_BLOCK_MESSAGE: 'blocked'
}));

vi.mock('../../src/renderer/src/features/audio/useCourseAudio', () => ({
  useCourseAudio: () => undefined
}));

vi.mock('../../src/renderer/src/modules/vault/useVaultWorkspaceHost', () => ({
  useVaultWorkspaceHost: () => ({
    state: { tabs: [], activeTabId: null },
    flushAll: async () => true,
    hasPending: () => false,
    openDocument: async () => undefined,
    saveTab: async () => true,
    closeTab: async () => undefined,
    dispatch: () => undefined,
    documents: {},
    saveStatus: {}
  })
}));

vi.mock('../../src/renderer/src/modules/VaultNotesModule', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown> & { consumeVaultNewNoteRequestOnce: typeof consumeVaultNewNoteRequestOnceFn };
  const ReactMod = await import('react');
  function VaultStub(props: {
    active?: boolean;
    newNoteRequest?: { nonce: number } | null;
    onConsumeNewNoteRequest?: () => void;
  }) {
    const lastNonce = ReactMod.useRef<number | null>(null);
    ReactMod.useEffect(() => {
      if (!props.active) return undefined;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        if (event.metaKey && event.key.toLowerCase() === 'n' && !event.altKey && !event.shiftKey) {
          event.preventDefault();
          (window as unknown as { __testCreateNote?: () => void }).__testCreateNote?.();
        }
      };
      window.addEventListener('keydown', onKeyDown as (ev: Event) => void);
      return () => window.removeEventListener('keydown', onKeyDown as (ev: Event) => void);
    }, [props.active]);
    ReactMod.useEffect(() => {
      if (!props.active || !props.newNoteRequest) return;
      if (lastNonce.current === props.newNoteRequest.nonce) return;
      const result = actual.consumeVaultNewNoteRequestOnce(
        props.newNoteRequest,
        { active: Boolean(props.active), flashcardsOpen: false, lastConsumedNonce: lastNonce.current },
        {
          onConsumed: () => props.onConsumeNewNoteRequest?.(),
          onCreate: () => {
            const createFn = (window as unknown as { __testCreateNote?: () => void }).__testCreateNote;
            createFn?.();
          }
        }
      );
      lastNonce.current = result.lastConsumedNonce;
    }, [props.active, props.newNoteRequest, props.onConsumeNewNoteRequest]);
    return createElement('div', {
      'data-testid': 'stub-vault',
      'data-active': String(Boolean(props.active)),
      'data-pending': String(props.newNoteRequest?.nonce ?? 0)
    });
  }
  return { ...actual, VaultNotesModule: VaultStub };
});

vi.mock('../../src/renderer/src/modules/VideoCourseModule', () => {
  const ReactMod = React;
  function VideoStub(props: {
    focusAddressNonce?: number;
    onConsumeFocusAddress?: () => void;
  }) {
    ReactMod.useEffect(() => {
      if (!props.focusAddressNonce) return;
      const input = document.getElementById?.('fake-address-input');
      input?.focus?.();
      props.onConsumeFocusAddress?.();
    }, [props.focusAddressNonce, props.onConsumeFocusAddress]);
    return createElement('input', { id: 'fake-address-input', 'data-testid': 'stub-address' });
  }
  return { VideoCourseModule: VideoStub };
});

vi.mock('../../src/renderer/src/modules/HomeModule', () => ({
  HomeModule: () => createElement('div', { 'data-testid': 'stub-home' })
}));
vi.mock('../../src/renderer/src/modules/DistillQueueModule', () => ({
  DistillQueueModule: () => createElement('div', { 'data-testid': 'stub-tasks' })
}));
vi.mock('../../src/renderer/src/modules/PdfPptModule', () => ({
  PdfPptModule: () => createElement('div', { 'data-testid': 'stub-pdf' })
}));
vi.mock('../../src/renderer/src/modules/PracticeModuleHost', () => ({
  PracticeModuleHost: () => createElement('div', { 'data-testid': 'stub-practice' })
}));
vi.mock('../../src/renderer/src/modules/SettingsModule', () => ({
  SettingsModule: () => createElement('div', { 'data-testid': 'stub-settings' })
}));
vi.mock('../../src/renderer/src/ui/NotesPanel', () => ({
  NotesPanel: () => createElement('div', { 'data-testid': 'stub-notes' })
}));
vi.mock('../../src/renderer/src/ui/CommandPalette', () => ({
  CommandPalette: (props: { open?: boolean }) =>
    props.open ? createElement('div', { 'aria-modal': 'true', 'data-testid': 'stub-palette' }) : null
}));
vi.mock('../../src/renderer/src/ui/ShortcutHelpModal', () => ({
  ShortcutHelpModal: (props: { open?: boolean }) =>
    props.open ? createElement('div', { 'aria-modal': 'true', 'data-testid': 'shortcut-help-modal' }) : null
}));
vi.mock('../../src/renderer/src/ui/DistillStrategyModal', () => ({
  DistillStrategyModal: (props: { open?: boolean }) =>
    props.open ? createElement('div', { 'aria-modal': 'true', 'data-testid': 'stub-strategy-modal' }) : null
}));
vi.mock('../../src/renderer/src/ui/SidebarNav', () => ({
  SidebarNav: () => createElement('nav', null)
}));
vi.mock('../../src/renderer/src/ui/TopBar', () => ({
  TopBar: () => createElement('header', null)
}));
vi.mock('../../src/renderer/src/ui/ToastStack', () => ({
  ToastStack: () => createElement('div', null)
}));
vi.mock('../../src/renderer/src/ui/ZoomHud', () => ({
  ZoomHud: () => createElement('div', null)
}));
vi.mock('../../src/renderer/src/ui/BrandLogo', () => ({
  BrandLogo: () => createElement('span', null)
}));
vi.mock('../../src/renderer/src/modules/ModuleErrorBoundary', () => ({
  ModuleErrorBoundary: (props: { children?: unknown }) => props.children ?? null
}));

import { WorkbenchPage } from '../../src/renderer/src/pages/WorkbenchPage';

type HostNode = {
  type: string;
  props: Record<string, unknown>;
  children: ExpandedNode[];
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

function mountComponent<P>(Component: unknown, initialProps: P) {
  const currentProps = initialProps;
  let instancesByKey = new Map<string, Instance>();
  let nextInstances = new Map<string, Instance>();
  let cachedTree: ExpandedNode[] = [];
  let flushing = false;
  let needsPass = false;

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
        if (!('deps' in slot) || !depsEqual(slot.deps, deps)) inst.pending.push({ idx, create, deps });
      },
      useLayoutEffect(create: () => unknown, deps?: unknown[]) {
        dispatcher.useEffect(create, deps);
      },
      useImperativeHandle(refObj: unknown, create: () => unknown) {
        const handle = create();
        if (refObj && typeof refObj === 'object' && 'current' in refObj) (refObj as { current: unknown }).current = handle;
        else if (typeof refObj === 'function') (refObj as (v: unknown) => void)(handle);
      },
      useId: () => 'test-id',
      useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot()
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
    else if (typeof ref === 'object' && ref !== null && 'current' in ref) (ref as { current: unknown }).current = el;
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
    if (typeof elType === 'string') {
      applyRef(elRef, { focus() {}, select() {}, blur() {} });
      return [{ type: elType, props: rawProps, children: expand(rawProps.children, `${nextPath}.${elType}`) }];
    }
    if (typeof elType === 'object' && elType !== null && (elType as { $$typeof?: symbol }).$$typeof === MEMO_SYMBOL) {
      const inner = (elType as { type: unknown }).type;
      if (typeof inner === 'function') {
        const fn = inner as (p: Record<string, unknown>) => ReactElement | null;
        const key = `${nextPath}:memo:${fn.name || 'fn'}`;
        let inst = instancesByKey.get(key);
        if (!inst || inst.fn !== fn) inst = { fn, props: rawProps, slots: [], cursor: 0, pending: [] };
        else inst.props = rawProps;
        nextInstances.set(key, inst);
        return expand(runInstance(inst), key);
      }
    }
    if (typeof elType === 'function') {
      const fn = elType as (p: Record<string, unknown>) => ReactElement | null;
      const key = `${nextPath}:${fn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== fn) inst = { fn, props: rawProps, slots: [], cursor: 0, pending: [] };
      else inst.props = rawProps;
      nextInstances.set(key, inst);
      return expand(runInstance(inst), key);
    }
    if (typeof elType === 'object' && elType !== null && (elType as { $$typeof?: symbol }).$$typeof === FORWARD_REF_SYMBOL) {
      const renderFn = (elType as { render: (p: Record<string, unknown>, ref?: unknown) => ReactElement | null }).render;
      const key = `${nextPath}:fwd:${renderFn.name || 'fn'}`;
      let inst = instancesByKey.get(key);
      if (!inst || inst.fn !== renderFn) inst = { fn: renderFn, props: rawProps, ref: elRef, slots: [], cursor: 0, pending: [] };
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
    cachedTree = expand(createElement(Component as React.ComponentType<P>, currentProps as P & Record<string, unknown>), 'root');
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
    instancesByKey = nextInstances;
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
      } while (needsPass && guard < 80);
      if (guard >= 80) throw new Error('Component did not settle');
    } finally {
      flushing = false;
    }
  }

  flush();
  return {
    root: () => cachedTree,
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

function findByTestId(nodes: ExpandedNode[], testId: string): HostNode | undefined {
  return findAll(nodes, (n) => n.props['data-testid'] === testId)[0];
}

const winListeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
const modalPresence = { present: false };

vi.mock('../../src/renderer/src/features/studyDesk/modalOverlayPresence', () => ({
  hasVisibleModalOverlay: () => modalPresence.present
}));

function fireWindowKey(init: Record<string, unknown>): void {
  const ev: Record<string, unknown> = {
    key: '',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    target: null,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {},
    ...init
  };
  for (const fn of Array.from(winListeners.get('keydown') ?? [])) fn(ev);
}

beforeEach(() => {
  modalPresence.present = false;
  winListeners.clear();
  mocks.startWebDistill.mockClear();
  mocks.stopWebDistill.mockClear();
  mocks.pushToast.mockClear();
  mocks.deskState.urlEditorOpen = false;
  setShortcutOverrides({});

  const localStore = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => localStore.get(k) ?? null,
    setItem: (k: string, v: string) => void localStore.set(k, String(v)),
    removeItem: (k: string) => void localStore.delete(k)
  };
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { search: '' },
    localStorage,
    sessionStorage: localStorage,
    setTimeout: ((fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((id: number) => globalThis.clearTimeout(id)) as typeof clearTimeout,
    setInterval: ((fn: () => void, ms?: number) => globalThis.setInterval(fn, ms)) as typeof setInterval,
    clearInterval: ((id: number) => globalThis.clearInterval(id)) as typeof clearInterval,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: { type: string }) => {
      for (const fn of Array.from(winListeners.get(ev.type) ?? [])) fn(ev as unknown as Record<string, unknown>);
      return true;
    },
    studydesk: {
      platform: 'darwin',
      onShortcutTriggered: mocks.deskState.onShortcutTriggered,
      onUiCommand: mocks.deskState.onUiCommand,
      setCourseBounds: () => {},
      setShortcutCaptureActive: async () => undefined
    }
  };
  const doc = {
    documentElement: { dataset: { platform: 'darwin' }, style: {}, classList: { add() {}, remove() {} }, inert: false },
    body: { style: {} },
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    hasFocus: () => true,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => true
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('Element', class {});
  vi.stubGlobal('CustomEvent', class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  });
  vi.stubGlobal('MutationObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Wave 1A · WorkbenchPage A03/A05/A09 集成行为', () => {
  it('A03 DOM: opens shortcut help, Mod+Shift+D does not toggle distill (neither DOM nor native forward)', async () => {
    const h = mountComponent(WorkbenchPage, {});
    try {
      fireWindowKey({ key: '2', metaKey: true });
      h.flush();

      fireWindowKey({ key: '/', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'shortcut-help-modal')).toBeDefined();

      fireWindowKey({ key: 'D', metaKey: true, shiftKey: true });
      h.flush();
      expect(mocks.startWebDistill).not.toHaveBeenCalled();
      expect(mocks.stopWebDistill).not.toHaveBeenCalled();

      for (const listener of Array.from(mocks.shortcutListeners)) {
        listener({ commandId: 'workbench.toggleBackgroundDistill', source: 'web-contents-view' });
      }
      h.flush();
      for (const listener of Array.from(mocks.shortcutListeners)) {
        listener({ commandId: 'workbench.toggleBackgroundDistill', source: 'menu' });
      }
      h.flush();
      expect(mocks.startWebDistill).not.toHaveBeenCalled();
      expect(mocks.stopWebDistill).not.toHaveBeenCalled();

      fireWindowKey({ key: '/', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'shortcut-help-modal')).toBeUndefined();
      for (const listener of Array.from(mocks.shortcutListeners)) {
        listener({ commandId: 'workbench.toggleBackgroundDistill', source: 'web-contents-view' });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.startWebDistill).toHaveBeenCalledTimes(1);
    } finally {
      h.unmount();
    }
  });

  it('A03 DOM overlay: child modal (aria-modal / distills overlay) blocks Mod+Shift+D even without MutationObserver tick', () => {
    const h = mountComponent(WorkbenchPage, {});
    try {
      fireWindowKey({ key: '2', metaKey: true });
      h.flush();
      modalPresence.present = true;
      fireWindowKey({ key: 'D', metaKey: true, shiftKey: true });
      for (const listener of Array.from(mocks.shortcutListeners)) {
        listener({ commandId: 'workbench.toggleBackgroundDistill', source: 'menu' });
      }
      expect(mocks.startWebDistill).not.toHaveBeenCalled();
      modalPresence.present = false;
    } finally {
      h.unmount();
    }
  });

  it('A05 Mod+N from home creates exactly one note after switching to active Vault; Mod+N inside Vault creates one; never double-fires', () => {
    let createdCount = 0;
    (window as unknown as { __testCreateNote?: () => void }).__testCreateNote = () => {
      createdCount += 1;
    };
    const h = mountComponent(WorkbenchPage, {});
    try {
      expect(findByTestId(h.root(), 'stub-vault')?.props['data-active']).toBe('false');

      fireWindowKey({ key: 'n', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'stub-vault')?.props['data-active']).toBe('true');
      expect(createdCount).toBe(1);
      expect(findByTestId(h.root(), 'stub-vault')?.props['data-pending']).toBe('0');

      fireWindowKey({ key: 'n', metaKey: true });
      h.flush();
      expect(createdCount).toBe(2);

      for (const listener of Array.from(mocks.shortcutListeners)) {
        listener({ commandId: 'notes.newNote', source: 'main-window' });
      }
      h.flush();
      expect(createdCount).toBe(3);
    } finally {
      h.unmount();
    }
  });

  it('A09 Mod+L request is consumed to zero by parent so switching away/back does not refocus address bar', () => {
    const h = mountComponent(WorkbenchPage, {});
    const focusSpyFn = vi.fn();
    const getElementByIdSpy = vi.spyOn(document, 'getElementById').mockReturnValue({
      focus: focusSpyFn,
      select: vi.fn()
    } as unknown as HTMLElement);
    try {
      fireWindowKey({ key: '2', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'stub-address')).toBeDefined();

      fireWindowKey({ key: 'l', metaKey: true });
      h.flush();
      expect(focusSpyFn).toHaveBeenCalledTimes(1);

      fireWindowKey({ key: '3', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'stub-address')).toBeUndefined();
      fireWindowKey({ key: '2', metaKey: true });
      h.flush();
      expect(findByTestId(h.root(), 'stub-address')).toBeDefined();
      expect(focusSpyFn).toHaveBeenCalledTimes(1);
    } finally {
      getElementByIdSpy.mockRestore();
      h.unmount();
    }
  });
});

describe('Wave 1A · 主进程 executeShortcutDispatchForMain 统一执行入口', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-wave1a-main-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks modal-sensitive main actions while modal is open, allows them normally otherwise', async () => {
    vi.resetModules();
    vi.doMock('electron', () => {
      const noop = () => undefined;
      const app = {
        getAppPath: () => process.cwd(),
        getPath: () => tmpDir,
        setPath: noop,
        setName: noop,
        commandLine: { appendSwitch: noop },
        requestSingleInstanceLock: () => true,
        whenReady: () => new Promise(() => undefined),
        on: noop,
        quit: noop,
        exit: noop
      };
      class FakeBrowserWindow {}
      class FakeWebContents { static fromFrame = () => undefined; }
      return {
        app,
        BrowserWindow: FakeBrowserWindow,
        WebContents: FakeWebContents,
        webContents: new FakeWebContents(),
        Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
        WebContentsView: class {},
        dialog: {},
        ipcMain: { handle: noop, on: noop },
        nativeTheme: {},
        session: { defaultSession: {}, fromPartition: () => ({}) },
        protocol: { registerSchemesAsPrivileged: noop, handle: noop },
        clipboard: {},
        shell: {},
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) }
      };
    });
    const main = await import('../../src/main/main');
    const sent: Array<{ channel: string; payload?: unknown }> = [];
    const setMuted = vi.fn(() => true);
    const beginSelection = vi.fn();
    const requestAudioGrab = vi.fn();
    const deps = {
      setOutputMuted: setMuted,
      isOutputMuted: () => false,
      beginSelection,
      requestAudioGrab,
      sendToMainUi: (channel: string, payload?: unknown) => sent.push({ channel, payload })
    };
    const distillCmd = {
      commandId: 'workbench.toggleBackgroundDistill' as const,
      action: { kind: 'ui-command' as const, commandId: 'workbench.toggleBackgroundDistill' as const }
    };

    main.setShortcutModalOpenForMain(true);
    main.executeShortcutDispatchForMain(distillCmd, undefined, { ...deps, source: 'menu' });
    expect(sent).toEqual([]);

    main.executeShortcutDispatchForMain(
      { commandId: 'workbench.toggleOutputMute', action: { kind: 'toggle-mute' } },
      undefined,
      deps
    );
    main.executeShortcutDispatchForMain(
      { commandId: 'workbench.captureFrame', action: { kind: 'capture-selection' } },
      undefined,
      deps
    );
    main.executeShortcutDispatchForMain(
      { commandId: 'workbench.grabAudioTranscript', action: { kind: 'audio-grab' } },
      undefined,
      deps
    );
    expect(setMuted).not.toHaveBeenCalled();
    expect(beginSelection).not.toHaveBeenCalled();
    expect(requestAudioGrab).not.toHaveBeenCalled();

    main.setShortcutModalOpenForMain(false);
    main.executeShortcutDispatchForMain(distillCmd, undefined, { ...deps, source: 'menu', activeModule: 'workbench' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.channel).toBe(IPC.ShortcutTriggered);
    expect(sent[0]!.payload).toMatchObject({ commandId: 'workbench.toggleBackgroundDistill', source: 'menu' });
  });
});
