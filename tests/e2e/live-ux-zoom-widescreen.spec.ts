import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  callTest,
  launchApp,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  type CourseServer,
  type TestSnapshot
} from './helpers';
import { seedStoreFromSample } from './packSeed';

const FIXED_NOW = '2026-12-24T22:50:00+08:00';
const SUBJECT = '数据结构';
const COURSE = '数据结构（第 3 版）';
const LESSON = '12.2 二叉树的中序遍历';
const PRESEEDED_NOTE_REL = `notes/${SUBJECT}/${COURSE}/${LESSON}-预习.md`;
const SCREENSHOT_NAMES = [
  '10-widescreen-16x9.png',
  '11-theater-and-zoom.png',
  '12-vault-reader.png',
  '13-pdf-zoom-compact.png'
] as const;
const DESKTOP_SIZE = { width: 1440, height: 900 };
let desktopSize = { ...DESKTOP_SIZE };

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;
let pdfPath: string;
let SCREENSHOT_DIR: string;
const capturedScreenshots: Array<{
  name: string;
  bytes: number;
  logicalWidth: number;
  logicalHeight: number;
  width: number;
  height: number;
  scaleFactor: number;
}> = [];

function createTwoPagePdf(targetPath: string): void {
  const script = [
    'import sys',
    'import fitz',
    'out_path = sys.argv[1]',
    'doc = fitz.open()',
    'page1 = doc.new_page(width=595, height=842)',
    'page1.draw_rect(fitz.Rect(0, 0, 595, 96), color=(0.12, 0.44, 0.36), fill=(0.12, 0.44, 0.36))',
    'page1.insert_textbox(fitz.Rect(48, 24, 547, 78), "数据结构 · 第 12 章", fontsize=24, fontname="china-s", color=(1, 1, 1))',
    'page1.insert_textbox(fitz.Rect(72, 150, 523, 420), "二叉树的中序遍历\\nBinary Tree Traversal in order\\n\\n左子树 → 根节点 → 右子树\\n先访问左子树，再访问根，最后访问右子树。", fontsize=20, fontname="china-s", lineheight=1.4)',
    'page2 = doc.new_page(width=595, height=842)',
    'page2.insert_textbox(fitz.Rect(72, 100, 523, 420), "第 2 页 · 递归与栈\\nRecursion and Stack\\n\\ninorder(root) = inorder(left) + root + inorder(right)", fontsize=20, fontname="china-s", lineheight=1.4)',
    'doc.save(out_path)',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, targetPath], {
    encoding: 'utf8',
    timeout: 20_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `failed to create PDF with python3 + fitz: ${result.error?.message ?? String(result.stderr).slice(0, 500)}`
    );
  }
  expect(fs.statSync(targetPath).size).toBeGreaterThan(1_000);
}

function listVaultFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string, relative: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else files.push(next);
    }
  };
  walk(root, '');
  return files.sort();
}

async function setWindowSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<TestSnapshot> {
  // macOS clamps visible windows to the display's work area, so keep the
  // requested width but cap the height to what the OS allows.
  const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize);
  const fittedWidth = Math.min(width, workArea.width);
  const fittedHeight = Math.min(height, workArea.height);
  const target =
    fittedWidth >= 320 && fittedHeight >= 320
      ? { width: fittedWidth, height: fittedHeight }
      : { width, height };
  if (width === DESKTOP_SIZE.width && height === DESKTOP_SIZE.height) desktopSize = target;
  await app.evaluate(({ BrowserWindow }, size) => {
    const windows = BrowserWindow.getAllWindows();
    const win =
      windows.find((item) => {
        const url = item.webContents.getURL();
        return url.includes('index.html') && !url.includes('module=');
      }) ?? windows[0];
    if (!win || win.isDestroyed()) throw new Error('main window missing');
    win.setContentSize(size.width, size.height);
  }, target);
  return waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === target.width &&
      snap.diagnostics.bounds.window[1] === target.height,
    { timeoutMs: 10_000, label: `window resized to ${target.width}x${target.height}` }
  );
}

