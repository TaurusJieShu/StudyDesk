import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  matchesBackgroundDistillShortcut,
  resolveEffectiveShortcuts
} from '../../src/shared/shortcutRegistry';
import { resolveCourseViewShortcut, resolveShellWindowShortcut } from '../../src/shared/mainShortcutDispatch';
import { runBackgroundDistillToggle } from '../../src/renderer/src/features/shortcuts/toggleBackgroundDistill';
import { ShortcutHelpModal } from '../../src/renderer/src/ui/ShortcutHelpModal';

const base = {
  key: 'D',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: true,
  repeat: false,
  isComposing: false
};

describe('background distill shortcut (defaults + custom overrides)', () => {
  it('matches the platform modifier and Shift+D', () => {
    expect(matchesBackgroundDistillShortcut({ ...base, metaKey: true }, 'darwin')).toBe(true);
    expect(matchesBackgroundDistillShortcut({ ...base, key: 'd', ctrlKey: true }, 'win32')).toBe(true);
    expect(matchesBackgroundDistillShortcut({ ...base, ctrlKey: true }, 'darwin')).toBe(false);
    expect(matchesBackgroundDistillShortcut({ ...base, metaKey: true }, 'win32')).toBe(false);
  });

  it('rejects repeats, composition and extra modifiers', () => {
    const mac = { ...base, metaKey: true };
    expect(matchesBackgroundDistillShortcut({ ...mac, repeat: true }, 'darwin')).toBe(false);
    expect(matchesBackgroundDistillShortcut({ ...mac, isComposing: true }, 'darwin')).toBe(false);
    expect(matchesBackgroundDistillShortcut({ ...mac, altKey: true }, 'darwin')).toBe(false);
    expect(matchesBackgroundDistillShortcut({ ...mac, ctrlKey: true }, 'darwin')).toBe(false);
    expect(matchesBackgroundDistillShortcut({ ...mac, shiftKey: false }, 'darwin')).toBe(false);
  });

  it('honors custom override and explicit unassignment (null)', () => {
    const custom = { 'workbench.toggleBackgroundDistill': 'Mod+Alt+D' };
    expect(matchesBackgroundDistillShortcut({ ...base, shiftKey: false, metaKey: true, altKey: true }, 'darwin', custom)).toBe(true);
    expect(matchesBackgroundDistillShortcut({ ...base, metaKey: true }, 'darwin', custom)).toBe(false);

    const cleared = { 'workbench.toggleBackgroundDistill': null };
    expect(matchesBackgroundDistillShortcut({ ...base, metaKey: true }, 'darwin', cleared)).toBe(false);
    expect(resolveEffectiveShortcuts(cleared)['workbench.toggleBackgroundDistill']).toBeNull();
  });
});

