import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsModule } from '../../src/renderer/src/modules/SettingsModule';
import { SidebarNav } from '../../src/renderer/src/ui/SidebarNav';
import {
  PANE_RESIZE_STEP_PX,
  clampPaneWidth,
  computeDraggedPaneWidth,
  computeKeyboardResizeWidth,
  parseStoredPaneWidth,
  persistPaneWidth,
  readStoredPaneWidth,
  resolvePaneResetWidth,
  type ResizablePaneHandleProps
} from '../../src/renderer/src/ui/useResizablePane';

const read = (path: string): string => fs.readFileSync(path, 'utf8');

interface MemoryStorage {
  storage: Storage;
  dump: () => Record<string, string>;
}

function createMemoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const values = new Map<string, string>(Object.entries(initial));
  const storage = {
    get length(): number {
      return values.size;
    },
    clear: (): void => {
      values.clear();
    },
    getItem: (key: string): string | null => values.get(key) ?? null,
    key: (index: number): string | null => Array.from(values.keys())[index] ?? null,
    removeItem: (key: string): void => {
      values.delete(key);
    },
    setItem: (key: string, value: string): void => {
      values.set(key, String(value));
    }
  } as Storage;
  return { storage, dump: () => Object.fromEntries(values) };
}

const settingsBaseProps = {
  state: null,
  uiZoomFactor: 1,
  onGetSettings: async () => null,
  onUpdateSettings: async () => ({ ok: false }),
  onTestEndpoint: async () => ({ ok: false, kind: 'asr' as const }),
  onGetAgentInfo: async () => ({
    receiverUrl: '',
    tokenConfigured: false,
    configSnippet: '',
    demoConfigSnippet: '',
    docsAvailable: false,
    docsPath: ''
  }),
  onCheckAgent: async () => ({ ok: false, output: '', error: '' }),
  onGetKbStatus: async () => null,
  onReindexKb: async () => null,
  onSearchKb: async () => ({ ok: false, mode: 'keyword' as const, hits: [] }),
  onAdjustZoom: async () => ({ target: 'ui', factor: 1 }),
  onCopyText: async () => false,
  onRevealPath: () => undefined,
  onRevealChromeExtension: () => undefined,
  onToast: () => undefined
};

const sidebarBaseProps = {
  activeModule: 'workbench' as const,
  collapsed: false,
  brandLogo: 'fox' as const,
  distillActive: false,
  hiddenModules: [] as const,
  plugins: [],
  onSelectModule: () => undefined,
  onToggleCollapse: () => undefined,
  onOpenSearch: () => undefined,
  onHideModule: () => undefined
};

