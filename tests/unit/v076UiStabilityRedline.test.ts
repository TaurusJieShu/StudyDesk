import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AfterClassPanel } from '../../src/renderer/src/ui/AfterClassPanel';
import { EndpointSettingsForm } from '../../src/renderer/src/ui/EndpointSettingsForm';
import { FlashcardsReviewDrawer } from '../../src/renderer/src/ui/FlashcardsReviewDrawer';
import { StableActionButton } from '../../src/renderer/src/ui/StableActionButton';
import { TopBar } from '../../src/renderer/src/ui/TopBar';
import { PdfPptModule } from '../../src/renderer/src/modules/PdfPptModule';
import { SettingsModule } from '../../src/renderer/src/modules/SettingsModule';
import { VaultNotesModule } from '../../src/renderer/src/modules/VaultNotesModule';
import { VideoCourseModule } from '../../src/renderer/src/modules/VideoCourseModule';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function sizerMarkup(markup: string): string {
  const sizerStart = markup.indexOf('data-testid="sa-sizer"');
  const faceStart = markup.indexOf('data-testid="sa-face"');
  expect(sizerStart).toBeGreaterThanOrEqual(0);
  expect(faceStart).toBeGreaterThan(sizerStart);
  return markup.slice(sizerStart, faceStart);
}

function faceMarkup(markup: string): string {
  const faceStart = markup.indexOf('data-testid="sa-face"');
  expect(faceStart).toBeGreaterThanOrEqual(0);
  return markup.slice(faceStart);
}

describe('StableActionButton — zero-jitter in-place state sizing', () => {
  const reserveLabels = ['静止态', '处理中…', '已完成', '失败重试'];

  it('renders every reserve label in the hidden sizer while idle', () => {
    const markup = renderToStaticMarkup(
      createElement(StableActionButton, {
        idleLabel: '静止态',
        busyLabel: '处理中…',
        doneLabel: '已完成',
        failedLabel: '失败重试',
        reserveLabels,
        phase: 'idle',
        'data-testid': 'stable-action'
      })
    );
    const sizer = sizerMarkup(markup);
    for (const label of reserveLabels) {
      expect(sizer).toContain(label);
    }
    expect(faceMarkup(markup)).toContain('静止态');
    expect(markup).not.toContain('aria-busy="true"');
    expect(markup).not.toContain('disabled=""');
    expect(markup).toContain('data-phase="idle"');
  });

  it('keeps every reserve label in the sizer during busy and disables the button', () => {
    const markup = renderToStaticMarkup(
      createElement(StableActionButton, {
        idleLabel: '静止态',
        busyLabel: '处理中…',
        doneLabel: '已完成',
        failedLabel: '失败重试',
        reserveLabels,
        phase: 'busy',
        spinner: true
      })
    );
    const sizer = sizerMarkup(markup);
    for (const label of reserveLabels) {
      expect(sizer).toContain(label);
    }
    const face = faceMarkup(markup);
    expect(face).toContain('处理中…');
    expect(face).not.toContain('静止态');
    expect(face).toContain('stable-action-button__spinner');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('data-phase="busy"');
  });

  it('keeps every reserve label in the sizer during done and stays enabled', () => {
    const markup = renderToStaticMarkup(
      createElement(StableActionButton, {
        idleLabel: '静止态',
        busyLabel: '处理中…',
        doneLabel: '已完成',
        failedLabel: '失败重试',
        reserveLabels,
        phase: 'done',
        'aria-label': '保存状态'
      })
    );
    const sizer = sizerMarkup(markup);
    for (const label of reserveLabels) {
      expect(sizer).toContain(label);
    }
    expect(faceMarkup(markup)).toContain('已完成');
    expect(markup).not.toContain('aria-busy="true"');
    expect(markup).not.toContain('disabled=""');
    expect(markup).toContain('data-phase="done"');
  });

  it('keeps every reserve label when the caller disables an idle button', () => {
    const markup = renderToStaticMarkup(
      createElement(StableActionButton, {
        idleLabel: '静止态',
        busyLabel: '处理中…',
        doneLabel: '已完成',
        reserveLabels,
        phase: 'idle',
        disabled: true
      })
    );
    const sizer = sizerMarkup(markup);
    for (const label of reserveLabels) {
      expect(sizer).toContain(label);
    }
    expect(faceMarkup(markup)).toContain('静止态');
    expect(markup).toContain('disabled=""');
    expect(markup).not.toContain('aria-busy="true"');
  });

  it('uses the exact CSS grid stacking contract for a permanently locked box', () => {
    const css = readSource('src/renderer/src/styles/button-stability.css');
    expect(css).toContain('display: inline-grid');
    expect(css).toContain('place-items: center');
    expect(css).toContain('grid-area: 1 / 1');
    expect(css).toContain('visibility: hidden');
    expect(css).toMatch(/button\.stable-action-button[\s\S]*display:\s*inline-grid/);
    expect(css).toMatch(/stable-action-button__sizer[\s\S]*visibility:\s*hidden/);
    expect(css).toContain('.sa-overlay-veil');
    expect(css).toContain('position: fixed');
  });
});

