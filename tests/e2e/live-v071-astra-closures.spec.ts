import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  callTest,
  closeSourceEditor,
  launchApp,
  openSourceEditor,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
  showCardsTab,
  snapshot,
  startCourseServer,
  waitForSnapshot,
  windowVisibility,
  type TestSnapshot
} from './helpers';

const SCREENSHOT_DIR =
  process.env.STUDYDESK_EVIDENCE_DIR ||
  path.join(REPO_ROOT, 'docs', 'evidence', 'v0.7.1', 'screenshots');
const FIXED_NOW = '2026-12-25T10:00:00+08:00';
const DAY_TODAY = '2026-12-25';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
// Ephemeral localhost-only dummy key for the N01 origin-isolation regression (never a real secret).
const SECRET_ALPHA = 'sk-secret-alpha-v071';
// Ephemeral localhost-only dummy key for the R5 mock OpenAI server.
const R5_MOCK_KEY = 'sk-mock-r5-draft-v071';
const R5_MOCK_MODEL = 'mock-r5-model';
const RECOVERY_PREFIX = 'studydesk.draftRecovery.';

const R5_DRAFT_V1 = [
  '# 二叉树中序遍历 · AI 预整理初稿 V1',
  '',
  '## 随堂要点',
  '- V1_MARKER_R5_ALPHA：中序遍历顺序 左子树 → 根 → 右子树 [待证]',
  '',
  '## 缺口与待证',
  '- 第一版初稿未覆盖区间保持 [待证]，不补写素材之外的事实。'
].join('\n');

const R5_DRAFT_V2 = [
  '# 二叉树中序遍历 · AI 预整理初稿 V2',
  '',
  '## 随堂要点',
  '- V2_MARKER_R5_BETA：按最新随堂笔记重新整理，中序与层序已对照 [待证]',
  '',
  '## 缺口与待证',
  '- 第二版最新初稿，素材缺口继续保留 [待证]。'
].join('\n');

process.env.NO_PROXY = NO_PROXY_VALUE;

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string;
  body: string;
}

interface MockEndpointServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string, url: URL) => void
): Promise<MockEndpointServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({
        method: req.method ?? 'GET',
        path: url.pathname,
        authorization:
          typeof req.headers.authorization === 'string' ? req.headers.authorization : '',
        body
      });
      handler(req, res, body, url);
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          })
      });
    });
  });
}

/** OpenAI-compatible /v1/models mock whose requests are all recorded for leak checks. */
function startOriginServer(): Promise<MockEndpointServer> {
  return startMockServer((req, res, _body, url) => {
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, {
        object: 'list',
        data: [{ id: 'mock-origin-a' }, { id: 'mock-origin-b' }]
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  });
}

/** OpenAI-compatible chat mock: first call returns V1, every later call returns V2. */
function startR5DraftServer(): Promise<MockEndpointServer> {
  let chatCalls = 0;
  return startMockServer((req, res, _body, url) => {
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      chatCalls += 1;
      sendJson(res, 200, {
        id: `mock-chat-v071-${chatCalls}`,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: chatCalls === 1 ? R5_DRAFT_V1 : R5_DRAFT_V2
            },
            finish_reason: 'stop'
          }
        ]
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: R5_MOCK_MODEL }] });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  });
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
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

