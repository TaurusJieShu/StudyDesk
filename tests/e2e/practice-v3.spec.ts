import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import { PRACTICE_V3_NO_IDEA_TAG_ID } from '../../src/shared/practiceV3Contract';
import {
  callTest,
  launchApp,
  snapshot,
  waitForSnapshot,
  windowVisibility,
  type TestSnapshot
} from './helpers';

const FIXED_NOW = new Date(2026, 11, 28, 10, 0, 0);
const SCREENSHOT_DIR = '/tmp/studydesk-wqs-v1-screenshots';
const SCREENSHOT_NAMES = [
  '01-arena-overview.png',
  '02-arena-mcq-active.png',
  '03-results-instant.png',
  '04-issues-fullscreen-flow.png',
  '05-blackboard-batch-compare.png'
] as const;

interface SeededPracticeV3 {
  answeredIssueReply: string;
  questionCount: number;
  blackboardTitle: string;
}

let tmpRoot = '';
let vaultDir = '';
let userDataDir = '';
let desktopLogPath = '';
let seeded: SeededPracticeV3;

function assertNonBlankPng(filePath: string): { width: number; height: number; bytes: number } {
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
  page: Page,
  name: (typeof SCREENSHOT_NAMES)[number]
): Promise<void> {
  expect(SCREENSHOT_NAMES).toContain(name);
  await page.waitForTimeout(150);
  await app.evaluate(async ({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const win =
      windows.find((item) => {
        const url = item.webContents.getURL();
        return url.includes('index.html') && !url.includes('module=');
      }) ?? windows[0];
    if (!win || win.isDestroyed()) throw new Error('main window missing for repaint');
    win.webContents.invalidate();
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  });
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{ path: string; bytes: number }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  const png = assertNonBlankPng(outPath);
  expect(png.width).toBe(2880);
  expect(png.height).toBe(1800);
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
}

async function waitForToastGone(page: Page): Promise<void> {
  const toast = page.locator('.pv3-toast');
  await page.waitForTimeout(400);
  if ((await toast.count()) > 0) {
    await toast.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
  }
}

async function waitForToastCycleGone(page: Page): Promise<void> {
  const selector = '.pv3-toast, [data-testid="toast"]';
  const appearedDeadline = Date.now() + 2_500;
  while (Date.now() < appearedDeadline) {
    if ((await page.locator(selector).count()) > 0) break;
    await page.waitForTimeout(100);
  }
  await page
    .waitForFunction((query) => document.querySelectorAll(query).length === 0, selector, {
      timeout: 7_000
    })
    .catch(() => undefined);
  await page.waitForTimeout(150);
}

function seedPracticeV3(targetUserDataDir: string): SeededPracticeV3 {
  const dbPath = path.join(targetUserDataDir, 'store', 'studydesk.db');
  const clock = { value: new Date(FIXED_NOW.getTime()) };
  const service = new PracticeV3Service({
    dbPath,
    userDataDir: targetUserDataDir,
    now: () => new Date(clock.value.getTime())
  });
  try {
    const customTag = service.saveTag({
      key: 'cross_subject_rate',
      label: '跨科易混',
      color: '#3b82f6',
      shortcut: 'm',
      operationId: 'seed-tag-cross-subject'
    });
    const questions = [
      {
        subject: '数学',
        module: '函数',
        chapter: '二次函数',
        topic: '区间最值',
        type: 'single' as const,
        stem: '函数 f(x)=x²-4x+3 在区间 [0,4] 上的最小值出现在哪个 x？',
        options: ['x=0', 'x=1', 'x=2', 'x=4'],
        answer: 'C',
        analysis: '配方得 f(x)=(x-2)²-1，顶点在 x=2 且属于区间 [0,4]。',
        difficulty: 2,
        status: 'reviewed' as const
      },
      {
        subject: '物理',
        module: '运动学',
        chapter: '匀变速直线运动',
        topic: '自由落体',
        type: 'single' as const,
        stem: '物体做自由落体运动（忽略空气阻力），下落过程中保持不变的物理量是？',
        options: ['速度', '加速度', '动能', '位移'],
        answer: 'B',
        analysis: '物体只受重力，加速度恒为重力加速度 g。',
        difficulty: 1,
        status: 'reviewed' as const
      },
      {
        subject: '化学',
        module: '反应原理',
        chapter: '反应速率',
        topic: '催化剂',
        type: 'single' as const,
        stem: '下列操作中，能加快过氧化氢分解速率且不改变生成氧气总量的是？',
        options: ['降低温度', '加入二氧化锰', '加水稀释', '减少过氧化氢'],
        answer: 'B',
        analysis: '催化剂降低活化能，加快反应速率但不改变反应物总量。',
        difficulty: 2,
        status: 'reviewed' as const
      },
      {
        subject: '生物',
        module: '代谢',
        chapter: '光合作用',
        topic: '光反应',
        type: 'single' as const,
        stem: '在植物叶肉细胞中，光反应阶段直接产生的物质不包括下列哪一项？',
        options: ['ATP', 'NADPH', '氧气', '二氧化碳'],
        answer: 'D',
        analysis: '光反应产生 ATP、NADPH 和 O₂；CO₂ 在暗反应中被固定。',
        difficulty: 2,
        status: 'reviewed' as const
      },
      {
        subject: '地理',
        module: '自然地理',
        chapter: '大气',
        topic: '气温垂直变化',
        type: 'single' as const,
        stem: '同纬度地区，通常海拔越高气温越低，主要原因是？',
        options: ['太阳辐射减弱', '地面辐射减弱', '大气逆辐射增强', '地球自转加快'],
        answer: 'B',
        analysis: '海拔升高，空气稀薄，吸收地面长波辐射较少。',
        difficulty: 3,
        status: 'reviewed' as const
      },
      {
        subject: '数学',
        module: '计数',
        chapter: '排列组合',
        topic: '组合',
        type: 'single' as const,
        stem: '从 5 名同学中任选 2 人参加同一项活动，不同的选法共有多少种？',
        options: ['10', '15', '20', '25'],
        answer: 'A',
        analysis: '组合数 C(5,2)=10，不区分顺序。',
        difficulty: 2,
        status: 'reviewed' as const
      },
      {
        subject: '数学',
        module: '导数',
        chapter: '导数应用',
        topic: '切线斜率',
        type: 'single' as const,
        stem: '曲线 y=x² 在点 (2,4) 处的切线斜率是？',
        options: ['1', '2', '4', '8'],
        answer: 'C',
        analysis: "y'=2x，在 x=2 处斜率为 4。",
        difficulty: 3,
        status: 'reviewed' as const
      },
      {
        subject: '物理',
        module: '运动学',
        chapter: '位置与速度',
        topic: '瞬时速度',
        type: 'single' as const,
        stem: '某质点沿直线运动，位移 x(t)=t²（单位：m、s），t=2 s 时的瞬时速度是？',
        options: ['1 m/s', '2 m/s', '4 m/s', '8 m/s'],
        answer: 'C',
        analysis: "v(t)=x'(t)=2t，t=2 s 时 v=4 m/s。",
        difficulty: 3,
        status: 'reviewed' as const
      },
      {
        subject: '化学',
        module: '反应速率',
        chapter: '速率表示',
        topic: '化学计量数',
        type: 'single' as const,
        stem: '对于反应 2A→B，某时刻 A 的浓度变化率为 0.4 mol/(L·s)，此时用 B 表示的瞬时反应速率为？',
        options: ['0.1 mol/(L·s)', '0.2 mol/(L·s)', '0.4 mol/(L·s)', '0.8 mol/(L·s)'],
        answer: 'B',
        analysis: 'v(B)=v(A)/2=0.2 mol/(L·s)，速率之比等于化学计量数之比。',
        difficulty: 3,
        status: 'reviewed' as const
      }
    ];
    const ids: string[] = [];
    for (const [index, question] of questions.entries()) {
      clock.value = new Date(FIXED_NOW.getTime() + index * 1000);
      const saved = service.saveQuestions({
        questions: [question],
        operationId: `seed-question-${index}`
      });
      const id = saved.items[0]?.id;
      if (!id) throw new Error(`seed question ${index} was not persisted`);
      ids.push(id);
    }
    clock.value = new Date(FIXED_NOW.getTime() + 60_000);
    const [q1, , , , , , q7, q8, q9] = ids as string[];

    // One judged paper with a wrong answer -> one auto-created, Answer-replied issue.
    const paperA = service.createPaper({
      source: 'custom',
      questionIds: [q1],
      title: '基础热身小练'
    });
    const draftA = service.saveDraft(paperA.paper.id, {
      expectedDraftVersion: paperA.paper.draftVersion,
      items: [
        {
          questionId: q1,
          userAnswer: 'B',
          excludedOptions: [0, 3],
          tagIds: [PRACTICE_V3_NO_IDEA_TAG_ID, customTag.id],
          notes: [
            {
              kind: 'note',
              quoteText: '配方看顶点',
              body: '先配方成 (x-2)²-1，再看区间是否包含顶点。'
            }
          ],
          activeSeconds: 24,
          timingCoverage: 'full'
        }
      ]
    });
    const submittedA = service.submitPaper(paperA.paper.id, {
      expectedDraftVersion: draftA.draftVersion,
      operationId: 'seed-paper-a-submit'
    });
    if (submittedA.summary.issuesCreated !== 1) throw new Error('expected one auto issue');
    const pending = service.listIssues({ status: 'pending' });
    const issue = pending.items[0];
    if (!issue) throw new Error('seed issue missing');
    const answeredIssueReply =
      '先把 f(x) 配方为 (x-2)²-1，顶点横坐标是 2；2 落在 [0,4] 内，所以最小值为 f(2)=-1。';
    service.updateIssue(issue.id, {
      expectedVersion: issue.version,
      status: 'answered',
      body: answeredIssueReply,
      actor: 'agent',
      operationId: 'seed-answer-q1'
    });

    // Three related "instantaneous rate" questions, all correctly answered so their
    // attempts enrich the blackboard cards without creating extra issues.
    const paperB = service.createPaper({
      source: 'custom',
      questionIds: [q7, q8, q9],
      title: '瞬时变化率对照'
    });
    const draftB = service.saveDraft(paperB.paper.id, {
      expectedDraftVersion: paperB.paper.draftVersion,
      items: [
        {
          questionId: q7,
          userAnswer: 'C',
          excludedOptions: [0, 1],
          tagIds: ['tag_builtin_confused', customTag.id],
          notes: [{ kind: 'note', body: '先求导，再把 x=2 代入导函数。' }],
          activeSeconds: 18,
          timingCoverage: 'full'
        },
        {
          questionId: q8,
          userAnswer: 'C',
          excludedOptions: [0, 1],
          tagIds: ['tag_builtin_hesitant', customTag.id],
          notes: [{ kind: 'note', body: '位移对时间求导得到瞬时速度。' }],
          activeSeconds: 21,
          timingCoverage: 'full'
        },
        {
          questionId: q9,
          userAnswer: 'B',
          excludedOptions: [2, 3],
          tagIds: ['tag_builtin_confused'],
          notes: [{ kind: 'note', body: '速率之比等于化学计量数之比，别漏除以 2。' }],
          activeSeconds: 26,
          timingCoverage: 'full'
        }
      ]
    });
    const submittedB = service.submitPaper(paperB.paper.id, {
      expectedDraftVersion: draftB.draftVersion,
      operationId: 'seed-paper-b-submit'
    });
    if (submittedB.summary.issuesCreated !== 0) {
      throw new Error('blackboard fixture should not create issues');
    }

    const blackboardTitle = '瞬时变化率三视角';
    const batch = service.manageBlackboard({
      action: 'create_batch',
      title: blackboardTitle,
      category: '跨学科·易混',
      summary:
        '导数、瞬时速度与反应速率都在描述瞬时变化率：数学看切线斜率，物理看位移对时间的导数，化学要按化学计量数换算。',
      sortOrder: 1,
      createdBy: 'agent',
      operationId: 'seed-batch-create'
    });
    service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [
        {
          questionId: q7,
          position: 1,
          compareNote: '切线斜率 = 函数在该点的瞬时变化率。',
          pinnedBy: 'agent'
        },
        {
          questionId: q8,
          position: 2,
          compareNote: '瞬时速度 = 位移对时间的导数，注意单位。',
          pinnedBy: 'agent'
        },
        {
          questionId: q9,
          position: 3,
          compareNote: '反应速率之比 = 化学计量数之比，别漏除以系数。',
          pinnedBy: 'agent'
        }
      ],
      operationId: 'seed-batch-pin'
    });
    return { answeredIssueReply, questionCount: ids.length, blackboardTitle };
  } finally {
    service.close();
  }
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-practice-v3-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  desktopLogPath = path.join(tmpRoot, 'desktop.log');
  fs.mkdirSync(path.join(vaultDir, 'notes'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.rmSync(SCREENSHOT_DIR, { recursive: true, force: true });
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  seeded = seedPracticeV3(userDataDir);
});

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Practice V3 静默全链路与截图取证', () => {
  test('默认 V3、极速作答、秒出结果、疑问心流与黑板批次对照', async () => {
    test.setTimeout(60_000);
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: {
        STUDYDESK_E2E_SILENT: '1',
        STUDYDESK_NOW: FIXED_NOW.toISOString(),
        STUDYDESK_E2E_DESKTOP_LOG: desktopLogPath
      }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const initial = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.plugins.length === 7 &&
          snap.state.plugins.every((plugin) => plugin.state === 'active'),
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
      await page.waitForFunction(() => Boolean(window.studydesk?.practiceV3));
      const bridgeInfo = await page.evaluate(() => {
        const practiceV3 = window.studydesk?.practiceV3;
        return {
          keys: Object.keys(practiceV3 ?? {}).sort(),
          aliasKeys: Object.keys(window.studyDesk?.practiceV3 ?? {}).sort()
        };
      });
      expect(bridgeInfo.keys).toHaveLength(24);
      expect(bridgeInfo.keys).toEqual(
        expect.arrayContaining([
          'getOverview',
          'listQuestions',
          'saveQuestions',
          'getQuestionContext',
          'createPaper',
          'getPaper',
          'saveDraft',
          'uploadAnswerImage',
          'submitPaper',
          'recordResults',
          'correctAttempt',
          'listIssues',
          'createIssue',
          'updateIssue',
          'getBlackboard',
          'manageBlackboard',
          'listTags',
          'saveTag',
          'listStudySets',
          'saveStudySet',
          'manageReview',
          'getAnalytics',
          'getPreferences',
          'savePreferences'
        ])
      );
      expect(bridgeInfo.aliasKeys).toEqual(bridgeInfo.keys);
      await setWindowSize(app, 1440, 900);

      await page.getByTestId('nav-practice').click();
      await expect(page.getByTestId('practice-host')).toHaveAttribute('data-version', 'v3');
      await expect(page.getByTestId('pv3-root')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-arena-overview')).toBeVisible({ timeout: 20_000 });
      const startButton = page.getByRole('button', { name: /开始新题（5 题）/ });
      await expect(startButton).toBeEnabled({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-root')).toContainText('错题系统');
      await waitForToastGone(page);
      await page.waitForTimeout(500);
      await captureMainShot(app, page, '01-arena-overview.png');
      const heroColors = await startButton.evaluate((element) => {
        const style = getComputedStyle(element);
        return { color: style.color, background: style.backgroundColor, opacity: style.opacity };
      });
      expect(heroColors).toEqual({
        color: 'rgb(255, 253, 249)',
        background: 'rgb(31, 111, 92)',
        opacity: '1'
      });
      await startButton.hover();
      await expect
        .poll(() => startButton.evaluate((element) => getComputedStyle(element).backgroundColor))
        .toBe('rgb(23, 85, 72)');
      expect(await startButton.evaluate((element) => getComputedStyle(element).color)).toBe(
        'rgb(255, 253, 249)'
      );

      // Turn off single-choice auto-advance so one question can show its full answering state.
      const autoSwitch = page.getByRole('switch', { name: /单选选中后自动切下一题/ });
      if ((await autoSwitch.getAttribute('aria-checked')) === 'true') {
        await autoSwitch.click();
        await expect(autoSwitch).toHaveAttribute('aria-checked', 'false');
      }
      await startButton.click();
      await expect(page.getByTestId('pv3-arena')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('.pv3-question-stem')).toContainText('自由落体');

      // Right-click excludes an option; choose an answer, a flexible tag, and a note.
      const excludedOption = page.locator('.pv3-options .pv3-option[data-code="D"]');
      await excludedOption.click({ button: 'right' });
      await expect(excludedOption).toHaveAttribute('data-excluded', 'true');
      const answerOption = page.locator('.pv3-options .pv3-option[data-code="B"]');
      await answerOption.click();
      await expect(answerOption).toHaveAttribute('aria-checked', 'true');
      const hesitantTag = page
        .locator('.pv3-tag-section .pv3-tag-chip')
        .filter({ hasText: '犹豫' });
      await hesitantTag.click();
      await expect(hesitantTag).toHaveAttribute('aria-pressed', 'true');
      await page.locator('#pv3-quick-note').fill('自由落体只受重力，加速度恒为 g，与质量无关。');
      await page.waitForTimeout(700);
      await expect(page.getByTestId('pv3-arena')).toBeVisible();
      const activePrimaryStyles = await page.evaluate(() =>
        [...document.querySelectorAll('.pv3-root .pv3-btn--primary')].map((element) => {
          const style = getComputedStyle(element);
          return { text: element.textContent?.trim() ?? '', color: style.color };
        })
      );
      expect(activePrimaryStyles.length).toBeGreaterThanOrEqual(2);
      for (const entry of activePrimaryStyles) {
        expect(entry.color, entry.text).toBe('rgb(255, 253, 249)');
      }
      await captureMainShot(app, page, '02-arena-mcq-active.png');

      // Answer the remaining four questions correctly so the submitted paper is clean.
      for (const code of ['B', 'D', 'B', 'A']) {
        await page.getByRole('button', { name: /下一题/ }).click();
        const option = page.locator(`.pv3-options .pv3-option[data-code="${code}"]`);
        await expect(option).toBeVisible();
        await option.click();
        await expect(option).toHaveAttribute('aria-checked', 'true');
      }

      // Submit -> instant results page.
      await page
        .locator('.pv3-arena-toolbar')
        .getByRole('button', { name: '交卷', exact: true })
        .click();
      await expect(page.getByTestId('pv3-results')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-results')).toContainText('交卷结果 · 秒出');
      await expect(page.getByTestId('pv3-results')).toContainText('100%');
      const disabledPrimary = page.locator('.pv3-pin-bar__actions .pv3-btn--primary:disabled');
      await expect(disabledPrimary).toHaveCount(1);
      expect(
        await disabledPrimary.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            color: style.color,
            background: style.backgroundColor,
            opacity: style.opacity
          };
        })
      ).toEqual({
        color: 'rgb(255, 253, 249)',
        background: 'rgb(36, 125, 104)',
        opacity: '1'
      });
      await waitForToastCycleGone(page);
      await captureMainShot(app, page, '03-results-instant.png');

      // Issue flow: answered issue shows answer + Agent reply on the same screen.
      await page.locator('.pv3-tabs [data-tab="issues"]').click();
      await expect(page.getByTestId('pv3-issues-flow')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-issue-focus')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-issue-focus')).toContainText('正确答案与解析');
      await expect(page.getByTestId('pv3-issue-focus')).toContainText(seeded.answeredIssueReply);
      await waitForToastGone(page);
      await page.waitForTimeout(300);
      const flowVisibility = await page.evaluate(() => {
        const scrollElement = document.querySelector<HTMLElement>(
          '[data-testid="pv3-issue-scroll"]'
        );
        const scroll = scrollElement?.getBoundingClientRect();
        const card = document
          .querySelector('[data-testid="pv3-issue-focus"]')
          ?.getBoundingClientRect();
        const stem = document
          .querySelector('.pv3-flow-question .pv3-question-stem')
          ?.getBoundingClientRect();
        const optionA = document
          .querySelector('.pv3-flow-options .pv3-flow-option[data-code="A"]')
          ?.getBoundingClientRect();
        const actions = [...document.querySelectorAll('.pv3-flow-card__actions button')].map(
          (button) => {
            const element = button as HTMLButtonElement;
            const rect = element.getBoundingClientRect();
            return {
              text: (element.textContent ?? '').replace(/\s+/g, ' ').trim(),
              disabled: element.disabled,
              top: rect.top,
              bottom: rect.bottom,
              left: rect.left,
              right: rect.right
            };
          }
        );
        const answer = document.querySelector('.pv3-flow-answer')?.getBoundingClientRect();
        const replies = document.querySelector('.pv3-flow-replies')?.getBoundingClientRect();
        if (!scrollElement || !scroll || !card || !stem || !optionA || !answer || !replies) {
          throw new Error('flow sections missing');
        }
        return {
          scrollTopOffset: scrollElement.scrollTop,
          scrollTop: scroll.top,
          scrollBottom: scroll.bottom,
          cardTop: card.top,
          cardBottom: card.bottom,
          stemTop: stem.top,
          stemBottom: stem.bottom,
          optionATop: optionA.top,
          optionABottom: optionA.bottom,
          actions,
          answerTop: answer.top,
          answerBottom: answer.bottom,
          repliesTop: replies.top,
          repliesBottom: replies.bottom
        };
      });
      expect(flowVisibility.scrollTopOffset).toBe(0);
      expect(flowVisibility.cardTop).toBeGreaterThanOrEqual(flowVisibility.scrollTop);
      expect(flowVisibility.stemTop).toBeGreaterThanOrEqual(flowVisibility.scrollTop);
      expect(flowVisibility.stemBottom).toBeGreaterThan(flowVisibility.stemTop);
      expect(flowVisibility.optionABottom).toBeLessThanOrEqual(flowVisibility.scrollBottom + 1);
      expect(flowVisibility.answerTop).toBeGreaterThanOrEqual(flowVisibility.scrollTop);
      expect(flowVisibility.answerBottom).toBeLessThanOrEqual(flowVisibility.scrollBottom + 1);
      expect(flowVisibility.repliesTop).toBeGreaterThanOrEqual(flowVisibility.scrollTop);
      expect(flowVisibility.repliesBottom).toBeLessThanOrEqual(flowVisibility.scrollBottom + 1);
      expect(
        flowVisibility.actions.some(
          (action) => action.text.includes('已理解，下一条') && !action.disabled
        )
      ).toBe(true);
      expect(
        flowVisibility.actions.some(
          (action) => action.text.includes('贴入黑板') && !action.disabled
        )
      ).toBe(true);
      for (const action of flowVisibility.actions) {
        expect(action.top).toBeGreaterThanOrEqual(flowVisibility.scrollTop);
        expect(action.bottom).toBeLessThanOrEqual(flowVisibility.scrollBottom + 1);
      }
      await captureMainShot(app, page, '04-issues-fullscreen-flow.png');

      // Blackboard: batch header + multi-column cards + expanded answers + one-click batch drill.
      await page.locator('.pv3-tabs [data-tab="blackboard"]').click();
      await expect(page.getByTestId('pv3-blackboard')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('pv3-blackboard')).toContainText(seeded.blackboardTitle);
      await expect(page.getByTestId('pv3-blackboard')).toContainText('一起刷这一批（3 题）');
      expect(
        await page.getByRole('button', { name: /一起刷这一批（3 题）/ }).evaluate((element) => {
          const style = getComputedStyle(element);
          return { color: style.color, background: style.backgroundColor };
        })
      ).toEqual({ color: 'rgb(255, 253, 249)', background: 'rgb(31, 111, 92)' });
      const boardCards = page.locator('.pv3-board-grid .pv3-board-card');
      await expect(boardCards).toHaveCount(3);
      await page.getByRole('button', { name: '展开本批全部答案对照' }).click();
      await expect(
        page.locator('.pv3-board-grid .pv3-board-card[data-expanded="true"]')
      ).toHaveCount(3);
      await expect(page.getByTestId('pv3-blackboard')).toContainText('折叠本批全部答案对照');
      await page.locator('.pv3-board__scroll').evaluate((element) => {
        const container = element.getBoundingClientRect();
        const summary = element.querySelector('.pv3-board-summary')?.getBoundingClientRect();
        if (!summary) throw new Error('blackboard batch header missing');
        // Keep 16px of breathing room above the batch header.
        element.scrollTop = Math.max(0, summary.top - container.top - 16);
      });
      await waitForToastGone(page);
      await page.waitForTimeout(300);
      const boardVisibility = await page.evaluate(() => {
        const scroll = document.querySelector('.pv3-board__scroll')?.getBoundingClientRect();
        const summary = document.querySelector('.pv3-board-summary')?.getBoundingClientRect();
        const title = document.querySelector('.pv3-board-summary__title')?.getBoundingClientRect();
        const batchAction = [...document.querySelectorAll('.pv3-board-summary__actions button')]
          .find((button) => button.textContent?.includes('一起刷这一批'))
          ?.getBoundingClientRect();
        const cards = [...document.querySelectorAll('.pv3-board-grid .pv3-board-card')];
        const answers = cards.map((card) =>
          card.querySelector('.pv3-board-answer')?.getBoundingClientRect()
        );
        if (!scroll || !summary || !title || !batchAction || answers.some((answer) => !answer)) {
          throw new Error('blackboard comparison sections missing');
        }
        return {
          scrollTop: scroll.top,
          scrollBottom: scroll.bottom,
          summaryTop: summary.top,
          summaryBottom: summary.bottom,
          titleTop: title.top,
          batchActionTop: batchAction.top,
          batchActionBottom: batchAction.bottom,
          answerTops: answers.map((answer) => answer?.top ?? 0),
          answerBottoms: answers.map((answer) => answer?.bottom ?? 0)
        };
      });
      expect(boardVisibility.summaryBottom).toBeGreaterThan(boardVisibility.scrollTop);
      expect(boardVisibility.summaryTop).toBeGreaterThanOrEqual(boardVisibility.scrollTop + 15);
      expect(boardVisibility.titleTop).toBeGreaterThanOrEqual(boardVisibility.scrollTop);
      expect(boardVisibility.batchActionTop).toBeGreaterThanOrEqual(boardVisibility.scrollTop);
      expect(boardVisibility.batchActionBottom).toBeLessThanOrEqual(
        boardVisibility.scrollBottom + 1
      );
      expect(boardVisibility.answerTops[0]).toBeGreaterThanOrEqual(boardVisibility.scrollTop);
      expect(boardVisibility.answerBottoms[0]).toBeLessThanOrEqual(
        boardVisibility.scrollBottom + 1
      );
      expect(boardVisibility.answerBottoms[1]).toBeLessThanOrEqual(
        boardVisibility.scrollBottom + 1
      );
      await captureMainShot(app, page, '05-blackboard-batch-compare.png');

      // One-click legacy control group, then back to V3.
      await page.locator('.pv3-switch-legacy').click();
      await expect(page.getByTestId('practice-module')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-host')).toHaveAttribute('data-version', 'legacy');
      await page.getByTestId('practice-host-v3').click();
      await expect(page.getByTestId('practice-host-confirm')).toBeVisible();
      await page.getByTestId('practice-host-confirm-switch').click();
      await expect(page.getByTestId('pv3-root')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('practice-host')).toHaveAttribute('data-version', 'v3');

      expect(pageErrors).toEqual([]);
      const finalSnapshot = await snapshot(app);
      expect(finalSnapshot.diagnostics.crashReports).toEqual([]);
      const windows = await windowVisibility(app);
      expect(windows.every((win) => win.visible === false)).toBe(true);
      expect(windows.filter((win) => win.url.includes('index.html'))).toHaveLength(1);
      if (fs.existsSync(desktopLogPath)) {
        expect(fs.readFileSync(desktopLogPath, 'utf8').trim()).toBe('');
      }
    } finally {
      await app.close();
    }
  });
});
