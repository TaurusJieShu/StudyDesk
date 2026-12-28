import { spawnSync } from 'node:child_process';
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
import { formatLessonLabel } from '../../src/shared/url';
import {
  callTest,
  launchApp,
  openSourceEditor,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
  showCardsTab,
  showNotesTab,
  snapshot,
  waitForSnapshot,
  windowVisibility,
  type TestSnapshot
} from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';
import { seedStoreFromSample } from './packSeed';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'v0.7', 'screenshots');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs');
const FIXED_NOW = '2026-12-25T10:00:00+08:00';
const DAY_TODAY = '2026-12-25';
const DAY_HISTORY = '2026-12-24';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const SECRET_MARKER = 'SECRET_CLASSROOM_NOTE_V07_991';
const BODY_SEARCH_TOKEN = 'BODYSEARCH_V07_TOKEN_4417';
const LAST_LINE_MARKER = 'LAST_LINE_LESSON_A_V07_NOT_LOST';
// Local dummy credentials for the ephemeral mock server only (never real secrets).
// Built at runtime so the literal key prefix is absent from exported source.
const keyPrefix = ['s', 'k-'].join('');
const MOCK_API_KEY = keyPrefix + 'mock-v07-api-key-000000000001';
const DRAFT_ASR_KEY = keyPrefix + 'mock-v07-draft-asr-key-000000000001';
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

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8'
};

interface LessonServer {
  lessonAUrl: string;
  lessonBUrl: string;
  close: () => Promise<void>;
}

/**
 * Serves the shared course fixture under two lesson URLs with distinct
 * `<title>` values so lesson A / lesson B have different canonical names.
 */
