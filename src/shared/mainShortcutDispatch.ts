import {
  hasShortcutCommandModifier,
  SHORTCUT_CAPTURE_MAX_MS,
  resolveEffectiveShortcuts,
  matchesMainInputShortcut,
  validateShortcutRecording,
  type ShortcutCommandId,
  type ShortcutOverrides
} from './shortcutRegistry';

export type MainShortcutSource =
  | 'web-contents-view'
  | 'main-window'
  | 'module-window'
  | 'menu';

export type ShortcutMainAction =
  | { kind: 'ui-command'; commandId: ShortcutCommandId }
  | { kind: 'toggle-mute' }
  | { kind: 'zoom'; target: 'course' | 'ui' | 'auto'; action: 'in' | 'out' | 'reset' }
  | { kind: 'capture-frame' }
  | { kind: 'capture-selection' }
  | { kind: 'audio-grab' };

export interface ShortcutDispatchResolution {
  commandId: ShortcutCommandId;
  action: ShortcutMainAction;
}

export interface CourseFocusContext {
  /** True when focus is inside an editable element on the webpage or IME composing. */
  editableOrComposing: boolean;
}

const hasCommandModifier = hasShortcutCommandModifier;

export type ShortcutTriggerSource =
  | 'dom'
  | MainShortcutSource;

export interface ShortcutExecutionGateContext {
  /** Any modal help/dialog/palette/child overlay or shortcut recording overlay is open. */
  modalOpen?: boolean;
  /** Shortcut recording session active. */
  captureActive?: boolean;
  activeModule?: string | null;
  standaloneModule?: string | null;
  /** True when keyboard focus is inside the embedded course WebContentsView. */
  courseFocused?: boolean;
  source?: ShortcutTriggerSource;
}

export type ShortcutBlockReason = 'modal' | 'capture' | 'context';

/**
 * Commands that operate on the workbench/media background (or spawn captures/edits) and
 * must never fire through a modal overlay, from DOM, WebContentsView or menu alike.
 */
const MODAL_SENSITIVE_COMMANDS: ReadonlySet<ShortcutCommandId> = new Set([
  'workbench.toggleBackgroundDistill',
  'workbench.toggleSplitOrientation',
  'workbench.captureFrame',
  'notes.captureVideoFrame',
  'notes.selectCaptureFrame',
  'workbench.grabAudioTranscript',
  'workbench.toggleOutputMute',
  'workbench.courseZoomIn',
  'workbench.courseZoomOut',
  'workbench.courseZoomReset',
  'workbench.detachCurrentModule',
  'global.focusAddressBar',
  'notes.saveNote',
  'notes.insertTimestamp',
  'notes.newNote',
  'notes.toggleSourceMode',
  'notes.openInObsidian',
  'global.openSettings',
  'global.commandPalette',
  'global.toggleSidebar',
  'global.openModuleHome',
  'global.openModuleWorkbench',
  'global.openModuleTasks',
  'global.openModuleVault',
  'global.openModulePdf',
  'global.openModulePractice'
]);

export function isModalSensitiveCommand(commandId: ShortcutCommandId): boolean {
  return MODAL_SENSITIVE_COMMANDS.has(commandId);
}

const WORKBENCH_DISTILL_MODULES: ReadonlySet<string> = new Set([
  'workbench',
  'video',
  'notes'
]);

/**
 * Unified command execution gate shared by shell dispatch, renderer command handlers and
 * background-distill toggle. Blocks modal/capture penetration for all sources (DOM,
 * course WebContentsView, menu, detached windows) while keeping normal workbench and
 * course-page focus one-key access.
 */
