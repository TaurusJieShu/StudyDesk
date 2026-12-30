import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { AppState } from '../../src/shared/ipc';

const requireFromHere = createRequire(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures');

export interface LaunchOptions {
  vaultDir: string;
  userDataDir: string;
  packagedExecutable?: string;
  courseUrl?: string;
  receiverPort?: string;
  env?: Record<string, string>;
  electronArgs?: string[];
}

export interface TestSnapshot {
  state: AppState;
  cards: Array<{
    id: string;
    day: string;
    created: string;
    source: 'webview' | 'extension';
    track?: 'manual' | 'distill';
    course: string;
    courseUrl: string;
    anchor: string;
    anchorSeconds: number;
    image: string;
    audio: string | null;
    captions: string[];
    width: number;
    height: number;
    note: string;
    transcript: Array<{ time: number; text: string }>;
    imageUrl: string;
    audioUrl: string | null;
  }>;
  diagnostics: {
    lastPersist: {
      cardId: string;
      rect: { x: number; y: number; width: number; height: number };
      captureMs: number;
      writeMs: number;
      pngBytes: number;
      pixelWidth: number;
      pixelHeight: number;
      scaleX: number;
      scaleY: number;
      scaleMismatch: boolean;
      clippedByViewport: boolean;
      totalMs: number;
      at: string;
    } | null;
    lastNoteWrite: { cardId: string; writeMs: number; bytes: number; at: string } | null;
    lastAudioGrab: {
      cardId: string;
      wavBytes: number;
      durationSeconds: number;
      audioWindowStart?: number;
      sampleRate: number;
      elapsedMs: number;
      transcriptionMs: number;
      transcript: string;
      segments: Array<{ time: number; text: string }>;
      rawUnitCount: number;
      error: string | null;
      at: string;
      playbackBefore: {
        found: boolean;
        currentTime: number;
        duration: number | null;
        paused: boolean;
      };
      playbackAfter: {
        found: boolean;
        currentTime: number;
        duration: number | null;
        paused: boolean;
      };
      courseMutedAfter: boolean;
      echoEnabled: boolean;
      transcriber: string;
      transcriberDetail: string;
    } | null;
    lastExtensionCapture: {
      cardId: string;
      transport: string;
      rawSource: string;
      imageBytes: number;
      audioBytes: number;
      captions: number;
      rect: {
        dpr: number | null;
        scaleX: number | null;
        scaleY: number | null;
        scaleMismatch: boolean | null;
        clippedByScreenshot: boolean | null;
      };
      at: string;
    } | null;
    storePath: string | null;
    migration: {
      legacy: boolean;
      imported: number;
      skipped: number;
      days: string[];
      removed: string[];
      notesKept: number;
      errors: string[];
    } | null;
    receiver: { host: string; port: number; url: string; token: string } | null;
    displayMediaCalls: Array<{
      at: string;
      session: string;
      enableLocalEcho: boolean;
      audioRequested: boolean;
      videoRequested: boolean;
    }>;
    courseMuted: boolean;
    courseAudible: boolean;
    crashReports: Array<{
      type: string;
      message: string;
      stack: string | null;
      detail: Record<string, unknown> | null;
      at: string;
    }>;
    captureBusy: boolean;
    selectionActive: boolean;
    courseEditable: boolean;
    bounds: {
      window: number[];
      course: { x: number; y: number; width: number; height: number };
      selector: { x: number; y: number; width: number; height: number };
      selectorVisible: boolean;
      courseVisible: boolean;
      hasDomBounds: boolean;
      topbarHeight: number;
    } | null;
  };
}

export async function launchApp(
  options: LaunchOptions
): Promise<{ app: ElectronApplication; page: Page }> {
  const executablePath = options.packagedExecutable ?? (requireFromHere('electron') as string);
  const inheritedEnv = { ...process.env };
  delete inheritedEnv.FORCE_COLOR;
  const app = await electron.launch({
    executablePath,
    args: options.packagedExecutable ? [] : [...(options.electronArgs ?? []), REPO_ROOT],
    cwd: REPO_ROOT,
    env: {
      ...inheritedEnv,
      STUDYDESK_E2E: '1',
      STUDYDESK_E2E_SILENT: '1',
      STUDYDESK_VAULT: options.vaultDir,
      STUDYDESK_USER_DATA: options.userDataDir,
      STUDYDESK_RECEIVER_PORT: options.receiverPort ?? '0',
      ...(options.courseUrl ? { STUDYDESK_COURSE_URL: options.courseUrl } : {}),
      ...options.env
    }
  });
  const page = await waitForUiPage(app);
  return { app, page };
}

async function waitForUiPage(app: ElectronApplication): Promise<Page> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const candidate of app.windows()) {
      const url = candidate.url();
      if (url.includes('index.html')) {
        await candidate.waitForLoadState('domcontentloaded');
        return candidate;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('UI window did not appear');
}

export async function snapshot(app: ElectronApplication): Promise<TestSnapshot> {
  return (await app.evaluate(() => {
    const api = (globalThis as { __studydeskTest?: { snapshot: () => unknown } }).__studydeskTest;
    if (!api) throw new Error('__studydeskTest is not installed');
    return api.snapshot();
  })) as TestSnapshot;
}

/** Switches NotesPanel to the 摘录 tab (cards are not rendered in 随堂笔记 view). */
export async function showCardsTab(page: Page): Promise<void> {
  const tab = page.getByTestId('notes-mode-cards');
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
}

/** Switches NotesPanel to the 摘录 notes tab. */
export async function showNotesTab(page: Page): Promise<void> {
  const tab = page.getByTestId('notes-mode-notes');
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
}

/**
 * Relaxed pre-split default: tests that immediately fill whole-document Markdown
 * must start in 伴看 and are allowed to open the 源码 fallback.
 *
 * After the 312 restart a lesson with a finished note auto-opens 成品; tests
 * promoting a note into Vault should call `ensureCompanionNotesTab` instead.
 * Live Preview (v0.7.6 #243) edits one block at a time; tests that fill/read whole
 * multi-line Markdown documents use the built-in 源码 mode.
 */
export async function openSourceEditor(page: Page): Promise<ReturnType<Page['getByTestId']>> {
  const tab = page.getByTestId('notes-mode-notes');
  await tab.click().catch(() => undefined);
  const editor = page.getByTestId('live-md-editor');
  await editor.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
  if (!(await editor.isVisible().catch(() => false))) {
    await tab.click().catch(() => undefined);
  }
  const source = page.getByTestId('lesson-markdown-source');
  if (!(await source.isVisible().catch(() => false))) {
    await page.getByTestId('btn-toggle-md-source').click();
  }
  await source.waitFor({ state: 'visible', timeout: 10_000 });
  return source;
}

/**
 * #312 restart: a lesson with a finished note auto-opens 成品. Legacy suites that
 * write and promote a companion note first must explicitly switch to 伴看 and
 * re-assert the editor after the asynchronous desk match settles.
 */
export async function ensureCompanionNotesTab(page: Page): Promise<boolean> {
  const tab = page.getByTestId('notes-mode-notes');
  await tab.click().catch(() => undefined);
  const editor = page.getByTestId('live-md-editor');
  const source = page.getByTestId('lesson-markdown-source');
  await editor.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
  if (
    (await editor.isVisible().catch(() => false)) ||
    (await source.isVisible().catch(() => false))
  ) {
    return true;
  }
  await tab.click().catch(() => undefined);
  await editor.waitFor({ state: 'visible', timeout: 3_000 }).catch(() => undefined);
  return (
    (await editor.isVisible().catch(() => false)) || (await source.isVisible().catch(() => false))
  );
}

/** Returns to Live Preview (实时渲染) mode. */
export async function closeSourceEditor(page: Page): Promise<void> {
  if (
    await page
      .getByTestId('lesson-markdown-source')
      .isVisible()
      .catch(() => false)
  ) {
    await page.getByTestId('btn-toggle-md-source').click();
    await page.getByTestId('live-md-editor').waitFor({ state: 'visible', timeout: 10_000 });
  }
}

/**
 * #312 restart bridge for legacy suites that promote a companion note into the
 * Vault: ensure the 伴看 tab, then open the bottom-row 存入 Vault action.
 */
export async function openVaultSaveFromCompanion(page: Page): Promise<void> {
  const ready = await ensureCompanionNotesTab(page);
  if (!ready) throw new Error('companion notes tab did not become available');
  const save = page.getByTestId('btn-save-md-vault');
  await save.waitFor({ state: 'visible', timeout: 10_000 });
  await save.click();
}

/**
 * #312: the low-frequency 素材整理 sheet moved into the `…` menu. Open it from
 * the companion tab and wait for the fixed modal.
 */
export async function openAfterClassFromMoreMenu(page: Page): Promise<void> {
  const ready = await ensureCompanionNotesTab(page);
  if (!ready) throw new Error('companion notes tab did not become available');
  await page.getByTestId('notes-more-menu-trigger').click();
  const item = page.getByTestId('notes-more-promote');
  await item.waitFor({ state: 'visible', timeout: 10_000 });
  await item.click();
  await page.getByTestId('afterclass-modal').waitFor({ state: 'visible', timeout: 10_000 });
}

export async function callTest<T = unknown>(
  app: ElectronApplication,
  method: string,
  ...args: unknown[]
): Promise<T> {
  return (await app.evaluate(
    (_electron, payload) => {
      const api = (
        globalThis as { __studydeskTest?: Record<string, (...params: unknown[]) => unknown> }
      ).__studydeskTest;
      if (!api) throw new Error('__studydeskTest is not installed');
      const fn = api[payload.method];
      if (typeof fn !== 'function') throw new Error(`missing test method: ${payload.method}`);
      return fn(...payload.args);
    },
    { method, args }
  )) as T;
}

/**
 * Presses the course-view `S` hotkey until the selection overlay stays active.
 *
 * v0.7.1 W08 regression exposed under silent E2E: the never-shown selector
 * WebContentsView reports innerWidth 0 until it is shown for the first time;
 * `setVisible(true)` then fires a 0→W resize which the selector's W08 resize
 * guard treats as a viewport change and self-cancels the freshly opened
 * selection. A retry re-arms at the real size and sticks. Detailed finding:
 * docs/evidence/v0.7.1/logs/07-v071-qa-report.md.
 */
export async function pressSelectionHotkey(app: ElectronApplication): Promise<TestSnapshot> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await callTest(app, 'pressCourseKey', 's');
    const deadline = Date.now() + 2000;
    let stablePolls = 0;
    let last: TestSnapshot | null = null;
    while (Date.now() < deadline) {
      last = await snapshot(app);
      stablePolls = last.diagnostics.selectionActive ? stablePolls + 1 : 0;
      if (stablePolls >= 3) return last;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  throw new Error('selection overlay did not stay active after S hotkey retries');
}

/**
 * Evaluates JavaScript inside the embedded course WebContentsView.
 * Used to verify real DOM state such as `<video>.playbackRate` without
 * focusing or showing the window.
 */
export async function courseEval<T = unknown>(
  app: ElectronApplication,
  expression: string
): Promise<T> {
  return (await app.evaluate(async ({ webContents }, script) => {
    const target = webContents.getAllWebContents().find((wc) => {
      if (wc.isDestroyed()) return false;
      return /^https?:\/\//i.test(wc.getURL());
    });
    if (!target) throw new Error('course webContents not found');
    return target.executeJavaScript(script, true);
  }, expression)) as T;
}

export async function windowVisibility(
  app: ElectronApplication
): Promise<Array<{ title: string; visible: boolean; url: string }>> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => ({
      title: win.getTitle(),
      visible: win.isVisible(),
      url: win.webContents.getURL()
    }))
  );
}

