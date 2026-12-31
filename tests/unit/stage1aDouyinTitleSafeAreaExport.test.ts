import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEDIA_IDENTITY_FN } from '../../src/plugins/web-capture';
import { BG_IDENTITY_CHECK_SCRIPT, BG_PAGE_PROBE_SCRIPT } from '../../src/main/bgRecorder/probe';
import { normalizeMediaIdentity } from '../../src/shared/mediaIdentity';
import {
  clampMenuToSafeRect,
  computeNativeViewSafeArea,
  rectsIntersect,
  type SafeAreaRect
} from '../../src/renderer/src/features/studyDesk/nativeViewSafeArea';
import {
  deriveExportMeta,
  prepareMarkdownExport,
  preparePdfExport
} from '../../src/entities/notes/noteExportAssets';
import { createSilentTestGuard } from '../../src/main/silentTestGuard';
import { exportVaultDocument } from '../../src/main/noteExport';

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
}

class DomNode {
  tagName: string;
  className = '';
  id = '';
  attrs: Record<string, string> = {};
  textContent = '';
  children: DomNode[] = [];
  parentElement: DomNode | null = null;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };

  constructor(
    tagName: string,
    opts?: {
      className?: string;
      id?: string;
      attrs?: Record<string, string>;
      textContent?: string;
      rect?: Rect;
    }
  ) {
    this.tagName = tagName.toUpperCase();
    if (opts?.className) this.className = opts.className;
    if (opts?.id) this.id = opts.id;
    if (opts?.attrs) this.attrs = { ...opts.attrs };
    if (opts?.textContent) this.textContent = opts.textContent;
    const r = opts?.rect ?? { left: 0, top: 0, width: 0, height: 0 };
    this.rect = {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right ?? r.left + r.width,
      bottom: r.bottom ?? r.top + r.height
    };
  }

  append(child: DomNode): DomNode {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    if (name === 'id') return this.id || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  querySelectorAll(selector: string): DomNode[] {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const out: DomNode[] = [];
    const visit = (node: DomNode) => {
      for (const child of node.children) {
        if (parts.some((part) => matchesSimpleSelector(child, part)) && !out.includes(child)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): DomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: DomNode, selector: string): boolean {
  const match = /^([a-zA-Z0-9*]+)?(.*)$/.exec(selector.trim());
  if (!match) return false;
  const tag = match[1] ?? '';
  const attrs = match[2] ?? '';
  if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
  if (!attrs) return Boolean(tag);
  const re = /\[([^\]=*~^|]+)(?:(\*?=)"([^"]*)")?\]/g;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrs))) {
    found = true;
    const actual = el.getAttribute(m[1]!.trim());
    if (actual === null) return false;
    if (m[2] === '=' && actual !== m[3]) return false;
    if (m[2] === '*=' && !actual.includes(m[3] ?? '')) return false;
  }
  return found;
}

class DomDoc extends DomNode {
  title: string;
  body: DomNode;
  documentElement: DomNode;
  constructor(title = '') {
    super('#document');
    this.title = title;
    this.documentElement = this.append(new DomNode('HTML'));
    this.body = this.documentElement.append(new DomNode('BODY'));
  }
}

function runIdentityProbe(doc: DomDoc, href: string, video: DomNode | null) {
  const win = { location: { href }, innerWidth: 1440, innerHeight: 900 };
  const fn = new Function(
    'document',
    'window',
    `${MEDIA_IDENTITY_FN}; return __sdMediaIdentity;`
  )(doc, win) as (v: DomNode | null) => Record<string, unknown>;
  return fn(video);
}

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Issue #33: Douyin /video/<id> main video title ownership', () => {
  const DETAIL_URL = 'https://www.douyin.com/video/7723875293237204451';

  it('ignores recommendation card appearing before main video card in DOM', () => {
    const doc = new DomDoc('抖音精选电脑版 - 抖音旗下优质视频平台');
    const recList = doc.body.append(new DomNode('ASIDE', { className: 'recommend-list' }));
    const recCard = recList.append(
      new DomNode('DIV', { className: 'rec-card', attrs: { 'data-e2e-vid': '9999999999999999999' } })
    );
    recCard.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '一种会泄露你精确位置的声音（推荐栏错误标题）',
        rect: { left: 960, top: 120, width: 320, height: 48 }
      })
    );

    const mainCard = doc.body.append(
      new DomNode('DIV', { className: 'main-player', attrs: { 'data-e2e-vid': '7723875293237204451' } })
    );
    const video = mainCard.append(
      new DomNode('VIDEO', { rect: { left: 60, top: 80, width: 840, height: 480 } })
    );
    mainCard.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '如何管理项目记忆：主视频真实标题',
        rect: { left: 60, top: 580, width: 720, height: 40 }
      })
    );

    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.title).toBe('如何管理项目记忆：主视频真实标题');
    expect(raw.titleVerified).toBe(true);
    expect(raw.titleOwnerId).toBe('7723875293237204451');
    expect(raw.titleSource).toBe('main_card');
    expect(normalizeMediaIdentity(raw)).toMatchObject({
      title: '如何管理项目记忆：主视频真实标题',
      titleVerified: true,
      titleOwnerId: '7723875293237204451',
      titleSource: 'main_card',
      identityConflict: false
    });
  });

  it('never falls back to global document video-desc when mainCard is missing or wide', () => {
    const doc = new DomDoc('真正主视频标题 - 抖音');
    const layout = doc.body.append(new DomNode('DIV', { className: 'page-shell' }));
    // Recommendation appears first with no videoId attribute but positioned on the right column.
    const rec = layout.append(new DomNode('DIV', { className: 'side-cards' }));
    rec.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '右侧推荐无ID视频标题',
        rect: { left: 930, top: 100, width: 280, height: 40 }
      })
    );
    // Main video sits in an unmarked wrapper inside the same wide layout ancestor.
    const bare = layout.append(new DomNode('DIV', { className: 'wrap' }));
    const video = bare.append(
      new DomNode('VIDEO', { rect: { left: 40, top: 80, width: 860, height: 480 } })
    );
    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.title).toBe('真正主视频标题');
    expect(raw.titleSource).toBe('document.title');
    expect(raw.titleVerified).toBe(true);
  });

  it('sets title="" and titleVerified=false when no owned DOM title or non-generic metadata exists', () => {
    const doc = new DomDoc('抖音精选电脑版 - 抖音旗下优质视频平台');
    const rec = doc.body.append(new DomNode('DIV', { className: 'right-side' }));
    rec.append(
      new DomNode('DIV', {
        attrs: { 'data-e2e': 'video-desc' },
        textContent: '推荐栏干扰标题'
      })
    );
    const video = doc.body.append(
      new DomNode('VIDEO', { rect: { left: 40, top: 80, width: 840, height: 480 } })
    );
    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.title).toBe('');
    expect(raw.titleVerified).toBe(false);
    expect(normalizeMediaIdentity(raw)).toMatchObject({
      title: null,
      titleVerified: false,
      titleSource: 'none'
    });
  });

  it('marks identityConflict when the main video element itself owns a different videoId', () => {
    const doc = new DomDoc('URL 标题 - 抖音');
    const wrongCard = doc.body.append(
      new DomNode('DIV', { attrs: { 'data-e2e-vid': '1111111111111111111' } })
    );
    wrongCard.append(
      new DomNode('DIV', { attrs: { 'data-e2e': 'video-desc' }, textContent: '另一条视频标题' })
    );
    const video = wrongCard.append(
      new DomNode('VIDEO', { attrs: { 'data-e2e-vid': '1111111111111111111' } })
    );
    const raw = runIdentityProbe(doc, DETAIL_URL, video);
    expect(raw.identityConflict).toBe(true);
    expect(raw.observedDomVideoId).toBe('1111111111111111111');
    expect(raw.title).toBe('');
    expect(raw.titleVerified).toBe(false);
  });

  it('forwards title ownership fields inside bgRecorder probe scripts', () => {
    expect(BG_PAGE_PROBE_SCRIPT).toContain('titleSource');
    expect(BG_PAGE_PROBE_SCRIPT).toContain('titleVerified');
    expect(BG_PAGE_PROBE_SCRIPT).toContain('identityConflict');
    expect(BG_IDENTITY_CHECK_SCRIPT).toContain('titleSource');
    expect(BG_IDENTITY_CHECK_SCRIPT).toContain('observedDomVideoId');
  });
});

