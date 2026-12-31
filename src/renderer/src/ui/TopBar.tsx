import { useMemo, type ReactElement } from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type { AppState, StartWebDistillInput } from '../../../shared/ipc';
import { CORE_MODULES, type ModuleId } from '../../../shared/modules';
import { DEFAULT_DISTILL_INTERVAL_SECONDS, type BrandLogoId } from '../../../shared/settings';
import { desktopShortcutLabels } from '../../../shared/shortcutLabels';
import { formatLessonLabel } from '../../../shared/url';
import { BrandLogo } from './BrandLogo';
import { CameraAutoIcon, SidebarToggleIcon, SplitPaneIcon, SplitVerticalIcon } from './Icons';
import { StableActionButton } from './StableActionButton';
import { usePlaybackClockTick } from '../features/studyDesk/playbackClockStore';

export function PlaybackTimeReadout({
  fallbackSeconds,
  fallbackDuration,
  enabled
}: {
  fallbackSeconds: number;
  fallbackDuration: number | null;
  enabled: boolean;
}): ReactElement | null {
  const tick = usePlaybackClockTick(enabled);
  const current = tick?.currentTime ?? fallbackSeconds;
  const duration = tick ? tick.duration : fallbackDuration;
  if (!Number.isFinite(current)) return null;
  const timeLabel = formatAnchor(current);
  const durationLabel = duration ? ` / ${formatAnchor(duration)}` : '';
  return (
    <>
      <span className="meta-dot hide-narrow" aria-hidden="true">
        ·
      </span>
      <span className="time-readout hide-narrow" aria-label="当前播放时间">
        {timeLabel}
        {durationLabel ? <span className="duration">{durationLabel}</span> : null}
      </span>
    </>
  );
}

interface TopBarProps {
  activeModule: ModuleId;
  state: AppState | null;
  lessonCardCount?: number;
  distillTransition?: 'starting' | 'stopping' | null;
  splitOrientation?: 'horizontal' | 'vertical';
  collapsed?: boolean;
  brandLogo?: BrandLogoId;
  onStartWebDistill: (input: StartWebDistillInput) => Promise<unknown>;
  onStopWebDistill: () => Promise<unknown>;
  onToggleSplitOrientation?: () => void;
  onNavigateTasks?: () => void;
  onToggleCollapse?: () => void;
}

/**
 * Context-Aware Slim TopBar:
 * - Course pages (`workbench` / `video` / `notes`): shows clean lesson title, subtle playback readout,
 *   1-click background distill capsule, and split layout toggle.
 * - Non-video pages (`tasks` / `vault` / `pdf` / `practice` / `settings`): completely clean drag header
 *   with ZERO video/course clutter, ZERO permanent zoom/Chrome/Agent buttons!
 * - When the sidebar is collapsed, the top bar owns the macOS traffic-light clearance,
 *   the expand button, the lightweight brand mark and the current page title.
 */
