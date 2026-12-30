import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  callTest,
  launchApp,
  openVaultSaveFromCompanion,
  readStoredCards,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type TestSnapshot
} from './helpers';
import { seedStoreFromSample } from './packSeed';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'v0.7.5', 'screenshots');
const FIXED_NOW = '2026-12-25T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';

// Seeded from tests/fixtures/vault-sample (3 PNG frames + 13 transcript lines + 30s WAV).
const SAMPLE_DAY = '2026-12-24';
const SAMPLE_COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const SAMPLE_URL = 'http://127.0.0.1:55111/course.html';
const SAMPLE_LESSON = '12.2 二叉树的中序遍历';
const OBSERVABLE_TASK_ID = 'task_v075_observable';
const RAW_COVERAGE_NOTE = 'sensitivity=medium, 轮询 1500ms, duration_s=813.876s';
const FG_NOTE_MARKDOWN = [
  '# 随堂笔记 · 二叉树中序遍历',
  '',
  '- 中序遍历：左子树 → 根节点 → 右子树',
  '- 递归实现：先左，再根，最后右'
].join('\n');

const VAULT_NOTE_TITLE = '第5讲 反向传播与链式法则';
const VAULT_NOTE_REL = 'notes/深度学习/神经网络/第5讲-反向传播.md';
const VAULT_NOTE_MARKDOWN = [
  '---',
  'subject: 深度学习',
  'course: 神经网络',
  'lesson: 第5讲-反向传播',
  '---',
  '',
  `# ${VAULT_NOTE_TITLE}`,
  '',
  '反向传播依靠链式法则逐层求导。',
  '链式法则：复合函数求导 = 外层导数 × 内层导数。',
  '链式法则的工程实现就是反向传播。',
  ''
].join('\n');

const FLASHCARD_NOTE_REL = 'notes/深度学习/神经网络/第5讲-反向传播-闪卡.md';
const FLASHCARD_NOTE_MARKDOWN = [
  '---',
  'subject: 深度学习',
  'course: 神经网络',
  'lesson: 第5讲-反向传播',
  '---',
  '',
  '# 第5讲 反向传播闪卡',
  '',
  '#flashcards',
  '',
  '反向传播::利用链式法则计算梯度',
  ''
].join('\n');

// Keep localhost traffic away from the host proxy.
process.env.NO_PROXY = NO_PROXY_VALUE;

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function waitForAppReady(
  app: ElectronApplication,
  options: { needPlayback?: boolean } = {}
): Promise<TestSnapshot> {
  return waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.receiver !== null &&
      snap.state.plugins.length > 0 &&
      snap.state.plugins.every((plugin) => plugin.state === 'active') &&
      (options.needPlayback
        ? snap.state.playback.found && snap.state.playback.currentTime > 0.5
        : true),
    { timeoutMs: 30_000, label: 'v0.7.5 app ready' }
  );
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<TestSnapshot> {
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
  return waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === width && snap.diagnostics.bounds.window[1] === height,
    { timeoutMs: 10_000, label: `window resized to ${width}x${height}` }
  );
}

