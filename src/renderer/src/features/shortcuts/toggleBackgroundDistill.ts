import { DEFAULT_DISTILL_INTERVAL_SECONDS } from '../../../../shared/settings';
import type { StartWebDistillInput } from '../../../../shared/tasks';
import type { AppState } from '../../../../shared/ipc';
import {
  checkShortcutCommandGate,
  type ShortcutBlockReason,
  type ShortcutTriggerSource
} from '../../../../shared/mainShortcutDispatch';

export interface BackgroundDistillToggleContext {
  state: Pick<AppState, 'course' | 'playback' | 'settingsSummary' | 'autoCapture'> | null;
  distillTransition: string | null;
  startWebDistill: (input: StartWebDistillInput) => Promise<unknown>;
  stopWebDistill: () => Promise<unknown>;
  toast: (tone: 'info' | 'success' | 'error', text: string) => void;
  /** Modal help / dialog / palette / child overlay currently open. */
  modalOpen?: boolean;
  /** Shortcut recording session active. */
  captureActive?: boolean;
  /** Active shell module id (e.g. `workbench`, `video`, `notes`, `vault`, `home`). */
  activeModule?: string | null;
  standaloneModule?: string | null;
  /** True when keyboard focus is inside the embedded course WebContentsView. */
  courseFocused?: boolean;
  source?: ShortcutTriggerSource;
}

export interface BackgroundDistillToggleResult {
  triggered: boolean;
  action: 'start' | 'stop' | 'ignored-busy' | 'no-course' | 'blocked';
  reason?: ShortcutBlockReason;
}

/**
 * Single implementation of the「开始 / 停止后台蒸馏」toggle shared by renderer keydown
 * and main-process WebContentsView / menu forwarded commands.
 */
export async function runBackgroundDistillToggle(
  ctx: BackgroundDistillToggleContext
): Promise<BackgroundDistillToggleResult> {
  const gate = checkShortcutCommandGate('workbench.toggleBackgroundDistill', {
    modalOpen: ctx.modalOpen,
    captureActive: ctx.captureActive,
    activeModule: ctx.activeModule,
    standaloneModule: ctx.standaloneModule,
    courseFocused: ctx.courseFocused,
    source: ctx.source ?? 'dom'
  });
  if (!gate.allowed) return { triggered: false, action: 'blocked', reason: gate.reason };
  if (ctx.distillTransition !== null) return { triggered: false, action: 'ignored-busy' };
  if (ctx.state?.autoCapture?.active) {
    await ctx.stopWebDistill();
    return { triggered: true, action: 'stop' };
  }
  const course = ctx.state?.course;
  if (!course?.url || !/^https?:\/\//i.test(course.url)) {
    ctx.toast('info', '请先在学习台打开媒体页后再开始后台蒸馏');
    return { triggered: true, action: 'no-course' };
  }
  const playback = ctx.state?.playback;
  const summary = ctx.state?.settingsSummary;
  await ctx.startWebDistill({
    mode: 'auto_capture',
    contentProfile: summary?.contentProfile,
    contentUseAdvanced: summary?.contentUseAdvanced,
    detectionMode: summary?.defaultDetectionMode ?? 'scene',
    sensitivity: summary?.defaultSensitivity ?? 'medium',
    intervalSeconds: summary?.defaultIntervalSeconds ?? DEFAULT_DISTILL_INTERVAL_SECONDS,
    captureAudio: summary?.captureAudio ?? true,
    asrMode: summary?.asrMode ?? 'realtime',
    url: course.url,
    title: playback?.mediaTitle || playback?.media?.title || course.title || '媒体页自动蒸馏',
    mediaKey: playback?.mediaKey ?? playback?.media?.mediaKey ?? undefined,
    videoId: playback?.videoId ?? playback?.media?.videoId ?? undefined,
    mediaTitle: playback?.mediaTitle ?? playback?.media?.title ?? undefined,
    mediaAuthor: playback?.mediaAuthor ?? playback?.media?.author ?? undefined,
    singleVideoUrl: playback?.singleVideoUrl ?? playback?.media?.singleVideoUrl ?? undefined,
    durationSeconds: playback?.duration ?? undefined,
    pageUrl: course.url
  });
  return { triggered: true, action: 'start' };
}
