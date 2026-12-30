import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  callTest,
  launchApp,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type TestSnapshot
} from './helpers';
import { seedStoreFromSample } from './packSeed';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'v0.7.6', 'screenshots');
const FIXED_NOW = '2026-12-25T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const DAY = '2026-12-25';
const COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const LESSON_URL = 'http://127.0.0.1:55111/course.html';
const LESSON = '12.2 二叉树的中序遍历';
const GALLERY_TASK_ID = 'task_v076_gallery';
const GALLERY_FRAMES = 25;

process.env.NO_PROXY = NO_PROXY_VALUE;

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

function makeWavDataUrl(seconds = 0.25, sampleRate = 16000): string {
  const samples = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + samples * 2, 4);
  data.write('WAVE', 8);
  data.write('fmt ', 12);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    data.writeInt16LE(0, 44 + i * 2);
  }
  return `data:audio/wav;base64,${data.toString('base64')}`;
}

function makePngDataUrl(width: number, height: number, seed: number): string {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x * 7 + seed * 13) % 255;
      png.data[offset + 1] = (y * 5 + seed * 29) % 255;
      png.data[offset + 2] = ((x + y) * 3 + seed * 41) % 255;
      png.data[offset + 3] = 255;
    }
  }
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`;
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<TestSnapshot> {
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
  return waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === width && snap.diagnostics.bounds.window[1] === height,
    { timeoutMs: 10_000, label: `window resized to ${width}x${height}` }
  );
}

async function captureShot(
  app: ElectronApplication,
  name: string,
  minWidth = 2400,
  minHeight = 1400
): Promise<{ width: number; height: number; bytes: number }> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  const png = PNG.sync.read(fs.readFileSync(outPath));
  expect(png.width).toBe(result.pixelWidth);
  expect(png.height).toBe(result.pixelHeight);
  expect(png.width).toBeGreaterThanOrEqual(minWidth);
  expect(png.height).toBeGreaterThanOrEqual(minHeight);
  const colors = new Set<number>();
  const stepX = Math.max(1, Math.floor(png.width / 64));
  const stepY = Math.max(1, Math.floor(png.height / 48));
  for (let y = 0; y < png.height; y += stepY) {
    for (let x = 0; x < png.width; x += stepX) {
      const offset = (y * png.width + x) * 4;
      colors.add(
        ((png.data[offset] ?? 0) << 16) |
          ((png.data[offset + 1] ?? 0) << 8) |
          (png.data[offset + 2] ?? 0)
      );
    }
  }
  expect(colors.size).toBeGreaterThan(24);
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
  return { width: png.width, height: png.height, bytes: result.bytes };
}

interface RectSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function rectOf(page: Page, selector: string): Promise<RectSnapshot> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`bounding box missing: ${selector}`);
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

function expectRectStable(
  before: RectSnapshot,
  after: RectSnapshot,
  label: string,
  tolerance = 0.5
): void {
  expect(Math.abs(after.width - before.width), `${label} width`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.height - before.height), `${label} height`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.x - before.x), `${label} x`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.y - before.y), `${label} y`).toBeLessThanOrEqual(tolerance);
}

function sendSampleFramesToTask(dataUrl: string, count = GALLERY_FRAMES): void {
  const store = new StudyStore(path.join(dataUrl, 'store'));
  store.init();
  const taskStore = new TaskStore(store.dbPath);
  taskStore.init();
  try {
    const cardIds: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const cardNumber = String(index + 1).padStart(2, '0');
      const id = `20261225-1000${cardNumber}-a${index.toString(16).padStart(2, '0')}`;
      cardIds.push(id);
      store.saveCard({
        id,
        day: DAY,
        created: `2026-12-25T10:00:${cardNumber}.000+08:00`,
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: LESSON_URL,
        anchorSeconds: index * 12,
        width: 64,
        height: 36,
        note: `帧 ${index + 1}`,
        captions: [],
        transcript: [],
        durationSeconds: 300,
        taskId: GALLERY_TASK_ID,
        png: Buffer.from(TINY_PNG_BASE64, 'base64')
      });
    }
    taskStore.createTask({
      id: GALLERY_TASK_ID,
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: `${LESSON} · 超长画廊任务`,
      subject: '数据结构',
      course: COURSE,
      lesson: LESSON,
      sourceUrl: LESSON_URL,
      day: DAY,
      progress: 100,
      progressLabel: '扩展素材已入池，等待 Agent 蒸馏',
      frameCount: count,
      segmentCount: 0,
      durationSeconds: 300,
      coverageNote: `扩展自动蒸馏：${count} 张画面；未录制音频；已转写 0 句；duration_s=300。`,
      asrMode: 'offline',
      source: 'extension',
      cardIds,
      audioCardIds: [],
      hasAudio: false
    });
  } finally {
    taskStore.close();
    store.close();
  }
}

function seedGalleryTask(userDataDir: string): void {
  seedStoreFromSample(userDataDir);
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const taskStore = new TaskStore(store.dbPath);
  taskStore.init();
  try {
    store.saveLessonNote({
      courseUrl: LESSON_URL,
      courseTitle: LESSON,
      day: DAY,
      markdown: '# 随堂笔记 · 中序遍历\n\n- 左子树 → 根节点 → 右子树'
    });
  } finally {
    taskStore.close();
    store.close();
  }
  sendSampleFramesToTask(userDataDir, GALLERY_FRAMES);
}

beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

describe('v0.7.6 全量集成静默 E2E 与截图证据', () => {
  test('#242 按钮原地定尺 + #247/#249 待蒸馏 Modal/子视图/10 帧画廊 + 加帧', async () => {
    test.setTimeout(150_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v076-distill-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    seedGalleryTask(userDataDir);
    const courseServer = await startCourseServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.diagnostics.receiver !== null &&
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.state.plugins.every((plugin) => plugin.state === 'active'),
        { timeoutMs: 30_000, label: 'v0.7.6 app ready' }
      );
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      // ---- #242: 原话 A / 框选 S 按钮在“录音中/A”状态切换前后定尺 ----
      // 先按一次 S 捕获一张卡，让「原话 A」可进入录音/转写状态（需要 currentCardId）。
      await callTest(app, 'seek', 4);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 4 && snap.state.playback.currentTime < 9,
        { label: 'seeked to 4s' }
      );
      const selectBtnBefore = await rectOf(page, '[data-testid="btn-select"]');
      const audioRectBefore = await rectOf(page, '[data-testid="btn-audio"]');
      expect(audioRectBefore.width).toBeGreaterThan(20);
      expect(audioRectBefore.height).toBeGreaterThanOrEqual(24);
      // 确认没有旁插的「转写中…」徽标（按钮外或 toolbar-left）
      await expect(page.locator('.toolbar-left')).not.toContainText('转写中');
      await expect(page.locator('.toolbar-left')).not.toContainText('录音中');
      await expect(page.locator('.inline-status-chip')).toHaveCount(0);
      await expect(page.locator('.audio-status-chip')).toHaveCount(0);
      const adjacentChipText = await page.locator('.toolbar-actions').evaluate((root) =>
        Array.from(root.querySelectorAll('*'))
          .filter(
            (el) =>
              !el.closest('[data-testid="btn-audio"]') &&
              !el.closest('[data-testid="btn-select"]') &&
              !el.closest('[data-testid="btn-insert-image"]') &&
              el.children.length === 0
          )
          .map((el) => (el.textContent ?? '').trim())
          .filter(Boolean)
          .join('|')
      );
      expect(adjacentChipText).not.toContain('转写中');
      expect(adjacentChipText).not.toContain('录音中');
      // 触发 A 抓音频（立即进入录音中/转写中状态），再由主进程回退，验证按钮原地定尺。
      await page.getByTestId('btn-audio').click();
      await page.waitForTimeout(120);
      const audioRectAfter = await rectOf(page, '[data-testid="btn-audio"]');
      const selectBtnAfter = await rectOf(page, '[data-testid="btn-select"]');
      expectRectStable(audioRectBefore, audioRectAfter, 'btn-audio 原地定尺');
      expectRectStable(selectBtnBefore, selectBtnAfter, 'btn-select 原地定尺');
      await expect
        .poll(async () => page.getByTestId('btn-audio').isEnabled(), { timeout: 15_000 })
        .toBe(true);

      // 顶栏后台蒸馏按钮：启动→停止前后原地定尺
      const distillBtnBefore = await rectOf(page, '[data-testid="btn-auto-distill"]');
      await page.getByTestId('btn-auto-distill').click();
      await waitForSnapshot(app, (snap) => snap.state.autoCapture.active === true, {
        timeoutMs: 15_000,
        label: 'background distill started'
      });
      const distillBtnRunning = await rectOf(page, '[data-testid="btn-auto-distill"]');
      expectRectStable(distillBtnBefore, distillBtnRunning, 'btn-auto-distill 启动后定尺');
      await page.getByTestId('btn-auto-distill').click();
      await waitForSnapshot(app, (snap) => snap.state.autoCapture.active === false, {
        timeoutMs: 15_000,
        label: 'background distill stopped'
      });
      const distillBtnAfter = await rectOf(page, '[data-testid="btn-auto-distill"]');
      expectRectStable(distillBtnBefore, distillBtnAfter, 'btn-auto-distill 停止后定尺');

      // ---- #243/#244: 随堂笔记 Live Preview + 内嵌图片 ----
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('notes-module')).toBeVisible();
      const viewTabs = page.locator('.mode-seg .seg-btn');
      await expect(viewTabs).toHaveCount(3);
      await expect(page.getByTestId('notes-mode-notes')).toHaveText('伴看');
      await expect(page.getByTestId('notes-mode-distilled')).toHaveText('成品');
      await expect(page.getByTestId('notes-mode-cards')).toHaveText('摘录');
      await expect(page.getByText('纯文档')).toHaveCount(0);

      const editorHeight = await page
        .getByTestId('live-md-editor')
        .evaluate((el) => el.getBoundingClientRect().height);
      expect(editorHeight).toBeGreaterThan(200);
      expect(editorHeight).toBeGreaterThanOrEqual(190);

      // 输入 Markdown 标题/粗体/列表/时间戳，失焦后实时渲染
      await page.getByTestId('live-md-empty-placeholder').first().click();
      const mdInput = page.getByTestId('lesson-markdown-input');
      await mdInput.fill('# v0.7.6 随堂笔记');
      await expect(mdInput).toHaveValue('# v0.7.6 随堂笔记');
      await mdInput.press('Enter');
      await expect(page.getByTestId('lesson-markdown-input')).toHaveValue('', {
        timeout: 10_000
      });
      await page.keyboard.type('**重点** 与 `inline-code`');
      await page.keyboard.press('Enter');
      await page.keyboard.type('- 中序遍历 [00:04]');
      // 点击空白处让编辑块失焦 → 实时渲染
      await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
      await page.waitForTimeout(200);
      const blocks = page.locator('.live-md-blocks');
      await expect(blocks.locator('h1.live-md-heading')).toContainText('v0.7.6 随堂笔记');
      await expect(blocks.locator('strong')).toContainText('重点');
      await expect(blocks.locator('.live-md-list-item')).toContainText('中序遍历');
      await expect(blocks.locator('.md-time-anchor')).toContainText('0:04');

      // 调用 insertInlineImageCard 插入图片并展示真实图片；点击图片触发跳转
      const imageDataUrl = makePngDataUrl(48, 32, 3);
      // 先在当前光标处激活编辑块，再通过工具栏「插图」真实文件输入插入内嵌图片卡片。
      await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
      const insertFile = path.join(tmpRoot, 'v076-inline.png');
      fs.writeFileSync(insertFile, Buffer.from(imageDataUrl.split(',')[1] ?? '', 'base64'));
      await page.getByTestId('inline-image-file-input').setInputFiles(insertFile);
      await expect
        .poll(async () => {
          const note = await page.evaluate(
            (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
            courseServer.url
          );
          return note?.markdown ?? '';
        })
        .toContain('studydesk-card:');
      await callTest(app, 'seek', 20);
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime >= 20, {
        label: 'seeked to 20s before image jump'
      });
      // 失焦当前编辑块，让刚插入的 Markdown 图片块实时渲染为图片卡片。
      await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
      const liveImage = page.getByTestId('live-md-card-image').first();
      await expect(liveImage).toBeVisible({ timeout: 10_000 });
      // Astra R1 P2-3: figure timestamp must appear ONCE (no duplicate floating corner badge).
      await expect(liveImage.locator('.live-md-figure-badge')).toHaveCount(0);
      await expect(liveImage.locator('.live-md-figure-meta')).toHaveCount(1);
      await expect
        .poll(() =>
          page
            .locator('[data-testid="live-md-card-image"] img')
            .first()
            .evaluate(
              (image) =>
                (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
            )
        )
        .toBe(true);
      await page.getByTestId('live-md-card-image-btn').first().click();
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime < 10, {
        timeoutMs: 10_000,
        label: 'clicking inline image jumps to its anchor'
      });
      await page.waitForTimeout(250);
      await captureShot(app, '01-notes-live-markdown.png');

      // ---- #247/#249: 待蒸馏 Modal 居中且队列零位移 + 子视图 10 帧画廊 + 加帧 ----
      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      // 等缩略图异步加载完成，避免测量期间卡片内部高度变化干扰队列 top 基准。
      await expect
        .poll(
          () =>
            page
              .locator('[data-testid="task-thumb-strip"] img')
              .evaluateAll((imgs) =>
                imgs.every(
                  (img) =>
                    (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0
                )
              ),
          { timeout: 10_000 }
        )
        .toBe(true)
        .catch(() => undefined);
      await page.waitForTimeout(250);
      const queueTopBefore = await rectOf(page, '[data-testid="distill-queue-card"]');
      await page.getByTestId('open-local-video-drawer').click();
      const modal = page.getByTestId('local-video-modal');
      await expect(modal).toBeVisible({ timeout: 10_000 });
      const modalBox = await modal.boundingBox();
      const viewport = page.viewportSize();
      const inner = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight
      }));
      expect(modalBox).not.toBeNull();
      if (modalBox) {
        const centerX = modalBox.x + modalBox.width / 2;
        const centerY = modalBox.y + modalBox.height / 2;
        expect(Math.abs(centerX - inner.width / 2)).toBeLessThanOrEqual(2);
        expect(Math.abs(centerY - inner.height / 2)).toBeLessThanOrEqual(2);
      }
      const queueTopAfter = await rectOf(page, '[data-testid="distill-queue-card"]');
      expect(Math.abs(queueTopAfter.y - queueTopBefore.y), '任务队列 top 位移').toBeLessThanOrEqual(
        0.5
      );
      expect(
        Math.abs(queueTopAfter.width - queueTopBefore.width),
        '任务队列 width 位移'
      ).toBeLessThanOrEqual(0.5);
      expect(queueTopAfter.y).toBeGreaterThanOrEqual(0);
      await page.waitForTimeout(200);
      await captureShot(app, '02-distill-modal-no-shift.png');
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);

      // 进入素材观察全页子视图
      const galleryRow = page.locator('.task-row', { hasText: '超长画廊任务' }).first();
      await expect(galleryRow).toBeVisible({ timeout: 10_000 });
      await galleryRow.getByTestId('btn-inspect-task').click();
      await expect(page.getByTestId('task-material-drawer')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('tasks-module')).toHaveAttribute(
        'data-active-view',
        'inspector'
      );
      await expect(page.getByTestId('back-to-task-queue')).toBeVisible();
      await expect(page.getByTestId('back-to-task-queue')).toContainText('返回任务队列');
      // Astra R1 P2-3: single arrow icon, no duplicate literal "←" text.
      expect((await page.getByTestId('back-to-task-queue').innerText()).trim()).toBe(
        '返回任务队列'
      );
      // 不应与任务队列同屏（队列卡片被卸载）
      await expect(page.locator('.queue-card')).toHaveCount(0);
      const frameCards = page.getByTestId('gallery-frame-card');
      await expect(frameCards).toHaveCount(10, { timeout: 10_000 });
      const cardHeights = await frameCards.evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().height)
      );
      expect(cardHeights.every((h) => h >= 100)).toBe(true);
      await expect(page.getByTestId('gallery-range-label')).toContainText('第 1–10 张');
      await expect(page.getByTestId('gallery-range-label')).toContainText('共 25 张');
      await expect
        .poll(async () =>
          page
            .getByTestId('gallery-frame-card')
            .locator('img')
            .first()
            .evaluate(
              (img) =>
                (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0
            )
        )
        .toBe(true);
      await page.waitForTimeout(200);
      await captureShot(app, '03-distill-subview-gallery-10.png');

      // 拖动进度条滑块（或 keyboard）切换区间
      const slider = page.getByTestId('gallery-window-slider');
      await slider.evaluate((el) => {
        const input = el as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '10');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await expect(page.getByTestId('gallery-range-label')).toContainText('第 11–20 张', {
        timeout: 10_000
      });
      await expect(frameCards).toHaveCount(10);

      // 勾选删除 1 帧（多选 → 批量删除确认，Astra R1 P1-11 验证工具栏零位移与独立确认弹层）
      const toolbarBefore = await rectOf(page, '[data-testid="gallery-toolbar"]');
      const multiBtnBefore = await rectOf(page, '[data-testid="toggle-gallery-multi-select"]');
      const addBtnBefore = await rectOf(page, '[data-testid="open-add-frame"]');
      await page.getByTestId('toggle-gallery-multi-select').click();
      expectRectStable(
        toolbarBefore,
        await rectOf(page, '[data-testid="gallery-toolbar"]'),
        'gallery-toolbar 进入多选'
      );
      expectRectStable(
        multiBtnBefore,
        await rectOf(page, '[data-testid="toggle-gallery-multi-select"]'),
        'toggle-gallery-multi-select 进入多选'
      );
      expectRectStable(
        addBtnBefore,
        await rectOf(page, '[data-testid="open-add-frame"]'),
        'open-add-frame 进入多选'
      );
      const beforeDelete = await frameCards.count();
      await page
        .getByTestId('gallery-frame-card')
        .first()
        .locator('input[type="checkbox"]')
        .check();
      expectRectStable(
        toolbarBefore,
        await rectOf(page, '[data-testid="gallery-toolbar"]'),
        'gallery-toolbar 勾选后'
      );
      expectRectStable(
        addBtnBefore,
        await rectOf(page, '[data-testid="open-add-frame"]'),
        'open-add-frame 勾选后'
      );
      await page.getByTestId('batch-delete-selected').click();
      await expect(page.getByTestId('batch-delete-confirm-modal')).toBeVisible();
      expectRectStable(
        toolbarBefore,
        await rectOf(page, '[data-testid="gallery-toolbar"]'),
        'gallery-toolbar 弹确认层后'
      );
      await page.getByTestId('confirm-batch-delete-frames').click();
      await expect
        .poll(
          async () =>
            (
              (await page.evaluate(
                (id) => window.studydesk.tasks.inspect(id),
                GALLERY_TASK_ID
              )) as { totalFrames: number }
            ).totalFrames,
          { timeout: 15_000 }
        )
        .toBe(GALLERY_FRAMES - 1);
      await expect(page.getByTestId('inspector-tab-frames')).toContainText('画面画廊 (24)');
      expect(beforeDelete).toBe(10);

      // 「+ 补充画面」真实通过 tasks:add-frame 落盘新增 1 帧
      await page.getByTestId('open-add-frame').click();
      await expect(page.getByTestId('add-frame-dialog')).toBeVisible();
      const addFile = path.join(tmpRoot, 'add-frame.png');
      fs.writeFileSync(addFile, Buffer.from(TINY_PNG_BASE64, 'base64'));
      await page.getByTestId('add-frame-file-input').setInputFiles(addFile);
      await page.getByTestId('add-frame-anchor-input').fill('05:10');
      await page.getByTestId('add-frame-note-input').fill('v0.7.6 补充画面证据');
      await page.getByTestId('submit-add-frame').click();
      await expect(page.getByTestId('add-frame-dialog')).toHaveCount(0, { timeout: 15_000 });
      await expect
        .poll(
          async () =>
            (
              (await page.evaluate(
                (id) => window.studydesk.tasks.inspect(id),
                GALLERY_TASK_ID
              )) as { totalFrames: number }
            ).totalFrames,
          { timeout: 15_000 }
        )
        .toBe(GALLERY_FRAMES);
      await expect(page.getByTestId('inspector-tab-frames')).toContainText('画面画廊 (25)');

      // 切到「随堂笔记与覆盖率」确认总时长与覆盖信息
      await page.getByTestId('inspector-tab-note').click();
      await expect(page.getByTestId('coverage-visual-box')).toContainText('总时长 5:00');
      await expect(page.getByTestId('coverage-visual-box')).toContainText('已采画面');

      // 返回队列
      await page.getByTestId('back-to-task-queue').click();
      await expect(page.getByTestId('tasks-module')).toHaveAttribute('data-active-view', 'queue');
      await expect(page.locator('.queue-card')).toBeVisible();

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
      void viewport;
    } finally {
      await app.close().catch(() => undefined);
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('#248/#250/#251 扩展 promote（Web 蒸馏 + 录音状态 + 覆盖率）+ 无音频任务诚实转写', async () => {
    test.setTimeout(120_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v076-ext-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.diagnostics.receiver !== null &&
          snap.state.plugins.every((plugin) => plugin.state === 'active'),
        { timeoutMs: 25_000, label: 'v0.7.6 ext app ready' }
      );
      await setContentSize(app, 1440, 900);
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      const token = receiver.token;

      // 1) POST /api/capture 带 durationSeconds + 同步录音（data URL）→ 扩展音卡/录音
      const captureCard = await fetch(`${receiver.url}/api/capture?token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: LESSON_URL,
          title: LESSON,
          t: 12,
          durationSeconds: 300,
          audioDurationSeconds: 6,
          audioDataUrl: undefined,
          rect: {
            css: { width: 320, height: 180 },
            output: { width: 640, height: 360 },
            dpr: 2,
            scaleX: 2,
            scaleY: 2,
            scaleMismatch: false,
            clippedByScreenshot: false
          },
          image: PNG_DATA_URL,
          audio: makeWavDataUrl(),
          track: 'distill',
          autoDistill: true,
          source: 'extension-auto',
          transport: 'http-json',
          label: 'v076-ext-video-1'
        })
      });
      expect(captureCard.status).toBe(200);
      const captureBody = (await captureCard.json()) as {
        ok: boolean;
        cardId: string;
        anchor: string;
      };
      expect(captureBody.ok).toBe(true);

      // 2) 另一张“无音频任务”用的扩展卡（用于诚实转写校验）
      const silentCapture = await fetch(`${receiver.url}/api/capture?token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `${LESSON_URL}?p=2`,
          title: `${LESSON} · 第2讲`,
          t: 8,
          durationSeconds: 300,
          rect: {
            css: { width: 320, height: 180 },
            output: { width: 640, height: 360 },
            dpr: 2,
            scaleX: 2,
            scaleY: 2,
            scaleMismatch: false,
            clippedByScreenshot: false
          },
          image: PNG_DATA_URL,
          track: 'distill',
          autoDistill: true,
          source: 'extension-auto',
          transport: 'http-json',
          label: 'v076-ext-video-2'
        })
      });
      expect(silentCapture.status).toBe(200);
      const silentBody = (await silentCapture.json()) as { ok: boolean; cardId: string };
      expect(silentBody.ok).toBe(true);

      // 3) POST /api/tasks/promote { source:'extension', kind:'web_distill' }
      const promote = await fetch(`${receiver.url}/api/tasks/promote?token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'extension',
          kind: 'web_distill',
          day: DAY,
          course: LESSON,
          courseUrl: LESSON_URL,
          title: `${LESSON} · 扩展自动蒸馏`,
          audioDurationSeconds: 6,
          cardIds: [captureBody.cardId]
        })
      });
      expect(promote.status).toBe(200);
      const promoteBody = (await promote.json()) as {
        ok: boolean;
        task: { id: string; kind: string; source?: string; frameCount: number };
      };
      expect(promoteBody.ok).toBe(true);
      expect(promoteBody.task.kind).toBe('web_distill');
      expect(promoteBody.task.source).toBe('extension');
      const extTaskId = promoteBody.task.id;

      const promoteNoAudio = await fetch(`${receiver.url}/api/tasks/promote?token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'extension',
          kind: 'web_distill',
          day: DAY,
          course: LESSON,
          courseUrl: `${LESSON_URL}?p=2`,
          title: `${LESSON} · 第2讲 无音频任务`,
          audioDurationSeconds: 6,
          cardIds: [silentBody.cardId]
        })
      });
      expect(promoteNoAudio.status).toBe(200);
      const promoteNoAudioBody = (await promoteNoAudio.json()) as {
        ok: boolean;
        task: { id: string };
      };
      expect(promoteNoAudioBody.ok).toBe(true);
      const noAudioTaskId = promoteNoAudioBody.task.id;

      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.some((task) => task.id === extTaskId) &&
          snap.state.tasks.some((task) => task.id === noAudioTaskId),
        { timeoutMs: 15_000, label: 'extension tasks listed' }
      );

      // 任务队列展示 Web 蒸馏 + 录音状态
      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      const extRow = page
        .locator('.task-row')
        .filter({ has: page.locator('.task-title', { hasText: '扩展自动蒸馏' }) })
        .first();
      await expect(extRow).toBeVisible({ timeout: 10_000 });
      await expect(extRow).toContainText('Web 蒸馏');
      await expect(extRow).not.toContainText('手动摘录');
      await expect(extRow).toContainText('录音');
      await page.waitForTimeout(200);
      await captureShot(app, '05-distill-queue-web-distill-recording.png');

      // 打开素材观察 →「随堂笔记与覆盖率」展示总时长与覆盖信息
      await extRow.getByTestId('btn-inspect-task').click();
      const drawer = page.getByTestId('task-material-drawer');
      await expect(drawer).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('inspector-tab-note').click();
      await expect(page.getByTestId('coverage-visual-box')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('coverage-visual-box')).toContainText('总时长 5:00');
      await expect(page.getByTestId('coverage-visual-box')).toContainText('音频时间轴覆盖率');
      await expect(page.getByTestId('coverage-timeline-bar')).toBeVisible();
      await page.waitForTimeout(250);
      await captureShot(app, '04-distill-ext-coverage.png');

      // 无音频任务诚实转写：点击立即转写不应谎报「已完成离线批量 ASR 转写」
      await page.getByTestId('back-to-task-queue').click();
      await expect(page.getByTestId('tasks-module')).toHaveAttribute('data-active-view', 'queue');
      const noAudioRow = page
        .locator('.task-row')
        .filter({ has: page.locator('.task-title', { hasText: '无音频任务' }) })
        .first();
      await expect(noAudioRow).toBeVisible({ timeout: 10_000 });
      const noAudioInspect = noAudioRow.getByTestId('btn-inspect-task');
      await noAudioInspect.click();
      await expect(page.getByTestId('task-material-drawer')).toBeVisible({ timeout: 15_000 });
      const runAsr = page.getByTestId('inspector-run-asr');
      await expect(runAsr).toBeVisible({ timeout: 10_000 });
      await runAsr.click();
      const toast = page.getByTestId('toast').filter({ hasText: '未找到可转写的录音文件' });
      await expect(toast).toBeVisible({ timeout: 15_000 });
      const toastText = await toast.innerText();
      expect(toastText).not.toContain('已完成离线批量 ASR 转写');
      expect(toastText).toContain('未找到可转写的录音文件');
      await expect(
        page.getByTestId('toast').filter({ hasText: '已完成离线批量 ASR 转写' })
      ).toHaveCount(0);

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      await app.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
