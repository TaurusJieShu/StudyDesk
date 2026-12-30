import { isMacDesktopPlatform, resolveDesktopPlatform } from './shortcutLabels';

const MODIFIER_ONLY_KEYWORDS = new Set(['未分配']);

export type ShortcutScope = 'global' | 'workbench' | 'notes' | 'practice';

export interface ShortcutScopeMeta {
  id: ShortcutScope;
  label: string;
  shortLabel: string;
  description: string;
}

export const SHORTCUT_SCOPES: readonly ShortcutScopeMeta[] = [
  {
    id: 'global',
    label: '全局',
    shortLabel: '全局',
    description: '在应用任意界面生效的全局检索、导航、设置与界面缩放快捷键'
  },
  {
    id: 'workbench',
    label: '学习台与蒸馏',
    shortLabel: '学习台',
    description: '在学习台与媒体页生效的布局、捕获、外放与后台蒸馏快捷键'
  },
  {
    id: 'notes',
    label: '笔记与编辑',
    shortLabel: '笔记',
    description: '笔记编辑、时间锚点与笔记库整理相关快捷键（输入时不打断文字录入）'
  },
  {
    id: 'practice',
    label: '错题与心流',
    shortLabel: '错题',
    description: '错题作答、疑问心流流转与黑板批次相关快捷键'
  }
];

export type ShortcutCommandId =
  | 'global.commandPalette'
  | 'global.openSettings'
  | 'global.toggleSidebar'
  | 'global.openModuleHome'
  | 'global.openModuleWorkbench'
  | 'global.openModuleTasks'
  | 'global.openModuleVault'
  | 'global.openModulePdf'
  | 'global.openModulePractice'
  | 'global.zoomIn'
  | 'global.zoomOut'
  | 'global.zoomReset'
  | 'global.shortcutHelp'
  | 'global.focusAddressBar'
  | 'workbench.toggleBackgroundDistill'
  | 'workbench.toggleSplitOrientation'
  | 'workbench.captureFrame'
  | 'notes.captureVideoFrame'
  | 'notes.selectCaptureFrame'
  | 'workbench.grabAudioTranscript'
  | 'workbench.toggleOutputMute'
  | 'workbench.courseZoomIn'
  | 'workbench.courseZoomOut'
  | 'workbench.courseZoomReset'
  | 'workbench.detachCurrentModule'
  | 'notes.saveNote'
  | 'notes.insertTimestamp'
  | 'notes.newNote'
  | 'notes.toggleSourceMode'
  | 'notes.openInObsidian'
  | 'practice.selectOption'
  | 'practice.resolveIssue'
  | 'practice.pinToBlackboard'
  | 'practice.previousItem'
  | 'practice.nextItem'
  | 'practice.newPaper';

export interface ShortcutCommandDefinition {
  id: ShortcutCommandId;
  scope: ShortcutScope;
  label: string;
  description: string;
  defaultShortcut: string | null;
  /** Read-only built-in hints (e.g. option keys A-F) cannot be rebound. */
  readOnly?: boolean;
  /** Display tokens for read-only multi-key hints, e.g. `['A', '–', 'F']`. */
  displayTokens?: readonly string[];
  keywords: readonly string[];
}

export const BACKGROUND_DISTILL_COMMAND_ID: ShortcutCommandId =
  'workbench.toggleBackgroundDistill';
export const BACKGROUND_DISTILL_SHORTCUT = 'Mod+Shift+D';
export const SHORTCUT_CAPTURE_MAX_MS = 120_000;

/** True while an IME composition is active or the browser emits legacy keyCode 229. */
export function isImeComposingKeyEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
}): boolean {
  return Boolean(
    event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229
  );
}

export type NoteEditorCommandId = 'save' | 'timestamp' | 'toggleSource';

export interface EffectiveNoteEditorBindings {
  save?: string | null;
  timestamp?: string | null;
  toggleSource?: string | null;
}

/**
 * Match an editor keydown against the current effective bindings. Never hardcodes
 * `s` / `t` so clearing or rebinding `notes.saveNote` / `notes.insertTimestamp` takes
 * effect immediately in live blocks, source textareas and Vault editors alike.
 */
export function resolveNoteEditorShortcutCommand(
  event: KeyEventLike & { keyCode?: number; nativeEvent?: { isComposing?: boolean } },
  bindings: EffectiveNoteEditorBindings,
  options: { disableTimestamp?: boolean; platform?: string } = {}
): NoteEditorCommandId | null {
  if (
    event.repeat ||
    isImeComposingKeyEvent(event) ||
    (event.key === 'Escape')
  ) {
    return null;
  }
  const platform = options.platform;
  if (bindings.save && matchesShortcutEvent(event, bindings.save, platform)) return 'save';
  if (
    !options.disableTimestamp &&
    bindings.timestamp &&
    matchesShortcutEvent(event, bindings.timestamp, platform)
  ) {
    return 'timestamp';
  }
  if (
    bindings.toggleSource &&
    matchesShortcutEvent(event, bindings.toggleSource, platform)
  ) {
    return 'toggleSource';
  }
  return null;
}