export async function waitForSnapshot(
  app: ElectronApplication,
  predicate: (snap: TestSnapshot) => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<TestSnapshot> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 120;
  const deadline = Date.now() + timeoutMs;
  let last: TestSnapshot | null = null;
  while (Date.now() < deadline) {
    last = await snapshot(app);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `snapshot condition not met within ${timeoutMs}ms${options.label ? ` (${options.label})` : ''}: ${JSON.stringify(
      {
        cards: last?.cards.length,
        selectionActive: last?.diagnostics.selectionActive,
        playback: last?.state.playback,
        audio: last?.state.audio,
        lastAudioGrab: last?.diagnostics.lastAudioGrab
      }
    )}`
  );
}

export interface CourseServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8'
};

export function startCourseServer({ muted = false } = {}): Promise<CourseServer> {
  const mutedPage = muted
    ? fs
        .readFileSync(path.join(FIXTURES_DIR, 'course.html'), 'utf8')
        .replace('<video ', '<video muted ')
    : null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const relative = decodeURIComponent(
      url.pathname === '/' ? '/course.html' : url.pathname
    ).replace(/^\/+/, '');
    if (relative === 'course.html' && mutedPage !== null) {
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      res.end(mutedPage);
      return;
    }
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
      resolve({
        url: `http://127.0.0.1:${address.port}/course.html`,
        port: address.port,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

export function pngSize(filePath: string): { width: number; height: number } {
  const buffer = fs.readFileSync(filePath);
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error(`not a PNG: ${filePath}`);
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export interface StoredCardRow {
  id: string;
  day: string;
  created: string;
  source: 'webview' | 'extension';
  track: 'manual' | 'distill';
  course: string;
  courseUrl: string;
  anchor: string;
  anchorSeconds: number;
  image: string;
  audio: string | null;
  captions: string[];
  transcript: Array<{ time: number; text: string }>;
  width: number;
  height: number;
  note: string;
  durationSeconds: number | null;
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
  transcriptSource: string | null;
}

export function storeDbPath(userDataDir: string): string {
  return path.join(userDataDir, 'store', 'studydesk.db');
}

export function storeFile(userDataDir: string, relativePath: string): string {
  return path.join(userDataDir, 'store', ...relativePath.split('/'));
}

export function readStoredCards(userDataDir: string, day?: string): StoredCardRow[] {
  const db = new DatabaseSync(storeDbPath(userDataDir), { readOnly: true });
  try {
    const rows = (
      day
        ? db.prepare('SELECT * FROM cards WHERE day = ? ORDER BY created ASC, id ASC').all(day)
        : db.prepare('SELECT * FROM cards ORDER BY created ASC, id ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id ?? ''),
      day: String(row.day ?? ''),
      created: String(row.created ?? ''),
      source: row.source === 'extension' ? 'extension' : 'webview',
      track: row.track === 'distill' ? 'distill' : 'manual',
      course: String(row.course ?? ''),
      courseUrl: String(row.course_url ?? ''),
      anchor: String(row.anchor ?? ''),
      anchorSeconds: Number(row.anchor_seconds) || 0,
      image: String(row.image ?? ''),
      audio: typeof row.audio === 'string' && row.audio ? row.audio : null,
      captions: JSON.parse(String(row.captions ?? '[]')) as string[],
      transcript: JSON.parse(String(row.transcript ?? '[]')) as Array<{
        time: number;
        text: string;
      }>,
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      note: String(row.note ?? ''),
      durationSeconds:
        row.duration_seconds === null || row.duration_seconds === undefined
          ? null
          : Number(row.duration_seconds),
      audioWindowStart:
        row.audio_window_start === null || row.audio_window_start === undefined
          ? null
          : Number(row.audio_window_start),
      audioDurationSeconds:
        row.audio_duration_seconds === null || row.audio_duration_seconds === undefined
          ? null
          : Number(row.audio_duration_seconds),
      transcriptSource:
        typeof row.transcript_source === 'string' && row.transcript_source
          ? row.transcript_source
          : null
    }));
  } finally {
    db.close();
  }
}

export function listFiles(root: string, relative = ''): string[] {
  const dir = path.join(root, relative);
  if (!fs.existsSync(dir)) return [];
  const lines: string[] = [];
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      lines.push(`${rel}/`);
      lines.push(...listFiles(root, rel));
    } else {
      lines.push(`${rel} (${fs.statSync(path.join(root, rel)).size} B)`);
    }
  }
  return lines;
}

export function vaultLedgerLeftovers(vaultDir: string): string[] {
  const leftovers: string[] = [];
  for (const name of ['cards', 'audio', 'assets']) {
    if (fs.existsSync(path.join(vaultDir, name))) leftovers.push(name);
  }
  if (fs.existsSync(vaultDir)) {
    for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
      if (entry.isFile() && /^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) leftovers.push(entry.name);
    }
  }
  return leftovers.sort();
}
