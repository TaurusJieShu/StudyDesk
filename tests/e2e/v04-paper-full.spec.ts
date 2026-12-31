import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { DAY_MS, PracticeService } from '../../src/plugins/practice';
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

const STUDY_DAY = '2026-12-24';
const FIXED_NOW = '2026-12-24T22:50:00+08:00';
const SUBJECT = '数据结构';
const COURSE = '数据结构（第 3 版）';
const LESSON = '12.2 二叉树的中序遍历';
const PRESEEDED_NOTE_REL = `notes/${SUBJECT}/${COURSE}/${LESSON}-预习.md`;
const SEEDED_CARD_COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const SEEDED_CARD_URL = 'http://127.0.0.1:55111/course.html';
const SCREENSHOT_NAMES = [
  '01-workbench-paper-1440.png',
  '02-workbench-narrow-900.png',
  '03-tasks-distill.png',
  '04-vault-notes.png',
  '05-pdf-ppt.png',
  '06-practice-setup.png',
  '07-practice-drill.png',
  '08-settings-connections.png',
  '09-settings-agent-check.png'
] as const;
const DESKTOP_SIZE = { width: 1440, height: 900 };
let desktopSize = { ...DESKTOP_SIZE };

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;
let pdfPath: string;
let SCREENSHOT_DIR: string;
let lastSnapshot: TestSnapshot | null = null;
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
  // macOS clamps visible windows to the display's work area (e.g. 1470×859 on
  // this Mac), so a hard-coded 1440×900 desktop cannot be reached on a smaller
  // screen. Keep the requested width but cap the height to what the OS allows.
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
  const resized = await waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === target.width &&
      snap.diagnostics.bounds.window[1] === target.height,
    { timeoutMs: 10_000, label: `window resized to ${target.width}x${target.height}` }
  );
  lastSnapshot = resized;
  return resized;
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

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v04-'));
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

  // 3 张真实采样速记卡进入私有 StudyStore。
  seedStoreFromSample(userDataDir);
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const dbPath = store.dbPath;

  // 1 条待蒸馏任务。
  const tasks = new TaskStore({ dbPath });
  tasks.init();
  tasks.createTask({
    packId: packIdFor(STUDY_DAY, SEEDED_CARD_COURSE, SEEDED_CARD_URL),
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: '12.2 二叉树的中序遍历 · 手动速记',
    subject: SUBJECT,
    course: SEEDED_CARD_COURSE,
    lesson: LESSON,
    sourceUrl: SEEDED_CARD_URL,
    day: STUDY_DAY,
    progress: 100,
    progressLabel: '手动速记已登记，等待 Agent 蒸馏',
    frameCount: 3,
    segmentCount: 13,
    durationSeconds: 36,
    coverageNote: '手动速记会话：3 张手动卡片；覆盖 0:00–0:30 音频窗口，0:30–0:36 未捕获。'
  });
  tasks.close();

  // 4 道错题覆盖不同学科/题型，四区各 1 道。
  const realNow = new Date();
  let clock = new Date(realNow);
  const practice = new PracticeService({
    dbPath,
    userDataDir,
    now: () => new Date(clock)
  });
  const createdSingle = await practice.createQuestion({
    subject: SUBJECT,
    module: '树',
    chapter: '第 12 章',
    topic: '中序遍历',
    type: 'single',
    stem: '在二叉树的中序遍历中，根节点的访问位置是？',
    options: ['A. 最先访问', 'B. 左右子树之间', 'C. 最后访问', 'D. 不确定'],
    answer: 'B',
    analysis: '中序遍历：左子树 → 根节点 → 右子树。',
    sourceAnchor: { kind: 'manual', label: '手动录入' }
  });
  if (!createdSingle.ok) throw new Error('seed single question failed');

  clock = new Date(realNow.getTime() - 2 * DAY_MS);
  const createdMulti = await practice.createQuestion({
    subject: '计算机网络',
    module: '传输层',
    chapter: '第 5 章',
    topic: 'TCP 可靠传输',
    type: 'multi',
    stem: '下列属于 TCP 可靠传输机制的有？',
    options: ['A. 序号', 'B. 确认应答', 'C. 超时重传', 'D. 忽略拥塞控制'],
    answer: 'A,B,C',
    analysis: 'TCP 通过序号、确认应答与超时重传保证可靠性。',
    sourceAnchor: { kind: 'manual', label: '手动录入' }
  });
  if (!createdMulti.ok || !createdMulti.question) throw new Error('seed multi question failed');
  const dueAttempt = await practice.submitAttempt({
    questionId: createdMulti.question.id,
    userAnswer: 'A,D',
    isCorrect: false,
    activeSeconds: 20
  });
  if (!dueAttempt.ok) throw new Error('seed due attempt failed');

  clock = new Date(realNow.getTime() - 60 * 60 * 1000);
  const createdBlank = await practice.createQuestion({
    subject: '计算机组成原理',
    module: '存储系统',
    chapter: '第 4 章',
    topic: 'Cache',
    type: 'blank',
    stem: 'Cache 命中率提升依赖程序的 ______ 原理。',
    answer: '局部性',
    analysis: '时间局部性与空间局部性。',
    sourceAnchor: { kind: 'manual', label: '手动录入' }
  });
  if (!createdBlank.ok || !createdBlank.question) throw new Error('seed blank question failed');
  const upcomingAttempt = await practice.submitAttempt({
    questionId: createdBlank.question.id,
    userAnswer: '局部性',
    isCorrect: true,
    activeSeconds: 10
  });
  if (!upcomingAttempt.ok) throw new Error('seed upcoming attempt failed');

  clock = new Date(realNow.getTime() - 5 * DAY_MS);
  const createdEssay = await practice.createQuestion({
    subject: '操作系统',
    module: '处理机调度',
    chapter: '第 3 章',
    topic: '时间片轮转',
    type: 'essay',
    stem: '简述时间片轮转调度算法及其优缺点。',
    answer: '按时间片轮流调度就绪进程；公平、响应快，但上下文切换开销增加。',
    analysis: '重点答出时间片、公平性与切换开销。',
    sourceAnchor: { kind: 'manual', label: '手动录入' }
  });
  if (!createdEssay.ok || !createdEssay.question) throw new Error('seed essay question failed');
  for (let index = 0; index < 4; index += 1) {
    const attempt = await practice.submitAttempt({
      questionId: createdEssay.question.id,
      userAnswer: '时间片轮转，公平但切换有开销',
      isCorrect: true,
      activeSeconds: 8,
      confidence: 'sure'
    });
    if (!attempt.ok) throw new Error('seed mastered attempt failed');
  }
  practice.close();
  store.close();

  // 1 篇 Vault 成品笔记（预习 Markdown）。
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