export const SHORTCUT_COMMANDS: readonly ShortcutCommandDefinition[] = [
  // ---- 全局 (global) ----
  {
    id: 'global.commandPalette',
    scope: 'global',
    label: '命令面板与全局搜索',
    description: '打开命令面板，检索笔记、伴看、转写、文档并执行快捷命令',
    defaultShortcut: 'Mod+K',
    keywords: ['搜索', '检索', '命令面板', 'search', 'palette']
  },
  {
    id: 'global.openSettings',
    scope: 'global',
    label: '打开设置',
    description: '直接进入设置页面',
    defaultShortcut: 'Mod+,',
    keywords: ['设置', '偏好', 'settings']
  },
  {
    id: 'global.toggleSidebar',
    scope: 'global',
    label: '展开 / 收起侧边栏',
    description: '切换左侧主导航栏的展开与收起',
    defaultShortcut: 'Mod+B',
    keywords: ['侧栏', '导航', 'sidebar']
  },
  {
    id: 'global.openModuleHome',
    scope: 'global',
    label: '切换到首页',
    description: '切回研习案头首页',
    defaultShortcut: 'Mod+1',
    keywords: ['模块', '首页', 'module']
  },
  {
    id: 'global.openModuleWorkbench',
    scope: 'global',
    label: '切换到学习台',
    description: '打开媒体页与伴看笔记并排的学习台',
    defaultShortcut: 'Mod+2',
    keywords: ['模块', '学习台', '视频', 'workbench']
  },
  {
    id: 'global.openModuleTasks',
    scope: 'global',
    label: '切换到蒸馏池',
    description: '打开后台蒸馏队列与本地视频提交页',
    defaultShortcut: 'Mod+3',
    keywords: ['模块', '蒸馏池', '待蒸馏', '任务', '队列']
  },
  {
    id: 'global.openModuleVault',
    scope: 'global',
    label: '切换到笔记库',
    description: '打开 Obsidian Vault 笔记库',
    defaultShortcut: 'Mod+4',
    keywords: ['模块', 'vault', '笔记库', 'obsidian']
  },
  {
    id: 'global.openModulePdf',
    scope: 'global',
    label: '切换到文档',
    description: '打开 PDF / PPT 文档阅读模块（需未被隐藏）',
    defaultShortcut: 'Mod+5',
    keywords: ['模块', '文档', 'pdf', 'ppt']
  },
  {
    id: 'global.openModulePractice',
    scope: 'global',
    label: '切换到错题',
    description: '打开错题复练模块（需未被隐藏）',
    defaultShortcut: 'Mod+6',
    keywords: ['模块', '错题', '刷题']
  },
  {
    id: 'global.zoomIn',
    scope: 'global',
    label: '界面放大',
    description: '放大应用界面（媒体页内默认作用于当前聚焦视图）',
    defaultShortcut: 'Mod+=',
    keywords: ['缩放', '放大', 'zoom']
  },
  {
    id: 'global.zoomOut',
    scope: 'global',
    label: '界面缩小',
    description: '缩小应用界面',
    defaultShortcut: 'Mod+-',
    keywords: ['缩放', '缩小', 'zoom']
  },
  {
    id: 'global.zoomReset',
    scope: 'global',
    label: '界面缩放重置',
    description: '恢复界面缩放到 100%',
    defaultShortcut: 'Mod+0',
    keywords: ['缩放', '重置', '复位', 'zoom']
  },
  {
    id: 'global.shortcutHelp',
    scope: 'global',
    label: '快捷键总览',
    description: '打开 / 关闭快捷键指南浮层（也可按 ? 打开）',
    defaultShortcut: 'Mod+/',
    keywords: ['快捷键', '帮助', '指南', 'help']
  },
  {
    id: 'global.focusAddressBar',
    scope: 'global',
    label: '聚焦媒体页地址栏',
    description: '切到学习台并聚焦浏览器地址栏输入网址',
    defaultShortcut: 'Mod+L',
    keywords: ['地址栏', '网址', 'url']
  },

  // ---- 学习台与后台蒸馏 (workbench) ----
  {
    id: BACKGROUND_DISTILL_COMMAND_ID,
    scope: 'workbench',
    label: '开始 / 停止后台蒸馏',
    description: '在学习台或内嵌课程网页中一键切换后台自动蒸馏，状态实时同步到顶栏按钮',
    defaultShortcut: BACKGROUND_DISTILL_SHORTCUT,
    keywords: ['蒸馏', '后台', '开始', '停止', 'distill', 'asr', '抓帧']
  },
  {
    id: 'workbench.toggleSplitOrientation',
    scope: 'workbench',
    label: '切换工作台布局（左右 / 上下）',
    description: '在学习台左右分栏与上下 16:9 宽屏之间切换',
    defaultShortcut: 'Mod+Shift+L',
    keywords: ['布局', '分栏', '横屏', '宽屏', 'layout']
  },
  {
    id: 'workbench.captureFrame',
    scope: 'workbench',
    label: '手动框选截图落卡',
    description: '框选当前媒体画面并保存为笔记卡片（输入框内不触发）',
    defaultShortcut: 'S',
    keywords: ['截图', '框选', '落卡', '抓帧', 'capture']
  },
  {
    id: 'notes.captureVideoFrame',
    scope: 'workbench',
    label: '直接插帧入笔记',
    description: '无需框选或先点视频，直接截取当前视频画面并插入右侧伴看笔记',
    defaultShortcut: 'Mod+Shift+S',
    keywords: ['插帧', '截帧', '截图', '视频帧', '伴看', '笔记', 'frame', 'capture']
  },
  {
    id: 'notes.selectCaptureFrame',
    scope: 'workbench',
    label: '自由框选插帧入笔记',
    description: '无论焦点在视频页或伴看编辑器，直接冻结画面自由框选并插入右侧伴看笔记',
    defaultShortcut: 'Mod+Alt+S',
    keywords: ['框选', '自由框选', '截图', '插帧', '伴看', '笔记', 'crop', 'select']
  },
  {
    id: 'workbench.grabAudioTranscript',
    scope: 'workbench',
    label: '抓取最近 30 秒语音转写',
    description: '抓取最近 30 秒音频并转写为文字片段（输入框内不触发）',
    defaultShortcut: 'A',
    keywords: ['语音', '音频', '转写', '抓取', 'audio']
  },
  {
    id: 'workbench.toggleOutputMute',
    scope: 'workbench',
    label: '静音 / 取消静音外放',
    description: '切换媒体外放声音，不打断后台录音与语音识别',
    defaultShortcut: 'Mod+Shift+M',
    keywords: ['静音', '外放', '声音', 'mute']
  },
  {
    id: 'workbench.courseZoomIn',
    scope: 'workbench',
    label: '放大媒体页',
    description: '仅放大内嵌课程网页，不改变应用外框排版',
    defaultShortcut: 'Mod+Alt+=',
    keywords: ['媒体页', '网页', '放大', '缩放']
  },
  {
    id: 'workbench.courseZoomOut',
    scope: 'workbench',
    label: '缩小媒体页',
    description: '仅缩小内嵌课程网页，不改变应用外框排版',
    defaultShortcut: 'Mod+Alt+-',
    keywords: ['媒体页', '网页', '缩小', '缩放']
  },
  {
    id: 'workbench.courseZoomReset',
    scope: 'workbench',
    label: '重置媒体页缩放',
    description: '恢复内嵌课程网页缩放到 100%',
    defaultShortcut: 'Mod+Alt+0',
    keywords: ['媒体页', '网页', '重置', '缩放']
  },
  {
    id: 'workbench.detachCurrentModule',
    scope: 'workbench',
    label: '独立窗口打开当前模块',
    description: '把当前媒体页、笔记、蒸馏池、笔记库或文档拆分为独立桌面窗口',
    defaultShortcut: null,
    keywords: ['独立窗口', '分离', '弹出窗口', 'detach']
  },

  // ---- 笔记与编辑 (notes) ----
  {
    id: 'notes.saveNote',
    scope: 'notes',
    label: '保存笔记',
    description: '立即保存当前伴看笔记或笔记库文档草稿',
    defaultShortcut: 'Mod+S',
    keywords: ['保存', '笔记', 'save']
  },
  {
    id: 'notes.insertTimestamp',
    scope: 'notes',
    label: '插入视频时间戳',
    description: '在伴看笔记光标处插入当前视频时间锚点',
    defaultShortcut: 'Mod+Shift+T',
    keywords: ['时间戳', '时刻', '锚点', 'timestamp']
  },
  {
    id: 'notes.newNote',
    scope: 'notes',
    label: '新建笔记',
    description: '在笔记库中新建一篇 Markdown 笔记',
    defaultShortcut: 'Mod+N',
    keywords: ['新建', '笔记', 'new note']
  },
  {
    id: 'notes.toggleSourceMode',
    scope: 'notes',
    label: '切换 Markdown 源码模式',
    description: '在实时渲染编辑与整篇 Markdown 源码之间切换',
    defaultShortcut: 'Mod+Shift+P',
    keywords: ['源码', 'markdown', '预览', '编辑']
  },
  {
    id: 'notes.openInObsidian',
    scope: 'notes',
    label: '在 Obsidian 中打开',
    description: '使用 Obsidian 打开当前笔记库中的活动笔记',
    defaultShortcut: null,
    keywords: ['obsidian', '外部打开', '笔记']
  },

  // ---- 错题与心流 (practice) ----
  {
    id: 'practice.selectOption',
    scope: 'practice',
    label: '单选 / 多选快选 A–F',
    description: '作答界面按选项字母直接选择对应选项（内置作答热键，只读）',
    defaultShortcut: null,
    readOnly: true,
    displayTokens: ['A–F'],
    keywords: ['选项', '快选', '作答', 'abcdef']
  },
  {
    id: 'practice.resolveIssue',
    scope: 'practice',
    label: '疑问心流标已解决',
    description: '在疑问心流中将当前疑问标记为已解决并跳到下一项',
    defaultShortcut: 'Mod+Enter',
    keywords: ['疑问', '心流', '已解决', 'resolve']
  },
  {
    id: 'practice.pinToBlackboard',
    scope: 'practice',
    label: '贴入心流黑板',
    description: '把当前疑问或易混点贴入对照黑板（输入框内不触发）',
    defaultShortcut: 'P',
    keywords: ['黑板', '贴入', '心流', 'pin']
  },
  {
    id: 'practice.previousItem',
    scope: 'practice',
    label: '上一题 / 上一项',
    description: '切换到上一道题目或上一条疑问（输入框内不触发）',
    defaultShortcut: 'K',
    keywords: ['上一题', '上一项', 'previous']
  },
  {
    id: 'practice.nextItem',
    scope: 'practice',
    label: '下一题 / 下一项',
    description: '切换到下一道题目或下一条疑问（输入框内不触发）',
    defaultShortcut: 'J',
    keywords: ['下一题', '下一项', 'next']
  },
  {
    id: 'practice.newPaper',
    scope: 'practice',
    label: '新建错题卷',
    description: '从题库打开新建错题卷选择并创建一套新练习卷',
    defaultShortcut: null,
    keywords: ['新建', '错题卷', '试卷', '练习', 'paper']
  }
];