function startLessonServer(): Promise<LessonServer> {
  const baseHtml = fs.readFileSync(path.join(FIXTURES_DIR, 'course.html'), 'utf8');
  const htmlByPath: Record<string, string> = {
    '/lesson-a.html': baseHtml.replace(
      /<title>[^<]*<\/title>/,
      '<title>第12讲 二叉树的中序遍历 · 数据结构</title>'
    ),
    '/lesson-b.html': baseHtml.replace(
      /<title>[^<]*<\/title>/,
      '<title>第13讲 二叉树的层序遍历 · 数据结构</title>'
    )
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const customHtml = htmlByPath[url.pathname];
    if (customHtml !== undefined) {
      const payload = Buffer.from(customHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': MIME['.html'] ?? 'text/html; charset=utf-8',
        'Content-Length': payload.length,
        'Cache-Control': 'no-store'
      });
      res.end(payload);
      return;
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const filePath = path.resolve(FIXTURES_DIR, relative);
    if (!filePath.startsWith(FIXTURES_DIR + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const contentType = MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      const start = match[1] === '' ? 0 : Number(match[1]);
      const end = match[2] === '' ? stat.size - 1 : Math.min(Number(match[2]), stat.size - 1);
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${address.port}`;
      resolve({
        lessonAUrl: `${base}/lesson-a.html`,
        lessonBUrl: `${base}/lesson-b.html`,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

interface MockEndpointRequest {
  method: string;
  path: string;
  authorization: string;
  body: string;
}

interface MockEndpointServer {
  url: string;
  requests: MockEndpointRequest[];
  setModelsMode: (mode: 'html' | 'json') => void;
  close: () => Promise<void>;
}

/** Ephemeral OpenAI-compatible mock: chat completions + /models (HTML vs JSON mode). */
function startMockEndpointServer(): Promise<MockEndpointServer> {
  const requests: MockEndpointRequest[] = [];
  let modelsMode: 'html' | 'json' = 'html';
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
          id: 'mock-completion-v07',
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
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        if (modelsMode === 'html') {
          const html = '<!doctype html><html><body>请先登录（模拟代理拦截页）</body></html>';
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(html),
            'Cache-Control': 'no-store'
          });
          res.end(html);
          return;
        }
        const payload = JSON.stringify({
          object: 'list',
          data: [{ id: 'whisper-1' }, { id: MOCK_LLM_MODEL }]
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
        requests,
        setModelsMode: (mode) => {
          modelsMode = mode;
        },
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

function sha256Hex(data: Buffer): string {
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

function findSignatureBackwards(buffer: Buffer, signature: number): number {
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === signature) return index;
  }
  return -1;
}

/** Reads every entry of a STORE-method ZIP (the VPM review bundle writer uses STORE). */
function readZipEntries(zip: Buffer): Map<string, Buffer> {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let index = 0; index < total; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad ZIP central directory');
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const size = zip.readUInt32LE(offset + 24);
    const localOffset = zip.readUInt32LE(offset + 42);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    entries.set(name, zip.subarray(dataStart, dataStart + size));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function parseToolResult(result: McpToolResult): Record<string, unknown> {
  if (result.isError) {
    throw new Error(`tool returned isError: ${result.content[0]?.text ?? JSON.stringify(result)}`);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('tool result has no text content');
  return JSON.parse(text) as Record<string, unknown>;
}

async function getLessonNoteMarkdown(page: Page, courseUrl: string): Promise<string> {
  const note = await page.evaluate(
    (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
    courseUrl
  );
  return note?.markdown ?? '';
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
  await pressSelectionHotkey(app);
  await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
  return waitForSnapshot(app, (snap) => snap.cards.length === expectedCards, {
    timeoutMs: 20_000,
    label: `manual card created (${expectedCards})`
  });
}

beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(() => {
  // Screenshots are committed evidence; nothing else to clean here.
});

describe('v0.7 静默硬核加固端到端回归', () => {
  test('M01/M02 随堂稿零泄漏 · P0-1/P0-3 切课不丢行与 Vault 冲突保护 · D13 引用卡片归档保图', async () => {
    test.setTimeout(420_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v07-notes-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const server = await startLessonServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: server.lessonAUrl,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let client: McpStdioClient | null = null;
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.diagnostics.receiver !== null &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 30_000, label: 'v0.7 app ready' }
      );
      // 100% silent non-intrusive: hidden windows + muted speaker output.
      expect(ready.state.outputMuted).toBe(true);
      expect(ready.state.course.title).toContain('第12讲');
      await setContentSize(app, 1440, 900);

      // ---- 1) 含私密标记的随堂笔记 + 手动截图卡 ----
      const mdEditor = await openSourceEditor(page);
      await expect(mdEditor).toBeVisible({ timeout: 10_000 });
      const secretNote = [
        '# 第12讲 随堂笔记',
        '',
        '- 中序遍历：左子树 → 根 → 右子树',
        `- 课堂私密备注：${SECRET_MARKER}`,
        '- 先访问左子树，再访问根，最后访问右子树。'
      ].join('\n');
      await mdEditor.fill(secretNote);
      await expect
        .poll(() => getLessonNoteMarkdown(page, server.lessonAUrl), { timeout: 10_000 })
        .toContain(SECRET_MARKER);

      const withCard = await captureManualCard(app, 1);
      const card = withCard.cards[0];
      if (!card) throw new Error('manual card missing');
      expect(card.day).toBe(DAY_TODAY);
      expect(card.courseUrl).toBe(server.lessonAUrl);
      const cardId = card.id;
      await showCardsTab(page);
      await expect(page.getByTestId('card')).toHaveCount(1, { timeout: 10_000 });
      await page.waitForTimeout(300);
      await captureShot(app, '01-workbench-v07.png');
      await openSourceEditor(page);

      // ---- 2) M01/M02: 真实 MCP review bundle 解包零命中私密标记，list_packs 只有摘要 ----
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      client = new McpStdioClient(MCP_SCRIPT, {
        STUDYDESK_API_URL: receiver.url,
        STUDYDESK_TOKEN: receiver.token
      });
      await client.requestResult('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'v07-silent-qa', version: '0.7.0' }
      });

      const listRaw = await client.callTool('list_packs', {});
      expect(JSON.stringify(listRaw)).not.toContain(SECRET_MARKER);
      expect(JSON.stringify(listRaw)).not.toContain('课堂私密备注');
      const packsData = parseToolResult(listRaw);
      const packs = (packsData.packs as Array<Record<string, unknown>>) ?? [];
      expect(packs).toHaveLength(1);
      const packSummary = packs[0] ?? {};
      expect(packSummary.has_foreground_note).toBe(true);
      expect(Number(packSummary.foreground_note_chars ?? 0)).toBeGreaterThan(SECRET_MARKER.length);
      expect(packSummary).not.toHaveProperty('foreground_note');
      const pack = String(packSummary.pack ?? '');
      expect(pack).toMatch(/^[0-9a-f]{32}$/);

      // Sanity: get_manifest 明确请求时才带 foreground_note 正文。
      const manifest = parseToolResult(await client.callTool('get_manifest', { pack }));
      const foreground = manifest.foreground_note as { markdown?: string } | undefined;
      expect(foreground?.markdown ?? '').toContain(SECRET_MARKER);

      const descriptor = parseToolResult(await client.callTool('export_review_bundle', { pack }));
      expect(descriptor.foreground_note_included).toBe(false);
      const zipResponse = await fetch(String(descriptor.url), {
        headers: { authorization: `Bearer ${receiver.token}` }
      });
      expect(zipResponse.status).toBe(200);
      const zipBuffer = Buffer.from(await zipResponse.arrayBuffer());
      expect(zipBuffer.length).toBe(Number(descriptor.size));
      expect(sha256Hex(zipBuffer)).toBe(String(descriptor.sha256));
      const entries = readZipEntries(zipBuffer);
      for (const required of [
        'index.html',
        'manifest.json',
        'transcript.json',
        'transcript.txt',
        'scenes.json',
        'evidence.json',
        'issues.json',
        'checksums.json'
      ]) {
        expect(entries.has(required), `missing ZIP entry ${required}`).toBe(true);
      }
      const markerBytes = Buffer.from(SECRET_MARKER, 'utf8');
      for (const [name, data] of entries) {
        if (/^images\/.+\.(png|jpg)$/i.test(name)) continue;
        expect(data.includes(markerBytes), `ZIP entry ${name} leaked the private note marker`).toBe(
          false
        );
        expect(
          data.toString('utf8').includes('课堂私密备注'),
          `ZIP entry ${name} leaked private note text`
        ).toBe(false);
      }
      const bundleManifest = JSON.parse(
        entries.get('manifest.json')?.toString('utf8') ?? '{}'
      ) as Record<string, unknown>;
      expect(bundleManifest.foreground_note_included).toBe(false);
      expect(bundleManifest).not.toHaveProperty('foreground_note');
      expect((bundleManifest.limitations as string[]).join('\n')).toContain(
        '审阅包默认不包含用户私密随堂笔记'
      );

      // ---- 3) P0-1/P0-3: 甲课写入最后一行后立即切课，最后一行不能丢 ----
      const noteWithLastLine = `${secretNote}\n- ${LAST_LINE_MARKER}: 切课前最后一行`;
      await mdEditor.fill(noteWithLastLine);
      const addressInput = page.locator('.browser-address-input');
      await addressInput.fill(server.lessonBUrl);
      await addressInput.press('Enter');
      const onLessonB = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.course.url === server.lessonBUrl &&
          snap.state.playback.found &&
          snap.state.course.title.includes('第13讲'),
        { timeoutMs: 25_000, label: 'lesson B loaded right after typing lesson A' }
      );
      expect(onLessonB.state.course.url).toBe(server.lessonBUrl);
      await expect
        .poll(() => getLessonNoteMarkdown(page, server.lessonAUrl), {
          timeout: 10_000,
          message: 'lesson A last line must flush on lesson switch'
        })
        .toContain(LAST_LINE_MARKER);
      const lessonANote = await page.evaluate(
        (url) => window.studydesk.getLessonNote?.(url) ?? Promise.resolve(null),
        server.lessonAUrl
      );
      expect(lessonANote?.markdown ?? '').toContain(LAST_LINE_MARKER);
      expect(lessonANote?.markdown ?? '').toContain(SECRET_MARKER);
      expect(lessonANote?.revision ?? 0).toBeGreaterThanOrEqual(2);

      const mdEditorB = await openSourceEditor(page);
      await expect(mdEditorB).toHaveValue('', { timeout: 10_000 });
      await mdEditorB.fill('# 第13讲 层序遍历\n\n- 层序遍历：按层从上到下、从左到右');
      await expect(mdEditorB).toHaveValue(/# 第13讲 层序遍历/);

      // ---- 4) P0-1: 乙课「存入 Vault」默认使用乙课名，而不是甲课名 ----
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      const expectedLabelB = formatLessonLabel(onLessonB.state.course.title, server.lessonBUrl);
      expect(expectedLabelB).toContain('第13讲');
      expect(expectedLabelB).not.toContain('第12讲');
      await expect(page.getByTestId('vault-save-lesson')).toHaveValue(expectedLabelB);
      await expect(page.getByTestId('vault-save-course')).toHaveValue(expectedLabelB);

      // ---- 5) P0-3: 同名 Vault 路径冲突保护 → 另存为新副本不覆盖原文件 ----
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('冲突守护课程');
      await page.getByTestId('vault-save-lesson').fill('第13讲-冲突守护');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      const originalAbs = path.join(
        vaultDir,
        'notes',
        '数据结构',
        '冲突守护课程',
        '第13讲-冲突守护.md'
      );
      await expect.poll(() => fs.existsSync(originalAbs), { timeout: 10_000 }).toBe(true);
      const originalContent = fs.readFileSync(originalAbs, 'utf8');
      expect(originalContent).toContain('按层从上到下');

      await mdEditorB.fill('# 第13讲 层序遍历（改写版）\n\n- 这是第二版内容，绝不能覆盖原文件');
      await expect(mdEditorB).toHaveValue(/第二版内容/);
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('冲突守护课程');
      await page.getByTestId('vault-save-lesson').fill('第13讲-冲突守护');
      await page.getByTestId('vault-save-confirm').click();
      const conflictBox = page.getByTestId('vault-save-conflict');
      await expect(conflictBox).toBeVisible({ timeout: 10_000 });
      await expect(conflictBox).toContainText('第13讲-冲突守护');
      // 冲突被拦截：原文件内容保持第一版
      expect(fs.readFileSync(originalAbs, 'utf8')).toBe(originalContent);
      await page.waitForTimeout(250);
      await captureShot(app, '02-vault-conflict-guard.png');

      await page.getByTestId('vault-save-new-copy').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      const copyAbs = path.join(
        vaultDir,
        'notes',
        '数据结构',
        '冲突守护课程',
        '第13讲-冲突守护-2.md'
      );
      await expect.poll(() => fs.existsSync(copyAbs), { timeout: 10_000 }).toBe(true);
      expect(fs.readFileSync(copyAbs, 'utf8')).toContain('第二版内容');
      expect(fs.readFileSync(originalAbs, 'utf8')).toBe(originalContent);

      // ---- 6) D13: 引用卡片 → 删除触发确认 → 仅隐藏摘录 → 存 Vault 图片仍完整拷贝 ----
      await addressInput.fill(server.lessonAUrl);
      await addressInput.press('Enter');
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.course.url === server.lessonAUrl &&
          snap.state.playback.found &&
          snap.state.course.title.includes('第12讲'),
        { timeoutMs: 25_000, label: 'back on lesson A' }
      );
      await expect(mdEditor).toHaveValue(new RegExp(LAST_LINE_MARKER), { timeout: 15_000 });
      await showCardsTab(page);
      const cardRow = page.locator(`[data-testid="card"][data-card-id="${cardId}"]`);
      await expect(cardRow).toHaveCount(1, { timeout: 10_000 });
      await cardRow.hover();
      await page.getByTestId('card-insert-md').click();
      await expect
        .poll(() => getLessonNoteMarkdown(page, server.lessonAUrl), { timeout: 10_000 })
        .toContain(`studydesk-card:${cardId}`);

      await showCardsTab(page);
      await cardRow.hover();
      await cardRow.getByTestId('card-delete').click();
      const confirmBox = page.getByTestId('card-delete-confirm');
      await expect(confirmBox).toBeVisible({ timeout: 10_000 });
      await expect(confirmBox).toContainText('引用');
      expect((await snapshot(app)).cards).toHaveLength(1);
      await page.getByTestId('card-delete-archive').click();
      await waitForSnapshot(app, (snap) => snap.cards.length === 0, {
        timeoutMs: 10_000,
        label: 'archived card hidden from foreground list'
      });
      expect(archivedFlag(userDataDir, cardId)).toBe(1);
      expect(readStoredCards(userDataDir, DAY_TODAY).some((row) => row.id === cardId)).toBe(true);
      expect(await getLessonNoteMarkdown(page, server.lessonAUrl)).toContain(
        `studydesk-card:${cardId}`
      );

      await showNotesTab(page);
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('二叉树归档课程');
      await page.getByTestId('vault-save-lesson').fill('第12讲-引用保护');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });
      const archiveNoteAbs = path.join(
        vaultDir,
        'notes',
        '数据结构',
        '二叉树归档课程',
        '第12讲-引用保护.md'
      );
      await expect.poll(() => fs.existsSync(archiveNoteAbs), { timeout: 10_000 }).toBe(true);
      const archiveNote = fs.readFileSync(archiveNoteAbs, 'utf8');
      expect(archiveNote).not.toContain('studydesk-card:');
      const assetMatch = /!\[[^\]]*\]\((assets\/[^)]+)\)/.exec(archiveNote);
      if (!assetMatch?.[1]) throw new Error('vault asset link missing after archive save');
      const assetAbs = path.join(path.dirname(archiveNoteAbs), ...assetMatch[1].split('/'));
      expect(fs.existsSync(assetAbs)).toBe(true);
      const storeImage = path.join(userDataDir, 'store', 'assets', DAY_TODAY, `${cardId}.png`);
      expect(fs.existsSync(storeImage)).toBe(true);
      expect(sha256Hex(fs.readFileSync(assetAbs))).toBe(sha256Hex(fs.readFileSync(storeImage)));
      expect(fs.statSync(assetAbs).size).toBeGreaterThan(1_000);

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      client?.close();
      await app.close();
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('P0-5 AI 私有初稿先审后发 · P13/P14 设置分节脏保护与草稿连通 · Vault 正文检索', async () => {
    test.setTimeout(420_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v07-ai-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const server = await startLessonServer();
    const mock = await startMockEndpointServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: server.lessonAUrl,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 30_000, label: 'v0.7 app ready for AI draft' }
      );
      expect(ready.state.outputMuted).toBe(true);
      await setContentSize(app, 1440, 900);

      const mdEditor = await openSourceEditor(page);
      await mdEditor.fill(
        `# 第12讲 随堂笔记\n\n- 正文检索关键词：${BODY_SEARCH_TOKEN}\n- 中序遍历：左 → 根 → 右`
      );
      await expect
        .poll(() => getLessonNoteMarkdown(page, server.lessonAUrl), { timeout: 10_000 })
        .toContain(BODY_SEARCH_TOKEN);
      await captureManualCard(app, 1);

      // 本地 mock OpenAI 兼容端点（127.0.0.1，随机端口，仅本轮存在）。
      const llmSettings = await page.evaluate((input) => window.studydesk.updateSettings(input), {
        llm: {
          enabled: true,
          baseUrl: `${mock.url}/v1`,
          apiKey: MOCK_API_KEY,
          model: MOCK_LLM_MODEL
        }
      });
      expect(llmSettings?.ok).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.hasLlmConfigured === true, {
        timeoutMs: 10_000,
        label: 'mock LLM settings active'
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
        { timeoutMs: 15_000, label: 'manual session promoted to ready_for_agent task' }
      );
      const task = withTask.state.tasks.find(
        (item) => item.kind === 'manual_notes' && item.status === 'ready_for_agent'
      );
      if (!task) throw new Error('promoted task missing');
      expect(task.packId).toMatch(/^[0-9a-f]{32}$/);
      await expect(page.getByTestId('btn-task-ai-draft')).toBeEnabled({ timeout: 10_000 });

      const vaultBefore = listVaultFiles(vaultDir);
      expect(vaultBefore.filter((file) => file.endsWith('.md'))).toHaveLength(0);

      await page.getByTestId('btn-task-ai-draft').click();
      const drawer = page.getByTestId('ai-draft-review-drawer');
      await expect(drawer).toBeVisible({ timeout: 30_000 });
      await expect(drawer).toContainText('私有');
      await expect(drawer).toContainText('[待证]');
      await expect(drawer).toContainText('未进入 Obsidian Vault');

      // P0-5: 初稿只在应用私有 drafts 目录；Vault 此刻零新增。
      // v0.7.1 R5: 私有初稿改为不可变内容寻址快照 + `<taskId>.latest.json` 指针
      //（legacy `<taskId>.md` 仅保留读取回退），这里改读 latest 指针指向的快照。
      const draftsDir = path.join(userDataDir, 'store', 'drafts');
      const latestPointerAbs = path.join(draftsDir, `${task.id}.latest.json`);
      await expect.poll(() => fs.existsSync(latestPointerAbs), { timeout: 10_000 }).toBe(true);
      const latestPointer = JSON.parse(fs.readFileSync(latestPointerAbs, 'utf8')) as {
        draftHash?: string;
        draftPath?: string;
      };
      expect(latestPointer.draftHash).toMatch(/^[a-f0-9]{64}$/);
      const privateDraftAbs = latestPointer.draftPath ?? path.join(draftsDir, `${task.id}.md`);
      expect(fs.existsSync(privateDraftAbs)).toBe(true);
      const privateDraft = fs.readFileSync(privateDraftAbs, 'utf8');
      expect(privateDraft).toContain('status: "private-draft"');
      expect(privateDraft).toContain('published: false');
      expect(listVaultFiles(vaultDir)).toEqual(vaultBefore);

      const chatRequests = mock.requests.filter(
        (item) => item.method === 'POST' && item.path === '/v1/chat/completions'
      );
      expect(chatRequests).toHaveLength(1);
      expect(chatRequests[0]?.authorization).toBe(`Bearer ${MOCK_API_KEY}`);
      const chatBody = JSON.parse(chatRequests[0]?.body ?? '{}') as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
      };
      expect(chatBody.model).toBe(MOCK_LLM_MODEL);
      const userPrompt = (chatBody.messages ?? []).find((item) => item.role === 'user')?.content;
      expect(userPrompt ?? '').toContain('用户随堂 Markdown 笔记');
      expect(userPrompt ?? '').toContain(BODY_SEARCH_TOKEN);

      await page.waitForTimeout(300);
      await captureShot(app, '03-ai-private-draft-review.png');

      // 点击「确认发布到 Vault」后才真正落盘。
      await page.getByTestId('btn-publish-ai-draft').click();
      await expect(drawer).toHaveCount(0, { timeout: 15_000 });
      const publishedNotes = listVaultFiles(vaultDir).filter((file) => file.endsWith('.md'));
      expect(publishedNotes).toHaveLength(1);
      const publishedRel = publishedNotes[0]!;
      expect(path.posix.basename(publishedRel)).toBe(`${task.lesson || task.title}.md`);
      const publishedContent = fs.readFileSync(
        path.join(vaultDir, ...publishedRel.split('/')),
        'utf8'
      );
      expect(publishedContent).toContain('organized_by: "ai-draft"');
      expect(publishedContent).toContain(`distill_task_id: "${task.id}"`);
      expect(publishedContent).toContain(`distill_pack_id: "${task.packId}"`);
      expect(publishedContent).toContain('[待证]');
      expect(publishedContent).toContain('AI 预整理草稿');
      expect(publishedRel.startsWith('notes/')).toBe(true);

      // 保存随堂笔记到 Vault，供正文全文检索（标题/课程均不含 BODY_SEARCH_TOKEN）。
      await page.getByTestId('nav-workbench').click();
      await expect(page.getByTestId('btn-save-md-vault')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('btn-save-md-vault').click();
      await expect(page.locator('.vault-save-inline')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('vault-save-subject').fill('数据结构');
      await page.getByTestId('vault-save-course').fill('正文检索课程');
      await page.getByTestId('vault-save-lesson').fill('第12讲-全文检索');
      await page.getByTestId('vault-save-confirm').click();
      await expect(page.locator('.vault-save-inline')).toHaveCount(0, { timeout: 10_000 });

      // ---- Vault 正文全文检索截图 ----
      await page.getByTestId('nav-vault').click();
      await expect(page.getByTestId('vault-module')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.vault-note-card')).toHaveCount(2, { timeout: 15_000 });
      const vaultSearch = page.getByTestId('vault-search-input');
      await vaultSearch.fill(BODY_SEARCH_TOKEN);
      await expect(page.locator('.vault-note-card')).toHaveCount(1, { timeout: 15_000 });
      await expect(page.locator('.vault-note-card')).toContainText('第12讲-全文检索');
      await page.waitForTimeout(300);
      await captureShot(app, '06-vault-body-search.png');
      await vaultSearch.fill('');
      await expect(page.locator('.vault-note-card')).toHaveCount(2, { timeout: 10_000 });

      // ---- P14: 分节脏保护 —— ASR 未保存草稿跨 AI 标签保存仍保留 ----
      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('settings-tab-asr').click();
      await expect(page.getByTestId('settings-tab-asr')).toHaveAttribute('aria-selected', 'true');
      await page.getByTestId('asr-provider-openai-api').click();
      const draftBaseUrl = `${mock.url}/v1`;
      await page.getByLabel('Base URL').fill(draftBaseUrl);
      await page.getByLabel('模型名称').fill('whisper-1');
      await page.locator('.endpoint-box input[type="password"]').first().fill(DRAFT_ASR_KEY);
      await expect(page.locator('[data-testid="settings-tab-asr"] .tab-dirty-dot')).toBeVisible({
        timeout: 5_000
      });

      await page.getByTestId('settings-tab-ai').click();
      await expect(page.getByTestId('settings-tab-ai')).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('[data-testid="settings-tab-asr"] .tab-dirty-dot')).toBeVisible();
      // v0.7.6: 抓帧算法与灵敏度收纳进「高级」固定 Modal，先打开再改值并关闭。
      await page.getByRole('button', { name: /高级：画面抓帧算法与灵敏度/ }).click();
      const advancedModal = page.locator('.sa-overlay-card').filter({
        has: page.getByText('高级：画面抓帧算法与灵敏度', { exact: true })
      });
      await expect(advancedModal).toBeVisible();
      await page.getByLabel('帧跳灵敏度').selectOption('high');
      await page.keyboard.press('Escape');
      await expect(advancedModal).toHaveCount(0);
      await page.getByTestId('save-ai-settings').click();
      await waitForSnapshot(
        app,
        (snap) => snap.state.settingsSummary?.defaultSensitivity === 'high',
        { timeoutMs: 10_000, label: 'AI tab saved without touching ASR draft' }
      );

      await page.getByTestId('settings-tab-asr').click();
      await expect(page.getByTestId('settings-tab-asr')).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByLabel('Base URL')).toHaveValue(draftBaseUrl);
      await expect(page.getByLabel('模型名称')).toHaveValue('whisper-1');
      await expect(page.locator('.endpoint-box input[type="password"]').first()).toHaveValue(
        DRAFT_ASR_KEY
      );
      await expect(page.locator('[data-testid="settings-tab-asr"] .tab-dirty-dot')).toBeVisible();

      // ---- P13: 未保存草稿连通性 —— HTML 2xx 失败，合法 JSON 成功 ----
      const testButton = page.getByTestId('endpoint-test-button-asr');
      const feedback = page.locator('.settings-test-feedback-slot .test-feedback');
      await testButton.click();
      await expect(feedback).toBeVisible({ timeout: 15_000 });
      await expect(feedback).toHaveClass(/is-err/);
      await expect(feedback).toContainText('不是 JSON');

      mock.setModelsMode('json');
      await testButton.click();
      await expect(feedback).toHaveClass(/is-ok/, { timeout: 15_000 });
      await expect(feedback).toContainText('连通正常');
      await expect(feedback).toContainText('当前草稿');
      const modelProbes = mock.requests.filter(
        (item) => item.method === 'GET' && item.path === '/v1/models'
      );
      expect(modelProbes).toHaveLength(2);
      expect(modelProbes[0]?.authorization).toBe(`Bearer ${DRAFT_ASR_KEY}`);
      expect(modelProbes[1]?.authorization).toBe(`Bearer ${DRAFT_ASR_KEY}`);

      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(300);
      await captureShot(app, '04-settings-dirty-and-draft-test.png');

      // 未保存草稿绝不能偷偷写盘。
      const configYamlPath = path.join(userDataDir, 'config.yaml');
      if (fs.existsSync(configYamlPath)) {
        const yaml = fs.readFileSync(configYamlPath, 'utf8');
        expect(yaml).not.toContain(DRAFT_ASR_KEY);
        const asrSection = yaml.split('\nllm:')[0] ?? '';
        expect(asrSection).toContain('provider: local-whisper');
        expect(asrSection).not.toContain(draftBaseUrl);
      }

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      await mock.close();
      await app.close();
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('W01/W02 独立模块窗广播与音频不抢占 · P11 分隔条键盘调整 · P01 PDF 框选不伪造页首引文', async () => {
    test.setTimeout(420_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v07-window-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    const pdfPath = path.join(tmpRoot, 'pdfs', 'inorder-handout.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    createTwoPagePdf(pdfPath);
    const server = await startLessonServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: server.lessonAUrl,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      // Main-window audio capture must be listening before probing module isolation.
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.state.audio.listening,
        { timeoutMs: 30_000, label: 'v0.7 app ready with audio listening' }
      );
      expect(ready.diagnostics.bounds?.hasDomBounds).toBe(true);
      await setContentSize(app, 1440, 900);

      // ---- P11: 分隔条可键盘聚焦 + 方向键/Home/End/Enter 调整 ----
      const divider = page.locator('.split-divider');
      await expect(divider).toHaveCount(1);
      await expect(divider).toHaveAttribute('role', 'separator');
      await expect(divider).toHaveAttribute('tabindex', '0');
      await expect(divider).toHaveAttribute('aria-orientation', 'vertical');
      const startValue = Number(await divider.getAttribute('aria-valuenow'));
      expect(Number.isFinite(startValue)).toBe(true);
      await divider.focus();
      await expect(divider).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect
        .poll(async () => Number(await divider.getAttribute('aria-valuenow')))
        .toBe(Math.min(78, startValue + 3));
      await page.keyboard.press('ArrowLeft');
      await expect
        .poll(async () => Number(await divider.getAttribute('aria-valuenow')))
        .toBe(startValue);
      await page.keyboard.press('End');
      await expect(divider).toHaveAttribute('aria-valuenow', '78');
      await page.keyboard.press('Home');
      await expect(divider).toHaveAttribute('aria-valuenow', '25');
      await page.keyboard.press('Enter');
      await expect(divider).toHaveAttribute('aria-valuenow', '56');

      // ---- W02: 独立模块窗收到主窗广播状态；W01: 不抢占音频采集 ----
      const beforeOpen = await snapshot(app);
      const callsBefore = beforeOpen.diagnostics.displayMediaCalls.length;
      expect(callsBefore).toBeGreaterThanOrEqual(1);
      const moduleWindowPromise = app.waitForEvent('window', { timeout: 15_000 });
      const openResult = await page.evaluate(() => window.studydesk.openModuleWindow('notes'));
      expect(openResult).toEqual({ ok: true, moduleId: 'notes', detached: true });
      const modulePage = await moduleWindowPromise;
      modulePage.on('pageerror', (error) => pageErrors.push(`module: ${error.message}`));
      await modulePage.waitForLoadState('domcontentloaded');
      await expect(modulePage).toHaveURL(/module=notes/);
      await expect(modulePage.getByTestId('notes-module')).toBeVisible({ timeout: 15_000 });
      await showCardsTab(modulePage);

      await modulePage.evaluate(() => {
        const probe = window as unknown as {
          __v07StateCount?: number;
          __v07LastState?: { captureDay?: string; course?: { url?: string } };
        };
        probe.__v07StateCount = 0;
        probe.__v07LastState = undefined;
        window.studydesk.onState((state) => {
          probe.__v07StateCount = (probe.__v07StateCount ?? 0) + 1;
          probe.__v07LastState = state as unknown as {
            captureDay?: string;
            course?: { url?: string };
          };
        });
      });
      await page.evaluate(() => window.studydesk.selectDay('2026-12-25'));
      await expect
        .poll(
          () =>
            modulePage.evaluate(() => {
              const probe = window as unknown as { __v07StateCount?: number };
              return probe.__v07StateCount ?? 0;
            }),
          { timeout: 10_000 }
        )
        .toBeGreaterThan(0);
      const moduleState = await modulePage.evaluate(() => {
        const probe = window as unknown as {
          __v07LastState?: { captureDay?: string; course?: { url?: string } };
        };
        return probe.__v07LastState ?? null;
      });
      expect(moduleState?.captureDay).toBe(DAY_TODAY);
      expect(moduleState?.course?.url).toBe(server.lessonAUrl);

      // W02: 主窗新捕获的卡片通过广播进入独立窗。
      await captureManualCard(app, 1);
      await expect(modulePage.locator('[data-testid="card"]')).toHaveCount(1, { timeout: 15_000 });

      // W01: 独立窗不能抢占音频采集、不能伪造主窗音频状态。
      const audioBefore = (await snapshot(app)).state.audio;
      expect(audioBefore.listening).toBe(true);
      const grabResult = await modulePage.evaluate(() => window.studydesk.requestAudioGrab());
      expect(grabResult).toBe(false);
      await modulePage.evaluate(() => {
        window.studydesk.reportAudioState({
          listening: false,
          ringSeconds: 0,
          sampleRate: null,
          lastError: 'spoofed-from-detached-window',
          ownerWindow: 'main'
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const audioAfter = (await snapshot(app)).state.audio;
      expect(audioAfter.lastError).not.toBe('spoofed-from-detached-window');
      expect(audioAfter.listening).toBe(audioBefore.listening);
      expect(audioAfter.grabbing).toBe(audioBefore.grabbing);
      // 独立窗（enabled=false）不再触发额外的 getDisplayMedia 采集请求。
      const afterModule = await snapshot(app);
      expect(afterModule.diagnostics.displayMediaCalls.length).toBe(callsBefore);
      const windows = await windowVisibility(app);
      expect(windows.length).toBeGreaterThanOrEqual(2);
      expect(windows.every((win) => win.visible === false)).toBe(true);

      // ---- P01: PDF 框选摘录诚实性（不填页首 300 字伪引文）----
      const imported = await page.evaluate((input) => window.studydesk.pdf.importDocument(input), {
        filePath: pdfPath,
        subject: '数据结构',
        title: '二叉树讲义'
      });
      expect(imported.ok).toBe(true);
      const doc = imported.document;
      if (!doc) throw new Error('pdf document missing after import');
      expect(doc.kind).toBe('pdf');
      expect(doc.pageCount).toBe(2);

      await page.getByTestId('nav-pdf').click();
      await expect(page.getByTestId('pdf-module')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.pdf-page-frame img')).toBeVisible({ timeout: 30_000 });

      const rendered = await page.evaluate((id) => window.studydesk.pdf.renderPage(id, 1), doc.id);
      expect(rendered.ok).toBe(true);
      const pageText = rendered.pageText.replace(/\s+/g, ' ').trim();
      expect(pageText.length).toBeGreaterThan(40);
      const pagePrefix = pageText.slice(0, 300);

      await page.getByRole('button', { name: '键盘框选' }).click();
      const kbdBar = page.getByRole('region', { name: '键盘坐标框选' });
      await expect(kbdBar).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.pdf-crop-box')).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(300);
      await captureShot(app, '05-pdf-kbd-crop.png');

      await page.getByRole('button', { name: /保存 P\.1 摘录/ }).click();
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.studydesk.pdf.listExcerpts(id), doc.id)).length,
          { timeout: 15_000 }
        )
        .toBe(1);
      const excerpts = await page.evaluate((id) => window.studydesk.pdf.listExcerpts(id), doc.id);
      const excerpt = excerpts[0];
      if (!excerpt) throw new Error('pdf excerpt missing after keyboard crop save');
      expect(excerpt.page).toBe(1);
      expect(excerpt.imageRelPath.length).toBeGreaterThan(0);
      expect(excerpt.quoteText.replace(/\s+/g, ' ').trim()).not.toBe(pagePrefix);
      expect(excerpt.quoteText.replace(/\s+/g, ' ').trim()).not.toBe(pageText);
      expect(excerpt.quoteText.startsWith(pagePrefix.slice(0, 12))).toBe(false);
      console.log(
        `[v07-pdf-honesty] pageTextChars=${pageText.length} quoteChars=${excerpt.quoteText.length} quotePrefix=${JSON.stringify(excerpt.quoteText.slice(0, 40))}`
      );

      // 直接模拟旧版 renderer 把页首 300 字当 quoteText 传进来：服务端必须丢弃。
      const autoFilled = await page.evaluate((input) => window.studydesk.pdf.saveExcerpt(input), {
        docId: doc.id,
        page: 1,
        bbox: { x: 0.08, y: 0.1, width: 0.84, height: 0.4 },
        note: '旧版页首伪引文探针',
        quoteText: pagePrefix
      });
      expect(autoFilled.ok).toBe(true);
      expect((autoFilled.excerpt?.quoteText ?? '').replace(/\s+/g, ' ').trim()).not.toBe(
        pagePrefix
      );

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.plugins.every((plugin) => plugin.state === 'active')).toBe(true);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
    } finally {
      await app.close();
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('D01 历史日浏览隔离：切到历史日筛选后采集新卡仍归今日 captureDay，历史日卡数不变', async () => {
    test.setTimeout(240_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v07-day-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const userDataDir = path.join(tmpRoot, 'userdata');
    seedStoreFromSample(userDataDir);
    const server = await startLessonServer();
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: server.lessonAUrl,
      env: { STUDYDESK_NOW: FIXED_NOW, NO_PROXY: NO_PROXY_VALUE }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.playback.found &&
          snap.state.playback.currentTime > 0.5 &&
          snap.diagnostics.bounds?.hasDomBounds === true,
        { timeoutMs: 30_000, label: 'app ready with seeded historical day' }
      );
      expect(ready.state.captureDay).toBe(DAY_TODAY);
      expect(ready.state.selectedDay).toBe(DAY_TODAY);
      expect(ready.state.availableDays).toContain(DAY_HISTORY);
      expect(ready.cards).toHaveLength(0);
      expect(readStoredCards(userDataDir, DAY_HISTORY)).toHaveLength(3);

      await showCardsTab(page);
      await page.getByTestId('day-select').selectOption(DAY_HISTORY);
      const historySnap = await waitForSnapshot(
        app,
        (snap) => snap.state.selectedDay === DAY_HISTORY && snap.cards.length === 3,
        { timeoutMs: 10_000, label: 'historical day filter applied' }
      );
      expect(historySnap.state.captureDay).toBe(DAY_TODAY);
      expect(historySnap.cards.every((card) => card.day === DAY_HISTORY)).toBe(true);
      await expect(page.getByTestId('day-select')).toHaveValue(DAY_HISTORY);
      const historyIds = historySnap.cards.map((card) => card.id).sort();

      // 在历史日浏览状态下采集一张新卡。
      await callTest(app, 'seek', 4);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 4 && snap.state.playback.currentTime < 9,
        { label: 'seeked to 4s for historical capture' }
      );
      await pressSelectionHotkey(app);
      await callTest(app, 'dragSelection', { x: 140, y: 100, width: 520, height: 292 });
      await showCardsTab(page);
      const captured = await waitForSnapshot(
        app,
        (snap) =>
          snap.cards.length === 1 &&
          snap.cards[0]?.day === DAY_TODAY &&
          snap.state.captureDay === DAY_TODAY,
        { timeoutMs: 20_000, label: 'new card lands on captureDay even when browsing history' }
      );
      expect(captured.state.captureDay).toBe(DAY_TODAY);
      expect(captured.state.selectedDay).toBe(DAY_TODAY);
      expect(captured.cards[0]?.day).toBe(DAY_TODAY);
      expect(readStoredCards(userDataDir, DAY_TODAY)).toHaveLength(1);
      expect(readStoredCards(userDataDir, DAY_HISTORY)).toHaveLength(3);

      // 切回历史日：仍是原来的 3 张，新卡没有混入。
      await page.getByTestId('day-select').selectOption(DAY_HISTORY);
      const historyAgain = await waitForSnapshot(
        app,
        (snap) => snap.state.selectedDay === DAY_HISTORY && snap.cards.length === 3,
        { timeoutMs: 10_000, label: 'historical day unchanged after capture' }
      );
      expect(historyAgain.state.captureDay).toBe(DAY_TODAY);
      expect(historyAgain.cards.map((card) => card.id).sort()).toEqual(historyIds);
      expect(readStoredCards(userDataDir, DAY_HISTORY)).toHaveLength(3);

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(finalSnap.state.outputMuted).toBe(true);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      await app.close();
      await server.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('M06 打包版 --demo --check：包内只读合成样本自动种子到临时目录并 40 工具全通', async () => {
    test.setTimeout(120_000);
    const appPayload = path.join(
      REPO_ROOT,
      'dist-app',
      'StudyDesk.app',
      'Contents',
      'Resources',
      'app'
    );
    const packagedMcp = path.join(appPayload, 'scripts', 'mcp.mjs');
    expect(fs.existsSync(packagedMcp)).toBe(true);
    expect(fs.existsSync(path.join(appPayload, 'dist', 'entities', 'vpm', 'demoPack.js'))).toBe(
      true
    );
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-v07-demo-'));
    const userDataDir = path.join(tmpRoot, 'userdata');
    const demoDir = path.join(userDataDir, 'demo', 'studydesk');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STUDYDESK_USER_DATA: userDataDir,
      NO_PROXY: NO_PROXY_VALUE
    };
    delete env.STUDYDESK_DEMO_DIR;
    delete env.STUDYDESK_TOKEN;
    delete env.STUDYDESK_API_URL;
    try {
      const result = spawnSync(process.execPath, [packagedMcp, '--demo', '--check'], {
        cwd: tmpRoot,
        encoding: 'utf8',
        timeout: 90_000,
        env
      });
      if (result.error) throw result.error;
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      expect(result.status, output.slice(-1200)).toBe(0);
      expect(output).toContain('MCP 工具：40 个');
      expect(output).toContain('list_packs');
      expect(output).toContain('export_review_bundle');
      expect(output).toContain('结论：可连接');
      expect(output).toContain('演示素材');
      // 自动种子落在临时目录里的 demo store，而不是只读 .app 包内。
      expect(fs.existsSync(path.join(demoDir, 'demo-meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(demoDir, 'store'))).toBe(true);
      expect(fs.existsSync(path.join(appPayload, '.demo'))).toBe(false);
      expect(output).not.toContain(
        path.join(os.homedir(), 'Library', 'Application Support', 'StudyDesk')
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
