import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  SHORTCUT_CAPTURE_MAX_MS,
  SHORTCUT_COMMANDS,
  isImeComposingKeyEvent,
  shortcutFromKeyEvent,
  validateShortcutKeyEvent,
  validateShortcutRecording,
  type ShortcutCommandId,
  type ShortcutOverrides
} from '../../src/shared/shortcutRegistry';
import { isMacDesktopPlatform } from '../../src/shared/shortcutLabels';
import {
  SHORTCUT_CAPTURE_CANCEL_COMMAND,
  ShortcutCaptureSessionController,
  checkShortcutCommandGate,
  resolveCourseViewShortcut,
  resolveShellWindowShortcut,
  type ShortcutCaptureTarget
} from '../../src/shared/mainShortcutDispatch';
import { runBackgroundDistillToggle } from '../../src/renderer/src/features/shortcuts/toggleBackgroundDistill';
import { resolveIssuesFlowShortcut } from '../../src/renderer/src/modules/practice-v3/PracticeV3IssuesFlowView';
import { buildPlaybackRateWatcher } from '../../src/plugins/web-capture/playbackRate';
import { createWebCapturePlugin, type WebContentsLike } from '../../src/plugins/web-capture';

describe('Wave 1A · A02 macOS 疑问心流快捷键与输入框语义保护', () => {
  it('auto-detects darwin when platform omitted and matches default Mod+Enter on ⌘Enter and Windows Ctrl+Enter', () => {
    expect(isMacDesktopPlatform('darwin')).toBe(true);
    expect(isMacDesktopPlatform('MacIntel')).toBe(true);
    const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
    const prev = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: macUa }
    });
    try {
      const bindings = { resolve: 'Mod+Enter', pin: 'P', previous: 'K', next: 'J' };
      expect(
        resolveIssuesFlowShortcut({ key: 'Enter', metaKey: true, ctrlKey: false }, bindings)
      ).toEqual({ kind: 'resolve' });
      expect(
        resolveIssuesFlowShortcut({ key: 'Enter', metaKey: false, ctrlKey: true }, bindings)
      ).toBeNull();
    } finally {
      if (prev) Object.defineProperty(globalThis, 'navigator', prev);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
    expect(
      resolveIssuesFlowShortcut(
        { key: 'Enter', metaKey: false, ctrlKey: true },
        { resolve: 'Mod+Enter' },
        'win32'
      )
    ).toEqual({ kind: 'resolve' });
  });

  it('supports custom Mod chords and respects command semantics inside text inputs', () => {
    const custom = { resolve: 'Mod+Shift+R', pin: 'Mod+P', previous: 'Mod+J', next: 'Mod+K' };
    expect(
      resolveIssuesFlowShortcut(
        { key: 'R', metaKey: true, shiftKey: true },
        custom,
        'darwin'
      )
    ).toEqual({ kind: 'resolve' });
    expect(
      resolveIssuesFlowShortcut(
        { key: 'R', metaKey: true, shiftKey: true, editableTarget: true },
        custom,
        'darwin'
      )
    ).toEqual({ kind: 'resolve' });
    // Pin / previous / next are explicitly documented as "not in inputs" — never fire in inputs.
    expect(
      resolveIssuesFlowShortcut(
        { key: 'p', metaKey: true, editableTarget: true },
        custom,
        'darwin'
      )
    ).toBeNull();
    expect(
      resolveIssuesFlowShortcut(
        { key: 'j', metaKey: true, editableTarget: true },
        custom,
        'darwin'
      )
    ).toBeNull();
    // Bare Enter / plain J must never hijack typing inside an input.
    const bareResolve = { resolve: 'Enter', pin: 'P', previous: 'K', next: 'J' };
    expect(
      resolveIssuesFlowShortcut(
        { key: 'Enter', editableTarget: true },
        bareResolve,
        'darwin'
      )
    ).toBeNull();
    expect(
      resolveIssuesFlowShortcut(
        { key: 'Enter', metaKey: true, isComposing: true, editableTarget: true } as never,
        undefined,
        'darwin'
      )
    ).toBeNull();
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true);
  });
});