const sidebarHandleProps: ResizablePaneHandleProps = {
  role: 'separator',
  'aria-orientation': 'vertical',
  'aria-label': '调整主侧栏宽度',
  'aria-valuemin': 176,
  'aria-valuemax': 320,
  'aria-valuenow': 265,
  'aria-valuetext': '265 像素',
  tabIndex: 0,
  onPointerDown: () => undefined,
  onDoubleClick: () => undefined,
  onKeyDown: () => undefined
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useResizablePane pure width model', () => {
  it('clamps dragged widths to each sidebar range', () => {
    expect(clampPaneWidth(150, 176, 320)).toBe(176);
    expect(clampPaneWidth(264.6, 176, 320)).toBe(265);
    expect(clampPaneWidth(700, 176, 320)).toBe(320);
    expect(clampPaneWidth(Number.NaN, 176, 320)).toBe(176);
    expect(clampPaneWidth(Number.POSITIVE_INFINITY, 176, 320)).toBe(176);

    expect(computeDraggedPaneWidth(216, 49, 176, 320)).toBe(265);
    expect(computeDraggedPaneWidth(220, 55, 180, 320)).toBe(275);
    expect(computeDraggedPaneWidth(216, -500, 176, 320)).toBe(176);
    expect(computeDraggedPaneWidth(216, 500, 176, 320)).toBe(320);
    expect(computeDraggedPaneWidth(220, -500, 180, 320)).toBe(180);
    expect(computeDraggedPaneWidth(220, 500, 180, 320)).toBe(320);
  });

  it('supports keyboard arrow fine-tuning and clamps at both bounds', () => {
    expect(computeKeyboardResizeWidth(216, 'ArrowRight', { minWidth: 176, maxWidth: 320 })).toBe(
      216 + PANE_RESIZE_STEP_PX
    );
    expect(computeKeyboardResizeWidth(216, 'ArrowLeft', { minWidth: 176, maxWidth: 320 })).toBe(
      216 - PANE_RESIZE_STEP_PX
    );
    expect(computeKeyboardResizeWidth(318, 'ArrowRight', { minWidth: 176, maxWidth: 320 })).toBe(
      320
    );
    expect(computeKeyboardResizeWidth(178, 'ArrowLeft', { minWidth: 176, maxWidth: 320 })).toBe(
      176
    );
    expect(
      computeKeyboardResizeWidth(216, 'ArrowRight', {
        minWidth: 176,
        maxWidth: 320,
        shiftKey: true
      })
    ).toBe(216 + PANE_RESIZE_STEP_PX * 3);
    expect(computeKeyboardResizeWidth(265, 'Home', { minWidth: 180, maxWidth: 320 })).toBe(180);
    expect(computeKeyboardResizeWidth(265, 'End', { minWidth: 180, maxWidth: 320 })).toBe(320);
    expect(computeKeyboardResizeWidth(265, 'ArrowUp', { minWidth: 180, maxWidth: 320 })).toBeNull();
  });

  it('restores the default width on double-click reset and persists the reset', () => {
    const { storage, dump } = createMemoryStorage({ 'studydesk.sidebarWidth': '300' });
    vi.stubGlobal('window', { localStorage: storage });

    expect(readStoredPaneWidth('studydesk.sidebarWidth', 176, 320)).toBe(300);
    const resetWidth = resolvePaneResetWidth(216, 176, 320);
    expect(resetWidth).toBe(216);
    expect(persistPaneWidth('studydesk.sidebarWidth', resetWidth)).toBe(true);
    expect(dump()['studydesk.sidebarWidth']).toBe('216');
    expect(readStoredPaneWidth('studydesk.sidebarWidth', 176, 320)).toBe(216);

    expect(resolvePaneResetWidth(400, 176, 320)).toBe(320);
    expect(resolvePaneResetWidth(100, 176, 320)).toBe(176);
  });

  it('persists widths to localStorage and rejects dirty or out-of-range stored values', () => {
    const { storage, dump } = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });

    expect(readStoredPaneWidth('studydesk.settingsSidebarWidth', 180, 320)).toBeNull();
    expect(persistPaneWidth('studydesk.settingsSidebarWidth', 275.4)).toBe(true);
    expect(dump()['studydesk.settingsSidebarWidth']).toBe('275');
    expect(readStoredPaneWidth('studydesk.settingsSidebarWidth', 180, 320)).toBe(275);

    const validCases: Array<[string, number]> = [
      ['180', 180],
      ['320', 320],
      [' 265 ', 265],
      ['265.6', 266]
    ];
    for (const [stored, expected] of validCases) {
      expect(parseStoredPaneWidth(stored, 180, 320)).toBe(expected);
    }

    const dirtyCases = [
      null,
      undefined,
      '',
      '   ',
      'abc',
      'NaN',
      'Infinity',
      '-20',
      '0x100',
      '275px',
      '179',
      '321',
      '99999'
    ];
    for (const stored of dirtyCases) {
      expect(parseStoredPaneWidth(stored, 180, 320), `dirty value ${String(stored)}`).toBeNull();
    }

    // The same persisted value is validated against each pane's own range.
    expect(parseStoredPaneWidth('178', 176, 320)).toBe(178);
    expect(parseStoredPaneWidth('178', 180, 320)).toBeNull();
  });

  it('tolerates missing or throwing localStorage access', () => {
    expect(readStoredPaneWidth('studydesk.sidebarWidth', 176, 320)).toBeNull();
    expect(persistPaneWidth('studydesk.sidebarWidth', 216)).toBe(false);

    const throwingStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      }
    } as unknown as Storage;
    vi.stubGlobal('window', { localStorage: throwingStorage });
    expect(readStoredPaneWidth('studydesk.sidebarWidth', 176, 320)).toBeNull();
    expect(persistPaneWidth('studydesk.sidebarWidth', 216)).toBe(false);
  });
});

