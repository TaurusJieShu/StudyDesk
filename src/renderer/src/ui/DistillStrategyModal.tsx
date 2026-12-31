import {
  resolveDistillPresetParams,
  type DistillContentPresetId
} from '../../../shared/distillPolicy';
import '../styles/overlays-polish.css';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_DISTILL_MAX_FRAMES,
  DEFAULT_STUDYDESK_SETTINGS,
  isValidDistillIntervalSeconds,
  isValidDistillMaxFrames,
  MAX_DISTILL_INTERVAL_SECONDS,
  MAX_DISTILL_MAX_FRAMES,
  MIN_DISTILL_INTERVAL_SECONDS,
  MIN_DISTILL_MAX_FRAMES,
  type PublicStudyDeskSettings,
  type SettingsSummary,
  type SettingsUpdateResult,
  type UpdateSettingsInput
} from '../../../shared/settings';
import type { SceneSensitivity, WebDistillDetectionMode } from '../../../shared/tasks';
import type { WebAutoCaptureState } from '../../../shared/webOps';
import { mergeSettingsFields } from '../../../shared/settingsMerge';
import { StableActionButton } from './StableActionButton';
import { CloseIcon } from './Icons';
import '../styles/distill-strategy.css';

interface DistillStrategyModalProps {
  open: boolean;
  summary?: SettingsSummary;
  autoCapture?: WebAutoCaptureState | null;
  onClose: () => void;
  onGetSettings: () => Promise<PublicStudyDeskSettings | null>;
  onUpdateSettings: (input: UpdateSettingsInput) => Promise<SettingsUpdateResult>;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
}

interface StrategyDraft {
  contentProfile: DistillContentPresetId | undefined;
  contentUseAdvanced: boolean;
  detectionMode: WebDistillDetectionMode;
  intervalSeconds: string;
  defaultMaxFrames: string;
  sensitivity: SceneSensitivity;
  captureAudio: boolean;
  autoStartOnPlay: boolean;
  autoFinalizeOnLessonSwitch: boolean;
}

const MODE_OPTIONS: ReadonlyArray<{
  value: WebDistillDetectionMode;
  label: string;
  detail: string;
}> = [
  { value: 'scene', label: '智能帧跳', detail: '翻页或画面明显变化时抓帧（1.5s 轮询）' },
  { value: 'hybrid', label: '混合', detail: '智能帧跳 + 45s 心跳保底' },
  { value: 'interval', label: '固定间隔', detail: '按设定秒数采样，重复画面仍会跳过' }
];

const SENSITIVITY_OPTIONS: ReadonlyArray<{
  value: SceneSensitivity;
  label: string;
  detail: string;
}> = [
  { value: 'low', label: '低', detail: '只抓明显变化，帧更少' },
  { value: 'medium', label: '标准', detail: '平衡翻页与板书变化' },
  { value: 'high', label: '高', detail: '细小变化也抓，帧更多' }
];

/**
 * One semantic 1.6px line icon per content profile so the six scenario cards
 * are distinguishable at a glance instead of sharing a generic frame glyph.
 */
function profileIcon(id: DistillContentPresetId): ReactElement {
  switch (id) {
    case 'slides':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="12.5" rx="1.6" />
          <path d="M12 16.5v3.5M8.5 20h7" />
          <path d="M10.2 8.2v4.3l3.6-2.15-3.6-2.15Z" />
        </svg>
      );
    case 'talking_head':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="9" y="3" width="6" height="10.5" rx="3" />
          <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
          <path d="M12 17.5V21M8.5 21h7" />
        </svg>
      );
    case 'short_action':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 9h17v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V9Z" />
          <path d="m2.6 5.2 17-2.2.9 4.4-17 2.2-.9-4.4Z" />
          <path d="m8 4.5 1 3.6M13 3.9l1 3.6M18 3.3l1 3.6" />
        </svg>
      );
    case 'code_demo':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="2.5" y="4" width="19" height="16" rx="2" />
          <path d="m6.8 9.5 3 2.5-3 2.5M12.8 15h4.7" />
        </svg>
      );
    case 'long_lecture':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3.1 2" />
        </svg>
      );
    case 'audio_only':
      return (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 12h1.3M6.5 8v8M10 5.5v13M13.5 8.5v7M17 10.5v3M20.2 12h.8" />
        </svg>
      );
  }
}

