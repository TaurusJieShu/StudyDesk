import '../styles/overlays-polish.css';
import { useRef, type ReactElement } from 'react';
import { CloseIcon } from './Icons';
import { desktopShortcutLabels, resolveDesktopPlatform } from '../../../shared/shortcutLabels';
import {
  formatShortcutLabel,
  resolveEffectiveShortcuts,
  type ShortcutCommandId,
  type ShortcutOverrides
} from '../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../features/shortcuts/effectiveShortcuts';
import { getTopModalCount, isTopModal, useTopModal } from './topModalStack';

export const SHORTCUT_HELP_MODAL_ID = 'shortcut-help';

export interface ShortcutHelpModalProps {
  open: boolean;
  onClose: () => void;
  overrides?: ShortcutOverrides | null;
  platform?: string;
}

interface ShortcutRow {
  keys: string[];
  label: string;
  hint?: string;
}

interface ShortcutSection {
  title: string;
  rows: ShortcutRow[];
}

function buildSections(
  effective: Record<ShortcutCommandId, string | null>,
  platform: string
): ShortcutSection[] {
  const shortcuts = desktopShortcutLabels(platform);
  const labelOf = (id: ShortcutCommandId, fallback: string): string[] => {
    const value = effective[id];
    return [value ? formatShortcutLabel(value, platform) : fallback];
  };

  return [
    {
      title: '全局与学习台',
      rows: [
        { keys: labelOf('global.commandPalette', shortcuts.search), label: '全局知识检索与快捷命令', hint: '笔记 / 伴看 / 转写 / 文档' },
        {
          keys: labelOf('workbench.toggleBackgroundDistill', '⌘⇧D'),
          label: '开始 / 停止后台蒸馏',
          hint: '内嵌课程网页聚焦时也可触发'
        },
        { keys: labelOf('workbench.toggleSplitOrientation', shortcuts.toggleSplit), label: '左右分栏 / 上下宽屏' },
        { keys: labelOf('global.toggleSidebar', shortcuts.toggleSidebar), label: '收起 / 展开左侧导航栏' },
        { keys: labelOf('global.openSettings', shortcuts.settings), label: '打开设置中心' },
        { keys: labelOf('global.shortcutHelp', shortcuts.isMac ? '⌘/' : 'Ctrl+/'), label: '打开 / 关闭本快捷键指南', hint: '也可按 ? 打开' },
        {
          keys: [
            formatShortcutLabel(effective['global.zoomIn'], platform),
            formatShortcutLabel(effective['global.zoomOut'], platform),
            formatShortcutLabel(effective['global.zoomReset'], platform)
          ],
          label: '界面或 PDF 缩放与复位'
        },
        {
          keys: [
            formatShortcutLabel(effective['workbench.courseZoomIn'], platform),
            formatShortcutLabel(effective['workbench.courseZoomOut'], platform),
            formatShortcutLabel(effective['workbench.courseZoomReset'], platform)
          ],
          label: '媒体页缩放与复位'
        },
        { keys: labelOf('workbench.toggleOutputMute', shortcuts.isMac ? '⌘⇧M' : 'Ctrl+Shift+M'), label: '静音 / 取消静音外放' },
        { keys: labelOf('global.focusAddressBar', shortcuts.isMac ? '⌘L' : 'Ctrl+L'), label: '聚焦媒体页地址栏' }
      ]
    },
    {
      title: '笔记与观看热键',
      rows: [
        { keys: ['S'], label: '框选当前画面落卡', hint: effective['workbench.captureFrame'] === 'S' ? '可在设置 → 快捷键中修改' : '默认按键已被修改，请在快捷键页查看' },
        { keys: labelOf('workbench.captureFrame', 'S'), label: '手动框选截图（当前绑定）' },
        { keys: labelOf('notes.captureVideoFrame', shortcuts.isMac ? '⌘⇧S' : 'Ctrl+Shift+S'), label: '直接插帧入伴看笔记' },
        { keys: labelOf('notes.selectCaptureFrame', shortcuts.isMac ? '⌘⌥S' : 'Ctrl+Alt+S'), label: '自由框选插帧入伴看笔记' },
        { keys: labelOf('workbench.grabAudioTranscript', 'A'), label: '抓取最近 30 秒语音转写' },
        { keys: labelOf('notes.insertTimestamp', '⌘⇧T'), label: '伴看笔记插入当前视频时刻' },
        { keys: labelOf('notes.saveNote', '⌘S'), label: '立即保存笔记' },
        { keys: labelOf('notes.newNote', '⌘N'), label: '新建笔记' },
        { keys: labelOf('notes.toggleSourceMode', '⌘⇧P'), label: '切换 Markdown 源码模式' },
        { keys: ['长按 →'], label: '临时 3.0x 倍速快进', hint: '松开或切窗即恢复原速' },
        { keys: ['←', '→'], label: '快退 / 快进 5 秒' },
        { keys: ['J', 'L'], label: '快退 / 快进 10 秒' },
        { keys: ['K', '空格'], label: '播放 / 暂停' },
        { keys: ['[', ']'], label: '减速 / 加速 0.25x' },
        { keys: ['\\'], label: '一键恢复 1.0x 原速' },
        { keys: ['T'], label: '影院铺满切换' }
      ]
    },
    {
      title: '笔记库、文档与错题',
      rows: [
        { keys: ['[', ']'], label: '切换文档左栏 / 右栏' },
        { keys: labelOf('notes.openInObsidian', '未分配'), label: '在 Obsidian 中打开当前笔记' },
        { keys: labelOf('workbench.detachCurrentModule', '未分配'), label: '独立窗口打开当前模块' },
        { keys: labelOf('practice.resolveIssue', '⌘↵'), label: '疑问心流标已解决' },
        { keys: [effective['practice.previousItem'] ? formatShortcutLabel(effective['practice.previousItem'], platform) : '未分配', effective['practice.nextItem'] ? formatShortcutLabel(effective['practice.nextItem'], platform) : '未分配'], label: '错题上一项 / 下一项' },
        { keys: [effective['practice.pinToBlackboard'] ? formatShortcutLabel(effective['practice.pinToBlackboard'], platform) : '未分配'], label: '贴入心流黑板' },
        { keys: ['A–F'], label: '单选 / 多选快选 A–F（内置只读）' }
      ]
    }
  ];
}