export function checkShortcutCommandGate(
  commandId: ShortcutCommandId,
  context: ShortcutExecutionGateContext = {}
): { allowed: true } | { allowed: false; reason: ShortcutBlockReason } {
  if (context.captureActive) return { allowed: false, reason: 'capture' };
  if (context.modalOpen && isModalSensitiveCommand(commandId)) {
    return { allowed: false, reason: 'modal' };
  }
  if (
    commandId === 'workbench.toggleBackgroundDistill' ||
    commandId === 'workbench.toggleSplitOrientation' ||
    commandId === 'notes.captureVideoFrame' ||
    commandId === 'notes.selectCaptureFrame'
  ) {
    const source = context.source ?? 'dom';
    const moduleInWorkbench =
      context.activeModule != null && WORKBENCH_DISTILL_MODULES.has(context.activeModule);
    const courseContext =
      source === 'web-contents-view' ||
      context.courseFocused === true ||
      context.standaloneModule === 'video';
    const notesCaptureAllowed =
      (commandId === 'notes.captureVideoFrame' || commandId === 'notes.selectCaptureFrame') &&
      context.standaloneModule === 'notes';

    if (source === 'dom' || source === 'main-window') {
      if (context.activeModule != null && !moduleInWorkbench) {
        return { allowed: false, reason: 'context' };
      }
    } else if (source === 'module-window') {
      if (!moduleInWorkbench && context.standaloneModule !== 'video' && !notesCaptureAllowed) {
        return { allowed: false, reason: 'context' };
      }
    } else if (source === 'menu') {
      if (!courseContext) {
        if (context.activeModule != null && !moduleInWorkbench) {
          return { allowed: false, reason: 'context' };
        }
      }
    }
  }
  return { allowed: true };
}

export interface ShortcutDispatchGateOptions {
  captureActive?: boolean;
  modalOpen?: boolean;
}

function normalizeGateFlag(
  captureActiveOrOptions: boolean | ShortcutDispatchGateOptions | undefined
): ShortcutDispatchGateOptions {
  if (typeof captureActiveOrOptions === 'boolean') return { captureActive: captureActiveOrOptions };
  return captureActiveOrOptions ?? {};
}

export function canRunBackgroundDistillShortcut(
  context: ShortcutExecutionGateContext = {}
): boolean {
  return checkShortcutCommandGate('workbench.toggleBackgroundDistill', context).allowed;
}

export const SHORTCUT_CAPTURE_CANCEL_COMMAND = 'cancel-shortcut-capture';

export type ShortcutCaptureEndReason = 'user' | 'blur' | 'timeout' | 'navigation' | 'destroyed';

export interface ShortcutCaptureTarget {
  id: number;
  setIgnoreMenuShortcuts(ignore: boolean): void;
  send(channel: string, payload?: unknown): void;
}

interface CaptureSessionEntry {
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  target: ShortcutCaptureTarget;
}

/**
 * Owns main-process recording lock state. Guarantees `setIgnoreMenuShortcuts(true)` is
 * paired with `false` on user stop, window blur, timeout, navigation and destroy, and
 * notifies the renderer on non-local ends (blur/timeout) so the panel cancels too.
 */
export class ShortcutCaptureSessionController {
  private readonly sessions = new Map<number, CaptureSessionEntry>();
  private readonly maxMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly notifyChannel: string | null;
  private readonly cancelPayload: string;

  constructor(deps: {
    maxMs?: number;
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
    notifyChannel?: string | null;
    cancelPayload?: string;
  } = {}) {
    this.maxMs = deps.maxMs ?? SHORTCUT_CAPTURE_MAX_MS;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
    this.notifyChannel = deps.notifyChannel ?? null;
    this.cancelPayload = deps.cancelPayload ?? SHORTCUT_CAPTURE_CANCEL_COMMAND;
  }

  isActive(target: { id: number } | null | undefined): boolean {
    if (!target) return false;
    const entry = this.sessions.get(target.id);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.end(target.id, 'timeout');
      return false;
    }
    return true;
  }

  hasAnyActive(): boolean {
    for (const id of Array.from(this.sessions.keys())) {
      const target = this.sessions.get(id)?.target;
      if (target) this.isActive(target);
    }
    return this.sessions.size > 0;
  }

  start(target: ShortcutCaptureTarget): void {
    this.clearSession(target.id);
    const expiresAt = this.now() + this.maxMs;
    const timer = this.setTimer(() => {
      this.end(target.id, 'timeout');
    }, this.maxMs);
    (timer as { unref?: () => void }).unref?.();
    this.sessions.set(target.id, { expiresAt, timer, target });
    try {
      target.setIgnoreMenuShortcuts(true);
    } catch {
      // WebContents may already be tearing down.
    }
  }

  end(id: number, reason: ShortcutCaptureEndReason): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.clearSession(id);
    try {
      entry.target.setIgnoreMenuShortcuts(false);
    } catch {
      // Ignore torn-down WebContents.
    }
    if (
      this.notifyChannel &&
      (reason === 'blur' || reason === 'timeout')
    ) {
      try {
        entry.target.send(this.notifyChannel, this.cancelPayload);
      } catch {
        // Renderer may be mid-navigation.
      }
    }
  }

  private clearSession(id: number): void {
    const existing = this.sessions.get(id);
    if (!existing) return;
    this.clearTimer(existing.timer);
    this.sessions.delete(id);
  }
}