describe('Item 330: native WebContentsView safe area calculations', () => {
  const viewport = { width: 1440, height: 900 };

  it('keeps Toast and ZoomHud strictly inside a narrow 300px horizontal right notes pane', () => {
    const courseRect: SafeAreaRect = { left: 228, top: 86, right: 1128, bottom: 894, width: 900, height: 808 };
    const notesPaneRect: SafeAreaRect = { left: 1134, top: 44, right: 1434, bottom: 894, width: 300, height: 850 };
    const sidebarRect: SafeAreaRect = { left: 6, top: 6, right: 222, bottom: 894, width: 216, height: 888 };

    const layout = computeNativeViewSafeArea({
      nativeViewVisible: true,
      activeModule: 'workbench',
      splitMode: 'horizontal',
      courseRect,
      notesPaneRect,
      sidebarRect,
      viewport
    });

    expect(layout.active).toBe(true);
    expect(layout.toast.anchor).toBe('notes-right');
    expect(layout.toast.maxWidth).toBe(272);
    const toastRight = viewport.width - (layout.toast.right ?? 0);
    const toastLeft = toastRight - layout.toast.maxWidth;
    expect(toastLeft).toBeGreaterThanOrEqual(notesPaneRect.left + 8);
    expect(toastLeft).toBeGreaterThan(courseRect.right);

    const hudRight = viewport.width - layout.zoomHud.right;
    const hudLeft = hudRight - layout.zoomHud.maxWidth;
    expect(hudLeft).toBeGreaterThanOrEqual(notesPaneRect.left);
    expect(
      rectsIntersect(courseRect, {
        left: hudLeft,
        top: layout.zoomHud.top,
        right: hudRight,
        bottom: layout.zoomHud.top + 30,
        width: layout.zoomHud.maxWidth,
        height: 30
      })
    ).toBe(false);
  });

  it('anchors Toast to bottom notes dock and ZoomHud to topbar in vertical split', () => {
    const courseRect: SafeAreaRect = { left: 228, top: 86, right: 1434, bottom: 600, width: 1206, height: 514 };
    const notesPaneRect: SafeAreaRect = { left: 228, top: 606, right: 1434, bottom: 894, width: 1206, height: 288 };
    const layout = computeNativeViewSafeArea({
      nativeViewVisible: true,
      activeModule: 'workbench',
      splitMode: 'vertical',
      courseRect,
      notesPaneRect,
      sidebarRect: { left: 6, top: 6, right: 222, bottom: 894, width: 216, height: 888 },
      viewport
    });
    expect(layout.toast.anchor).toBe('notes-bottom');
    expect(layout.zoomHud.anchor).toBe('topbar');
    expect(layout.zoomHud.top + 26).toBeLessThanOrEqual(courseRect.top);
  });

  it('keeps Toast in sidebar when expanded and in topbar when collapsed during media focus', () => {
    const courseRect: SafeAreaRect = { left: 228, top: 86, right: 1434, bottom: 894, width: 1206, height: 808 };
    const expanded = computeNativeViewSafeArea({
      nativeViewVisible: true,
      activeModule: 'video',
      splitMode: 'horizontal',
      courseRect,
      notesPaneRect: null,
      sidebarRect: { left: 6, top: 6, right: 222, bottom: 894, width: 216, height: 888 },
      viewport
    });
    expect(expanded.toast.anchor).toBe('sidebar');
    expect((expanded.toast.left ?? 0) + expanded.toast.maxWidth).toBeLessThan(courseRect.left);

    const collapsed = computeNativeViewSafeArea({
      nativeViewVisible: true,
      activeModule: 'video',
      splitMode: 'horizontal',
      courseRect: { left: 6, top: 86, right: 1434, bottom: 894, width: 1428, height: 808 },
      notesPaneRect: null,
      sidebarRect: null,
      viewport
    });
    expect(collapsed.toast.anchor).toBe('topbar');
    expect(collapsed.toast.compact).toBe(true);
    expect((collapsed.toast.top ?? 0) + 28).toBeLessThan(86);
  });

  it('clamps context and more menus strictly inside their owning pane', () => {
    const sidebar: SafeAreaRect = { left: 6, top: 6, right: 222, bottom: 894, width: 216, height: 888 };
    const clampedSidebar = clampMenuToSafeRect({
      anchorX: 215,
      anchorY: 320,
      menuWidth: 200,
      menuHeight: 40,
      safeRect: sidebar,
      padding: 6
    });
    expect(clampedSidebar.left + 200).toBeLessThanOrEqual(sidebar.right - 6);

    const notesPane: SafeAreaRect = { left: 1134, top: 44, right: 1434, bottom: 894, width: 300, height: 850 };
    const clampedMore = clampMenuToSafeRect({
      anchorX: 1090,
      anchorY: 78,
      menuWidth: 196,
      menuHeight: 220,
      safeRect: notesPane,
      padding: 6
    });
    expect(clampedMore.left).toBeGreaterThanOrEqual(notesPane.left + 6);
    expect(clampedMore.left + 196).toBeLessThanOrEqual(notesPane.right - 6);
  });
});