export type ShortcutOverrides = Record<string, string | null>;

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

export interface MainInputLike {
  type?: string;
  key?: string;
  code?: string;
  meta?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
  isAutoRepeat?: boolean;
  isComposing?: boolean;
}

const KEY_NAME_ALIASES: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  return: 'Enter',
  enter: 'Enter',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  plus: '+',
  add: '=',
  equal: '=',
  minus: '-',
  subtract: '-',
  comma: ',',
  period: '.',
  dot: '.',
  slash: '/',
  backslash: '\\',
  bracketleft: '[',
  bracketright: ']',
  semicolon: ';',
  quote: "'",
  backquote: '`',
  grave: '`'
};

function normalizeMainKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed.length === 1) {
    if (trimmed === ' ') return 'Space';
    if (trimmed === '+') return '=';
    if (trimmed === '_') return '-';
    return trimmed.toUpperCase();
  }
  const codeMatch = /^(Key|Digit)([A-Za-z0-9])$/.exec(trimmed);
  if (codeMatch) return codeMatch[2]!.toUpperCase();
  const fMatch = /^F([1-9]|1[0-9]|2[0-4])$/i.exec(trimmed);
  if (fMatch) return `F${fMatch[1]}`;
  const lower = trimmed.toLowerCase();
  if (KEY_NAME_ALIASES[lower]) return KEY_NAME_ALIASES[lower];
  if (trimmed === 'NumpadAdd') return '=';
  if (trimmed === 'NumpadSubtract') return '-';
  if (/^Numpad[0-9]$/.test(trimmed)) return trimmed.slice(-1);
  return null;
}

