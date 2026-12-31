import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  callTest,
  closeSourceEditor,
  courseEval,
  launchApp,
  openVaultSaveFromCompanion,
  openSourceEditor,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
  showCardsTab,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type CourseServer,
  type TestSnapshot
} from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'v0.5', 'screenshots');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs');
const FIXED_NOW = '2026-12-24T22:50:00+08:00';
const LESSON1_MARKDOWN = '# 第一课要点\n\n- 中序遍历核心规律 [0:06]';
const MANUAL_NOTE = '中序遍历：左 → 根 → 右';

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

function parseToolResult(result: McpToolResult): Record<string, unknown> {
  if (result.isError) {
    throw new Error(
      `MCP tool returned isError: ${result.content[0]?.text ?? JSON.stringify(result)}`
    );
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result has no text content');
  return JSON.parse(text) as Record<string, unknown>;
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

async function captureShot(
  app: ElectronApplication,
  name: string,
  minWidth = 1200,
  minHeight = 700
): Promise<{ width: number; height: number; bytes: number }> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  expect(result.bytes).toBeGreaterThan(15_000);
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
  // Screenshot capture must never make a window visible or steal focus.
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
  return { width: png.width, height: png.height, bytes: result.bytes };
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<TestSnapshot> {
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
  return waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === width && snap.diagnostics.bounds.window[1] === height,
    { timeoutMs: 10_000, label: `window resized to ${width}x${height}` }
  );
}

async function assertCleanTopbar(page: Page, expectedSection: string): Promise<void> {
  const topbar = page.locator('header.topbar');
  await expect(topbar).toHaveClass(/is-clean-context/);
  await expect(topbar.locator('.topbar-section')).toHaveText(expectedSection);
  await expect(topbar.locator('.course-title')).toHaveCount(0);
  await expect(topbar.locator('.time-readout')).toHaveCount(0);
  await expect(topbar.locator('[data-testid="course-zoom-controls"]')).toHaveCount(0);
  await expect(topbar.locator('[data-testid="toggle-webops-bar"]')).toHaveCount(0);
  const text = await topbar.innerText();
  expect(text).not.toContain('12.2 二叉树的中序遍历');
  expect(text).not.toContain('换课');
  expect(text).not.toContain('Chrome 联动');
  expect(text).not.toContain('连接 Agent');
  expect(text).not.toContain('后台蒸馏');
}

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v05-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.5 双轨 IA · 静默全链路', () => {
  test('Shell 瘦身、倍速/静音、双轨隔离、跨课回跳、5 页设置、离线 ASR、KB 与 MCP 56 核心工具', async () => {
    test.setTimeout(360_000);
    const lesson1Url = courseServer.url;
    const lesson2Url = `${courseServer.url}?p=2`;
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: lesson1Url,
      env: { STUDYDESK_NOW: FIXED_NOW }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let client: McpStdioClient | null = null;
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.diagnostics.receiver !== null &&
          snap.state.plugins.every((plugin) => plugin.state === 'active'),
        { timeoutMs: 30_000, label: 'v0.5 app ready' }
      );
      const day = ready.state.day;
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      expect(ready.state.outputMuted).toBe(true);
      expect(ready.state.echoEnabled).toBe(false);
      expect(ready.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      const windowsAtStart = await windowVisibility(app);
      expect(windowsAtStart.length).toBeGreaterThan(0);
      expect(windowsAtStart.every((win) => win.visible === false)).toBe(true);

      client = new McpStdioClient(MCP_SCRIPT, {
        STUDYDESK_USER_DATA: userDataDir,
        STUDYDESK_API_URL: receiver.url,
        STUDYDESK_TOKEN: receiver.token
      });
      const init = await client.requestResult<Record<string, unknown>>('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'studydesk-v05-qa', version: '0.5.0' }
      });
      expect(init.serverInfo).toMatchObject({ name: 'studydesk-notes' });
      const toolList = await client.requestResult<{ tools: Array<{ name: string }> }>(
        'tools/list',
        {}
      );
      expect(toolList.tools).toHaveLength(56);
      const toolNames = toolList.tools.map((tool) => tool.name);
      expect(toolNames).toContain('search_knowledge_base');
      expect(toolNames).toContain('get_manifest');

      // 1) Shell slimdown & element hierarchy.
      const brand = page.locator('.brand-home-btn');
      await expect(brand.locator('svg')).toHaveCount(1);
      await expect(brand.locator('svg')).toBeVisible();
      expect(await brand.locator('svg path, svg circle, svg rect').count()).toBeGreaterThanOrEqual(
        4
      );
      await expect(brand.getByText('学', { exact: true })).toHaveCount(0);
      const brandDirectText = await brand.evaluate((element) =>
        Array.from(element.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent ?? '')
          .join('')
          .trim()
      );
      expect(brandDirectText).toBe('');

      const sidebar = page.getByTestId('sidebar-nav');
      for (const id of ['home', 'workbench', 'tasks', 'vault', 'pdf', 'practice']) {
        await expect(page.getByTestId(`nav-${id}`)).toBeVisible();
      }
      for (const id of ['video', 'notes', 'agent']) {
        await expect(page.getByTestId(`nav-${id}`)).toHaveCount(0);
      }
      await expect(sidebar.locator('.snav-group .nav-item')).toHaveCount(6);
      await expect(sidebar.locator('.snav-agent-btn')).toHaveCount(0);
      // v0.7.5 adds the ⌘K retrieval button next to Settings in the sidebar footer.
      await expect(sidebar.locator('.snav-foot .nav-item')).toHaveCount(1);
      await expect(page.getByTestId('nav-search-palette')).toHaveAttribute('aria-label', /检索/);
      await expect(page.getByTestId('nav-settings')).toContainText('设置');

      // HomeModule is the default landing surface; continue into the course workbench.
      await expect(page.locator('[data-testid="studydesk-home"]')).toBeVisible();
      await expect(page.getByRole('button', { name: '继续学习' })).toBeVisible();
      await page.getByRole('button', { name: '继续学习' }).click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 25_000, label: 'v0.5 course ready on workbench' }
      );

      await page.evaluate(() => localStorage.setItem('studydesk.practice.uiVersion', 'legacy'));
      await page.getByTestId('nav-practice').click();
      await expect(page.getByTestId('practice-module')).toBeVisible();
      await expect(page.getByTestId('course-viewport-slot')).toHaveCount(0);
      await assertCleanTopbar(page, '错题');
      await page.waitForTimeout(300);
      await captureShot(app, '02-v05-practice-clean-topbar.png');

      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible();
      await assertCleanTopbar(page, '笔记库');
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.found && !snap.state.playback.paused,
        { timeoutMs: 20_000, label: 'course playing on workbench' }
      );

      // Manual card via S + foreground Markdown notebook.
      const mdInput = await openSourceEditor(page);
      await mdInput.fill(LESSON1_MARKDOWN);
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                (url) => window.studydesk.getLessonNote?.(url) ?? null,
                lesson1Url
              )
            )?.markdown ?? '',
          { timeout: 10_000 }
        )
        .toContain('# 第一课要点');

      await callTest(app, 'seek', 4);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 4.2 && snap.state.playback.currentTime < 9,
        { label: 'seeked to 4s' }
      );
      await pressSelectionHotkey(app);
      await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
      const withManualCard = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
        label: 'manual card created'
      });
      const manualCard = withManualCard.cards[0];
      if (!manualCard) throw new Error('manual card missing');
      expect(manualCard.track).toBe('manual');
      expect(manualCard.courseUrl).toBe(lesson1Url);
      await showCardsTab(page);
      await expect(page.locator('[data-testid="note-input"]')).toBeFocused();
      await page.locator('[data-testid="note-input"]').focus();
      await page.locator('[data-testid="note-input"]').fill(MANUAL_NOTE);
      await page.locator('[data-testid="note-input"]').press('Enter');
      await waitForSnapshot(app, (snap) => snap.cards[0]?.note === MANUAL_NOTE, {
        label: 'manual note saved'
      });

      await expect(page.locator('.current-tag')).toHaveCount(0);
      const footnote = page.locator('.card-footnote .anchor-button.footnote-time');
      await expect(footnote).toHaveCount(1);
      await expect(footnote).toContainText(manualCard.anchor);
      expect(await footnote.evaluate((el) => el.closest('.card-footnote') !== null)).toBe(true);
      expect(await footnote.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(93, 83, 71)');
      const footnotePosition = await page
        .locator('[data-testid="card"]')
        .first()
        .evaluate((card) => {
          const time = card.querySelector('.card-footnote .anchor-button.footnote-time');
          if (!time) throw new Error('footnote time missing');
          const cardRect = card.getBoundingClientRect();
          const timeRect = time.getBoundingClientRect();
          return {
            cardCenterX: cardRect.x + cardRect.width / 2,
            cardCenterY: cardRect.y + cardRect.height / 2,
            timeX: timeRect.x,
            timeY: timeRect.y,
            rightGap: cardRect.right - timeRect.right,
            bottomGap: cardRect.bottom - timeRect.bottom
          };
        });
      expect(footnotePosition.timeX).toBeGreaterThan(footnotePosition.cardCenterX);
      expect(footnotePosition.timeY).toBeGreaterThan(footnotePosition.cardCenterY);
      expect(footnotePosition.rightGap).toBeGreaterThanOrEqual(0);
      expect(footnotePosition.rightGap).toBeLessThan(40);
      expect(footnotePosition.bottomGap).toBeGreaterThanOrEqual(0);
      expect(footnotePosition.bottomGap).toBeLessThan(40);

      // 2) Audio output mute toggle + 0.5x–3.0x speed controls.
      await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
      await waitForSnapshot(app, (snap) => snap.state.playback.paused === true, {
        label: 'paused for mute toggle'
      });
      const muteButton = page.getByTestId('btn-output-mute');
      await expect(muteButton).toHaveAttribute('aria-pressed', 'true');
      await muteButton.click();
      await waitForSnapshot(app, (snap) => snap.state.outputMuted === false, {
        label: 'output unmuted while paused'
      });
      await expect(muteButton).toHaveAttribute('aria-pressed', 'false');
      await muteButton.click();
      await waitForSnapshot(app, (snap) => snap.state.outputMuted === true, {
        label: 'output muted again'
      });
      await expect(muteButton).toHaveAttribute('aria-pressed', 'true');
      await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
      await waitForSnapshot(app, (snap) => snap.state.playback.paused === false, {
        label: 'resumed after mute toggle'
      });

      const speedSteps: Array<{ button: 'btn-speed-up' | 'btn-speed-down'; expected: number }> = [
        { button: 'btn-speed-up', expected: 1.25 },
        { button: 'btn-speed-up', expected: 1.5 },
        { button: 'btn-speed-down', expected: 1.25 },
        { button: 'btn-speed-down', expected: 1 },
        { button: 'btn-speed-down', expected: 0.75 }
      ];
      for (const step of speedSteps) {
        await page.getByTestId(step.button).click();
        await waitForSnapshot(
          app,
          (snap) => Math.abs(snap.state.browserNav.playbackRate - step.expected) < 0.001,
          { label: `playbackRate ${step.expected}` }
        );
        const liveRate = await courseEval<number>(
          app,
          'Number(document.querySelector("video")?.playbackRate ?? 0)'
        );
        expect(liveRate).toBeCloseTo(step.expected, 2);
        await expect(
          page.getByTestId('btn-speed-rate').locator('.stable-action-button__label')
        ).toHaveText(`${step.expected}x`);
      }
      await page.getByTestId('btn-speed-up').click();
      await waitForSnapshot(app, (snap) => snap.state.browserNav.playbackRate === 1, {
        label: 'playbackRate restored to 1x'
      });

      // 3) Background auto-distill → dual-track separation.
      await page.getByTestId('btn-auto-distill').click();
      await waitForSnapshot(
        app,
        (snap) => snap.state.autoCapture.active && snap.state.autoCapture.capturedFrames >= 1,
        { timeoutMs: 20_000, label: 'background auto-distill captured frames' }
      );
      await expect
        .poll(
          () => readStoredCards(userDataDir, day).filter((card) => card.track === 'distill').length,
          { timeout: 20_000 }
        )
        .toBeGreaterThanOrEqual(1);
      await expect(page.locator('[data-testid="card"]')).toHaveCount(1);
      const running = await snapshot(app);
      const distillCards = running.cards.filter((card) => card.track === 'distill');
      expect(distillCards.length).toBeGreaterThanOrEqual(1);
      expect(running.cards.filter((card) => card.track !== 'distill')).toHaveLength(1);
      expect(distillCards.every((card) => card.courseUrl === lesson1Url)).toBe(true);
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
      await page.waitForTimeout(250);
      await captureShot(app, '01-v05-workbench-fox-dualtrack.png');

      // 4) Navigate to Lesson 2 → auto-finalize, isolation, cross-lesson navigate-then-seek.
      const addressInput = page.locator('.browser-address-input');
      await addressInput.fill(lesson2Url);
      await addressInput.press('Enter');
      await waitForSnapshot(
        app,
        (snap) => snap.state.course.url === lesson2Url && snap.state.playback.found,
        { timeoutMs: 25_000, label: 'lesson 2 loaded' }
      );
      const finalized = await waitForSnapshot(
        app,
        (snap) =>
          !snap.state.autoCapture.active &&
          snap.state.tasks.some(
            (task) =>
              task.kind === 'web_distill' &&
              task.sourceUrl === lesson1Url &&
              task.status === 'ready_for_agent' &&
              Boolean(task.packId)
          ),
        { timeoutMs: 25_000, label: 'lesson 1 distill auto-finalized' }
      );
      const lesson1Task = finalized.state.tasks.find(
        (task) =>
          task.kind === 'web_distill' &&
          task.sourceUrl === lesson1Url &&
          task.status === 'ready_for_agent' &&
          Boolean(task.packId)
      );
      if (!lesson1Task?.packId) throw new Error('lesson 1 distill task pack missing');
      expect(lesson1Task.frameCount).toBeGreaterThanOrEqual(1);

      const storedAfterSwitch = readStoredCards(userDataDir, day);
      const storedDistill = storedAfterSwitch.filter((card) => card.track === 'distill');
      expect(storedDistill.length).toBeGreaterThanOrEqual(1);
      expect(storedDistill.every((card) => card.courseUrl === lesson1Url)).toBe(true);
      expect(storedDistill.some((card) => card.courseUrl.includes('p=2'))).toBe(false);

      const lesson2Source = await openSourceEditor(page);
      await expect(lesson2Source).toHaveValue('', { timeout: 10_000 });
      await closeSourceEditor(page);
      await showCardsTab(page);
      await expect(page.getByTestId('lesson-empty-state')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('scope-all-day').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="card"]')).toHaveAttribute(
        'data-other-lesson',
        'true'
      );
      await expect(page.getByTestId('card-lesson-pill')).toBeVisible();
      const crossFootnote = page.locator(
        '.card-footnote .anchor-button.footnote-time.is-cross-lesson'
      );
      await expect(crossFootnote).toHaveCount(1);
      await expect(crossFootnote).toHaveText(/^切回 \d+:\d{2} ↗$/);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
      await page.waitForTimeout(250);
      await captureShot(app, '07-v05-cross-lesson-isolation.png');

      await crossFootnote.click();
      const backOnLesson1 = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.course.url === lesson1Url &&
          snap.state.playback.found &&
          snap.state.playback.currentTime >= manualCard.anchorSeconds - 1 &&
          snap.state.playback.currentTime < manualCard.anchorSeconds + 5,
        { timeoutMs: 30_000, label: 'cross-lesson navigate-then-seek' }
      );
      expect(backOnLesson1.state.course.url).toBe(lesson1Url);
      const lesson1Reloaded = await openSourceEditor(page);
      await expect(lesson1Reloaded).toHaveValue(/# 第一课要点/, {
        timeout: 10_000
      });

      // VPM get_manifest must carry the foreground lesson note.
      const manifest = parseToolResult(
        await client.callTool('get_manifest', { pack: lesson1Task.packId })
      );
      expect(manifest.pack).toBe(lesson1Task.packId);
      const foregroundNote = manifest.foreground_note as
        { markdown?: string; chars?: number } | undefined;
      expect(foregroundNote?.markdown).toContain('# 第一课要点');
      expect(foregroundNote?.markdown).toContain('中序遍历核心规律');

      // 1-click 「存入 Vault」 writes a real Markdown note.
      await openVaultSaveFromCompanion(page);
      await expect(page.locator('.vault-save-inline')).toBeVisible();
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('数据结构（第 3 版）');
      await page.getByTestId('vault-save-lesson').fill('12.2 二叉树的中序遍历');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      await waitForSnapshot(app, (snap) => snap.state.notes.length >= 1, {
        timeoutMs: 10_000,
        label: 'vault note listed after 1-click save'
      });
      const vaultFiles = listVaultFiles(vaultDir);
      const savedRel = vaultFiles.find(
        (file) => file.includes('12.2 二叉树的中序遍历') && file.endsWith('.md')
      );
      if (!savedRel) throw new Error(`vault note missing: ${JSON.stringify(vaultFiles)}`);
      const savedMarkdown = fs.readFileSync(path.join(vaultDir, ...savedRel.split('/')), 'utf8');
      expect(savedMarkdown).toContain('# 第一课要点');

      // 5) Dedicated 5-tab Settings.
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible();
      await assertCleanTopbar(page, '设置');
      const tabs: Array<[string, string]> = [
        ['asr', '转写模式'],
        ['ai', '后台自动蒸馏默认策略'],
        ['kb', '本地知识库状态'],
        ['connections', '连接外部 Agent（本机 MCP · 核心工具与可选样本工具）'],
        ['system', '品牌动物图标']
      ];
      for (const [id, marker] of tabs) {
        await page.getByTestId(`settings-tab-${id}`).click();
        await expect(page.getByTestId(`settings-tab-${id}`)).toHaveAttribute(
          'aria-selected',
          'true'
        );
        await expect(page.getByTestId('settings-module')).toContainText(marker);
      }

      // ASR tab: offline mode + OpenAI config screenshot, then save offline.
      await page.getByTestId('settings-tab-asr').click();
      await page.getByTestId('asr-mode-offline').click();
      await expect(page.getByTestId('asr-mode-offline')).toHaveClass(/is-selected/);
      await page.getByTestId('asr-provider-openai-api').click();
      await expect(page.getByTestId('settings-module')).toContainText('OpenAI 兼容 API');
      await expect(page.locator('input[type="password"]').first()).toBeVisible();
      await page.waitForTimeout(250);
      await captureShot(app, '03-v05-settings-asr.png');
      await page.getByTestId('asr-provider-local-whisper').click();
      await page.getByTestId('save-asr-settings').click();
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.settingsSummary?.asrMode === 'offline' &&
          snap.state.settingsSummary?.asrProvider === 'local-whisper',
        { timeoutMs: 10_000, label: 'offline ASR setting saved' }
      );

      // KB tab: reindex + search hits.
      await page.getByTestId('settings-tab-kb').click();
      await page.getByTestId('btn-kb-reindex').click();
      await expect
        .poll(
          async () => {
            const status = await page.evaluate(() => window.studydesk.getKbStatus?.() ?? null);
            return status ? status.lessonNoteCount : 0;
          },
          { timeout: 20_000 }
        )
        .toBeGreaterThanOrEqual(1);
      const kbStatus = await page.evaluate(() => window.studydesk.getKbStatus?.() ?? null);
      expect(kbStatus?.chunkCount ?? 0).toBeGreaterThan(0);
      expect(kbStatus?.noteCount ?? 0).toBeGreaterThanOrEqual(1);
      await page.getByTestId('kb-search-input').fill('中序遍历');
      await page.getByTestId('kb-search-submit').click();
      await expect(page.locator('.kb-hit-list .kb-hit-row').first()).toBeVisible({
        timeout: 10_000
      });
      await expect(page.locator('.kb-hit-list')).toContainText('中序遍历');
      await page.waitForTimeout(300);
      await captureShot(app, '04-v05-settings-kb.png');

      // MCP stdio search_knowledge_base hits the same KB.
      const kbToolResult = parseToolResult(
        await client.callTool('search_knowledge_base', { query: '中序遍历', limit: 5 })
      );
      const kbHits = kbToolResult.hits as Array<Record<string, unknown>> | undefined;
      expect(Array.isArray(kbHits)).toBe(true);
      expect((kbHits ?? []).length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(kbHits)).toContain('中序遍历');

      // Connections tab: MCP 53 core tools + Chrome bridge.
      await page.getByTestId('settings-tab-connections').click();
      await expect(page.getByTestId('btn-reveal-chrome-ext')).toBeVisible();
      await expect(page.getByTestId('settings-module')).toContainText('Chrome 扩展联动');
      await page.getByTestId('agent-run-check').click();
      const agentCheck = page.getByTestId('agent-check-output');
      await expect(agentCheck).toContainText('连接自检通过', { timeout: 30_000 });
      await expect(agentCheck).toContainText('MCP 工具：56 个', { timeout: 30_000 });
      await expect(agentCheck).toContainText('search_knowledge_base');
      await setContentSize(app, 1500, 1180);
      await page.waitForTimeout(350);
      await captureShot(app, '05-v05-settings-connections.png', 2800, 2200);
      await setContentSize(app, 1500, 920);

      // System tab: logo fox → owl → fox persistence + plugin health.
      await page.getByTestId('settings-tab-system').click();
      for (const logo of ['fox', 'owl', 'bear', 'cat']) {
        await expect(page.getByTestId(`logo-pick-${logo}`)).toBeVisible();
      }
      await expect(page.getByTestId('logo-pick-fox')).toHaveClass(/is-selected/);
      await page.getByTestId('logo-pick-owl').click();
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.brandLogo === 'owl', {
        timeoutMs: 10_000,
        label: 'owl logo applied'
      });
      const owlSettings = await page.evaluate(
        () => window.studydesk.getSettings?.() ?? Promise.resolve(null)
      );
      expect(owlSettings?.appearance.brandLogo).toBe('owl');
      await page.getByTestId('logo-pick-fox').click();
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.brandLogo === 'fox', {
        timeoutMs: 10_000,
        label: 'fox logo restored'
      });
      const foxSettings = await page.evaluate(
        () => window.studydesk.getSettings?.() ?? Promise.resolve(null)
      );
      expect(foxSettings?.appearance.brandLogo).toBe('fox');
      // v0.7.5 registers the 7th plugin: Flashcards (Obsidian SR + FSRS-4.5).
      await page.getByTestId('open-plugin-health').click();
      await expect(page.getByTestId('plugin-health-modal')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.plugin-status-list .plugin-row')).toHaveCount(7);
      await expect(page.locator('.plugin-status-list')).toContainText('闪卡与 FSRS 复习');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('plugin-health-modal')).toHaveCount(0);
      await setContentSize(app, 1500, 1180);
      await page.waitForTimeout(350);
      await captureShot(app, '06-v05-settings-system-logos.png', 2800, 2200);
      await setContentSize(app, 1500, 920);

      // 6) Offline background distill + runOfflineAsr via nav-tasks.
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
      await waitForSnapshot(
        app,
        (snap) => snap.state.course.url === lesson1Url && snap.state.playback.found,
        { timeoutMs: 20_000, label: 'lesson 1 ready for offline distill' }
      );
      await page.getByTestId('btn-auto-distill').click();
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.autoCapture.active &&
          snap.state.autoCapture.asrMode === 'offline' &&
          snap.state.autoCapture.capturedFrames >= 1,
        { timeoutMs: 20_000, label: 'offline auto-distill active' }
      );
      await page.waitForTimeout(4_000);
      await page.getByTestId('btn-auto-distill').click();
      const offlineReady = await waitForSnapshot(
        app,
        (snap) => {
          const task = snap.state.tasks.find(
            (item) =>
              item.kind === 'web_distill' &&
              item.asrMode === 'offline' &&
              item.sourceUrl === lesson1Url &&
              item.status === 'ready_for_agent'
          );
          return Boolean(task && (task.pendingAudioChunks ?? 0) >= 1);
        },
        { timeoutMs: 30_000, label: 'offline distill task pending audio chunks' }
      );
      const offlineTask = offlineReady.state.tasks.find(
        (item) =>
          item.kind === 'web_distill' &&
          item.asrMode === 'offline' &&
          item.sourceUrl === lesson1Url &&
          item.status === 'ready_for_agent'
      );
      if (!offlineTask) throw new Error('offline distill task missing');

      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible();
      // The offline task's ASR action is the stable UI contract; the list copy
      // itself intentionally does not embed the technical mode string.
      await expect(page.getByTestId('distill-task-list')).toContainText(offlineTask.title);
      const offlineButton = page.getByTestId('btn-run-offline-asr');
      await expect(offlineButton).toBeVisible();
      await page.waitForTimeout(300);
      await captureShot(app, '08-v05-tasks-offline-asr.png');
      await offlineButton.click();
      const transcribed = await waitForSnapshot(
        app,
        (snap) => {
          const task = snap.state.tasks.find((item) => item.id === offlineTask.id);
          return Boolean(task && (task.pendingAudioChunks ?? 0) === 0);
        },
        { timeoutMs: 90_000, intervalMs: 500, label: 'offline ASR completed' }
      );
      const transcribedTask = transcribed.state.tasks.find((item) => item.id === offlineTask.id);
      expect(transcribedTask?.coverageNote ?? '').toContain('离线 ASR');
      expect(transcribedTask?.error).toBeNull();
      const transcribedCards = readStoredCards(userDataDir, day);
      expect(
        transcribedCards.some(
          (card) =>
            card.track === 'distill' &&
            card.courseUrl === lesson1Url &&
            Boolean(card.audio) &&
            card.transcript.length > 0
        )
      ).toBe(true);

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      client?.close();
      await app.close();
    }
  });
});