const COURSE_FORWARDED_COMMANDS: readonly ShortcutCommandId[] = [
  'workbench.toggleBackgroundDistill',
  'global.toggleSidebar',
  'global.openSettings',
  'global.commandPalette',
  'global.shortcutHelp',
  'workbench.toggleSplitOrientation',
  'global.focusAddressBar',
  'global.openModuleHome',
  'global.openModuleWorkbench',
  'global.openModuleTasks',
  'global.openModuleVault',
  'global.openModulePdf',
  'global.openModulePractice',
  'workbench.detachCurrentModule'
];

/**
 * Decide how main (`before-input-event`) handles a keyDown for the embedded course WebContentsView.
 * Never fires twice with menu accelerators: caller calls `event.preventDefault()` on any non-null result.
 */
export function resolveCourseViewShortcut(
  input: { type?: string; key?: string; code?: string; meta?: boolean; control?: boolean; alt?: boolean; shift?: boolean; isAutoRepeat?: boolean; isComposing?: boolean },
  overrides: ShortcutOverrides | undefined,
  platform: string,
  focus: CourseFocusContext = { editableOrComposing: false },
  captureActiveOrOptions: boolean | ShortcutDispatchGateOptions = false
): ShortcutDispatchResolution | null {
  const gate = normalizeGateFlag(captureActiveOrOptions);
  if (!input || (input.type !== undefined && input.type !== 'keyDown')) return null;
  if (input.isAutoRepeat || input.isComposing || gate.captureActive) return null;
  if (gate.modalOpen) return null;
  const effective = resolveEffectiveShortcuts(overrides);

  const bindingMatches = (id: ShortcutCommandId): boolean => {
    const binding = effective[id];
    if (!binding) return false;
    if (!validateShortcutRecording(id, binding, platform).ok) return false;
    if (!matchesMainInputShortcut(input, binding, platform)) return false;
    // Bare keys (no Ctrl/Alt/Meta/Mod) belong to webpage typing whenever focus is editable or unknown.
    if (!hasCommandModifier(binding) && (focus.editableOrComposing || input.meta || input.alt)) {
      return false;
    }
    return true;
  };

  if (bindingMatches('workbench.toggleBackgroundDistill')) {
    return {
      commandId: 'workbench.toggleBackgroundDistill',
      action: { kind: 'ui-command', commandId: 'workbench.toggleBackgroundDistill' }
    };
  }
  if (bindingMatches('notes.captureVideoFrame')) {
    return { commandId: 'notes.captureVideoFrame', action: { kind: 'capture-frame' } };
  }
  if (bindingMatches('notes.selectCaptureFrame')) {
    return { commandId: 'notes.selectCaptureFrame', action: { kind: 'capture-selection' } };
  }
  if (bindingMatches('workbench.toggleOutputMute')) {
    return { commandId: 'workbench.toggleOutputMute', action: { kind: 'toggle-mute' } };
  }
  if (bindingMatches('workbench.courseZoomIn')) {
    return { commandId: 'workbench.courseZoomIn', action: { kind: 'zoom', target: 'course', action: 'in' } };
  }
  if (bindingMatches('workbench.courseZoomOut')) {
    return { commandId: 'workbench.courseZoomOut', action: { kind: 'zoom', target: 'course', action: 'out' } };
  }
  if (bindingMatches('workbench.courseZoomReset')) {
    return { commandId: 'workbench.courseZoomReset', action: { kind: 'zoom', target: 'course', action: 'reset' } };
  }
  if (bindingMatches('global.zoomIn')) {
    const target = input.shift ? 'ui' : 'auto';
    return { commandId: 'global.zoomIn', action: { kind: 'zoom', target, action: 'in' } };
  }
  if (bindingMatches('global.zoomOut')) {
    const target = input.shift ? 'ui' : 'auto';
    return { commandId: 'global.zoomOut', action: { kind: 'zoom', target, action: 'out' } };
  }
  if (bindingMatches('global.zoomReset')) {
    const target = input.shift ? 'ui' : 'auto';
    return { commandId: 'global.zoomReset', action: { kind: 'zoom', target, action: 'reset' } };
  }

  if (!focus.editableOrComposing) {
    if (bindingMatches('workbench.captureFrame')) {
      return { commandId: 'workbench.captureFrame', action: { kind: 'capture-selection' } };
    }
    if (bindingMatches('workbench.grabAudioTranscript')) {
      return { commandId: 'workbench.grabAudioTranscript', action: { kind: 'audio-grab' } };
    }
  }

  for (const commandId of COURSE_FORWARDED_COMMANDS) {
    if (bindingMatches(commandId)) {
      return { commandId, action: { kind: 'ui-command', commandId } };
    }
  }

  return null;
}