describe('Item 332: note export frontmatter hygiene, asset bundling, and silent guard', () => {
  it('strips internal machine YAML and preserves only allowlisted human fields', () => {
    const source = `---
title: "线性代数第 2 讲"
subject: 数学
course: 线性代数
lesson: 矩阵乘法
date: 2026-12-31
tags:
  - 线代
  - 复习
studydesk: true
studydesk_pack_id: pack_secret_123
distill_task_id: task_999
distill_task_ids: [t1, t2]
distill_pack_id: p_1
distill_source_urls:
  - https://www.bilibili.com/video/BV1test
local_path: /var/tmp/demo-video.mp4
---

# 线性代数第 2 讲

正文内容。
`;
    const { meta, humanFrontmatterYaml } = deriveExportMeta(source, 'fallback');
    expect(meta.title).toBe('线性代数第 2 讲');
    expect(meta.eyebrow).toBe('数学 · 线性代数 · 矩阵乘法');
    expect(meta.tags).toEqual(['线代', '复习']);
    expect(humanFrontmatterYaml).toContain('title:');
    expect(humanFrontmatterYaml).toContain('tags:');
    expect(humanFrontmatterYaml).not.toContain('studydesk');
    expect(humanFrontmatterYaml).not.toContain('distill_task');
    expect(humanFrontmatterYaml).not.toContain('distill_pack');
    expect(humanFrontmatterYaml).not.toContain('distill_source_urls');
    expect(humanFrontmatterYaml).not.toContain('local_path');
  });

  it('omits frontmatter and assets dir when note has no human YAML and no images', () => {
    const result = prepareMarkdownExport({
      source: `---\nstudydesk: true\ndistill_task_id: t1\n---\n\n纯文字笔记。\n`,
      noteRelPath: 'notes/demo.md',
      outputFileStem: 'demo',
      resolveVaultImage: () => null
    });
    expect(result.markdown.startsWith('---')).toBe(false);
    expect(result.assets).toHaveLength(0);
    expect(result.assetsDirName).toBeNull();
  });

  it('exports deduped safe assets, rewrites links in reverse offset order, and skips unsafe refs', () => {
    const md = `# 含图笔记

![图1](assets/pic%20(1).png)
![[board.png|480]]
![重复图](assets/pic%20(1).png)
![卡片图](studydesk-card:card_abc)
![越界](../../etc/passwd)
![远程](https://example.com/tracker.png)
![伪图](assets/fake.png)
`;
    const files: Record<string, Buffer> = {
      'notes/c1/assets/pic (1).png': VALID_PNG,
      'notes/c1/assets/board.png': VALID_PNG,
      'notes/c1/assets/fake.png': Buffer.from('<script>alert(1)</script>')
    };
    const cardPng = Buffer.concat([VALID_PNG, Buffer.from([1, 2, 3, 4])]);
    const out = prepareMarkdownExport({
      source: md,
      noteRelPath: 'notes/c1/lecture.md',
      outputFileStem: '我的 讲义 (1)',
      resolveVaultImage: (rel) => (files[rel] ? { bytes: files[rel]! } : null),
      resolveCardImage: (id) => (id === 'card_abc' ? { bytes: cardPng } : null)
    });

    expect(out.assets).toHaveLength(2);
    expect(out.assetsDirName).toBe('我的 讲义 (1).assets');
    expect(out.markdown).toContain('%E6%88%91%E7%9A%84%20%E8%AE%B2%E4%B9%89%20%281%29.assets/fig-001-');
    expect(out.markdown).toContain('%E6%88%91%E7%9A%84%20%E8%AE%B2%E4%B9%89%20%281%29.assets/fig-002-');
    expect(out.markdown).not.toContain('![[board.png');
    expect(out.markdown).not.toContain('studydesk-card:card_abc');
    expect(out.warnings.length).toBeGreaterThanOrEqual(2);

    const pdf = preparePdfExport({
      source: md,
      noteRelPath: 'notes/c1/lecture.md',
      outputFileStem: 'lecture',
      resolveVaultImage: (rel) => (files[rel] ? { bytes: files[rel]! } : null),
      resolveCardImage: (id) => (id === 'card_abc' ? { bytes: cardPng } : null)
    });
    expect(pdf.markdown).not.toMatch(/^# 含图笔记/);
    expect(pdf.assetKeys).toHaveLength(2);
    expect(pdf.markdown).toContain(`(${pdf.assetKeys[0]})`);
  });

  it('supports silentTestGuard showSaveDialog cancel and configured save path', async () => {
    const base = {
      showItemInFolder: vi.fn(),
      revealWithOpen: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
      openExternal: vi.fn(async () => undefined),
      trashItem: vi.fn(async () => undefined),
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false }))
    };
    const guardCancel = createSilentTestGuard(base, { env: { STUDYDESK_E2E_SILENT: '1' } });
    expect(await guardCancel.showSaveDialog({ title: '导出' })).toEqual({
      canceled: true,
      filePath: ''
    });
    const guardTarget = createSilentTestGuard(base, {
      env: { STUDYDESK_E2E_SILENT: '1', STUDYDESK_E2E_SAVE_PATH: '/tmp/out.pdf' }
    });
    expect(await guardTarget.showSaveDialog({ title: '导出' })).toEqual({
      canceled: false,
      filePath: '/tmp/out.pdf'
    });
  });

  it('writes single markdown with zero empty assets dir and ignores targetPath outside silent mode', async () => {
    const vaultRoot = makeTmpDir('sd-vault-');
    const outDir = makeTmpDir('sd-out-');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultRoot, 'notes', 'plain.md'),
      '---\nstudydesk: true\ntitle: 测试导出\n---\n\n# 测试导出\n\n内容。',
      'utf8'
    );

    const directOut = path.join(outDir, 'plain.md');
    const silentRes = await exportVaultDocument(
      { relPath: 'notes/plain.md', format: 'markdown', targetPath: directOut },
      { getVaultRoot: () => vaultRoot, silent: true }
    );
    expect(silentRes).toMatchObject({ ok: true, format: 'markdown', assetCount: 0, fileName: 'plain.md' });
    expect(fs.existsSync(directOut)).toBe(true);
    expect(fs.existsSync(path.join(outDir, 'plain.assets'))).toBe(false);
    expect(fs.readFileSync(directOut, 'utf8')).not.toContain('studydesk');

    const saveSpy = vi.fn(async () => ({ canceled: true, filePath: '' }));
    const nonSilentRes = await exportVaultDocument(
      { relPath: 'notes/plain.md', format: 'markdown', targetPath: path.join(outDir, 'blocked.md') },
      { getVaultRoot: () => vaultRoot, silent: false, showSaveDialog: saveSpy }
    );
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(nonSilentRes).toEqual({ ok: true, canceled: true });
    expect(fs.existsSync(path.join(outDir, 'blocked.md'))).toBe(false);
  });
});