/**
 * Paper-styled keyboard shortcut reference modal (`?`).
 * Reads the exact same effective shortcut registry (defaults + user overrides) as live handlers.
 */
export function ShortcutHelpModal({ open, onClose, overrides, platform }: ShortcutHelpModalProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const liveEffective = useEffectiveShortcuts();

  useTopModal({
    id: SHORTCUT_HELP_MODAL_ID,
    open,
    getContainer: () => dialogRef.current,
    getLayer: () => backdropRef.current,
    getInitialFocus: () => closeButtonRef.current,
    onClose
  });

  if (!open) return null;
  const resolvedPlatform = platform ?? resolveDesktopPlatform();
  const effective = overrides !== undefined ? resolveEffectiveShortcuts(overrides) : liveEffective;
  const sections = buildSections(effective, resolvedPlatform);
  const closeLabel = effective['global.shortcutHelp']
    ? formatShortcutLabel(effective['global.shortcutHelp'], resolvedPlatform)
    : '?';

  return (
    <div
      ref={backdropRef}
      className="cmd-palette-backdrop"
      role="presentation"
      data-top-modal="true"
      onMouseDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (isTopModal(SHORTCUT_HELP_MODAL_ID) || getTopModalCount() === 0)
        ) {
          onClose();
        }
      }}
      data-testid="shortcut-help-backdrop"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="shortcut-help-modal"
        role="dialog"
        aria-modal="true"
        aria-label="快捷键指南"
        data-testid="shortcut-help-modal"
      >
        <div className="shortcut-help-head">
          <div>
            <h2 className="shortcut-help-title">快捷键指南</h2>
            <p className="shortcut-help-sub">
              与设置 → 快捷键实时同步。单键热键只在输入框外生效，绝不打断中文输入法。
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭快捷键指南"
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="shortcut-help-grid">
          {sections.map((section) => (
            <section key={section.title} className="shortcut-help-section">
              <h3 className="shortcut-help-section-title">{section.title}</h3>
              <ul className="shortcut-help-list">
                {section.rows.map((row, index) => (
                  <li key={`${row.label}-${index}`} className="shortcut-help-row">
                    <div className="shortcut-help-desc">
                      <span className="shortcut-help-label">{row.label}</span>
                      {row.hint ? <span className="shortcut-help-hint">{row.hint}</span> : null}
                    </div>
                    <span className="shortcut-help-keys">
                      {row.keys.filter(Boolean).map((key, keyIndex) => (
                        <kbd key={`${key}-${keyIndex}`} className="shortcut-kbd">
                          {key}
                        </kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div className="cmd-palette-foot">
          <span>
            按 <kbd className="shortcut-kbd">Esc</kbd> 或 <kbd className="shortcut-kbd">{closeLabel}</kbd> 关闭
          </span>
          <span className="mono">StudyDesk · 纸间学习台</span>
        </div>
      </div>
    </div>
  );
}