/**
 * Normalize a shortcut combination to canonical `Mod+Alt+Shift+Key` form.
 * Returns `null` when the input is empty or not a valid non-modifier binding.
 */
export function normalizeShortcut(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text || MODIFIER_ONLY_KEYWORDS.has(text)) return null;

  if (/[⌘⇧⌥]/.test(text)) {
    text = text
      .replace(/⌘/g, 'Mod+')
      .replace(/⇧/g, 'Shift+')
      .replace(/⌥/g, 'Alt+')
      .replace(/＋/g, '+');
  }

  // Consume leading modifier prefixes in order so a trailing `+` key (`Mod++`) parses cleanly.
  let rest = text;
  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  const modPattern = /^(mod|cmdorctrl|commandorcontrol|commandorctrl|cmd|command|meta|ctrl|control|alt|option|opt|shift)\+/i;
  let match: RegExpExecArray | null;
  while ((match = modPattern.exec(rest)) !== null) {
    const token = match[1]!.toLowerCase();
    if (token === 'mod' || token === 'cmdorctrl' || token === 'commandorcontrol' || token === 'commandorctrl') mod = true;
    else if (token === 'ctrl' || token === 'control') ctrl = true;
    else if (token === 'cmd' || token === 'command' || token === 'meta') meta = true;
    else if (token === 'alt' || token === 'option' || token === 'opt') alt = true;
    else if (token === 'shift') shift = true;
    rest = rest.slice(match[0].length);
  }
  rest = rest.trim();
  if (!rest) return null;
  const mainKey = rest === '+' ? '=' : normalizeMainKey(rest);
  if (!mainKey) return null;
  if (mainKey === 'Escape' && !mod && !ctrl && !meta && !alt && !shift) return null;

  const tokens: string[] = [];
  if (mod) tokens.push('Mod');
  if (meta) tokens.push('Meta');
  if (ctrl) tokens.push('Ctrl');
  if (alt) tokens.push('Alt');
  if (shift) tokens.push('Shift');
  tokens.push(mainKey);
  return tokens.join('+');
}

function splitShortcut(shortcut: string): { mods: string[]; key: string } | null {
  const normalized = normalizeShortcut(shortcut);
  if (!normalized) return null;
  const parts = normalized.split('+');
  const key = parts[parts.length - 1]!;
  return { mods: parts.slice(0, -1), key };
}

const DISPLAY_KEY_NAMES_MAC: Record<string, string> = {
  Enter: '↵',
  Space: '空格',
  Backspace: '⌫',
  Delete: '⌦',
  Tab: '⇥',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  '=': '=',
  '-': '-'
};

const DISPLAY_KEY_NAMES_WIN: Record<string, string> = {
  Enter: 'Enter',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Del',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→'
};

/** Format an accelerator into discrete keycap tokens (macOS uses glyphs, Windows/Linux uses text). */
export function formatShortcutKeycaps(
  shortcut: string | null | undefined,
  platform?: string,
  unassignedLabel = '未分配'
): string[] {
  if (!shortcut) return [unassignedLabel];
  const parsed = splitShortcut(shortcut);
  if (!parsed) return [unassignedLabel];
  const mac = isMacDesktopPlatform(platform);
  const caps: string[] = [];
  for (const mod of parsed.mods) {
    if (mod === 'Mod') caps.push(mac ? '⌘' : 'Ctrl');
    else if (mod === 'Meta') caps.push(mac ? '⌘' : 'Win');
    else if (mod === 'Ctrl') caps.push(mac ? '⌃' : 'Ctrl');
    else if (mod === 'Alt') caps.push(mac ? '⌥' : 'Alt');
    else if (mod === 'Shift') caps.push(mac ? '⇧' : 'Shift');
  }
  const keyLabel = mac
    ? (DISPLAY_KEY_NAMES_MAC[parsed.key] ?? parsed.key)
    : (DISPLAY_KEY_NAMES_WIN[parsed.key] ?? parsed.key);
  caps.push(keyLabel);
  return caps;
}

