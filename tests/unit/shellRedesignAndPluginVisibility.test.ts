import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WindowManager,
  type ModuleWindowHandle,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';
import { parseSettingsYaml, serializeSettingsYaml } from '../../src/main/settingsYaml';
import {
  loadSettings,
  saveSettingsWithResult,
  sanitizeSettings,
  toPublicSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';
import { parseStandaloneModule } from '../../src/renderer/src/modules/parseStandaloneModule';
import { SidebarNav } from '../../src/renderer/src/ui/SidebarNav';
import { TopBar } from '../../src/renderer/src/ui/TopBar';
import {
  ZoomHud,
  ZoomHudController,
  ZoomHudView,
  ZOOM_HUD_FADE_MS,
  ZOOM_HUD_HOLD_MS,
  type ZoomHudPhase
} from '../../src/renderer/src/ui/ZoomHud';
import {
  OPTIONAL_HIDEABLE_MODULES,
  isModuleVisible,
  sanitizeHiddenModules
} from '../../src/shared/modules';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  pickSettingsExpectedBase,
  type StudyDeskSettings
} from '../../src/shared/settings';

const tmpRoots: string[] = [];

function makeTempRoot(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-shell-redesign-${name}-`));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tmpRoots.length > 0) {
    const dir = tmpRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeView(): ViewLike {
  return {
    setBounds: () => undefined,
    setVisible: () => undefined,
    getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    getVisible: () => false
  };
}

function makeWindow(): WindowLike {
  return {
    getContentBounds: () => ({ width: 1000, height: 700 }),
    isDestroyed: () => false,
    isMinimized: () => false
  };
}

describe('optional module visibility and settings persistence', () => {
  it('uses one hideable-module whitelist and keeps static availability separate', () => {
    expect(OPTIONAL_HIDEABLE_MODULES).toEqual(['pdf', 'practice']);
    expect(sanitizeHiddenModules(['pdf', 'unknown', 'practice', 'pdf', 42])).toEqual([
      'pdf',
      'practice'
    ]);
    expect(sanitizeHiddenModules(undefined)).toEqual([]);
    expect(isModuleVisible('pdf', [])).toBe(true);
    expect(isModuleVisible('pdf', ['pdf'])).toBe(false);
    expect(isModuleVisible('practice', ['practice'])).toBe(false);
    expect(isModuleVisible('workbench', ['pdf', 'practice'])).toBe(true);
    expect(isModuleVisible('settings', ['pdf', 'practice'])).toBe(true);
    expect(isModuleVisible('agent', [])).toBe(false);

    const disabledPdfPlugin = [
      {
        id: 'pdf-ppt',
        name: 'PDF / PPT',
        version: '1.0.0',
        description: '',
        state: 'disabled' as const,
        optional: true,
        error: null,
        capabilities: [],
        updatedAt: ''
      }
    ];
    expect(isModuleVisible('pdf', [], disabledPdfPlugin)).toBe(false);
    expect(isModuleVisible('workbench', [], disabledPdfPlugin)).toBe(true);
  });

  it('sanitizes, round-trips and broadcasts plugins.hiddenModules through YAML and summary', () => {
    const sanitized = sanitizeSettings({
      plugins: { hiddenModules: ['pdf', 'bogus', 'practice', 'pdf'] },
      appearance: { brandLogo: 'owl', defaultSplitOrientation: 'vertical' }
    });
    expect(sanitized.plugins.hiddenModules).toEqual(['pdf', 'practice']);
    expect(sanitizeSettings({}).plugins.hiddenModules).toEqual([]);

    const settings: StudyDeskSettings = {
      ...(JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings),
      plugins: { hiddenModules: ['pdf', 'practice'] }
    };
    const yaml = serializeSettingsYaml(settings);
    expect(yaml).toContain('plugins:');
    expect(yaml).toContain('  hiddenModules:');
    expect(yaml).toContain('    - "pdf"');
    expect(yaml).toContain('    - "practice"');
    expect(sanitizeSettings(parseSettingsYaml(yaml))).toEqual(settings);
    expect(toSettingsSummary(settings, 3).hiddenModules).toEqual(['pdf', 'practice']);
    expect(toPublicSettings(settings, '/vault').plugins.hiddenModules).toEqual(['pdf', 'practice']);
  });

  it('detects expectedBase conflicts on plugins.hiddenModules and keeps SettingsSummary in sync', () => {
    const root = makeTempRoot('settings');
    const options = { env: {}, homeDir: root };
    const first = saveSettingsWithResult(root, { plugins: { hiddenModules: ['pdf'] } }, options);
    expect(first.ok).toBe(true);
    expect(first.settings.plugins.hiddenModules).toEqual(['pdf']);
    expect(loadSettings(root, options).plugins.hiddenModules).toEqual(['pdf']);
    expect(toSettingsSummary(first.settings, 0).hiddenModules).toEqual(['pdf']);

    const base = pickSettingsExpectedBase(first.settings);
    const second = saveSettingsWithResult(
      root,
      { plugins: { hiddenModules: ['practice'] } },
      options
    );
    expect(second.ok).toBe(true);
    expect(second.settings.plugins.hiddenModules).toEqual(['practice']);

    const conflict = saveSettingsWithResult(
      root,
      { expectedBase: base, plugins: { hiddenModules: ['pdf', 'practice'] } },
      options
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.persisted).toBe(false);
    expect(conflict.conflicts?.map((item) => item.path)).toContain('plugins.hiddenModules');
    expect(conflict.settings?.plugins.hiddenModules).toEqual(['practice']);
  });

  it('guards detached module parsing with the same hidden-module oracle', () => {
    expect(parseStandaloneModule('?module=pdf')).toBe('pdf');
    expect(parseStandaloneModule('?module=pdf', ['pdf'])).toBeNull();
    expect(parseStandaloneModule('?module=practice', ['pdf'])).toBe('practice');
    expect(parseStandaloneModule('?module=unknown')).toBeNull();
  });
});

describe('WindowManager optional module guard', () => {
  it('refuses to open a hidden module window and can close one module by id', () => {
    const created: string[] = [];
    const closed: string[] = [];
    const manager = new WindowManager({
      window: makeWindow(),
      courseView: makeView(),
      selectorView: makeView(),
      isModuleVisible: (moduleId) => moduleId !== 'pdf',
      createModuleWindow: (moduleId) => {
        created.push(moduleId);
        const handle: ModuleWindowHandle = {
          isDestroyed: () => false,
          focus: () => undefined,
          close: () => {
            closed.push(moduleId);
          },
          on: () => undefined
        };
        return handle;
      }
    });

    const hidden = manager.openModuleWindow('pdf');
    expect(hidden.ok).toBe(false);
    expect(hidden.detached).toBe(false);
    expect(hidden.error).toContain('隐藏');
    expect(created).toEqual([]);

    const opened = manager.openModuleWindow('practice');
    expect(opened).toEqual({ ok: true, moduleId: 'practice', detached: true });
    expect(created).toEqual(['practice']);
    expect(manager.listModuleWindows()).toEqual(['practice']);

    expect(manager.closeModuleWindow('practice')).toBe(true);
    expect(closed).toEqual(['practice']);
    expect(manager.listModuleWindows()).toEqual([]);
    expect(manager.closeModuleWindow('practice')).toBe(false);
    manager.dispose();
  });
});

describe('ZoomHud transient zoom feedback', () => {
  it('does not render on initial mount even when the initial factor is already zoomed', () => {
    const onReset = vi.fn();
    expect(renderToStaticMarkup(createElement(ZoomHud, { factor: 0.9, onReset }))).toBe('');
    expect(renderToStaticMarkup(createElement(ZoomHud, { factor: 1, onReset }))).toBe('');
    const html = renderToStaticMarkup(
      createElement(ZoomHudView, { phase: 'visible', factor: 0.9, onReset })
    );
    expect(html).toContain('data-testid="zoom-hud"');
    expect(html).toContain('缩放 90%');
    expect(html).toContain('⌘0 恢复');
    expect(html).toContain('is-visible');
    expect(html.replace(/<[^>]+>/g, '')).toContain('缩放 90% · ⌘0 恢复');
  });

  it('appears after a post-mount zoom change, auto-fades after 1.5s, pauses on hover and resets on click', () => {
    vi.useFakeTimers();
    const onReset = vi.fn();
    const controller = new ZoomHudController({ initialFactor: 1, onReset });
    const phases: ZoomHudPhase[] = [];
    const unsubscribe = controller.subscribe((snapshot) => phases.push(snapshot.phase));

    controller.syncFactor(1);
    expect(controller.getSnapshot().phase).toBe('hidden');

    controller.syncFactor(0.9);
    expect(controller.getSnapshot().phase).toBe('visible');
    expect(phases).toContain('visible');

    vi.advanceTimersByTime(ZOOM_HUD_HOLD_MS - 1);
    expect(controller.getSnapshot().phase).toBe('visible');
    vi.advanceTimersByTime(1);
    expect(controller.getSnapshot().phase).toBe('leaving');
    vi.advanceTimersByTime(ZOOM_HUD_FADE_MS);
    expect(controller.getSnapshot().phase).toBe('hidden');

    controller.syncFactor(0.8);
    vi.advanceTimersByTime(1000);
    controller.syncFactor(0.7);
    vi.advanceTimersByTime(1000);
    expect(controller.getSnapshot().phase).toBe('visible');
    vi.advanceTimersByTime(500);
    expect(controller.getSnapshot().phase).toBe('leaving');
    vi.advanceTimersByTime(ZOOM_HUD_FADE_MS);

    controller.syncFactor(0.9);
    vi.advanceTimersByTime(1000);
    controller.hoverStart();
    vi.advanceTimersByTime(5000);
    expect(controller.getSnapshot().phase).toBe('visible');
    controller.hoverEnd();
    vi.advanceTimersByTime(500);
    expect(controller.getSnapshot().phase).toBe('leaving');

    controller.reset();
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe('hidden');

    unsubscribe();
    controller.dispose();
  });

  it('does not reveal when the initial mount syncs a pre-existing zoomed factor', () => {
    const controller = new ZoomHudController({ initialFactor: 0.9, onReset: () => undefined });
    controller.syncFactor(0.9);
    expect(controller.getSnapshot().phase).toBe('hidden');
    controller.dispose();
  });
});

describe('SidebarNav and TopBar shell redesign', () => {
  const baseSidebarProps = {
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

  it('drops static nav counts and the bottom search row while keeping the compact top search button', () => {
    const html = renderToStaticMarkup(createElement(SidebarNav, baseSidebarProps));
    expect(html).not.toContain('nav-count');
    expect(html).toContain('data-testid="nav-search-palette"');
    expect(html).toContain('data-tooltip="检索 ⌘K"');
    expect(html).toContain('data-tooltip="收起左侧栏 ⌘B"');
    expect(html).toContain('data-testid="nav-tasks"');
    expect(html).toContain('data-testid="nav-vault"');

    const footStart = html.indexOf('class="snav-foot"');
    expect(footStart).toBeGreaterThan(0);
    const foot = html.slice(footStart);
    expect(foot).not.toContain('nav-search-palette');
    expect(foot).not.toContain('检索');
    expect(foot).toContain('data-testid="nav-settings"');
  });

  it('isolates the collapsed navigation from keyboard focus', () => {
    const collapsed = renderToStaticMarkup(
      createElement(SidebarNav, { ...baseSidebarProps, collapsed: true })
    );
    const expanded = renderToStaticMarkup(createElement(SidebarNav, baseSidebarProps));
    expect(collapsed).toMatch(/<aside[^>]*\sinert=""/);
    expect(collapsed).toContain('aria-hidden="true"');
    expect(expanded).not.toMatch(/<aside[^>]*\sinert/);
  });

  it('keeps exactly one active sidebar entry when the settings footer is active', () => {
    const html = renderToStaticMarkup(
      createElement(SidebarNav, { ...baseSidebarProps, activeModule: 'settings' })
    );
    const navItemClasses = [...html.matchAll(/class="([^"]*\bnav-item\b[^"]*)"/g)].map(
      (match) => match[1] ?? ''
    );
    const activeClasses = navItemClasses.filter((value) =>
      value.split(/\s+/).includes('is-active')
    );
    expect(activeClasses).toHaveLength(1);
    expect(activeClasses[0]).toContain('snav-settings-btn');
    const settingsHtml = html.slice(html.indexOf('class="snav-foot"'));
    expect(settingsHtml).toMatch(/nav-item snav-settings-btn is-active/);
    expect(settingsHtml).toContain('aria-current="page"');
    // No primary entry keeps its active pill while the footer item is selected.
    const navHtml = html.slice(
      html.indexOf('class="snav-group"'),
      html.indexOf('class="snav-foot"')
    );
    expect(navHtml).not.toContain('is-active');
    expect(navHtml).not.toContain('aria-current="page"');
  });

  it('renders only the live pulse dot and filters hidden pdf/practice entries', () => {
    const liveHtml = renderToStaticMarkup(
      createElement(SidebarNav, { ...baseSidebarProps, distillActive: true })
    );
    expect(liveHtml).toContain('nav-live-dot');

    const hiddenHtml = renderToStaticMarkup(
      createElement(SidebarNav, {
        ...baseSidebarProps,
        hiddenModules: ['pdf', 'practice']
      })
    );
    expect(hiddenHtml).not.toContain('data-testid="nav-pdf"');
    expect(hiddenHtml).not.toContain('data-testid="nav-practice"');
    expect(hiddenHtml).toContain('data-testid="nav-tasks"');
    expect(hiddenHtml).toContain('data-testid="nav-vault"');
  });

  it('offers the right-click hide menu for optional modules only', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/ui/SidebarNav.tsx'),
      'utf8'
    );
    expect(source).toContain('onContextMenu');
    expect(source).toContain('从侧栏隐藏（设置中可恢复）');
    expect(source).toContain('isOptionalModuleId');
  });

  it('exposes the optional-module switches in the Settings system tab', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/SettingsModule.tsx'),
      'utf8'
    );
    expect(source).toContain('可选模块显示');
    expect(source).toContain('隐藏仅收起侧栏与快捷入口，不会删除已保存的本地数据。');
    expect(source).toContain('OPTIONAL_HIDEABLE_MODULES');
    expect(source).toContain('data-testid={`toggle-module-${moduleId}`}');
    expect(source).toContain('role="switch"');
  });

  it('removes the permanent zoom slot from TopBar and shows expand affordance when collapsed', () => {
    const baseProps = {
      activeModule: 'workbench' as const,
      state: null,
      onStartWebDistill: async (): Promise<unknown> => null,
      onStopWebDistill: async (): Promise<unknown> => null
    };
    const expanded = renderToStaticMarkup(createElement(TopBar, baseProps));
    expect(expanded).not.toContain('topbar-zoom-slot');
    expect(expanded).not.toContain('transient-zoom-chip');
    expect(expanded).not.toContain('topbar-expand-sidebar');

    const collapsed = renderToStaticMarkup(
      createElement(TopBar, {
        ...baseProps,
        collapsed: true,
        brandLogo: 'fox',
        onToggleCollapse: () => undefined
      })
    );
    expect(collapsed).toContain('data-testid="topbar-expand-sidebar"');
    expect(collapsed).toContain('data-tooltip="展开左侧栏 ⌘B"');
    expect(collapsed).toContain('StudyDesk');
    expect(collapsed).not.toContain('topbar-zoom-slot');
  });
});