describe('SidebarNav main sidebar resize handle', () => {
  it('renders an accessible separator handle when the sidebar is expanded', () => {
    const html = renderToStaticMarkup(
      createElement(SidebarNav, {
        ...sidebarBaseProps,
        resizeHandleProps: sidebarHandleProps
      })
    );
    expect(html).toContain('data-testid="snav-resize-handle"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-valuenow="265"');
    expect(html).toContain('aria-valuemin="176"');
    expect(html).toContain('aria-valuemax="320"');
  });

  it('hides the resize handle entirely when the sidebar is collapsed', () => {
    const collapsed = renderToStaticMarkup(
      createElement(SidebarNav, {
        ...sidebarBaseProps,
        collapsed: true,
        resizeHandleProps: sidebarHandleProps
      })
    );
    const expanded = renderToStaticMarkup(
      createElement(SidebarNav, {
        ...sidebarBaseProps,
        resizeHandleProps: sidebarHandleProps
      })
    );
    expect(collapsed).not.toContain('snav-resize-handle');
    expect(collapsed).not.toContain('role="separator"');
    expect(expanded).toContain('snav-resize-handle');
  });
});

describe('SettingsModule settings sidebar width', () => {
  it('applies the persisted width to the settings CSS variable and handle', () => {
    const { storage } = createMemoryStorage({ 'studydesk.settingsSidebarWidth': '275' });
    vi.stubGlobal('window', { localStorage: storage });
    const html = renderToStaticMarkup(createElement(SettingsModule, settingsBaseProps));
    expect(html).toMatch(/--settings-sidebar-width:\s*275px/);
    expect(html).toContain('data-testid="settings-sidebar-resize-handle"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-valuenow="275"');
    expect(html).toContain('aria-valuemin="180"');
    expect(html).toContain('aria-valuemax="320"');
  });

  it('falls back to 220px when stored width is missing or dirty', () => {
    const missing = renderToStaticMarkup(createElement(SettingsModule, settingsBaseProps));
    expect(missing).toMatch(/--settings-sidebar-width:\s*220px/);
    expect(missing).toContain('aria-valuenow="220"');

    for (const dirty of ['oops', '999', '100', '-5']) {
      const { storage } = createMemoryStorage({ 'studydesk.settingsSidebarWidth': dirty });
      vi.stubGlobal('window', { localStorage: storage });
      const html = renderToStaticMarkup(createElement(SettingsModule, settingsBaseProps));
      expect(html, `dirty stored width ${dirty}`).toMatch(/--settings-sidebar-width:\s*220px/);
      expect(html).toContain('aria-valuenow="220"');
    }
  });

  it('applies both minimum and maximum persisted settings widths', () => {
    for (const width of ['180', '320']) {
      const { storage } = createMemoryStorage({ 'studydesk.settingsSidebarWidth': width });
      vi.stubGlobal('window', { localStorage: storage });
      const html = renderToStaticMarkup(createElement(SettingsModule, settingsBaseProps));
      expect(html).toMatch(new RegExp(`--settings-sidebar-width:\\s*${width}px`));
      expect(html).toContain(`aria-valuenow="${width}"`);
    }
  });
});