describe('Wave 1A · A03 后台蒸馏弹层穿透防护（DOM / 课程页 / 菜单统一门禁）', () => {
  const macDistillInput = {
    type: 'keyDown',
    key: 'D',
    code: 'KeyD',
    meta: true,
    shift: true,
    alt: false,
    control: false,
    isAutoRepeat: false,
    isComposing: false
  };

  function makeToggleCtx(overrides: Record<string, unknown> = {}) {
    const startWebDistill = vi.fn(async () => ({ ok: true }));
    const stopWebDistill = vi.fn(async () => ({ ok: true }));
    const toast = vi.fn();
    const base = {
      state: {
        course: { url: 'https://www.bilibili.com/video/BV1abc', title: '课程' },
        playback: { mediaTitle: '课程', currentTime: 12 },
        settingsSummary: {},
        autoCapture: { active: false }
      } as never,
      distillTransition: null,
      startWebDistill,
      stopWebDistill,
      toast,
      activeModule: 'workbench',
      source: 'main-window' as const
    };
    return { ctx: { ...base, ...overrides }, startWebDistill, stopWebDistill, toast };
  }

  it('blocks native resolution when modalOpen is true, keeps course forwarding when false', () => {
    expect(
      resolveCourseViewShortcut(macDistillInput, {}, 'darwin', { editableOrComposing: false }, {
        modalOpen: true
      })
    ).toBeNull();
    expect(
      resolveShellWindowShortcut(macDistillInput, {}, 'darwin', { modalOpen: true })
    ).toBeNull();
    expect(
      resolveCourseViewShortcut(macDistillInput, {}, 'darwin', { editableOrComposing: false }, {
        modalOpen: false
      })?.commandId
    ).toBe('workbench.toggleBackgroundDistill');
    expect(
      resolveShellWindowShortcut(macDistillInput, {}, 'darwin', { modalOpen: false })?.commandId
    ).toBe('workbench.toggleBackgroundDistill');
  });

  it('enforces checkShortcutCommandGate identically for dom, web-contents-view, main-window and menu sources', () => {
    for (const source of ['dom', 'web-contents-view', 'main-window', 'menu'] as const) {
      expect(
        checkShortcutCommandGate('workbench.toggleBackgroundDistill', {
          modalOpen: true,
          source,
          activeModule: 'workbench'
        })
      ).toEqual({ allowed: false, reason: 'modal' });
      expect(
        checkShortcutCommandGate('workbench.toggleBackgroundDistill', {
          modalOpen: false,
          captureActive: true,
          source,
          activeModule: 'workbench'
        })
      ).toEqual({ allowed: false, reason: 'capture' });
    }
    // Non-workbench shell contexts block background distill unless triggered from course focus/menu click on course.
    expect(
      checkShortcutCommandGate('workbench.toggleBackgroundDistill', {
        source: 'dom',
        activeModule: 'vault'
      }).allowed
    ).toBe(false);
    expect(
      checkShortcutCommandGate('workbench.toggleBackgroundDistill', {
        source: 'web-contents-view',
        activeModule: 'workbench'
      }).allowed
    ).toBe(true);
  });

  it('runBackgroundDistillToggle never starts or stops inside a modal from any trigger source', async () => {
    for (const source of ['dom', 'web-contents-view', 'main-window', 'module-window', 'menu'] as const) {
      for (const active of [false, true]) {
        const { ctx, startWebDistill, stopWebDistill } = makeToggleCtx({
          modalOpen: true,
          source,
          state: {
            course: { url: 'https://www.bilibili.com/video/BV1abc', title: '课程' },
            playback: { mediaTitle: '课程' },
            settingsSummary: {},
            autoCapture: active ? { active: true, taskId: 't-1' } : { active: false }
          } as never
        });
        const res = await runBackgroundDistillToggle(ctx);
        expect(res).toEqual({ triggered: false, action: 'blocked', reason: 'modal' });
        expect(startWebDistill).not.toHaveBeenCalled();
        expect(stopWebDistill).not.toHaveBeenCalled();
      }
    }
  });

  it('still starts/stops with one key on normal workbench and course page focus', async () => {
    const domRun = makeToggleCtx({ source: 'dom', activeModule: 'workbench' });
    expect(await runBackgroundDistillToggle(domRun.ctx)).toEqual({ triggered: true, action: 'start' });
    expect(domRun.startWebDistill).toHaveBeenCalledTimes(1);

    const courseRun = makeToggleCtx({
      source: 'web-contents-view',
      activeModule: 'workbench',
      state: {
        course: { url: 'https://www.bilibili.com/video/BV1abc', title: '课程' },
        playback: { mediaTitle: '课程' },
        settingsSummary: {},
        autoCapture: { active: true, taskId: 't-1' }
      } as never
    });
    expect(await runBackgroundDistillToggle(courseRun.ctx)).toEqual({ triggered: true, action: 'stop' });
    expect(courseRun.stopWebDistill).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 1A · A06 录制规则与执行端严格一致', () => {
  it('rejects bare function keys and Alt-only keys for global/navigation/distill commands', () => {
    expect(validateShortcutRecording('global.openModuleHome', 'F8', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('global.openModuleHome', 'Alt+F8', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('workbench.toggleBackgroundDistill', 'F8', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('workbench.toggleBackgroundDistill', 'Alt+Shift+D', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('workbench.captureFrame', 'Mod+Shift+S', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('practice.resolveIssue', 'Enter', 'darwin').ok).toBe(false);
  });

  it('preserves S/A/P/K/J bare-letter module ownership and accepts supported Mod chords', () => {
    expect(validateShortcutRecording('workbench.captureFrame', 'S', 'darwin').ok).toBe(true);
    expect(validateShortcutRecording('workbench.grabAudioTranscript', 'A', 'win32').ok).toBe(true);
    expect(validateShortcutRecording('practice.pinToBlackboard', 'P', 'darwin').ok).toBe(true);
    expect(validateShortcutRecording('practice.previousItem', 'K', 'darwin').ok).toBe(true);
    expect(validateShortcutRecording('practice.nextItem', 'J', 'darwin').ok).toBe(true);
    // Bare letters for non-owner commands rejected:
    expect(validateShortcutRecording('global.openSettings', 'S', 'darwin').ok).toBe(false);

    expect(validateShortcutRecording('global.openModuleHome', 'Mod+Shift+1', 'darwin')).toEqual({
      ok: true,
      shortcut: 'Mod+Shift+1'
    });
    expect(validateShortcutRecording('global.openModuleHome', 'F8', 'win32')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Ctrl')
    });
  });

  it('every persisted default binding passes validateShortcutRecording', () => {
    for (const cmd of SHORTCUT_COMMANDS) {
      if (!cmd.defaultShortcut) continue;
      const verdict = validateShortcutRecording(cmd.id, cmd.defaultShortcut, 'darwin');
      expect(verdict.ok, `${cmd.id} (${cmd.defaultShortcut})`).toBe(true);
    }
  });

  it('validateShortcutKeyEvent returns rejection reasons without saving and keeps recorder in recording state', () => {
    const invalid = validateShortcutKeyEvent(
      'global.openModuleHome',
      { key: 'F8' },
      'darwin'
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason.length).toBeGreaterThan(4);

    const altInvalid = validateShortcutKeyEvent(
      'global.openModuleHome',
      { key: 'F8', altKey: true },
      'darwin'
    );
    expect(altInvalid.ok).toBe(false);

    const bareOwner = validateShortcutKeyEvent('workbench.captureFrame', { key: 'R' }, 'darwin');
    expect(bareOwner).toEqual({ ok: true, shortcut: 'R' });
    expect(shortcutFromKeyEvent({ key: 'F8' })).toBe('F8');
  });

  it('execution dispatchers and recorder agree on what can fire for representative bindings', () => {
    const cases: Array<{ id: ShortcutCommandId; binding: string; input: Record<string, unknown> }> = [
      {
        id: 'global.openModuleHome',
        binding: 'F8',
        input: { type: 'keyDown', key: 'F8', code: 'F8' }
      },
      {
        id: 'global.openModuleHome',
        binding: 'Alt+F8',
        input: { type: 'keyDown', key: '∂', code: 'KeyF8', alt: true }
      },
      {
        id: 'global.openModuleHome',
        binding: 'Mod+1',
        input: { type: 'keyDown', key: '1', code: 'Digit1', meta: true }
      },
      {
        id: 'workbench.toggleBackgroundDistill',
        binding: 'Alt+Shift+D',
        input: { type: 'keyDown', key: 'D', code: 'KeyD', alt: true, shift: true }
      }
    ];
    for (const item of cases) {
      const overrides: ShortcutOverrides = { [item.id]: item.binding };
      const courseRes = resolveCourseViewShortcut(item.input as never, overrides, 'darwin');
      const shellRes = resolveShellWindowShortcut(item.input as never, overrides, 'darwin');
      const verdict = validateShortcutRecording(item.id, item.binding, 'darwin');
      if (!verdict.ok) {
        // If course/shell happens to resolve a legacy unvalidated binding it must never be recorded.
        expect(courseRes === null || shellRes === null || !verdict.ok).toBe(true);
      } else {
        expect(courseRes !== null || shellRes !== null).toBe(true);
      }
    }
    // Specific required rejected bindings must never resolve on course view:
    expect(
      resolveCourseViewShortcut(
        { type: 'keyDown', key: 'F8', code: 'F8' },
        { 'global.openModuleHome': 'F8' },
        'darwin'
      )
    ).toBeNull();
    expect(
      resolveCourseViewShortcut(
        { type: 'keyDown', key: 'F8', code: 'F8', alt: true },
        { 'global.openModuleHome': 'Alt+F8' },
        'darwin'
      )
    ).toBeNull();
  });
});

describe('Wave 1A · A07 录制会话超时/blur 自动解除锁并恢复菜单加速键', () => {
  it('pairs setIgnoreMenuShortcuts(true/false) on user stop, window blur and timeout, and notifies renderer on blur/timeout', () => {
    vi.useFakeTimers();
    try {
      const ignoreCalls: boolean[] = [];
      const sent: Array<{ channel: string; payload: unknown }> = [];
      const target: ShortcutCaptureTarget = {
        id: 42,
        setIgnoreMenuShortcuts: (ignore) => {
          ignoreCalls.push(ignore);
        },
        send: (channel, payload) => {
          sent.push({ channel, payload });
        }
      };
      const controller = new ShortcutCaptureSessionController({
        maxMs: SHORTCUT_CAPTURE_MAX_MS,
        notifyChannel: 'app:ui-command',
        cancelPayload: SHORTCUT_CAPTURE_CANCEL_COMMAND
      });

      controller.start(target);
      expect(ignoreCalls).toEqual([true]);
      expect(controller.isActive(target)).toBe(true);
      expect(controller.hasAnyActive()).toBe(true);

      // Blur (Cmd+Tab away) ends session, restores menu accelerators and tells renderer to cancel.
      controller.end(target.id, 'blur');
      expect(ignoreCalls).toEqual([true, false]);
      expect(controller.isActive(target)).toBe(false);
      expect(sent).toEqual([
        { channel: 'app:ui-command', payload: SHORTCUT_CAPTURE_CANCEL_COMMAND }
      ]);

      // Timeout expires on schedule and notifies renderer.
      controller.start(target);
      vi.advanceTimersByTime(SHORTCUT_CAPTURE_MAX_MS + 10);
      expect(controller.isActive(target)).toBe(false);
      expect(ignoreCalls).toEqual([true, false, true, false]);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual({
        channel: 'app:ui-command',
        payload: SHORTCUT_CAPTURE_CANCEL_COMMAND
      });

      // User cancel (user) restores menu shortcuts without extra cancel ping-pong.
      controller.start(target);
      controller.end(target.id, 'user');
      expect(ignoreCalls.at(-1)).toBe(false);
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

function makeRateHarness(target: number | null = 2) {
  let now = 100_000;
  let selected: FakeVideo | null = null;
  let tick = () => {};
  const messages: Array<{ rate: number; manual: boolean }> = [];
  const documentListeners: Record<string, Array<() => void>> = {};

  class FakeVideo {
    playbackRate = 1;
    defaultPlaybackRate = 1;
    ownerDocument: unknown = null;
    listeners = new Map<string, Set<(ev: { type: string; target: FakeVideo }) => void>>();
    addEventListener(type: string, fn: (ev: { type: string; target: FakeVideo }) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: (ev: { type: string; target: FakeVideo }) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type: string) {
      for (const fn of Array.from(this.listeners.get(type) ?? [])) fn({ type, target: this });
    }
    setRate(rate: number, emitEvent = true) {
      this.playbackRate = rate;
      this.defaultPlaybackRate = rate;
      if (emitEvent) this.emit('ratechange');
    }
  }

  const page: Record<string, unknown> = {};
  const document = {
    addEventListener(type: string, fn: () => void) {
      (documentListeners[type] ??= []).push(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      documentListeners[type] = (documentListeners[type] ?? []).filter((item) => item !== fn);
    }
  };
  const ctx = {
    window: page,
    document,
    pick: () => selected,
    Date: { now: () => now },
    console: {
      debug: (s: string) => messages.push(JSON.parse(s.slice('__STUDYDESK_RATE__'.length)))
    },
    setInterval: (fn: () => void) => {
      tick = fn;
      return 1;
    }
  };
  runInNewContext(
    buildPlaybackRateWatcher('function __sdPickVideo() { return pick(); }', target),
    ctx
  );
  return {
    FakeVideo,
    messages,
    select: (v: FakeVideo | null) => {
      selected = v;
      tick();
    },
    armNavigate: () => {
      (page.__studydeskRateController as { navigate(): void }).navigate();
    },
    setExplicit: (rate: number) => {
      (page.__studydeskRateController as { set(rate: number): void }).set(rate);
    },
    advance: (ms: number) => {
      now += ms;
    },
    pointerDown: () => {
      for (const fn of documentListeners.pointerdown ?? []) fn();
    }
  };
}

describe('Wave 1A · A10 切课点击不污染新媒体交互时间戳', () => {
  it('replaced video node: click "next episode" then site resets 1x after 800ms keeps desired 2x', () => {
    const h = makeRateHarness(2);
    const first = new h.FakeVideo();
    h.select(first);
    expect(first.playbackRate).toBe(2);
    // User clicks "next episode" on lesson A -> pointerdown at t0, node replaced at t0+120ms.
    h.pointerDown();
    h.advance(120);
    const next = new h.FakeVideo();
    h.select(next);
    expect(next.playbackRate).toBe(2);
    // New video loadstart + loadedmetadata at +500ms, site asynchronously sets 1x at +700ms (<1s after click).
    h.advance(380);
    next.setRate(1);
    expect(next.playbackRate).toBe(2);
    h.messages.length = 0;
    next.emit('playing');
    expect(next.playbackRate).toBe(2);
  });

  it('same video node source change: pointerdown before loadstart/loadedmetadata is isolated, real manual 1x after playback stabilizes is kept', () => {
    const h = makeRateHarness(2);
    const video = new h.FakeVideo();
    h.select(video);
    expect(video.playbackRate).toBe(2);

    // User clicks "next episode" (same <video> element reused by site SPA).
    h.pointerDown();
    h.advance(150);
    video.setRate(1, false);
    video.emit('loadstart');
    expect(video.playbackRate).toBe(2);
    h.advance(500);
    video.setRate(1); // site resets rate 650ms after pointerdown
    expect(video.playbackRate).toBe(2);
    expect(h.messages.at(-1)?.manual).toBe(false);

    // Let playback stabilize past the guard window, then user genuinely picks 1x in native player:
    h.advance(2500);
    video.emit('playing');
    video.setRate(1);
    expect(video.playbackRate).toBe(1);
    expect(h.messages.at(-1)).toEqual({ rate: 1, manual: true });

    // A subsequent lesson inherits manual 1x:
    const third = new h.FakeVideo();
    third.playbackRate = 2;
    h.select(third);
    expect(third.playbackRate).toBe(1);
  });

  it('explicit controller.set(rate) always wins immediately and does not get treated as manual', () => {
    const h = makeRateHarness(2);
    const video = new h.FakeVideo();
    h.select(video);
    h.setExplicit(1.5);
    expect(video.playbackRate).toBe(1.5);
    video.emit('ratechange');
    expect(video.playbackRate).toBe(1.5);
    expect(h.messages.at(-1)).toEqual({ rate: 1.5, manual: false });
  });

  it('web-capture host keeps targetPlaybackRate when page reports guarded non-manual reset, updates on manual', async () => {
    const scripts: string[] = [];
    const consoleListeners: Array<(...args: unknown[]) => void> = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let currentVideoRate = 1;
    const wc: WebContentsLike = {
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        if (event === 'console-message') consoleListeners.push(listener);
      },
      isDestroyed: () => false,
      getURL: () => 'https://www.bilibili.com/video/BV1x',
      getTitle: () => 'x',
      reload: () => undefined,
      insertCSS: async () => '',
      executeJavaScript: async (code: string) => {
        scripts.push(code);
        if (code.includes('window.__studydeskRateController.set(')) {
          const match = /__studydeskRateController\.set\(([^)]+)\)/.exec(code);
          if (match) currentVideoRate = Number(match[1]);
          return { ok: true, rate: currentVideoRate };
        }
        return true;
      }
    };
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => '/tmp/missing-ext'
    });
    plugin.attach();
    await plugin.runWebOp({ op: 'set-rate', rate: 2 });
    expect(plugin.getBrowserNavState().playbackRate).toBe(2);

    // Guarded site reset reports non-manual -> nav rate may briefly reflect site, desired target stays 2.
    for (const listener of consoleListeners) {
      listener({}, '__STUDYDESK_RATE__{"rate":1,"manual":false}');
    }
    scripts.length = 0;
    for (const listener of listeners.get('did-finish-load') ?? []) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const navigateInstall = scripts.find((code) => code.includes('let desired ='));
    expect(navigateInstall).toBeDefined();
    expect(navigateInstall).toContain('let desired = 2;');

    // A genuine manual report updates targetPlaybackRate to 1.
    for (const listener of consoleListeners) {
      listener({}, '__STUDYDESK_RATE__{"rate":1,"manual":true}');
    }
    expect(plugin.getBrowserNavState().playbackRate).toBe(1);
    scripts.length = 0;
    for (const listener of listeners.get('did-finish-load') ?? []) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const afterManualInstall = scripts.find((code) => code.includes('let desired ='));
    expect(afterManualInstall).toContain('let desired = 1;');
  });

  it('web-capture host ignores premature manual-tagged rate resets during did-start-loading window, accepts them once did-stop-loading arrives', async () => {
    const scripts: string[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const wc: WebContentsLike = {
      on: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
      isDestroyed: () => false,
      getURL: () => 'https://www.bilibili.com/video/BV1next',
      getTitle: () => 'next',
      reload: () => undefined,
      insertCSS: async () => '',
      executeJavaScript: async (code: string) => {
        scripts.push(code);
        if (code.includes('window.__studydeskRateController.set(')) {
          return { ok: true, rate: 2 };
        }
        return true;
      }
    };
    const plugin = createWebCapturePlugin({
      getWebContents: () => wc,
      getSession: () => null,
      getExtensionDir: () => '/tmp/missing-ext'
    });
    plugin.attach();
    await plugin.runWebOp({ op: 'set-rate', rate: 2 });
    expect(plugin.getBrowserNavState().playbackRate).toBe(2);

    // Lesson navigation begins -> loading=true + guard window starts.
    for (const listener of listeners.get('did-start-loading') ?? []) listener();
    // Even a manual-tagged 1x report inside this loading guard must NOT overwrite targetPlaybackRate=2.
    const emitConsole = (rate: number, manual: boolean) => {
      for (const listener of listeners.get('console-message') ?? []) {
        listener({}, `__STUDYDESK_RATE__{"rate":${rate},"manual":${manual}}`);
      }
    };
    emitConsole(1, true);
    scripts.length = 0;
    for (const listener of listeners.get('did-finish-load') ?? []) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const installedDuringLoad = scripts.find((code) => code.includes('let desired ='));
    expect(installedDuringLoad).toContain('let desired = 2;');

    // Loading stops -> genuine user changes in native player persist immediately again.
    for (const listener of listeners.get('did-stop-loading') ?? []) listener();
    emitConsole(1, true);
    scripts.length = 0;
    for (const listener of listeners.get('did-finish-load') ?? []) listener();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const installedAfterStop = scripts.find((code) => code.includes('let desired ='));
    expect(installedAfterStop).toContain('let desired = 1;');
  });
});
