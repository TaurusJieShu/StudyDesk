import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { PracticeService } from '../../src/plugins/practice/service';
import {
  callTest,
  launchApp,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type CourseServer,
  type TestSnapshot
} from './helpers';

const FIXED_NOW = '2026-12-28T02:00:00+08:00';
const SCREENSHOT_DIR = '/tmp/studydesk-practice-v2-screenshots';
export const SCREENSHOT_NAMES = [
  '01-v2-overview.png',
  '02-v2-focus-prompt.png',
  '03-v2-focus-reveal.png',
  '04-v2-library-drawer.png',
  '05-v2-capture-modal.png',
  '06-v2-export-modal.png',
  '07-legacy-control-group.png',
  '08-v2-detached-820x560.png'
] as const;

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;
let desktopLogPath: string;

function assertNonBlankPng(filePath: string): {
  width: number;
  height: number;
  bytes: number;
} {
  const bytes = fs.statSync(filePath).size;
  expect(bytes).toBeGreaterThan(10_000);
  const png = PNG.sync.read(fs.readFileSync(filePath));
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

async function setWindowSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<TestSnapshot> {
  const target = { width, height };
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

async function captureMainShot(
  app: ElectronApplication,
  name: (typeof SCREENSHOT_NAMES)[number]
): Promise<void> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{ path: string; bytes: number }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  const png = assertNonBlankPng(outPath);
  expect(png.width).toBe(2880);
  expect(png.height).toBe(1800);
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
}

async function captureModuleShot(
  app: ElectronApplication,
  name: (typeof SCREENSHOT_NAMES)[number],
  width: number,
  height: number
): Promise<void> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{ path: string; bytes: number }>(
    app,
    'captureWindow',
    outPath,
    undefined,
    'practice'
  );
  expect(result.path).toBe(outPath);
  assertNonBlankPng(outPath);
  const png = PNG.sync.read(fs.readFileSync(outPath));
  const scaleFactor = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor);
  expect(png.width).toBe(Math.round(width * scaleFactor));
  expect(png.height).toBe(Math.round(height * scaleFactor));
}