describe('v0.4 Paper UI 与四刀全链路', () => {
  test('七插件健康、全模块切换、PDF/错题交互、独立窗口、Vault 纯净与 9 张截图', async () => {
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
          snap.state.tasks.length === 1,
        { timeoutMs: 25_000, label: 'v0.4 Paper app ready' }
      );
      lastSnapshot = initial;
      expect(initial.state.plugins.map((plugin) => plugin.id).sort()).toEqual(
        [
          'web-capture',
          'transcriber',
          'video-distill',
          'vault-mcp',
          'pdf-ppt',
          'practice',
          'flashcards'
        ].sort()
      );
      expect(
        initial.state.plugins.filter(
          (plugin) => plugin.state === 'failed' || plugin.state === 'degraded'
        )
      ).toEqual([]);
      expect(initial.diagnostics.crashReports).toEqual([]);

      // HomeModule is the default landing surface; continue into the course workbench.
      await expect(page.locator('[data-testid="studydesk-home"]')).toBeVisible();
      await expect(page.getByRole('button', { name: '继续学习' })).toBeVisible();
      await page.getByRole('button', { name: '继续学习' }).click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
      lastSnapshot = await waitForSnapshot(
        app,
        (snap) => snap.state.playback.found && snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 25_000, label: 'v0.4 Paper workbench ready' }
      );

      const desktop = await setWindowSize(app, 1440, 900);
      expect(desktop.diagnostics.bounds?.courseVisible).toBe(true);
      const courseBounds = desktop.diagnostics.bounds?.course;
      if (!courseBounds) throw new Error('course bounds missing');
      expect(courseBounds.x).toBeGreaterThanOrEqual(200);
      expect(courseBounds.width).toBeGreaterThan(640);
      expect(courseBounds.width).toBeLessThan(780);
      // v0.5 isolates cards by lesson; the seeded pack belongs to another course URL.
      await page.getByTestId('notes-mode-cards').click();
      await expect(page.getByTestId('scope-all-day')).toBeVisible();
      await page.getByTestId('scope-all-day').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(3);
      await expect
        .poll(() =>
          page
            .locator('.thumb-button img')
            .first()
            .evaluate(
              (image) =>
                (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
            )
        )
        .toBe(true);
      await page.waitForTimeout(500);
      await capturePaperWindow(
        app,
        '01-workbench-paper-1440.png',
        desktopSize.width,
        desktopSize.height
      );

      // 900×640 窄屏：侧边栏自动折叠，无水平溢出。
      await setWindowSize(app, 900, 640);
      await expect(page.getByTestId('sidebar-nav')).toHaveClass(/is-collapsed/);
      const overflow = await page.evaluate(() => ({
        viewport: window.innerWidth,
        html: document.documentElement.scrollWidth,
        body: document.body.scrollWidth
      }));
      expect(overflow.html).toBeLessThanOrEqual(overflow.viewport);
      expect(overflow.body).toBeLessThanOrEqual(overflow.viewport);
      await waitForSnapshot(
        app,
        (snap) =>
          snap.diagnostics.bounds?.window[0] === 900 && snap.diagnostics.bounds.courseVisible,
        { label: 'narrow course slot remains visible' }
      );
      await page.waitForTimeout(400);
      await capturePaperWindow(app, '02-workbench-narrow-900.png', 900, 640);
      await setWindowSize(app, 1440, 900);
      await expect(page.getByTestId('sidebar-nav')).not.toHaveClass(/is-collapsed/);

      // 模块切换：tasks → vault → pdf → practice → workbench。
      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible();
      await expect(page.getByTestId('distill-task-list')).toContainText(
        '12.2 二叉树的中序遍历 · 手动速记'
      );
      // v0.6 progressive disclosure: ingest drawers are collapsed by default.
      await expect(page.getByTestId('local-video-path')).toHaveCount(0);
      await page.getByTestId('open-local-video-drawer').click();
      await expect(page.getByTestId('local-video-path')).toBeVisible();
      await expect(page.getByTestId('submit-local-video')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('local-video-path')).toHaveCount(0);
      await page.waitForTimeout(300);
      await capturePaperWindow(app, '03-tasks-distill.png', desktopSize.width, desktopSize.height);

      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible();
      await expect(page.getByRole('treeitem', { name: 'notes' })).toBeVisible();
      await page.getByRole('treeitem', { name: '数据结构' }).click();
      await page.waitForTimeout(300);
      await capturePaperWindow(app, '04-vault-notes.png', desktopSize.width, desktopSize.height);

      await page.getByTestId('nav-pdf').click();
      await expect(page.getByTestId('pdf-module')).toBeVisible();
      await expect(page.getByText('打开或拖入 PDF / PPT 开始精读与摘录')).toBeVisible();

      await page.evaluate(() => localStorage.setItem('studydesk.practice.uiVersion', 'legacy'));
      await page.getByTestId('nav-practice').click();
      await expect(page.getByTestId('practice-module')).toBeVisible();
      await expect
        .poll(async () => (await page.locator('.stat-value').first().innerText()).trim())
        .toBe('4');
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();

      // v0.5 IA: Chrome 联动与连接 Agent 收纳进「设置 → 外部连接」，离开学习台后原生 courseView 必须隐藏。
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible();
      await page.getByTestId('settings-tab-connections').click();
      await expect(page.getByTestId('btn-reveal-chrome-ext')).toBeVisible();
      await expect(page.getByTestId('agent-copy-config')).toBeVisible();
      await waitForSnapshot(app, (snap) => snap.diagnostics.bounds?.courseVisible === false, {
        label: 'courseView hidden on settings page'
      });
      await page.waitForTimeout(300);
      await capturePaperWindow(
        app,
        '08-settings-connections.png',
        desktopSize.width,
        desktopSize.height
      );

      await page.getByTestId('agent-run-check').click();
      const checkResult = page.getByTestId('agent-check-output');
      await expect(checkResult).toContainText('连接自检通过', { timeout: 30_000 });
      await expect(checkResult).toContainText('MCP 工具：56 个', { timeout: 30_000 });
      const checkText = await checkResult.innerText();
      expect(checkText).toContain('MCP 工具：56 个');
      expect(checkText).toContain('list_distill_tasks');
      expect(checkText).toContain('mark_task_distilled');
      expect(checkText).toContain('search_knowledge_base');
      await checkResult.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await capturePaperWindow(
        app,
        '09-settings-agent-check.png',
        desktopSize.width,
        desktopSize.height
      );
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
      await waitForSnapshot(app, (snap) => snap.diagnostics.bounds?.courseVisible === true, {
        label: 'courseView restored after settings'
      });

      // PDF/PPT：通过 IPC 导入 2 页真实 PDF，渲染第 1 页，框选保存摘录并汇入蒸馏池。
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
      await page
        .getByRole('button', { name: /^PDF 中序遍历讲义/ })
        .click()
        .catch(async () => {
          await page.locator('.pdf-doc-card-main, .doc-select-btn').first().click();
        });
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

      const pdfFrame = page.locator('.pdf-page-frame');
      await pdfFrame.scrollIntoViewIfNeeded();
      const frameBox = await pdfFrame.boundingBox();
      if (!frameBox) throw new Error('PDF frame bounding box missing');
      const dragStartX = frameBox.x + frameBox.width * 0.12;
      const dragEndX = frameBox.x + frameBox.width * 0.82;
      const dragStartY = frameBox.y + 70;
      const dragEndY = Math.min(frameBox.y + 320, 860);
      await page.mouse.move(dragStartX, dragStartY);
      await page.mouse.down();
      await page.mouse.move(dragEndX, dragEndY, { steps: 10 });
      await page.mouse.up();
      const composer = page.locator('.pdf-excerpt-composer');
      await expect(composer).toBeVisible();
      await composer.locator('input').fill('中序遍历口诀：左 → 根 → 右');
      await page.getByRole('button', { name: /保存 P\.1 摘录/ }).click();
      const excerptCard = page.locator('.excerpt-card');
      await expect(excerptCard).toHaveCount(1);
      await expect(excerptCard).toContainText('中序遍历口诀：左 → 根 → 右');
      await expect(excerptCard.locator('img')).toBeVisible();
      await page.locator('.pdf-reader-stage').evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.locator('.pdf-excerpts').evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.waitForTimeout(350);
      await capturePaperWindow(app, '05-pdf-ppt.png', desktopSize.width, desktopSize.height);

      const tasksBeforePromote = await page.evaluate(() => window.studydesk.listTasks());
      await page.getByTestId('pdf-more-trigger').click();
      await page
        .getByTestId('pdf-more-menu')
        .getByRole('menuitem', { name: /提交到待蒸馏/ })
        .click();
      await waitForSnapshot(
        app,
        (snap) => snap.state.tasks.length === tasksBeforePromote.length + 1,
        { label: 'PDF promote adds distill task' }
      );
      const tasksAfterPromote = await page.evaluate(() => window.studydesk.listTasks());
      expect(
        tasksAfterPromote.some(
          (task) => task.title === '中序遍历讲义 · 文档摘录' && task.status === 'ready_for_agent'
        )
      ).toBe(true);

      // 错题复练：四区 + 五张区卡，组卷作答、判分纠正、导出 Markdown。
      await page.evaluate(() => localStorage.setItem('studydesk.practice.uiVersion', 'legacy'));
      await page.getByTestId('nav-practice').click();
      await expect(page.getByTestId('practice-module')).toBeVisible();
      await expect
        .poll(async () => (await page.locator('.stat-value').first().innerText()).trim())
        .toBe('4');
      await expect(page.locator('.bucket-bar')).toBeVisible();
      await expect(page.locator('.bar-seg')).toHaveCount(4);
      await expect(page.locator('.bucket-card')).toHaveCount(5);
      await expect(page.locator('.bucket-legend')).toContainText('已到期 1');
      await expect(page.locator('.bucket-legend')).toContainText('未到期 1');
      await expect(page.locator('.bucket-legend')).toContainText('未练习 1');
      await expect(page.locator('.bucket-legend')).toContainText('已过关 1');
      await page.waitForTimeout(300);
      await capturePaperWindow(app, '06-practice-setup.png', desktopSize.width, desktopSize.height);

      await page.getByTestId('practice-start-btn').click();
      await expect(page.locator('.drill-card')).toBeVisible();
      await expect(page.locator('.drill-timer-row')).toContainText('停留');
      const options = page.locator('.drill-options .option-btn');
      const optionCount = await options.count();
      if (optionCount > 0) {
        const isMulti = (await options.first().getAttribute('data-multi')) === 'true';
        await options.nth(0).click();
        if (isMulti && optionCount >= 3) {
          await options.nth(1).click();
          await options.nth(2).click();
          await expect(options.nth(0)).toHaveAttribute('aria-pressed', 'true');
          await expect(options.nth(1)).toHaveAttribute('aria-pressed', 'true');
          await expect(options.nth(2)).toHaveAttribute('aria-pressed', 'true');
          await expect(page.locator('.drill-card textarea')).toHaveValue('A,B,C');
        }
      } else {
        await page.locator('.drill-card textarea').fill('先遍历左子树，再访问根，最后遍历右子树');
      }
      await page.waitForTimeout(1_300);
      await page.getByRole('button', { name: '显示答案与自评' }).click();
      await page.getByRole('button', { name: '我答错了' }).click();
      await expect(page.locator('.post-judge-bar')).toContainText('本次判分：错误');
      await page.getByRole('button', { name: '纠正判分（追加审计）' }).click();
      await expect(page.locator('.correction-drawer')).toBeVisible();
      await page.locator('.correction-drawer input').fill('复核后确认作答正确');
      await page.waitForTimeout(300);
      await capturePaperWindow(app, '07-practice-drill.png', desktopSize.width, desktopSize.height);

      await page.getByRole('button', { name: '改判为「正确」' }).click();
      await expect(page.locator('.correction-drawer')).toHaveCount(0);
      await expect(page.locator('.post-judge-bar')).toContainText('本次判分：正确');

      const papers = await page.evaluate(() => window.studydesk.practice.listPapers());
      const latestPaper = papers[0];
      if (!latestPaper) throw new Error('practice paper missing');
      await page.getByRole('button', { name: '导出做题版 MD' }).click();
      const exportPath = path.join(userDataDir, 'exports', 'papers', `${latestPaper.id}.md`);
      await expect.poll(() => fs.existsSync(exportPath), { timeout: 10_000 }).toBe(true);
      const exportedMarkdown = fs.readFileSync(exportPath, 'utf8');
      expect(exportedMarkdown).toContain('# 智能组卷');
      expect(exportedMarkdown).toContain('答案与解析');
      expect(exportedMarkdown).toContain('<details>');
      expect(listVaultFiles(vaultDir)).toEqual([PRESEEDED_NOTE_REL]);

      // 独立模块窗口：practice 以 detached 窗口打开，主窗口保持可用，关闭子窗口后恢复单窗口。
      const moduleWindowPromise = app.waitForEvent('window', { timeout: 15_000 });
      const openResult = await page.evaluate(() => window.studydesk.openModuleWindow('practice'));
      expect(openResult).toEqual({ ok: true, moduleId: 'practice', detached: true });
      const modulePage = await moduleWindowPromise;
      modulePage.on('pageerror', (error) => pageErrors.push(`module: ${error.message}`));
      await modulePage.waitForLoadState('domcontentloaded');
      await expect(modulePage).toHaveURL(/module=practice/);
      await expect(modulePage.getByTestId('practice-module')).toBeVisible();
      await expect
        .poll(async () => (await modulePage.locator('.stat-value').first().innerText()).trim())
        .toBe('4');
      await app.evaluate(({ BrowserWindow }) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win.webContents.getURL().includes('module=practice')) win.close();
        }
      });
      await expect
        .poll(
          () =>
            app.evaluate(
              ({ BrowserWindow }) =>
                BrowserWindow.getAllWindows().filter((win) =>
                  win.webContents.getURL().includes('module=practice')
                ).length
            ),
          { timeout: 10_000 }
        )
        .toBe(0);
      const topLevelUrls = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((win) => win.webContents.getURL())
      );
      expect(topLevelUrls).toHaveLength(1);
      expect(topLevelUrls[0]).toContain('index.html');
      await expect(page.getByTestId('practice-module')).toBeVisible();
      lastSnapshot = await snapshot(app);
      expect(lastSnapshot.diagnostics.crashReports).toEqual([]);

      // Vault 纯净：只有预置成品笔记，PDF 摘录、错题导出、任务均未写入。
      expect(listVaultFiles(vaultDir)).toEqual([PRESEEDED_NOTE_REL]);
      expect(fs.existsSync(path.join(vaultDir, 'cards'))).toBe(false);
      expect(fs.existsSync(path.join(vaultDir, 'audio'))).toBe(false);
      expect(fs.existsSync(path.join(vaultDir, 'assets'))).toBe(false);

      expect(pageErrors).toEqual([]);
      expect(capturedScreenshots.map((item) => item.name).sort()).toEqual(
        [...SCREENSHOT_NAMES].sort()
      );
      for (const shot of capturedScreenshots) {
        expect(fs.existsSync(path.join(SCREENSHOT_DIR, shot.name))).toBe(true);
      }
      const finalSnapshot = await snapshot(app);
      expect(finalSnapshot.diagnostics.crashReports).toEqual([]);
      expect(finalSnapshot.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
    } finally {
      await app.close();
    }
  });
});