function assertNonBlankPng(filePath: string, width: number, height: number): void {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  expect(png.width).toBe(width);
  expect(png.height).toBe(height);
  const colors = new Set<number>();
  const stepX = Math.max(1, Math.floor(png.width / 48));
  const stepY = Math.max(1, Math.floor(png.height / 36));
  for (let y = 0; y < png.height; y += stepY) {
    for (let x = 0; x < png.width; x += stepX) {
      const offset = (y * png.width + x) * 4;
      const rgb =
        ((png.data[offset] ?? 0) << 16) |
        ((png.data[offset + 1] ?? 0) << 8) |
        (png.data[offset + 2] ?? 0);
      colors.add(rgb);
    }
  }
  expect(colors.size).toBeGreaterThan(12);
}

async function capturePaperWindow(
  app: ElectronApplication,
  name: (typeof SCREENSHOT_NAMES)[number],
  width: number,
  height: number
): Promise<void> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  const scaleFactor = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor);
  const expectedWidth = Math.round(width * scaleFactor);
  const expectedHeight = Math.round(height * scaleFactor);
  expect(result.path).toBe(outPath);
  expect(result.bytes).toBeGreaterThan(10_000);
  expect(result.pixelWidth).toBe(expectedWidth);
  expect(result.pixelHeight).toBe(expectedHeight);
  assertNonBlankPng(outPath, expectedWidth, expectedHeight);
  capturedScreenshots.push({
    name,
    bytes: result.bytes,
    logicalWidth: width,
    logicalHeight: height,
    width: result.pixelWidth,
    height: result.pixelHeight,
    scaleFactor
  });
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