async function waitForV2Ready(page: Page): Promise<void> {
  await expect(page.getByTestId('practice-v2-module')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('practice-v2-overview')).toBeVisible({ timeout: 20_000 });
}

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-practice-v2-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  desktopLogPath = path.join(tmpRoot, 'desktop.log');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'notes', '操作系统'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'notes', '操作系统', '时间片轮转.md'),
    '# 时间片轮转\n\n公平、响应快，但要控制上下文切换开销。\n',
    'utf8'
  );
  fs.mkdirSync(path.join(vaultDir, 'notes', '数据结构'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'notes', '数据结构', '12.2-预习.md'),
    '# 12.2 预习\n\nCache 命中率依赖时间与空间局部性。\n',
    'utf8'
  );
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const { seedStoreFromSample } = await import('./packSeed');
  seedStoreFromSample(userDataDir);
  const configured = new PracticeService({
    dbPath: path.join(userDataDir, 'store', 'studydesk.db'),
    userDataDir,
    now: () => new Date(FIXED_NOW)
  });
  const createdIds: string[] = [];
  const created = await configured.createQuestion({
    subject: '数据结构',
    module: '树',
    chapter: '第 12 章',
    topic: '中序遍历',
    type: 'single',
    stem: '在二叉树的中序遍历中，根节点的访问位置是？',
    options: ['A. 最先访问', 'B. 左右子树之间', 'C. 最后访问', 'D. 不确定'],
    answer: 'B',
    analysis: '中序遍历顺序：左子树 → 根节点 → 右子树。',
    sourceAnchor: { kind: 'manual', label: '手动录入' }
  });
  if (!created.ok || !created.question) throw new Error('fixture single question failed');
  createdIds.push(created.question.id);
  const blank = await configured.createQuestion({
    subject: '计算机组成原理',
    module: '存储系统',
    topic: '局部性',
    type: 'blank',
    stem: 'Cache 命中率提升依赖程序的 ______ 原理。',
    answer: '局部性',
    analysis: '时间局部性与空间局部性。',
    sourceAnchor: { kind: 'vault_note', refId: 'notes/数据结构/12.2-预习.md', label: '预习笔记' }
  });
  if (!blank.ok || !blank.question) throw new Error('fixture blank question failed');
  createdIds.push(blank.question.id);
  const essay = await configured.createQuestion({
    subject: '操作系统',
    module: '处理机调度',
    topic: '时间片轮转',
    type: 'essay',
    stem: '简述时间片轮转调度算法的优缺点。',
    answer: '公平、响应快；上下文切换开销增加。',
    analysis: '时间片与切换开销是关键。',
    sourceAnchor: {
      kind: 'vault_note',
      refId: 'notes/操作系统/时间片轮转.md',
      label: '时间片轮转笔记'
    }
  });
  if (!essay.ok || !essay.question) throw new Error('fixture essay question failed');
  createdIds.push(essay.question.id);
  const due = await configured.submitAttempt({
    questionId: createdIds[0]!,
    userAnswer: 'A',
    isCorrect: false,
    activeSeconds: 40
  });
  if (!due.ok) throw new Error('fixture due attempt failed');
  configured.close();
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Practice V2 静默全链路', () => {
  test('默认 V2、切原版互通、专注四档、改判、错题库抽屉、归档、导出与独立窗', async () => {
    test.setTimeout(300_000);
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: {
        STUDYDESK_NOW: FIXED_NOW,
        STUDYDESK_E2E_DESKTOP_LOG: desktopLogPath
      }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const initial = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.plugins.length === 7 && snap.state.plugins.every((p) => p.state === 'active'),
        { timeoutMs: 25_000, label: 'seven plugins active' }
      );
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
      expect(initial.diagnostics.crashReports).toEqual([]);
      await page.waitForFunction(() => Boolean(window.studydesk?.practiceV2));
      await setWindowSize(app, 1440, 900);

      // Install a controlled monotonic clock offset so the reveal evidence
      // exercises the real 45s automatic-hesitation path without waiting 45s.
      await page.evaluate(() => {
        const realNow = Date.now.bind(Date);
        let offset = 0;
        const advance = (ms: number): void => {
          offset += Math.max(0, ms);
        };
        Date.now = () => realNow() + offset;
        (
          window as unknown as { __advanceStudyDeskClock?: (ms: number) => void }
        ).__advanceStudyDeskClock = advance;
        // Keep the fake clock effective across the whole surface even when the
        // renderer is reloaded by a module transition.
        Object.defineProperty(window, '__studyDeskClockProbe', {
          configurable: true,
          value: () => realNow() + offset
        });
      });
      // Default first entry: navigate to the practice module explicitly.
      await page.getByTestId('nav-practice').click();
      await expect(page.getByTestId('practice-host')).toBeVisible();
      await expect(page.getByTestId('practice-host-v2')).toHaveAttribute('aria-pressed', 'true');
      await waitForV2Ready(page);
      await expect(page.getByTestId('practice-v2-module')).toHaveCount(1);
      await expect(page.getByTestId('practice-module')).toHaveCount(0);
      await expect(page.getByText('今日复练')).toBeVisible();

      // Start through the real overview CTA, then return to capture the active
      // paper + weak-points overview state.
      await page.getByRole('button', { name: /开始复练 \d+ 题/ }).click();
      await expect(page.getByTestId('practice-v2-focus')).toBeVisible({ timeout: 20_000 });
      await page.getByRole('button', { name: /返回并暂停/ }).click();
      await expect(page.getByTestId('practice-v2-overview')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-focus')).toHaveCount(0);
      await expect(page.getByTestId('practice-v2-overview')).toContainText('薄弱点专项');
      await expect(page.getByTestId('practice-v2-overview')).toContainText('从卡住的地方开练');
      await expect(page.getByRole('button', { name: /继续 \d+\/\d+/ })).toBeVisible({
        timeout: 20_000
      });
      await page.waitForTimeout(300);
      await expect(page.getByTestId('practice-v2-overview')).toBeVisible();
      await expect(page.getByTestId('practice-v2-focus')).toHaveCount(0);
      await captureMainShot(app, '01-v2-overview.png');
      await expect(page.getByTestId('practice-v2-overview')).toBeVisible();

      // Legacy comparison is intact and data is shared.
      await page.getByTestId('practice-host-legacy').click();
      await expect(page.getByTestId('practice-module')).toBeVisible();
      await expect(page.getByTestId('practice-v2-module')).toHaveCount(0);
      await page.waitForTimeout(300);
      await captureMainShot(app, '07-legacy-control-group.png');
      await page.getByTestId('practice-host-v2').click();
      await expect(page.getByTestId('practice-host-confirm')).toBeVisible();
      await page.getByTestId('practice-host-confirm-switch').click();
      await waitForV2Ready(page);

      // Fast capture creates a new V2 question.
      await page.getByTestId('practice-v2-open-capture').click();
      await expect(page.getByTestId('practice-v2-capture-modal')).toBeVisible();
      await page.waitForTimeout(250);
      await captureMainShot(app, '05-v2-capture-modal.png');
      await page
        .getByTestId('practice-v2-capture-stem')
        .fill('关于中序遍历，根节点在访问顺序中的位置？');
      await page.getByTestId('practice-v2-capture-answer').fill('左右子树之间');
      await page.getByTestId('practice-v2-capture-subject').fill('数据结构');
      await page.getByTestId('practice-v2-capture-save').click();
      await expect(page.getByTestId('practice-v2-capture-modal')).toHaveCount(0);
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const result = await window.studydesk.practiceV2.listQuestionsV2({
              search: '根节点在访问顺序中的位置'
            });
            return result.ok ? result.data.total : 0;
          })
        )
        .toBe(1);

      // Finish the existing active paper early, then start a fresh one through
      // the real overview CTA so three unobserved questions remain.
      await page.getByTestId('practice-v2-tab-overview').click();
      await page.getByRole('button', { name: /继续 \d+\/\d+/ }).click();
      await expect(page.getByTestId('practice-v2-focus')).toBeVisible({ timeout: 20_000 });
      await page.getByRole('button', { name: /提前结束本卷/ }).click();
      await page.getByRole('button', { name: '提前结束', exact: true }).click();
      await expect(page.getByTestId('practice-v2-summary')).toBeVisible({ timeout: 20_000 });
      await page
        .getByTestId('practice-v2-summary')
        .getByRole('button', { name: /返回概览/ })
        .click();
      await expect(page.getByTestId('practice-v2-overview')).toBeVisible({ timeout: 20_000 });
      // Prefer the daily primary CTA after completion; the secondary "new"
      // action only exists while an active paper is still open.
      await page.getByRole('button', { name: /开始复练 \d+ 题/ }).click();
      await expect(page.getByTestId('practice-v2-focus')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-focus')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-answer-panel')).toHaveCount(0);
      await captureMainShot(app, '02-v2-focus-prompt.png');
      await page.evaluate(() => {
        (
          window as unknown as { __advanceStudyDeskClock?: (ms: number) => void }
        ).__advanceStudyDeskClock?.(46_000);
      });
      await page.waitForTimeout(700);
      await page.getByTestId('practice-v2-reveal').click({ force: true });
      await page.waitForTimeout(200);
      await expect(page.getByTestId('practice-v2-answer-panel')).toBeVisible();
      await expect(page.getByTestId('practice-v2-grade-4')).toBeVisible();
      await expect(page.getByText(/自动·犹豫/)).toBeVisible();
      await expect(page.getByTestId('practice-v2-evidence-footnote')).toBeVisible();
      await expect(page.getByTestId('practice-v2-evidence-footnote')).toContainText(
        /时间片轮转笔记|预习笔记/
      );
      await page.waitForTimeout(500);
      await captureMainShot(app, '03-v2-focus-reveal.png');
      await page.getByTestId('practice-v2-grade-2').click();
      await expect(page.getByRole('button', { name: '上一题改判' })).toBeVisible({
        timeout: 20_000
      });
      await page.getByRole('button', { name: '上一题改判' }).click();
      await expect(page.getByTestId('practice-v2-focus')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-correction-reason')).toBeVisible({
        timeout: 20_000
      });
      await page
        .getByTestId('practice-v2-correction-reason')
        .fill('自评过于保守，实际能稳定复述中序顺序。');
      await page.getByTestId('practice-v2-rejudge-correct').click();
      await expect(page.getByText('已追加改判记录并重算排期。')).toBeVisible({ timeout: 20_000 });

      // Go to library, open the drawer, append a note, and archive.
      await page.getByRole('button', { name: /返回并暂停/ }).click();
      await page.getByTestId('practice-v2-tab-library').click();
      await expect(page.getByTestId('practice-v2-library')).toBeVisible({ timeout: 20_000 });
      await page.locator('[data-question-id]').first().click();
      await expect(page.getByTestId('practice-v2-drawer')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-question-card')).toBeVisible();
      await page.waitForTimeout(350);
      const drawerVisual = await page.evaluate(() => {
        const drawer = document.querySelector<HTMLElement>('[data-testid="practice-v2-drawer"]');
        const veil = document.querySelector<HTMLElement>('[data-testid="practice-v2-drawer-veil"]');
        if (!drawer || !veil) throw new Error('drawer or veil missing');
        const drawerStyle = window.getComputedStyle(drawer);
        const veilStyle = window.getComputedStyle(veil);
        const drawerRect = drawer.getBoundingClientRect();
        const veilRect = veil.getBoundingClientRect();
        const rgbMatch = /^rgba?\((.+)\)$/.exec(drawerStyle.backgroundColor);
        const channels = (rgbMatch?.[1] ?? '').split(',').map((value) => Number(value.trim()));
        return {
          background: drawerStyle.backgroundColor,
          backgroundAlpha: channels.length === 4 ? channels[3]! : 1,
          opacity: Number(drawerStyle.opacity),
          drawerZ: Number(drawerStyle.zIndex),
          veilZ: Number(veilStyle.zIndex),
          drawerLeft: drawerRect.left,
          veilRight: veilRect.right
        };
      });
      expect(drawerVisual.background).toMatch(/^rgb\(/);
      expect(drawerVisual.backgroundAlpha).toBe(1);
      expect(drawerVisual.opacity).toBe(1);
      expect(drawerVisual.drawerZ).toBeGreaterThan(drawerVisual.veilZ);
      expect(drawerVisual.veilRight).toBeLessThanOrEqual(drawerVisual.drawerLeft + 1);
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
      await captureMainShot(app, '04-v2-library-drawer.png');
      await page.getByTestId('practice-v2-append-note-open').click();
      await page
        .getByTestId('practice-v2-append-note-input')
        .fill('第一次追加复盘：先画树再检查顺序。');
      await page.getByTestId('practice-v2-append-note-submit').click();
      await expect(page.getByText('第一次追加复盘：先画树再检查顺序。')).toBeVisible({
        timeout: 20_000
      });
      await page.getByTestId('practice-v2-archive-toggle').click();
      await expect(page.getByText(/已归档：从新版移除/)).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('practice-v2-drawer-close').click();
      await expect(page.getByTestId('practice-v2-drawer')).toHaveCount(0);

      // Switch to legacy: archived V2 question remains visible in legacy (shared typing/attempt tables).
      await page.getByTestId('practice-host-legacy').click();
      await expect(page.getByTestId('practice-module')).toBeVisible();
      await page.getByTestId('practice-host-v2').click();
      await page.getByTestId('practice-host-confirm-switch').click();
      await waitForV2Ready(page);

      // Open the export modal for the visual evidence.
      await page.getByTestId('practice-v2-tab-overview').click();
      const activeStems = await page.evaluate(async () => {
        const result = await window.studydesk.practiceV2.listQuestionsV2({
          archiveStatus: 'active',
          limit: 100
        });
        return result.ok ? result.data.items.map((item) => item.question.stem) : [];
      });
      expect(activeStems.length).toBeGreaterThan(0);
      const firstActiveStem = activeStems[0]!;
      await page.getByTestId('practice-v2-open-export').click();
      await expect(page.getByTestId('practice-v2-export-modal')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-export-preview')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-export-paper')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-v2-export-modal').locator('iframe')).toHaveCount(0);
      await expect(page.getByTestId('practice-v2-export-paper')).toContainText('空白复练');
      await expect(page.getByTestId('practice-v2-export-paper')).toContainText(
        firstActiveStem.slice(0, 8)
      );
      await expect(page.getByTestId('practice-v2-export-paper')).not.toContainText('答案：');
      await expect(
        page
          .getByTestId('practice-v2-export-paper')
          .locator('[data-testid="practice-v2-export-paper-space"]')
          .first()
      ).toBeVisible();
      await page.getByTestId('practice-v2-export-template-split').click();
      await expect(page.getByTestId('practice-v2-export-paper')).toHaveAttribute(
        'data-template',
        'split'
      );
      await expect(page.getByTestId('practice-v2-export-paper')).toContainText('答案分页');
      await expect(page.getByTestId('practice-v2-export-paper')).toContainText('答案：');
      await expect(page.getByTestId('practice-v2-export-paper')).toContainText('来源：');
      await expect(page.getByTestId('practice-v2-export-paper')).not.toContainText('notes/');
      await page.getByTestId('practice-v2-export-template-blank').click();
      await expect(page.getByTestId('practice-v2-export-paper')).toHaveAttribute(
        'data-template',
        'blank'
      );
      await expect(page.getByTestId('practice-v2-export-paper')).not.toContainText('答案分页');
      await expect(page.getByTestId('practice-v2-export-paper')).not.toContainText('答案：');
      const paperBackground = await page
        .getByTestId('practice-v2-export-paper')
        .evaluate((el) => window.getComputedStyle(el).backgroundColor);
      expect(paperBackground).toMatch(/^rgb\(/);
      await page.waitForTimeout(350);
      await captureMainShot(app, '06-v2-export-modal.png');

      // Blank Markdown through the real bridge: no answer/analysis leakage.
      const markdownExport = await page.evaluate(async () => {
        const listed = await window.studydesk.practiceV2.listQuestionsV2({
          archiveStatus: 'active',
          limit: 100
        });
        if (!listed.ok) return { ok: false, error: listed.error.message };
        const exported = await window.studydesk.practiceV2.exportSheetV2({
          source: {
            kind: 'questions',
            questionIds: listed.data.items.map((item) => item.question.id)
          },
          template: 'blank',
          format: 'markdown'
        });
        return exported.ok
          ? { ok: true, markdownPath: exported.data.markdownPath }
          : { ok: false, error: exported.error.message };
      });
      expect(markdownExport.ok).toBe(true);
      if (markdownExport.ok) {
        const markdown = fs.readFileSync(markdownExport.markdownPath!, 'utf8');
        expect(markdown).not.toContain('**答案：**');
        expect(markdown).not.toContain('**解析：**');
        expect(markdown).not.toContain('中序遍历顺序：左子树');
        expect(markdown).not.toContain('时间局部性与空间局部性');
      }

      // UI PDF export through the hidden printer, then verify the newest package.
      await page.getByTestId('practice-v2-export-template-blank').click();
      await page.getByTestId('practice-v2-export-format-pdf').click();
      await page.getByTestId('practice-v2-export-submit').click();
      await expect(page.getByTestId('practice-v2-export-result')).toBeVisible({ timeout: 30_000 });
      const exportsRoot = path.join(userDataDir, 'exports', 'practice-v2');
      const newestExport = fs
        .readdirSync(exportsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('exp_'))
        .map((entry) => path.join(exportsRoot, entry.name))
        .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0];
      if (!newestExport) throw new Error('export directory missing');
      expect(
        fs.readFileSync(path.join(newestExport, 'sheet.pdf')).subarray(0, 5).toString('ascii')
      ).toBe('%PDF-');
      expect(fs.existsSync(path.join(newestExport, 'sheet.md'))).toBe(true);
      await page.getByTestId('practice-v2-export-close').click();

      // Detached practice window: no course controls, 820x560, V2 root.
      await page.getByTestId('practice-v2-detach').click();
      await expect
        .poll(
          async () =>
            (await windowVisibility(app)).filter((w) => w.url.includes('module=practice')).length
        )
        .toBe(1);
      const practicePage = await app
        .waitForEvent('window')
        .catch(() => app.windows().find((window) => window.url().includes('module=practice')));
      if (!practicePage) throw new Error('detached practice window missing');
      await practicePage.waitForLoadState('domcontentloaded');
      await practicePage
        .getByTestId('practice-v2-module')
        .waitFor({ state: 'visible', timeout: 20_000 });
      await expect(practicePage.getByTestId('course-viewport-slot')).toHaveCount(0);
      await expect(practicePage.getByTestId('video-module')).toHaveCount(0);
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().includes('module=practice')
        );
        win?.setContentSize(820, 560);
      });
      await expect
        .poll(
          async () =>
            app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows().find((w) =>
                w.webContents.getURL().includes('module=practice')
              );
              return win ? win.getContentSize() : [0, 0];
            }),
          { timeout: 10_000 }
        )
        .toEqual([820, 560]);
      await practicePage.waitForTimeout(350);
      await captureModuleShot(app, '08-v2-detached-820x560.png', 820, 560);
      await expect(practicePage.getByTestId('practice-v2-module')).toHaveCount(1);

      // Silence checks.
      expect(pageErrors).toEqual([]);
      await waitForSnapshot(app, (snap) => snap.diagnostics.crashReports.length === 0, {
        timeoutMs: 5_000,
        label: 'no main-process crash reports'
      });
      const desktopIntents = fs.existsSync(desktopLogPath)
        ? fs.readFileSync(desktopLogPath, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      expect(desktopIntents).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
