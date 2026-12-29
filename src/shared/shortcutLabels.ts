/** Returns platform-aware shortcut labels (macOS uses ⌘/⇧, Windows/Linux uses Ctrl/Shift+). */
export function isMacPlatform(platform?: string, userAgent?: string): boolean {
  if (platform !== undefined) return /mac/i.test(platform);
  if (userAgent !== undefined) return /Macintosh|Mac OS X/i.test(userAgent);
  if (typeof navigator !== 'undefined') {
    return /Mac/i.test(navigator.platform || navigator.userAgent);
  }
  return false;
}

/**
 * Resolve the active desktop platform id (`darwin` / `win32` / `linux`).
 * Prefers the DOM marker written by the preload bridge, then `window.studydesk.platform`,
 * then navigator. Falls back to `darwin` so legacy/SSR test environments keep the
 * historical macOS defaults (including macOS traffic-light CSS clearances).
 */
export function resolveDesktopPlatform(): string {
  if (typeof document !== 'undefined') {
    const marker = document.documentElement?.dataset?.platform;
    if (marker) return marker;
  }
  if (typeof window !== 'undefined') {
    const bridge = (window as unknown as { studydesk?: { platform?: string } }).studydesk;
    if (bridge?.platform) return bridge.platform;
  }
  if (typeof navigator !== 'undefined') {
    const nav = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
    if (/Win/i.test(nav)) return 'win32';
    if (/Mac/i.test(nav)) return 'darwin';
    if (/Linux|X11/i.test(nav)) return 'linux';
  }
  return 'darwin';
}

export function isMacDesktopPlatform(platform: string = resolveDesktopPlatform()): boolean {
  return platform === 'darwin' || /mac/i.test(platform);
}

export function isWindowsPlatform(platform: string = resolveDesktopPlatform()): boolean {
  return platform === 'win32';
}

export interface DesktopShortcutLabels {
  platform: string;
  isMac: boolean;
  isWindows: boolean;
  /** Modifier prefix: `⌘` on macOS, `Ctrl+` on Windows/Linux. */
  mod: string;
  search: string;
  toggleSidebar: string;
  toggleSplit: string;
  settings: string;
  resetZoom: string;
  zoomIn: string;
  zoomOut: string;
  courseZoomIn: string;
  courseZoomOut: string;
  courseZoomReset: string;
  fileManager: string;
  revealOpen: string;
  revealShow: string;
  revealOpenVault: string;
  revealOpenVaultTitle: string;
  revealViewBackup: string;
  revealLocateFailed: string;
  revealInterfaceNotReady: string;
  revealReadFailedHint: string;
}

/** Cross-platform shortcut + file-manager copy for menus, tooltips and buttons. */
export function desktopShortcutLabels(
  platform: string = resolveDesktopPlatform()
): DesktopShortcutLabels {
  const isMac = platform === 'darwin';
  const isWindows = platform === 'win32';
  const mod = isMac ? '⌘' : 'Ctrl+';
  const shift = isMac ? '⇧' : 'Shift+';
  const fileManager = isMac ? 'Finder' : '文件资源管理器';
  return {
    platform,
    isMac,
    isWindows,
    mod,
    search: `${mod}K`,
    toggleSidebar: `${mod}B`,
    toggleSplit: `${mod}${shift}L`,
    settings: `${mod},`,
    resetZoom: `${mod}0`,
    zoomIn: isMac ? `${mod}+` : `${mod}=`,
    zoomOut: `${mod}-`,
    courseZoomIn: isMac ? '⌥⌘+' : 'Alt+Ctrl+=',
    courseZoomOut: isMac ? '⌥⌘-' : 'Alt+Ctrl+-',
    courseZoomReset: isMac ? '⌥⌘0' : 'Alt+Ctrl+0',
    fileManager,
    revealOpen: isMac ? '在 Finder 打开' : `在${fileManager}中打开`,
    revealShow: isMac ? '在 Finder 显示' : `在${fileManager}中显示`,
    revealOpenVault: isMac ? '在 Finder 打开 Vault' : `在${fileManager}中打开 Vault`,
    revealOpenVaultTitle: isMac
      ? '在 Finder 中打开 Obsidian Vault'
      : `在${fileManager}中打开 Obsidian Vault`,
    revealViewBackup: isMac ? '在 Finder 查看已备份原文件' : `在${fileManager}中查看已备份原文件`,
    revealLocateFailed: isMac
      ? 'Finder 未能定位笔记，请重试。'
      : `${fileManager}未能定位笔记，请重试。`,
    revealInterfaceNotReady: isMac
      ? 'Finder 打开接口尚未就绪。'
      : `${fileManager}打开接口尚未就绪。`,
    revealReadFailedHint: isMac
      ? '读取笔记失败，可直接用 Finder / Obsidian 打开'
      : `读取笔记失败，可直接用${fileManager} / Obsidian 打开`
  };
}

export interface NoteShortcutLabels {
  mod: string;
  insertTimestamp: string;
  pasteImage: string;
  save: string;
  placeholder: string;
}

export function noteShortcutLabels(
  options: { platform?: string; userAgent?: string } = {}
): NoteShortcutLabels {
  const mac =
    options.platform !== undefined || options.userAgent !== undefined
      ? isMacPlatform(options.platform, options.userAgent)
      : isMacDesktopPlatform();
  const insertTimestamp = mac ? '⌘⇧T' : 'Ctrl+Shift+T';
  const pasteImage = mac ? '⌘V' : 'Ctrl+V';
  const save = mac ? '⌘S' : 'Ctrl+S';
  return {
    mod: mac ? '⌘' : 'Ctrl+',
    insertTimestamp,
    pasteImage,
    save,
    placeholder: `随手记（${insertTimestamp} 插时刻 · ${pasteImage} 贴图 · ${save} 保存）`
  };
}

/** Labels and dependency installation commands shared by renderer and main process. */
export function desktopSystemLabels(platform: string = resolveDesktopPlatform()) {
  const mac = platform === 'darwin';
  const win = platform === 'win32';
  return {
    trash: mac ? '废纸篓' : '回收站',
    fileManager: mac ? 'Finder' : '文件资源管理器',
    fileManagerAfterVerb: mac ? ' Finder' : '文件资源管理器',
    revealIn: mac ? '在 Finder 中显示' : '在文件资源管理器中显示',
    paste: mac ? '⌘V' : 'Ctrl+V',
    save: mac ? '⌘↵' : 'Ctrl+Enter',
    saveContinue: mac ? '⌘⇧↵' : 'Ctrl+Shift+Enter',
    ytDlp: mac
      ? 'brew install yt-dlp'
      : win
        ? 'winget install yt-dlp.yt-dlp'
        : 'sudo apt-get install yt-dlp',
    ffmpeg: mac
      ? 'brew install ffmpeg'
      : win
        ? 'winget install Gyan.FFmpeg'
        : '安装 ffmpeg 并加入 PATH',
    libreOffice: mac
      ? 'brew install --cask libreoffice'
      : win
        ? 'winget install TheDocumentFoundation.LibreOffice'
        : '安装 LibreOffice 并加入 PATH',
    poppler: mac
      ? 'brew install poppler'
      : win
        ? 'winget install oschwartz10612.Poppler'
        : 'sudo apt-get install poppler-utils'
  };
}
