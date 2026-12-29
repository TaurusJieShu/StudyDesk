import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { StudyStore } from '../../src/entities/store/studyStore';
import { launchApp, snapshot, waitForSnapshot, windowVisibility } from './helpers';

const SHOTS = '/tmp/studydesk-home-desk-screenshots';
const FIXED_NOW = '2026-12-28T10:00:00+08:00';
const DISTILLED_URL = 'https://www.bilibili.com/video/BV1DeskDone1';
const WAITING_URL = 'https://www.bilibili.com/video/BV1DeskWait1';

interface SeedResult {
  linearProjectId: string;
  probabilityProjectId: string;
  distilledUrl: string;
}

function assertScreenshot(outPath: string): { width: number; height: number; bytes: number } {
  const bytes = fs.statSync(outPath).size;
  expect(bytes).toBeGreaterThan(10_000);
  const png = PNG.sync.read(fs.readFileSync(outPath));
  expect(png.width).toBe(2880);
  expect(png.height).toBe(1800);
  const colors = new Set<number>();
  const stepX = Math.max(1, Math.floor(png.width / 48));
  const stepY = Math.max(1, Math.floor(png.height / 36));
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
  expect(colors.size).toBeGreaterThan(16);
  return { width: png.width, height: png.height, bytes };
}

