import { useRef, type ReactNode } from 'react';
import type { VaultTab } from './vaultTabsState';
import { CloseIcon, FileTextIcon, LockIcon, PlusIcon, SidebarExpandIcon } from './VaultIcons';

export function VaultTabBar({
  tabs,
  activeTabId,
  readOnlyPaths = [],
  treeCollapsed = false,
  onExpandTree,
  trailing,
  onSelect,
  onClose,
  onReorder,
  onCreate
}: {
  tabs: VaultTab[];
  activeTabId: string | null;
  readOnlyPaths?: string[];
  treeCollapsed?: boolean;
  onExpandTree?: () => void;
  trailing?: ReactNode;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (from: string, to: string) => void;
  onCreate: () => void;
}) {
  const dragging = useRef<string | null>(null);
  return (
    <div className="vault-tabs">
      {treeCollapsed && onExpandTree ? (
        <button
          type="button"
          className="vault-icon-button vault-tabs-expand"
          title="展开目录"
          aria-label="展开目录"
          onClick={onExpandTree}
        >
          <SidebarExpandIcon size={16} />
        </button>
      ) : null}
      <div className="vault-tabs-list" role="tablist" aria-label="打开的笔记">
        {tabs.map((tab) => (
          <div
            key={tab.tabId}
            className="vault-tab-wrap"
            draggable
            onDragStart={() => {
              dragging.current = tab.tabId;
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging.current) onReorder(dragging.current, tab.tabId);
              dragging.current = null;
            }}
            onDragEnd={() => {
              dragging.current = null;
            }}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onClose(tab.tabId);
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab.tabId === activeTabId}
              title={tab.relPath}
              className="vault-tab"
              onClick={() => onSelect(tab.tabId)}
            >
              <span className="vault-tab-icon" aria-hidden="true">
                <FileTextIcon size={14} />
              </span>
              <span className="vault-tab-title">{tab.title}</span>
              <span
                className={`vault-tab-dirty${tab.dirty ? '' : ' is-empty'}`}
                role={tab.dirty ? 'img' : undefined}
                aria-label={tab.dirty ? '未保存' : undefined}
                title={tab.dirty ? '未保存' : undefined}
              />
              {readOnlyPaths.includes(tab.relPath) && (
                <span className="vault-tab-lock" role="img" aria-label="只读" title="只读">
                  <LockIcon size={12} />
                </span>
              )}
            </button>
            <button
              type="button"
              className="vault-icon-button vault-tab-close"
              aria-label={`关闭 ${tab.title}`}
              title={`关闭 ${tab.title}`}
              onClick={() => onClose(tab.tabId)}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        className="vault-icon-button vault-tab-add"
        title="新建笔记"
        aria-label="新建笔记"
        onClick={onCreate}
      >
        <PlusIcon size={15} />
      </button>
      {trailing ? <div className="vault-tabs-actions">{trailing}</div> : null}
    </div>
  );
}