/** Compact one-line label for tooltips, menu hints and search matching. */
export function formatShortcutLabel(
  shortcut: string | null | undefined,
  platform?: string,
  unassignedLabel = '未分配'
): string {
  const caps = formatShortcutKeycaps(shortcut, platform, unassignedLabel);
  if (caps.length === 1 && caps[0] === unassignedLabel) return unassignedLabel;
  return isMacDesktopPlatform(platform) ? caps.join('') : caps.join('+');
}

function mainKeyFromEvent(event: KeyEventLike): string | null {
  const code = event.code ?? '';
  if (event.altKey && /^(Key[A-Z]|Digit[0-9])$/.test(code)) {
    return normalizeMainKey(code);
  }
  const fromKey = event.key ? normalizeMainKey(event.key) : null;
  if (fromKey && /^[A-Z0-9]$/.test(fromKey)) {
    // Shift+punctuation produces shifted characters (`+`, `_`); prefer physical code when available.
    if ((fromKey === '+' || fromKey === '_') && event.code) {
      if (event.code === 'Equal' || event.code === 'NumpadAdd') return '=';
      if (event.code === 'Minus' || event.code === 'NumpadSubtract') return '-';
    }
    return fromKey;
  }
  if (fromKey) return fromKey;
  if (event.code) {
    if (event.code === 'Equal' || event.code === 'NumpadAdd') return '=';
    if (event.code === 'Minus' || event.code === 'NumpadSubtract') return '-';
    return normalizeMainKey(event.code);
  }
  return null;
}

/** Strictly match a DOM-like keyboard event against a canonical or raw shortcut. */
export function matchesShortcutEvent(
  event: KeyEventLike,
  shortcut: string | null | undefined,
  platform?: string
): boolean {
  if (!shortcut || event.repeat || event.isComposing) return false;
  const parsed = splitShortcut(shortcut);
  if (!parsed) return false;
  const mac = isMacDesktopPlatform(platform);

  let needMeta = false;
  let needCtrl = false;
  let needAlt = false;
  let needShift = false;
  for (const mod of parsed.mods) {
    if (mod === 'Mod') {
      if (mac) needMeta = true;
      else needCtrl = true;
    } else if (mod === 'Meta') needMeta = true;
    else if (mod === 'Ctrl') needCtrl = true;
    else if (mod === 'Alt') needAlt = true;
    else if (mod === 'Shift') needShift = true;
  }
  // `=` and `+` share a physical key: accept Shift+= (`+`) for `Mod+=` zoom bindings.
  const shiftMatches =
    Boolean(event.shiftKey) === needShift ||
    (parsed.key === '=' && needAlt === false);
  if (
    Boolean(event.metaKey) !== needMeta ||
    Boolean(event.ctrlKey) !== needCtrl ||
    Boolean(event.altKey) !== needAlt ||
    !shiftMatches
  ) {
    return false;
  }
  return mainKeyFromEvent(event) === parsed.key;
}

/** Match Electron `before-input-event` input without constructing DOM events. */
export function matchesMainInputShortcut(
  input: MainInputLike,
  shortcut: string | null | undefined,
  platform?: string
): boolean {
  if (!input || (input.type !== undefined && input.type !== 'keyDown')) return false;
  if (input.isAutoRepeat || input.isComposing) return false;
  return matchesShortcutEvent(
    {
      key: input.key ?? '',
      code: input.code,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift
    },
    shortcut,
    platform
  );
}

/** Convert canonical shortcut to Electron menu accelerator (`CommandOrControl` etc.). */
export function toElectronAccelerator(
  shortcut: string | null | undefined
): string | undefined {
  const parsed = splitShortcut(shortcut ?? '');
  if (!parsed) return undefined;
  const out: string[] = [];
  for (const mod of parsed.mods) {
    if (mod === 'Mod') out.push('CommandOrControl');
    else if (mod === 'Ctrl') out.push('Control');
    else if (mod === 'Meta') out.push('Command');
    else if (mod === 'Alt') out.push('Alt');
    else if (mod === 'Shift') out.push('Shift');
  }
  const keyMap: Record<string, string> = {
    '=': '=',
    '-': '-',
    ',': ',',
    '.': '.',
    '/': '/',
    '\\': '\\',
    '[': '[',
    ']': ']',
    ';': ';',
    "'": "'",
    '`': '`',
    Space: 'Space',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right'
  };
  out.push(keyMap[parsed.key] ?? parsed.key);
  return out.join('+');
}

