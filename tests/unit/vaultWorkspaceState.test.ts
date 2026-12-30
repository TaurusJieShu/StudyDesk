import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { splitDocument } from '../../src/entities/notes/frontmatterCodec';
import { VaultNotesModule } from '../../src/renderer/src/modules/VaultNotesModule';
import {
  VaultEditorPane,
  type VaultEditorPaneProps
} from '../../src/renderer/src/modules/vault/VaultEditorPane';
import { VaultTabBar } from '../../src/renderer/src/modules/vault/VaultTabBar';
import {
  createVaultTabsState,
  vaultTabsReducer
} from '../../src/renderer/src/modules/vault/vaultTabsState';
import type { VaultDocument } from '../../src/shared/vaultWorkspace';

const root = path.resolve(__dirname, '../..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');
const noop = (): void => undefined;

function cssRule(source: string, selector: string): string {
  const marker = `${selector} {`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing CSS rule: ${selector}`);
  const end = source.indexOf('}', start);
  return source.slice(start, end + 1);
}

const initialTabs = vaultTabsReducer(createVaultTabsState(), {
  type: 'openTab',
  relPath: 'notes/数学/数据结构/二叉树.md',
  body: '# 二叉树\n\n正文内容'
});
const tab = initialTabs.tabs[0]!;
const readingState = vaultTabsReducer(initialTabs, {
  type: 'setTabViewMode',
  tabId: tab.tabId,
  viewMode: 'reading'
});
const documentParts = splitDocument(Buffer.from('---\nkind: 预习\n---\n# 二叉树\n\n正文内容'));
const readyDocument: VaultDocument = {
  relPath: tab.relPath,
  name: '二叉树.md',
  scope: 'managed_notes',
  body: tab.body,
  frontmatterRaw: documentParts.frontmatterRaw,
  hasFrontmatter: documentParts.hasFrontmatter,
  properties: documentParts.properties,
  sha256: tab.sha256,
  mtimeMs: tab.mtimeMs,
  eol: documentParts.eol,
  hasBom: documentParts.hasBom,
  readOnly: false,
  protection: { locked: false, state: 'none' },
  assetVersion: 0
};

const paneProps: VaultEditorPaneProps = {
  active: true,
  state: readingState,
  documents: { [tab.tabId]: readyDocument },
  dispatch: noop,
  recent: [],
  treeCollapsed: false,
  onExpandTree: noop,
  onOpen: noop,
  onCreate: noop,
  onOpenVaultRoot: noop,
  onSave: noop,
  onDraftChange: noop,
  onCompositionChange: noop,
  onPatchProperties: async () => ({ ok: true }),
  onPasteImage: async () => null,
  onOpenInObsidian: noop,
  outline: false,
  onToggleOutline: noop,
  onReveal: noop,
  onRefresh: noop,
  refreshing: false,
  onTrash: noop,
  onSelectDirectory: noop,
  onRename: noop,
  onReload: noop,
  onSaveCopy: noop,
  onOverwrite: noop,
  saveStatus: {},
  assetVersion: 0
};

describe('vault workspace layout state', () => {
  it('renders the empty module as a full-bleed welcome with no empty bars or topbar', () => {
    const html = renderToStaticMarkup(
      createElement(VaultNotesModule, {
        vaultPath: '/tmp/vault',
        notes: [],
        surfaceMode: 'docked',
        onRevealPath: noop,
        onRevealNote: async () => ({ ok: true })
      })
    );
    expect(html).toContain('class="vault-module vault-workspace-module is-docked"');
    expect(html).not.toContain('page-module');
    expect(html).not.toContain('vault-topbar');
    expect(html).not.toContain('vault-tree-footer');
    expect(html).not.toContain('class="vault-tabs"');
    expect(html).not.toContain('class="vault-toolbar"');
    expect(html).not.toContain('data-testid="vault-reader"');
    expect(html).toContain('笔记库');
    expect(html).toContain('笔记空间');
    expect(html).toContain('新建笔记');
    expect(html).toContain('打开 Vault 目录');
    expect(html).toContain('⌘K');
    expect(html).toContain('快速检索');
  });

  it('shows the expand-directory control only when the tree is collapsed', () => {
    const common = {
      tabs: initialTabs.tabs,
      activeTabId: initialTabs.activeTabId,
      trailing: createElement('button', { type: 'button' }, '闪卡复习'),
      onSelect: noop,
      onClose: noop,
      onReorder: noop,
      onCreate: noop
    };
    const collapsed = renderToStaticMarkup(
      createElement(VaultTabBar, {
        ...common,
        treeCollapsed: true,
        onExpandTree: noop
      })
    );
    expect(/<button[^>]*aria-label="([^"]+)"/.exec(collapsed)?.[1]).toBe('展开目录');
    expect(collapsed).toContain('vault-tabs-actions');
    expect(collapsed).toContain('闪卡复习');
    expect(collapsed).not.toContain('🔒');

    const expanded = renderToStaticMarkup(
      createElement(VaultTabBar, { ...common, treeCollapsed: false })
    );
    expect(expanded).not.toContain('aria-label="展开目录"');
  });

  it('renders the document toolbar controls and puts the status banner before the scroll owner', () => {
    const html = renderToStaticMarkup(
      createElement(VaultEditorPane, {
        ...paneProps,
        notice: '此笔记在磁盘上已被外部修改，本地未保存草稿已保留'
      })
    );
    expect(html).toContain('阅读与编辑切换');
    expect(html).toContain('在 Obsidian 打开');
    expect(html).toContain('更多操作');
    expect(html).not.toContain('闪卡复习');
    expect(html).not.toContain('独立窗口');
    const statusIndex = html.indexOf('vault-status-overlay');
    const scrollIndex = html.indexOf('vault-document-scroll');
    expect(statusIndex).toBeGreaterThan(-1);
    expect(scrollIndex).toBeGreaterThan(statusIndex);
  });
  it('hides the close-original action after the copied body changes to C', () => {
    const dirtyTab = { ...tab, body: 'C', dirty: true, draftRevision: 5 };
    const html = renderToStaticMarkup(
      createElement(VaultEditorPane, {
        ...paneProps,
        state: { ...readingState, tabs: [dirtyTab] },
        documents: { [tab.tabId]: { ...readyDocument, body: 'C' } },
        copySnapshot: {
          tabId: tab.tabId,
          body: 'B',
          contentEpoch: tab.contentEpoch,
          draftRevision: 4,
          failedContentEpoch: null
        }
      })
    );
    expect(html).not.toContain('关闭原草稿');
  });
  it('keeps the close-original action only for the unchanged copied snapshot', () => {
    const failedState = vaultTabsReducer(readingState, {
      type: 'updateTabDraft',
      tabId: tab.tabId,
      body: 'B'
    });
    const snapshot = {
      tabId: tab.tabId,
      body: 'B',
      contentEpoch: failedState.tabs[0]!.contentEpoch,
      draftRevision: failedState.tabs[0]!.draftRevision,
      failedContentEpoch: null
    };
    const html = renderToStaticMarkup(
      createElement(VaultEditorPane, {
        ...paneProps,
        state: {
          ...failedState,
          tabs: failedState.tabs.map((item) => ({
            ...item,
            missing: true,
            conflict: { ok: false, code: 'missing', error: 'gone' }
          }))
        },
        documents: {},
        copySnapshot: snapshot,
        onCloseFailedTab: noop,
        conflictTabId: snapshot.tabId,
        conflictReasons: ['副本已保存至 notes/a-副本.md']
      })
    );
    expect(html).toContain('关闭原草稿');
  });

  it('renders the Paper welcome card with recent paths and an expand affordance', () => {
    const html = renderToStaticMarkup(
      createElement(VaultEditorPane, {
        ...paneProps,
        state: createVaultTabsState(),
        documents: {},
        treeCollapsed: true,
        recent: [{ relPath: 'notes/数学/二叉树.md', title: '二叉树' }]
      })
    );
    expect(html).toContain('class="vault-welcome"');
    expect(html).toContain('最近打开');
    expect(html).toContain('notes/数学/二叉树.md');
    expect(html).toContain('aria-label="展开目录"');
    expect(html).not.toContain('vault-toolbar');
    expect(html).not.toContain('vault-workspace-content');
  });

  it('enforces one scroll owner, an in-flow status bar and non-scrolling reader/editor bodies', () => {
    const moduleSource = read('src/renderer/src/modules/VaultNotesModule.tsx');
    const treeSource = read('src/renderer/src/modules/vault/VaultFileTree.tsx');
    const workspaceCss = read('src/renderer/src/styles/vault-workspace.css');
    const treeCss = read('src/renderer/src/styles/vault-tree.css');
    const liveCss = read('src/renderer/src/styles/live-markdown.css');

    expect(moduleSource).toContain('vault-module vault-workspace-module');
    expect(moduleSource).not.toContain('page-module');
    expect(moduleSource).not.toContain('vault-topbar');
    expect(moduleSource).toContain('<StableActionButton');
    expect(moduleSource).toContain('reserveLabels');
    expect(treeSource).toContain('aria-label="新建笔记"');
    expect(treeSource).toContain('aria-label="新建文件夹"');
    expect(treeSource).toContain('aria-label="收起目录"');
    expect(treeSource).not.toContain('vault-tree-footer');
    expect(treeSource).not.toContain('全部展开或折叠');
    expect(treeSource).not.toContain('排序：');

    const scrollRule = cssRule(workspaceCss, '.vault-document-scroll');
    for (const property of [
      'flex: 1;',
      'min-height: 0;',
      'height: 100%;',
      'overflow-y: auto;',
      'overflow-x: hidden;',
      'scrollbar-gutter: stable;',
      'padding: 28px clamp(24px, 6%, 84px) 84px;'
    ]) {
      expect(scrollRule, property).toContain(property);
    }

    const readerRule = cssRule(workspaceCss, '.vault-workspace-module .vault-reader-body');
    for (const property of [
      'overflow: visible;',
      'overscroll-behavior: auto;',
      'height: auto;',
      'flex: none;'
    ]) {
      expect(readerRule, property).toContain(property);
    }

    const statusRule = cssRule(workspaceCss, '.vault-status-overlay');
    expect(statusRule).not.toContain('position: absolute');
    expect(statusRule).toContain('position: static;');
    expect(statusRule).toContain('border-radius: 8px;');

    const footerRule = cssRule(workspaceCss, '.vault-footer');
    expect(footerRule).toContain('min-width: 0;');
    expect(footerRule).toContain('overflow: hidden;');
    expect(footerRule).toContain('white-space: nowrap;');
    expect(footerRule).toContain('text-overflow: ellipsis;');

    const liveEditorRule = cssRule(liveCss, '.vault-editor-host .live-md-editor');
    expect(liveEditorRule).not.toContain('overflow-y: auto');
    expect(liveEditorRule).toContain('overflow: visible;');
    expect(liveEditorRule).toContain('height: auto;');
    const sourceAreaRule = cssRule(liveCss, '.vault-editor-host .live-md-source-area');
    expect(sourceAreaRule).not.toContain('overflow-y: auto');
    expect(sourceAreaRule).toContain('overflow: visible;');
    expect(sourceAreaRule).toContain('height: auto;');

    const toolbarRule = cssRule(treeCss, '.vault-tree-toolbar');
    expect(toolbarRule).toContain('height: 38px;');
    const treeRootRule = cssRule(treeCss, '.vault-tree');
    expect(treeRootRule).toContain('background: var(--color-surface-subtle);');
    const noticeRule = cssRule(treeCss, '.vault-tree-notice');
    expect(noticeRule).toContain('max-height: 104px;');
    expect(noticeRule).toContain('overflow-y: auto;');
  });
});