describe('v0.7.6 item 242 — stable action buttons are wired across the app', () => {
  const targetFiles = [
    'src/renderer/src/ui/TopBar.tsx',
    'src/renderer/src/ui/CardItem.tsx',
    'src/renderer/src/ui/AfterClassPanel.tsx',
    'src/renderer/src/ui/EndpointSettingsForm.tsx',
    'src/renderer/src/ui/FlashcardsReviewDrawer.tsx',
    'src/renderer/src/modules/SettingsModule.tsx',
    'src/renderer/src/modules/VaultNotesModule.tsx',
    'src/renderer/src/modules/PdfPptModule.tsx',
    'src/renderer/src/modules/VideoCourseModule.tsx'
  ];

  it('imports and renders StableActionButton in every audited module', () => {
    for (const relPath of targetFiles) {
      const source = readSource(relPath);
      expect(source, relPath).toMatch(
        /import\s+\{\s*StableActionButton\s*\}\s+from\s+'(?:\.\.\/ui\/|\.\/)?StableActionButton'/
      );
      expect(source, relPath).toContain('<StableActionButton');
    }
  });

  it('TopBar switches the background distill capsule in place', () => {
    const source = readSource('src/renderer/src/ui/TopBar.tsx');
    expect(source).toContain('后台蒸馏');
    expect(source).toContain('启动中…');
    expect(source).toContain('停止蒸馏');
    expect(source).toContain('停止中…');
    expect(source).toContain('data-testid="btn-auto-distill"');
    expect(source).not.toContain('topbar-zoom-slot');
    expect(source).not.toContain('transient-zoom-chip');
  });

  it('Settings + EndpointSettingsForm use in-place save/test/reindex/rotate/copy states with a reserved feedback slot', () => {
    const settings = readSource('src/renderer/src/modules/SettingsModule.tsx');
    expect(settings).toContain('保存中…');
    expect(settings).toContain('已保存');
    expect(settings).toContain('索引中…');
    expect(settings).toContain('重置中…');
    expect(settings).toContain('confirm-rotate-token-modal');

    const endpoint = readSource('src/renderer/src/ui/EndpointSettingsForm.tsx');
    expect(endpoint).toContain('测试中…');
    expect(endpoint).toContain('settings-test-feedback-slot');
    expect(endpoint).toContain('sa-floating-notice');
  });

  it('keeps ASR / AI / Embedding footer test and save buttons equal-height, centered and shift-free', () => {
    const settings = readSource('src/renderer/src/modules/SettingsModule.tsx');
    const css = readSource('src/renderer/src/styles/button-stability.css');
    const helperStart = settings.indexOf('function EndpointFooterActions');
    const helperEnd = settings.indexOf('interface SettingsModuleProps', helperStart);
    expect(helperStart).toBeGreaterThan(0);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = settings.slice(helperStart, helperEnd);
    expect(helper).toContain('settings-footer-bar settings-footer-bar--endpoint');
    expect(helper).toContain('settings-test-feedback-slot');
    expect(helper).toContain('settings-footer-actions');
    expect(helper).toContain('className="paper-button"');
    expect(helper).toContain('busyLabel="测试中…"');
    expect(helper).toContain("reserveLabels={['测试连接', '测试连通性', '测试中…']}");
    expect(helper).not.toContain('compact');
    expect(settings).not.toContain('settings-inline-actions--stack');
    expect(settings.match(/showInlineTestBar=\{false\}/g)?.length).toBe(3);
    expect(settings).toContain('testId="endpoint-test-button-asr"');
    expect(settings).toContain('testId="endpoint-test-button-llm"');
    expect(settings).toContain('testId="endpoint-test-button-embedding-footer"');

    const footerRule =
      /\.settings-footer-bar\.settings-footer-bar--endpoint\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(footerRule).toContain('display: grid');
    expect(footerRule).toContain('grid-template-columns: minmax(0, 1fr) auto');
    expect(footerRule).toContain('align-items: center');
    const actionsRule =
      /\.settings-footer-bar--endpoint \.settings-footer-actions\s*\{([^}]*)\}/.exec(css)?.[1] ??
      '';
    expect(actionsRule).toContain('display: inline-flex');
    expect(actionsRule).toContain('align-items: center');
    const buttonRule =
      /\.settings-footer-bar--endpoint \.settings-footer-actions > button\.stable-action-button\s*\{([^}]*)\}/.exec(
        css
      )?.[1] ?? '';
    expect(buttonRule).toContain('height: 30px');
    expect(buttonRule).toContain('min-height: 30px');
    const slotRule = /\.settings-test-feedback-slot\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(slotRule).toContain('min-height: 20px');
    expect(slotRule).toContain('max-height: 20px');
    expect(css).not.toContain('settings-inline-actions--stack');
  });

  it('CardItem and AfterClassPanel use stable per-card / export buttons', () => {
    const card = readSource('src/renderer/src/ui/CardItem.tsx');
    expect(card).toContain('重试转写');
    expect(card).toContain('转写中…');
    expect(card).toContain('引用进笔记');
    expect(card).toContain('已引用');
    expect(card).toContain('整理中…');
    expect(card).toContain('sa-confirm-popover');

    const afterClass = readSource('src/renderer/src/ui/AfterClassPanel.tsx');
    expect(afterClass).toContain('导出中…');
    expect(afterClass).toContain('已复制');
    expect(afterClass).toContain('export-modal-backdrop');
  });

  it('Vault / PDF / Flashcards / Video modules reserve every dynamic label', () => {
    const vault = readSource('src/renderer/src/modules/VaultNotesModule.tsx');
    expect(vault).toContain('reserveLabels');
    expect(vault).toContain('<StableActionButton');
    expect(vault).not.toContain('vault-reader-backdrop');

    const pdf = readSource('src/renderer/src/modules/PdfPptModule.tsx');
    expect(pdf).toContain('保存中…');
    expect(pdf).toContain('提交中…');
    expect(pdf).toContain('reserveLabels');

    const flashcards = readSource('src/renderer/src/ui/FlashcardsReviewDrawer.tsx');
    expect(flashcards).toContain('扫描中…');
    expect(flashcards).toContain('已复制');
    expect(flashcards).toContain('flashcard-rate-button');
    expect(flashcards).toContain('detailSlot');

    const video = readSource('src/renderer/src/modules/VideoCourseModule.tsx');
    expect(video).toContain('0.75x');
    expect(video).toContain('2.5x');
    expect(video).toContain('sa-floating-bar');
  });
});

