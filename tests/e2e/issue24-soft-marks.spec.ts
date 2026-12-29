import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { StudyStore } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import { launchApp, waitForSnapshot } from './helpers';
import { seedStoreFromSample } from './packSeed';

const taskId = 'task_issue24_visual';
const day = '2026-12-24';
const url = 'http://127.0.0.1:55111/course.html';
const course = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';

test('gallery and lightbox soft marks preserve files and support undo', async ({}, testInfo) => {
  test.setTimeout(55_000);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue24-e2e-'));
  const root = path.join(tmpRoot, 'user-data');
  const vault = path.join(tmpRoot, 'vault');
  const configDir = path.join(tmpRoot, 'config');
  const screenshotOverride = process.env.ISSUE24_VERIFY_SCREENSHOT_DIR?.trim();
  const shots = screenshotOverride
    ? path.resolve(screenshotOverride)
    : testInfo.outputPath('screenshots');
  let app: ElectronApplication | undefined;
  let store: StudyStore | undefined;
  let tasks: TaskStore | undefined;
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(shots, { recursive: true });
    seedStoreFromSample(root);
    store = new StudyStore(path.join(root, 'store'));
    store.init();
    tasks = new TaskStore(store.dbPath);
    tasks.init();
    const ids = store
      .listAllWithMeta()
      .sort((a, b) => a.anchorSeconds - b.anchorSeconds)
      .map((card) => card.id);
    expect(ids).toHaveLength(3);
    tasks.createTask({
      id: taskId,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: '多帧任务',
      course,
      lesson: '12.2 二叉树的中序遍历',
      sourceUrl: url,
      day,
      progress: 100,
      frameCount: 3,
      segmentCount: 13
    });
    store.setUserFrameValues([
      { cardId: ids[0]!, value: 'useful' },
      { cardId: ids[1]!, value: 'unnecessary' }
    ]);
    tasks.close();
    tasks = undefined;
    store.close();
    store = undefined;
    const launched = await launchApp({
      userDataDir: root,
      vaultDir: vault,
      env: {
        STUDYDESK_NOW: '2026-12-25T10:00:00+08:00',
        STUDYDESK_CONFIG_DIR: configDir,
        STUDYDESK_CONFIG_PATH: path.join(configDir, 'config.yaml')
      }
    });
    app = launched.app;
    const page = launched.page;
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('index.html')
      );
      if (!win) throw new Error('window missing');
      win.setContentSize(1280, 900);
    });
    await waitForSnapshot(app, (snap) => snap.state.tasks.some((task) => task.id === taskId), {
      timeoutMs: 15000,
      label: 'task ready'
    });
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10000 });
    await page.getByText('多帧任务', { exact: true }).click({ timeout: 7000 });
    const grid = page.getByTestId('inspector-frame-grid');
    await expect(grid.locator('.material-frame-card')).toHaveCount(3);
    await expect(grid.locator('.frame-mark-label.useful')).toHaveText('有用');
    await expect(grid.locator('.frame-mark-label.unnecessary')).toHaveText('废');
    await expect(grid.locator('.is-unnecessary img')).toHaveCSS('opacity', '0.68');
    await expect(grid.locator('button[title="从素材中删除这张画面"]')).toHaveCount(3);
    await grid.locator('.material-frame-card').nth(0).locator('.material-frame-select-btn').click();
    await grid.locator('.material-frame-card').nth(2).locator('input[type=checkbox]').check();
    const toolbar = page.getByTestId('gallery-selection-toolbar');
    await toolbar.getByRole('button', { name: '标记', exact: true }).click();
    await expect(toolbar.getByRole('menuitem', { name: '标为废帧' })).toBeVisible();
    await page.screenshot({
      path: path.join(shots, '01-gallery-soft-marks-and-multiselect.png'),
      scale: 'css'
    });
    await toolbar.getByRole('menuitem', { name: '标为废帧' }).click();
    await expect(page.locator('.frame-mark-toast')).toContainText('已标为废帧 2 张');
    await expect(grid.locator('.frame-mark-label.unnecessary')).toHaveCount(3);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(grid.locator('.frame-mark-label.useful')).toHaveCount(1);
    await expect(grid.locator('.frame-mark-label.unnecessary')).toHaveCount(1);
    const afterUndo = await page.evaluate(
      (id) =>
        (
          window as unknown as {
            studydesk: {
              tasks: {
                inspect: (taskId: string) => Promise<{
                  frames: Array<{ userFrameValue: string | null }>;
                }>;
              };
            };
          }
        ).studydesk.tasks.inspect(id),
      taskId
    );
    expect(afterUndo.frames.map((frame) => frame.userFrameValue ?? null)).toEqual([
      'useful',
      'unnecessary',
      null
    ]);
    await toolbar.getByRole('button', { name: '退出多选' }).click();
    await grid.locator('.material-frame-thumb-btn').first().click();
    const lightbox = page.getByTestId('material-lightbox');
    await expect(lightbox).toBeVisible();
    await lightbox.getByRole('button', { name: '标记', exact: true }).click();
    await expect(lightbox.getByRole('menuitem', { name: /标为有用/ })).toContainText('✓');
    await page.screenshot({
      path: path.join(shots, '02-lightbox-mark-and-undo-toast.png'),
      scale: 'css'
    });
    await page.keyboard.press('Escape');
    await expect(lightbox.getByRole('menu')).toHaveCount(0);
    await expect(lightbox).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('lightbox-counter')).toContainText('2 / 3');
    await page.keyboard.press('ArrowRight');
    await lightbox.getByRole('button', { name: '标记', exact: true }).click();
    await expect(lightbox.getByRole('menuitem', { name: '清除标记' })).toBeDisabled();
  } finally {
    await app?.close().catch(() => {});
    tasks?.close();
    store?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
