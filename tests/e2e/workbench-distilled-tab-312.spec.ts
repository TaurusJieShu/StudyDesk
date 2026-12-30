import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { StudyStore } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import {
  callTest,
  closeSourceEditor,
  launchApp,
  openSourceEditor,
  REPO_ROOT,
  startCourseServer,
  waitForSnapshot,
  type CourseServer
} from './helpers';

const OUT_DIR =
  process.env.STUDYDESK_UI_VERIFY_312_DIR ??
  path.join(
    os.homedir(),
    'Library',
    'Application Support',
    'orca',
    'agy-sessions',
    '1525683710f556bf8bfbceaa6481e5fc',
    'brain',
    '8e07d60a-49cf-4f83-b209-d351b636ce37',
    'scratch',
    'ui-verify-312'
  );
const FIXED_NOW = '2026-12-30T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const TASK_ID = 'task-312-distilled';
const PACK_ID = 'pack312distilled0000000000000000';
const NOTE_REL = 'notes/数据结构/二叉树基础/第1讲-中序遍历-成品.md';

process.env.NO_PROXY = NO_PROXY_VALUE;

function buildNoteMarkdown(): string {
  return [
    '---',
    'studydesk: note',
    'kind: 成品',
    'subject: 数据结构',
    'course: 二叉树基础',
    'lesson: 第1讲-中序遍历-成品',
    'organized_by: agent',
    'organized_at: 2026-12-30T02:00:00.000+08:00',
    'source_material: 二叉树基础 · 第1讲 · VPM 素材包',
    'distill_task_id: ' + TASK_ID,
    'distill_pack_id: ' + PACK_ID,
    '---',
    '',
    '# 二叉树中序遍历 · 成品精读',
    '',
    '本节把 **中序遍历** 的访问顺序、递归不变量与迭代实现收成一篇可对照视频精读的成品。',
    '',
    '## 一、访问顺序',
    '',
    '- 访问顺序固定为：**左子树 → 根节点 → 右子树**。',
    '- 先读 [0:08] 的板书，再对照 [t=0:24] 的代码展开。',
    '- 递推不变量：进入任一子树时，父节点尚未输出，左链优先。',
    '',
    '## 二、迭代写法',
    '',
    '```ts',
    'const stack: TreeNode[] = [];',
    'let node: TreeNode | null = root;',
    'while (node || stack.length) {',
    '  while (node) { stack.push(node); node = node.left; }',
    '  node = stack.pop()!;',
    '  visit(node);',
    '  node = node.right;',
    '}',
    '```',
    '',
    '## 三、复杂度与易错点',
    '',
    '| 维度 | 结论 |',
    '| --- | --- |',
    '| 时间 | 每个节点恰访问一次：O(n) |',
    '| 空间 | 栈深取决于树高：O(h) |',
    '',
    '易错点在 [1:12]：右子树入栈前必须先把左链全部压入。',
    '',
    '> 观察：递归与迭代的中序结果完全一致；差别只在显式栈。',
    '',
    '![0:24 中序遍历示意图](assets/concept-4.png)',
    '',
    '![算法步骤附图](assets/concept-4.png)',
    '',
    '## 四、公式核验',
    '',
    '$$T(n)=T(k)+T(n-1-k)+O(1)$$',
    '',
    '其中 $k$ 为左子树节点数。',
    '',
    '[2:05] 处老师用一棵三节点树复述了全过程。',
    ''
  ].join('\n');
}

function seedVault(vaultDir: string): void {
  const noteAbs = path.join(vaultDir, ...NOTE_REL.split('/'));
  fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
  fs.writeFileSync(noteAbs, buildNoteMarkdown(), 'utf8');
  const assetDir = path.join(vaultDir, 'notes', '数据结构', '二叉树基础', 'assets');
  fs.mkdirSync(assetDir, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tests', 'fixtures', 'single-distill', 'concept-4.png'),
    path.join(assetDir, 'concept-4.png')
  );
}