describe('resizable sidebar styling & integration wiring', () => {
  const appCss = read('src/renderer/src/styles/app.css');
  const settingsCss = read('src/renderer/src/styles/settings-polish.css');
  const workbench = read('src/renderer/src/pages/WorkbenchPage.tsx');
  const settingsModule = read('src/renderer/src/modules/SettingsModule.tsx');
  const hook = read('src/renderer/src/ui/useResizablePane.ts');

  it('keeps handles invisible by default with a 6px hit area and 2px hover/drag rail', () => {
    expect(appCss).toContain('grid-template-columns: var(--sidebar-width) minmax(0, 1fr);');
    expect(appCss).toMatch(/\.pane-resize-handle\s*\{[^}]*width:\s*6px;/);
    expect(appCss).toMatch(/\.pane-resize-handle::after\s*\{[^}]*width:\s*2px;/);
    expect(appCss).toMatch(/\.pane-resize-handle::after\s*\{[^}]*opacity:\s*0;/);
    expect(appCss).toContain('.pane-resize-handle:hover::after');
    expect(appCss).toContain(".pane-resize-handle[data-dragging='true']::after");
    expect(appCss).toContain('html.is-resizing-pane');
    expect(appCss).toContain('user-select: none !important');
    expect(appCss).toContain('cursor: col-resize !important');
    expect(appCss).toMatch(/html\.is-resizing-pane \.app\s*\{[^}]*transition:\s*none;/);
  });

  it('wires the main sidebar width through --sidebar-width with 176-320 / 216 defaults', () => {
    expect(workbench).toContain('storageKey: MAIN_SIDEBAR_STORAGE_KEY');
    expect(workbench).toContain("const MAIN_SIDEBAR_STORAGE_KEY = 'studydesk.sidebarWidth'");
    expect(workbench).toContain('const MAIN_SIDEBAR_DEFAULT_WIDTH = 216;');
    expect(workbench).toContain('const MAIN_SIDEBAR_MIN_WIDTH = 176;');
    expect(workbench).toContain('const MAIN_SIDEBAR_MAX_WIDTH = 320;');
    expect(workbench).toContain("cssVariable: '--sidebar-width'");
    expect(workbench).toMatch(
      /style=\{\{\s*'--sidebar-width':\s*`\$\{mainSidebar\.width\}px`[^}]*\}\s*as\s*CSSProperties\}/
    );
    expect(workbench).toContain('resizeHandleProps={mainSidebar.handleProps}');
  });

  it('wires the settings sidebar using its own persisted CSS variable and 180-320 / 220 defaults', () => {
    expect(settingsModule).toContain(
      "const SETTINGS_SIDEBAR_STORAGE_KEY = 'studydesk.settingsSidebarWidth'"
    );
    expect(settingsModule).toContain('const SETTINGS_SIDEBAR_DEFAULT_WIDTH = 220;');
    expect(settingsModule).toContain('const SETTINGS_SIDEBAR_MIN_WIDTH = 180;');
    expect(settingsModule).toContain('const SETTINGS_SIDEBAR_MAX_WIDTH = 320;');
    expect(settingsModule).toContain("cssVariable: '--settings-sidebar-width'");
    expect(settingsCss).toMatch(
      /\.settings-sidebar\s*\{[^}]*width:\s*var\(--settings-sidebar-width, 220px\);/
    );
    expect(settingsCss).toMatch(/\.settings-resize-handle\s*\{[^}]*right:\s*-4px;/);
    expect(settingsCss).toContain('width: min(var(--settings-sidebar-width, 220px), 38vw);');
    expect(settingsCss).toMatch(
      /@media \(max-width: 900px\)\s*\{[\s\S]*\.settings-resize-handle\s*\{[^}]*display:\s*none;/
    );
  });

  it('prevents settings sidebar labels and footer text from wrapping or pushing the canvas', () => {
    expect(settingsCss).toMatch(/\.settings-back-btn\s*\{[^}]*white-space:\s*nowrap;/);
    expect(settingsCss).toMatch(
      /\.settings-nav-label\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/
    );
    expect(settingsCss).toMatch(
      /\.settings-nav-group-hint\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/
    );
    expect(settingsCss).toMatch(
      /\.settings-sidebar-footer > span:last-child\s*\{[^}]*text-overflow:\s*ellipsis;/
    );
    expect(settingsCss).toMatch(/\.settings-main-scroll\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0;/);
  });

  it('uses pointer events, rAF throttling, and double-click reset in the hook', () => {
    expect(hook).toContain('setPointerCapture');
    expect(hook).toContain("window.addEventListener('pointermove'");
    expect(hook).toContain("window.addEventListener('pointerup'");
    expect(hook).toContain("window.addEventListener('pointercancel'");
    expect(hook).toContain('createRafLatestConsumer');
    expect(hook).toContain('onDoubleClick: handleDoubleClick');
    expect(hook).toContain('resetToDefault');
    expect(hook).toContain("role: 'separator'");
    expect(hook).toContain("'aria-orientation': 'vertical'");
  });
});
