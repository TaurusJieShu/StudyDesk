import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { writeVaultPublishIntent } from '../../src/plugins/video-distill/vaultPublishJournal';
import { callTest, launchApp, waitForSnapshot, windowVisibility } from './helpers';

const SHOTS = '/tmp/studydesk-12i-win-rc1-screenshots';
const DAY = '2026-12-24';
const FIXED_NOW = '2026-12-24T22:50:00+08:00';
const LESSON_URL = 'https://example.test/course/rc1';
const COURSE = '数据结构与算法';
const LESSON = '12.2 二叉树的中序遍历';

function makePng(width: number, height: number, seed: number): Buffer {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      image.data[o] = (x * 5 + seed * 17) % 255;
      image.data[o + 1] = (y * 7 + seed * 23) % 255;
      image.data[o + 2] = ((x + y) * 3 + seed * 31) % 255;
      image.data[o + 3] = 255;
    }
  }
  return PNG.sync.write(image);
}

function seedData(userDataDir: string, vaultDir: string): void {
  fs.mkdirSync(vaultDir, { recursive: true });
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  try {
    const frameIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const id = `20261224-0900${String(i).padStart(2, '0')}-a${i.toString(16)}`;
      frameIds.push(id);
      store.saveCard({
        id,
        day: DAY,
        created: `2026-12-24T09:00:${String(i).padStart(2, '0')}.000+08:00`,
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: i * 12,
        width: 64,
        height: 36,
        note: `学习截图 ${i + 1}`,
        captions: [],
        transcript: i % 3 === 0 ? [{ time: i * 12, text: `第 ${i + 1} 段转写` }] : [],
        durationSeconds: 300,
        taskId: 'task_rc1_preparing',
        png: makePng(64, 36, i + 4)
      });
    }
    tasks.createTask({
      id: 'task_rc1_preparing',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: `${LESSON} · Web 自动截图蒸馏`,
      subject: '数据结构',
      course: COURSE,
      lesson: LESSON,
      sourceUrl: LESSON_URL,
      day: DAY,
      progress: 100,
      progressLabel: '等待 Agent 蒸馏',
      frameCount: 12,
      segmentCount: 4,
      durationSeconds: 300,
      coverageNote: '自动蒸馏：12 张画面；已转写 4 句',
      asrMode: 'realtime',
      asrProvider: 'local-whisper',
      source: 'extension',
      cardIds: frameIds,
      audioCardIds: [],
      hasAudio: false
    });
    tasks.createTask({
      id: 'task_rc1_local',
      kind: 'local_video',
      status: 'ready_for_agent',
      title: '本地视频 · 深度学习导论',
      subject: '机器学习',
      course: '深度学习',
      lesson: '第 3 讲 · 反向传播',
      day: DAY,
      progress: 100,
      progressLabel: '等待 Agent 蒸馏',
      frameCount: 36,
      segmentCount: 12,
      videoDurationSeconds: 292,
      asrMode: 'offline',
      asrProvider: 'local-whisper',
      source: 'local',
      videoStorage: 'vault-move',
      cardIds: [],
      audioCardIds: [],
      hasAudio: true
    });
    tasks.createTask({
      id: 'task_rc1_failed',
      kind: 'web_distill',
      status: 'failed',
      title: '失败任务 · 概率论复习',
      subject: '数学',
      course: '概率论',
      lesson: '第 5 讲 · 大数定律',
      day: '2026-12-20',
      progress: 42,
      progressLabel: '转码失败',
      error: '媒体源不可用',
      frameCount: 3,
      segmentCount: 0,
      asrMode: 'realtime',
      asrProvider: 'local-whisper',
      source: 'extension',
      cardIds: [],
      audioCardIds: [],
      hasAudio: false
    });
    store.saveLessonNote({
      courseUrl: LESSON_URL,
      courseTitle: LESSON,
      day: DAY,
      markdown: [
        '# 二叉树的中序遍历',
        '',
        '左子树 → 根节点 → 右子树。',
        '',
        '```ts',
        'function inorder(node) {',
        '  if (!node) return [];',
        '  return [...inorder(node.left), node.val, ...inorder(node.right)];',
        '}',
        '```',
        '',
        '![示例截图](studydesk-card:20261224-090000-a0)',
        '',
        '- [00:12] 递归边界',
        '- [00:24] 栈模拟'
      ].join('\n')
    });
    store.saveLessonNote({
      courseUrl: 'https://example.test/course/rc1-other',
      courseTitle: '线性代数',
      day: DAY,
      markdown: '# 线性代数第 2 讲\n\n矩阵乘法与秩。'
    });
  } finally {
    tasks.close();
    store.close();
  }
  fs.mkdirSync(path.join(vaultDir, 'notes', '数据结构', '数据结构与算法'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'notes', '数据结构', '数据结构与算法', '二叉树的中序遍历.md'),
    '# 二叉树的中序遍历\n\n左子树 → 根节点 → 右子树。\n\n![示例](assets/20261224-090000-a0.png)\n'
  );
  fs.mkdirSync(path.join(vaultDir, 'notes', '数据结构', '数据结构与算法', 'assets'), {
    recursive: true
  });
  fs.writeFileSync(
    path.join(vaultDir, 'notes', '数据结构', '数据结构与算法', 'assets', '20261224-090000-a0.png'),
    makePng(64, 36, 9)
  );
  const drafts = path.join(userDataDir, 'store', 'drafts');
  writeVaultPublishIntent(drafts, {
    taskId: 'task_rc1_preparing',
    packId: null,
    draftHash: 'a'.repeat(64),
    generationSeq: 1,
    relPath: 'notes/数学/概率论/大数定律.md',
    source: 'mcp'
  });
}

