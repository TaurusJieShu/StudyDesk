import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react';
import type { VaultDocument } from '../../../../shared/vaultWorkspace';
import { buildVaultAssetProtocolUrl } from '../../../../shared/vaultWorkspace';
import { LiveMarkdownEditor, type LiveMarkdownEditorHandle } from '../../ui/LiveMarkdownEditor';
import { extractMarkdownHeadings, renderPaperMarkdown } from '../../ui/MarkdownRenderer';
import { VaultDocumentMenu } from './VaultDocumentMenu';
import { VaultPropertiesPanel, type VaultPropertyPatchOp } from './VaultPropertiesPanel';
import { desktopShortcutLabels } from '../../../../shared/shortcutLabels';
import { resolveNoteEditorShortcutCommand } from '../../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../../features/shortcuts/effectiveShortcuts';
import { VaultOutlinePanel, type VaultHeading } from './VaultOutlinePanel';
import type { VaultTabsAction, VaultTabsState } from './vaultTabsState';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronRightIcon,
  EditIcon,
  FileTextIcon,
  FolderOpenIcon,
  MoreIcon,
  ObsidianIcon,
  PlusIcon,
  ReadingIcon,
  SidebarExpandIcon,
  WarningIcon
} from './VaultIcons';
import '../../styles/vault-workspace.css';

export type VaultEditorPaneProps = {
  active?: boolean;
  state: VaultTabsState;
  documents: Record<string, VaultDocument | undefined>;
  dispatch: (action: VaultTabsAction) => void;
  recent?: { relPath: string; title: string }[];
  treeCollapsed?: boolean;
  onExpandTree?: () => void;
  onOpen: (path: string) => void;
  onCreate: () => void;
  onOpenVaultRoot?: () => void;
  onSave: (tabId: string) => void;
  onDraftChange: (tabId: string, body: string) => void;
  onCompositionChange: (tabId: string, composing: boolean) => void;
  onPatchProperties: (
    tabId: string,
    ops: VaultPropertyPatchOp[]
  ) => Promise<{ ok: boolean; error?: string }>;
  onPasteImage: (tabId: string, file: File) => Promise<string | null>;
  onOpenInObsidian: (path: string) => void;
  outline: boolean;
  onToggleOutline: () => void;
  onReveal: (path: string) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  onTrash: (path: string) => void;
  onSelectDirectory: (path: string) => void;
  onRename: (path: string) => void;
  onReload: (tabId: string) => void;
  onSaveCopy: (tabId: string) => void;
  onClearStaleLock?: (tabId: string) => void;
  onOverwrite: (tabId: string, diskSha256: string) => void;
  onClickWikilink?: (target: string) => void;
  saveStatus?: Record<string, string>;
  notice?: string;
  assetVersion?: number;
};

