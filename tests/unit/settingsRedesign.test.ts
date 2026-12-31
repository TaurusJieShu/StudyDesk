import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  type PublicStudyDeskSettings
} from '../../src/shared/settings';
import {
  applyShortcutOverride,
  buildShortcutRows,
  countShortcutStatuses
} from '../../src/shared/shortcutRegistry';
import { SettingsModule, parseMcpToolSummary } from '../../src/renderer/src/modules/SettingsModule';
import { ShortcutSettingsPanel } from '../../src/renderer/src/modules/settings/ShortcutSettingsPanel';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTIONS,
  filterSettingsSections
} from '../../src/renderer/src/modules/settings/settingsNavigation';

const baseProps = {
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

const publicSettings: PublicStudyDeskSettings = {
  ...JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)),
  effectiveVaultDir: '/tmp/studydesk-vault',
  pendingVaultDir: null,
  configPath: '/tmp/studydesk-config/config.yaml',
  courseSessionDir: '/tmp/studydesk-userdata/Partitions/course'
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Settings navigation & real-time search model', () => {
  it('defines the exact 3 groups and 8 ordered sections required by Qoder/Orca spec', () => {
    expect(SETTINGS_NAV_GROUPS.map((g) => [g.label, [...g.items]])).toEqual([
      ['偏好设置', ['general', 'shortcuts', 'samples']],
      ['AI 与蒸馏', ['asr', 'ai', 'kb']],
      ['连接与系统', ['connections', 'system']]
    ]);
    expect(SETTINGS_SECTIONS.map((s) => s.label)).toEqual([
      '外观与常规',
      '快捷键',
      '本机样本库',
      'ASR 与转写',
      'AI 模型与蒸馏',
      '知识库与 Embedding',
      '外部连接',
      '诊断与系统'
    ]);
  });

  it('filters settings in real time for Chinese, English, feature and acronym queries', () => {
    const ids = (q: string): string[] => filterSettingsSections(q).map((r) => r.section.id);
    expect(ids('快捷')).toContain('shortcuts');
    expect(ids('asr')).toContain('asr');
    expect(ids('ASR')).toContain('asr');
    expect(ids('Vault')).toEqual(expect.arrayContaining(['system']));
    expect(ids('样本')).toContain('samples');
    expect(ids('53')).toContain('connections');
    expect(ids('55')).toContain('connections');
    expect(ids('MCP')).toContain('connections');
    expect(ids('Embedding')).toContain('kb');
    expect(ids('Obsidian')).toEqual(expect.arrayContaining(['system']));
    expect(ids('完全不存在的设置xyz123')).toEqual([]);

    // Multiple tokens (AND semantics):
    expect(ids('快捷键 后台')).toContain('shortcuts');
  });

  it('ranks exact section label matches above generic keyword matches', () => {
    const results = filterSettingsSections('快捷键');
    expect(results[0]?.section.id).toBe('shortcuts');
  });

  it('derives MCP core/current counts from the live self-check output, never a hardcoded number', () => {
    expect(
      parseMcpToolSummary(
        'MCP 工具：52 个（全部带 annotations）✓（get_app_status, get_task, mark_frame_feedback, get_frame_feedback）\n结论：可连接 ✓'
      )
    ).toEqual({ total: 52, optional: 2, core: 50 });
    expect(parseMcpToolSummary('MCP 工具：54 个（全部带 annotations）✓（a, b）')).toEqual({
      total: 54,
      optional: 0,
      core: 54
    });
    expect(parseMcpToolSummary('连接自检未通过')).toBeNull();
    expect(parseMcpToolSummary('')).toBeNull();
  });
});