async function readZoomFactors(app: ElectronApplication): Promise<{ ui: number; course: number }> {
  return app.evaluate(({ BrowserWindow, webContents }) => {
    const windows = BrowserWindow.getAllWindows();
    const main =
      windows.find((win) => win.webContents.getURL().includes('index.html')) ?? windows[0];
    const all = webContents.getAllWebContents().map((item) => ({
      url: item.getURL(),
      zoom: item.getZoomFactor()
    }));
    const course = all.find((entry) => /^https?:\/\//.test(entry.url));
    return {
      ui: main && !main.webContents.isDestroyed() ? main.webContents.getZoomFactor() : Number.NaN,
      course: course ? course.zoom : Number.NaN
    };
  });
}

function courseInsideWindow(snap: TestSnapshot): boolean {
  const bounds = snap.diagnostics.bounds;
  if (!bounds) return false;
  const [windowWidth, windowHeight] = bounds.window;
  const course = bounds.course;
  return (
    course.width > 0 &&
    course.height > 0 &&
    course.x >= 0 &&
    course.y >= 0 &&
    course.x + course.width <= windowWidth &&
    course.y + course.height <= windowHeight
  );
}

function assertCourseInsideWindow(snap: TestSnapshot): void {
  const bounds = snap.diagnostics.bounds;
  if (!bounds) throw new Error('diagnostics bounds missing');
  const [windowWidth, windowHeight] = bounds.window;
  const course = bounds.course;
  expect(course.x).toBeGreaterThanOrEqual(0);
  expect(course.y).toBeGreaterThanOrEqual(0);
  expect(course.x + course.width).toBeLessThanOrEqual(windowWidth);
  expect(course.y + course.height).toBeLessThanOrEqual(windowHeight);
}

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-live-ux-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  pdfPath = path.join(tmpRoot, 'pdfs', 'inorder-handout.pdf');
  // Never overwrite the committed v0.4 evidence artifacts by default.
  SCREENSHOT_DIR = process.env.STUDYDESK_V04_EVIDENCE_DIR
    ? path.join(path.resolve(REPO_ROOT, process.env.STUDYDESK_V04_EVIDENCE_DIR), 'screenshots')
    : path.join(tmpRoot, 'screenshots');
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  createTwoPagePdf(pdfPath);

  seedStoreFromSample(userDataDir);

  // 1 篇 Vault 成品笔记（预习 Markdown），与 v0.4 交付示例同源。
  const notesVault = new NotesVault(vaultDir);
  notesVault.init();
  const body = fs.readFileSync(
    path.join(REPO_ROOT, 'tests', 'fixtures', 'notes', 'inorder-preview.md'),
    'utf8'
  );
  const written = notesVault.writeNote({
    subject: SUBJECT,
    course: COURSE,
    lesson: LESSON,
    kind: 'preview',
    body,
    organizedBy: 'QA 预置（成品笔记示例）',
    sourceMaterial: '2026-12-24 材料包（3 张采样卡）'
  });
  if (!written.ok) throw new Error(`pre-seeded note failed: ${written.error ?? 'unknown'}`);
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.4.1 缩放 / 宽屏 / 影院 / 阅读器真机 E2E', () => {
  test('上下宽屏 16:9、影院与网页/UI 缩放、Vault 阅读器、PDF 缩放与边栏收起、零崩溃', async () => {
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const initial = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.plugins.length === 7 &&
          snap.state.plugins.every((plugin) => plugin.state === 'active') &&
          snap.diagnostics.receiver !== null &&
          snap.cards.length === 3 &&
          snap.state.notes.length === 1 &&
          snap.state.playback.found &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 25_000, label: 'v0.4.1 app ready' }
      );
      expect(initial.diagnostics.crashReports).toEqual([]);

      const desktop = await setWindowSize(app, DESKTOP_SIZE.width, DESKTOP_SIZE.height);

      // 1) 上下宽屏 16:9：初始左右分栏 → 切到上下宽屏 → 16:9 贴合。
      await expect(page.locator('.split-workbench')).not.toHaveClass(/is-vertical/);
      await expect(page.getByTestId('toggle-split-orientation')).toHaveAttribute(
        'aria-label',
        '切换为上下宽屏'
      );
      const horizontal = desktop.diagnostics.bounds?.course;
      if (!horizontal) throw new Error('horizontal course bounds missing');
      expect(horizontal.width).toBeLessThan(900);

      await page.getByTestId('toggle-split-orientation').click();
      await expect(page.locator('.split-workbench')).toHaveClass(/is-vertical/);
      await expect(page.getByTestId('toggle-split-orientation')).toHaveAttribute(
        'aria-label',
        '切换为左右分栏'
      );
      await expect(page.getByTestId('btn-fit-16x9')).toBeVisible();
      await page.getByTestId('btn-fit-16x9').click();
      const wide = await waitForSnapshot(
        app,
        (snap) => {
          const bounds = snap.diagnostics.bounds;
          const course = bounds?.course;
          return (
            Boolean(bounds) &&
            Boolean(course) &&
            bounds?.courseVisible === true &&
            (course?.width ?? 0) > 900 &&
            (course?.width ?? 0) / (course?.height ?? 1) >= 1.4
          );
        },
        { timeoutMs: 10_000, label: 'vertical split 16:9 course bounds' }
      );
      const wideCourse = wide.diagnostics.bounds?.course;
      if (!wideCourse) throw new Error('wide course bounds missing');
      expect(wideCourse.width).toBeGreaterThan(horizontal.width);
      expect(wideCourse.width / wideCourse.height).toBeGreaterThanOrEqual(1.4);

      // 下方速记面板可见且无横向溢出。
      const notesPanel = page.getByTestId('notes-module');
      await expect(notesPanel).toBeVisible();
      await expect(notesPanel).toHaveClass(/is-bottom-dock/);
      const layout = await page.evaluate(() => {
        const notes = document.querySelector<HTMLElement>('[data-testid="notes-module"]');
        const video = document.querySelector<HTMLElement>('[data-testid="video-module"]');
        const notesRect = notes?.getBoundingClientRect();
        const videoRect = video?.getBoundingClientRect();
        return {
          viewportWidth: window.innerWidth,
          htmlScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth,
          notesClientWidth: notes?.clientWidth ?? 0,
          notesScrollWidth: notes?.scrollWidth ?? 0,
          notesTop: notesRect?.top ?? 0,
          videoBottom: videoRect?.bottom ?? 0
        };
      });
      expect(layout.htmlScrollWidth).toBeLessThanOrEqual(layout.viewportWidth);
      expect(layout.bodyScrollWidth).toBeLessThanOrEqual(layout.viewportWidth);
      expect(layout.notesScrollWidth).toBeLessThanOrEqual(layout.notesClientWidth);
      expect(layout.notesTop).toBeGreaterThanOrEqual(layout.videoBottom - 1);
      await page.waitForTimeout(450);
      await capturePaperWindow(
        app,
        '10-widescreen-16x9.png',
        desktopSize.width,
        desktopSize.height
      );

      // 2) 影院铺满 + 课程网页缩放（含状态同步）。
      await page.getByTestId('btn-video-theater').click();
      await waitForSnapshot(app, (snap) => snap.state.browserNav.theaterActive === true, {
        label: 'theater active'
      });
      // v0.5: course zoom controls are transient / inside the webops toolbar, not permanent TopBar chrome.
      await page.getByTestId('toggle-webops-bar').click();
      await expect(page.locator('.webops-bar')).toBeVisible();
      await page.locator('.webops-bar').getByRole('button', { name: '放大课程网页' }).click();
      await expect(page.getByTestId('course-zoom-controls')).toBeVisible();
      await expect
        .poll(async () => round2((await readZoomFactors(app)).course), { timeout: 10_000 })
        .toBe(1.1);
      const zoomedSnap = await waitForSnapshot(
        app,
        (snap) => (snap.state.browserNav.zoomFactor ?? 0) > 1.05,
        { label: 'browserNav.zoomFactor synced' }
      );
      const zoomedFactors = await readZoomFactors(app);
      expect(zoomedFactors.course).toBeGreaterThan(1.05);
      expect(zoomedSnap.state.browserNav.zoomFactor).toBeCloseTo(zoomedFactors.course, 2);
      await page.waitForTimeout(450);
      await capturePaperWindow(
        app,
        '11-theater-and-zoom.png',
        desktopSize.width,
        desktopSize.height
      );

      // 退出影院铺满，重置课程网页缩放回 1.0。
      await page.getByTestId('btn-video-theater').click();
      await waitForSnapshot(app, (snap) => snap.state.browserNav.theaterActive === false, {
        label: 'theater exited'
      });
      await page.getByTestId('course-zoom-controls').click();
      await expect
        .poll(async () => round2((await readZoomFactors(app)).course), { timeout: 10_000 })
        .toBe(1);
      await waitForSnapshot(app, (snap) => (snap.state.browserNav.zoomFactor ?? 0) === 1, {
        label: 'browserNav.zoomFactor reset'
      });
      await expect(page.getByTestId('course-zoom-controls')).toHaveCount(0);

      // UI 缩放：API 放大到 ~1.1，课程视图仍完全位于窗口内容区内，再复位。
      const adjusted = await page.evaluate(() =>
        window.studydesk.adjustZoom({ target: 'ui', action: 'in' })
      );
      expect(round2(adjusted.uiZoomFactor)).toBe(1.1);
      await expect
        .poll(async () => round2((await readZoomFactors(app)).ui), { timeout: 10_000 })
        .toBe(1.1);
      const uiZoomed = await waitForSnapshot(app, courseInsideWindow, {
        timeoutMs: 10_000,
        label: 'course bounds inside window at UI zoom 1.1'
      });
      const zoomedBounds = uiZoomed.diagnostics.bounds;
      if (!zoomedBounds) throw new Error('bounds missing during UI zoom');
      assertCourseInsideWindow(uiZoomed);
      expect(zoomedBounds.course.width).toBeGreaterThan(900);
      expect(round2(uiZoomed.state.uiZoomFactor ?? 0)).toBe(1.1);

      await page.evaluate(() => window.studydesk.adjustZoom({ target: 'ui', action: 'reset' }));
      await expect
        .poll(async () => round2((await readZoomFactors(app)).ui), { timeout: 10_000 })
        .toBe(1);
      await waitForSnapshot(app, courseInsideWindow, {
        label: 'course bounds inside window after UI zoom reset'
      });

      // 真实键盘 Meta+Equal / Meta+0（macOS Cmd+= / Cmd+0）。
      await page.getByTestId('tonight-count').click();
      await page.keyboard.press('Meta+Equal');
      await expect
        .poll(async () => round2((await readZoomFactors(app)).ui), { timeout: 10_000 })
        .toBe(1.1);
      const keyZoomed = await waitForSnapshot(app, courseInsideWindow, {
        timeoutMs: 10_000,
        label: 'course bounds inside window after Meta+Equal'
      });
      assertCourseInsideWindow(keyZoomed);
      expect(round2(keyZoomed.state.uiZoomFactor ?? 0)).toBe(1.1);
      await page.keyboard.press('Meta+0');
      await expect
        .poll(async () => round2((await readZoomFactors(app)).ui), { timeout: 10_000 })
        .toBe(1);
      await waitForSnapshot(app, courseInsideWindow, {
        label: 'course bounds inside window after Meta+0'
      });

      // 3) 成品笔记库内置 Markdown 阅读器。
      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible();
      await expect(page.locator('.vault-note-card')).toHaveCount(1);
      await page.locator('.vault-note-card').click();
      const reader = page.getByTestId('vault-reader');
      await expect(reader).toBeVisible();
      await expect(reader.locator('.vault-reader-title')).toContainText(
        '12.2 二叉树的中序遍历 · 预习'
      );
      await expect(reader.locator('.md-heading').first()).toContainText(
        '12.2 二叉树的中序遍历 · 预习'
      );
      await expect(reader).toContainText('定义与口诀');
      await expect(reader).toContainText('先遍历左子树，再访问根节点，最后遍历右子树');
      await expect(reader.locator('.md-code').first()).toContainText('inorder(root)');
      await page.waitForTimeout(350);
      await capturePaperWindow(app, '12-vault-reader.png', desktopSize.width, desktopSize.height);

      // 4) PDF 缩放 + 收起左侧文档栏。
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('vault-reader')).toHaveCount(0);
      const imported = await page.evaluate(
        (filePath) =>
          window.studydesk.pdf.importDocument({
            filePath,
            subject: '数据结构',
            title: '中序遍历讲义'
          }),
        pdfPath
      );
      expect(imported.ok).toBe(true);
      expect(imported.document?.kind).toBe('pdf');
      expect(imported.document?.pageCount).toBe(2);

      await page.getByTestId('nav-pdf').click();
      await expect(page.getByTestId('pdf-module')).toBeVisible();
      const pdfImage = page.locator('.pdf-page-frame img');
      await expect(pdfImage).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(() =>
          pdfImage.evaluate(
            (image) =>
              (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
          )
        )
        .toBe(true);
      await expect(page.locator('.page-counter')).toContainText('P.1 / 2');
      await expect(page.locator('.pdf-shelf')).toBeVisible();

      const pdfFrame = page.locator('.pdf-page-frame');
      const beforeBox = await pdfFrame.boundingBox();
      if (!beforeBox) throw new Error('PDF frame bounding box missing before zoom');
      await page.getByTestId('pdf-zoom-controls').getByRole('button', { name: '放大页面' }).click();
      await expect(
        page
          .getByTestId('pdf-zoom-controls')
          .locator('.zoom-reset-btn .stable-action-button__label')
      ).toHaveText('115%');
      await expect
        .poll(async () => (await pdfFrame.boundingBox())?.width ?? 0, { timeout: 10_000 })
        .toBeGreaterThan(beforeBox.width + 20);
      const zoomedBox = await pdfFrame.boundingBox();
      if (!zoomedBox) throw new Error('PDF frame bounding box missing after zoom');

      await page.getByRole('button', { name: '收起文档列表' }).click();
      await expect(page.locator('.pdf-shelf')).toHaveCount(0);
      await expect(page.locator('.pdf-layout')).toHaveClass(/no-left/);
      await expect
        .poll(async () => (await pdfFrame.boundingBox())?.width ?? 0, { timeout: 10_000 })
        .toBeGreaterThan(zoomedBox.width + 20);
      await page.locator('.pdf-reader-stage').evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.waitForTimeout(350);
      await capturePaperWindow(
        app,
        '13-pdf-zoom-compact.png',
        desktopSize.width,
        desktopSize.height
      );

      // 5) 全程零崩溃、零 pageerror，Vault 仅含预置成品笔记。
      const final = await snapshot(app);
      expect(final.diagnostics.crashReports).toEqual([]);
      expect(final.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(final.diagnostics.bounds?.courseVisible).toBe(false);
      expect(pageErrors).toEqual([]);
      expect(listVaultFiles(vaultDir)).toEqual([PRESEEDED_NOTE_REL]);
      expect(fs.existsSync(path.join(vaultDir, 'cards'))).toBe(false);
      expect(fs.existsSync(path.join(vaultDir, 'audio'))).toBe(false);
      expect(fs.existsSync(path.join(vaultDir, 'assets'))).toBe(false);
      expect(capturedScreenshots.map((item) => item.name).sort()).toEqual(
        [...SCREENSHOT_NAMES].sort()
      );
      for (const shot of capturedScreenshots) {
        expect(fs.existsSync(path.join(SCREENSHOT_DIR, shot.name))).toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});