async function seedDeskRows(
  userDataDir: string,
  vaultDir: string,
  lessonUrl: string
): Promise<void> {
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const desk = new StudyDeskHomeService({
    dbPath: path.join(userDataDir, 'store', 'studydesk.db'),
    vaultRoot: vaultDir,
    now: () => new Date(FIXED_NOW),
    backfillOnInit: false
  });
  desk.init();
  try {
    const task = tasks.createTask({
      id: TASK_ID,
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: PACK_ID,
      title: '二叉树基础 · 第1讲 · 中序遍历',
      subject: '数据结构',
      course: '二叉树基础',
      lesson: '第1讲-中序遍历',
      sourceUrl: lessonUrl,
      day: '2026-12-30'
    });
    const added = await desk.addBatch({
      entries: [{ kind: 'web_video', url: lessonUrl, title: '二叉树基础 · 第1讲' }]
    });
    const itemId = added.ok ? added.details.find((entry) => entry.itemId)?.itemId : null;
    expect(added.ok, added.ok ? undefined : added.error).toBe(true);
    expect(itemId).toBeTruthy();
    tasks.recordPublishedDistillNote({
      taskId: task.id,
      noteRelPath: NOTE_REL,
      packId: PACK_ID
    });
    const snapshot = desk.getSnapshot();
    const linked = snapshot.items.find((item) => item.id === itemId);
    expect(linked?.taskId).toBe(TASK_ID);
  } finally {
    desk.close();
    tasks.close();
    store.close();
  }
}

async function screenshot(
  app: ElectronApplication,
  name: string
): Promise<{ width: number; height: number }> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  expect(result.bytes).toBeGreaterThan(15_000);
  expect(result.pixelWidth).toBe(1280);
  expect(result.pixelHeight).toBe(900);
  return { width: result.pixelWidth, height: result.pixelHeight };
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const windows = BrowserWindow.getAllWindows();
      const win =
        windows.find((item) => item.webContents.getURL().includes('index.html')) ?? windows[0];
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