function resolveAsset(doc: VaultDocument, raw: string, assetVersion: number): string | null {
  const trimmed = raw.trim();
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i.test(trimmed)) return null;
  try {
    const parts = doc.relPath.split('/').slice(0, -1);
    const clean = (trimmed.split(/[?#]/)[0] ?? '').replace(/^<|>$/g, '');
    for (const rawPart of clean.split('/')) {
      const part = decodeURIComponent(rawPart);
      if (
        !part ||
        /[\\/]/.test(part) ||
        Array.from(part).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
        /^[A-Za-z]:/.test(part)
      )
        return null;
      if (part === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else if (part && part !== '.') parts.push(part);
    }
    return buildVaultAssetProtocolUrl(parts.join('/'), assetVersion);
  } catch {
    return null;
  }
}

export function VaultEditorPane(p: VaultEditorPaneProps) {
  const shortcuts = desktopShortcutLabels();
  const outline = p.outline;
  const editors = useRef<Record<string, LiveMarkdownEditorHandle | null>>({});
  const containers = useRef<Record<string, HTMLDivElement | null>>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const active = p.state.tabs.find((t) => t.tabId === p.state.activeTabId);
  const effectiveBindings = useEffectiveShortcuts();

  // Pane-level keyboard owner (bubbling phase): editor textareas stop propagation on
  // matched shortcuts, while non-text areas / toolbar buttons still trigger effective save
  // and source-mode bindings. Timestamp stays disabled in Vault.
  const handlePaneKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (p.active === false) return;
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
    ) {
      return;
    }
    const command = resolveNoteEditorShortcutCommand(
      event.nativeEvent,
      {
        save: effectiveBindings['notes.saveNote'],
        timestamp: effectiveBindings['notes.insertTimestamp'],
        toggleSource: effectiveBindings['notes.toggleSourceMode']
      },
      { disableTimestamp: true }
    );
    if (!command || command === 'timestamp' || !active) return;
    event.preventDefault();
    event.stopPropagation();
    if (command === 'save') {
      p.onSave(active.tabId);
    } else {
      p.dispatch({
        type: 'setTabViewMode',
        tabId: active.tabId,
        viewMode: active.viewMode === 'source' ? 'live' : 'source'
      });
    }
  };

  useEffect(() => {
    setMoreOpen(false);
  }, [active?.tabId]);

  // The shared editor currently emits fixed test IDs; isolate IDs in retained hidden panes.
  useLayoutEffect(() => {
    const observers: MutationObserver[] = [];
    for (const tab of p.state.tabs) {
      const container = containers.current[tab.tabId];
      if (!container) continue;
      const prefix = `vault-${tab.tabId}-`;
      const enabled = p.active !== false && tab.tabId === p.state.activeTabId;
      const sync = () => {
        container.querySelectorAll<HTMLElement>('[data-testid]').forEach((el) => {
          const id = el.dataset.testid ?? '';
          if (enabled && id.startsWith(prefix)) el.dataset.testid = id.slice(prefix.length);
          else if (!enabled && /^(live-md-|lesson-markdown-)/.test(id))
            el.dataset.testid = prefix + id;
        });
      };
      sync();
      const observer = new MutationObserver(sync);
      observer.observe(container, { childList: true, subtree: true });
      observers.push(observer);
    }
    return () => observers.forEach((observer) => observer.disconnect());
  });

  const activeDoc = active && p.documents[active.tabId];
  const pathParts = active?.relPath.split('/') ?? [];
  const assetVersion = p.assetVersion ?? activeDoc?.assetVersion ?? 0;
  const headingPrefix = active ? `vault-outline-${active.tabId}-` : '';
  const outlineHeadings: VaultHeading[] = active
    ? extractMarkdownHeadings(active.body, headingPrefix).map((h, index) => ({
        level: h.level,
        text: h.text,
        id: h.id,
        index
      }))
    : [];
  const navigateHeading = (h: VaultHeading) => {
    const container = active ? containers.current[active.tabId] : null;
    if (!active || !container) return;
    if (active.viewMode === 'source') {
      const textarea = container.querySelector('textarea');
      if (textarea) {
        const lines = active.body.split('\n');
        const heading = extractMarkdownHeadings(active.body).find(
          (item) => item.text === h.text && item.level === h.level
        );
        const lineIndex = Math.max(0, (heading?.line ?? 1) - 1);
        const offset = lines.slice(0, lineIndex).reduce((acc, line) => acc + line.length + 1, 0);
        const scroller = container.querySelector<HTMLElement>('.vault-document-scroll');
        textarea.focus();
        textarea.setSelectionRange(offset, offset);
        if (scroller) {
          const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 22;
          const relativeTop =
            textarea.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop;
          scroller.scrollTo({
            top: Math.max(0, relativeTop + lineIndex * lineHeight - 64),
            behavior: 'smooth'
          });
        }
      }
      return;
    }
    const headingId = h.id;
    const byId = headingId
      ? container.querySelector<HTMLElement>(`[id="${CSS.escape(headingId)}"]`)
      : null;
    if (byId) {
      byId.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4')).filter(
      (el) => !el.closest('.vault-properties')
    );
    headings[h.index]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="vault-workspace" onKeyDown={handlePaneKeyDown}>
      {active ? (
        <div className="vault-toolbar">
          <div className="vault-toolbar-nav">
            <button
              type="button"
              className="vault-icon-button"
              aria-label="后退"
              title="后退"
              disabled={p.state.historyIndex <= 0}
              onClick={() => p.dispatch({ type: 'goBack' })}
            >
              <ArrowLeftIcon size={15} />
            </button>
            <button
              type="button"
              className="vault-icon-button"
              aria-label="前进"
              title="前进"
              disabled={p.state.historyIndex >= p.state.history.length - 1}
              onClick={() => p.dispatch({ type: 'goForward' })}
            >
              <ArrowRightIcon size={15} />
            </button>
            <nav className="vault-breadcrumbs" aria-label="笔记路径">
              {pathParts.map((part, i) => (
                <span className="vault-breadcrumb-part" key={`${part}-${i}`}>
                  {i > 0 && (
                    <ChevronRightIcon
                      className="vault-breadcrumb-separator"
                      size={12}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    title={i === pathParts.length - 1 ? '重命名' : '在文件树中显示'}
                    onClick={() =>
                      i === pathParts.length - 1
                        ? p.onRename(active.relPath)
                        : p.onSelectDirectory(pathParts.slice(0, i + 1).join('/'))
                    }
                  >
                    {part}
                  </button>
                </span>
              ))}
            </nav>
          </div>
          <div className="vault-toolbar-actions">
            <div className="vault-mode" role="group" aria-label="阅读与编辑切换">
              <button
                type="button"
                aria-pressed={active.viewMode === 'reading'}
                onClick={() =>
                  p.dispatch({
                    type: 'setTabViewMode',
                    tabId: active.tabId,
                    viewMode: 'reading'
                  })
                }
              >
                <ReadingIcon size={14} />
                <span>阅读</span>
              </button>
              <button
                type="button"
                aria-pressed={active.viewMode !== 'reading'}
                onClick={() =>
                  p.dispatch({
                    type: 'setTabViewMode',
                    tabId: active.tabId,
                    viewMode: 'live'
                  })
                }
              >
                <EditIcon size={14} />
                <span>编辑</span>
              </button>
            </div>
            <button
              type="button"
              className="vault-action-button vault-obsidian-button"
              title="在 Obsidian 中打开"
              aria-label="在 Obsidian 中打开"
              onClick={() => p.onOpenInObsidian(active.relPath)}
            >
              <ObsidianIcon size={15} />
              <span>在 Obsidian 打开</span>
            </button>
            <div className="vault-more-wrap">
              <button
                type="button"
                className="vault-icon-button"
                aria-label="更多操作"
                title="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                data-vault-menu-trigger
                onClick={() => setMoreOpen((value) => !value)}
              >
                <MoreIcon size={16} />
              </button>
              {moreOpen ? (
                <VaultDocumentMenu
                  viewMode={active.viewMode}
                  outline={outline}
                  refreshing={p.refreshing}
                  onClose={() => setMoreOpen(false)}
                  onToggleOutline={p.onToggleOutline}
                  onSetViewMode={(viewMode) =>
                    p.dispatch({ type: 'setTabViewMode', tabId: active.tabId, viewMode })
                  }
                  onReveal={() => p.onReveal(active.relPath)}
                  onRefresh={() => p.onRefresh?.()}
                  onTrash={() => p.onTrash(active.relPath)}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="vault-welcome-shell">
          {p.treeCollapsed && p.onExpandTree ? (
            <button
              type="button"
              className="vault-icon-button vault-welcome-expand"
              aria-label="展开目录"
              title="展开目录"
              onClick={p.onExpandTree}
            >
              <SidebarExpandIcon size={16} />
            </button>
          ) : null}
          <div className="vault-welcome">
            <h1>笔记库</h1>
            <p className="vault-welcome-subtitle">在笔记空间中浏览、拖拽整理与轻量编辑。</p>
            <div className="vault-welcome-actions">
              <button type="button" className="vault-primary-button" onClick={p.onCreate}>
                <PlusIcon size={15} />
                <span>新建笔记</span>
              </button>
              <button
                type="button"
                className="vault-secondary-button"
                disabled={!p.onOpenVaultRoot}
                onClick={() => p.onOpenVaultRoot?.()}
              >
                <FolderOpenIcon size={15} />
                <span>打开 Vault 目录</span>
              </button>
            </div>
            {(p.recent?.length ?? 0) > 0 && (
              <section className="vault-welcome-recent" aria-label="最近打开">
                <h2>最近打开</h2>
                <ul>
                  {p.recent?.slice(0, 6).map((item) => (
                    <li key={item.relPath}>
                      <button
                        type="button"
                        title={item.relPath}
                        onClick={() => p.onOpen(item.relPath)}
                      >
                        <span className="vault-recent-icon" aria-hidden="true">
                          <FileTextIcon size={15} />
                        </span>
                        <span className="vault-recent-text">
                          <strong>{item.title}</strong>
                          <small>{item.relPath}</small>
                        </span>
                        <ChevronRightIcon className="vault-recent-chevron" size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <p className="vault-welcome-hint">
              <kbd>{shortcuts.search}</kbd> <span>快速检索</span>
            </p>
          </div>
        </div>
      )}
      {active ? (
        <div className="vault-workspace-content">
          {p.state.tabs.map((tab) => {
            const doc = p.documents[tab.tabId];
            const isActive = tab.tabId === active.tabId;
            const testActive = isActive && p.active !== false;
            const locked = Boolean(doc?.readOnly || doc?.protection.locked);
            const hasStatus =
              isActive && Boolean(locked || tab.conflict || tab.missing || p.notice);
            const statusTone = tab.conflict || tab.missing ? 'is-danger' : 'is-warning';
            return (
              <div
                key={tab.tabId}
                hidden={!isActive}
                inert={!isActive}
                className="vault-document"
                ref={(el) => {
                  containers.current[tab.tabId] = el;
                }}
                {...(testActive ? { 'data-testid': 'vault-reader' } : {})}
              >
                {doc ? (
                  <>
                    {hasStatus && (
                      <div className={`vault-status-overlay ${statusTone}`} role="status">
                        <span className="vault-status-icon" aria-hidden="true">
                          <WarningIcon size={15} />
                        </span>
                        <div className="vault-status-messages">
                          {locked && (
                            <span>
                              {doc.readOnlyReason || doc.protection.reason || '此笔记已锁定'}
                            </span>
                          )}
                          {tab.missing && <span>文件已移除</span>}
                          {tab.conflict && <span>{tab.conflict.error}</span>}
                          {p.notice && <span>{p.notice}</span>}
                        </div>
                        <div className="vault-status-actions">
                          {tab.conflict?.code === 'conflict' && (
                            <button type="button" onClick={() => p.onReload(tab.tabId)}>
                              重新加载磁盘版本
                            </button>
                          )}
                          {(locked || tab.conflict || tab.missing) && (
                            <button type="button" onClick={() => p.onSaveCopy(tab.tabId)}>
                              另存为{locked ? '无绑定' : ''}副本
                            </button>
                          )}
                          {doc.protection.canClearStaleLock && p.onClearStaleLock && (
                            <button type="button" onClick={() => p.onClearStaleLock?.(tab.tabId)}>
                              解除过期锁定
                            </button>
                          )}
                          {tab.conflict?.code === 'conflict' && (
                            <button
                              type="button"
                              onClick={() =>
                                p.onOverwrite(
                                  tab.tabId,
                                  tab.conflict!.code === 'conflict' ? tab.conflict!.diskSha256 : ''
                                )
                              }
                            >
                              用当前内容覆盖
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="vault-document-scroll">
                      <h1>{tab.title}</h1>
                      <VaultPropertiesPanel
                        properties={doc.properties}
                        editable={!doc.readOnly && !doc.protection.locked}
                        onPatchProperties={(ops) => p.onPatchProperties(tab.tabId, ops)}
                      />
                      <div className={isActive ? 'vault-reader-body' : undefined}>
                        {tab.viewMode === 'reading' || locked ? (
                          renderPaperMarkdown(tab.body, {
                            stripYamlFrontmatter: false,
                            headingIdPrefix: `vault-outline-${tab.tabId}-`,
                            resolveImageSrc: (src) => resolveAsset(doc, src, assetVersion),
                            ...(p.onClickWikilink ? { onClickWikilink: p.onClickWikilink } : {})
                          })
                        ) : (
                          <LiveMarkdownEditor
                            ref={(editor) => {
                              editors.current[tab.tabId] = editor;
                            }}
                            onPasteImageFile={async (file) => {
                              const snippet = await p.onPasteImage(tab.tabId, file);
                              if (
                                snippet &&
                                editors.current[tab.tabId]?.insertSnippet(snippet, {
                                  immediate: true
                                })
                              )
                                p.onSave(tab.tabId);
                            }}
                            value={tab.body}
                            onChange={(body) => p.onDraftChange(tab.tabId, body)}
                            onSave={() => p.onSave(tab.tabId)}
                            onToggleSourceMode={() =>
                              p.dispatch({
                                type: 'setTabViewMode',
                                tabId: tab.tabId,
                                viewMode: tab.viewMode === 'source' ? 'live' : 'source'
                              })
                            }
                            onCompositionStateChange={(composing) =>
                              p.onCompositionChange(tab.tabId, composing)
                            }
                            disableTimestampShortcut
                            readOnly={locked}
                            resolveImageSrc={(src) => resolveAsset(doc, src, assetVersion)}
                            {...(p.onClickWikilink ? { onClickWikilink: p.onClickWikilink } : {})}
                            headingIdPrefix={`vault-outline-${tab.tabId}-`}
                            sourceMode={tab.viewMode === 'source'}
                          />
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="vault-document-scroll">正在加载笔记…</div>
                )}
              </div>
            );
          })}
          {activeDoc && outline && (
            <VaultOutlinePanel
              headings={outlineHeadings}
              onClose={p.onToggleOutline}
              onNavigate={(h) => navigateHeading(h)}
            />
          )}
        </div>
      ) : null}
      {active && (
        <div className="vault-footer">
          <span className="vault-footer-status">
            {p.saveStatus?.[active.tabId] ?? (active.dirty ? '未保存' : '已保存')}
          </span>
          <span className="vault-footer-stats">
            中文 {(active.body.match(/[\u3400-\u9fff]/g) ?? []).length} · 词{' '}
            {(active.body.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) ?? []).length} · 字符{' '}
            {Array.from(active.body).length}
          </span>
        </div>
      )}
    </div>
  );
}
