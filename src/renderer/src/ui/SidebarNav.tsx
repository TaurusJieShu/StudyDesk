import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement
} from 'react';
import {
  CORE_MODULES,
  isModuleVisible,
  isOptionalModuleId,
  type ModuleId,
  type OptionalModuleId
} from '../../../shared/modules';
import type { PluginHealth } from '../../../shared/plugin';
import type { BrandLogoId } from '../../../shared/settings';
import { desktopShortcutLabels } from '../../../shared/shortcutLabels';
import { BrandLogo } from './BrandLogo';
import {
  AgentIcon,
  BookVaultIcon,
  CheckListIcon,
  DistillQueueIcon,
  DocumentIcon,
  MonitorPlayIcon,
  NotesIcon,
  SearchIcon,
  SettingsIcon,
  SidebarToggleIcon,
  SplitPaneIcon
} from './Icons';
import type { ResizablePaneHandleProps } from './useResizablePane';
import { clampMenuToSafeRect, toSafeAreaRect } from '../features/studyDesk/nativeViewSafeArea';

interface SidebarNavProps {
  activeModule: ModuleId;
  collapsed: boolean;
  brandLogo: BrandLogoId;
  distillActive: boolean;
  hiddenModules?: readonly OptionalModuleId[];
  plugins: PluginHealth[];
  clampToSidebar?: boolean;
  onSelectModule: (id: ModuleId) => void;
  onToggleCollapse: () => void;
  onOpenSearch?: () => void;
  onHideModule?: (id: OptionalModuleId) => void;
  resizeHandleProps?: ResizablePaneHandleProps | null;
}

interface ContextMenuState {
  moduleId: OptionalModuleId;
  x: number;
  y: number;
}

function renderModuleIcon(id: ModuleId): ReactElement {
  switch (id) {
    case 'home':
      return (
        <svg
          width={15}
          height={15}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5.5 9.5V21h13V9.5M9.5 21v-7h5v7" />
        </svg>
      );
    case 'workbench':
      return <SplitPaneIcon size={15} />;
    case 'video':
      return <MonitorPlayIcon size={15} />;
    case 'notes':
      return <NotesIcon size={15} />;
    case 'tasks':
      return <DistillQueueIcon size={15} />;
    case 'vault':
      return <BookVaultIcon size={15} />;
    case 'pdf':
      return <DocumentIcon size={15} />;
    case 'practice':
      return <CheckListIcon size={15} />;
    case 'settings':
      return <SettingsIcon size={15} />;
    default:
      return <AgentIcon size={15} />;
  }
}