describe('v0.7.6 item 249 — no in-flow popup panels pushing the main document', () => {
  it('Settings uses fixed modals instead of details/expando config blocks', () => {
    const source = readSource('src/renderer/src/modules/SettingsModule.tsx');
    expect(source).not.toContain('<details');
    expect(source).not.toContain('inline-confirm-group');
    expect(source).toContain('advanced-distill-modal');
    expect(source).toContain('mcp-config-modal');
    expect(source).toContain('plugin-health-modal');
    expect(source).toContain('confirm-rotate-token-modal');
    expect(source).toContain('sa-overlay-veil');
  });

  it('Vault uses a persistent dual-pane workspace and flashcards keep fixed slide-over Esc close', () => {
    const vault = readSource('src/renderer/src/modules/VaultNotesModule.tsx');
    expect(vault).toContain('vault-split-layout');
    expect(vault).toContain('<VaultFileTree');
    expect(vault).toContain('<VaultEditorPane');
    expect(vault).toContain('matchVaultWorkspaceShortcut');
    expect(vault).toContain('onPasteImage=');
    expect(vault).toContain('onPatchProperties=');
    expect(vault).toContain('<FlashcardsReviewDrawer');
    expect(vault).toContain("window.addEventListener('beforeunload'");
    expect(vault).not.toContain('vault-reader-backdrop');
    expect(vault).not.toContain('role="dialog"');
    expect(vault).not.toContain('sa-overlay-veil sa-overlay-veil--drawer');

    const flashcards = readSource('src/renderer/src/ui/FlashcardsReviewDrawer.tsx');
    expect(flashcards).toContain('sa-overlay-veil sa-overlay-veil--drawer');
    expect(flashcards).toContain('role="dialog"');
    expect(flashcards).toContain('aria-modal="true"');
    expect(flashcards).toContain("event.key === 'Escape'");
  });

  it('PDF composer / keyboard bar / text detail never squeeze the canvas', () => {
    const source = readSource('src/renderer/src/modules/PdfPptModule.tsx');
    expect(source).toContain('pdf-excerpt-composer sa-floating-composer');
    expect(source).toContain('pdf-kbd-bbox-bar sa-floating-bar');
    expect(source).toContain('sa-side-panel pdf-text-drawer');
    expect(source).toContain('pdf-preview-only-banner sa-floating-notice');
  });

  it('AfterClass export, Video webops and CardItem delete confirm are fixed overlays', () => {
    const afterClass = readSource('src/renderer/src/ui/AfterClassPanel.tsx');
    expect(afterClass).toContain('sa-overlay-veil');
    expect(afterClass).toContain('role="dialog"');
    expect(afterClass).toContain('aria-modal="true"');

    const video = readSource('src/renderer/src/modules/VideoCourseModule.tsx');
    expect(video).toContain('webops-bar sa-floating-bar');

    const card = readSource('src/renderer/src/ui/CardItem.tsx');
    expect(card).toContain('sa-overlay-veil');
    expect(card).toContain('role="alertdialog"');
    expect(card).toContain('aria-modal="true"');
  });

  it('keeps app.css untouched by the redline implementation', () => {
    const appCss = readSource('src/renderer/src/styles/app.css');
    expect(appCss).not.toContain('stable-action-button');
    expect(appCss).not.toContain('sa-overlay-veil');
    // #242: active distill capsule must not switch font-weight (horizontal drift).
    const runningRule = /\.distill-pill\.is-running\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    expect(runningRule).not.toContain('font-weight');
  });
});