async function captureShot(
  app: ElectronApplication,
  name: string,
  minWidth = 2880,
  minHeight = 1800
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

async function expectSilentAndClean(app: ElectronApplication, pageErrors: string[]): Promise<void> {
  const finalSnap = await snapshot(app);
  expect(finalSnap.diagnostics.crashReports).toEqual([]);
  expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
  expect(finalSnap.state.outputMuted).toBe(true);
  expect(pageErrors).toEqual([]);
  expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
}

function imagesLoaded(page: Page, selector: string): Promise<boolean> {
  return page
    .locator(selector)
    .evaluateAll((images) =>
      images.every(
        (image) =>
          (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
      )
    );
}

function seedObservableTask(userDataDir: string): void {
  seedStoreFromSample(userDataDir);
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const taskStore = new TaskStore(store.dbPath);
  taskStore.init();
  try {
    store.saveLessonNote({
      courseUrl: SAMPLE_URL,
      courseTitle: SAMPLE_LESSON,
      day: SAMPLE_DAY,
      markdown: FG_NOTE_MARKDOWN
    });
    const task = taskStore.createTask({
      id: OBSERVABLE_TASK_ID,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: '12.2 二叉树的中序遍历 · 手动速记',
      subject: '数据结构',
      course: SAMPLE_COURSE,
      lesson: SAMPLE_LESSON,
      sourceUrl: SAMPLE_URL,
      day: SAMPLE_DAY,
      progress: 100,
      progressLabel: '手动速记已登记，等待 Agent 蒸馏',
      frameCount: 3,
      segmentCount: 13,
      durationSeconds: 813.876,
      coverageNote: RAW_COVERAGE_NOTE,
      asrMode: 'realtime',
      asrProvider: 'local-whisper',
      audioChunkCount: 1
    });
    taskStore.recordAudioChunk({
      taskId: task.id,
      cardId: '20261224-224421-092f',
      chunkIndex: 0,
      startSec: 0,
      endSec: 30,
      audioRelPath: 'audio/2026-12-24/20261224-224421-092f.wav',
      status: 'ok',
      segments: [],
      source: 'manual-notes'
    });
  } finally {
    taskStore.close();
    store.close();
  }
}

function createChainRulePdf(targetPath: string): void {
  const script = [
    'import sys',
    'import fitz',
    'out_path = sys.argv[1]',
    'doc = fitz.open()',
    'page = doc.new_page(width=595, height=842)',
    'page.insert_textbox(fitz.Rect(72, 96, 523, 430), "反向传播 · 链式法则\\n复合函数求导：外层导数 × 内层导数\\n链式法则让梯度逐层回传。", fontsize=20, fontname="china-s", lineheight=1.4)',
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
  expect(fs.statSync(targetPath).size).toBeGreaterThan(500);
}

async function getLessonNoteMarkdown(page: Page, courseUrl: string): Promise<string> {
  const note = await page.evaluate(
    (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
    courseUrl
  );
  return note?.markdown ?? '';
}

function findVaultNoteFiles(root: string, relative = ''): string[] {
  const dir = path.join(root, relative);
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...findVaultNoteFiles(root, rel));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(rel);
  }
  return files.sort();
}

beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(() => {
  // Screenshot output directory is created on demand by the E2E run.
});

describe('v0.7.5 可观察 UX 静默 E2E：待蒸馏素材观察 / Chrome 配对令牌 / ⌘K 检索 / 闪卡 / F1+F2 回归', () => {
  test('Observable Distill Queue + Task Material Inspector：人类摘要隐藏开发者术语、真实缩略图、画廊/老师原话/笔记覆盖率与二步删帧', async () => {
    test.setTimeout(300_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-observable-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    seedObservableTask(userDataDir);
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      const withTask = await waitForSnapshot(app, (snap) => snap.state.tasks.length === 1, {
        timeoutMs: 20_000,
        label: 'seeded observable task listed'
      });
      expect(withTask.state.tasks[0]?.coverageNote).toBe(RAW_COVERAGE_NOTE);
      await setContentSize(app, 1440, 900);

      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      const taskRow = page.locator('.task-row').first();
      await expect(taskRow).toBeVisible({ timeout: 10_000 });

      // 1) Human summary card: raw developer telemetry is hidden inside the collapsed <details>.
      const visibleText = await taskRow.innerText();
      for (const token of ['sensitivity=', 'duration_s=', '轮询 1500ms']) {
        expect(visibleText).not.toContain(token);
      }
      expect(visibleText).toContain('3 张画面');
      expect(visibleText).toContain('已转写 13 句');
      await expect(taskRow.locator('.task-human-headline')).toBeVisible();
      const techDetails = taskRow.locator('details.task-tech-details');
      await expect(techDetails).toHaveCount(1);
      expect(await techDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
      const techText = (await techDetails.locator('.material-tech-copy').textContent()) ?? '';
      expect(techText).toContain('sensitivity=medium');
      expect(techText).toContain('轮询 1500ms');
      expect(techText).toContain('duration_s=813.876s');

      // 2) Inline thumbnail strip renders real images from the store assets.
      const thumbStrip = page.getByTestId('task-thumb-strip');
      await expect(thumbStrip).toBeVisible({ timeout: 15_000 });
      await thumbStrip.scrollIntoViewIfNeeded();
      await expect(thumbStrip.locator('img')).toHaveCount(3, { timeout: 15_000 });
      await expect
        .poll(() => imagesLoaded(page, '[data-testid="task-thumb-strip"] img'), {
          timeout: 15_000
        })
        .toBe(true);
      await page.waitForTimeout(300);
      await captureShot(app, '01-observable-distill-queue.png');

      // 3) Task Material Inspector drawer: gallery → transcripts → note/coverage → delete frame.
      await page.getByTestId('btn-inspect-task').click();
      const drawer = page.getByTestId('task-material-drawer');
      await expect(drawer).toBeVisible({ timeout: 15_000 });
      const frameGrid = page.getByTestId('inspector-frame-grid');
      await expect(frameGrid).toBeVisible({ timeout: 15_000 });
      await expect(frameGrid.locator('.material-frame-card')).toHaveCount(3);
      await expect
        .poll(() => imagesLoaded(page, '[data-testid="inspector-frame-grid"] img'), {
          timeout: 15_000
        })
        .toBe(true);
      await expect(drawer).toContainText(SAMPLE_LESSON);

      await page.getByTestId('inspector-tab-transcripts').click();
      const transcriptList = page.getByTestId('inspector-transcript-list');
      await expect(transcriptList).toBeVisible({ timeout: 10_000 });
      await expect(transcriptList.locator('.material-transcript-row')).toHaveCount(13);
      await expect(transcriptList).toContainText('同学们好');

      await page.getByTestId('inspector-tab-note').click();
      await expect(page.locator('.material-fg-note-box')).toContainText(
        '中序遍历：左子树 → 根节点 → 右子树'
      );
      await expect(page.locator('.coverage-visual-box')).toContainText('音频时间轴覆盖率');

      await page.getByTestId('inspector-tab-frames').click();
      await expect(frameGrid).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(250);
      await captureShot(app, '02-task-material-inspector.png');

      const inspectBefore = (await page.evaluate(
        (id) => window.studydesk.tasks.inspect(id),
        OBSERVABLE_TASK_ID
      )) as { frames: Array<{ cardId: string }>; totalFrames: number };
      expect(inspectBefore.totalFrames).toBe(3);
      const targetCardId = inspectBefore.frames[1]?.cardId;
      if (!targetCardId) throw new Error('second frame missing before delete');

      const targetFrame = frameGrid.locator('.material-frame-card').nth(1);
      await targetFrame.locator('button.icon-button.danger').click();
      const confirmDelete = page.getByRole('button', { name: '确认删帧' });
      await expect(confirmDelete).toBeVisible({ timeout: 5_000 });
      await confirmDelete.click();
      await expect(page.getByTestId('inspector-tab-frames')).toContainText('画面画廊 (2)', {
        timeout: 15_000
      });
      await expect(frameGrid.locator('.material-frame-card')).toHaveCount(2, { timeout: 10_000 });
      await expect
        .poll(
          async () =>
            (
              (await page.evaluate(
                (id) => window.studydesk.tasks.inspect(id),
                OBSERVABLE_TASK_ID
              )) as { totalFrames: number }
            ).totalFrames,
          { timeout: 10_000 }
        )
        .toBe(2);
      const remaining = readStoredCards(userDataDir, SAMPLE_DAY);
      expect(remaining).toHaveLength(2);
      expect(remaining.some((row) => row.id === targetCardId)).toBe(false);

      console.log(
        `[v075-observable] frames=3→2 transcripts=13 hiddenJargon=ok thumbs=3 rawCoverageOnlyInDetails=true`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Settings Chrome 配对令牌卡片：默认掩码、DOM 无明文、二步热轮换后旧令牌 401 / 新令牌 200（不重启）', async () => {
    test.setTimeout(240_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-pairing-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      const oldToken = receiver.token;
      await setContentSize(app, 1440, 900);

      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('settings-tab-connections').click();
      await expect(page.getByTestId('settings-tab-connections')).toHaveAttribute(
        'aria-selected',
        'true'
      );

      const tokenCard = page.getByTestId('chrome-pairing-token-card');
      await expect(tokenCard).toBeVisible({ timeout: 10_000 });
      const tokenDisplay = page.getByTestId('pairing-token-display');
      await expect(tokenDisplay).toBeVisible();
      await expect
        .poll(async () => (await tokenDisplay.innerText()).trim().length, { timeout: 10_000 })
        .toBeGreaterThan(0);

      // Default state is masked (8 bullets + last 4 chars, never the full token).
      const masked = (await tokenDisplay.innerText()).trim();
      expect(masked.startsWith('••••••••')).toBe(true);
      expect(masked).not.toBe(oldToken);
      expect(masked.includes(oldToken)).toBe(false);
      expect(masked.length).toBeLessThan(oldToken.length);
      const bodyBefore = await page.evaluate(() => document.body.innerText);
      expect(bodyBefore).not.toContain(oldToken);
      expect(bodyBefore).toContain('Chrome 扩展本地配对令牌');
      await expect(page.getByTestId('btn-copy-pairing-token')).toBeVisible();
      await expect(page.getByTestId('btn-toggle-pairing-token')).toBeVisible();
      await expect(page.getByTestId('btn-rotate-pairing-token')).toBeVisible();

      await page.waitForTimeout(250);
      await captureShot(app, '03-settings-pairing-token.png');

      // Live HTTP before rotation: health 200, protected KB route 200 with the old token.
      const healthBefore = await fetch(`${receiver.url}/api/health`);
      expect(healthBefore.status).toBe(200);
      const kbBefore = await fetch(`${receiver.url}/api/kb/status`, {
        headers: { authorization: `Bearer ${oldToken}` }
      });
      expect(kbBefore.status).toBe(200);
      // NOTE: the receiver has no `/api/cards` route (404 even with a valid token);
      // we still probe it after rotation to prove the auth guard rejects the old token first.
      const cardsBefore = await fetch(`${receiver.url}/api/cards`, {
        headers: { authorization: `Bearer ${oldToken}` }
      });
      expect(cardsBefore.status).toBe(404);

      // 2-click live hot rotation.
      await page.getByTestId('btn-rotate-pairing-token').click();
      const confirmRotate = page.getByTestId('btn-confirm-rotate-token');
      await expect(confirmRotate).toBeVisible({ timeout: 5_000 });
      await confirmRotate.click();
      await expect(confirmRotate).toHaveCount(0, { timeout: 10_000 });

      const rotated = await page.evaluate(() => window.studydesk.agent.getPairingToken());
      expect(rotated.ok).toBe(true);
      const newToken = rotated.token;
      expect(newToken.length).toBeGreaterThanOrEqual(16);
      expect(newToken).not.toBe(oldToken);
      await waitForSnapshot(app, (snap) => snap.diagnostics.receiver?.token === newToken, {
        timeoutMs: 10_000,
        label: 'receiver token hot-swapped without restart'
      });
      // Same app process, same receiver URL: only the in-memory token changed.
      const sameAppSnap = await snapshot(app);
      expect(sameAppSnap.diagnostics.receiver?.url).toBe(receiver.url);
      expect(sameAppSnap.diagnostics.receiver?.token).toBe(newToken);

      // After rotation the UI is masked again and the DOM still holds zero raw tokens.
      const maskedAfter = (await tokenDisplay.innerText()).trim();
      expect(maskedAfter.startsWith('••••••••')).toBe(true);
      expect(maskedAfter).not.toBe(newToken);
      const bodyAfter = await page.evaluate(() => document.body.innerText);
      expect(bodyAfter).not.toContain(newToken);
      expect(bodyAfter).not.toContain(oldToken);

      // Immediate live HTTP: OLD token is rejected (401), NEW token works (200) — no restart.
      const healthAfter = await fetch(`${receiver.url}/api/health`);
      expect(healthAfter.status).toBe(200);
      const oldKb = await fetch(`${receiver.url}/api/kb/status`, {
        headers: { authorization: `Bearer ${oldToken}` }
      });
      expect(oldKb.status).toBe(401);
      const oldCards = await fetch(`${receiver.url}/api/cards`, {
        headers: { authorization: `Bearer ${oldToken}` }
      });
      expect(oldCards.status).toBe(401);
      const newKb = await fetch(`${receiver.url}/api/kb/status`, {
        headers: { authorization: `Bearer ${newToken}` }
      });
      expect(newKb.status).toBe(200);
      const newTasks = await fetch(`${receiver.url}/api/tasks`, {
        headers: { authorization: `Bearer ${newToken}` }
      });
      expect(newTasks.status).toBe(200);
      const newFlashcards = await fetch(`${receiver.url}/api/flashcards/summary`, {
        headers: { authorization: `Bearer ${newToken}` }
      });
      expect(newFlashcards.status).toBe(200);
      const newCards = await fetch(`${receiver.url}/api/cards`, {
        headers: { authorization: `Bearer ${newToken}` }
      });
      expect(newCards.status).toBe(404);

      console.log(
        `[v075-pairing] masked=true rawTokensInDom=0 oldToken=401 newToken=200(kb/status,tasks,flashcards) /api/cardsRoute=absent(404)`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('⌘K 全局 FTS5 CommandPalette（中文命中 → Enter 直达 Vault 笔记）+ ? ShortcutHelpModal（长按 → 3.0x / Esc 关闭）', async () => {
    test.setTimeout(300_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-palette-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const vaultNotePath = path.join(vaultDir, ...VAULT_NOTE_REL.split('/'));
    fs.mkdirSync(path.dirname(vaultNotePath), { recursive: true });
    fs.writeFileSync(vaultNotePath, VAULT_NOTE_MARKDOWN, 'utf8');
    const pdfPath = path.join(tmpRoot, 'pdfs', 'backprop-handout.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    createChainRulePdf(pdfPath);

    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.notes.length >= 1, {
        timeoutMs: 15_000,
        label: 'seeded vault note listed'
      });
      await setContentSize(app, 1440, 900);

      // Seed a PDF excerpt so the KB also indexes a `pdf_excerpt` chunk.
      const imported = await page.evaluate((input) => window.studydesk.pdf.importDocument(input), {
        filePath: pdfPath,
        subject: '深度学习',
        title: '反向传播讲义'
      });
      expect(imported.ok).toBe(true);
      const doc = imported.document;
      if (!doc) throw new Error('pdf document missing after import');
      const excerpt = await page.evaluate((input) => window.studydesk.pdf.saveExcerpt(input), {
        docId: doc.id,
        page: 1,
        bbox: { x: 0.08, y: 0.08, width: 0.84, height: 0.5 },
        note: '课件摘录：链式法则与反向传播'
      });
      expect(excerpt.ok).toBe(true);

      // Build the FTS5 index over Vault notes + PDF excerpts.
      const reindexed = await page.evaluate(() => window.studydesk.reindexKb());
      expect(reindexed.ok).toBe(true);
      expect(reindexed.status.noteCount).toBeGreaterThanOrEqual(1);
      expect(reindexed.status.pdfExcerptCount ?? 0).toBeGreaterThanOrEqual(1);
      expect(reindexed.status.ftsEnabled).not.toBe(false);
      const kbResult = await page.evaluate(() => window.studydesk.searchKb('链式法则', 8));
      expect(kbResult.ok).toBe(true);
      expect(kbResult.mode).toBe('keyword');
      expect(
        kbResult.hits.some((hit) => hit.kind === 'vault_note' && hit.sourcePath === VAULT_NOTE_REL)
      ).toBe(true);
      expect(kbResult.hits.some((hit) => hit.kind === 'pdf_excerpt')).toBe(true);

      // ⌘K opens the global CommandPalette.
      await page.keyboard.press('Meta+K');
      const palette = page.getByTestId('command-palette');
      await expect(palette).toBeVisible({ timeout: 10_000 });
      const paletteInput = page.getByTestId('command-palette-input');
      await expect(paletteInput).toBeFocused();
      await paletteInput.fill('链式法则');

      const vaultHit = page
        .getByTestId('command-palette-item')
        .filter({ hasText: VAULT_NOTE_TITLE })
        .first();
      await expect(vaultHit).toBeVisible({ timeout: 15_000 });
      await expect(vaultHit).toContainText('FTS');
      await expect(palette).toContainText('知识库命中');
      await expect(palette).toContainText('关键词');
      const pdfHit = page
        .getByTestId('command-palette-item')
        .filter({ hasText: '反向传播讲义' })
        .first();
      await expect(pdfHit).toBeVisible({ timeout: 10_000 });
      await expect(pdfHit).toContainText('课件');

      await page.waitForTimeout(250);
      await captureShot(app, '04-command-palette-shortcuts.png');

      // Enter opens the active hit straight into the Vault reader.
      await vaultHit.hover();
      await expect(vaultHit).toHaveAttribute('data-active', 'true');
      await paletteInput.press('Enter');
      await expect(palette).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 10_000 });
      const reader = page.getByTestId('vault-reader');
      await expect(reader).toBeVisible({ timeout: 10_000 });
      await expect(reader).toContainText(VAULT_NOTE_TITLE);
      await expect(reader).toContainText('链式法则');

      // `?` outside inputs opens the ShortcutHelpModal; `Esc` closes it cleanly.
      await page.keyboard.press('Escape');
      await expect(reader).toHaveCount(0, { timeout: 5_000 });
      await page.locator('.page-title').first().click();
      await page.keyboard.press('Shift+Slash');
      const help = page.getByTestId('shortcut-help-modal');
      await expect(help).toBeVisible({ timeout: 10_000 });
      await expect(help).toContainText('长按 →');
      await expect(help).toContainText('3.0x 倍速');
      await page.keyboard.press('Escape');
      await expect(help).toHaveCount(0, { timeout: 5_000 });

      console.log(
        `[v075-palette] ftsHits=${kbResult.hits.length} vaultHit=FTS pdfExcerptHit=yes enter→vaultReader=yes shortcutHelp=yes escapeClosed=yes`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Vault FlashcardsReviewDrawer：Obsidian SR 语法 + FSRS-4.5 自测、到期数更新、零 Vault Markdown 变更', async () => {
    test.setTimeout(240_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-flashcards-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const notePath = path.join(vaultDir, ...FLASHCARD_NOTE_REL.split('/'));
    fs.mkdirSync(path.dirname(notePath), { recursive: true });
    fs.writeFileSync(notePath, FLASHCARD_NOTE_MARKDOWN, 'utf8');
    const beforeStat = fs.statSync(notePath);
    const before = {
      sha: sha256Hex(fs.readFileSync(notePath)),
      bytes: beforeStat.size,
      mtimeMs: beforeStat.mtimeMs
    };
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 10_000 });
      const toggle = page.getByTestId('btn-toggle-flashcards');
      await expect(toggle).toBeVisible({ timeout: 10_000 });
      await toggle.click();
      const drawer = page.getByTestId('flashcards-review-drawer');
      await expect(drawer).toBeVisible({ timeout: 10_000 });
      const stage = page.getByTestId('flashcard-stage');
      await expect(stage).toBeVisible({ timeout: 15_000 });
      await expect(drawer).toContainText('今日待复习 1');
      await expect(drawer).toContainText('总卡数 1');
      await expect(drawer.locator('.flashcard-front')).toContainText('反向传播');

      await page.waitForTimeout(250);
      await captureShot(app, '05-vault-flashcards-drawer.png');

      // Regression guard for V075-F1: after clicking reveal, waiting across >=2
      // 500ms AppState broadcasts must NOT reset the revealed answer or rating bar.
      await page.getByTestId('flashcard-reveal').click();
      await expect(drawer.locator('.flashcard-back')).toContainText('利用链式法则计算梯度', {
        timeout: 5_000
      });
      await page.waitForTimeout(1_200);
      await expect(drawer.locator('.flashcard-back')).toContainText('利用链式法则计算梯度');
      await expect(page.getByTestId('flashcard-rate-3')).toBeVisible();
      await page.getByTestId('flashcard-rate-3').click();
      await expect(drawer).toContainText('今日待复习 0', { timeout: 10_000 });
      await expect(drawer).toContainText('今日待复习闪卡已全部完成', { timeout: 10_000 });
      await expect(page.getByTestId('flashcard-stage')).toHaveCount(0);
      const reviews = await page.evaluate(() => window.studydesk.flashcards.listReviews());
      expect(reviews.length).toBe(1);
      expect(reviews[0]?.rating).toBe(3);
      const summary = await page.evaluate(() => window.studydesk.flashcards.summary());
      expect(summary.dueToday).toBe(0);
      expect(summary.total).toBe(1);
      expect(summary.newCards).toBe(0);

      // Zero Vault byte mutation: sha256 + bytes + mtime are untouched.
      const afterStat = fs.statSync(notePath);
      const after = {
        sha: sha256Hex(fs.readFileSync(notePath)),
        bytes: afterStat.size,
        mtimeMs: afterStat.mtimeMs
      };
      expect(after).toEqual(before);
      expect(fs.readFileSync(notePath, 'utf8')).toBe(FLASHCARD_NOTE_MARKDOWN);

      console.log(
        `[v075-flashcards] due 1→0 rating=3 vaultSha=${after.sha.slice(0, 12)} vaultUnchanged=true`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('F1 首次按 S 直接进入框选（无 0x0→WxH 自取消）· F2 存入 Vault 后继续编辑 650ms 自动保存零伪冲突', async () => {
    test.setTimeout(300_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-f1f2-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const courseServer = await startCourseServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app, { needPlayback: true });
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      // ---- F1: press S ONCE (no retry loop) and wait for selection to stick. ----
      const pressedAt = Date.now();
      await callTest(app, 'pressCourseKey', 's');
      const activated = await waitForSnapshot(app, (snap) => snap.diagnostics.selectionActive, {
        timeoutMs: 8_000,
        intervalMs: 40,
        label: 'F1 first press S activates selection'
      });
      const activateLatencyMs = Date.now() - pressedAt;
      expect(activated.diagnostics.bounds?.selector.width ?? 0).toBeGreaterThan(0);
      expect(activated.diagnostics.bounds?.selector.height ?? 0).toBeGreaterThan(0);
      expect(activated.diagnostics.bounds?.selectorVisible).toBe(true);
      await page.waitForTimeout(450);
      const stable = await snapshot(app);
      expect(stable.diagnostics.selectionActive).toBe(true);
      expect(stable.diagnostics.bounds?.selector.width ?? 0).toBeGreaterThan(0);
      const logPath = path.join(userDataDir, 'studydesk.log');
      const logLines = fs
        .readFileSync(logPath, 'utf8')
        .split('\n')
        .map((line) => {
          try {
            return JSON.parse(line) as { type?: string; reason?: string };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { type?: string; reason?: string } => entry !== null);
      const cancelResets = logLines.filter(
        (entry) => entry.type === 'selection-reset' && entry.reason === 'cancel'
      );
      expect(cancelResets).toHaveLength(0);

      await callTest(app, 'pressSelectorKey', 'Escape');
      await waitForSnapshot(app, (snap) => !snap.diagnostics.selectionActive, {
        timeoutMs: 5_000,
        label: 'selection cancelled with Escape'
      });

      // ---- F2: save the foreground lesson note to Vault, keep typing, no false conflict. ----
      await page.getByTestId('btn-toggle-md-source').click();
      const mdEditor = page.getByTestId('lesson-markdown-source');
      await expect(mdEditor).toBeVisible({ timeout: 10_000 });
      const draftV1 = '# F2 回归：Vault 保存后继续编辑\n\n第一稿：链式法则';
      await mdEditor.fill(draftV1);
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 15_000 })
        .toContain('第一稿：链式法则');
      const revisionBeforeVault = (
        await page.evaluate(
          (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
          courseServer.url
        )
      )?.revision;
      if (typeof revisionBeforeVault !== 'number') throw new Error('lesson note revision missing');

      await openVaultSaveFromCompanion(page);
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('二叉树基础');
      await page.getByTestId('vault-save-lesson').fill('第5讲-中序遍历');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 15_000 });
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
                courseServer.url
              )
            )?.vaultRelPath ?? '',
          { timeout: 10_000 }
        )
        .toContain('notes/');
      expect(findVaultNoteFiles(path.join(vaultDir, 'notes')).length).toBe(1);

      // Continue editing immediately after the Vault save; the 650ms autosave must not conflict.
      const draftV2 = `${draftV1}\n\n第二稿：Vault 保存后立刻继续编辑，650ms 自动保存不应弹出伪冲突。`;
      await mdEditor.fill(draftV2);
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 15_000 })
        .toContain('第二稿');
      await page.waitForTimeout(900);
      await expect(page.getByTestId('lesson-note-conflict-banner')).toHaveCount(0);
      expect(await getLessonNoteMarkdown(page, courseServer.url)).toContain('第二稿');
      const revisionAfter = (
        await page.evaluate(
          (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
          courseServer.url
        )
      )?.revision;
      expect(revisionAfter).toBeGreaterThan(revisionBeforeVault);

      console.log(
        `[v075-f1f2] firstPressS=${activateLatencyMs}ms active=true cancelResets=0 vaultSave=ok conflictBanner=0 revision=${revisionBeforeVault}→${revisionAfter}`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Astra R8 工作台与笔记专注互切重挂载：跨挂载单调序号保持 P0-2 引用保护与 R3 恢复副本', async () => {
    test.setTimeout(180_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v075-r8-remount-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const courseServer = await startCourseServer();
    // Seed a card belonging to this courseUrl before launching the app so we can verify live citation guards.
    const seedStore = new StudyStore(path.join(userDataDir, 'store'));
    seedStore.init();
    const cardYId = '20261224-234500-r8cy';
    seedStore.saveCard({
      id: cardYId,
      day: SAMPLE_DAY,
      created: '2026-12-24T15:45:00.000Z',
      course: 'Astra R8 重挂载验证课',
      courseUrl: courseServer.url,
      anchorSeconds: 12,
      width: 1480,
      height: 784,
      note: '关键帧 Y',
      png: fs.readFileSync(
        path.join(
          process.cwd(),
          'tests',
          'fixtures',
          'vault-sample',
          'assets',
          '2026-12-24',
          '20261224-224420-2e9c.png'
        )
      )
    });
    seedStore.close();
    const cardY = { id: cardYId };

    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      await waitForAppReady(app, { needPlayback: true });
      await setContentSize(app, 1440, 900);

      await page.getByTestId('btn-toggle-md-source').click();
      const mdEditor = page.getByTestId('lesson-markdown-source');
      await expect(mdEditor).toBeVisible({ timeout: 10_000 });
      // Drive workbench edits so the window's clientSaveSeq exceeds 10.
      for (let i = 1; i <= 10; i += 1) {
        await mdEditor.fill(`# 工作台编辑 #${i}`);
      }
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 15_000 })
        .toContain('工作台编辑 #10');

      const seqBeforeFocus = await page.evaluate(() =>
        Number(window.sessionStorage.getItem('studydesk.lessonNote.clientSaveSeq') ?? '0')
      );
      expect(seqBeforeFocus).toBeGreaterThanOrEqual(10);

      // Switch to Notes Focus mode: unmounts docked NotesPanel and mounts a brand-new focused NotesPanel!
      await page.getByTestId('toggle-notes-focus').click();
      await expect(page.getByTestId('btn-toggle-md-source')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('btn-toggle-md-source').click();
      const focusEditor = page.getByTestId('lesson-markdown-source');
      await expect(focusEditor).toBeVisible({ timeout: 10_000 });
      await expect(focusEditor).toHaveValue('# 工作台编辑 #10', { timeout: 10_000 });

      // Insert a brand-new citation to cardY inside the remounted Focus panel; seq must stay strictly > seqBeforeFocus
      // so main's LessonNoteRefFence accepts it immediately and blocks deletion of cardY!
      await focusEditor.fill(`# 专注模式引用 Y\n\n![关键帧 Y](studydesk-card:${cardY.id})`);
      const seqAfterFocusEdit = await page.evaluate(() =>
        Number(window.sessionStorage.getItem('studydesk.lessonNote.clientSaveSeq') ?? '0')
      );
      expect(seqAfterFocusEdit).toBeGreaterThan(seqBeforeFocus);

      const deleteAttempt = await page.evaluate(
        (id) => window.studydesk.deleteCard(id, { force: false }),
        cardY.id
      );
      expect(deleteAttempt.ok).toBe(false);
      expect(deleteAttempt.requiresConfirm).toBe(true);

      // Verify R3 recovery record carries the newer monotonic seq and survives remount back to Workbench.
      await focusEditor.fill(`# 专注模式未落盘新草稿\n\n![关键帧 Y](studydesk-card:${cardY.id})`);
      const recoveryBeforeReturn = await page.evaluate(() => {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith('studydesk.draftRecovery.')) {
            const raw = window.localStorage.getItem(key);
            if (raw) return JSON.parse(raw) as { seq?: number; markdown?: string };
          }
        }
        return null;
      });
      expect(recoveryBeforeReturn?.seq ?? 0).toBeGreaterThan(seqAfterFocusEdit);
      expect(recoveryBeforeReturn?.markdown).toContain('专注模式未落盘新草稿');

      await page.getByTestId('toggle-notes-focus').click();
      await expect(page.getByTestId('btn-toggle-md-source')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('btn-toggle-md-source').click();
      await expect(page.getByTestId('lesson-markdown-source')).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 15_000 })
        .toContain('专注模式未落盘新草稿');
      const seqAfterReturn = await page.evaluate(() =>
        Number(window.sessionStorage.getItem('studydesk.lessonNote.clientSaveSeq') ?? '0')
      );
      expect(seqAfterReturn).toBeGreaterThanOrEqual(recoveryBeforeReturn?.seq ?? 0);

      console.log(
        `[v075-r8-remount] seq=${seqBeforeFocus}→${seqAfterFocusEdit}→${seqAfterReturn} cardYDeleteBlocked=true`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