test('312 · 成品默认页 / 瘦身伴看与真实截图', async () => {
  test.setTimeout(240_000);
  const courseServer: CourseServer = await startCourseServer();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-312-'));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(vaultDir, { recursive: true });
  const lessonUrl = `${courseServer.url}?p=1`;
  await seedDeskRows(userDataDir, vaultDir, lessonUrl);
  seedVault(vaultDir);
  const { app, page } = await launchApp({
    vaultDir,
    userDataDir,
    courseUrl: lessonUrl,
    electronArgs: ['--force-device-scale-factor=1'],
    env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await waitForSnapshot(
      app,
      (snap) => snap.diagnostics.receiver !== null && snap.state.plugins.length > 0,
      { timeoutMs: 30_000, label: '312 app ready' }
    );
    await setContentSize(app, 1280, 900);
    await page.getByTestId('nav-workbench').click();
    await expect(page.getByTestId('notes-module')).toBeVisible();
    const addressInput = page.locator('.browser-address-input');
    await addressInput.fill(lessonUrl);
    await addressInput.press('Enter');
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.course.url === lessonUrl &&
        snap.state.playback.found &&
        snap.state.playback.currentTime > 0.5,
      { timeoutMs: 30_000, label: '312 lesson loaded' }
    );
    await page.evaluate(() => {
      window.localStorage.setItem(
        'studydesk.courseSplitRatios',
        JSON.stringify({ horizontal: 0.66, vertical: 0.58 })
      );
    });
    await page.reload();
    await waitForSnapshot(app, (snap) => snap.state.plugins.length > 0, {
      timeoutMs: 30_000,
      label: '312 reload ready'
    });
    await setContentSize(app, 1280, 900);
    await page.getByTestId('nav-workbench').click();
    await expect(page.getByTestId('notes-module')).toBeVisible();
    await waitForSnapshot(
      app,
      (snap) => snap.state.playback.found && snap.state.playback.currentTime > 0.5,
      { timeoutMs: 30_000, label: '312 playback after reload' }
    );
    await expect(page.getByTestId('notes-mode-distilled')).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: 20_000 }
    );
    await expect(page.getByTestId('notes-mode-notes')).toHaveText('伴看');
    await expect(page.getByTestId('notes-mode-distilled')).toHaveText('成品');
    await expect(page.getByTestId('notes-mode-cards')).toHaveText('摘录');
    await expect(page.getByTestId('distilled-tab-dot')).toBeVisible();
    await expect(page.getByTestId('distilled-reader')).toBeVisible();
    await expect(page.getByTestId('distilled-note-title')).toContainText('成品精读');
    await expect(page.getByTestId('distilled-note-scroll')).toContainText('访问顺序');
    await expect(page.getByTestId('distilled-note-scroll').locator('.md-time-anchor')).toHaveCount(
      4
    );
    await expect(
      page.getByTestId('distilled-note-scroll').locator('[data-testid="md-inline-data-image-btn"]')
    ).toHaveCount(1);
    await page
      .getByTestId('distilled-note-scroll')
      .locator('[data-testid="md-inline-figure-preview"]')
      .click();
    await expect(page.getByTestId('distilled-image-lightbox')).toBeVisible();
    await page.locator('.notes-image-lightbox-close').click();
    await expect(page.getByTestId('distilled-image-lightbox')).toHaveCount(0);
    await page.getByTestId('distilled-note-scroll').locator('.md-time-anchor').nth(1).click();
    await waitForSnapshot(
      app,
      (snap) => snap.state.playback.currentTime >= 24 && snap.state.playback.currentTime < 30,
      { timeoutMs: 10_000, label: 'distilled t=0:24 anchor seeked' }
    );
    // Anchor clicks toast in the main window; let it fade and park the pointer
    // away from the bottom status row so the evidence shows the real layout.
    await page.waitForTimeout(5_000);
    await page.mouse.move(700, 120);
    await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
    const toolbar = page.locator('.notes-topbar');
    const tabsBox = await page.locator('.notes-tabs').boundingBox();
    const actionsBox = await toolbar.locator('.toolbar-actions').boundingBox();
    const toolbarContentWidth = (tabsBox?.width ?? 0) + (actionsBox?.width ?? 0);
    expect(toolbarContentWidth).toBeLessThanOrEqual(260);
    expect(toolbarContentWidth).toBeGreaterThan(160);
    const notePanelBox = await page.getByTestId('notes-module').boundingBox();
    expect(notePanelBox?.width ?? 0).toBeGreaterThanOrEqual(345);
    expect(notePanelBox?.width ?? 0).toBeLessThanOrEqual(375);
    const splitContainerBox = await page.locator('.split-workbench').boundingBox();
    expect(notePanelBox?.width ?? 0).toBeLessThanOrEqual(
      Math.max(375, (splitContainerBox?.width ?? 0) * 0.35)
    );
    const toolbarBox = await toolbar.boundingBox();
    expect(toolbarBox?.height ?? 0).toBeLessThanOrEqual(38);
    const icons = toolbar.locator('.notes-icon-action');
    await expect(icons).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      const box = await icons.nth(index).boundingBox();
      expect(Math.round(box?.width ?? 0)).toBe(28);
      expect(Math.round(box?.height ?? 0)).toBe(28);
    }
    await expect(toolbar).not.toContainText('框选');
    await page.waitForTimeout(300);
    await screenshot(app, '01-workbench-distilled-tab.png');

    // Manual tab choice is respected for this lesson.
    await page.getByTestId('notes-mode-notes').click();
    await expect(page.getByTestId('notes-mode-notes')).toHaveAttribute('aria-selected', 'true');
    await page.waitForTimeout(800);
    await page.mouse.move(700, 120);
    await expect(page.getByTestId('notes-mode-notes')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('notes-companion-subbar')).toBeVisible();
    await expect(page.getByTestId('notes-companion-subbar')).not.toContainText('历史笔记');
    await expect(page.getByTestId('notes-companion-subbar')).not.toContainText('存入 Vault');
    await expect(page.getByTestId('notes-companion-subbar').locator('button')).toHaveCount(3);
    const source = await openSourceEditor(page);
    await source.fill('# 伴看草稿 · 第1讲\n\n- 课堂上自己记的一句：左链先走到底。');
    await expect(page.getByTestId('btn-save-md-vault')).toBeVisible();
    await closeSourceEditor(page);
    await expect(page.locator('.md-notebook-foot')).toContainText('存入 Vault');
    await page.mouse.move(700, 120);
    await page.waitForTimeout(1_500);
    await expect(page.getByTestId('notes-companion-subbar').locator('button')).toHaveCount(3);
    const subbar = await page.getByTestId('notes-companion-subbar').boundingBox();
    expect(subbar?.height ?? 0).toBeLessThanOrEqual(32);
    const panelOverflow = await page.getByTestId('notes-module').evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth
    }));
    expect(panelOverflow.scrollWidth).toBeLessThanOrEqual(panelOverflow.clientWidth + 1);
    await page.waitForTimeout(300);
    await screenshot(app, '02-workbench-companion-slim.png');

    // Bottom-dock split (伴看 below the video) shares the same 360px width rule.
    await page.getByTestId('toggle-split-orientation').click();
    await expect(page.getByTestId('notes-module')).toHaveClass(/is-bottom-dock/);
    const dockPanelBox = await page.getByTestId('notes-module').boundingBox();
    expect(dockPanelBox?.width ?? 0).toBeGreaterThanOrEqual(800);
    await expect(page.getByTestId('notes-companion-subbar')).toBeVisible();
    const dockSubbar = await page.getByTestId('notes-companion-subbar').boundingBox();
    expect(dockSubbar?.height ?? 0).toBeLessThanOrEqual(32);
    const dockOverflow = await page.getByTestId('notes-module').evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth
    }));
    expect(dockOverflow.scrollWidth).toBeLessThanOrEqual(dockOverflow.clientWidth + 1);
    await page.getByTestId('toggle-split-orientation').click();
    await expect(page.getByTestId('notes-module')).not.toHaveClass(/is-bottom-dock/);

    // ---- Lesson without a matched finished note stays on 伴看, then allows
    // selecting any library note for comparison and reloading it from disk. ----
    const lesson2Url = `${courseServer.url}?p=2`;
    await addressInput.fill(lesson2Url);
    await addressInput.press('Enter');
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.course.url === lesson2Url &&
        snap.state.playback.found &&
        snap.state.playback.currentTime > 0.5,
      { timeoutMs: 30_000, label: '312 lesson2 loaded' }
    );
    await page.waitForTimeout(1_500);
    await expect(page.getByTestId('notes-mode-notes')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('distilled-tab-dot')).toHaveCount(0);
    await page.getByTestId('notes-mode-distilled').click();
    await expect(page.getByTestId('distilled-empty')).toBeVisible();
    await expect(page.getByTestId('distilled-empty')).toContainText('尚无本课成品笔记');
    await page.getByTestId('distilled-pick-library').click();
    const picker = page.getByTestId('distilled-library-picker');
    await expect(picker).toBeVisible();
    await picker.getByRole('button', { name: /成品精读/ }).click();
    await expect(page.getByTestId('distilled-library-picker')).toHaveCount(0);
    await expect(page.getByTestId('distilled-note-title')).toContainText('成品精读');
    await expect(page.getByTestId('distilled-note-scroll')).toContainText('访问顺序');
    const noteAbs = path.join(vaultDir, ...NOTE_REL.split('/'));
    fs.appendFileSync(noteAbs, '\n\n追加刷新验证 READ_REFRESH_312\n', 'utf8');
    await page.getByTestId('distilled-note-refresh').click();
    await expect(page.getByTestId('distilled-note-scroll')).toContainText(
      '追加刷新验证 READ_REFRESH_312',
      { timeout: 10_000 }
    );

    const state = await waitForSnapshot(app, () => true, { label: 'app still alive' });
    expect(state.diagnostics.crashReports).toEqual([]);
    expect(
      errors.filter((message) => /distilled|NotesPanel|Maximum update depth/i.test(message))
    ).toEqual([]);
  } finally {
    await app.close();
    await courseServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