function draftFromValues(input: {
  contentProfile?: DistillContentPresetId;
  contentUseAdvanced?: boolean;
  detectionMode: WebDistillDetectionMode;
  defaultIntervalSeconds: number;
  defaultMaxFrames?: number;
  defaultSensitivity: SceneSensitivity;
  captureAudio: boolean;
  autoStartOnPlay?: boolean;
  autoFinalizeOnLessonSwitch: boolean;
}): StrategyDraft {
  return {
    contentProfile: input.contentProfile,
    contentUseAdvanced: input.contentUseAdvanced === true,
    detectionMode: input.detectionMode,
    intervalSeconds: String(input.defaultIntervalSeconds),
    defaultMaxFrames: String(input.defaultMaxFrames ?? DEFAULT_DISTILL_MAX_FRAMES),
    sensitivity: input.defaultSensitivity,
    captureAudio: input.captureAudio,
    autoStartOnPlay: Boolean(input.autoStartOnPlay),
    autoFinalizeOnLessonSwitch: input.autoFinalizeOnLessonSwitch
  };
}

function draftFromSummary(summary?: SettingsSummary): StrategyDraft {
  return {
    contentProfile: summary?.contentProfile,
    contentUseAdvanced: summary?.contentUseAdvanced === true,
    detectionMode:
      summary?.defaultDetectionMode ?? DEFAULT_STUDYDESK_SETTINGS.distill.defaultDetectionMode,
    intervalSeconds: String(
      summary?.defaultIntervalSeconds ?? DEFAULT_STUDYDESK_SETTINGS.distill.defaultIntervalSeconds
    ),
    defaultMaxFrames: String(summary?.defaultMaxFrames ?? DEFAULT_DISTILL_MAX_FRAMES),
    sensitivity:
      summary?.defaultSensitivity ?? DEFAULT_STUDYDESK_SETTINGS.distill.defaultSensitivity,
    captureAudio: summary?.captureAudio ?? DEFAULT_STUDYDESK_SETTINGS.distill.captureAudio,
    autoStartOnPlay:
      summary?.autoStartOnPlay ?? DEFAULT_STUDYDESK_SETTINGS.distill.autoStartOnPlay === true,
    autoFinalizeOnLessonSwitch:
      summary?.autoFinalizeOnLessonSwitch ??
      DEFAULT_STUDYDESK_SETTINGS.distill.autoFinalizeOnLessonSwitch
  };
}

const STRATEGY_FIELD_LABELS: Record<keyof StrategyDraft, string> = {
  contentProfile: '内容场景',
  contentUseAdvanced: '高级微调',
  detectionMode: '抓帧策略',
  intervalSeconds: '固定间隔秒数',
  defaultMaxFrames: '默认最大帧数',
  sensitivity: '画面变化灵敏度',
  captureAudio: '同步采集音频',
  autoStartOnPlay: '播放自动开始',
  autoFinalizeOnLessonSwitch: '切课自动封口'
};

function modeLabel(mode: WebDistillDetectionMode): string {
  return MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode;
}

function sensitivityLabel(sensitivity: SceneSensitivity): string {
  return SENSITIVITY_OPTIONS.find((option) => option.value === sensitivity)?.label ?? sensitivity;
}

