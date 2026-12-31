import { desktopShortcutLabels, desktopSystemLabels } from '../../../../shared/shortcutLabels';
import { useEffect, useLayoutEffect, useRef, type ReactElement } from 'react';
import type { VaultViewMode } from './vaultTabsState';
import {
  CheckIcon,
  ExportMarkdownIcon,
  ExportPdfIcon,
  FileManagerIcon,
  OutlineIcon,
  RefreshIcon,
  SourceIcon,
  TrashIcon
} from './VaultIcons';

type Props = {
  viewMode: VaultViewMode;
  outline: boolean;
  refreshing?: boolean;
  exporting?: 'markdown' | 'pdf' | null;
  onClose: () => void;
  onToggleOutline: () => void;
  onSetViewMode: (mode: VaultViewMode) => void;
  onReveal: () => void;
  onExportMarkdown?: () => void;
  onExportPdf?: () => void;
  onRefresh: () => void;
  onTrash: () => void;
};

export function VaultDocumentMenu({
  viewMode,
  outline,
  refreshing = false,
  exporting = null,
  onClose,
  onToggleOutline,
  onSetViewMode,
  onReveal,
  onExportMarkdown,
  onExportPdf,
  onRefresh,
  onTrash
}: Props): ReactElement {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, []);

  useEffect(() => {
    const click = (event: PointerEvent) => {
      if (
        !ref.current?.contains(event.target as Node) &&
        !(event.target as HTMLElement)?.closest?.('[data-vault-menu-trigger]')
      ) {
        onClose();
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        document.querySelector<HTMLElement>('[data-vault-menu-trigger]')?.focus();
      }
    };
    document.addEventListener('pointerdown', click);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', click);
      document.removeEventListener('keydown', key);
    };
  }, [onClose]);

  const item = (
    label: string,
    icon: ReactElement,
    action: () => void,
    options?: { checked?: boolean; danger?: boolean; disabled?: boolean; testId?: string }
  ) => (
    <button
      type="button"
      role={options?.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={options?.checked}
      className={`vault-document-menu-item${options?.danger ? ' is-danger' : ''}`}
      disabled={options?.disabled}
      data-testid={options?.testId}
      onClick={() => {
        action();
        onClose();
      }}
    >
      <span className="vault-document-menu-icon" aria-hidden="true">
        {icon}
      </span>
      <span>{label}</span>
      {options?.checked ? (
        <span className="vault-document-menu-check" aria-hidden="true">
          <CheckIcon size={13} />
        </span>
      ) : null}
    </button>
  );

  return (
    <div ref={ref} className="vault-document-menu" role="menu" aria-label="文档操作">
      {item(outline ? '隐藏大纲' : '显示大纲', <OutlineIcon size={15} />, onToggleOutline, {
        checked: outline
      })}
      {item(
        viewMode === 'source' ? '退出源码模式' : '源码模式',
        <SourceIcon size={15} />,
        () => onSetViewMode(viewMode === 'source' ? 'live' : 'source'),
        { checked: viewMode === 'source' }
      )}
      <div className="vault-document-menu-separator" role="separator" />
      {item(desktopShortcutLabels().revealShow, <FileManagerIcon size={15} />, onReveal, {
        testId: 'vault-reader-reveal'
      })}
      {item(refreshing ? '正在刷新…' : '刷新目录', <RefreshIcon size={15} />, onRefresh, {
        disabled: refreshing
      })}
      {onExportMarkdown || onExportPdf ? (
        <>
          <div className="vault-document-menu-separator" role="separator" />
          {onExportMarkdown
            ? item(
                exporting === 'markdown' ? '导出中…' : '导出 Markdown…',
                <ExportMarkdownIcon size={15} />,
                onExportMarkdown,
                {
                  disabled: Boolean(exporting),
                  testId: 'vault-export-markdown'
                }
              )
            : null}
          {onExportPdf
            ? item(
                exporting === 'pdf' ? '导出中…' : '导出 PDF…',
                <ExportPdfIcon size={15} />,
                onExportPdf,
                {
                  disabled: Boolean(exporting),
                  testId: 'vault-export-pdf'
                }
              )
            : null}
        </>
      ) : null}
      <div className="vault-document-menu-separator" role="separator" />
      {item(`移入${desktopSystemLabels().trash}`, <TrashIcon size={15} />, onTrash, { danger: true })}
    </div>
  );
}