/**
 * Decide how main handles a keyDown in the main shell window (or detached module window).
 * Only bindings with Ctrl/Alt/Mod are intercepted here; bare keys flow to DOM so inputs never lose typing.
 */
export function resolveShellWindowShortcut(
  input: { type?: string; key?: string; code?: string; meta?: boolean; control?: boolean; alt?: boolean; shift?: boolean; isAutoRepeat?: boolean; isComposing?: boolean },
  overrides: ShortcutOverrides | undefined,
  platform: string,
  captureActiveOrOptions: boolean | ShortcutDispatchGateOptions = false,
  isPdfModule = false
): ShortcutDispatchResolution | null {
  const gate = normalizeGateFlag(captureActiveOrOptions);
  if (!input || (input.type !== undefined && input.type !== 'keyDown')) return null;
  if (input.isAutoRepeat || input.isComposing || gate.captureActive) return null;
  if (gate.modalOpen) return null;
  const effective = resolveEffectiveShortcuts(overrides);

  const candidates: ShortcutCommandId[] = [
    'workbench.toggleBackgroundDistill',
    'notes.captureVideoFrame',
    'notes.selectCaptureFrame',
    'workbench.toggleOutputMute',
    'workbench.courseZoomIn',
    'workbench.courseZoomOut',
    'workbench.courseZoomReset',
    'workbench.toggleSplitOrientation',
    'global.toggleSidebar',
    'global.openSettings',
    'global.commandPalette',
    'global.shortcutHelp',
    'global.zoomIn',
    'global.zoomOut',
    'global.zoomReset',
    'global.focusAddressBar',
    'workbench.detachCurrentModule'
  ];

  for (const id of candidates) {
    const binding = effective[id];
    if (!binding || !hasCommandModifier(binding)) continue;
    if (!validateShortcutRecording(id, binding, platform).ok) continue;
    if (!matchesMainInputShortcut(input, binding, platform)) continue;
    if (id === 'notes.captureVideoFrame') {
      return { commandId: id, action: { kind: 'capture-frame' } };
    }
    if (id === 'notes.selectCaptureFrame') {
      return { commandId: id, action: { kind: 'capture-selection' } };
    }
    if (id === 'workbench.toggleOutputMute') {
      return { commandId: id, action: { kind: 'toggle-mute' } };
    }
    if (id === 'workbench.courseZoomIn') {
      return { commandId: id, action: { kind: 'zoom', target: 'course', action: 'in' } };
    }
    if (id === 'workbench.courseZoomOut') {
      return { commandId: id, action: { kind: 'zoom', target: 'course', action: 'out' } };
    }
    if (id === 'workbench.courseZoomReset') {
      return { commandId: id, action: { kind: 'zoom', target: 'course', action: 'reset' } };
    }
    if (id === 'global.zoomIn' || id === 'global.zoomOut' || id === 'global.zoomReset') {
      if (isPdfModule) {
        const zoomAction = id === 'global.zoomIn' ? 'in' : id === 'global.zoomOut' ? 'out' : 'reset';
        return {
          commandId: id,
          action: { kind: 'zoom', target: 'ui', action: zoomAction }
        };
      }
      return { commandId: id, action: { kind: 'ui-command', commandId: id } };
    }
    return { commandId: id, action: { kind: 'ui-command', commandId: id } };
  }

  return null;
}
