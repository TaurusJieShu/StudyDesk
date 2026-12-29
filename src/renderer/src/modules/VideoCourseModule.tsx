import '../styles/workbench-polish.css';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactElement
} from 'react';
import type { AppState, ViewportBounds, WebOpCommand, WebOpResult } from '../../../shared/ipc';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CrosshairIcon,
  ExpandIcon,
  GlobeCookieIcon,
  HighlightIcon,
  PauseIcon,
  PlayIcon,
  PopoutIcon,
  QuoteIcon,
  RefreshIcon,
  SlidersIcon,
  SplitPaneIcon,
  TheaterIcon,
  VolumeMuteIcon,
  VolumeOnIcon,
  WaveIcon
} from '../ui/Icons';
import { StableActionButton } from '../ui/StableActionButton';
import { desktopShortcutLabels, resolveDesktopPlatform } from '../../../shared/shortcutLabels';
import { formatShortcutLabel, isImeComposingKeyEvent } from '../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../features/shortcuts/effectiveShortcuts';

interface VideoCourseModuleProps {
  state: AppState | null;
  surfaceMode: ModuleSurfaceMode;
  splitOrientation?: 'horizontal' | 'vertical';
  nativeViewVisible: boolean;
  uiZoomFactor?: number;
  focusAddressNonce?: number;
  onConsumeFocusAddress?: () => void;
  onSetBounds: (bounds: ViewportBounds) => void;
  onOpenCourse: (url: string) => Promise<boolean>;
  onReloadCourse: () => void;
  onStartSelection: () => void;
  onRequestAudio: () => void;
  onRunWebOp: (command: WebOpCommand) => Promise<WebOpResult>;
  onToggleFocus: () => void;
  onFit16x9?: () => void;
  onDetachWindow?: () => void;
  onOpenDistillStrategy?: () => void;
}

const PRESET_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

export type SpeedMenuLayoutMode = 'inline' | 'overlay';

export interface SpeedMenuLayout {
  mode: SpeedMenuLayoutMode;
  rows: 1 | 2;
  style?: CSSProperties;
}

/**
 * B06: choose speed menu placement from measured toolbar geometry.
 * - Wide enough to the left of the speed control -> clean single row expanding left.
 * - Narrow -> compact strip/pills overlaid strictly on the address-bar vertical
 *   band (between nav buttons on the left and window actions on the right), so
 *   it NEVER collides with `.browser-nav-btns` and NEVER extends downward into
 *   the native `WebContentsView` video area.
 */
export function resolveSpeedMenuLayout(input: {
  anchorLeft: number;
  anchorRight: number;
  barLeft: number;
  barRight: number;
  barTop: number;
  barBottom: number;
  addressTop?: number;
  addressHeight?: number;
  navRight?: number | null;
  windowActionsLeft?: number | null;
}): SpeedMenuLayout {
  const leftSafe = input.navRight != null ? input.navRight + 6 : input.barLeft + 10;
  const rightSafe =
    input.windowActionsLeft != null ? input.windowActionsLeft - 6 : input.barRight - 10;
  const spaceLeftOfAnchor = input.anchorLeft - leftSafe;
  // Single-row inline menu needs ~392px; require comfortable margin.
  if (spaceLeftOfAnchor >= 408 && input.anchorLeft > leftSafe) {
    return { mode: 'inline', rows: 1 };
  }
  const top = Math.min(
    input.barBottom - 28 - 4,
    input.addressTop ?? input.barTop + 5
  );
  const maxHeight = Math.max(24, Math.min(28, input.barBottom - 4 - top));
  const left = leftSafe;
  const right = Math.max(left + 120, rightSafe);
  const width = Math.max(120, right - left);
  const rows: 1 | 2 = width >= 292 ? 1 : 2;
  const boxHeight = rows === 2 ? 30 : maxHeight;
  const resolvedTop = Math.max(input.barTop + 3, Math.min(top, input.barBottom - boxHeight - 3));
  return {
    mode: 'overlay',
    rows,
    style: {
      position: 'fixed',
      left: `${Math.round(left)}px`,
      top: `${Math.round(resolvedTop)}px`,
      width: `${Math.round(width)}px`,
      height: `${Math.round(boxHeight)}px`,
      maxHeight: `${Math.round(boxHeight)}px`
    }
  };
}