describe('WebContentsView before-input-event shortcut forwarding', () => {
  const macInput = {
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

  it('forwards Mod+Shift+D from the embedded course webpage to renderer toggle', () => {
    const res = resolveCourseViewShortcut(macInput, {}, 'darwin', { editableOrComposing: false });
    expect(res).not.toBeNull();
    expect(res?.commandId).toBe('workbench.toggleBackgroundDistill');
    expect(res?.action).toEqual({ kind: 'ui-command', commandId: 'workbench.toggleBackgroundDistill' });
  });

  it('still forwards Mod+Shift+D when typing focus is in webpage input (combo with modifiers is safe)', () => {
    const res = resolveCourseViewShortcut(macInput, {}, 'darwin', { editableOrComposing: true });
    expect(res?.commandId).toBe('workbench.toggleBackgroundDistill');
  });

  it('honors remapped shortcut from WebContentsView and stops when unassigned', () => {
    const remapped = resolveCourseViewShortcut(
      { ...macInput, key: 'B', code: 'KeyB', shift: false, alt: true },
      { 'workbench.toggleBackgroundDistill': 'Mod+Alt+B' },
      'darwin',
      { editableOrComposing: true }
    );
    expect(remapped?.commandId).toBe('workbench.toggleBackgroundDistill');
    // Default shortcut no longer triggers once remapped:
    expect(resolveCourseViewShortcut(macInput, { 'workbench.toggleBackgroundDistill': 'Mod+Alt+B' }, 'darwin')).toBeNull();
    // Unassigned disables both:
    expect(resolveCourseViewShortcut(macInput, { 'workbench.toggleBackgroundDistill': null }, 'darwin')).toBeNull();
  });

  it('never triggers while recording, key repeating, IME composing, or on keyUp', () => {
    expect(resolveCourseViewShortcut(macInput, {}, 'darwin', { editableOrComposing: false }, true)).toBeNull();
    expect(resolveCourseViewShortcut({ ...macInput, isAutoRepeat: true }, {}, 'darwin')).toBeNull();
    expect(resolveCourseViewShortcut({ ...macInput, isComposing: true }, {}, 'darwin')).toBeNull();
    expect(resolveCourseViewShortcut({ ...macInput, type: 'keyUp' }, {}, 'darwin')).toBeNull();
  });

  it('handles main window keydown for remapped Mod+Shift+D without double-firing bare keys', () => {
    const res = resolveShellWindowShortcut(
      { ...macInput, alt: true, shift: false, key: 'd' },
      { 'workbench.toggleBackgroundDistill': 'Mod+Alt+D' },
      'darwin'
    );
    expect(res?.commandId).toBe('workbench.toggleBackgroundDistill');
    // Default Mod+Shift+D also resolves in shell window when focus is on shell DOM:
    expect(resolveShellWindowShortcut(macInput, {}, 'darwin')?.commandId).toBe('workbench.toggleBackgroundDistill');
  });
});

describe('runBackgroundDistillToggle state machine & side effects', () => {
  function makeState(active: boolean, hasUrl = true) {
    return {
      course: { url: hasUrl ? 'https://www.bilibili.com/video/BV1test' : '', title: '示例课程', loading: false, failed: null },
      playback: {
        found: true,
        currentTime: 42,
        duration: 600,
        paused: false,
        playbackRate: 1,
        videoId: 'BV1test',
        title: '示例课程',
        mediaTitle: '示例课程'
      },
      settingsSummary: {
        asrMode: 'realtime' as const,
        defaultDetectionMode: 'scene' as const,
        defaultSensitivity: 'medium' as const,
        defaultIntervalSeconds: 10,
        captureAudio: true
      } as never,
      autoCapture: active
        ? { active: true, taskId: 'task-1', mode: 'scene' as const, capturedFrames: 2, intervalSeconds: 10, startedAt: null, lastCaptureAt: null }
        : { active: false }
    } as never;
  }

  it('starts distillation when inactive and stops when active', async () => {
    const startWebDistill = vi.fn(async () => ({ ok: true }));
    const stopWebDistill = vi.fn(async () => ({ ok: true, stoppedTaskId: 'task-1' }));
    const toast = vi.fn();

    const r1 = await runBackgroundDistillToggle({
      state: makeState(false),
      distillTransition: null,
      startWebDistill,
      stopWebDistill,
      toast
    });
    expect(r1).toEqual({ triggered: true, action: 'start' });
    expect(startWebDistill).toHaveBeenCalledTimes(1);
    expect(startWebDistill.mock.calls[0]![0]).toMatchObject({
      mode: 'auto_capture',
      url: 'https://www.bilibili.com/video/BV1test',
      captureAudio: true
    });
    expect(stopWebDistill).not.toHaveBeenCalled();

    const r2 = await runBackgroundDistillToggle({
      state: makeState(true),
      distillTransition: null,
      startWebDistill,
      stopWebDistill,
      toast
    });
    expect(r2).toEqual({ triggered: true, action: 'stop' });
    expect(stopWebDistill).toHaveBeenCalledTimes(1);
    expect(startWebDistill).toHaveBeenCalledTimes(1);
  });

  it('guards concurrent transition and missing media page with light feedback', async () => {
    const startWebDistill = vi.fn(async () => ({ ok: true }));
    const stopWebDistill = vi.fn(async () => ({ ok: true, stoppedTaskId: null }));
    const toast = vi.fn();

    const busy = await runBackgroundDistillToggle({
      state: makeState(false),
      distillTransition: 'starting',
      startWebDistill,
      stopWebDistill,
      toast
    });
    expect(busy).toEqual({ triggered: false, action: 'ignored-busy' });
    expect(startWebDistill).not.toHaveBeenCalled();

    const empty = await runBackgroundDistillToggle({
      state: makeState(false, false),
      distillTransition: null,
      startWebDistill,
      stopWebDistill,
      toast
    });
    expect(empty).toEqual({ triggered: true, action: 'no-course' });
    expect(toast).toHaveBeenCalledWith('info', expect.stringContaining('媒体页'));
  });
});

describe('ShortcutHelpModal single source of truth', () => {
  it('renders effective overridden bindings in the help modal', () => {
    const html = renderToStaticMarkup(
      createElement(ShortcutHelpModal, {
        open: true,
        onClose: () => undefined,
        platform: 'darwin',
        overrides: { 'workbench.toggleBackgroundDistill': 'Mod+Alt+D', 'notes.saveNote': null }
      })
    );
    expect(html).toContain('⌥D');
    expect(html).toContain('开始 / 停止后台蒸馏');
    expect(html).toContain('未分配');
  });
});