export function DistillStrategyModal({
  open,
  summary,
  autoCapture,
  onClose,
  onGetSettings,
  onUpdateSettings,
  onToast
}: DistillStrategyModalProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const summaryRef = useRef(summary);
  const onCloseRef = useRef(onClose);
  const onGetSettingsRef = useRef(onGetSettings);
  summaryRef.current = summary;
  onCloseRef.current = onClose;
  onGetSettingsRef.current = onGetSettings;
  const [draft, setDraft] = useState<StrategyDraft>(() => draftFromSummary(summary));
  const baseDraftRef = useRef<StrategyDraft>(draftFromSummary(summary));
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [intervalTouched, setIntervalTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const intervalValue = Number(draft.intervalSeconds);
  const intervalValid = isValidDistillIntervalSeconds(intervalValue);
  const intervalError = intervalValid
    ? ''
    : `请输入 ${MIN_DISTILL_INTERVAL_SECONDS}–${MAX_DISTILL_INTERVAL_SECONDS} 之间的整数秒`;
  const maxFramesTrimmed = draft.defaultMaxFrames.trim();
  const maxFramesValue = maxFramesTrimmed === '' ? 0 : Number(maxFramesTrimmed);
  const maxFramesValid = isValidDistillMaxFrames(maxFramesValue);
  const maxFramesError = maxFramesValid
    ? ''
    : `请输入 ${MIN_DISTILL_MAX_FRAMES}–${MAX_DISTILL_MAX_FRAMES} 之间的整数（0 = 不限）`;
  const active = Boolean(autoCapture?.active);
  const busy = loadState === 'loading' || saving;

  useEffect(() => {
    if (!open) {
      setLoadState('idle');
      setSaving(false);
      setSaved(false);
      setIntervalTouched(false);
      setError(null);
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      return undefined;
    }
    previousFocusRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const initialDraft = draftFromSummary(summaryRef.current);
    baseDraftRef.current = initialDraft;
    setDraft(initialDraft);
    setLoadState('loading');
    setSaving(false);
    setSaved(false);
    setIntervalTouched(false);
    setError(null);
    const seq = ++loadSeqRef.current;
    void onGetSettingsRef
      .current()
      .then((loaded) => {
        if (seq !== loadSeqRef.current) return;
        if (loaded) {
          const loadedDraft = draftFromValues({
            contentProfile: loaded.distill.contentProfile,
            contentUseAdvanced: loaded.distill.contentUseAdvanced,
            detectionMode: loaded.distill.defaultDetectionMode,
            defaultIntervalSeconds: loaded.distill.defaultIntervalSeconds,
            defaultMaxFrames: loaded.distill.defaultMaxFrames,
            defaultSensitivity: loaded.distill.defaultSensitivity,
            captureAudio: loaded.distill.captureAudio,
            autoStartOnPlay: loaded.distill.autoStartOnPlay,
            autoFinalizeOnLessonSwitch: loaded.distill.autoFinalizeOnLessonSwitch
          });
          baseDraftRef.current = loadedDraft;
          setDraft(loadedDraft);
        }
        setLoadState('ready');
      })
      .catch(() => {
        if (seq !== loadSeqRef.current) return;
        setLoadState('ready');
      });
    return () => {
      loadSeqRef.current += 1;
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      previousFocusRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, saving]);

  useEffect(() => {
    if (!open || loadState !== 'ready') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const target = dialog.querySelector<HTMLElement>(
      'button[role="radio"][aria-checked="true"], input:not(:disabled), button:not(:disabled)'
    );
    target?.focus();
  }, [open, loadState]);

  if (!open || typeof document === 'undefined' || !document.body) return null;

  const updateDraft = <K extends keyof StrategyDraft>(key: K, value: StrategyDraft[K]): void => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setSaved(false);
    setError(null);
  };

  const applyProfile = (id: DistillContentPresetId): void => {
    const preset = resolveDistillPresetParams(id);
    setDraft((previous) => ({
      ...previous,
      contentProfile: id,
      contentUseAdvanced: false,
      detectionMode:
        preset.detectionMode === 'audio_only' ? previous.detectionMode : preset.detectionMode,
      sensitivity: preset.sensitivity
    }));
    setSaved(false);
    setError(null);
  };

  const handleSave = async (): Promise<void> => {
    if (saving || !intervalValid || !maxFramesValid) return;
    setError(null);
    setSaving(true);
    try {
      const fresh = await onGetSettingsRef.current().catch(() => null);
      const freshDraft = fresh
        ? draftFromValues({
            contentProfile: fresh.distill.contentProfile,
            contentUseAdvanced: fresh.distill.contentUseAdvanced,
            detectionMode: fresh.distill.defaultDetectionMode,
            defaultIntervalSeconds: fresh.distill.defaultIntervalSeconds,
            defaultMaxFrames: fresh.distill.defaultMaxFrames,
            defaultSensitivity: fresh.distill.defaultSensitivity,
            captureAudio: fresh.distill.captureAudio,
            autoStartOnPlay: fresh.distill.autoStartOnPlay,
            autoFinalizeOnLessonSwitch: fresh.distill.autoFinalizeOnLessonSwitch
          })
        : baseDraftRef.current;
      const merged = mergeSettingsFields(draft, baseDraftRef.current, freshDraft);
      const distillPatch: NonNullable<UpdateSettingsInput['distill']> = {};
      if (merged.patch.contentProfile !== undefined)
        distillPatch.contentProfile = merged.patch.contentProfile;
      if (merged.patch.contentUseAdvanced !== undefined)
        distillPatch.contentUseAdvanced = merged.patch.contentUseAdvanced;
      if (merged.patch.detectionMode !== undefined) {
        distillPatch.defaultDetectionMode = merged.patch.detectionMode;
      }
      if (merged.patch.intervalSeconds !== undefined) {
        distillPatch.defaultIntervalSeconds = Number(merged.patch.intervalSeconds);
      }
      if (merged.patch.defaultMaxFrames !== undefined) {
        const raw = merged.patch.defaultMaxFrames.trim();
        distillPatch.defaultMaxFrames = raw === '' ? 0 : Number(raw);
      }
      if (merged.patch.sensitivity !== undefined) {
        distillPatch.defaultSensitivity = merged.patch.sensitivity;
      }
      if (merged.patch.captureAudio !== undefined) {
        distillPatch.captureAudio = merged.patch.captureAudio;
      }
      if (merged.patch.autoStartOnPlay !== undefined) {
        distillPatch.autoStartOnPlay = merged.patch.autoStartOnPlay;
      }
      if (merged.patch.autoFinalizeOnLessonSwitch !== undefined) {
        distillPatch.autoFinalizeOnLessonSwitch = merged.patch.autoFinalizeOnLessonSwitch;
      }

      if (Object.keys(distillPatch).length === 0) {
        baseDraftRef.current = merged.nextLocal;
        setDraft(merged.nextLocal);
        if (merged.conflicts.length > 0) {
          setError(
            `以下设置已被另一窗口更新：${merged.conflicts
              .map((key) => STRATEGY_FIELD_LABELS[key])
              .join('、')}。已填入最新值，未覆盖对方修改，请确认后再保存。`
          );
          setSaved(false);
          return;
        }
        setSaved(true);
        closeTimerRef.current = window.setTimeout(() => {
          closeTimerRef.current = null;
          onClose();
        }, 300);
        return;
      }

      const result = await onUpdateSettings({ distill: distillPatch });
      if (!result.ok || result.persisted === false || !result.settings) {
        setError(
          result.error ||
            result.warning ||
            (!result.persisted ? '配置未写入磁盘，策略修改未生效，请重试' : '策略保存失败，请重试')
        );
        return;
      }
      const savedDraft = draftFromValues({
        contentProfile: result.settings.distill.contentProfile,
        contentUseAdvanced: result.settings.distill.contentUseAdvanced,
        detectionMode: result.settings.distill.defaultDetectionMode,
        defaultIntervalSeconds: result.settings.distill.defaultIntervalSeconds,
        defaultMaxFrames: result.settings.distill.defaultMaxFrames,
        defaultSensitivity: result.settings.distill.defaultSensitivity,
        captureAudio: result.settings.distill.captureAudio,
        autoStartOnPlay: result.settings.distill.autoStartOnPlay,
        autoFinalizeOnLessonSwitch: result.settings.distill.autoFinalizeOnLessonSwitch
      });
      baseDraftRef.current = savedDraft;
      setDraft(savedDraft);
      if (merged.conflicts.length > 0) {
        onToast(
          'info',
          `已保存其它策略；${merged.conflicts
            .map((key) => `${STRATEGY_FIELD_LABELS[key]}采用最新值`)
            .join('，')}`
        );
      } else {
        onToast('success', '后台蒸馏策略已保存，仅对后续任务生效');
      }
      setSaved(true);
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
      }, 450);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="sa-overlay-veil distill-strategy-overlay"
      role="presentation"
      data-testid="distill-strategy-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="sa-overlay-card distill-strategy-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="distill-strategy-title"
        aria-describedby="distill-strategy-scope"
        data-testid="distill-strategy-modal"
      >
        <div className="sa-overlay-head distill-strategy-head">
          <div>
            <h2 id="distill-strategy-title" className="sa-overlay-title">
              后台蒸馏 · 快捷策略
            </h2>
            <p className="sa-overlay-subtitle">
              直接调整后台抓帧策略、采样间隔与画面变化幅度，复用现有设置与校验。
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => {
              if (!saving) onClose();
            }}
            disabled={saving}
            aria-label="关闭快捷策略弹框"
            data-testid="strategy-close"
          >
            <CloseIcon size={13} />
          </button>
        </div>

        <div className="distill-strategy-body">
          <div
            className={`distill-strategy-scope${active ? ' is-active' : ''}`}
            id="distill-strategy-scope"
            data-testid="strategy-scope-note"
          >
            <strong>
              {active ? '当前任务运行中 · 修改仅对后续任务生效' : '保存后用于下一次启动'}
            </strong>
            <span>
              {active
                ? `当前任务继续使用启动时参数（${modeLabel(autoCapture?.mode ?? 'scene')} · ${autoCapture?.intervalSeconds ?? 10}s · ${sensitivityLabel(autoCapture?.sensitivity ?? 'medium')} · 切课自动封口${
                    autoCapture?.autoFinalizeOnLessonSwitch === false ? '关' : '开'
                  }）；切课行为同样保持启动时快照。取消不会写入配置。`
                : '正在运行的后台蒸馏保持启动时参数（含切课自动封口开关）；新启动的后台蒸馏使用保存后的全部策略，取消不会写入配置。'}
            </span>
          </div>

          {loadState === 'loading' ? (
            <p className="distill-strategy-loading" role="status">
              正在读取当前策略…
            </p>
          ) : null}

          <fieldset className="distill-strategy-fieldset" disabled={busy}>
            <legend>内容场景</legend>
            <div className="distill-profile-grid" role="radiogroup" aria-label="内容场景">
              {(
                [
                  ['slides', '课件 / 网课 PPT', '捕捉翻页、板书和图表'],
                  ['talking_head', '口播 / 播客 / 访谈', '以听为主，只留少量画面'],
                  ['short_action', '短视频 / 实操 / 烘焙', '捕捉快速变化的操作步骤'],
                  ['code_demo', '代码 / 软件演示 / 录屏', '保留界面细节和小字'],
                  ['long_lecture', '长讲座 / 会议 / 纪录片', '均匀采样，控制截图数量'],
                  ['audio_only', '纯音频 / 仅转文字', '网页采集跳过截图，专注转写']
                ] as const
              ).map(([id, label, detail]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={draft.contentProfile === id}
                  className={`distill-strategy-choice${draft.contentProfile === id ? ' is-selected' : ''}`}
                  onClick={() => applyProfile(id)}
                >
                  {profileIcon(id)}
                  <strong>{label}</strong>
                  <span>{detail}</span>
                </button>
              ))}
            </div>
          </fieldset>
          <details>
            <summary>高级参数微调</summary>
            <fieldset className="distill-strategy-fieldset" disabled={busy}>
              <legend>抓帧策略</legend>
              <div className="distill-strategy-choice-grid" role="radiogroup" aria-label="抓帧策略">
                {MODE_OPTIONS.map((option) => {
                  const selected = draft.detectionMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`distill-strategy-choice${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        updateDraft('detectionMode', option.value);
                        setDraft((previous) => ({ ...previous, contentUseAdvanced: true }));
                      }}
                      data-testid={`strategy-mode-${option.value}`}
                    >
                      <strong>{option.label}</strong>
                      <span>{option.detail}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <div className="distill-strategy-field">
              <label htmlFor="distill-strategy-interval">固定间隔采样（秒）</label>
              <div className="distill-strategy-interval-row">
                <input
                  id="distill-strategy-interval"
                  className={`paper-input narrow mono${intervalTouched && intervalError ? ' is-invalid' : ''}`}
                  type="number"
                  min={MIN_DISTILL_INTERVAL_SECONDS}
                  max={MAX_DISTILL_INTERVAL_SECONDS}
                  step={1}
                  inputMode="numeric"
                  value={draft.intervalSeconds}
                  disabled={busy}
                  aria-invalid={Boolean(intervalTouched && intervalError)}
                  aria-describedby="distill-strategy-interval-hint"
                  onChange={(event) => {
                    setIntervalTouched(true);
                    updateDraft('intervalSeconds', event.target.value);
                    setDraft((previous) => ({ ...previous, contentUseAdvanced: true }));
                  }}
                  data-testid="strategy-interval"
                />
                <span id="distill-strategy-interval-hint" className="distill-strategy-hint">
                  3–120 秒；预设自带更快的采样节奏，高级微调开启后按此值覆盖。
                </span>
              </div>
              {intervalTouched && intervalError ? (
                <p
                  className="distill-strategy-error"
                  role="alert"
                  data-testid="strategy-interval-error"
                >
                  {intervalError}
                </p>
              ) : null}
            </div>

            <div className="distill-strategy-field">
              <label htmlFor="distill-strategy-max-frames">默认最大帧数</label>
              <div className="distill-strategy-interval-row">
                <input
                  id="distill-strategy-max-frames"
                  className={`paper-input narrow mono${!maxFramesValid ? ' is-invalid' : ''}`}
                  type="number"
                  min={MIN_DISTILL_MAX_FRAMES}
                  max={MAX_DISTILL_MAX_FRAMES}
                  step={1}
                  inputMode="numeric"
                  value={draft.defaultMaxFrames}
                  disabled={busy}
                  aria-invalid={!maxFramesValid}
                  aria-describedby="distill-strategy-max-frames-hint"
                  onChange={(event) => updateDraft('defaultMaxFrames', event.target.value)}
                  data-testid="strategy-max-frames"
                />
                <span id="distill-strategy-max-frames-hint" className="distill-strategy-hint">
                  0 = 不限，仅靠视觉去重控量。
                </span>
              </div>
              {!maxFramesValid ? (
                <p
                  className="distill-strategy-error"
                  role="alert"
                  data-testid="strategy-max-frames-error"
                >
                  {maxFramesError}
                </p>
              ) : null}
            </div>

            <fieldset className="distill-strategy-fieldset" disabled={busy}>
              <legend>画面变化幅度（灵敏度）</legend>
              <div
                className="distill-strategy-choice-grid"
                role="radiogroup"
                aria-label="画面变化幅度"
              >
                {SENSITIVITY_OPTIONS.map((option) => {
                  const selected = draft.sensitivity === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`distill-strategy-choice${selected ? ' is-selected' : ''}`}
                      onClick={() => {
                        updateDraft('sensitivity', option.value);
                        setDraft((previous) => ({ ...previous, contentUseAdvanced: true }));
                      }}
                      data-testid={`strategy-sensitivity-${option.value}`}
                    >
                      <strong>{option.label}</strong>
                      <span>{option.detail}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </details>

          <div className="distill-strategy-checks">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.captureAudio}
                disabled={busy}
                onChange={(event) => updateDraft('captureAudio', event.target.checked)}
                data-testid="strategy-capture-audio"
              />
              <span>后台蒸馏默认同步采集媒体音频（音频场景会自动开启）</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.autoStartOnPlay}
                disabled={busy}
                onChange={(event) => updateDraft('autoStartOnPlay', event.target.checked)}
                data-testid="strategy-auto-start"
              />
              <span>打开媒体页并开始播放时自动开启后台蒸馏</span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={draft.autoFinalizeOnLessonSwitch}
                disabled={busy}
                onChange={(event) =>
                  updateDraft('autoFinalizeOnLessonSwitch', event.target.checked)
                }
                data-testid="strategy-auto-finalize"
              />
              <span>切换来源时自动安全封口上一段后台蒸馏</span>
            </label>
          </div>

          {error ? (
            <p className="distill-strategy-error" role="alert" data-testid="strategy-save-error">
              {error}
            </p>
          ) : null}
        </div>

        <div className="sa-overlay-actions distill-strategy-actions">
          <StableActionButton
            className="ghost-button compact distill-strategy-cancel"
            idleLabel="取消"
            disabled={saving}
            onClick={onClose}
            data-testid="strategy-cancel"
          />
          <StableActionButton
            className="paper-button primary compact distill-strategy-save"
            idleLabel="保存策略"
            busyLabel="保存中…"
            doneLabel="已保存"
            phase={saving ? 'busy' : saved ? 'done' : 'idle'}
            disabled={busy || !intervalValid || !maxFramesValid}
            onClick={() => void handleSave()}
            data-testid="strategy-save"
          />
        </div>
      </div>
    </div>,
    document.body
  );
}

export default DistillStrategyModal;
