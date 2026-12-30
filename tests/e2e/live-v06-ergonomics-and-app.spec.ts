import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import {
  callTest,
  closeSourceEditor,
  launchApp,
  openVaultSaveFromCompanion,
  openSourceEditor,
  pressSelectionHotkey,
  REPO_ROOT,
  showCardsTab,
  showNotesTab,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type CourseServer,
  type TestSnapshot
} from './helpers';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'v0.6', 'screenshots');
const APP_EXECUTABLE = path.join(
  REPO_ROOT,
  'dist-app',
  'StudyDesk.app',
  'Contents',
  'MacOS',
  'StudyDesk'
);
const FIXED_NOW = '2026-12-25T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
// Local dummy key for the ephemeral mock OpenAI-compatible server (never a real secret).
const MOCK_API_KEY = 'mock-studydesk-v06-dummy-key';
const MOCK_LLM_MODEL = 'mock-paper-1';
const MOCK_DRAFT = [
  '# 二叉树中序遍历 · AI 预整理草稿',
  '',
  '## 随堂要点',
  '- 中序遍历顺序：左子树 → 根 → 右子树（来自随堂笔记与画面摘录）',
  '- 随堂摘录：关键画面摘录 [待证]',
  '',
  '## 缺口与待证',
  '- 未捕获区间与未核实细节保持 [待证]，不补写素材以外的事实。'
].join('\n');

// Keep localhost traffic away from the host proxy.
process.env.NO_PROXY = NO_PROXY_VALUE;

interface MockLlmRequest {
  method: string;
  path: string;
  authorization: string;
  body: string;
}

interface MockLlmServer {
  url: string;
  port: number;
  requests: MockLlmRequest[];
  close: () => Promise<void>;
}

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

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

