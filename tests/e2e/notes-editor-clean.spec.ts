import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  callTest,
  closeSourceEditor,
  launchApp,
  openSourceEditor,
  REPO_ROOT,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type CourseServer
} from './helpers';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'notes-settings', 'screenshots');
const FIXED_NOW = '2026-12-27T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const HINT = '随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）';

process.env.NO_PROXY = NO_PROXY_VALUE;

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

function makePngDataUrl(): string {
  const png = new PNG({ width: 48, height: 32 });
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      const offset = (y * png.width + x) * 4;
      png.data[offset] = (x * 5 + 30) % 255;
      png.data[offset + 1] = (y * 7 + 90) % 255;
      png.data[offset + 2] = ((x + y) * 3 + 120) % 255;
      png.data[offset + 3] = 255;
    }
  }
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`;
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
    { timeoutMs: 10_000, label: `window resized to ${width}x${height}` }
  );
}

async function captureShot(
  app: ElectronApplication,
  name: string,
  minWidth: number,
  minHeight: number
): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  expect(result.bytes).toBeGreaterThan(10_000);
  const png = PNG.sync.read(fs.readFileSync(outPath));
  expect(png.width).toBe(result.pixelWidth);
  expect(png.height).toBe(result.pixelHeight);
  expect(png.width).toBeGreaterThanOrEqual(minWidth);
  expect(png.height).toBeGreaterThanOrEqual(minHeight);
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
}

async function activeEditorStyles(page: Page): Promise<{
  backgroundColor: string;
  boxShadow: string;
  borderTopWidth: string;
  inputOutlineStyle: string;
  caretColor: string;
  activeTestId: string | null;
}> {
  return page.getByTestId('live-md-active-block').evaluate((block) => {
    const blockStyle = getComputedStyle(block);
    const input = block.querySelector<HTMLTextAreaElement>('textarea');
    const inputStyle = input ? getComputedStyle(input) : null;
    const active = document.activeElement;
    return {
      backgroundColor: blockStyle.backgroundColor,
      boxShadow: blockStyle.boxShadow,
      borderTopWidth: blockStyle.borderTopWidth,
      inputOutlineStyle: inputStyle?.outlineStyle ?? '',
      caretColor: inputStyle?.caretColor ?? '',
      activeTestId: active?.getAttribute('data-testid') ?? null
    };
  });
}

function expectNoGreenActiveBlock(styles: Awaited<ReturnType<typeof activeEditorStyles>>): void {
  expect(styles.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(styles.boxShadow).toBe('none');
  expect(styles.borderTopWidth).toBe('0px');
  expect(styles.inputOutlineStyle).toBe('none');
  expect(styles.caretColor).not.toBe('');
  expect(styles.activeTestId).toBe('lesson-markdown-input');
}

beforeAll(async () => {
  courseServer = await startCourseServer({ muted: true });
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-notes-clean-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('随堂笔记编辑块去绿框与空白极简提示', () => {
  test('仅整篇空白显示单行提示，有内容后空行不再提示，清空恢复，且保留 Live Preview / 输入法 / 图片回跳', async () => {
    test.setTimeout(55_000);
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found && snap.state.plugins.every((p) => p.state === 'active'),
        { timeoutMs: 20_000, label: 'workbench ready' }
      );
      await page.getByTestId('notes-module').waitFor({ state: 'visible', timeout: 10_000 });
      await setContentSize(app, 1440, 900);

      const notebook = page.getByTestId('lesson-markdown-notebook');
      const placeholder = page.getByTestId('live-md-empty-placeholder');
      await expect(placeholder).toHaveCount(1);
      await expect(placeholder).toHaveText(HINT);
      await expect(notebook).not.toContainText('# 本课要点');
      await expect(notebook).not.toContainText('后台蒸馏');
      await expect(page.locator('.md-notebook-foot')).toHaveText('按课自动隔离');
      await captureShot(app, 'notes-01-blank-wide.png', 1440, 900);

      // 进入编辑块：无绿框/底色，光标仍在 textarea 中。
      await placeholder.click();
      const mdInput = page.getByTestId('lesson-markdown-input');
      await expect(mdInput).toBeVisible();
      await expect(mdInput).toBeFocused();
      expectNoGreenActiveBlock(await activeEditorStyles(page));

      await mdInput.fill('第一段随堂笔记');
      await expect(mdInput).toHaveValue('第一段随堂笔记');
      await expect(placeholder).toHaveCount(0);
      await captureShot(app, 'notes-02-active-no-green-wide.png', 1440, 900);

      // 有字后换行到空行：空行永不再出现提示。
      await mdInput.press('Enter');
      await expect(page.getByTestId('lesson-markdown-input')).toHaveValue('');
      await expect(page.getByTestId('lesson-markdown-input')).not.toHaveAttribute(
        'placeholder',
        HINT
      );
      expect(
        await page.getByTestId('lesson-markdown-input').getAttribute('placeholder')
      ).toBeNull();
      await expect(placeholder).toHaveCount(0);

      // 失焦后仍是 Live Preview 渲染块。
      await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
      await expect(page.locator('.live-md-blocks .live-md-paragraph')).toContainText(
        '第一段随堂笔记'
      );
      await expect(placeholder).toHaveCount(0);

      // 有图片后空行同样不提示，图片仍可回跳到对应时刻。
      const imageMarkdown = `第一段随堂笔记\n\n![0:04 随堂图](${makePngDataUrl()})\n\n`;
      const source = await openSourceEditor(page);
      await source.fill(imageMarkdown);
      await closeSourceEditor(page);
      await expect(page.getByTestId('live-md-data-image')).toBeVisible({ timeout: 10_000 });
      await expect(placeholder).toHaveCount(0);
      await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
      const trailingInput = page.getByTestId('lesson-markdown-input');
      await expect(trailingInput).toHaveValue('');
      expect(await trailingInput.getAttribute('placeholder')).toBeNull();
      await expect(placeholder).toHaveCount(0);
      await trailingInput.press('Escape');

      await callTest(app, 'seek', 20);
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime >= 20, {
        timeoutMs: 10_000,
        label: 'seeked before image jump'
      });
      await page.getByTestId('live-md-data-image-btn').click();
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime < 10, {
        timeoutMs: 10_000,
        label: 'image jump returned to 0:04'
      });

      // 清空整篇后恢复单行提示。
      const clearSource = await openSourceEditor(page);
      await clearSource.fill('');
      await closeSourceEditor(page);
      await expect(page.getByTestId('live-md-empty-placeholder')).toHaveCount(1);
      await expect(page.getByTestId('live-md-empty-placeholder')).toHaveText(HINT);

      // 窄窗下同样单行提示、无绿框，编辑清空后也能恢复。
      await setContentSize(app, 900, 640);
      await expect(page.getByTestId('live-md-empty-placeholder')).toBeVisible();
      const placeholderBox = await page.getByTestId('live-md-empty-placeholder').boundingBox();
      expect(placeholderBox).not.toBeNull();
      expect(placeholderBox?.width ?? 0).toBeGreaterThan(100);
      await captureShot(app, 'notes-03-blank-narrow.png', 900, 640);

      await page.getByTestId('live-md-empty-placeholder').click();
      await page.getByTestId('lesson-markdown-input').fill('窄窗随记');
      expectNoGreenActiveBlock(await activeEditorStyles(page));
      await captureShot(app, 'notes-04-active-no-green-narrow.png', 900, 640);
      await page.getByTestId('lesson-markdown-input').fill('');
      await expect(page.getByTestId('lesson-markdown-input')).toHaveAttribute('placeholder', HINT);
      await page.getByTestId('lesson-markdown-input').press('Escape');
      await expect(page.getByTestId('live-md-empty-placeholder')).toHaveCount(1);
      await expect(page.getByTestId('live-md-empty-placeholder')).toHaveText(HINT);

      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