function writeFinishedNote(vaultDir: string, relPath: string, taskId: string, packId: string) {
  const abs = path.join(vaultDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(
    abs,
    [
      '---',
      'studydesk: "note"',
      'kind: "笔记"',
      'subject: "数学"',
      'course: "概率论"',
      'lesson: "第 3 讲 · 条件概率"',
      `distill_task_id: ${JSON.stringify(taskId)}`,
      `distill_pack_id: ${JSON.stringify(packId)}`,
      '---',
      '',
      '# 条件概率与贝叶斯公式',
      '',
      '先验概率 × 似然 → 后验概率。',
      ''
    ].join('\n'),
    'utf8'
  );
  return relPath;
}

async function seedDesk(
  userDataDir: string,
  vaultDir: string,
  sourceDir: string
): Promise<SeedResult> {
  fs.mkdirSync(vaultDir, { recursive: true });
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const desk = new StudyDeskHomeService({
    dbPath: store.dbPath,
    vaultRoot: vaultDir,
    now: () => new Date(FIXED_NOW)
  });
  desk.init();
  try {
    const linear = desk.saveProject({
      name: '线性代数',
      goal: '把特征值、对角化与二次型串成一条线',
      color: 0,
      startDate: '2026-12-20',
      targetDate: '2027-01-10'
    });
    if (!linear.ok) throw new Error(linear.error);
    const probability = desk.saveProject({
      name: '概率论',
      goal: '完成条件概率与贝叶斯推断',
      color: 1,
      startDate: '2026-12-24',
      targetDate: '2027-01-18'
    });
    if (!probability.ok) throw new Error(probability.error);

    const doneTask = tasks.createTask({
      id: 'task_desk_distilled',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_desk_distilled',
      title: '条件概率与贝叶斯公式',
      subject: '数学',
      course: '概率论',
      lesson: '第 3 讲 · 条件概率',
      sourceUrl: DISTILLED_URL,
      day: '2026-12-28'
    });
    const distilledAdded = await desk.addBatch({
      entries: [
        {
          kind: 'web_video',
          url: DISTILLED_URL,
          title: '条件概率与贝叶斯公式'
        }
      ],
      projectId: probability.project.id
    });
    if (distilledAdded.linkedExisting !== 1) {
      throw new Error(`distilled web item seed failed: ${JSON.stringify(distilledAdded)}`);
    }
    const noteRel = writeFinishedNote(
      vaultDir,
      'notes/数学/概率论/条件概率与贝叶斯公式.md',
      doneTask.id,
      'pack_desk_distilled'
    );
    tasks.recordPublishedDistillNote({
      taskId: doneTask.id,
      noteRelPath: noteRel,
      packId: 'pack_desk_distilled'
    });
    tasks.updateTask({ id: doneTask.id, status: 'distilled' });

    const localPath = path.join(sourceDir, 'cnn-intro.mp4');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(localPath, Buffer.alloc(64 * 1024, 7));
    const token = desk.issueLocalPickToken('seed', [localPath]);
    if (!token) throw new Error('failed to issue local pick token');
    const localAdded = await desk.addBatch(
      {
        entries: [
          {
            kind: 'local_video',
            localPickToken: token,
            title: '卷积神经网络导论'
          }
        ],
        projectId: probability.project.id
      },
      'seed'
    );
    if (localAdded.added !== 1) {
      throw new Error(`local video seed failed: ${JSON.stringify(localAdded)}`);
    }
    await desk.addBatch({
      entries: [{ kind: 'todo', text: '推导贝叶斯后验公式' }],
      projectId: probability.project.id
    });

    const waiting = await desk.addBatch({
      entries: [
        {
          kind: 'web_video',
          url: WAITING_URL,
          title: '特征值分解与对角化'
        }
      ],
      projectId: linear.project.id
    });
    if (waiting.added !== 1) {
      throw new Error(`waiting web video seed failed: ${JSON.stringify(waiting)}`);
    }
    await desk.addBatch({
      entries: [{ kind: 'todo', text: '整理特征值与特征向量' }],
      projectId: linear.project.id
    });
    const doneTodo = await desk.addBatch({
      entries: [{ kind: 'todo', text: '复习行列式与矩阵' }],
      projectId: linear.project.id
    });
    const doneTodoId = doneTodo.details[0]?.itemId;
    if (!doneTodoId) throw new Error('done todo seed failed');
    const updatedTodo = desk.updateItem({ id: doneTodoId, todoDone: true });
    if (!updatedTodo.ok) throw new Error(updatedTodo.error);

    return {
      linearProjectId: linear.project.id,
      probabilityProjectId: probability.project.id,
      distilledUrl: DISTILLED_URL
    };
  } finally {
    desk.close();
    tasks.close();
    store.close();
  }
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

test('研习案头 · 静默实机 2880×1800 截图（总览 / 防重反馈 / 项目过滤）', async () => {
  test.setTimeout(60_000);
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-home-desk-e2e-'));
  const homeDir = path.join(tmpRoot, 'home');
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const sourceDir = path.join(tmpRoot, 'sources');
  const desktopLog = path.join(tmpRoot, 'desktop-intents.log');
  for (const dir of [homeDir, vaultDir, userDataDir, sourceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const seeded = await seedDesk(userDataDir, vaultDir, sourceDir);

  let app: ElectronApplication | null = null;
  const pageErrors: string[] = [];
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        STUDYDESK_CONFIG_DIR: path.join(tmpRoot, 'config'),
        STUDYDESK_E2E_ALLOW_AUDIO: '0',
        STUDYDESK_NOW: FIXED_NOW,
        STUDYDESK_E2E_DESKTOP_LOG: desktopLog,
        NO_PROXY: '127.0.0.1,localhost'
      }
    });
    app = launched.app;
    const page = launched.page;
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await expect(page.getByTestId('studydesk-home')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('desk-page-title')).toHaveText('研习案头');
    await expect(page.getByTestId('desk-item-list')).toBeVisible({ timeout: 20_000 });
    await setContentSize(app, 1440, 900);

    // 01 · 64:36 双栏总览：网页视频 / 本地视频 / Todo + 日期区间项目进度
    await page.locator('[data-testid="desk-filters"] button').filter({ hasText: '全部' }).click();
    const groups = page.locator('.sdh-group-head');
    await expect(groups).toHaveCount(2);
    await groups.filter({ hasText: '线性代数' }).click();
    await groups.filter({ hasText: '概率论' }).click();
    await expect(page.getByText('特征值分解与对角化').first()).toBeVisible();
    await expect(page.getByText('卷积神经网络导论').first()).toBeVisible();
    await expect(page.getByText('整理特征值与特征向量').first()).toBeVisible();
    await expect(page.getByText('条件概率与贝叶斯公式').first()).toBeVisible();
    await expect(page.locator('.sdh-progress[data-sdh-progress-mode="calendar"]')).toHaveCount(2);
    await page.screenshot({
      path: path.join(SHOTS, '01-home-desk-overview.png'),
      scale: 'device'
    });
    assertScreenshot(path.join(SHOTS, '01-home-desk-overview.png'));

    // 02 · 重复贴入已蒸馏视频 → 清晰防重拦截 + 成品笔记直达入口
    await page.getByTestId('desk-intake-textarea').fill(seeded.distilledUrl);
    await page.getByTestId('desk-intake-submit').click();
    const notice = page.getByTestId('desk-batch-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText('跳过已蒸馏 1 项');
    await expect(notice).toContainText('该来源已蒸馏，不能重复录入');
    const openNoteButton = notice.locator('[data-action="open-note"]');
    await expect(openNoteButton).toBeEnabled();
    await expect(openNoteButton).toHaveText('打开成品笔记');
    await page.screenshot({
      path: path.join(SHOTS, '02-home-desk-dedupe-feedback.png'),
      scale: 'device'
    });
    assertScreenshot(path.join(SHOTS, '02-home-desk-dedupe-feedback.png'));

    // 03 · 点击右侧项目过滤左侧清单：分母不变 + 聚焦高亮态
    await notice.locator('.sdh-notice-close').click();
    await expect(notice).toHaveCount(0);
    const projectButton = page.getByRole('button', { name: '筛选项目：线性代数' });
    await projectButton.focus();
    await page.keyboard.press('Enter');
    const selectedProject = page.locator(
      `.sdh-project[data-project-id="${seeded.linearProjectId}"]`
    );
    await expect(projectButton).toHaveAttribute('aria-pressed', 'true');
    await expect(selectedProject).toHaveAttribute('data-selected', 'true');
    await expect(selectedProject).toHaveClass(/is-selected/);
    await expect(selectedProject.locator('.sdh-project-count')).toHaveText('1/3');
    await expect(page.getByTestId('desk-project-filter')).toContainText('线性代数');
    await expect(page.getByTestId('desk-item-list')).toContainText('特征值分解与对角化');
    await expect(page.getByTestId('desk-item-list')).not.toContainText('条件概率与贝叶斯公式');
    await expect(page.locator('[data-testid="desk-item-list"] .sdh-item')).toHaveCount(3);
    await page.screenshot({
      path: path.join(SHOTS, '03-home-desk-project-filter.png'),
      scale: 'device'
    });
    assertScreenshot(path.join(SHOTS, '03-home-desk-project-filter.png'));

    // Not captured: main-validated desk:open-note resolves the stored item and
    // opens the verified finished note inside the Vault module.
    await page.getByRole('button', { name: '清除项目筛选' }).click();
    const distilledRow = page.locator('.sdh-item', { hasText: '条件概率与贝叶斯公式' });
    await expect(distilledRow).toBeVisible();
    await page.getByTestId('desk-intake-textarea').fill(seeded.distilledUrl);
    await page.getByTestId('desk-intake-submit').click();
    await expect(openNoteButton).toBeEnabled();
    await openNoteButton.click();
    await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('vault-module')).toContainText('条件概率与贝叶斯公式', {
      timeout: 15_000
    });

    const finalSnapshot = await snapshot(app);
    expect(finalSnapshot.diagnostics.crashReports).toEqual([]);
    expect(finalSnapshot.state.playback.found).toBe(false);
    expect(pageErrors).toEqual([]);
    const windows = await windowVisibility(app);
    expect(windows.every((win) => win.visible === false)).toBe(true);
    if (fs.existsSync(desktopLog)) {
      const intents = fs
        .readFileSync(desktopLog, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { operation?: string });
      expect(
        intents.filter(
          (intent) => intent.operation === 'showOpenDialog' || intent.operation === 'showMessageBox'
        )
      ).toEqual([]);
    }
  } finally {
    if (app) await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('研习案头 72 条分组与系统设置 · 静默 Electron 验收', async () => {
  test.setTimeout(55_000);
  const shots = process.env.STUDYDESK_UI_VERIFY_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-layout-e2e-'));
  const home = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'userdata');
  const configDir = path.join(root, 'config');
  for (const dir of [home, vaultDir, userDataDir, configDir]) fs.mkdirSync(dir);
  if (shots) fs.mkdirSync(shots, { recursive: true });
  let app: ElectronApplication | undefined;
  try {
    const store = new StudyStore(path.join(userDataDir, 'store'));
    store.init();
    const desk = new StudyDeskHomeService({ dbPath: store.dbPath, vaultRoot: vaultDir });
    try {
      const topics = [
        '如何建立一份可回顾的学习笔记',
        '从例题梳理概念与解题步骤',
        '把课程章节整理成专题索引',
        '阅读材料的摘要与关键问题',
        '复盘：区分结论、例证与假设',
        '用错题检查理解偏差',
        '记录来源与补充阅读',
        '将学习任务拆成可验证的步骤',
        '标记需要再次观看的课程片段',
        '提炼章节里的常见问题',
        '整理本周练习的改进点'
      ];
      const featured = {
        kind: 'web_video' as const,
        url: 'https://example.com/course/11',
        title: 'BV1554y157E3'
      };
      // Keep the representative BV label deterministic while checking its layout.
      const videos = [
        ...topics.slice(0, 10).map((title, index) => ({
          kind: 'web_video' as const,
          url: `https://example.com/course/${index + 1}`,
          title
        })),
        featured
      ];
      for (let index = 0; index < videos.length; index += 3) {
        const batch = videos.slice(index, index + 3);
        expect((await desk.addBatch({ entries: batch })).added).toBe(batch.length);
      }
      expect(
        (
          await desk.addBatch({
            entries: Array.from({ length: 61 }, (_, index) => ({
              kind: 'todo' as const,
              text: index === 0 ? topics[10]! : `回顾第 ${index + 1} 节学习记录`
            }))
          })
        ).added
      ).toBe(61);
    } finally {
      desk.close();
      store.close();
    }

    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: {
        HOME: home,
        USERPROFILE: home,
        STUDYDESK_CONFIG_DIR: configDir,
        STUDYDESK_E2E_ALLOW_AUDIO: '0'
      }
    });
    app = launched.app;
    const page = launched.page;
    await setContentSize(app, 1440, 900);
    const capture = async (name: string): Promise<void> => {
      if (!shots) return;
      const output = path.join(shots, name);
      const png = PNG.sync.read(await page.screenshot({ path: output, scale: 'css' }));
      expect([png.width, png.height]).toEqual([1440, 900]);
    };

    const group = page.getByRole('button', { name: '未归类 0/72', exact: true });
    const rows = page.locator('.sdh-item');
    const remaining = page.getByRole('button', { name: '展开其余 60 条' });
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect(rows).toHaveCount(0);
    await expect(page.getByRole('button', { name: '新建项目', exact: true })).toHaveCount(1);
    const headerCenters = await page.locator('.sdh-pane-head').evaluateAll((headers) =>
      headers.map((header) => {
        const rect = header.getBoundingClientRect();
        return rect.top + rect.height / 2;
      })
    );
    expect(headerCenters).toHaveLength(2);
    expect(headerCenters[0]).toBe(headerCenters[1]);
    await capture('01-home-collapsed.png');

    await group.click();
    await expect(rows).toHaveCount(12);
    await expect(remaining).toBeVisible();
    const list = page.getByTestId('desk-item-list');
    await expect(list).toHaveCSS('overflow-y', 'visible');
    const expandedFits = async (): Promise<void> => {
      await page.locator('.sdh-scroll').evaluate((scroller) => {
        const groupHead = scroller.querySelector('.sdh-group-head');
        if (!groupHead) throw new Error('Missing checklist group');
        scroller.scrollTop +=
          groupHead.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 108;
      });
      await expect(group).toBeInViewport({ ratio: 1 });
      await expect(remaining).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: 'BV1554y157E3', exact: true })).toBeInViewport({
        ratio: 1
      });
      await page.mouse.move(15, 400);
    };
    await expandedFits();
    await capture('02-home-expanded.png');

    await remaining.click();
    await expect(rows).toHaveCount(72);
    await group.click();
    await expect(rows).toHaveCount(0);
    await group.click();
    await expect(rows).toHaveCount(12);
    await page.getByRole('button', { name: '多选', exact: true }).click();
    const first = rows.nth(0).getByRole('checkbox');
    await first.click();
    await rows.nth(1).locator('.sdh-item-title').click();
    await expect(first).toBeChecked();
    await expect(rows.nth(1).getByRole('checkbox')).toBeChecked();
    await expect(page.getByText('已选择 2 条', { exact: true })).toBeVisible();
    await expandedFits();
    await capture('03-home-multiselect.png');

    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-tab-system').click();
    const frames = page.getByRole('region', { name: '本机有用帧样本库' });
    const vault = page.locator('.settings-row-item', {
      hasText: 'Obsidian Vault 成品笔记目录'
    });
    await expect(frames.getByRole('status')).toContainText('覆盖 0 个视频');
    await expect(frames.locator('input[type="checkbox"], select')).toHaveCount(0);
    await expect(frames.getByRole('group', { name: '容量上限' }).getByRole('button')).toHaveCount(
      4
    );
    await expect(vault.getByRole('button')).toHaveCount(2);
    for (const buttons of [frames.locator('.settings-inline-action'), vault.getByRole('button')]) {
      const items = await buttons.evaluateAll((elements) =>
        elements.map((element) => {
          const { left, right, height } = element.getBoundingClientRect();
          return { left, right, height, radius: getComputedStyle(element).borderRadius };
        })
      );
      for (const [index, item] of items.entries()) {
        expect(item.height).toBe(32);
        expect(item.radius).toBe('8px');
        if (index > 0) expect(item.left - items[index - 1]!.right).toBe(8);
      }
    }
    await frames.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await vault.evaluate((element) => {
      if (element.getBoundingClientRect().bottom > innerHeight - 24) {
        const scroll = element.closest('.settings-module');
        if (scroll) scroll.scrollTop += element.getBoundingClientRect().bottom - innerHeight + 24;
      }
    });
    await expect(frames).toBeInViewport({ ratio: 1 });
    await expect(vault).toBeInViewport({ ratio: 1 });
    await capture('04-settings-ui.png');

    const capacity = frames.getByRole('group', { name: '容量上限' });
    await capacity.getByRole('button', { name: '1 GB' }).click();
    await expect(capacity.getByRole('button', { name: '1 GB' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    const collect = frames.getByRole('group', { name: '收集有用帧样本' });
    const inactive = collect.getByRole('button', { pressed: false });
    const toggled = await inactive.textContent();
    await inactive.click();
    await expect(collect.getByRole('button', { pressed: true })).toHaveText(toggled!);
    expect((await windowVisibility(app)).every((win) => !win.visible)).toBe(true);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