export function TopBar({
  activeModule,
  state,
  lessonCardCount,
  distillTransition = null,
  splitOrientation = 'horizontal',
  collapsed = false,
  brandLogo = 'fox',
  onStartWebDistill,
  onStopWebDistill,
  onToggleSplitOrientation,
  onNavigateTasks,
  onToggleCollapse
}: TopBarProps): ReactElement {
  const isCoursePage =
    activeModule === 'workbench' || activeModule === 'video' || activeModule === 'notes';
  const course = state?.course;
  const playback = state?.playback;
  const autoCapture = state?.autoCapture;
  const summary = state?.settingsSummary;
  const hasCourse = Boolean(course?.url);
  const activeDesc = CORE_MODULES.find((item) => item.id === activeModule);
  const shortcuts = useMemo(() => desktopShortcutLabels(), []);

  const douyinTitleUnverified =
    playback?.media?.platform === 'douyin' &&
    Boolean(playback?.media?.videoId) &&
    playback?.media?.titleVerified === false;
  const resolvedCourseTitle = douyinTitleUnverified
    ? null
    : playback?.mediaTitle || playback?.media?.title || course?.title;
  const cleanCourseTitle = hasCourse
    ? formatLessonLabel(resolvedCourseTitle, course?.url ?? '')
    : '未打开媒体页';
  const totalCards = state?.cardCount ?? 0;
  const showSplitCounts =
    hasCourse &&
    typeof lessonCardCount === 'number' &&
    totalCards > 0 &&
    lessonCardCount !== totalCards;

  const toggleBackgroundDistill = (): void => {
    if (distillTransition !== null) return;
    if (autoCapture?.active) {
      void onStopWebDistill();
    } else {
      void onStartWebDistill({
        mode: 'auto_capture',
        contentProfile: summary?.contentProfile,
        contentUseAdvanced: summary?.contentUseAdvanced,
        detectionMode: summary?.defaultDetectionMode ?? 'scene',
        sensitivity: summary?.defaultSensitivity ?? 'medium',
        intervalSeconds: summary?.defaultIntervalSeconds ?? DEFAULT_DISTILL_INTERVAL_SECONDS,
        captureAudio: summary?.captureAudio ?? true,
        asrMode: summary?.asrMode ?? 'realtime',
        url: course?.url ?? '',
        title:
          (douyinTitleUnverified
            ? undefined
            : playback?.mediaTitle || playback?.media?.title || course?.title) ||
          '媒体页自动蒸馏',
        mediaKey: playback?.mediaKey ?? playback?.media?.mediaKey ?? undefined,
        videoId: playback?.videoId ?? playback?.media?.videoId ?? undefined,
        mediaTitle: douyinTitleUnverified
          ? undefined
          : (playback?.mediaTitle ?? playback?.media?.title ?? undefined),
        mediaAuthor: playback?.mediaAuthor ?? playback?.media?.author ?? undefined,
        singleVideoUrl: playback?.singleVideoUrl ?? playback?.media?.singleVideoUrl ?? undefined,
        durationSeconds: playback?.duration ?? undefined,
        pageUrl: course?.url
      });
    }
  };

  const captureSourceText =
    autoCapture?.lastCaptureSource === 'video-canvas'
      ? '纯净视频原帧'
      : autoCapture?.lastCaptureSource === 'video-rect'
        ? '视频区域裁剪'
        : '页面视口';

  const distillTooltip = autoCapture?.active
    ? `后台自动蒸馏运行中（${captureSourceText} · 跳过 ${autoCapture.skippedDuplicates ?? 0} 重复帧${
        (autoCapture.nullFrames ?? 0) > 0 ? ` · 取帧失败 ${autoCapture.nullFrames} 次` : ''
      } · ${
        autoCapture.asrMode === 'offline'
          ? `已录 ${autoCapture.pendingAudioChunks ?? 0} 段待离线 ASR`
          : `已实时转写 ${autoCapture.transcribedSegments ?? 0} 段`
      }${
        typeof autoCapture.poolSize === 'number' && autoCapture.effectiveMaxFrames
          ? ` · 优先池 ${autoCapture.poolSize}/${autoCapture.effectiveMaxFrames} · 已择优替换 ${autoCapture.replacedFrames ?? 0} 帧`
          : autoCapture.effectiveMaxFrames
            ? ` · 画面预算 ${autoCapture.capturedFrames}/${autoCapture.effectiveMaxFrames} 帧`
            : ''
      }），不干扰前台笔记；点击停止并入待蒸馏池`
    : '一键启动后台自动蒸馏（纯净视频帧跳 + 同步音频采集，静默入池不刷屏前台笔记）';

  return (
    <header className={`topbar${isCoursePage ? ' is-course-context' : ' is-clean-context'}`}>
      <div className="topbar-left">
        {collapsed ? (
          <>
            <button
              type="button"
              className="topbar-expand-btn"
              onClick={onToggleCollapse}
              aria-label={`展开左侧栏 ${shortcuts.toggleSidebar}`}
              data-tooltip={`展开左侧栏 ${shortcuts.toggleSidebar}`}
              data-testid="topbar-expand-sidebar"
            >
              <SidebarToggleIcon size={14} />
            </button>
            <BrandLogo variant={brandLogo} size={18} className="topbar-brand-mark" />
            <span className="topbar-brand-name">StudyDesk</span>
            <span className="topbar-sep" aria-hidden="true">
              ·
            </span>
          </>
        ) : null}
        {isCoursePage ? (
          <>
            <span
              className={`course-title${hasCourse ? '' : ' is-empty'}`}
              title={douyinTitleUnverified ? course?.url || '' : course?.title || course?.url || ''}
            >
              {cleanCourseTitle}
            </span>
            {playback?.found ? (
              <PlaybackTimeReadout
                fallbackSeconds={playback.currentTime}
                fallbackDuration={playback.duration}
                enabled={isCoursePage}
              />
            ) : null}
            {totalCards > 0 || hasCourse ? (
              <>
                <span className="meta-dot hide-compact" aria-hidden="true">
                  ·
                </span>
                <span className="tonight-count hide-compact" data-testid="tonight-count">
                  {showSplitCounts ? (
                    <>
                      本节 <strong>{lessonCardCount}</strong> · 今日 {totalCards}
                    </>
                  ) : (
                    <>
                      摘录 <strong>{totalCards}</strong>
                    </>
                  )}
                </span>
              </>
            ) : null}
          </>
        ) : (
          <span className="topbar-section">{activeDesc?.label ?? '学习台'}</span>
        )}
      </div>

      <div className="topbar-right">
        {isCoursePage ? (
          <StableActionButton
            className={`distill-pill${autoCapture?.active ? ' is-running' : ''}${distillTransition ? ' is-busy' : ''}`}
            idleLabel={autoCapture?.active ? '停止蒸馏' : '后台蒸馏'}
            busyLabel={distillTransition === 'stopping' ? '停止中…' : '启动中…'}
            reserveLabels={['后台蒸馏', '停止蒸馏', '启动中…', '停止中…']}
            phase={distillTransition !== null ? 'busy' : 'idle'}
            disabled={distillTransition !== null || (!hasCourse && !autoCapture?.active)}
            icon={
              autoCapture?.active ? (
                <span className="distill-live-dot" aria-hidden="true" />
              ) : (
                <CameraAutoIcon size={13} />
              )
            }
            spinner={false}
            aria-pressed={Boolean(autoCapture?.active)}
            onClick={toggleBackgroundDistill}
            title={distillTooltip}
            data-testid="btn-auto-distill"
          />
        ) : autoCapture?.active ? (
          <StableActionButton
            className="distill-pill is-running is-subtle"
            idleLabel="后台蒸馏中"
            reserveLabels={['后台蒸馏中']}
            icon={<span className="distill-live-dot" aria-hidden="true" />}
            onClick={onNavigateTasks}
            title="后台蒸馏正在运行中，点击查看蒸馏池队列"
            data-testid="btn-active-distill"
          />
        ) : null}

        {activeModule === 'workbench' && onToggleSplitOrientation ? (
          <button
            className={`icon-button${splitOrientation === 'vertical' ? ' is-active' : ''}`}
            type="button"
            onClick={onToggleSplitOrientation}
            aria-label={splitOrientation === 'vertical' ? '切换为左右分栏' : '切换为上下宽屏'}
            title={
              splitOrientation === 'vertical'
                ? `当前上下宽屏（16:9 横屏友好），点击切回左右分栏（${shortcuts.toggleSplit}）`
                : `切换上下宽屏分栏，消除横屏视频上下黑边（${shortcuts.toggleSplit}）`
            }
            data-testid="toggle-split-orientation"
          >
            {splitOrientation === 'vertical' ? (
              <SplitPaneIcon size={14} />
            ) : (
              <SplitVerticalIcon size={14} />
            )}
          </button>
        ) : null}
      </div>
    </header>
  );
}