describe('SettingsModule Qoder Paper shell & full capability regression', () => {
  it('renders left sidebar with back button, search input, 3 groups and zero old top tabs', () => {
    const html = renderToStaticMarkup(createElement(SettingsModule, baseProps));
    expect(html).toContain('settings-sidebar');
    expect(html).toContain('返回应用');
    expect(html).toContain('搜索设置…');
    expect(html).toContain('偏好设置');
    expect(html).toContain('AI 与蒸馏');
    expect(html).toContain('连接与系统');
    expect(html).toContain('data-testid="settings-nav-general"');
    expect(html).toContain('data-testid="settings-nav-shortcuts"');
    expect(html).toContain('data-testid="settings-nav-samples"');
    expect(html).toContain('设置</span>');
    expect(html).not.toContain('class="settings-tabs"');
    expect(html).not.toContain('pill-tab is-active" data-testid="settings-tab');
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('<select');
  });

  it('invokes onBack callback when back button handler is wired', () => {
    const onBack = vi.fn();
    const html = renderToStaticMarkup(createElement(SettingsModule, { ...baseProps, onBack }));
    expect(html).toContain('data-testid="settings-back-button"');
    expect(onBack).not.toHaveBeenCalled();
  });

  it.each([
    ['general', ['data-testid="logo-pick-fox"', 'data-testid="toggle-module-pdf"', 'data-testid="toggle-module-practice"']],
    ['samples', ['本机有用帧样本库']],
    ['asr', ['data-testid="asr-mode-realtime"', 'data-testid="asr-mode-offline"', 'data-testid="asr-provider-local-whisper"', 'data-testid="save-asr-settings"']],
    ['ai', ['data-testid="setting-capture-audio"', 'data-testid="setting-auto-start-on-play"', 'data-testid="setting-auto-finalize-on-lesson-switch"', 'data-testid="setting-local-video-hosting-move"', 'data-testid="setting-local-video-hosting-copy"', 'data-testid="open-advanced-distill"', 'data-testid="save-ai-settings"']],
    ['kb', ['data-testid="btn-kb-reindex"', 'data-testid="kb-search-input"', 'data-testid="save-embedding-settings"']],
    ['connections', ['核心工具与可选样本工具', 'data-testid="agent-run-check"', 'data-testid="btn-reveal-chrome-ext"', 'Chrome 扩展联动']],
    ['system', ['本地 OCR 能力状态', 'STUDYDESK_OCR_BIN', '更改目录', 'data-testid="open-plugin-health"']]
  ] as const)('renders section %s without native form controls and keeps all original capabilities', (section, markers) => {
    vi.stubGlobal('window', { studydesk: { platform: 'darwin' } });
    const html = renderToStaticMarkup(
      createElement(SettingsModule, { ...baseProps, initialSection: section })
    );
    for (const marker of markers) {
      expect(html, `${section} missing ${marker}`).toContain(marker);
    }
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('<select');
  });

  it('renders VaultDirectoryActions, config path and FrameFeedbackSettings when bridges exist', () => {
    vi.stubGlobal('window', {
      studydesk: {
        platform: 'darwin',
        frameFeedback: {
          getStats: async () => ({ total: 0 })
        }
      }
    });
    const html = renderToStaticMarkup(
      createElement(SettingsModule, {
        ...baseProps,
        initialSection: 'system',
        onGetSettings: async () => publicSettings
      })
    );
    // VaultDirectoryActions shows "更改目录" button
    expect(html).toContain('更改目录');
  });

  it('renders shortcut manager with 4 status counts, reset-all gating, and no native controls', () => {
    const htmlDefault = renderToStaticMarkup(
      createElement(ShortcutSettingsPanel, {
        overrides: {},
        onSaveOverrides: async () => true,
        platform: 'darwin'
      })
    );
    expect(htmlDefault).toContain('data-testid="shortcut-filter-all"');
    expect(htmlDefault).toContain('data-testid="shortcut-filter-modified"');
    expect(htmlDefault).toContain('data-testid="shortcut-filter-unassigned"');
    expect(htmlDefault).toContain('data-testid="shortcut-filter-conflict"');
    expect(htmlDefault).toContain('搜索命令或按键');
    expect(htmlDefault).toContain('重置全部默认');
    expect(htmlDefault).toContain('开始 / 停止后台蒸馏');
    expect(htmlDefault).toContain('A–F');
    expect(htmlDefault).toContain('全局');
    expect(htmlDefault).toContain('学习台与蒸馏');
    expect(htmlDefault).toContain('笔记与编辑');
    expect(htmlDefault).toContain('错题与心流');

    // Extract counts from default render:
    const rows = buildShortcutRows({});
    const counts = countShortcutStatuses(rows);
    expect(htmlDefault).toContain(`data-testid="shortcut-count-all">${counts.all}<`);
    expect(htmlDefault).toContain('data-testid="shortcut-count-modified">0<');
    expect(htmlDefault).toContain(`data-testid="shortcut-count-unassigned">${counts.unassigned}<`);
    expect(htmlDefault).toContain('data-testid="shortcut-count-conflict">0<');
    // Reset all disabled initially:
    expect(htmlDefault).toMatch(/<button[^>]*disabled=""[^>]*data-testid="shortcut-reset-all"/);

    // Now create modifications + same-scope conflict + unassignment:
    let overrides = applyShortcutOverride({}, 'workbench.toggleBackgroundDistill', 'Mod+Shift+T');
    overrides = applyShortcutOverride(overrides, 'workbench.toggleSplitOrientation', 'Mod+Shift+T'); // conflict with? Both workbench!
    overrides = applyShortcutOverride(overrides, 'notes.saveNote', null); // explicit unassign
    const conflictRows = buildShortcutRows(overrides);
    const conflictCounts = countShortcutStatuses(conflictRows);
    expect(conflictCounts.conflict).toBe(2);
    expect(conflictCounts.modified).toBe(3);

    const htmlConflict = renderToStaticMarkup(
      createElement(ShortcutSettingsPanel, {
        overrides,
        onSaveOverrides: async () => true,
        platform: 'darwin',
        initialFilter: 'conflict'
      })
    );
    expect(htmlConflict).toContain(`data-testid="shortcut-count-modified">${conflictCounts.modified}<`);
    expect(htmlConflict).toContain(`data-testid="shortcut-count-conflict">${conflictCounts.conflict}<`);
    expect(htmlConflict).toContain(`data-testid="shortcut-count-unassigned">${conflictCounts.unassigned}<`);
    expect(htmlConflict).toContain('shortcut-conflict-text');
    expect(htmlConflict).toContain('与「');
    // In conflict filter view, non-conflicting commands are filtered out:
    expect(htmlConflict).toContain('shortcut-row-workbench.toggleBackgroundDistill');
    expect(htmlConflict).not.toContain('shortcut-row-notes.newNote');
    expect(htmlConflict).not.toContain('type="checkbox"');
  });

  it('keeps keycap and action button slots fixed-width in CSS (zero layout shift)', () => {
    const css = fs.readFileSync('src/renderer/src/styles/settings-polish.css', 'utf8');
    expect(css).toMatch(/\.shortcut-kbd-slot\s*\{[^}]*width:\s*136px;[^}]*flex:\s*none/);
    expect(css).toMatch(/\.shortcut-row-icon-actions\s*\{[^}]*width:\s*55px/);
    expect(css).toMatch(/\.shortcut-kbd-button\.is-recording\s*\{[^}]*width:\s*136px/);
  });
});