/** Convert a captured keyboard event during recording into a canonical shortcut string. */
export function shortcutFromKeyEvent(event: KeyEventLike): string | null {
  const rawKey = event.key;
  if (!rawKey || rawKey === 'Dead' || rawKey === 'Unidentified') return null;
  if (['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(rawKey)) return null;
  const tokens: string[] = [];
  if (event.metaKey || event.ctrlKey) tokens.push('Mod');
  if (event.altKey) tokens.push('Alt');
  if (event.shiftKey) tokens.push('Shift');
  let mainKey = normalizeMainKey(rawKey);
  if (mainKey === '+') mainKey = '=';
  if (mainKey === '_') mainKey = '-';
  // Shift+digit / Shift+punctuation produces shifted glyphs (`!`, `?`, `<`); recorder must
  // store the physical key (`1`, `/`, `,`) so `matchesShortcutEvent` matches it later.
  if (event.shiftKey && event.code) {
    const codeKey = normalizeMainKey(event.code);
    if (codeKey && mainKey !== codeKey && !/^[A-Z0-9]$/.test(mainKey ?? '')) {
      mainKey = codeKey;
    }
  }
  if (!mainKey && event.code) mainKey = normalizeMainKey(event.code);
  if (!mainKey) return null;
  // Bare letter/digit rejection is scope-dependent; callers use `validateShortcutRecording`.
  if (tokens.length === 0 && /^[A-Z0-9]$/.test(mainKey)) return null;
  return normalizeShortcut([...tokens, mainKey].join('+'));
}

/** True when the binding uses a command modifier (`Mod` / `Meta` / `Ctrl`). */
export function hasShortcutCommandModifier(shortcut: string | null | undefined): boolean {
  if (!shortcut) return false;
  const parsed = splitShortcut(shortcut);
  if (!parsed) return false;
  return parsed.mods.some((mod) => mod === 'Mod' || mod === 'Meta' || mod === 'Ctrl');
}

/** True when the binding uses `Mod` / `Meta` / `Ctrl` / `Alt` (Shift alone does not count). */
export function hasShortcutNonShiftModifier(shortcut: string | null | undefined): boolean {
  if (!shortcut) return false;
  const parsed = splitShortcut(shortcut);
  if (!parsed) return false;
  return parsed.mods.some(
    (mod) => mod === 'Mod' || mod === 'Meta' || mod === 'Ctrl' || mod === 'Alt'
  );
}

export function shortcutMainKey(shortcut: string | null | undefined): string | null {
  if (!shortcut) return null;
  return splitShortcut(shortcut)?.key ?? null;
}

/**
 * Bare keys (no Ctrl/Alt/Meta/Mod) are only owned by these scoped commands and only fire
 * outside editable text targets. Keeping this list shared ensures the recorder never
 * saves a bare key that `WorkbenchPage` or main-process dispatch would skip.
 */
const BARE_KEY_COMMAND_IDS: ReadonlySet<ShortcutCommandId> = new Set([
  'workbench.captureFrame',
  'workbench.grabAudioTranscript',
  'practice.pinToBlackboard',
  'practice.previousItem',
  'practice.nextItem'
]);

export function commandSupportsBareKey(commandId: ShortcutCommandId): boolean {
  return BARE_KEY_COMMAND_IDS.has(commandId);
}

export function isBareShortcut(shortcut: string | null | undefined): boolean {
  if (!shortcut) return false;
  const parsed = splitShortcut(shortcut);
  if (!parsed) return false;
  return parsed.mods.length === 0;
}

export type ShortcutRecordingValidation =
  | { ok: true; shortcut: string }
  | { ok: false; reason: string };

/**
 * Single source of truth for whether a captured shortcut is recordable for a command's scope
 * and will actually be honoured by its runtime owner (shell DOM, main before-input-event,
 * embedded course view, notes editors, or practice flow).
 *
 * Runtime ownership matrix:
 * - global.*: shell `before-input-event` + course `resolveCourseViewShortcut` + Workbench DOM
 *   all require a command modifier (`Mod`/`Ctrl`/`Meta`); bare / Alt-only keys never fire there.
 * - workbench.captureFrame / grabAudioTranscript: shell `useStudyDesk` and course
 *   `resolveCourseViewShortcut` only handle single-key (optional Shift) non-input bindings.
 * - workbench.* (other): main `before-input-event` and `WorkbenchPage` non-bare loop require
 *   a command modifier; Alt-only or bare keys are rejected by those dispatchers.
 * - notes.*: NotesPanel / VaultNotesModule / LiveMarkdownEditor / Workbench all run in DOM;
 *   command modifiers (`Mod`/`Ctrl`/`Meta`) work in both editors and inputs without hijacking typing.
 * - practice.resolveIssue / newPaper: require a command modifier (works in inputs for resolve,
 *   matches Workbench non-bare loop for newPaper).
 * - practice.pinToBlackboard / previousItem / nextItem: module-owned bare letters (`P`/`K`/`J`
 *   by default) or command-modifier chords handled by `PracticeV3IssuesFlowView`.
 */
export function validateShortcutRecording(
  commandId: ShortcutCommandId,
  candidate: string | null | undefined,
  platform: string = resolveDesktopPlatform()
): ShortcutRecordingValidation {
  const command = SHORTCUT_COMMANDS.find((item) => item.id === commandId);
  if (!command) return { ok: false, reason: '未知命令，无法录制快捷键' };
  if (command.readOnly) return { ok: false, reason: '内置只读热键不可修改' };
  const normalized = candidate ? normalizeShortcut(candidate) : null;
  if (!normalized) {
    return { ok: false, reason: '请按下有效按键组合（Esc 取消录制）' };
  }
  const mainKey = shortcutMainKey(normalized);
  const mac = isMacDesktopPlatform(platform);
  const modLabel = mac ? '⌘/Ctrl' : 'Ctrl';
  if (mainKey === 'Tab') {
    return { ok: false, reason: 'Tab 用于切换控件焦点，不能绑定为快捷键' };
  }
  if (normalized === 'Mod+R') {
    return {
      ok: false,
      reason: `菜单「重新加载媒体页」固定占用 ${modLabel}+R，请换一个组合`
    };
  }
  if (normalized === 'Mod+W') {
    return { ok: false, reason: '关闭窗口快捷键 ⌘W / Ctrl+W 不可占用' };
  }
  if (normalized === 'Mod+Tab') {
    return { ok: false, reason: '系统切换窗口快捷键 ⌘Tab / Alt+Tab 不可占用' };
  }
  if (normalized === 'Alt+Tab') {
    return { ok: false, reason: '系统切换窗口快捷键 Alt+Tab 不可占用' };
  }
  if (normalized === 'Alt+F4') {
    return { ok: false, reason: '系统关闭窗口快捷键 Alt+F4 不可占用' };
  }
  if (mac && (normalized === 'Mod+Q' || normalized === 'Mod+M')) {
    return {
      ok: false,
      reason: normalized === 'Mod+Q' ? '系统退出快捷键 ⌘Q 不可占用' : '系统最小化快捷键 ⌘M 不可占用'
    };
  }

  const hasCommandMod = hasShortcutCommandModifier(normalized);
  const parsed = splitShortcut(normalized)!;
  const onlyShiftBesidesBare = parsed.mods.every((mod) => mod === 'Shift');

  if (command.scope === 'practice' && commandId !== 'practice.newPaper' && commandId !== 'practice.resolveIssue') {
    if (onlyShiftBesidesBare && mainKey && /^[A-Z]$/.test(mainKey)) {
      return { ok: true, shortcut: normalized };
    }
    if (hasCommandMod) return { ok: true, shortcut: normalized };
    return {
      ok: false,
      reason: `「${command.label}」请按单字母键（默认 P/K/J），或带 ${modLabel} 的组合键`
    };
  }

  if (
    commandId === 'workbench.captureFrame' ||
    commandId === 'workbench.grabAudioTranscript'
  ) {
    if (onlyShiftBesidesBare && mainKey && /^[A-Z]$/.test(mainKey)) {
      return { ok: true, shortcut: normalized };
    }
    return {
      ok: false,
      reason: `「${command.label}」在壳层输入保护下仅支持单字母热键（如 ${commandId === 'workbench.captureFrame' ? 'S' : 'A'}，可加 Shift），带修饰键组合不会被执行端接收`
    };
  }

  if (!hasCommandMod) {
    if (parsed.mods.includes('Alt')) {
      return {
        ok: false,
        reason: `仅含 ${mac ? '⌥/Alt' : 'Alt'} 的组合在课程网页拦截或系统菜单中会被拒收，请改用 ${modLabel} 组合`
      };
    }
    return {
      ok: false,
      reason: `「${command.label}」需包含 ${modLabel} 修饰键（课程页拦截与全局分发只接收带修饰键组合）`
    };
  }
  return { ok: true, shortcut: normalized };
}

/** Convert a keydown during recording into a validated binding for `commandId`. */
export function validateShortcutKeyEvent(
  commandId: ShortcutCommandId,
  event: KeyEventLike & { keyCode?: number },
  platform?: string
): ShortcutRecordingValidation {
  if (event.isComposing || event.keyCode === 229) {
    return { ok: false, reason: '输入法合成期间无法录制，请先完成文字输入' };
  }
  if (!event.key || ['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(event.key)) {
    return { ok: false, reason: '请按下具体按键（可同时按住修饰键），Esc 取消录制' };
  }
  let captured = shortcutFromKeyEvent(event);
  if (!captured && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const bareKey = normalizeMainKey(event.key) ?? (event.code ? normalizeMainKey(event.code) : null);
    if (bareKey) {
      captured = normalizeShortcut(event.shiftKey ? `Shift+${bareKey}` : bareKey);
    }
  }
  if (!captured) {
    return { ok: false, reason: `请按下含 ${isMacDesktopPlatform(platform) ? '⌘/Ctrl' : 'Ctrl'} 的组合键（Esc 取消录制）` };
  }
  return validateShortcutRecording(commandId, captured, platform);
}

/** Resolve default bindings + user overrides (only known, bindable command ids survive). */
export function resolveEffectiveShortcuts(
  overrides?: ShortcutOverrides | null
): Record<ShortcutCommandId, string | null> {
  const result = {} as Record<ShortcutCommandId, string | null>;
  for (const command of SHORTCUT_COMMANDS) {
    if (command.readOnly) {
      result[command.id] = null;
      continue;
    }
    const raw = overrides && Object.prototype.hasOwnProperty.call(overrides, command.id)
      ? overrides[command.id]
      : undefined;
    if (raw === undefined) {
      result[command.id] = command.defaultShortcut;
    } else if (raw === null || raw === '') {
      result[command.id] = null;
    } else {
      result[command.id] = normalizeShortcut(raw);
    }
  }
  return result;
}

/** Sanitize persisted raw YAML/JSON `shortcuts` map, keeping only non-default overrides. */
export function sanitizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: ShortcutOverrides = {};
  for (const command of SHORTCUT_COMMANDS) {
    if (command.readOnly) continue;
    if (!Object.prototype.hasOwnProperty.call(record, command.id)) continue;
    const value = record[command.id];
    if (value === null) {
      if (command.defaultShortcut !== null) out[command.id] = null;
      continue;
    }
    if (typeof value !== 'string') continue;
    const normalized = normalizeShortcut(value);
    if (!normalized) continue;
    if (normalized !== command.defaultShortcut) out[command.id] = normalized;
  }
  return out;
}

/** Compute the next overrides map when setting one command's shortcut (auto-prunes defaults). */
export function applyShortcutOverride(
  current: ShortcutOverrides | undefined,
  commandId: ShortcutCommandId,
  nextShortcut: string | null
): ShortcutOverrides {
  const command = SHORTCUT_COMMANDS.find((item) => item.id === commandId);
  if (!command || command.readOnly) return { ...(current ?? {}) };
  const next = { ...(current ?? {}) };
  const normalized = nextShortcut === null ? null : normalizeShortcut(nextShortcut);
  if (normalized === command.defaultShortcut || (normalized === null && command.defaultShortcut === null)) {
    delete next[commandId];
  } else {
    next[commandId] = normalized;
  }
  return next;
}

export function isShortcutModified(
  commandId: ShortcutCommandId,
  overrides?: ShortcutOverrides | null
): boolean {
  const command = SHORTCUT_COMMANDS.find((item) => item.id === commandId);
  if (!command || command.readOnly || !overrides) return false;
  if (!Object.prototype.hasOwnProperty.call(overrides, commandId)) return false;
  const override = overrides[commandId];
  if (override === null) return command.defaultShortcut !== null;
  const normalized = normalizeShortcut(override);
  return normalized !== null && normalized !== command.defaultShortcut;
}

/** Map of commandId -> conflicting peer commandIds (same scope, identical non-null binding). */
export function findShortcutConflicts(
  effective: Record<ShortcutCommandId, string | null>
): Partial<Record<ShortcutCommandId, ShortcutCommandId[]>> {
  const byScopeAndKey = new Map<string, ShortcutCommandId[]>();
  for (const command of SHORTCUT_COMMANDS) {
    if (command.readOnly) continue;
    const combo = effective[command.id];
    if (!combo) continue;
    const normalized = normalizeShortcut(combo);
    if (!normalized) continue;
    const key = `${command.scope}::${normalized}`;
    const list = byScopeAndKey.get(key) ?? [];
    list.push(command.id);
    byScopeAndKey.set(key, list);
  }
  const conflicts: Partial<Record<ShortcutCommandId, ShortcutCommandId[]>> = {};
  for (const list of byScopeAndKey.values()) {
    if (list.length < 2) continue;
    for (const id of list) {
      conflicts[id] = list.filter((peer) => peer !== id);
    }
  }
  return conflicts;
}

export type ShortcutFilterStatus = 'all' | 'modified' | 'unassigned' | 'conflict';

export interface ShortcutRowState {
  command: ShortcutCommandDefinition;
  effective: string | null;
  modified: boolean;
  unassigned: boolean;
  conflictPeers: ShortcutCommandId[];
}

export function buildShortcutRows(
  overrides?: ShortcutOverrides | null
): ShortcutRowState[] {
  const effective = resolveEffectiveShortcuts(overrides);
  const conflicts = findShortcutConflicts(effective);
  return SHORTCUT_COMMANDS.map((command) => ({
    command,
    effective: command.readOnly ? null : effective[command.id],
    modified: isShortcutModified(command.id, overrides),
    unassigned: !command.readOnly && effective[command.id] === null,
    conflictPeers: conflicts[command.id] ?? []
  }));
}

export interface ShortcutStatusCounts {
  all: number;
  modified: number;
  unassigned: number;
  conflict: number;
}

export function countShortcutStatuses(rows: readonly ShortcutRowState[]): ShortcutStatusCounts {
  let modified = 0;
  let unassigned = 0;
  let conflict = 0;
  for (const row of rows) {
    if (row.modified) modified += 1;
    if (row.unassigned) unassigned += 1;
    if (row.conflictPeers.length > 0) conflict += 1;
  }
  return { all: rows.length, modified, unassigned, conflict };
}

export function shortcutRowMatchesQuery(
  row: ShortcutRowState,
  query: string,
  platform?: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const compactQ = q.replace(/\s+/g, '');
  const haystack = [
    row.command.label,
    row.command.description,
    row.command.id,
    row.command.scope,
    ...row.command.keywords,
    row.effective ?? '',
    row.unassigned && !row.command.readOnly ? '未分配 unassigned' : '',
    formatShortcutLabel(row.effective, platform, ''),
    formatShortcutKeycaps(row.effective, platform, '').join(' ')
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(q) || haystack.replace(/\s+/g, '').includes(compactQ);
}

export function filterShortcutRows(
  rows: readonly ShortcutRowState[],
  status: ShortcutFilterStatus,
  query: string,
  platform?: string
): ShortcutRowState[] {
  return rows.filter((row) => {
    if (status === 'modified' && !row.modified) return false;
    if (status === 'unassigned' && !row.unassigned) return false;
    if (status === 'conflict' && row.conflictPeers.length === 0) return false;
    return shortcutRowMatchesQuery(row, query, platform);
  });
}

/** Kept for backwards compatibility with initial background distill tests; now honors overrides. */
export function matchesBackgroundDistillShortcut(
  event: Pick<
    KeyboardEvent,
    'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'isComposing'
  >,
  platform?: string,
  overrides?: ShortcutOverrides | null
): boolean {
  const effective = resolveEffectiveShortcuts(overrides);
  return matchesShortcutEvent(event, effective[BACKGROUND_DISTILL_COMMAND_ID], platform);
}