function createPdf(target: string): void {
  const script = [
    'import sys',
    'import fitz',
    'doc = fitz.open()',
    'p1 = doc.new_page(width=595, height=842)',
    'p1.draw_rect(fitz.Rect(0,0,595,96), color=(0.12,0.44,0.36), fill=(0.12,0.44,0.36))',
    'p1.insert_textbox(fitz.Rect(48,24,547,78), "数据结构 · 第 12 章", fontsize=24, fontname="china-s", color=(1,1,1))',
    'p1.insert_textbox(fitz.Rect(72,150,523,420), "二叉树的中序遍历\\n\\n左子树 → 根节点 → 右子树。", fontsize=20, fontname="china-s", lineheight=1.4)',
    'p2 = doc.new_page(width=595, height=842)',
    'p2.insert_textbox(fitz.Rect(72,100,523,420), "第 2 页 · 递归与栈\\ninorder(root) = inorder(left) + root + inorder(right)", fontsize=20, fontname="china-s", lineheight=1.4)',
    'doc.save(sys.argv[1])',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, target], {
    encoding: 'utf8',
    timeout: 25_000
  });
  if (result.status !== 0) throw new Error(`pdf fixture failed: ${result.stderr}`);
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows().find((item) => {
        const url = item.webContents.getURL();
        return url.includes('index.html') && !url.includes('module=');
      });
      if (!win || win.isDestroyed()) throw new Error('main window missing');
      win.setContentSize(size.width, size.height);
    },
    { width, height }
  );
  await waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === width && snap.diagnostics.bounds.window[1] === height,
    { timeoutMs: 10_000, label: `resized ${width}x${height}` }
  );
}

async function shot(
  app: ElectronApplication,
  name: string
): Promise<{ width: number; height: number; bytes: number }> {
  const outPath = path.join(SHOTS, name);
  const result = await callTest<{ bytes: number; pixelWidth: number; pixelHeight: number }>(
    app,
    'captureWindow',
    outPath
  );
  const decoded = PNG.sync.read(fs.readFileSync(outPath));
  expect(decoded.width).toBe(result.pixelWidth);
  expect(decoded.height).toBe(result.pixelHeight);
  return { width: decoded.width, height: decoded.height, bytes: result.bytes };
}

/**
 * Hidden Electron windows stop compositing once a full-window modal overlay is
 * mounted, so `webContents.capturePage()` returns the previous queue frame.
 * Playwright's DOM screenshot uses the live renderer surface at the same Retina
 * device scale (1440 CSS px x 2 => 2880x1800) and is used for modal pages.
 */