export function formatCourseZoomResetTooltip(
  binding: string | null | undefined,
  platform?: string
): string {
  const label = binding ? formatShortcutLabel(binding, platform) : '';
  const resolved = label && label !== '未分配' ? label : '';
  return resolved
    ? `当前媒体页缩放，点击重置为 100%（${resolved}）`
    : '当前媒体页缩放，点击重置为 100%';
}

/**
 * Self-contained Web Course & Page Operations module.
 * - Clean address bar with subtle Cookie icon (tooltip carries details),
 *   speaker output mute toggle (mutes speakers without interrupting audio capture),
 *   full video speed slow-down / speed-up (`0.5x–3.0x`), and transient zoom badge.
 * - Background auto-distill lives cleanly in the TopBar capsule so this bar stays calm.
 */
export function VideoCourseModule({
  state,
  surfaceMode,
  splitOrientation = 'horizontal',
  nativeViewVisible,
  uiZoomFactor = 1,
  focusAddressNonce = 0,
  onConsumeFocusAddress,
  onSetBounds,
  onOpenCourse,
  onReloadCourse,
  onStartSelection,
  onRequestAudio,
  onRunWebOp,
  onToggleFocus,
  onFit16x9,
  onDetachWindow,
  onOpenDistillStrategy
}: VideoCourseModuleProps): ReactElement {
  const shortcuts = desktopShortcutLabels();
  const effectiveShortcuts = useEffectiveShortcuts();
  const courseZoomResetTooltip = formatCourseZoomResetTooltip(
    effectiveShortcuts['workbench.courseZoomReset'],
    resolveDesktopPlatform()
  );
  const slotRef = useRef<HTMLDivElement>(null);
  const browserBarRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const speedRef = useRef<HTMLDivElement>(null);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [speedMenuLayout, setSpeedMenuLayout] = useState<SpeedMenuLayout>({
    mode: 'inline',
    rows: 1
  });
  const [address, setAddress] = useState('');
  const [editingAddress, setEditingAddress] = useState(false);
  const [toolsVisible, setToolsVisible] = useState(false);

  const courseUrl = state?.course.url ?? '';
  const nav = state?.browserNav;
  const playback = state?.playback;
  const audio = state?.audio;
  const courseZoom = nav?.zoomFactor ?? 1;
  const isCourseZoomed = Math.abs(courseZoom - 1) > 0.01;
  const theaterActive = Boolean(nav?.theaterActive);
  const outputMuted = Boolean(state?.outputMuted ?? nav?.outputMuted);

  useEffect(() => {
    if (!editingAddress) setAddress(courseUrl);
  }, [courseUrl, editingAddress]);

  const onConsumeFocusAddressRef = useRef(onConsumeFocusAddress);
  onConsumeFocusAddressRef.current = onConsumeFocusAddress;

  useEffect(() => {
    if (!focusAddressNonce) return;
    // Collapse the web-ops helper bar first; while `toolsVisible` is true the address
    // input is unmounted. Once mounted, focus+select and consume the one-shot request.
    setToolsVisible(false);
    let cancelled = false;
    let frame = 0;
    let attempts = 0;
    const focusWhenMounted = (): void => {
      if (cancelled) return;
      const input = addressRef.current;
      if (!input) {
        if (attempts < 10) {
          attempts += 1;
          frame = window.requestAnimationFrame(focusWhenMounted);
        }
        return;
      }
      input.focus();
      input.select();
      onConsumeFocusAddressRef.current?.();
    };
    frame = window.requestAnimationFrame(focusWhenMounted);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [focusAddressNonce]);

  useEffect(() => {
    if (!toolsVisible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingKeyEvent(event)) return;
      event.preventDefault();
      setToolsVisible(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toolsVisible]);

  useEffect(() => {
    if (!speedMenuOpen) return;
    const updateLayout = (): void => {
      const barEl = browserBarRef.current;
      const anchorEl = speedRef.current;
      if (!barEl || !anchorEl || typeof barEl.getBoundingClientRect !== 'function') return;
      const barRect = barEl.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      if (!barRect.width || !anchorRect.width) return;
      const navBtnsEl = barEl.querySelector('.browser-nav-btns');
      const windowActionsEl = barEl.querySelector('.module-window-actions');
      const addressEl = barEl.querySelector('.browser-address-form');
      const navRect = navBtnsEl?.getBoundingClientRect();
      const actionsRect = windowActionsEl?.getBoundingClientRect();
      const addressRect = addressEl?.getBoundingClientRect();
      setSpeedMenuLayout(
        resolveSpeedMenuLayout({
          anchorLeft: anchorRect.left,
          anchorRight: anchorRect.right,
          barLeft: barRect.left,
          barRight: barRect.right,
          barTop: barRect.top,
          barBottom: barRect.bottom,
          ...(addressRect && addressRect.width > 0
            ? { addressTop: addressRect.top, addressHeight: addressRect.height }
            : {}),
          navRight: navRect && navRect.width > 0 ? navRect.right : null,
          windowActionsLeft:
            actionsRect && actionsRect.width > 0 ? actionsRect.left : null
        })
      );
    };
    updateLayout();
    const onPointerDown = (event: PointerEvent): void => {
      if (!speedRef.current?.contains(event.target as Node)) setSpeedMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setSpeedMenuOpen(false);
        speedRef.current
          ?.querySelector<HTMLButtonElement>('[data-testid="btn-speed-rate"]')
          ?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', updateLayout);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', updateLayout);
    };
  }, [speedMenuOpen]);

  useEffect(() => {
    const syncBounds = (): void => {
      const el = slotRef.current;
      if (!el || !nativeViewVisible) {
        onSetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
        return;
      }
      const rect = el.getBoundingClientRect();
      const width = Math.max(0, rect.width);
      const height = Math.max(0, rect.height);
      onSetBounds({
        x: rect.left,
        y: rect.top,
        width,
        height,
        visible: width >= 40 && height >= 40
      });
    };

    syncBounds();
    const raf = window.requestAnimationFrame(syncBounds);
    const el = slotRef.current;
    const observer =
      typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(() => syncBounds()) : null;
    if (observer && el) observer.observe(el);
    window.addEventListener('resize', syncBounds);
    return () => {
      window.cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', syncBounds);
    };
  }, [nativeViewVisible, onSetBounds, uiZoomFactor, splitOrientation, toolsVisible, surfaceMode]);

  useEffect(() => {
    return () => {
      onSetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
    };
  }, [onSetBounds]);

  const submitAddress = (event: FormEvent): void => {
    event.preventDefault();
    if (!address.trim()) return;
    setEditingAddress(false);
    addressRef.current?.blur();
    void onOpenCourse(address.trim());
  };

  const currentRate = Math.round((nav?.playbackRate ?? 1) * 100) / 100;
  const rateLabel = `${Number.isInteger(currentRate) ? `${currentRate}` : currentRate.toFixed(2).replace(/0$/, '')}x`;

  const webOpsBar = (
    <div
      className="webops-bar sa-floating-bar webops-browser-bar"
      role="toolbar"
      aria-label="网页标注与辅助工具栏"
      data-testid="webops-floating-bar"
    >
      {surfaceMode !== 'docked' ? (
        <>
          <div className="webops-group">
            <button
              className="paper-button primary compact"
              type="button"
              onClick={onStartSelection}
              disabled={Boolean(state?.selectionActive)}
              title="框选媒体画面落卡（快捷键 S）"
            >
              <CrosshairIcon size={13} />
              框选
              <kbd>S</kbd>
            </button>
            <button
              className="paper-button compact"
              type="button"
              onClick={onRequestAudio}
              disabled={Boolean(audio?.grabbing)}
              title="抓取最近 30 秒音频并转写（快捷键 A）"
            >
              <WaveIcon size={13} />
              录30s
              <kbd>A</kbd>
            </button>
          </div>
          <div className="webops-divider" aria-hidden="true" />
        </>
      ) : null}

      <div className="webops-group">
        <button
          className="ghost-button compact"
          type="button"
          disabled={!courseUrl}
          onClick={() => void onRunWebOp({ op: 'highlight-selection', color: 'sage' })}
          title="在当前网页选中文字上直接高亮标记并保存到学习台"
          data-testid="btn-web-highlight"
        >
          <HighlightIcon size={13} />
          高亮选区
        </button>
        <button
          className="ghost-button compact"
          type="button"
          disabled={!courseUrl}
          onClick={() => void onRunWebOp({ op: 'extract-selection' })}
          title="提取当前网页选中文本到剪贴板与摘录"
          data-testid="btn-web-extract"
        >
          <QuoteIcon size={13} />
          摘录文本
        </button>
      </div>

      {playback?.found ? (
        <>
          <div className="webops-divider" aria-hidden="true" />
          <div className="webops-group">
            <button
              className="icon-button"
              type="button"
              onClick={() => void onRunWebOp({ op: 'toggle-play' })}
              aria-label={playback.paused ? '播放视频' : '暂停视频'}
              title={playback.paused ? '播放' : '暂停'}
            >
              {playback.paused ? <PlayIcon size={13} /> : <PauseIcon size={13} />}
            </button>
            <button
              className="ghost-button compact mono"
              type="button"
              onClick={() => void onRunWebOp({ op: 'seek-delta', deltaSeconds: -10 })}
              title="回退 10 秒"
            >
              -10s
            </button>
          </div>
        </>
      ) : null}

      <div className="webops-divider" aria-hidden="true" />
      <div className="webops-group">
        <span className="webops-label">网页缩放</span>
        <button
          className="ghost-button compact mono"
          type="button"
          onClick={() => void onRunWebOp({ op: 'zoom-step', delta: -0.1 })}
          aria-label="缩小媒体页"
        >
          −
        </button>
        <button
          className="ghost-button compact mono"
          type="button"
          onClick={() => void onRunWebOp({ op: 'zoom-reset' })}
          data-testid={isCourseZoomed ? 'course-zoom-controls' : undefined}
        >
          {Math.round(courseZoom * 100)}%
        </button>
        <button
          className="ghost-button compact mono"
          type="button"
          onClick={() => void onRunWebOp({ op: 'zoom-step', delta: 0.1 })}
          aria-label="放大媒体页"
        >
          +
        </button>
      </div>

      {onOpenDistillStrategy ? (
        <>
          <div className="webops-divider" aria-hidden="true" />
          <button
            className="ghost-button compact"
            type="button"
            onClick={() => {
              setToolsVisible(false);
              onOpenDistillStrategy();
            }}
            title="快捷修改后台蒸馏策略、采样间隔和画面变化幅度"
            data-testid="btn-open-distill-strategy"
          >
            <SlidersIcon size={13} />
            蒸馏策略
          </button>
        </>
      ) : null}
    </div>
  );

  return (
    <section
      className={`video-module is-${surfaceMode}${splitOrientation === 'vertical' ? ' is-widescreen' : ''}`}
      aria-label="媒体页与播放控制区"
      data-testid="video-module"
    >
      <div className="browser-bar" ref={browserBarRef}>
        {toolsVisible ? (
          webOpsBar
        ) : (
          <>
            <div className="browser-nav-btns">
              <button
                className="icon-button"
                type="button"
                disabled={!nav?.canGoBack}
                onClick={() => void onRunWebOp({ op: 'back' })}
                aria-label="后退"
                title="后退"
              >
                <ArrowLeftIcon size={13} />
              </button>
              <button
                className="icon-button"
                type="button"
                disabled={!nav?.canGoForward}
                onClick={() => void onRunWebOp({ op: 'forward' })}
                aria-label="前进"
                title="前进"
              >
                <ArrowRightIcon size={13} />
              </button>
              <button
                className="icon-button"
                type="button"
                onClick={onReloadCourse}
                aria-label="刷新媒体页"
                title={`刷新（${shortcuts.mod}R）`}
              >
                <RefreshIcon size={13} />
              </button>
            </div>

            <form className="browser-address-form" onSubmit={submitAddress}>
              <input
                ref={addressRef}
                className="browser-address-input"
                type="text"
                inputMode="url"
                spellCheck={false}
                placeholder="输入媒体页地址，回车打开"
                aria-label="媒体页地址栏"
                value={address}
                onFocus={() => setEditingAddress(true)}
                onBlur={() => setEditingAddress(false)}
                onChange={(event) => setAddress(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    if (
                      event.defaultPrevented ||
                      event.nativeEvent.defaultPrevented ||
                      isImeComposingKeyEvent(event.nativeEvent)
                    ) {
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    setEditingAddress(false);
                    setAddress(courseUrl);
                    addressRef.current?.blur();
                  }
                }}
              />
              {nav && nav.cookieCount > 0 ? (
                <span
                  className={`cookie-dot-indicator${nav.cookieSource === 'chrome-synced' ? ' is-synced' : ''}`}
                  title={
                    nav.cookieSource === 'chrome-synced'
                      ? `已同步本机 Chrome 登录会话（${nav.cookieCount} 项 Cookie 持久保留）`
                      : `登录会话已持久保留（${nav.cookieCount} 项 Cookie）`
                  }
                  aria-label="登录会话已持久保留"
                >
                  <GlobeCookieIcon size={12} />
                </span>
              ) : null}
            </form>

            {/* Playback speed slow-down / speed-up + speaker output mute */}
            <div className="video-micro-controls">
              <div className="speed-menu-anchor" ref={speedRef}>
                <div className="speed-control" role="group" aria-label="视频播放倍速">
                  <button
                    className="speed-step-btn"
                    type="button"
                    disabled={!courseUrl || currentRate <= 0.5}
                    onClick={() => void onRunWebOp({ op: 'step-rate', delta: -0.25 })}
                    aria-label="降低播放速度"
                    title="减速 -0.25x（最低 0.5x）"
                    data-testid="btn-speed-down"
                  >
                    −
                  </button>
                  <StableActionButton
                    className={`speed-value-btn mono${Math.abs(currentRate - 1) > 0.01 ? ' is-custom' : ''}`}
                    idleLabel={rateLabel}
                    reserveLabels={[
                      '0.5x',
                      '0.75x',
                      '1x',
                      '1.25x',
                      '1.5x',
                      '1.75x',
                      '2x',
                      '2.25x',
                      '2.5x',
                      '2.75x',
                      '3x'
                    ]}
                    disabled={!courseUrl}
                    onClick={() => setSpeedMenuOpen((open) => !open)}
                    aria-haspopup="menu"
                    aria-expanded={speedMenuOpen}
                    title="选择播放倍速"
                    data-testid="btn-speed-rate"
                  />
                  <button
                    className="speed-step-btn"
                    type="button"
                    disabled={!courseUrl || currentRate >= 3}
                    onClick={() => void onRunWebOp({ op: 'step-rate', delta: 0.25 })}
                    aria-label="提高播放速度"
                    title="加速 +0.25x（最高 3.0x）"
                    data-testid="btn-speed-up"
                  >
                    +
                  </button>
                </div>
                {speedMenuOpen ? (
                  <div
                    className={`speed-menu${speedMenuLayout.mode === 'overlay' ? ' is-overlay is-compact' : ''}${speedMenuLayout.rows === 2 ? ' is-two-rows' : ''}`}
                    style={speedMenuLayout.style}
                    role="menu"
                    aria-label="选择播放倍速"
                    data-layout={speedMenuLayout.mode}
                    data-rows={speedMenuLayout.rows}
                  >
                    {PRESET_RATES.map((rate) => {
                      const selected = Math.abs(rate - currentRate) < 0.005;
                      return (
                        <button
                          key={rate}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          className={selected ? 'is-selected' : ''}
                          onClick={() => {
                            setSpeedMenuOpen(false);
                            speedRef.current
                              ?.querySelector<HTMLButtonElement>('[data-testid="btn-speed-rate"]')
                              ?.focus();
                            void onRunWebOp({ op: 'set-rate', rate });
                          }}
                        >
                          {rate}x
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <button
                className={`icon-button${outputMuted ? ' is-muted' : ''}`}
                type="button"
                aria-pressed={outputMuted}
                onClick={() => void onRunWebOp({ op: 'toggle-output-mute' })}
                aria-label={
                  outputMuted ? '取消媒体音频输出静音' : '静音媒体音频输出（不影响后台采集）'
                }
                title={
                  outputMuted
                    ? '已静音扬声器外放（后台音频采集与 ASR 仍正常进行），点击恢复声音'
                    : '静音媒体扬声器外放（不中断后台音频抓取与 ASR）'
                }
                data-testid="btn-output-mute"
              >
                {outputMuted ? <VolumeMuteIcon size={13} /> : <VolumeOnIcon size={13} />}
              </button>

              <span className="video-zoom-slot">
                {isCourseZoomed ? (
                  <StableActionButton
                    className="transient-zoom-chip mono"
                    idleLabel={`${Math.round(courseZoom * 100)}%`}
                    reserveLabels={[
                      '67%',
                      '75%',
                      '80%',
                      '90%',
                      '100%',
                      '110%',
                      '125%',
                      '150%',
                      '175%',
                      '200%'
                    ]}
                    onClick={() => void onRunWebOp({ op: 'zoom-reset' })}
                    title={courseZoomResetTooltip}
                    data-testid="course-zoom-controls"
                  />
                ) : null}
              </span>
            </div>
          </>
        )}

        <div className="module-window-actions">
          <button
            className={`icon-button${theaterActive ? ' is-active' : ''}`}
            type="button"
            disabled={!courseUrl}
            aria-pressed={theaterActive}
            onClick={() => void onRunWebOp({ op: 'toggle-theater' })}
            aria-label={theaterActive ? '退出影院铺满' : '影院铺满视频（去除网页边栏与黑边）'}
            title={theaterActive ? '退出影院铺满，恢复完整网页' : '影院铺满视频（去侧栏/黑边）'}
            data-testid="btn-video-theater"
          >
            <TheaterIcon size={13} />
          </button>
          {surfaceMode === 'docked' && splitOrientation === 'vertical' && onFit16x9 ? (
            <button
              className="ghost-button compact mono"
              type="button"
              onClick={onFit16x9}
              title="按当前宽度自动贴合 16:9 横屏比例，消除上下黑边"
              data-testid="btn-fit-16x9"
            >
              16:9
            </button>
          ) : null}
          <button
            className={`icon-button${toolsVisible ? ' is-active' : ''}`}
            type="button"
            aria-pressed={toolsVisible}
            onClick={() => setToolsVisible((v) => !v)}
            aria-label={toolsVisible ? '收起网页标注与播控条' : '展开网页标注与播控条'}
            title={toolsVisible ? '收起网页辅助条' : '网页高亮 / 摘录 / 缩放与播控'}
            data-testid="toggle-webops-bar"
          >
            <SlidersIcon size={13} />
          </button>
          {surfaceMode !== 'detached' ? (
            <button
              className="icon-button"
              type="button"
              onClick={onToggleFocus}
              aria-label={surfaceMode === 'focused' ? '返回分屏学习台' : '单独放大媒体页'}
              title={surfaceMode === 'focused' ? '返回分屏学习台' : '单独放大媒体页'}
              data-testid="toggle-video-focus"
            >
              {surfaceMode === 'focused' ? <SplitPaneIcon size={13} /> : <ExpandIcon size={13} />}
            </button>
          ) : null}
          {onDetachWindow && surfaceMode !== 'detached' ? (
            <button
              className="icon-button"
              type="button"
              onClick={onDetachWindow}
              aria-label="独立窗口打开"
              title="独立窗口打开"
            >
              <PopoutIcon size={13} />
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={slotRef}
        className={`course-viewport-slot${nativeViewVisible ? '' : ' is-suspended'}`}
        data-testid="course-viewport-slot"
      >
        {!nativeViewVisible ? (
          <div className="course-slot-placeholder">
            媒体页仍在后台保持登录与播放，返回学习台即可继续观看。
          </div>
        ) : null}
      </div>
    </section>
  );
}