function fetchWithTimeout(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  timeoutMs = 10_000
): Promise<{ status: number; ok: boolean; text: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`local HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    fetch(url, init)
      .then(async (response) => {
        const text = await response.text();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: response.status, ok: response.ok, text });
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

function startMockLlmServer(): Promise<MockLlmServer> {
  const requests: MockLlmRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const authorization =
        typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      requests.push({
        method: req.method ?? 'GET',
        path: url.pathname,
        authorization,
        body
      });
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const payload = JSON.stringify({
          id: 'mock-completion-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: MOCK_DRAFT },
              finish_reason: 'stop'
            }
          ]
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Cache-Control': 'no-store'
        });
        res.end(payload);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('{"ok":false,"error":"not found"}');
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        port: address.port,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v06-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.6 渐进披露、内嵌截图笔记、AI 预整理、Vault 检索与静默打包验收', () => {
  test('单行工具条 / 内嵌截图预览与 Vault 图片改写 / 键盘工效 / 历史笔记快切 / 渐进披露队列与 AI 预整理 / Vault 检索与阅读器', async () => {
    test.setTimeout(360_000);
    const lesson1Url = courseServer.url;
    const lesson2Url = `${courseServer.url}?p=2`;
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: lesson1Url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let mockLlm: MockLlmServer | null = null;
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.diagnostics.receiver !== null &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 30_000, label: 'v0.6 app ready' }
      );
      // 100% silent non-intrusive: hidden windows + muted speaker output.
      expect(ready.state.outputMuted).toBe(true);
      expect(ready.state.echoEnabled).toBe(false);
      const windowsAtStart = await windowVisibility(app);
      expect(windowsAtStart.length).toBeGreaterThan(0);
      expect(windowsAtStart.every((win) => win.visible === false)).toBe(true);
      expect(ready.diagnostics.crashReports).toEqual([]);
      expect(ready.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);

      // Desktop width >= 1280x800 for all ergonomic checks.
      await setContentSize(app, 1440, 900);
      const resized = await snapshot(app);
      expect(resized.diagnostics.bounds?.window[0] ?? 0).toBeGreaterThanOrEqual(1280);
      expect(resized.diagnostics.bounds?.window[1] ?? 0).toBeGreaterThanOrEqual(800);

      // ---- 1) Single-row notebook toolbar + manual card + inline screenshot embed ----
      await expect(page.locator('.panel-toolbar')).toHaveCount(1);
      await expect(page.locator('.panel-toolbar')).toBeVisible();
      const toolbarBox = await page.locator('.panel-toolbar').boundingBox();
      if (!toolbarBox) throw new Error('panel-toolbar bounding box missing');
      expect(toolbarBox.height).toBeLessThanOrEqual(48);
      expect(toolbarBox.width).toBeGreaterThan(200);

      await callTest(app, 'seek', 4);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 4 && snap.state.playback.currentTime < 9,
        { label: 'seeked to 4s' }
      );
      await pressSelectionHotkey(app);
      await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
      const withCard = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
        timeoutMs: 20_000,
        label: 'manual card created'
      });
      const card = withCard.cards[0];
      if (!card) throw new Error('manual card missing');
      expect(card.track).toBe('manual');
      expect(card.courseUrl).toBe(lesson1Url);
      const cardId = card.id;
      const cardAnchor = card.anchor;
      expect(cardAnchor).toMatch(/^\d+:\d{2}$/);

      // Toolbars must remain single-row even once 入池 + 3 mode tabs are shown.
      const toolbarBoxWithCard = await page.locator('.panel-toolbar').boundingBox();
      if (!toolbarBoxWithCard) throw new Error('panel-toolbar box missing after card');
      expect(toolbarBoxWithCard.height).toBeLessThanOrEqual(48);

      await showCardsTab(page);
      await page.locator('[data-testid="card"]').first().hover();
      await page.getByTestId('card-insert-md').click();
      await showNotesTab(page);
      await expect(
        page.locator(`[data-testid="live-md-editor"] img[src="${card.imageUrl}"]`).first()
      ).toBeVisible({ timeout: 10_000 });
      const mdSourceAfterInsert = await openSourceEditor(page);
      await expect(mdSourceAfterInsert).toHaveValue(/studydesk-card:/, {
        timeout: 10_000
      });
      const markdownAfterInsert = await page
        .getByTestId('lesson-markdown-source')
        .evaluate((el) => (el as HTMLTextAreaElement).value);
      expect(markdownAfterInsert).toContain(`studydesk-card:${cardId}`);
      expect(markdownAfterInsert).toContain('- [');
      expect(markdownAfterInsert).toContain(cardAnchor);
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
        .toContain(`studydesk-card:${cardId}`);

      // v0.7.6 Live Preview: 随堂笔记实时渲染内嵌图片卡片。
      await closeSourceEditor(page);
      await expect(page.getByTestId('live-md-editor')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('live-md-card-image').first()).toBeVisible({
        timeout: 10_000
      });
      await expect
        .poll(async () =>
          page
            .locator('[data-testid="live-md-card-image"] img')
            .first()
            .evaluate(
              (image) =>
                (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
            )
        )
        .toBe(true);
      await page.waitForTimeout(350);
      await captureShot(app, '01-v06-workbench-inline-image-preview.png');

      // 存入 Vault（v0.7.6 固定在 Modal 中打开，保存成功后关闭）。
      await openVaultSaveFromCompanion(page);
      await expect(page.getByTestId('vault-save-modal')).toBeVisible();
      await expect(page.locator('.vault-save-inline')).toBeVisible();
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('二叉树基础');
      await page.getByTestId('vault-save-lesson').fill('第1讲-中序遍历');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      await waitForSnapshot(app, (snap) => snap.state.notes.length >= 1, {
        timeoutMs: 10_000,
        label: 'vault note listed after save'
      });

      // Disk proof: studydesk-card is rewritten to assets/<cardId>.png with real bytes.
      const userNoteRel = 'notes/数据结构/二叉树基础/第1讲-中序遍历.md';
      const userNoteAbs = path.join(vaultDir, ...userNoteRel.split('/'));
      expect(fs.existsSync(userNoteAbs)).toBe(true);
      const userNoteContent = fs.readFileSync(userNoteAbs, 'utf8');
      expect(userNoteContent).not.toContain('studydesk-card:');
      expect(userNoteContent).toContain('organized_by: "user"');
      expect(userNoteContent).toContain('assets/');
      const assetLinkMatch = /assets\/([A-Za-z0-9._-]+\.(?:png|jpg))/.exec(userNoteContent);
      if (!assetLinkMatch?.[1]) throw new Error('vault asset link missing after rewrite');
      const assetName = assetLinkMatch[1];
      expect(assetName.includes(cardId)).toBe(true);
      const assetAbs = path.join(vaultDir, 'notes', '数据结构', '二叉树基础', 'assets', assetName);
      expect(fs.existsSync(assetAbs)).toBe(true);
      const assetBytes = fs.statSync(assetAbs).size;
      expect(assetBytes).toBeGreaterThan(0);

      // ---- 2) Markdown keyboard ergonomics on Lesson B ----
      const addressInput = page.locator('.browser-address-input');
      await addressInput.fill(lesson2Url);
      await addressInput.press('Enter');
      await waitForSnapshot(
        app,
        (snap) => snap.state.course.url === lesson2Url && snap.state.playback.found,
        { timeoutMs: 25_000, label: 'lesson 2 loaded' }
      );
      const liveEditor = page.getByTestId('live-md-editor');
      await expect(liveEditor).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('live-md-empty-placeholder').first().click();
      const mdEditor = page.getByTestId('lesson-markdown-input');
      await mdEditor.fill('# Lesson B');
      await expect(mdEditor).toHaveValue('# Lesson B', { timeout: 10_000 });
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('lesson-markdown-input')).toHaveValue('', {
        timeout: 10_000
      });
      await page.keyboard.type('- item');
      await page.keyboard.press('Tab');
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                (url) => window.studydesk.getLessonNote?.(url) ?? null,
                lesson2Url
              )
            )?.markdown ?? '',
          { timeout: 10_000 }
        )
        .toContain('  - item');
      await page.keyboard.press('Shift+Tab');
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                (url) => window.studydesk.getLessonNote?.(url) ?? null,
                lesson2Url
              )
            )?.markdown ?? '',
          { timeout: 10_000 }
        )
        .not.toContain('  - item');
      await page.keyboard.press('Meta+Shift+T');
      await expect
        .poll(
          async () =>
            /\[\d+:\d{2}\]/.test(
              (
                await page.evaluate(
                  (url) => window.studydesk.getLessonNote?.(url) ?? null,
                  lesson2Url
                )
              )?.markdown ?? ''
            ),
          { timeout: 10_000 }
        )
        .toBe(true);
      await page.waitForTimeout(120);

      // Meta+S must flush immediately and cleanly (no error toast).
      await page.keyboard.press('Meta+S');
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                (url) => window.studydesk.getLessonNote?.(url) ?? null,
                lesson2Url
              )
            )?.markdown ?? '',
          { timeout: 10_000 }
        )
        .toContain('- item');
      const savedLessonB = await page.evaluate(
        (url) => window.studydesk.getLessonNote?.(url) ?? null,
        lesson2Url
      );
      expect(savedLessonB?.markdown ?? '').toContain('# Lesson B');
      expect(/\[\d+:\d{2}\]/.test(savedLessonB?.markdown ?? '')).toBe(true);
      expect(await page.locator('[data-testid="toast"][data-tone="error"]').count()).toBe(0);
      await expect(page.getByTestId('lesson-markdown-notebook')).toContainText('本课草稿已保存', {
        timeout: 10_000
      });

      // Recent lesson notes quick-switcher (2 entries: Lesson A with Vault + Lesson B).
      await page.getByTestId('btn-recent-lesson-notes').click();
      await expect(page.getByTestId('recent-lesson-notes-drawer')).toBeVisible({ timeout: 10_000 });
      const recentItems = page.locator('[data-testid="recent-lesson-note-item"]');
      await expect(recentItems).toHaveCount(2, { timeout: 10_000 });
      const firstRecentText = await recentItems.nth(0).innerText();
      const secondRecentText = await recentItems.nth(1).innerText();
      expect(firstRecentText).toMatch(/\d+ 字/);
      expect(secondRecentText).toMatch(/\d+ 字/);
      const firstIsLessonA = firstRecentText.includes('Vault');
      const secondIsLessonA = secondRecentText.includes('Vault');
      expect(firstIsLessonA !== secondIsLessonA).toBe(true);
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
      await page.waitForTimeout(300);
      await captureShot(app, '02-v06-recent-notes-drawer.png');

      await recentItems.nth(firstIsLessonA ? 0 : 1).click();
      await waitForSnapshot(
        app,
        (snap) => snap.state.course.url === lesson1Url && snap.state.playback.found,
        { timeoutMs: 25_000, label: 'switched back to lesson A from recent notes' }
      );
      const reloadedSource = await openSourceEditor(page);
      await expect(reloadedSource).toHaveValue(/studydesk-card:/, {
        timeout: 15_000
      });
      const reloadedLessonA = await page
        .getByTestId('lesson-markdown-source')
        .evaluate((el) => (el as HTMLTextAreaElement).value);
      expect(reloadedLessonA).toContain(`studydesk-card:${cardId}`);
      await closeSourceEditor(page);

      // ---- 3) Progressive-disclosure DistillQueue + optional AI pre-draft ----
      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.queue-card')).toBeVisible({ timeout: 10_000 });
      const queueBox = await page.locator('.queue-card').boundingBox();
      if (!queueBox) throw new Error('queue-card bounding box missing');
      const viewportHeight = await page.evaluate(() => window.innerHeight);
      expect(queueBox.y).toBeGreaterThanOrEqual(0);
      expect(queueBox.y).toBeLessThan(viewportHeight / 2);
      expect(queueBox.height).toBeGreaterThan(80);
      await expect(page.getByTestId('local-video-path')).toHaveCount(0);
      await expect(page.getByTestId('web-distill-url')).toHaveCount(0);
      await expect(page.getByTestId('promote-manual-task')).toHaveCount(0);

      // Promote Lesson A's manual session into a ready_for_agent task via the drawer.
      await page.getByTestId('open-manual-promote-drawer').click();
      await expect(page.getByTestId('promote-manual-task')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('promote-manual-task').click();
      await expect(page.getByTestId('promote-manual-task')).toHaveCount(0, { timeout: 10_000 });
      const withTask = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.some(
            (task) => task.kind === 'manual_notes' && task.status === 'ready_for_agent'
          ),
        { timeoutMs: 15_000, label: 'manual session promoted into ready_for_agent task' }
      );
      const promotedTask = withTask.state.tasks.find(
        (task) => task.kind === 'manual_notes' && task.status === 'ready_for_agent'
      );
      if (!promotedTask) throw new Error('promoted task missing');
      expect(promotedTask.course).toBe(ready.state.course.title);
      const promotedTaskId = promotedTask.id;
      await expect(page.getByTestId('distill-task-list')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('distill-task-list')).toContainText('手动摘录');
      await expect(page.getByTestId('distill-task-list')).toContainText('待蒸馏');
      await expect(page.getByTestId('btn-task-ai-draft')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
      await page.waitForTimeout(300);
      await captureShot(app, '03-v06-distill-queue-clean.png');

      // Ingest drawers open on demand only.
      await page.getByTestId('open-local-video-drawer').click();
      await expect(page.getByTestId('local-video-path')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('submit-local-video')).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(250);
      await captureShot(app, '04-v06-distill-drawer-open.png');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('local-video-path')).toHaveCount(0, { timeout: 10_000 });

      // Ephemeral mock OpenAI-compatible server (127.0.0.1, port 0).
      mockLlm = await startMockLlmServer();
      const llmSettingsRes = await page.evaluate(
        (input) => window.studydesk.updateSettings(input),
        {
          llm: {
            enabled: true,
            baseUrl: `${mockLlm.url}/v1`,
            apiKey: MOCK_API_KEY,
            model: MOCK_LLM_MODEL
          }
        }
      );
      expect(llmSettingsRes?.ok).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.hasLlmConfigured === true, {
        timeoutMs: 10_000,
        label: 'mock LLM settings active'
      });

      const vaultFilesBeforeAi = listVaultFiles(vaultDir);
      await page.getByTestId('btn-task-ai-draft').click();
      // v0.7 P0-5: the AI draft is written to the private drafts dir first and
      // only enters the Vault after an explicit 「确认发布到 Vault」.
      await expect(page.getByTestId('ai-draft-review-drawer')).toBeVisible({ timeout: 25_000 });
      await expect(page.getByTestId('ai-draft-review-drawer')).toContainText('[待证]');
      expect(listVaultFiles(vaultDir)).toEqual(vaultFilesBeforeAi);
      await page.getByTestId('btn-publish-ai-draft').click();
      await expect(page.getByTestId('ai-draft-review-drawer')).toHaveCount(0, { timeout: 15_000 });
      await expect
        .poll(
          () => {
            for (const file of listVaultFiles(vaultDir)) {
              if (!file.endsWith('.md')) continue;
              try {
                const content = fs.readFileSync(path.join(vaultDir, ...file.split('/')), 'utf8');
                if (/organized_by:\s*"?ai-draft"?\s*$/m.test(content)) return true;
              } catch {
                // A concurrently written file is retried on the next poll.
              }
            }
            return false;
          },
          { timeout: 25_000 }
        )
        .toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.notes.length >= 2, {
        timeoutMs: 25_000,
        label: 'vault notes refreshed with AI draft'
      });

      // Mock LLM received one POST with Lesson A's foreground Markdown content.
      expect(mockLlm.requests.length).toBe(1);
      const llmRequest = mockLlm.requests[0]!;
      expect(llmRequest.method).toBe('POST');
      expect(llmRequest.path).toBe('/v1/chat/completions');
      expect(llmRequest.authorization).toBe(`Bearer ${MOCK_API_KEY}`);
      const llmBody = JSON.parse(llmRequest.body) as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
      };
      expect(llmBody.model).toBe(MOCK_LLM_MODEL);
      const userMessage = (llmBody.messages ?? []).find((message) => message.role === 'user');
      const userPrompt = userMessage?.content ?? '';
      expect(userPrompt).toContain('用户随堂 Markdown 笔记');
      expect(userPrompt).toContain('关键画面摘录');
      expect(userPrompt).toContain(`studydesk-card:${cardId}`);
      expect(userPrompt).toContain(cardAnchor);

      const vaultFilesAfterAi = listVaultFiles(vaultDir);
      const aiDraftRel = vaultFilesAfterAi.find((file) => {
        if (!file.endsWith('.md')) return false;
        const content = fs.readFileSync(path.join(vaultDir, ...file.split('/')), 'utf8');
        return /organized_by:\s*"?ai-draft"?\s*$/m.test(content);
      });
      if (!aiDraftRel) throw new Error('AI draft vault note missing on disk');
      const aiDraftAbs = path.join(vaultDir, ...aiDraftRel.split('/'));
      const aiDraftContent = fs.readFileSync(aiDraftAbs, 'utf8');
      expect(aiDraftContent).toContain('organized_by: "ai-draft"');
      expect(aiDraftContent).toContain('[待证]');
      expect(aiDraftContent).toContain('AI 预整理草稿');
      expect(aiDraftRel).not.toContain('第1讲-中序遍历');

      // The user's saved note must remain untouched by the AI draft write.
      expect(fs.existsSync(userNoteAbs)).toBe(true);
      const userNoteAfterAi = fs.readFileSync(userNoteAbs, 'utf8');
      expect(userNoteAfterAi).toBe(userNoteContent);
      expect(userNoteAfterAi).toContain('organized_by: "user"');

      const taskAfterAi = (await snapshot(app)).state.tasks.find(
        (task) => task.id === promotedTaskId
      );
      expect(taskAfterAi?.status).toBe('ready_for_agent');

      // ---- 4) Vault instant search filter + frontmatter-free reader + clean Settings ----
      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.vault-note-card')).toHaveCount(2, { timeout: 15_000 });
      const vaultSearch = page.getByTestId('vault-search-input');
      await vaultSearch.fill('第1讲');
      await expect(page.locator('.vault-note-card')).toHaveCount(1, { timeout: 10_000 });
      await expect(page.locator('.vault-note-card')).toContainText('第1讲-中序遍历');
      await vaultSearch.fill('');
      await expect(page.locator('.vault-note-card')).toHaveCount(2, { timeout: 10_000 });
      await vaultSearch.fill('AI 预整理');
      await expect(page.locator('.vault-note-card')).toHaveCount(1, { timeout: 10_000 });
      await expect(page.locator('.vault-note-card')).toContainText('AI 预整理');
      await page.locator('.vault-note-card').click();
      await expect(page.getByTestId('vault-reader')).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(
          async () => (await page.getByTestId('vault-reader').innerText()).includes('随堂要点'),
          {
            timeout: 10_000
          }
        )
        .toBe(true);
      const readerText = await page.getByTestId('vault-reader').innerText();
      expect(readerText).toContain('AI 预整理草稿');
      expect(readerText).toContain('[待证]');
      expect(readerText).toContain('关键画面摘录');
      expect(readerText).not.toContain('organized_by:');
      expect(readerText).not.toContain('organized_at:');
      expect(readerText).not.toContain('studydesk: note');
      expect(readerText).not.toContain('source_material:');
      expect(readerText).not.toContain('---');
      await vaultSearch.fill('');
      await expect(page.locator('.vault-note-card')).toHaveCount(2, { timeout: 10_000 });
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 8_000 });
      await page.waitForTimeout(300);
      await captureShot(app, '05-v06-vault-search-reader.png');

      await page.keyboard.press('Escape');
      await expect(page.getByTestId('vault-reader')).toHaveCount(0, { timeout: 5_000 });
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(350);
      await captureShot(app, '06-v06-settings-clean.png');

      // ---- v0.6.2: isolated YAML config path + autoStartOnPlay round-trip ----
      await page.getByTestId('settings-tab-system').click();
      await expect(page.getByTestId('settings-tab-system')).toHaveAttribute(
        'aria-selected',
        'true'
      );
      const configPathText = (await page.getByTestId('settings-config-path').innerText()).trim();
      const expectedConfigPath = path.join(userDataDir, 'config.yaml');
      expect(configPathText).toBe(expectedConfigPath);
      expect(configPathText.endsWith('config.yaml')).toBe(true);
      expect(configPathText.startsWith(userDataDir)).toBe(true);
      expect(configPathText).not.toContain(`${path.sep}.studydesk${path.sep}`);
      expect(configPathText).not.toBe(path.join(os.homedir(), '.studydesk', 'config.yaml'));

      await page.getByTestId('settings-tab-ai').click();
      await expect(page.getByTestId('settings-tab-ai')).toHaveAttribute('aria-selected', 'true');
      const autoStartToggle = page.getByTestId('setting-auto-start-on-play');
      await expect(autoStartToggle).not.toBeChecked();

      // Pause playback before enabling autoStartOnPlay so the opt-in effect cannot
      // start a background distill while this settings test is still running.
      await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
      await waitForSnapshot(app, (snap) => snap.state.playback.paused === true, {
        timeoutMs: 10_000,
        label: 'playback paused before autoStartOnPlay check'
      });
      await autoStartToggle.check();
      await page.getByTestId('save-ai-settings').click();
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.autoStartOnPlay === true, {
        timeoutMs: 10_000,
        label: 'autoStartOnPlay enabled in settings'
      });
      expect(fs.existsSync(expectedConfigPath)).toBe(true);
      const enabledYaml = fs.readFileSync(expectedConfigPath, 'utf8');
      expect(enabledYaml).toContain('autoStartOnPlay: true');

      await page.reload();
      await expect(page.getByTestId('nav-settings')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('settings-tab-ai').click();
      await expect(page.getByTestId('setting-auto-start-on-play')).toBeChecked({
        timeout: 10_000
      });

      // Restore the default so later steps keep their explicit start/stop expectations.
      await page.getByTestId('setting-auto-start-on-play').uncheck();
      await page.getByTestId('save-ai-settings').click();
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.autoStartOnPlay === false, {
        timeoutMs: 10_000,
        label: 'autoStartOnPlay restored to false'
      });
      expect(fs.readFileSync(expectedConfigPath, 'utf8')).toContain('autoStartOnPlay: false');

      // ---- 5) Background distill start/stop responsiveness + reentrancy dedupe ----
      // Offline ASR keeps the silent E2E deterministic (never blocked on local whisper).
      const asrModeSettings = await page.evaluate(() =>
        window.studydesk.updateSettings({ asr: { mode: 'offline' } })
      );
      expect(asrModeSettings?.ok).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.asrMode === 'offline', {
        timeoutMs: 10_000,
        label: 'offline asr mode for distill responsiveness'
      });
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('btn-auto-distill')).toBeVisible({ timeout: 10_000 });
      const beforeDistill = await waitForSnapshot(
        app,
        (snap) => snap.state.course.url === lesson1Url && snap.state.playback.found,
        { timeoutMs: 20_000, label: 'lesson 1 ready for distill responsiveness' }
      );
      expect(beforeDistill.state.autoCapture.active).toBe(false);
      expect(beforeDistill.state.tasks.filter((task) => task.kind === 'web_distill').length).toBe(
        0
      );
      if (beforeDistill.state.playback.paused) {
        await page.evaluate(() => window.studydesk.runWebOp({ op: 'toggle-play' }));
        await waitForSnapshot(app, (snap) => snap.state.playback.paused === false, {
          timeoutMs: 10_000,
          label: 'playback resumed for distill capture'
        });
      }

      // Five synchronous clicks on the pill: only the first may start one recording.
      const rapidClickAt = Date.now();
      await page.evaluate(() => {
        const button = document.querySelector('[data-testid="btn-auto-distill"]');
        if (!button) throw new Error('btn-auto-distill missing');
        for (let index = 0; index < 5; index += 1) (button as HTMLButtonElement).click();
        return true;
      });
      const activeSnap = await waitForSnapshot(
        app,
        (snap) => snap.state.autoCapture.active && Boolean(snap.state.autoCapture.taskId),
        { timeoutMs: 8_000, label: 'background distill active after rapid clicks' }
      );
      const startLatencyMs = Date.now() - rapidClickAt;
      expect(startLatencyMs).toBeLessThan(3_000);
      const runningTaskId = activeSnap.state.autoCapture.taskId ?? '';
      expect(runningTaskId.length).toBeGreaterThan(5);
      expect(activeSnap.state.tasks.filter((task) => task.kind === 'web_distill').length).toBe(1);
      await expect(page.getByTestId('btn-auto-distill')).toHaveAttribute('aria-pressed', 'true', {
        timeout: 10_000
      });
      await waitForSnapshot(
        app,
        (snap) => snap.state.autoCapture.active && snap.state.autoCapture.capturedFrames >= 1,
        { timeoutMs: 20_000, label: 'background distill captured a frame' }
      );

      // Concurrent direct IPC starts for the same lesson dedupe onto the same task.
      const dedupeResults = await page.evaluate(
        (input) => {
          const api = window.studydesk;
          return Promise.all([0, 1, 2, 3, 4].map(() => api.startWebDistill(input)));
        },
        {
          mode: 'auto_capture',
          url: lesson1Url,
          title: '并发后台蒸馏',
          course: '并发后台蒸馏',
          asrMode: 'offline'
        }
      );
      expect(dedupeResults.length).toBe(5);
      for (const result of dedupeResults) {
        expect(result.ok).toBe(true);
        expect(result.task?.id).toBe(runningTaskId);
      }
      const duringDistill = await snapshot(app);
      expect(duringDistill.state.autoCapture.active).toBe(true);
      expect(duringDistill.state.tasks.filter((task) => task.kind === 'web_distill').length).toBe(
        1
      );

      // One click stops immediately without blocking on background finalisation.
      const stopClickAt = Date.now();
      await page.getByTestId('btn-auto-distill').click();
      await waitForSnapshot(app, (snap) => snap.state.autoCapture.active === false, {
        timeoutMs: 8_000,
        label: 'auto distill detached immediately'
      });
      const stopLatencyMs = Date.now() - stopClickAt;
      expect(stopLatencyMs).toBeLessThan(3_000);

      const readySnap = await waitForSnapshot(
        app,
        (snap) => {
          const task = snap.state.tasks.find((item) => item.id === runningTaskId);
          return Boolean(task && task.status === 'ready_for_agent' && task.frameCount >= 1);
        },
        { timeoutMs: 20_000, label: 'stopped web distill task finalized in background' }
      );
      const readyElapsedMs = Date.now() - stopClickAt;
      console.log(
        `[v06-distill-responsiveness] startActive=${startLatencyMs}ms stopDetach=${stopLatencyMs}ms readyAfterStop=${readyElapsedMs}ms dedupedStarts=${dedupeResults.filter((result) => result.ok).length}/5 tasks=${readySnap.state.tasks.filter((task) => task.kind === 'web_distill').length}`
      );
      expect(readySnap.state.tasks.filter((task) => task.kind === 'web_distill').length).toBe(1);
      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('distill-task-list')).toContainText('Web 蒸馏');
      await expect(page.getByTestId('distill-task-list')).toContainText('待蒸馏');
      expect(
        (await snapshot(app)).state.tasks.filter((task) => task.kind === 'web_distill').length
      ).toBe(1);

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      if (mockLlm) await mockLlm.close().catch(() => undefined);
      await app.close();
    }
  });

  test('打包 dist-app/StudyDesk.app · Finder 精简 PATH 静默启动、/api/health、/api/kb/status 与 SIGTERM 干净退出', async () => {
    test.setTimeout(120_000);
    expect(fs.existsSync(APP_EXECUTABLE)).toBe(true);
    const smokeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v06-app-'));
    const appUserData = path.join(smokeRoot, 'userdata');
    const appVault = path.join(smokeRoot, 'vault');
    fs.mkdirSync(appUserData, { recursive: true });
    const configFile = path.join(appUserData, 'config.json');
    const logFile = path.join(appUserData, 'studydesk.log');
    const strippedPath = '/usr/bin:/bin:/usr/sbin:/sbin';
    const child = spawn(APP_EXECUTABLE, [], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: strippedPath,
        STUDYDESK_E2E_SILENT: '1',
        STUDYDESK_USER_DATA: appUserData,
        STUDYDESK_VAULT: appVault,
        STUDYDESK_RECEIVER_PORT: '0',
        NO_PROXY: NO_PROXY_VALUE
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderrText = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      stderrText += error.message;
    });
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const waitForExit = (timeoutMs: number) => {
      return new Promise<Awaited<typeof exitPromise> | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        void exitPromise.then((info) => {
          clearTimeout(timer);
          resolve(info);
        });
      });
    };
    try {
      // Wait ≤20s for config.json with receiverUrl + receiverToken (never print the token).
      let receiverUrl = '';
      let receiverToken = '';
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (fs.existsSync(configFile)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8')) as {
              receiverUrl?: string;
              receiverToken?: string;
            };
            if (parsed.receiverUrl && parsed.receiverToken) {
              receiverUrl = parsed.receiverUrl;
              receiverToken = parsed.receiverToken;
              break;
            }
          } catch {
            // config.json is written atomically; keep polling.
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(receiverUrl.startsWith('http://127.0.0.1:')).toBe(true);
      expect(receiverToken.length).toBeGreaterThanOrEqual(16);
      expect(stderrText.includes(receiverToken)).toBe(false);

      // GET /api/health → 200 { ok: true }.
      const health = await fetchWithTimeout(`${receiverUrl}/api/health`, {}, 10_000);
      expect(health.status).toBe(200);
      const healthBody = JSON.parse(health.text) as { ok?: boolean };
      expect(healthBody.ok).toBe(true);

      // GET /api/kb/status with Bearer auth → 200.
      const kb = await fetchWithTimeout(
        `${receiverUrl}/api/kb/status`,
        { headers: { authorization: `Bearer ${receiverToken}` } },
        10_000
      );
      expect(kb.status).toBe(200);
      const kbBody = JSON.parse(kb.text) as { ok?: boolean };
      expect(kbBody.ok).toBe(true);

      // studydesk.log: clean startup, no crash report; enriched PATH found local tools.
      const logText = fs.readFileSync(logFile, 'utf8');
      expect(logText).toContain('app-started');
      expect(logText).not.toContain('uncaughtException');
      expect(logText).not.toContain('unhandledRejection');
      expect(logText).not.toContain('receiver-start-error');
      const hostWhisperCli =
        fs.existsSync('/opt/homebrew/bin/whisper-cli') ||
        fs.existsSync('/usr/local/bin/whisper-cli');
      if (hostWhisperCli) {
        // Finder PATH has no /opt/homebrew/bin; enrichGuiPath must still find whisper-cli.
        expect(logText).not.toContain('未找到 whisper-cli');
      }
      const startedEntry = logText
        .split('\n')
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.type === 'app-started');
      expect(startedEntry?.vaultPath).toBe(appVault);
      if (hostWhisperCli) {
        expect(String(startedEntry?.transcriberDetail ?? '').length).toBeGreaterThan(0);
      }
      expect(stderrText.includes(receiverToken)).toBe(false);

      // SIGTERM → clean exit within 10s.
      child.kill('SIGTERM');
      const exitInfo = await waitForExit(10_000);
      if (!exitInfo) throw new Error('packaged app did not exit within 10s of SIGTERM');
      expect(exitInfo.code === 0 || exitInfo.code === null || exitInfo.signal === 'SIGTERM').toBe(
        true
      );
    } finally {
      try {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          if (!(await waitForExit(5_000))) {
            // Surface a failed forced shutdown even while cleaning up a failed smoke test.
            // eslint-disable-next-line no-unsafe-finally
            throw new Error(`packaged app PID ${child.pid} did not exit after SIGKILL`);
          }
        }
      } finally {
        fs.rmSync(smokeRoot, { recursive: true, force: true });
      }
    }
  });
});