export function SidebarNav({
  activeModule,
  collapsed,
  brandLogo,
  distillActive,
  hiddenModules = [],
  plugins,
  clampToSidebar = false,
  onSelectModule,
  onToggleCollapse,
  onOpenSearch,
  onHideModule,
  resizeHandleProps
}: SidebarNavProps): ReactElement {
  const degradedCount = plugins.filter(
    (plugin) => plugin.state === 'degraded' || plugin.state === 'failed'
  ).length;
  const shortcuts = useMemo(() => desktopShortcutLabels(), []);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = contextMenuRef.current;
    if (!menu || !contextMenu) return;
    const rect = menu.getBoundingClientRect();
    const sidebarRect = clampToSidebar && asideRef.current
      ? toSafeAreaRect(asideRef.current.getBoundingClientRect())
      : null;
    if (sidebarRect) {
      const clamped = clampMenuToSafeRect({
        anchorX: contextMenu.x,
        anchorY: contextMenu.y,
        menuWidth: rect.width || 180,
        menuHeight: rect.height || 38,
        safeRect: sidebarRect,
        padding: 6
      });
      menu.style.maxWidth = `${clamped.maxWidth}px`;
      menu.style.maxHeight = `${clamped.maxHeight}px`;
      menu.style.minWidth = '0';
      menu.style.left = `${clamped.left}px`;
      menu.style.top = `${clamped.top}px`;
      return;
    }
    menu.style.maxWidth = '';
    menu.style.maxHeight = '';
    menu.style.minWidth = '';
    menu.style.left = `${Math.max(0, Math.min(contextMenu.x, window.innerWidth - rect.width))}px`;
    menu.style.top = `${Math.max(0, Math.min(contextMenu.y, window.innerHeight - rect.height))}px`;
  }, [clampToSidebar, contextMenu]);
  const primaryModules = CORE_MODULES.filter(
    (item) =>
      item.available &&
      item.navPlacement === 'primary' &&
      isModuleVisible(item.id, hiddenModules, plugins)
  );

  // When focused inside video/notes subview, keep "学习台" highlighted so navigation feels unified.
  const normalizedActive: ModuleId =
    activeModule === 'video' || activeModule === 'notes' ? 'workbench' : activeModule;

  const isSettingsActive = activeModule === 'settings';

  useEffect(() => {
    if (!contextMenu) return;
    const close = (): void => setContextMenu(null);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [contextMenu]);

  const hideModule = useCallback(
    (moduleId: OptionalModuleId) => {
      setContextMenu(null);
      onHideModule?.(moduleId);
    },
    [onHideModule]
  );

  const sidebar = (
    <aside
      ref={asideRef}
      className={`snav${collapsed ? ' is-collapsed' : ''}`}
      aria-label="StudyDesk 模块导航"
      aria-hidden={collapsed || undefined}
      inert={collapsed || undefined}
      data-testid="sidebar-nav"
    >
      <div className="snav-top">
        {onOpenSearch ? (
          <button
            type="button"
            className="snav-top-btn"
            onClick={onOpenSearch}
            aria-label={`检索 ${shortcuts.search}`}
            data-tooltip={`检索 ${shortcuts.search}`}
            data-testid="nav-search-palette"
          >
            <SearchIcon size={15} />
          </button>
        ) : null}
        <button
          type="button"
          className="snav-top-btn snav-toggle"
          onClick={onToggleCollapse}
          aria-label={`收起左侧栏 ${shortcuts.toggleSidebar}`}
          data-tooltip={`收起左侧栏 ${shortcuts.toggleSidebar}`}
          data-testid="snav-collapse"
        >
          <SidebarToggleIcon size={14} />
        </button>
      </div>

      <div className="snav-brand">
        <button
          type="button"
          className="brand-home-btn"
          onClick={() => onSelectModule('home')}
          title="首页"
          aria-label="返回首页"
        >
          <BrandLogo variant={brandLogo} size={30} className="brand-svg" />
          <div className="brand-copy">
            <div className="brand-name">StudyDesk</div>
            <div className="brand-sub">纸间学习台</div>
          </div>
        </button>
      </div>

      <nav className="snav-group" aria-label="核心模块">
        {primaryModules.map((mod) => {
          const isActive = normalizedActive === mod.id;
          const showLivePulse = mod.id === 'tasks' && distillActive;
          const optionalId = isOptionalModuleId(mod.id) ? mod.id : null;
          return (
            <button
              key={mod.id}
              type="button"
              className={`nav-item${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              title={`${mod.label}${showLivePulse ? '（后台蒸馏运行中）' : ''} — ${mod.description}`}
              data-testid={`nav-${mod.id}`}
              onClick={() => {
                setContextMenu(null);
                onSelectModule(mod.id);
              }}
              onContextMenu={
                optionalId && onHideModule
                  ? (event) => {
                      event.preventDefault();
                      setContextMenu({
                        moduleId: optionalId,
                        x: event.clientX,
                        y: event.clientY
                      });
                    }
                  : undefined
              }
            >
              <span className="nav-ico">
                {renderModuleIcon(mod.id)}
                {showLivePulse ? <span className="nav-live-dot" aria-hidden="true" /> : null}
              </span>
              {!collapsed ? <span className="nav-label">{mod.label}</span> : null}
            </button>
          );
        })}
      </nav>

      <div className="snav-foot">
        <button
          type="button"
          className={`nav-item snav-settings-btn${isSettingsActive ? ' is-active' : ''}`}
          aria-current={isSettingsActive ? 'page' : undefined}
          onClick={() => onSelectModule('settings')}
          title={
            degradedCount > 0
              ? `设置（${degradedCount} 个插件降级，点击查看）`
              : '设置（ASR / OpenAI API / Embedding 知识库 / MCP / Chrome 联动 / 外观）'
          }
          data-testid="nav-settings"
        >
          <span className="nav-ico">
            <SettingsIcon size={15} />
            {degradedCount > 0 ? <span className="nav-warn-dot" aria-hidden="true" /> : null}
          </span>
          {!collapsed ? <span className="nav-label">设置</span> : null}
        </button>
      </div>

      {contextMenu ? (
        <div
          ref={contextMenuRef}
          className="snav-context-menu"
          role="menu"
          data-testid="snav-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="snav-context-menu-item"
            onClick={() => hideModule(contextMenu.moduleId)}
            data-testid="snav-hide-module"
          >
            从侧栏隐藏（设置中可恢复）
          </button>
        </div>
      ) : null}
    </aside>
  );

  return (
    <>
      {sidebar}
      {!collapsed && resizeHandleProps ? (
        <div
          className="pane-resize-handle snav-resize-handle"
          data-testid="snav-resize-handle"
          {...resizeHandleProps}
        />
      ) : null}
    </>
  );
}