async function clearToasts(page: Page): Promise<void> {
  // Toasts are transient; wait them out (max ~6s) so screenshots 08–10 show
  // only the page under review.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if ((await page.getByTestId('toast').count()) === 0) return;
    await page.waitForTimeout(250);
  }
}

async function shotDom(
  page: Page,
  name: string
): Promise<{ width: number; height: number; bytes: number }> {
  const outPath = path.join(SHOTS, name);
  await page.screenshot({ path: outPath, scale: 'device' });
  const png = PNG.sync.read(fs.readFileSync(outPath));
  expect(png.width).toBe(2880);
  expect(png.height).toBe(1800);
  return { width: png.width, height: png.height, bytes: fs.statSync(outPath).size };
}

test('12i RC1 Windows 兼容总集成 · 10 张静默截图 + 指标断言', async () => {
  test.setTimeout(300_000);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-rc1-'));
  const home = path.join(tmpRoot, 'home');
  const vault = path.join(tmpRoot, 'vault');
  const userData = path.join(tmpRoot, 'userdata');
  const desktopLog = path.join(tmpRoot, 'desktop-intents.log');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  seedData(userData, vault);
  const pdfPath = path.join(tmpRoot, 'inorder-handout.pdf');
  createPdf(pdfPath);

  const { app, page } = await launchApp({
    vaultDir: vault,
    userDataDir: userData,
    env: {
      HOME: home,
      USERPROFILE: home,
      STUDYDESK_NOW: FIXED_NOW,
      STUDYDESK_E2E_DESKTOP_LOG: desktopLog,
      NO_PROXY: '127.0.0.1,localhost'
    }
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const metrics: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    screenshots: [],
    defaultRouteHome: false,
    autoplayLastVideoOnBoot: false,
    kpiCardNotClipped: false,
    multiSelectImageClickToggles: false,
    multiSelectDoesNotOpenLightbox: false,
    sourceModeSingleBorder: false,
    createFolderWithForeignLock: false,
    pageErrors: [] as string[],
    mainProcessCrashes: 0,
    desktopIntents: 0,
    views: {} as Record<string, unknown>
  };
  try {
    const zen = await waitForSnapshot(
      app,
      (snap) =>
        Boolean(snap.state.plugins.length) && snap.diagnostics.bounds?.hasDomBounds === true,
      { timeoutMs: 30_000, label: 'app ready' }
    );
    expect(zen.state.outputMuted).toBe(true);
    await setContentSize(app, 1440, 900);

    // 01 · 冷启动默认首页，未自动播放上次视频
    await expect(page.getByRole('button', { name: '返回首页' })).toBeVisible();
    const homeText = await page.locator('[data-testid="studydesk-home"]').innerText();
    expect(homeText).toContain('继续学习');
    metrics.defaultRouteHome = (await page.locator('[data-testid="studydesk-home"]').count()) === 1;
    const bootPlayback = await waitForSnapshot(app, () => true);
    metrics.autoplayLastVideoOnBoot = !(
      bootPlayback.state.playback.found && bootPlayback.state.playback.currentTime > 0.5
    );
    expect(metrics.autoplayLastVideoOnBoot).toBe(true);
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      { name: '01-homepage-default.png', ...(await shot(app, '01-homepage-default.png')) }
    ];

    // 02 · 待蒸馏队列 + 缩略条 + 学习日
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('distill-task-list')).toBeVisible();
    const strip = page.getByTestId('task-thumb-strip').first();
    await expect(strip).toBeVisible();
    const stripMetrics = await strip.evaluate((el) => {
      const tile = el.querySelector('.task-thumb-tile');
      const root = el.getBoundingClientRect();
      const thumb = tile?.getBoundingClientRect();
      return {
        tileTop: thumb ? thumb.top - root.top : -1,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight
      };
    });
    expect(stripMetrics.tileTop).toBeGreaterThanOrEqual(0);
    expect(stripMetrics.scrollHeight).toBeLessThanOrEqual(stripMetrics.clientHeight + 2);
    await expect(page.locator('.task-meta-line', { hasText: '12-24' }).first()).toBeVisible();
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      { name: '02-distill-queue.png', ...(await shot(app, '02-distill-queue.png')) }
    ];

    // 03 · 素材详情 KPI 无裁切 + 多选点击图片切换选中、不弹灯箱
    await page
      .locator('[data-task-id="task_rc1_preparing"] [data-testid="task-overflow-btn"]')
      .click();
    await page
      .locator(
        '[data-task-id="task_rc1_preparing"] [role="menuitem"][data-testid="btn-inspect-task"]'
      )
      .click();
    await expect(page.getByTestId('task-material-drawer')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('material-stat-strip')).toBeVisible();
    const kpi = await page.getByTestId('material-stat-strip').evaluate((el) => {
      const cells = Array.from(el.querySelectorAll('.material-stat-cell'));
      const clipped = cells.filter(
        (cell) => cell.scrollHeight > (cell as HTMLElement).clientHeight + 2
      ).length;
      return {
        cells: cells.length,
        clipped,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight
      };
    });
    expect(kpi.cells).toBe(4);
    expect(kpi.clipped).toBe(0);
    expect(kpi.scrollHeight).toBeLessThanOrEqual(kpi.clientHeight + 2);
    metrics.kpiCardNotClipped = kpi.clipped === 0 && kpi.scrollHeight <= kpi.clientHeight + 2;
    await page.getByTestId('toggle-gallery-multi-select').click();
    const firstFrame = page.getByTestId('gallery-frame-card').nth(0);
    const secondFrame = page.getByTestId('gallery-frame-card').nth(1);
    await firstFrame.locator('.material-frame-img').click();
    await expect(firstFrame).toHaveClass(/is-selected/);
    await expect(page.getByTestId('material-lightbox')).toHaveCount(0);
    await secondFrame.locator('.material-frame-img').click();
    await expect(secondFrame).toHaveClass(/is-selected/);
    // Clicking an already-selected image toggles it off in multi-select mode.
    await firstFrame.locator('.material-frame-img').click();
    await expect(firstFrame).not.toHaveClass(/is-selected/);
    await expect(secondFrame).toHaveClass(/is-selected/);
    await expect(page.getByTestId('material-lightbox')).toHaveCount(0);
    metrics.multiSelectImageClickToggles = true;
    metrics.multiSelectDoesNotOpenLightbox = true;
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      { name: '03-distill-material-kpi.png', ...(await shot(app, '03-distill-material-kpi.png')) }
    ];
    await page.getByTestId('back-to-task-queue').click();
    await expect(page.getByTestId('distill-queue-card')).toBeVisible();

    // 04 · 6 场景策略弹框 + 自定义下拉箭头
    await page.getByTestId('open-distill-strategy').click();
    await expect(page.getByTestId('distill-strategy-modal')).toBeVisible();
    const profileCards = page.locator('.distill-profile-grid [role="radio"]');
    await expect(profileCards).toHaveCount(6);
    const profileIconMarkup = await profileCards.evaluateAll((cards) =>
      cards.map((card) => card.querySelector('svg')?.innerHTML ?? '')
    );
    expect(new Set(profileIconMarkup).size).toBe(6);
    for (const markup of profileIconMarkup) {
      expect(markup.length).toBeGreaterThan(10);
    }
    metrics.distinctProfileIcons = new Set(profileIconMarkup).size;
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '04-distill-strategy-modal.png',
        ...(await shotDom(page, '04-distill-strategy-modal.png'))
      }
    ];
    await page.getByTestId('strategy-cancel').click();

    // 05 · 一键流水线快捷预设 + 未通过条件自救
    await page.getByTestId('open-pipeline-modal').click();
    await expect(page.getByTestId('pipeline-modal')).toBeVisible();
    const quickPills = page.locator('.pipeline-quick-schemes .pipeline-quick-pill');
    await expect(quickPills).toHaveCount(3);
    // Saved custom schemes must not sit next to the three quick presets.
    await expect(
      page.locator('.pipeline-quick-schemes > button:not(.pipeline-quick-pill)')
    ).toHaveCount(0);
    const quickRowText = await page.locator('.pipeline-quick-schemes').innerText();
    expect(quickRowText).not.toContain('默认 · 私有初稿');
    expect(quickRowText).not.toContain('一键成品 · 写入 Vault');
    await page.locator('.pipeline-management > summary').click();
    await expect(page.getByTestId('pipeline-saved-schemes')).toBeVisible();
    const savedSchemeNames = await page.locator('.pipeline-saved-scheme').allInnerTexts();
    expect(savedSchemeNames).toEqual(
      expect.arrayContaining(['默认 · 私有初稿', '一键成品 · 写入 Vault'])
    );
    metrics.pipelineQuickPills = await quickPills.count();
    metrics.pipelineSavedSchemeChips = savedSchemeNames.length;
    // Collapse the management section again so the evidence shot shows the
    // concise 3-pill top row plus the self-heal block without overflow.
    await page.locator('.pipeline-management > summary').click();
    await expect(page.getByTestId('pipeline-saved-schemes')).toBeHidden();
    const arrow = await page
      .getByTestId('pipeline-task-select')
      .evaluate((el) => getComputedStyle(el).backgroundImage !== 'none');
    expect(arrow).toBe(true);
    await page.getByTestId('pipeline-task-select').selectOption('task_rc1_failed');
    await expect(page.getByTestId('pipeline-validation')).toBeVisible();
    await expect(page.getByTestId('pipeline-self-heal')).toBeVisible({ timeout: 10_000 });
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '05-distill-pipeline-modal.png',
        ...(await shotDom(page, '05-distill-pipeline-modal.png'))
      }
    ];
    await page.getByTestId('pipeline-close').click();

    // 06 · 批量本地视频 / 批量链接提交弹框
    await page.getByTestId('open-local-video-drawer').click();
    await expect(page.getByTestId('local-video-modal')).toBeVisible();
    await page.getByTestId('local-video-path').fill('/tmp/demo-a.mp4');
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '06-distill-batch-submit.png',
        ...(await shotDom(page, '06-distill-batch-submit.png'))
      }
    ];
    await page
      .locator('.distill-modal-overlay')
      .getByRole('button', { name: '关闭本地视频弹窗' })
      .click();
    await page.getByTestId('open-web-distill-drawer').click();
    await expect(page.getByTestId('web-distill-modal')).toBeVisible();
    await page
      .getByTestId('web-distill-url')
      .fill('https://example.test/a\nhttps://example.test/b');
    await expect(page.getByTestId('web-distill-url')).toHaveValue(/example.test\/b/);
    await page.getByTestId('cancel-web-distill').click();

    // 07 · Vault 源码模式与存在无关发布锁时新建文件夹
    await page.getByTestId('nav-vault').click();
    await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 10_000 });
    const treeRow = (name: string) => page.locator('.vault-tree-row', { hasText: name }).first();
    for (const folder of ['数据结构', '数据结构与算法']) {
      if ((await treeRow(folder).getAttribute('aria-expanded')) === 'false') {
        await treeRow(folder).click();
      }
    }
    await treeRow('二叉树的中序遍历.md').click();
    await expect(page.getByTestId('lesson-markdown-source')).toBeHidden();
    await page.locator('[data-vault-menu-trigger]').click();
    await page.getByRole('menuitemcheckbox', { name: '源码模式' }).click();
    const source = page.getByTestId('lesson-markdown-source');
    await expect(source).toBeVisible({ timeout: 10_000 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const border = await source.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        border:
          style.borderTopWidth +
          style.borderRightWidth +
          style.borderBottomWidth +
          style.borderLeftWidth,
        outline: style.outlineWidth,
        outlineStyle: style.outlineStyle,
        focusVisible: el.matches(':focus-visible'),
        shadow: style.boxShadow
      };
    });
    // No double border/frame: zero border and no box shadow; a focus-visible
    // ring may exist (platform focus affordance) but never a textarea border.
    expect(border.border.replace(/0px/g, '')).toBe('');
    expect(border.shadow).toBe('none');
    // A focus ring is a platform affordance, never a textarea border; only a
    // non-focus outline with a visible style would count as a second frame.
    if (!border.focusVisible && border.outline !== '0px') {
      expect(border.outlineStyle).toBe('none');
    }
    metrics.sourceModeSingleBorder = true;
    await page.getByRole('button', { name: '新建文件夹' }).click();
    const folderInput = page.getByRole('textbox', { name: '新建名称' });
    await folderInput.fill('RC1 验收目录');
    await folderInput.press('Enter');
    await expect(page.getByText(/已新建文件夹/)).toBeVisible({ timeout: 10_000 });
    expect(fs.existsSync(path.join(vault, 'notes', 'RC1 验收目录'))).toBe(true);
    metrics.createFolderWithForeignLock = true;
    await clearToasts(page);
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '07-vault-source-and-create.png',
        ...(await shot(app, '07-vault-source-and-create.png'))
      }
    ];

    // 08 · PDF 批量导入与阅读工作区
    const imported = await page.evaluate(
      (filePath) => window.studydesk.pdf.importDocument({ filePath }),
      pdfPath
    );
    expect(imported.ok).toBe(true);
    await page.getByTestId('nav-pdf').click();
    await expect(page.getByTestId('pdf-module')).toBeVisible();
    await expect(page.locator('.pdf-doc-grid .pdf-doc-card').first()).toBeVisible({
      timeout: 10_000
    });
    await page.locator('.pdf-doc-grid .pdf-doc-card').first().click();
    await expect(page.locator('.pdf-page-frame img').first()).toBeVisible({ timeout: 30_000 });
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '08-pdf-batch-and-workspace.png',
        ...(await shot(app, '08-pdf-batch-and-workspace.png'))
      }
    ];

    // 09 · 设置页本地视频托管 + .gitignore
    await page.getByTestId('nav-settings').click();
    await expect(page.getByTestId('settings-module')).toBeVisible();
    await page.getByTestId('settings-tab-ai').click();
    await expect(page.getByTestId('settings-local-video-hosting')).toBeVisible();
    await clearToasts(page);
    await expect(page.getByTestId('setting-local-video-hosting-move')).toBeVisible();
    await expect(page.getByTestId('ensure-video-gitignore')).toBeVisible();
    const currentNav = page.locator('[data-testid="sidebar-nav"] [aria-current="page"]');
    await expect(currentNav).toHaveCount(1);
    await expect(currentNav).toHaveAttribute('data-testid', 'nav-settings');
    const activeNavItems = page.locator('[data-testid="sidebar-nav"] .nav-item.is-active');
    await expect(activeNavItems).toHaveCount(1);
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      {
        name: '09-settings-hosting-and-win.png',
        // Settings mounts inside a hidden window; capture the live DOM surface
        // so the stale composed frame cannot show a previous module's pill.
        ...(await shotDom(page, '09-settings-hosting-and-win.png'))
      }
    ];

    // 10 · 学习台与伴看笔记
    await page.getByTestId('nav-workbench').click();
    await expect(page.getByTestId('notes-module')).toBeVisible({ timeout: 10_000 });
    // The random 12-frame thumbnail sampling can race the first paint; wait for
    // a stable layout before the final evidence shot.
    await page.waitForTimeout(400);
    metrics.screenshots = [
      ...(metrics.screenshots as unknown[]),
      { name: '10-workbench-notes.png', ...(await shot(app, '10-workbench-notes.png')) }
    ];

    const finalSnap = await waitForSnapshot(app, () => true);
    expect(finalSnap.diagnostics.crashReports).toEqual([]);
    metrics.mainProcessCrashes = finalSnap.diagnostics.crashReports.length;
    expect(pageErrors).toEqual([]);
    (metrics.pageErrors as string[]).push(...pageErrors);
    expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    metrics.desktopIntents = fs.existsSync(desktopLog)
      ? fs.readFileSync(desktopLog, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;
    expect(metrics.desktopIntents).toBe(0);
    (metrics.views as Record<string, unknown>).window = finalSnap.diagnostics.bounds?.window;
  } finally {
    await app.close();
    fs.writeFileSync(path.join(SHOTS, 'metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