async function getLessonNoteMarkdown(page: Page, courseUrl: string): Promise<string> {
  const note = await page.evaluate(
    (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
    courseUrl
  );
  return note?.markdown ?? '';
}

async function getLessonNote(
  page: Page,
  courseUrl: string
): Promise<{ markdown: string; revision: number; lessonKey: string } | null> {
  const note = await page.evaluate(
    (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
    courseUrl
  );
  if (!note) return null;
  return {
    markdown: note.markdown ?? '',
    revision: note.revision ?? 1,
    lessonKey: note.lessonKey ?? ''
  };
}

function archivedFlag(userDataDir: string, cardId: string): number {
  const db = new DatabaseSync(path.join(userDataDir, 'store', 'studydesk.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT archived FROM cards WHERE id = ?').get(cardId) as
      { archived?: number } | undefined;
    return Number(row?.archived ?? 0);
  } finally {
    db.close();
  }
}

async function waitForAppReady(app: ElectronApplication): Promise<TestSnapshot> {
  return waitForSnapshot(
    app,
    (snap) =>
      snap.state.playback.found &&
      snap.state.playback.currentTime > 0.5 &&
      snap.diagnostics.receiver !== null &&
      snap.diagnostics.bounds?.hasDomBounds === true,
    { timeoutMs: 30_000, label: 'v0.7.1 app ready' }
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

async function captureManualCard(
  app: ElectronApplication,
  expectedCards: number
): Promise<TestSnapshot> {
  await callTest(app, 'seek', 4);
  await waitForSnapshot(
    app,
    (snap) => snap.state.playback.currentTime >= 4 && snap.state.playback.currentTime < 9,
    { label: 'seeked to 4s for capture' }
  );
  // W08 first-show resize self-cancel in silent E2E: pressSelectionHotkey retries.
  await pressSelectionHotkey(app);
  await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
  return waitForSnapshot(app, (snap) => snap.cards.length === expectedCards, {
    timeoutMs: 20_000,
    label: `manual card created (${expectedCards})`
  });
}

async function expectSilentAndClean(app: ElectronApplication, pageErrors: string[]): Promise<void> {
  const finalSnap = await snapshot(app);
  expect(finalSnap.diagnostics.crashReports).toEqual([]);
  expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
  expect(finalSnap.state.outputMuted).toBe(true);
  expect(pageErrors).toEqual([]);
  expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
}

beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(() => {
  // Screenshots under docs/evidence/v0.7.1/screenshots are committed evidence.
});

describe('v0.7.1 Astra 28 项修复闭环静默 E2E 回归', () => {
  test('N01/P13 跨端点来源零凭据泄露：界面告警 + 测试按钮禁用 + 后端拒绝 + Origin 乙 0 请求', async () => {
    test.setTimeout(300_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v071-n01-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const courseServer = await startCourseServer();
    const originA = await startOriginServer();
    const originB = await startOriginServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      // 1) 设置页为 LLM 保存 Origin 甲 + API Key
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('settings-tab-ai').click();
      await expect(page.getByTestId('settings-tab-ai')).toHaveAttribute('aria-selected', 'true');
      const aiForm = page.locator('form', { has: page.getByTestId('save-ai-settings') });
      await aiForm.getByLabel('Base URL').fill(`${originA.url}/v1`);
      await aiForm.getByLabel('模型名称').fill('mock-origin-a');
      await aiForm.getByLabel(/API Key/).fill(SECRET_ALPHA);
      await aiForm.getByLabel('启用配置').check();
      await aiForm.getByTestId('save-ai-settings').click();
      await expect
        .poll(
          async () => {
            const settings = await page.evaluate(() => window.studydesk.getSettings());
            return {
              enabled: settings.llm.enabled,
              hasApiKey: settings.llm.hasApiKey,
              baseUrl: settings.llm.baseUrl
            };
          },
          { timeout: 10_000 }
        )
        .toEqual({ enabled: true, hasApiKey: true, baseUrl: `${originA.url}/v1` });

      // 2) Base URL 改为 Origin 乙、API Key 留空 → 立即告警且测试按钮禁用
      await aiForm.getByLabel('Base URL').fill(`${originB.url}/v1`);
      const warning = page.getByTestId('origin-key-warning-llm');
      await expect(warning).toBeVisible({ timeout: 5_000 });
      await expect(warning).toContainText('接口来源已变更');
      await expect(warning).toContainText('API Key');
      await expect(aiForm.getByLabel(/API Key/)).toHaveValue('');
      const testButton = aiForm.getByTestId('endpoint-test-button-llm');
      await expect(testButton).toBeDisabled();
      await page.waitForTimeout(250);
      await captureShot(app, '01-n01-origin-key-guard.png');

      // 3) 即使绕过 UI 直接通过 preload 调 testEndpoint / updateSettings，后端也必须拒绝
      const directTest = await page.evaluate(
        (base) => window.studydesk.testEndpoint('llm', { baseUrl: base, model: 'mock-origin-a' }),
        `${originB.url}/v1`
      );
      expect(directTest.ok).toBe(false);
      expect(directTest.error ?? '').toContain('接口地址来源已变更');
      const directTestEmptyKey = await page.evaluate(
        (base) =>
          window.studydesk.testEndpoint('llm', {
            baseUrl: base,
            apiKey: '',
            model: 'mock-origin-a'
          }),
        `${originB.url}/v1`
      );
      expect(directTestEmptyKey.ok).toBe(false);
      expect(directTestEmptyKey.error ?? '').toContain('接口地址来源已变更');
      const directUpdate = await page.evaluate(
        (base) => window.studydesk.updateSettings({ llm: { baseUrl: base } }),
        `${originB.url}/v1`
      );
      expect(directUpdate.ok).toBe(false);
      expect(directUpdate.persisted).toBe(false);
      expect(directUpdate.error ?? '').toContain('接口地址来源已变更');
      expect(directUpdate.settings?.llm.baseUrl).toBe(`${originA.url}/v1`);

      // 4) 界面点击保存同样被前端拦截（toast 报错）
      await aiForm.getByTestId('save-ai-settings').click();
      await expect(
        page.getByTestId('toast').filter({ hasText: 'AI 模型接口来源已变更' }).first()
      ).toBeVisible({ timeout: 5_000 });

      // 5) Origin 乙严格 0 请求、从未收到 sk-secret-alpha-v071
      expect(originB.requests).toHaveLength(0);
      expect(JSON.stringify(originB.requests)).not.toContain(SECRET_ALPHA);

      // 6) 正对照：同一来源（Origin 甲）仍可复用已保存 Key 正常探测
      const sameOriginTest = await page.evaluate(
        (base) => window.studydesk.testEndpoint('llm', { baseUrl: base, model: 'mock-origin-a' }),
        `${originA.url}/v1`
      );
      expect(sameOriginTest.ok).toBe(true);
      expect(originA.requests.length).toBeGreaterThanOrEqual(1);
      const probe = originA.requests[originA.requests.length - 1];
      expect(probe?.method).toBe('GET');
      expect(probe?.path).toBe('/v1/models');
      expect(probe?.authorization).toBe(`Bearer ${SECRET_ALPHA}`);
      expect(originB.requests).toHaveLength(0);

      // 7) 配置与内存设置仍绑定 Origin 甲，Origin 乙地址未落盘
      const configYamlPath = path.join(userDataDir, 'config.yaml');
      await expect.poll(() => fs.existsSync(configYamlPath), { timeout: 10_000 }).toBe(true);
      const yamlText = fs.readFileSync(configYamlPath, 'utf8');
      expect(yamlText).toContain(`${originA.url}/v1`);
      expect(yamlText).not.toContain(originB.url);
      const finalSettings = await page.evaluate(() => window.studydesk.getSettings());
      expect(finalSettings.llm.baseUrl).toBe(`${originA.url}/v1`);
      expect(finalSettings.llm.hasApiKey).toBe(true);

      console.log(
        `[v071-n01] originA requests=${originA.requests.length} originB requests=${originB.requests.length} secretLeakedToB=false`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      await originA.close();
      await originB.close();
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('R1 + R3 双重数据安全：Vault 覆盖哈希绑定 · 外部修改拒绝 · 过期 revision 拒写 · 关窗恢复横幅', async () => {
    test.setTimeout(480_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v071-vault-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const courseServer = await startCourseServer();
    const launchAgain = async (): Promise<{
      app: ElectronApplication;
      page: Page;
      errors: string[];
    }> => {
      const launched = await launchApp({
        vaultDir,
        userDataDir,
        courseUrl: courseServer.url,
        env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
      });
      const errors: string[] = [];
      launched.page.on('pageerror', (error) => errors.push(error.message));
      const ready = await waitForAppReady(launched.app);
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(launched.app, 1440, 900);
      return { app: launched.app, page: launched.page, errors };
    };
    let current: { app: ElectronApplication; page: Page; errors: string[] } | null = null;
    try {
      current = await launchAgain();
      let { app, page, errors: pageErrors } = current;
      const mdEditor = await openSourceEditor(page);
      await expect(mdEditor).toBeVisible({ timeout: 10_000 });

      // 1) 课程甲写随堂笔记并存入 Vault
      const noteV1 = '# 第12讲 随堂笔记\n\n- 中序遍历：左子树 → 根 → 右子树\n- R1 第一版正文';
      await mdEditor.fill(noteV1);
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain('R1 第一版正文');
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('冲突守护课程');
      await page.getByTestId('vault-save-lesson').fill('第12讲-哈希绑定');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      const vaultAbs = path.join(
        vaultDir,
        'notes',
        '数据结构',
        '冲突守护课程',
        '第12讲-哈希绑定.md'
      );
      await expect.poll(() => fs.existsSync(vaultAbs), { timeout: 10_000 }).toBe(true);
      const firstContent = fs.readFileSync(vaultAbs, 'utf8');
      const firstHash = sha256Hex(fs.readFileSync(vaultAbs));
      expect(firstContent).toContain('R1 第一版正文');

      // 2) 修改草稿再次同名存入 → 冲突中文文案干净（不含 expectedHash / mode: 技术术语）
      await mdEditor.fill('# 第12讲 随堂笔记（第二版）\n\n- R1 第二版正文（与 Vault 冲突）');
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('冲突守护课程');
      await page.getByTestId('vault-save-lesson').fill('第12讲-哈希绑定');
      await page.getByTestId('vault-save-confirm').click();
      const conflictBox = page.getByTestId('vault-save-conflict');
      await expect(conflictBox).toBeVisible({ timeout: 10_000 });
      const conflictText = await conflictBox.innerText();
      expect(conflictText).toContain('第12讲-哈希绑定');
      expect(conflictText).toContain('另存为新副本');
      expect(conflictText).not.toContain('expectedHash');
      expect(conflictText).not.toContain('mode:');
      expect(fs.readFileSync(vaultAbs, 'utf8')).toBe(firstContent);

      // 3) 外部直接修改该 Vault 文件后点击「确认覆盖原文件」→ 哈希不匹配被拒，磁盘保持外部新版
      const externalContent = `${firstContent.trimEnd()}\n\n<!-- EXTERNAL_EDIT_R1_V071 -->\n外部 Obsidian 修改版 R1_EXTERNAL_NEW_VERSION_V071\n`;
      fs.writeFileSync(vaultAbs, externalContent, 'utf8');
      const externalHash = sha256Hex(fs.readFileSync(vaultAbs));
      expect(externalHash).not.toBe(firstHash);
      await page.getByTestId('vault-save-overwrite').click();
      await expect
        .poll(async () => (await conflictBox.innerText().catch(() => '')) || '', {
          timeout: 10_000
        })
        .toContain('已被外部修改');
      const staleConflictText = await conflictBox.innerText();
      expect(staleConflictText).not.toContain('expectedHash');
      expect(staleConflictText).not.toContain('mode:');
      expect(fs.readFileSync(vaultAbs, 'utf8')).toBe(externalContent);
      const directStaleOverwrite = await page.evaluate(
        (input) => window.studydesk.saveLessonNoteToVault(input),
        {
          courseUrl: courseServer.url,
          subject: '数据结构',
          course: '冲突守护课程',
          lesson: '第12讲-哈希绑定',
          markdown: '# 外部覆盖尝试\n\nR1_DIRECT_STALE_OVERWRITE_V071',
          mode: 'overwrite' as const,
          overwrite: true,
          expectedHash: firstHash
        }
      );
      expect(directStaleOverwrite.ok).toBe(false);
      expect(directStaleOverwrite.conflict).toBe(true);
      expect(directStaleOverwrite.error ?? '').toContain('已被外部修改');
      expect(directStaleOverwrite.existingHash).toBe(externalHash);
      expect(fs.readFileSync(vaultAbs, 'utf8')).toBe(externalContent);
      await page.waitForTimeout(250);
      await captureShot(app, '02-r1-r3-vault-draft-guard.png');

      // F2 修复后：存入 Vault 会同步 revision，随后继续编辑的 650ms 自动保存不再被
      // 伪冲突拦截，因此 DB 里是最新的「第二版」草稿；重新加载 UI 以同步并发基线。
      await page.reload();
      await openSourceEditor(page);
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 15_000 })
        .toContain('R1 第二版正文');

      // 4) R3：过期 expectedRevision 的 lesson-note:save 被拒并返回 conflict/staleIgnored，不覆盖新版
      const beforeR3 = await getLessonNote(page, courseServer.url);
      if (!beforeR3) throw new Error('lesson note missing before R3');
      const rev = beforeR3.revision;
      expect(rev).toBeGreaterThanOrEqual(2);
      const windowB = await page.evaluate((input) => window.studydesk.saveLessonNote(input), {
        courseUrl: courseServer.url,
        courseTitle: '数据结构',
        markdown: '# R3 窗口B 新版\n\n- R3_WINDOW_B_NEWER_V071',
        expectedRevision: rev,
        clientSaveSeq: 21
      });
      expect(windowB.ok).toBe(true);
      expect(windowB.note?.revision).toBe(rev + 1);
      const staleWrite = await page.evaluate((input) => window.studydesk.saveLessonNote(input), {
        courseUrl: courseServer.url,
        courseTitle: '数据结构',
        markdown: '# R3 窗口A 旧稿\n\n- R3_STALE_DRAFT_MUST_NOT_WIN_V071',
        expectedRevision: rev,
        clientSaveSeq: 19
      });
      expect(staleWrite.ok).toBe(false);
      expect(staleWrite.conflict).toBe(true);
      expect(staleWrite.staleIgnored).toBe(true);
      expect(staleWrite.note?.revision).toBe(rev + 1);
      expect(staleWrite.note?.markdown ?? '').toContain('R3_WINDOW_B_NEWER_V071');
      expect(staleWrite.error ?? '').toContain('拒绝旧版本覆盖');
      const afterStale = await getLessonNote(page, courseServer.url);
      expect(afterStale?.markdown ?? '').toContain('R3_WINDOW_B_NEWER_V071');
      expect(afterStale?.markdown ?? '').not.toContain('R3_STALE_DRAFT_MUST_NOT_WIN_V071');

      // 5) 界面冲突横幅：渲染器仍持旧 revision，自动保存被拒并展示冲突横幅，绝不静默覆盖
      await openSourceEditor(page);
      await mdEditor.fill('# R3 窗口C 本地草稿\n\n- R3_LOCAL_CONFLICT_DRAFT_V071');
      const conflictBanner = page.getByTestId('lesson-note-conflict-banner');
      await expect(conflictBanner).toBeVisible({ timeout: 15_000 });
      await expect(conflictBanner).toContainText('另一处更新');
      const afterConflict = await getLessonNote(page, courseServer.url);
      expect(afterConflict?.markdown ?? '').toContain('R3_WINDOW_B_NEWER_V071');
      expect(afterConflict?.markdown ?? '').not.toContain('R3_LOCAL_CONFLICT_DRAFT_V071');
      await expect(mdEditor).toHaveValue(/R3_LOCAL_CONFLICT_DRAFT_V071/);
      await conflictBanner.getByRole('button', { name: '以当前草稿覆盖最新版' }).click();
      await expect(conflictBanner).toHaveCount(0, { timeout: 10_000 });
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain('R3_LOCAL_CONFLICT_DRAFT_V071');

      // 6) 真实关窗：输入后立即关闭（防抖期内），重开应用草稿不丢（恢复横幅或已落库）
      const closeDraft = '# R3 关窗未落库草稿\n\n- R3_CLOSE_REOPEN_DRAFT_V071';
      await mdEditor.fill(closeDraft);
      const storageBeforeClose = await page.evaluate((prefix) => {
        return Object.keys(localStorage)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key, value: localStorage.getItem(key) ?? '' }));
      }, RECOVERY_PREFIX);
      const recoveryEntry = storageBeforeClose.find((entry) =>
        entry.value.includes('R3_CLOSE_REOPEN_DRAFT_V071')
      );
      expect(
        recoveryEntry,
        'typing must synchronously persist a localStorage recovery copy'
      ).toBeTruthy();
      await app.close();
      current = null;
      current = await launchAgain();
      app = current.app;
      page = current.page;
      pageErrors = current.errors;
      const reopenSource = await openSourceEditor(page);
      const recoveryBanner = page.getByTestId('lesson-note-recovery-banner');
      await expect
        .poll(
          async () => {
            if (await recoveryBanner.isVisible().catch(() => false)) return 'banner';
            const value = await reopenSource.inputValue().catch(() => '');
            return value.includes('R3_CLOSE_REOPEN_DRAFT_V071') ? 'editor' : '';
          },
          { timeout: 20_000 }
        )
        .not.toBe('');
      let recoveredVia = 'saved-draft-loads';
      if (await recoveryBanner.isVisible().catch(() => false)) {
        recoveredVia = 'recovery-banner';
        await expect(recoveryBanner).toContainText('关窗前尚未落库');
        await recoveryBanner.getByRole('button', { name: '恢复未保存草稿' }).click();
      }
      await expect(reopenSource).toHaveValue(/R3_CLOSE_REOPEN_DRAFT_V071/, { timeout: 10_000 });
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain('R3_CLOSE_REOPEN_DRAFT_V071');
      console.log(`[v071-r3] close/reopen draft preserved via ${recoveredVia}`);

      // 7) 关闭/重开恢复横幅确定性验证：模拟被中断的关窗留下与已落库不同的草稿备份
      const noteForBanner = await getLessonNote(page, courseServer.url);
      const lessonKey = noteForBanner?.lessonKey ?? '';
      expect(lessonKey.length).toBeGreaterThan(0);
      const bannerStorageKey = `${RECOVERY_PREFIX}${lessonKey}`;
      const forcedRecovery = '# R3 重启恢复横幅哨兵\n\n- R3_RECOVERY_BANNER_SENTINEL_V071';
      await page.evaluate(
        (payload) => localStorage.setItem(payload.key, JSON.stringify(payload.record)),
        {
          key: bannerStorageKey,
          record: {
            lessonKey,
            courseUrl: courseServer.url,
            courseTitle: '12.2 二叉树的中序遍历 · 数据结构（第 3 版）',
            markdown: forcedRecovery,
            revision: 99,
            savedAt: new Date().toISOString()
          }
        }
      );
      await app.close();
      current = null;
      current = await launchAgain();
      app = current.app;
      page = current.page;
      pageErrors = current.errors;
      const forcedBanner = page.getByTestId('lesson-note-recovery-banner');
      await expect(forcedBanner).toBeVisible({ timeout: 20_000 });
      await expect(forcedBanner).toContainText('关窗前尚未落库');
      await forcedBanner.getByRole('button', { name: '恢复未保存草稿' }).click();
      const restoredSource = await openSourceEditor(page);
      await expect(restoredSource).toHaveValue(/R3_RECOVERY_BANNER_SENTINEL_V071/, {
        timeout: 10_000
      });
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain('R3_RECOVERY_BANNER_SENTINEL_V071');
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), bannerStorageKey), {
          timeout: 10_000
        })
        .toBeNull();

      await expectSilentAndClean(app, pageErrors);
    } finally {
      if (current) await current.app.close().catch(() => undefined);
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('R5 私有 AI 初稿不可变版本哈希发布校验：旧抽屉发布命中 staleDraft、Vault 零新增、重载后写入 V2', async () => {
    test.setTimeout(360_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v071-r5-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const courseServer = await startCourseServer();
    const mock = await startR5DraftServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      const mdEditor = await openSourceEditor(page);
      await mdEditor.fill(
        '# 第12讲 随堂笔记\n\n- R5 来源笔记：中序遍历 左 → 根 → 右\n- 层序按层从上到下'
      );
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain('R5 来源笔记');
      await captureManualCard(app, 1);
      await showCardsTab(page);
      await expect(page.getByTestId('card')).toHaveCount(1, { timeout: 10_000 });
      await openSourceEditor(page);
      await closeSourceEditor(page);

      const llmSettings = await page.evaluate((input) => window.studydesk.updateSettings(input), {
        llm: {
          enabled: true,
          baseUrl: `${mock.url}/v1`,
          apiKey: R5_MOCK_KEY,
          model: R5_MOCK_MODEL
        }
      });
      expect(llmSettings?.ok).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.hasLlmConfigured === true, {
        timeoutMs: 10_000,
        label: 'mock R5 LLM settings active'
      });

      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('open-manual-promote-drawer').click();
      await expect(page.getByTestId('promote-manual-task')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('promote-manual-task').click();
      const withTask = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.some(
            (task) => task.kind === 'manual_notes' && task.status === 'ready_for_agent'
          ),
        { timeoutMs: 15_000, label: 'manual session promoted for R5' }
      );
      const task = withTask.state.tasks.find(
        (item) => item.kind === 'manual_notes' && item.status === 'ready_for_agent'
      );
      if (!task) throw new Error('promoted task missing');
      const taskId = task.id;

      const vaultBefore = listVaultFiles(vaultDir);
      expect(vaultBefore).toEqual([]);
      const draftsDir = path.join(userDataDir, 'store', 'drafts');
      const latestPointerPath = path.join(draftsDir, `${taskId}.latest.json`);

      // 1) 生成并打开 V1 审阅抽屉
      await expect(page.getByTestId('btn-task-ai-draft')).toBeEnabled({ timeout: 10_000 });
      await page.getByTestId('btn-task-ai-draft').click();
      const drawer = page.getByTestId('ai-draft-review-drawer');
      await expect(drawer).toBeVisible({ timeout: 30_000 });
      await expect(drawer).toContainText('V1_MARKER_R5_ALPHA');
      await expect(drawer).not.toContainText('V2_MARKER_R5_BETA');
      await expect.poll(() => fs.existsSync(latestPointerPath), { timeout: 10_000 }).toBe(true);
      const pointerV1 = JSON.parse(fs.readFileSync(latestPointerPath, 'utf8')) as {
        draftHash: string;
        draftPath: string;
        draftId: string;
      };
      expect(pointerV1.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(pointerV1.draftId).toMatch(/^[a-f0-9]{64}$/);
      const v1SnapshotPath = path.join(draftsDir, `${taskId}-${pointerV1.draftId}.md`);
      expect(pointerV1.draftPath).toBe(v1SnapshotPath);
      expect(fs.existsSync(v1SnapshotPath)).toBe(true);
      const v1Snapshot = fs.readFileSync(v1SnapshotPath, 'utf8');
      expect(v1Snapshot).toContain('status: "private-draft"');
      expect(v1Snapshot).toContain('published: false');
      expect(v1Snapshot).toContain('V1_MARKER_R5_ALPHA');
      expect(v1Snapshot).not.toContain('V2_MARKER_R5_BETA');
      expect(listVaultFiles(vaultDir)).toEqual(vaultBefore);
      expect(mock.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(1);

      // 2) 后台通过 IPC 重新生成 V2：不可变快照保留 V1，latest 指针推进到 V2，Vault 零写入
      const regenerated = await page.evaluate((id) => window.studydesk.generateAiDraft(id), taskId);
      expect(regenerated.ok).toBe(true);
      expect(regenerated.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(regenerated.draftHash).not.toBe(pointerV1.draftHash);
      expect(regenerated.draftMarkdown ?? '').toContain('V2_MARKER_R5_BETA');
      const pointerV2 = JSON.parse(fs.readFileSync(latestPointerPath, 'utf8')) as {
        draftHash: string;
        draftPath: string;
        draftId: string;
      };
      expect(pointerV2.draftHash).toBe(regenerated.draftHash);
      expect(pointerV2.draftId).toBe(regenerated.draftId);
      expect(pointerV2.draftId).not.toBe(pointerV1.draftId);
      const v2SnapshotPath = path.join(draftsDir, `${taskId}-${pointerV2.draftId}.md`);
      expect(pointerV2.draftPath).toBe(v2SnapshotPath);
      expect(fs.existsSync(v2SnapshotPath)).toBe(true);
      expect(fs.readFileSync(v2SnapshotPath, 'utf8')).toContain('V2_MARKER_R5_BETA');
      expect(fs.existsSync(v1SnapshotPath)).toBe(true);
      expect(fs.readFileSync(v1SnapshotPath, 'utf8')).toContain('V1_MARKER_R5_ALPHA');
      expect(listVaultFiles(vaultDir)).toEqual(vaultBefore);
      expect(mock.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(2);

      // 原抽屉仍展示旧版 V1；点击「确认发布到 Vault」→ 命中 staleDraft，Vault 零新增文件
      await expect(drawer).toContainText('V1_MARKER_R5_ALPHA');
      await expect(drawer).not.toContainText('V2_MARKER_R5_BETA');
      await page.getByTestId('btn-publish-ai-draft').click();
      const staleAlert = page.getByTestId('ai-draft-stale-alert');
      await expect(staleAlert).toBeVisible({ timeout: 15_000 });
      await expect(staleAlert).toContainText('重新');
      await expect(page.getByTestId('btn-reload-latest-ai-draft')).toBeVisible();
      expect(listVaultFiles(vaultDir)).toEqual(vaultBefore);
      await page.waitForTimeout(250);
      await captureShot(app, '03-r5-stale-ai-draft-guard.png');

      // 3) 载入最新初稿重新审阅后再确认发布 → Vault 写入 V2（绝非 V1）
      await page.getByTestId('btn-reload-latest-ai-draft').click();
      await expect(page.getByTestId('ai-draft-stale-alert')).toHaveCount(0, { timeout: 10_000 });
      await expect(drawer).toContainText('V2_MARKER_R5_BETA');
      await expect(drawer).not.toContainText('V1_MARKER_R5_ALPHA');
      await page.getByTestId('btn-publish-ai-draft').click();
      await expect(drawer).toHaveCount(0, { timeout: 15_000 });
      await expect
        .poll(() => listVaultFiles(vaultDir).filter((file) => file.endsWith('.md')).length, {
          timeout: 15_000
        })
        .toBeGreaterThan(0);
      const publishedRel = listVaultFiles(vaultDir).find((file) => file.endsWith('.md'));
      if (!publishedRel) throw new Error('published R5 vault note missing');
      const publishedContent = fs.readFileSync(
        path.join(vaultDir, ...publishedRel.split('/')),
        'utf8'
      );
      expect(publishedRel.startsWith('notes/')).toBe(true);
      expect(publishedContent).toContain('organized_by: "ai-draft"');
      expect(publishedContent).toContain('V2_MARKER_R5_BETA');
      expect(publishedContent).not.toContain('V1_MARKER_R5_ALPHA');
      expect(publishedContent).toContain('[待证]');

      const chatRequests = mock.requests.filter((item) => item.path === '/v1/chat/completions');
      expect(chatRequests).toHaveLength(2);
      expect(chatRequests[0]?.authorization).toBe(`Bearer ${R5_MOCK_KEY}`);
      expect(chatRequests[1]?.authorization).toBe(`Bearer ${R5_MOCK_KEY}`);
      const chatBody = JSON.parse(chatRequests[0]?.body ?? '{}') as { model?: string };
      expect(chatBody.model).toBe(R5_MOCK_MODEL);

      console.log(
        `[v071-r5] v1Hash=${pointerV1.draftHash.slice(0, 12)} v2Hash=${pointerV2.draftHash.slice(0, 12)} published=${publishedRel}`
      );
      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      await mock.close();
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('D13 650ms 防抖窗口内删卡引用保护 + 一键「课后整理」入池跳转 + 二步「确认移除」防误删', async () => {
    test.setTimeout(360_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v071-d13-'));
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
      const ready = await waitForAppReady(app);
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      const withCard = await captureManualCard(app, 1);
      const card = withCard.cards[0];
      if (!card) throw new Error('manual card missing');
      const cardId = card.id;
      await showCardsTab(page);
      await expect(page.getByTestId('card')).toHaveCount(1, { timeout: 10_000 });
      const cardRow = page.locator(`[data-testid="card"][data-card-id="${cardId}"]`);
      const mdEditor = await openSourceEditor(page);

      // 1) 引用进笔记 → 立即（防抖期内）点击删除 → 被拦截并展示软隐藏/彻底删除确认
      await showCardsTab(page);
      await cardRow.hover();
      const insertStartedAt = Date.now();
      await page.getByTestId('card-insert-md').click();
      await openSourceEditor(page);
      await expect(mdEditor).toHaveValue(new RegExp(`studydesk-card:${cardId}`), {
        timeout: 5_000
      });
      await showCardsTab(page);
      await cardRow.hover();
      await cardRow.getByTestId('card-delete').click();
      const insertToDeleteMs = Date.now() - insertStartedAt;
      const deleteConfirm = page.getByTestId('card-delete-confirm');
      await expect(deleteConfirm).toBeVisible({ timeout: 10_000 });
      await expect(deleteConfirm).toContainText('引用');
      await expect(page.getByTestId('card-delete-archive')).toBeVisible();
      await expect(page.getByTestId('card-delete-force')).toBeVisible();
      expect((await snapshot(app)).cards).toHaveLength(1);
      await deleteConfirm.getByRole('button', { name: '取消' }).click();
      await expect(deleteConfirm).toHaveCount(0, { timeout: 5_000 });
      console.log(`[v071-d13] insert→delete attempted in ${insertToDeleteMs}ms (debounce=650ms)`);

      // 2) 纯 650ms 防抖窗口：写入未落库的卡片引用后立刻切到摘录并点删除，仍必须被 activeNoteRefs 拦截
      await openSourceEditor(page);
      await mdEditor.fill('# D13 草稿\n\n- 无引用草稿');
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .not.toContain(`studydesk-card:${cardId}`);
      await mdEditor.fill(`# D13 草稿\n\n![0:04 截图](studydesk-card:${cardId})\n`);
      const debounceStartedAt = Date.now();
      await showCardsTab(page);
      await cardRow.getByTestId('card-delete').click();
      const debounceElapsedMs = Date.now() - debounceStartedAt;
      expect(debounceElapsedMs).toBeLessThan(650);
      const debounceConfirm = page.getByTestId('card-delete-confirm');
      await expect(debounceConfirm).toBeVisible({ timeout: 10_000 });
      await expect(debounceConfirm).toContainText('引用');
      expect((await snapshot(app)).cards).toHaveLength(1);
      await debounceConfirm.getByRole('button', { name: '取消' }).click();
      await expect(debounceConfirm).toHaveCount(0, { timeout: 5_000 });
      await expect
        .poll(() => getLessonNoteMarkdown(page, courseServer.url), { timeout: 10_000 })
        .toContain(`studydesk-card:${cardId}`);

      // 3)「课后整理」：打开课后整理固定 Modal，点击入池并自动跳转「待蒸馏」
      const promoteButton = page.getByTestId('btn-promote-quick');
      await expect(promoteButton).toBeVisible({ timeout: 10_000 });
      await expect(promoteButton).toContainText('课后整理');
      await promoteButton.click();
      await expect(page.getByTestId('afterclass-modal')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('btn-promote-from-modal').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 15_000 });
      const promoted = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.some(
            (task) => task.kind === 'manual_notes' && task.status === 'ready_for_agent'
          ),
        { timeoutMs: 15_000, label: 'D13 课后整理一键入池' }
      );
      const task = promoted.state.tasks.find(
        (item) => item.kind === 'manual_notes' && item.status === 'ready_for_agent'
      );
      if (!task) throw new Error('post-class task missing');
      await expect(page.getByTestId('distill-task-list')).toContainText('手动摘录', {
        timeout: 10_000
      });
      await expect(page.getByTestId('distill-task-list')).toContainText('待蒸馏');
      const taskRow = page.locator('.task-row').filter({ hasText: task.title });
      await expect(taskRow).toHaveCount(1, { timeout: 10_000 });

      // 4) 二步「确认移除」防误删：首次点击只展开确认，取消不动任务，确认后移除
      await taskRow.getByRole('button', { name: `删除任务 ${task.title}` }).click();
      const confirmRemove = taskRow.getByRole('button', { name: '确认移除' });
      await expect(confirmRemove).toBeVisible({ timeout: 5_000 });
      await expect(taskRow.getByRole('button', { name: '取消' })).toBeVisible();
      expect((await snapshot(app)).state.tasks.some((item) => item.id === task.id)).toBe(true);
      await page.waitForTimeout(250);
      await captureShot(app, '04-d13-postclass-flow.png');
      await taskRow.getByRole('button', { name: '取消' }).click();
      await expect(taskRow.getByRole('button', { name: '确认移除' })).toHaveCount(0, {
        timeout: 5_000
      });
      expect((await snapshot(app)).state.tasks.some((item) => item.id === task.id)).toBe(true);
      await taskRow.getByRole('button', { name: `删除任务 ${task.title}` }).click();
      await taskRow.getByRole('button', { name: '确认移除' }).click();
      await waitForSnapshot(app, (snap) => !snap.state.tasks.some((item) => item.id === task.id), {
        timeoutMs: 10_000,
        label: 'task removed only after 确认移除'
      });
      await expect(page.getByTestId('distill-task-list')).toHaveCount(0, { timeout: 10_000 });

      // 5) 删除保护：回到工作台后仍被引用拦截，选择「仅隐藏摘录（保留草稿图）」软归档
      await page.getByTestId('nav-workbench').click();
      await showCardsTab(page);
      await expect(cardRow).toHaveCount(1, { timeout: 10_000 });
      await cardRow.hover();
      await cardRow.getByTestId('card-delete').click();
      const archiveConfirm = page.getByTestId('card-delete-confirm');
      await expect(archiveConfirm).toBeVisible({ timeout: 10_000 });
      await expect(archiveConfirm).toContainText('引用');
      await page.getByTestId('card-delete-archive').click();
      await waitForSnapshot(app, (snap) => snap.cards.length === 0, {
        timeoutMs: 10_000,
        label: 'D13 软隐藏卡片'
      });
      expect(archivedFlag(userDataDir, cardId)).toBe(1);
      expect(readStoredCards(userDataDir, DAY_TODAY).some((row) => row.id === cardId)).toBe(true);
      expect(await getLessonNoteMarkdown(page, courseServer.url)).toContain(
        `studydesk-card:${cardId}`
      );

      await expectSilentAndClean(app, pageErrors);
    } finally {
      await app.close().catch(() => undefined);
      await courseServer.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('打包 dist-app/StudyDesk.app 剥离 PATH 静默冒烟：/api/health + /api/kb/status 200、零 uncaughtException、SIGTERM 干净退出 + mcp --demo --check 46 核心工具', async () => {
    test.setTimeout(180_000);
    const appPayload = path.join(
      REPO_ROOT,
      'dist-app',
      'StudyDesk.app',
      'Contents',
      'Resources',
      'app'
    );
    const appExecutable = path.join(
      REPO_ROOT,
      'dist-app',
      'StudyDesk.app',
      'Contents',
      'MacOS',
      'StudyDesk'
    );
    expect(fs.existsSync(appExecutable), 'dist-app 缺失：请先运行 npm run package:mac').toBe(true);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v071-pkg-'));
    const appUserData = path.join(tmpRoot, 'userdata');
    const appVault = path.join(tmpRoot, 'vault');
    fs.mkdirSync(appUserData, { recursive: true });
    const configFile = path.join(appUserData, 'config.json');
    const logFile = path.join(appUserData, 'studydesk.log');
    const strippedPath = '/usr/bin:/bin:/usr/sbin:/sbin';
    const child = spawn(appExecutable, [], {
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
    let exited: { code: number | null; signal: string | null } | null = null;
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on('exit', (code, signal) => {
        exited = { code, signal: signal ? String(signal) : null };
        resolve(exited);
      });
    });
    try {
      // 等待打包版在精简 PATH 下启动并写出 receiver 地址/token（不打印 token）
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
            // config.json 原子写入中，继续轮询。
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(receiverUrl.startsWith('http://127.0.0.1:')).toBe(true);
      expect(receiverToken.length).toBeGreaterThanOrEqual(16);
      expect(stderrText.includes(receiverToken)).toBe(false);

      // GET /api/health → 200 { ok: true }
      const health = await fetch(`${receiverUrl}/api/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as { ok?: boolean };
      expect(healthBody.ok).toBe(true);

      // GET /api/kb/status（Bearer）→ 200 { ok: true }
      const kb = await fetch(`${receiverUrl}/api/kb/status`, {
        headers: { authorization: `Bearer ${receiverToken}` }
      });
      expect(kb.status).toBe(200);
      const kbBody = (await kb.json()) as { ok?: boolean };
      expect(kbBody.ok).toBe(true);

      // studydesk.log：干净启动、隔离 vault、零 uncaughtException
      const logText = fs.readFileSync(logFile, 'utf8');
      expect(logText).toContain('app-started');
      expect(logText).not.toContain('uncaughtException');
      expect(logText).not.toContain('unhandledRejection');
      expect(logText).not.toContain('receiver-start-error');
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
      expect(stderrText.includes(receiverToken)).toBe(false);

      // SIGTERM → 10s 内干净退出
      child.kill('SIGTERM');
      const exitInfo = await new Promise<{ code: number | null; signal: string | null }>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('packaged app did not exit within 10s of SIGTERM')),
            10_000
          );
          exitPromise.then((info) => {
            clearTimeout(timer);
            resolve(info);
          });
        }
      );
      expect(exitInfo.code === 0 || exitInfo.signal === 'SIGTERM').toBe(true);

      // node scripts/mcp.mjs --demo --check：46 核心工具 + 内置演示样本（种子落临时目录，不写 .app 包内）
      const demoDir = path.join(tmpRoot, 'mcp-demo');
      const demoEnv: NodeJS.ProcessEnv = {
        ...process.env,
        STUDYDESK_USER_DATA: path.join(tmpRoot, 'mcp-userdata'),
        STUDYDESK_DEMO_DIR: demoDir,
        NO_PROXY: NO_PROXY_VALUE
      };
      delete demoEnv.STUDYDESK_TOKEN;
      delete demoEnv.STUDYDESK_API_URL;
      const mcp = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'mcp.mjs'), '--demo', '--check'],
        { cwd: tmpRoot, encoding: 'utf8', timeout: 90_000, env: demoEnv }
      );
      if (mcp.error) throw mcp.error;
      const mcpOutput = `${mcp.stdout ?? ''}${mcp.stderr ?? ''}`;
      expect(mcp.status, mcpOutput.slice(-1200)).toBe(0);
      expect(mcpOutput).toContain('MCP 工具：46 个');
      expect(mcpOutput).toContain('list_packs');
      expect(mcpOutput).toContain('export_review_bundle');
      expect(mcpOutput).toContain('结论：可连接');
      expect(mcpOutput).toContain('演示素材');
      expect(fs.existsSync(path.join(demoDir, 'demo-meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(demoDir, 'store'))).toBe(true);
      expect(fs.existsSync(path.join(appPayload, '.demo'))).toBe(false);

      console.log(
        `[v071-pkg] health=200 kb/status=200 sigterm=${exitInfo.code ?? exitInfo.signal} mcpTools=22`
      );
    } finally {
      if (!exited) child.kill('SIGKILL');
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