describe('v0.7.6 UI smoke renders (server) for every audited module', () => {
  const noop = (): void => undefined;
  const asyncNoop = async (): Promise<null> => null;

  it('renders TopBar with the stable distill capsule', () => {
    const html = renderToStaticMarkup(
      createElement(TopBar, {
        activeModule: 'video',
        state: null,
        onStartWebDistill: asyncNoop,
        onStopWebDistill: asyncNoop
      })
    );
    expect(html).toContain('data-testid="btn-auto-distill"');
    expect(html).toContain('后台蒸馏');
  });

  it('renders EndpointSettingsForm with a fixed feedback slot', () => {
    const html = renderToStaticMarkup(
      createElement(EndpointSettingsForm, {
        kind: 'asr',
        baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'whisper-1',
        apiKey: '',
        hasSavedKey: false,
        originWarning: false,
        testing: false,
        onChangeBaseUrl: noop,
        onChangeModel: noop,
        onChangeApiKey: noop,
        onClearKey: noop,
        onTest: noop
      })
    );
    expect(html).toContain('settings-test-feedback-slot');
    expect(html).toContain('测试连通性');
  });

  it('renders AfterClassPanel and keeps the export form out of the initial flow', () => {
    const html = renderToStaticMarkup(
      createElement(AfterClassPanel, {
        cardCount: 2,
        courseHint: '数据结构',
        lessonHint: '12.2 二叉树',
        vaultPath: '/tmp/vault',
        notes: [],
        onExport: asyncNoop,
        onCopyText: async () => false,
        onRevealPath: noop,
        onToast: noop
      })
    );
    expect(html).toContain('data-testid="export-toggle"');
    expect(html).not.toContain('data-testid="export-subject"');
  });

  it('renders VaultNotesModule with persistent dual panes, zero tabs and SSR safety', () => {
    const html = renderToStaticMarkup(
      createElement(VaultNotesModule, {
        vaultPath: '/tmp/vault',
        notes: [],
        surfaceMode: 'docked',
        onRevealPath: noop,
        onRevealNote: async () => ({ ok: true })
      })
    );
    expect(html).toContain('data-testid="vault-module"');
    expect(html).toContain('data-testid="vault-split-layout"');
    expect(html).toContain('vault-tree');
    expect(html).toContain('笔记空间');
    expect(html).not.toContain('sa-overlay-veil');
    expect(html).not.toContain('data-testid="vault-reader"');
  });

  it('renders PdfPptModule and SettingsModule shells without throwing', () => {
    const pdfHtml = renderToStaticMarkup(
      createElement(PdfPptModule, {
        surfaceMode: 'docked',
        onToast: noop
      })
    );
    expect(pdfHtml).toContain('data-testid="pdf-module"');

    const settingsHtml = renderToStaticMarkup(
      createElement(SettingsModule, {
        state: null,
        uiZoomFactor: 1,
        onGetSettings: async () => null,
        onUpdateSettings: async () => ({ ok: false }),
        onTestEndpoint: async () => ({ ok: false, kind: 'asr' }),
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
        onSearchKb: async () => ({ ok: false, mode: 'keyword', hits: [] }),
        onAdjustZoom: async () => ({ target: 'ui', factor: 1 }),
        onCopyText: async () => false,
        onRevealPath: noop,
        onRevealChromeExtension: noop,
        onToast: noop
      })
    );
    expect(settingsHtml).toContain('data-testid="settings-module"');
    expect(settingsHtml).toContain('data-testid="settings-back-button"');
    expect(settingsHtml).toContain('data-testid="settings-nav-shortcuts"');
    expect(settingsHtml).toContain('data-testid="optional-modules-section"');

    const asrHtml = renderToStaticMarkup(
      createElement(SettingsModule, {
        initialSection: 'asr',
        state: null,
        uiZoomFactor: 1,
        onGetSettings: async () => null,
        onUpdateSettings: async () => ({ ok: false }),
        onTestEndpoint: async () => ({ ok: false, kind: 'asr' }),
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
        onSearchKb: async () => ({ ok: false, mode: 'keyword', hits: [] }),
        onAdjustZoom: async () => ({ target: 'ui', factor: 1 }),
        onCopyText: async () => false,
        onRevealPath: noop,
        onRevealChromeExtension: noop,
        onToast: noop
      })
    );
    expect(asrHtml).toContain('settings-footer-bar settings-footer-bar--endpoint');
    expect(asrHtml).toContain('data-testid="save-asr-settings"');
  });

  it('renders FlashcardsReviewDrawer as a fixed overlay when open', () => {
    const html = renderToStaticMarkup(
      createElement(FlashcardsReviewDrawer, {
        open: true,
        onClose: noop
      })
    );
    expect(html).toContain('sa-overlay-veil sa-overlay-veil--drawer');
    expect(html).toContain('aria-modal="true"');
  });

  it('renders VideoCourseModule without an in-flow webops bar when tools are closed', () => {
    const html = renderToStaticMarkup(
      createElement(VideoCourseModule, {
        state: null,
        surfaceMode: 'docked',
        nativeViewVisible: false,
        onSetBounds: noop,
        onOpenCourse: async () => false,
        onReloadCourse: noop,
        onStartSelection: noop,
        onRequestAudio: noop,
        onRunWebOp: async () => ({ ok: true }),
        onToggleFocus: noop
      })
    );
    expect(html).toContain('data-testid="video-module"');
    expect(html).not.toContain('data-testid="webops-floating-bar"');
  });
});
