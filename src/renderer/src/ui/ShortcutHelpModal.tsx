import '../styles/overlays-polish.css';
import { useRef, type ReactElement } from 'react';
import { CloseIcon } from './Icons';
import { desktopShortcutLabels, noteShortcutLabels } from '../../../shared/shortcutLabels';
import { getTopModalCount, isTopModal, useTopModal } from './topModalStack';

export const SHORTCUT_HELP_MODAL_ID = 'shortcut-help';

export interface ShortcutHelpModalProps {
  open: boolean;
  onClose: () => void;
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

function buildSections(): ShortcutSection[] {
  const noteHints = noteShortcutLabels();
  const shortcuts = desktopShortcutLabels();
  const mod = shortcuts.mod;
  const shift = shortcuts.isMac ? '⇧' : 'Shift+';
  return [
    {
      title: '观看热键',
      rows: [
        { keys: ['长按 →'], label: '临时 3.0x 倍速快进', hint: '松开或切窗即恢复原速' },
        { keys: ['←', '→'], label: '快退 / 快进 5 秒' },
        { keys: ['J', 'L'], label: '快退 / 快进 10 秒' },
        { keys: ['K', '空格'], label: '播放 / 暂停' },
        { keys: ['[', ']'], label: '减速 / 加速 0.25x' },
        { keys: ['\\'], label: '一键恢复 1.0x 原速' },
        { keys: ['M'], label: '媒体输出静音', hint: '不中断后台录音与 ASR' },
        { keys: ['T'], label: '影院铺满切换' }
      ]
    },
    {
      title: '边看边记与捕获',
      rows: [
        { keys: ['S'], label: '框选当前画面落卡' },
        { keys: ['A'], label: '抓取最近 30 秒语音转写' },
        { keys: [noteHints.insertTimestamp], label: '伴看笔记插入当前视频时刻' },
        { keys: [`${mod}${shift}P`], label: '切换伴看笔记编辑 / 预览' },
        { keys: [noteHints.save], label: '立即保存伴看笔记' },
        { keys: [`${mod}L`], label: '聚焦页面地址栏' }
      ]
    },
    {
      title: '全局检索与布局',
      rows: [
        {
          keys: [shortcuts.search],
          label: '全局知识检索与快捷命令',
          hint: '笔记 / 伴看 / 转写 / 文档'
        },
        { keys: [shortcuts.toggleSplit], label: '左右分栏 / 上下 16:9 宽屏' },
        { keys: [shortcuts.toggleSidebar], label: '收起 / 展开左侧导航栏' },
        {
          keys: [shortcuts.zoomIn, shortcuts.zoomOut, shortcuts.resetZoom],
          label: '界面或 PDF 缩放与复位'
        },
        { keys: ['[', ']'], label: '切换文档左栏 / 右栏' },
        { keys: [shortcuts.settings], label: '打开设置中心' },
        { keys: ['?'], label: '打开 / 关闭本快捷键指南' }
      ]
    }
  ];
}

/**
 * Paper-styled keyboard shortcut reference modal (`?`).
 * Consumes the shared top-modal stack for Escape/Tab trapping, focus restore,
 * and native WebContentsView suspension while the modal is open.
 */
export function ShortcutHelpModal({ open, onClose }: ShortcutHelpModalProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useTopModal({
    id: SHORTCUT_HELP_MODAL_ID,
    open,
    getContainer: () => dialogRef.current,
    getLayer: () => backdropRef.current,
    getInitialFocus: () => closeButtonRef.current,
    onClose
  });

  if (!open) return null;
  const sections = buildSections();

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
              播放热键在输入框外自动生效，绝不打断伴看笔记输入或中文输入法。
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
                {section.rows.map((row) => (
                  <li key={row.label} className="shortcut-help-row">
                    <div className="shortcut-help-desc">
                      <span className="shortcut-help-label">{row.label}</span>
                      {row.hint ? <span className="shortcut-help-hint">{row.hint}</span> : null}
                    </div>
                    <span className="shortcut-help-keys">
                      {row.keys.map((key) => (
                        <kbd key={key} className="shortcut-kbd">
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
            按 <kbd className="shortcut-kbd">Esc</kbd> 或 <kbd className="shortcut-kbd">?</kbd> 关闭
          </span>
          <span className="mono">StudyDesk · 纸间学习台</span>
        </div>
      </div>
    </div>
  );
}
