import type { PluginHealth, PluginId } from './plugin';

/**
 * First-class UI modules. Every module is self-contained so it can render
 * docked inside the workbench, focused full-window, or later detached into its
 * own BrowserWindow (`?module=<id>`) without rewriting component internals.
 */
export type ModuleId =
  | 'home'
  | 'workbench'
  | 'video'
  | 'notes'
  | 'tasks'
  | 'vault'
  | 'agent'
  | 'pdf'
  | 'practice'
  | 'settings';

/** Modules that users may hide from the sidebar without removing local data. */
export const OPTIONAL_HIDEABLE_MODULES = ['pdf', 'practice'] as const;

export type OptionalModuleId = (typeof OPTIONAL_HIDEABLE_MODULES)[number];

export function isOptionalModuleId(value: unknown): value is OptionalModuleId {
  return (
    typeof value === 'string' && (OPTIONAL_HIDEABLE_MODULES as readonly string[]).includes(value)
  );
}

/** Whitelist-sanitizes persisted/update payloads into unique hideable module ids. */
export function sanitizeHiddenModules(raw: unknown): OptionalModuleId[] {
  if (!Array.isArray(raw)) return [];
  const result: OptionalModuleId[] = [];
  for (const item of raw) {
    if (isOptionalModuleId(item) && !result.includes(item)) result.push(item);
  }
  return result;
}

/**
 * Single visibility oracle shared by the sidebar, palette, workbench router and
 * detached-window managers. Static build-time `available` stays separate from
 * the user's `hiddenModules` preference; plugin health only hides an optional
 * module when its plugin was explicitly disabled.
 */
export function isModuleVisible(
  moduleId: ModuleId,
  hiddenModules: readonly OptionalModuleId[] = [],
  plugins?: readonly PluginHealth[]
): boolean {
  const descriptor = CORE_MODULES.find((item) => item.id === moduleId);
  if (!descriptor || !descriptor.available) return false;
  if (isOptionalModuleId(moduleId) && hiddenModules.includes(moduleId)) return false;
  if (plugins && isOptionalModuleId(moduleId) && descriptor.pluginId) {
    const health = plugins.find((plugin) => plugin.id === descriptor.pluginId);
    if (health?.state === 'disabled') return false;
  }
  return true;
}

export type ModuleSurfaceMode = 'docked' | 'focused' | 'detached';

export type WorkspaceLayoutMode =
  'split' | 'video-focus' | 'notes-focus' | 'tasks-focus' | 'vault-focus';

/**
 * CSS pixel rect of the renderer's native course-browser slot, sent to the main
 * process via ResizeObserver so the Electron WebContentsView tracks responsive
 * layout changes, collapsed panels, and maximized/detached views accurately.
 */
export interface ViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface ModuleDescriptor {
  id: ModuleId;
  label: string;
  shortLabel: string;
  description: string;
  detachable: boolean;
  available: boolean;
  /** Primary sidebar entries (5 clean workspaces); sub-views stay focusable/detachable without cluttering sidebar. */
  navPlacement: 'primary' | 'subview' | 'footer';
  pluginId?: PluginId;
}

export const CORE_MODULES: readonly ModuleDescriptor[] = [
  {
    id: 'home',
    label: '首页',
    shortLabel: '首页',
    description: '回到安静的书桌',
    detachable: false,
    available: true,
    navPlacement: 'primary'
  },
  {
    id: 'workbench',
    label: '学习台',
    shortLabel: '学习台',
    description: '媒体页播放、前台 Markdown 伴看笔记与后台一键蒸馏双轨协同',
    detachable: false,
    available: true,
    navPlacement: 'primary',
    pluginId: 'web-capture'
  },
  {
    id: 'video',
    label: '媒体页',
    shortLabel: '媒体页',
    description: '单独放大媒体页专注观看与摘录',
    detachable: true,
    available: true,
    navPlacement: 'subview',
    pluginId: 'web-capture'
  },
  {
    id: 'notes',
    label: '伴看笔记',
    shortLabel: '笔记',
    description: '单独放大撰写 Markdown 笔记与整理手动摘录',
    detachable: true,
    available: true,
    navPlacement: 'subview',
    pluginId: 'web-capture'
  },
  {
    id: 'tasks',
    label: '蒸馏池',
    shortLabel: '蒸馏池',
    description: '后台自动蒸馏队列、离线 ASR 提交、本地视频与链接拆分',
    detachable: true,
    available: true,
    navPlacement: 'primary',
    pluginId: 'video-distill'
  },
  {
    id: 'vault',
    label: '笔记库',
    shortLabel: 'Vault',
    description: '可在 StudyDesk 和 Obsidian 阅读的成品笔记',
    detachable: true,
    available: true,
    navPlacement: 'primary',
    pluginId: 'vault-mcp'
  },
  {
    id: 'pdf',
    label: '文档',
    shortLabel: '文档',
    description: 'PDF / PPT 页面阅读、框选摘录与页码锚点',
    detachable: true,
    available: true,
    navPlacement: 'primary',
    pluginId: 'pdf-ppt'
  },
  {
    id: 'practice',
    label: '错题',
    shortLabel: '错题',
    description: '错题复练与题库（界面与逻辑重构已入待办）',
    detachable: true,
    available: true,
    navPlacement: 'primary',
    pluginId: 'practice'
  },
  {
    id: 'settings',
    label: '设置',
    shortLabel: '设置',
    description: 'ASR（实时/离线）、OpenAI API、Embedding 知识库、MCP 与 Chrome 联动、外观与系统',
    detachable: false,
    available: true,
    navPlacement: 'footer'
  }
];
