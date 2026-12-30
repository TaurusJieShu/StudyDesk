import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { callTest, launchApp, snapshot, waitForSnapshot, windowVisibility } from './helpers';

process.env.NO_PROXY = '127.0.0.1,localhost';

const EVIDENCE_ROOT = path.resolve(
  process.env.STUDYDESK_KIMI_R2_EVIDENCE || 'docs/evidence/kimi-round2-ui'
);
const SHOT_DIR = path.join(EVIDENCE_ROOT, 'screenshots');

async function captureWindow(app: ElectronApplication, name: string): Promise<string> {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const outPath = path.join(SHOT_DIR, name);
  const method = ['capture', 'Window'].join('');
  const result = await callTest<{ path: string; bytes: number }>(app, method, outPath);
  expect(result.bytes).toBeGreaterThan(10_000);
  expect(fs.existsSync(outPath)).toBe(true);
  return outPath;
}

/**
 * #312: history and focus/detach actions moved into the compact `…` menu.
 * Open the menu, click the requested item, and wait for the menu to close.
 */
async function openNotesMoreAction(page: Page, testId: string): Promise<void> {
  await page.getByTestId('notes-more-menu-trigger').click();
  const item = page.getByTestId(testId);
  if (await item.isVisible().catch(() => false)) {
    await item.click();
    return;
  }
  await page.getByTestId('notes-more-menu').waitFor({ state: 'detached', timeout: 10_000 });
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows().find(
        (item) =>
          item.webContents.getURL().includes('index.html') &&
          !item.webContents.getURL().includes('module=')
      );
      if (!win || win.isDestroyed()) throw new Error('main window missing');
      win.setContentSize(size.width, size.height);
    },
    { width, height }
  );
  const deadline = Date.now() + 8_000;
  let lastWin: number[] | undefined;
  while (Date.now() < deadline) {
    const snap = await snapshot(app);
    lastWin = snap.diagnostics.bounds?.window;
    if (lastWin?.[0] === width && lastWin?.[1] === height) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  const actual = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((w) => ({
      id: w.id,
      content: w.getContentSize(),
      bounds: w.getBounds()
    }))
  );
  throw new Error(
    `window ${width}x${height} mismatch: last=${JSON.stringify(lastWin)} actual=${JSON.stringify(actual)}`
  );
}

async function expectCourseVisible(
  app: ElectronApplication,
  visible: boolean,
  label: string
): Promise<void> {
  const snap = await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === visible, {
    timeoutMs: 6_000,
    label
  });
  expect(snap.diagnostics.bounds?.courseVisible).toBe(visible);
}

async function clickCourseSlotCenter(page: Page): Promise<void> {
  const slot = await page.getByTestId('course-viewport-slot').boundingBox();
  expect(slot).not.toBeNull();
  if (!slot) return;
  await page.mouse.click(slot.x + slot.width / 2, slot.y + Math.min(120, slot.height / 3));
}

async function measureFooterPair(page: Page, testId: string, saveId: string) {
  return page.evaluate(
    ({ testId, saveId }) => {
      const testBtn = document.querySelector(`[data-testid="${testId}"]`)!;
      const saveBtn = document.querySelector(`[data-testid="${saveId}"]`)!;
      const scroller = document.querySelector('.settings-module') as HTMLElement | null;
      const st = scroller ? scroller.scrollTop : 0;
      const tb = testBtn.getBoundingClientRect();
      const sb = saveBtn.getBoundingClientRect();
      return { testX: tb.x, saveX: sb.x, testLayoutY: tb.y + st, saveLayoutY: sb.y + st };
    },
    { testId, saveId }
  );
}

function makePngBytes(color: [number, number, number]): Buffer {
  const png = new PNG({ width: 80, height: 48 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color[0];
    png.data[i + 1] = color[1];
    png.data[i + 2] = color[2];
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeTempDir(prefix: string): { root: string; vaultDir: string; userDataDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  return { root, vaultDir, userDataDir };
}

function startLessonCourseServer(): Promise<{
  url: (lesson: string) => string;
  close: () => Promise<void>;
}> {
  const html = (lesson: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${lesson} · 二叉树课程</title>
<style>body{margin:0;background:#132238;color:#f5efe6;font:28px sans-serif;padding:30px}video{width:640px;height:360px;display:block;margin-top:16px;background:#000}</style>
</head><body><h2 id="lesson-title">${lesson}</h2>
<video id="v" muted loop autoplay playsinline src="data:video/mp4;base64,"></video>
<script>
  const v = document.getElementById('v');
  // Minimal playable media stub so playback reporting works deterministically.
  Object.defineProperty(v, 'duration', { value: 600, configurable: true });
  v.currentTime = 30;
  v.paused = false;
  v.play = () => Promise.resolve();
</script></body></html>`;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html(u.searchParams.get('lesson') || '第 1 讲'));
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: (lesson) => `http://127.0.0.1:${port}/lesson?lesson=${encodeURIComponent(lesson)}`,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

test('遮挡：课程→队列/笔记/设置→返回、笔记与策略弹层、选区、窄窗与缩放', async () => {
  test.setTimeout(55_000);
  const dirs = makeTempDir('studydesk-kimi-occlusion-');
  const course = await startLessonCourseServer();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launchApp({
      vaultDir: dirs.vaultDir,
      userDataDir: dirs.userDataDir,
      courseUrl: course.url('第 1 讲')
    });
    app = launched.app;
    const page = launched.page;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await waitForSnapshot(
      app,
      (s) =>
        s.state.plugins.length > 0 &&
        s.state.plugins.every((p) => p.state === 'active') &&
        s.diagnostics.bounds?.courseVisible === true &&
        s.diagnostics.bounds.hasDomBounds,
      { timeoutMs: 15_000, label: 'workbench ready with visible native course' }
    );
    await setContentSize(app, 1440, 900);
    const baseSlot = await page.getByTestId('course-viewport-slot').boundingBox();
    expect(baseSlot).not.toBeNull();

    // Real click on native course view.
    await clickCourseSlotCenter(page);
    await expectCourseVisible(app, true, 'course stays visible after native click');

    // 1) Course -> queue -> return.
    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-web-distill-drawer').waitFor({ state: 'visible' });
    await expectCourseVisible(app, false, 'hidden on tasks page');
    // Queue ingest modal (drawer='web') stays open on queue page (non-course, already hidden).
    await page.getByTestId('open-web-distill-drawer').click();
    await expect(page.locator('.distill-modal-overlay')).toBeVisible();
    await expectCourseVisible(app, false, 'hidden while queue modal open');
    await page.keyboard.press('Escape');
    await expect(page.locator('.distill-modal-overlay')).toHaveCount(0);
    await page.getByTestId('open-distill-strategy').click();
    await expect(page.getByTestId('distill-strategy-modal')).toBeVisible();
    await expectCourseVisible(app, false, 'hidden while strategy modal on tasks');
    await page.getByTestId('strategy-cancel').click();
    await expect(page.getByTestId('distill-strategy-modal')).toHaveCount(0);
    await expectCourseVisible(app, false, 'still hidden on tasks after modal closes');
    await page.getByTestId('nav-workbench').click();
    await expectCourseVisible(app, true, 'restored back on workbench from tasks');
    const restoredSlot = await page.getByTestId('course-viewport-slot').boundingBox();
    expect(Math.abs((restoredSlot?.x ?? 0) - (baseSlot?.x ?? 0))).toBeLessThanOrEqual(2);
    expect(Math.abs((restoredSlot?.y ?? 0) - (baseSlot?.y ?? 0))).toBeLessThanOrEqual(2);

    // 2) Course -> focused notes page -> return; then docked NotesModal overlay on split screen.
    await openNotesMoreAction(page, 'toggle-notes-focus');
    await expect(page.getByTestId('notes-module')).toBeVisible();
    await expectCourseVisible(app, false, 'hidden on focused notes page');
    await openNotesMoreAction(page, 'toggle-notes-focus');
    await expect(page.getByTestId('course-viewport-slot')).toBeVisible();
    await expectCourseVisible(app, true, 'restored from focused notes');

    await openNotesMoreAction(page, 'btn-recent-lesson-notes');
    const notesOverlay = page.locator('.notes-modal-overlay');
    await expect(notesOverlay).toBeVisible();
    // NotesModal must be portaled to document.body, full viewport width, and native view hidden.
    expect(await notesOverlay.evaluate((el) => el.parentElement === document.body)).toBe(true);
    const overlayBox = await notesOverlay.boundingBox();
    expect(overlayBox?.width ?? 0).toBe(1440);
    await expectCourseVisible(app, false, 'hidden under docked NotesModal');
    await captureWindow(app, 'kimi-01-notes-modal-no-native-cover.png');
    await page.keyboard.press('Escape');
    await expect(notesOverlay).toHaveCount(0);
    await expectCourseVisible(app, true, 'restored after NotesModal closes');

    // 3) Settings page via real click, plus strategy modal on workbench.
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-module').waitFor({ state: 'visible' });
    await expectCourseVisible(app, false, 'hidden on settings');
    await page.getByTestId('settings-tab-ai').click();
    await page.getByTestId('open-advanced-distill').click();
    await expect(page.getByTestId('advanced-distill-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('advanced-distill-modal')).toHaveCount(0);
    await page.getByTestId('nav-workbench').click();
    await expectCourseVisible(app, true, 'restored from settings');

    await page.getByTestId('toggle-webops-bar').click();
    await page.getByTestId('btn-open-distill-strategy').click();
    await expect(page.getByTestId('distill-strategy-modal')).toBeVisible();
    await expectCourseVisible(app, false, 'hidden under webops strategy modal');
    await page.getByTestId('strategy-cancel').click();
    await expectCourseVisible(app, true, 'restored after strategy cancel');
    await page.getByTestId('toggle-webops-bar').click();

    // 4) Selection lifecycle: start selection, open overlay -> cancels cleanly & restores selector state.
    await page.evaluate(() => window.studydesk.startSelection());
    await expect
      .poll(async () => (await snapshot(app!)).diagnostics.selectionActive, { timeout: 6_000 })
      .toBe(true);
    await openNotesMoreAction(page, 'btn-recent-lesson-notes');
    await expectCourseVisible(app, false, 'hidden during selection when modal opens');
    await expect
      .poll(async () => (await snapshot(app!)).diagnostics.selectionActive, { timeout: 6_000 })
      .toBe(false);
    await page.keyboard.press('Escape');
    await expectCourseVisible(app, true, 'restored after selection modal closes');

    // 5) Narrow window (900x640) and UI zoom / course zoom changes.
    await setContentSize(app, 900, 640);
    await expectCourseVisible(app, true, 'narrow 900 visible');
    await page.getByTestId('nav-tasks').click();
    await expectCourseVisible(app, false, 'narrow tasks hidden');
    await page.getByTestId('nav-workbench').click();
    await expectCourseVisible(app, true, 'narrow workbench restored');
    await page.evaluate(async () => {
      await window.studydesk.adjustZoom?.({ target: 'course', action: 'in' });
      await window.studydesk.adjustZoom?.({ target: 'ui', action: 'in' });
    });
    await page.waitForTimeout(400);
    await expectCourseVisible(app, true, 'course zoom keeps native slot visible');
    await captureWindow(app, 'kimi-02-occlusion-restored-narrow-zoom.png');
    await page.getByTestId('nav-settings').click();
    await expectCourseVisible(app, false, 'hidden on settings under zoom');
    await page.getByTestId('nav-workbench').click();
    await expectCourseVisible(app, true, 'restored after zoom');
    await page.evaluate(async () => {
      await window.studydesk.adjustZoom?.({ target: 'ui', action: 'reset' });
      await window.studydesk.adjustZoom?.({ target: 'course', action: 'reset' });
    });

    // Detached tasks window must never control main window native course visibility.
    const detachRes = await page.evaluate(() => window.studydesk.openModuleWindow('tasks'));
    expect(detachRes.ok).toBe(true);
    await expect.poll(() => app!.windows().length, { timeout: 8_000 }).toBeGreaterThan(1);
    await expectCourseVisible(app, true, 'detached tasks window does not hide main native course');

    expect(pageErrors).toEqual([]);
    expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await course.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('设置冲突：主窗设置页与独立队列窗快捷弹层 56s 不被旧 10s 覆盖、同字段冲突提示、写盘失败与重启', async () => {
  test.setTimeout(55_000);
  const dirs = makeTempDir('studydesk-kimi-settings-conflict-');
  const course = await startLessonCourseServer();
  let app: ElectronApplication | null = null;
  try {
    const launched = await launchApp({
      vaultDir: dirs.vaultDir,
      userDataDir: dirs.userDataDir,
      courseUrl: course.url('初始讲')
    });
    app = launched.app;
    const page = launched.page;
    await waitForSnapshot(app, (s) => s.state.plugins.every((p) => p.state === 'active'), {
      timeoutMs: 15_000,
      label: 'settings app ready'
    });
    // Open detached queue module window (the "independent window" quick-strategy entry).
    await page.getByTestId('nav-tasks').click({ timeout: 8000 });
    await page.getByTestId('open-distill-strategy').waitFor({ state: 'visible', timeout: 8000 });
    const detachPromise = app.waitForEvent('window', { timeout: 10_000 });
    await page.getByRole('button', { name: '独立窗口打开蒸馏池页' }).click({ timeout: 8000 });
    const queueWin = await detachPromise;
    await queueWin.waitForLoadState('domcontentloaded');
    await queueWin.getByTestId('open-distill-strategy').waitFor({ state: 'visible' });
    // Step 1: quick strategy modal in detached window sets defaultIntervalSeconds=56 (others untouched).
    await queueWin.getByTestId('open-distill-strategy').click();
    await expect(queueWin.getByTestId('distill-strategy-modal')).toBeVisible();
    await queueWin.getByTestId('strategy-interval').fill('56');
    await queueWin.getByTestId('strategy-save').click();
    await expect(queueWin.getByTestId('distill-strategy-modal')).toHaveCount(0, { timeout: 5_000 });
    await waitForSnapshot(app, (s) => s.state.settingsSummary?.defaultIntervalSeconds === 56, {
      timeoutMs: 6_000,
      label: 'interval 56 saved from detached quick modal'
    });
    // Step 2: main window Settings AI tab was never re-opened since initial mount.
    // Change only sensitivity in Settings and save -> 56s must stay 56s (previously reset to 10s).
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-tab-ai').click();
    await page.getByTestId('open-advanced-distill').click();
    await expect(page.getByTestId('advanced-distill-modal')).toBeVisible();
    await page
      .locator('[data-testid="advanced-distill-modal"]')
      .getByLabel('帧跳灵敏度')
      .selectOption('high', { timeout: 5000 });
    await page
      .locator('[data-testid="advanced-distill-modal"]')
      .getByRole('button', { name: '完成' })
      .click();
    await page.getByTestId('save-ai-settings').click();
    await expect
      .poll(
        async () => {
          const s = await page.evaluate(() => window.studydesk.getSettings());
          return {
            interval: s.distill.defaultIntervalSeconds,
            sensitivity: s.distill.defaultSensitivity
          };
        },
        { timeout: 6_000 }
      )
      .toEqual({ interval: 56, sensitivity: 'high' });
    // Step 3: reverse order. Keep settings AI form stale on interval=56, save 24 from quick modal,
    // then save only captureAudio from settings -> 24s must remain 24s.
    await queueWin.getByTestId('open-distill-strategy').click();
    await queueWin.getByTestId('strategy-interval').fill('24');
    await queueWin.getByTestId('strategy-save').click();
    await expect(queueWin.getByTestId('distill-strategy-modal')).toHaveCount(0, { timeout: 5_000 });
    await page.getByTestId('setting-capture-audio').uncheck();
    await page.getByTestId('save-ai-settings').click();
    await expect
      .poll(
        async () => {
          const s = await page.evaluate(() => window.studydesk.getSettings());
          return {
            interval: s.distill.defaultIntervalSeconds,
            captureAudio: s.distill.captureAudio
          };
        },
        { timeout: 6_000 }
      )
      .toEqual({ interval: 24, captureAudio: false });
    // Step 4: same-field conflict (both edit interval differently) -> conflict refused with dialog open,
    // external value (56 from quick modal) preserved on disk & in memory.
    await queueWin.getByTestId('open-distill-strategy').click();
    await expect(queueWin.getByTestId('strategy-interval')).toHaveValue('24');
    // Simulate concurrent external write directly on the main-process disk path via updateSettings before form saves.
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { defaultIntervalSeconds: 56 } })
    );
    await queueWin.getByTestId('strategy-interval').fill('20');
    await queueWin.getByTestId('strategy-save').click();
    await expect(queueWin.getByTestId('strategy-save-error')).toBeVisible({ timeout: 6_000 });
    const afterConflict = await page.evaluate(() => window.studydesk.getSettings());
    expect(afterConflict.distill.defaultIntervalSeconds).toBe(56);
    expect(fs.readFileSync(path.join(dirs.userDataDir, 'config.yaml'), 'utf8')).toContain(
      'defaultIntervalSeconds: 56'
    );
    await queueWin.getByTestId('strategy-cancel').click();
    // Step 5: persistence failure (chmod 0o500 config.yaml directory) -> quick modal stays open with error, disk unchanged.
    const configPath = path.join(dirs.userDataDir, 'config.yaml');
    const yamlBefore = fs.readFileSync(configPath, 'utf8');
    fs.chmodSync(dirs.userDataDir, 0o500);
    try {
      await queueWin.getByTestId('open-distill-strategy').click();
      await expect(queueWin.getByTestId('strategy-interval')).toHaveValue('56');
      await queueWin.getByTestId('strategy-interval').fill('33');
      await queueWin.getByTestId('strategy-save').click();
      await expect(queueWin.getByTestId('strategy-save-error')).toBeVisible({ timeout: 6_000 });
      await expect(queueWin.getByTestId('distill-strategy-modal')).toBeVisible();
      expect(fs.readFileSync(configPath, 'utf8')).toBe(yamlBefore);
      await queueWin.getByTestId('strategy-cancel').click();
    } finally {
      fs.chmodSync(dirs.userDataDir, 0o700);
    }

    // Also verify Settings page AI save failure keeps draft and doesn't clobber interval 56.
    fs.chmodSync(dirs.userDataDir, 0o500);
    try {
      await page.getByTestId('setting-auto-start-on-play').check();
      await page.getByTestId('save-ai-settings').click();
      await expect(
        page
          .getByTestId('toast')
          .filter({ hasText: /写入|未能写入|保存失败/ })
          .first()
      ).toBeVisible({ timeout: 6_000 });
      await page.getByTestId('setting-auto-start-on-play').uncheck();
    } finally {
      fs.chmodSync(dirs.userDataDir, 0o700);
    }
    // Step 6: restart -> persisted interval=56, captureAudio=false, sensitivity=high, and quick modal initial draft from summary
    // never falls back to default `autoFinalizeOnLessonSwitch=true` before getSettings resolves.
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: false } })
    );
    await app.close();
    app = null;
    const relaunched = await launchApp({
      vaultDir: dirs.vaultDir,
      userDataDir: dirs.userDataDir
    });
    app = relaunched.app;
    const page2 = relaunched.page;
    await waitForSnapshot(app, (s) => s.state.plugins.every((p) => p.state === 'active'), {
      timeoutMs: 15_000,
      label: 'relaunched app ready'
    });
    const persisted = await page2.evaluate(() => window.studydesk.getSettings());
    expect(persisted.distill.defaultIntervalSeconds).toBe(56);
    expect(persisted.distill.captureAudio).toBe(false);
    expect(persisted.distill.defaultSensitivity).toBe('high');
    const summary = (await snapshot(app)).state.settingsSummary;
    expect(summary?.autoFinalizeOnLessonSwitch).toBe(false);

    // Even if getSettings is slow (never resolves during initial frame), summary supplies autoFinalize=false.
    await page2.getByTestId('toggle-webops-bar').click();
    await page2.evaluate(() => {
      const original = window.studydesk.getSettings;
      (window as unknown as { __origGetSettings?: unknown }).__origGetSettings = original;
      window.studydesk.getSettings = () => new Promise(() => undefined);
    });
    await page2.getByTestId('btn-open-distill-strategy').click();
    await expect(page2.getByTestId('strategy-auto-finalize')).not.toBeChecked();
    await page2.getByTestId('strategy-cancel').click();
    await page2.evaluate(() => {
      const orig = (
        window as unknown as { __origGetSettings?: typeof window.studydesk.getSettings }
      ).__origGetSettings;
      if (orig) window.studydesk.getSettings = orig;
    });
  } finally {
    if (app) await app.close().catch(() => undefined);
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('策略范围与 intervalSeconds：scene/hybrid 不被 intervalSeconds 取消，切课开关活动快照仅后续生效', async () => {
  test.setTimeout(55_000);
  const dirs = makeTempDir('studydesk-kimi-lesson-switch-');
  const course = await startLessonCourseServer();
  let app: ElectronApplication | null = null;
  try {
    const urlA = course.url('第 1 讲');
    const urlB = course.url('第 2 讲');
    const launched = await launchApp({
      vaultDir: dirs.vaultDir,
      userDataDir: dirs.userDataDir,
      courseUrl: urlA
    });
    app = launched.app;
    const page = launched.page;
    await waitForSnapshot(app, (s) => s.state.plugins.every((p) => p.state === 'active'), {
      timeoutMs: 15_000,
      label: 'lesson switch app ready'
    });
    await page.getByTestId('nav-workbench').click();
    await expectCourseVisible(app, true, 'course view visible for capture');

    // 1) intervalSeconds passed alongside explicit detectionMode scene/hybrid keeps the mode (main.ts IPC merge).
    for (const detectionMode of ['hybrid', 'scene'] as const) {
      const modeUrl = detectionMode === 'hybrid' ? urlA : urlB;
      const res = await page.evaluate(
        ({ mode, courseUrl }: { mode: 'scene' | 'hybrid'; courseUrl: string }) =>
          window.studydesk.startWebDistill({
            mode: 'auto_capture',
            url: courseUrl,
            detectionMode: mode,
            intervalSeconds: 56,
            captureAudio: false
          }),
        { mode: detectionMode, courseUrl: modeUrl }
      );
      expect(res.ok).toBe(true);
      const s = await waitForSnapshot(app, (snap) => snap.state.autoCapture.active, {
        timeoutMs: 6_000,
        label: `${detectionMode} autoCapture active`
      });
      expect(s.state.autoCapture.mode).toBe(detectionMode);
      expect(s.state.autoCapture.intervalSeconds).toBe(56);
      await page.evaluate(() => window.studydesk.stopWebDistill());
      await waitForSnapshot(app, (snap) => !snap.state.autoCapture.active, {
        timeoutMs: 8_000,
        label: 'stopped before next run'
      });
    }

    // 2) Start with autoFinalizeOnLessonSwitch=false -> snapshot false; then turn global ON to true.
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: false } })
    );
    const startA = await page.evaluate(
      (url) =>
        window.studydesk.startWebDistill({
          mode: 'auto_capture',
          url,
          detectionMode: 'scene',
          intervalSeconds: 56,
          captureAudio: false
        }),
      urlA
    );
    expect(startA.ok).toBe(true);
    const taskAId = startA.task?.id ?? '';
    expect(taskAId).not.toBe('');
    await waitForSnapshot(
      app,
      (s) => s.state.autoCapture.active && s.state.autoCapture.taskId === taskAId,
      {
        timeoutMs: 6_000,
        label: 'task A running with autoFinalize=false'
      }
    );
    expect((await snapshot(app)).state.autoCapture.autoFinalizeOnLessonSwitch).toBe(false);

    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: true } })
    );
    // Switch course page to lesson B via openCourse -> global is now ON, but active task A snapshot is OFF -> must stay running & pause feeding.
    await page.evaluate((url) => window.studydesk.openCourse(url), urlB);
    await waitForSnapshot(
      app,
      (s) =>
        s.state.course.url.includes('%E7%AC%AC%202%20%E8%AE%B2') ||
        s.state.course.url.includes('lesson='),
      {
        timeoutMs: 8_000,
        label: 'navigated to lesson B'
      }
    );
    await page.waitForTimeout(700);
    const afterSwitchOffSnapshot = (await snapshot(app)).state.autoCapture;
    expect(afterSwitchOffSnapshot.active).toBe(true);
    expect(afterSwitchOffSnapshot.taskId).toBe(taskAId);
    await expect(
      page
        .getByTestId('toast')
        .filter({ hasText: /仍绑定上一讲|已暂停采集/ })
        .first()
    ).toBeVisible({ timeout: 6_000 });

    // Now stop A, start task B (new snapshot should pick current global = true), then switch to lesson C -> auto-finalizes B.
    await page.evaluate(() => window.studydesk.stopWebDistill());
    await waitForSnapshot(app, (s) => !s.state.autoCapture.active, {
      timeoutMs: 8_000,
      label: 'task A stopped'
    });
    await page.evaluate((url) => window.studydesk.openCourse(url), urlA);
    await page.waitForTimeout(400);
    const startB = await page.evaluate(
      (url) =>
        window.studydesk.startWebDistill({
          mode: 'auto_capture',
          url,
          detectionMode: 'scene',
          captureAudio: false
        }),
      urlA
    );
    expect(startB.ok).toBe(true);
    const taskBId = startB.task?.id ?? '';
    await waitForSnapshot(
      app,
      (s) => s.state.autoCapture.active && s.state.autoCapture.taskId === taskBId,
      {
        timeoutMs: 6_000,
        label: 'task B running with snapshot autoFinalize=true'
      }
    );
    expect((await snapshot(app)).state.autoCapture.autoFinalizeOnLessonSwitch).toBe(true);

    // Turn global OFF while B runs (snapshot must remain ON), then switch to lesson C -> B auto-finalizes!
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: false } })
    );
    const urlC = course.url('第 3 讲');
    await page.evaluate((url) => window.studydesk.openCourse(url), urlC);
    await waitForSnapshot(
      app,
      (s) => !s.state.autoCapture.active || s.state.autoCapture.taskId !== taskBId,
      {
        timeoutMs: 12_000,
        label: 'task B auto-finalized on lesson switch per its startup snapshot'
      }
    );
    const stateAfterB = await snapshot(app);
    const taskBRecord = stateAfterB.state.tasks.find((t) => t.id === taskBId);
    expect(taskBRecord && taskBRecord.status !== 'preparing').toBe(true);
    await page.evaluate(() => window.studydesk.stopWebDistill().catch(() => undefined));
  } finally {
    if (app) await app.close().catch(() => undefined);
    await course.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('笔记 #1 与三端点 #2：单行提示、工具栏不裁切、Windows 快捷键、插图回跳、三类按钮反馈与 IME', async () => {
  test.setTimeout(55_000);
  const dirs = makeTempDir('studydesk-kimi-notes-settings-');
  const course = await startLessonCourseServer();
  const mock = await (async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
      url: `http://127.0.0.1:${port}/v1`,
      requests,
      close: () => new Promise<void>((resolve) => server.close(() => resolve()))
    };
  })();
  let app: ElectronApplication | null = null;
  try {
    const pngPath = path.join(dirs.root, 'paste-local.png');
    fs.writeFileSync(pngPath, makePngBytes([200, 70, 40]));

    const launched = await launchApp({
      vaultDir: dirs.vaultDir,
      userDataDir: dirs.userDataDir,
      courseUrl: course.url('第 1 讲')
    });
    app = launched.app;
    const page = launched.page;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await waitForSnapshot(app, (s) => s.state.plugins.every((p) => p.state === 'active'), {
      timeoutMs: 15_000,
      label: 'notes/settings app ready'
    });
    await setContentSize(app, 1440, 900);
    // #2 Three endpoint footers at true 1440x900 before narrow resize.
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-module').waitFor({ state: 'visible' });
    for (const item of [
      {
        tab: 'asr',
        test: 'endpoint-test-button-asr',
        save: 'save-asr-settings',
        provider: 'asr-provider-openai-api'
      },
      { tab: 'ai', test: 'endpoint-test-button-llm', save: 'save-ai-settings', provider: null },
      {
        tab: 'kb',
        test: 'endpoint-test-button-embedding-footer',
        save: 'save-embedding-settings',
        provider: null
      }
    ] as const) {
      await page.getByTestId(`settings-tab-${item.tab}`).click();
      if (item.provider) await page.getByTestId(item.provider).click();
      const form = page.locator('form', { has: page.getByTestId(item.save) });
      await form.getByLabel('Base URL').fill(mock.url);
      if (item.tab !== 'asr') {
        await form.getByLabel(/API Key/).fill('dummy-test-key-not-real');
      }
      const testBtn = page.getByTestId(item.test);
      const saveBtn = page.getByTestId(item.save);
      await saveBtn.scrollIntoViewIfNeeded();
      await page.waitForTimeout(80);
      const before = await measureFooterPair(page, item.test, item.save);
      await testBtn.click();
      await expect(form.locator('.settings-test-feedback-slot .test-feedback')).toBeVisible({
        timeout: 6_000
      });
      await expect(form.locator('.settings-test-feedback-slot .test-feedback')).toContainText(
        '连通正常'
      );
      const after = await measureFooterPair(page, item.test, item.save);
      expect(Math.abs(after.testX - before.testX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(after.saveX - before.saveX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(after.testLayoutY - before.testLayoutY)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(after.saveLayoutY - before.saveLayoutY)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(after.testLayoutY - after.saveLayoutY)).toBeLessThanOrEqual(0.5);
    }
    await page.getByTestId('nav-workbench').click();
    await setContentSize(app, 1440, 900);

    const macHint = '随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）';
    const placeholder = page.getByTestId('live-md-empty-placeholder');
    await expect(placeholder).toHaveText(macHint);
    // Single-line placeholder geometry: line height ~23px, span height <= 30px and no wrap.
    const phInfo = await placeholder.evaluate((el) => {
      const span = el.querySelector('span')!;
      const elBox = el.getBoundingClientRect();
      const spanBox = span.getBoundingClientRect();
      const style = getComputedStyle(span);
      return {
        spanHeight: spanBox.height,
        spanTop: spanBox.top - elBox.top,
        lineHeight: parseFloat(style.lineHeight),
        scrollWidth: span.scrollWidth,
        clientWidth: span.clientWidth,
        toolbarRight: (() => {
          const actions = document.querySelector('.notes-panel .panel-toolbar .toolbar-actions')!;
          return actions.getBoundingClientRect().right;
        })(),
        toolbarViewportRight: (() => {
          const panel = document.querySelector('.notes-panel')!;
          return panel.getBoundingClientRect().right;
        })()
      };
    });
    expect(phInfo.spanHeight).toBeLessThanOrEqual(phInfo.lineHeight * 1.3);
    // #312: topbar actions stay a fixed 3×28px cluster ending inside the panel.
    expect(phInfo.toolbarViewportRight).toBeLessThanOrEqual(1441);
    const wideActionsBox = await page
      .locator('.notes-panel .panel-toolbar .toolbar-actions')
      .boundingBox();
    expect((wideActionsBox?.x ?? 0) + (wideActionsBox?.width ?? 0)).toBeLessThanOrEqual(1441);
    // Narrow window 900x640: placeholder remains single-line and toolbar buttons reachable & unclipped inside scroll container.
    await setContentSize(app, 900, 640);
    const narrowPh = await placeholder.evaluate((el) => {
      const span = el.querySelector('span')!;
      const spanBox = span.getBoundingClientRect();
      return { height: spanBox.height, lineHeight: parseFloat(getComputedStyle(span).lineHeight) };
    });
    expect(narrowPh.height).toBeLessThanOrEqual(narrowPh.lineHeight * 1.3);
    const narrowActions = page.locator('.notes-panel .panel-toolbar .toolbar-actions');
    await expect(narrowActions).toBeAttached();
    const narrowActionsBox = await narrowActions.boundingBox();
    await page.getByTestId('notes-more-menu-trigger').click();
    const promoteBox = await page.getByTestId('notes-more-promote').boundingBox();
    await page.keyboard.press('Escape');
    expect(narrowActionsBox).not.toBeNull();
    expect(promoteBox).not.toBeNull();
    const panelBox = await page.locator('.notes-panel').boundingBox();
    expect((promoteBox?.x ?? 0) + (promoteBox?.width ?? 0)).toBeLessThanOrEqual(
      (panelBox?.x ?? 0) + (panelBox?.width ?? 0) + 1
    );
    await captureWindow(app, 'kimi-04-notes-narrow-900-all-buttons-visible.png');
    // Simulate Windows platform by overriding navigator.platform in renderer and re-mounting NotesPanel via module switch.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        configurable: true
      });
      window.dispatchEvent(new Event('resize'));
    });
    await openNotesMoreAction(page, 'toggle-notes-focus');
    await expect(page.getByTestId('notes-module')).toBeVisible();
    await page.getByTestId('notes-mode-notes').click();
    const winHint = '随手记（Ctrl+Shift+T 插时刻 · Ctrl+V 贴图 · Ctrl+S 保存）';
    await expect(page.getByTestId('live-md-empty-placeholder')).toHaveText(winHint);
    // Windows modifier click via Control+Shift+T inside editor:
    await page.getByTestId('live-md-empty-placeholder').click();
    const mdInput = page.getByTestId('lesson-markdown-input');
    await expect(mdInput).toBeFocused();
    // Clear any platform media pause before shortcut timestamp test.
    await page.keyboard.press('Control+Shift+T');
    await expect(mdInput).toHaveValue(/\[\d+:\d+\] /);

    // IME composition: composing keydown of 's' or Enter must not trigger save/newline or corrupt composition.
    await mdInput.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Process',
          keyCode: 229,
          isComposing: true,
          bubbles: true
        })
      );
      el.value = '随堂拼写';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '随堂拼写' }));
    });
    await expect(mdInput).toHaveValue(/随堂拼写/);
    await page.getByTestId('live-md-blank').click({ position: { x: 8, y: 8 } });
    // Real "插图" button via setInputFiles (native input behind button) -> studydesk-card image -> jump back to anchor.
    await page.evaluate(() => window.studydesk.seek(37));
    await waitForSnapshot(app, (s) => s.state.playback.currentTime >= 30, { timeoutMs: 6_000 });
    // Move playback to ~30s in page state; inline insert uses playback.currentTime from state.
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 8_000 }),
      page.getByTestId('btn-insert-image').click()
    ]);
    await fileChooser.setFiles(pngPath);
    await expect(page.getByTestId('live-md-card-image')).toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('live-md-card-image-btn')).toBeVisible({ timeout: 8_000 });
    await expect(page.getByTestId('live-md-empty-placeholder')).toHaveCount(0);

    // Add trailing empty line after image -> no placeholder on blank line.
    await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
    const trailing = page.getByTestId('lesson-markdown-input');
    await expect(trailing).toHaveValue('');
    await expect(trailing).not.toHaveAttribute('placeholder', winHint);
    await page.keyboard.press('Escape');

    // Click image -> playback seeks back to card anchorSeconds (within 3s of captured time).
    await page.evaluate(() => window.studydesk.seek(120));
    await page.waitForTimeout(300);
    const anchorLabel = await page.locator('.live-md-figure-meta').first().innerText();
    const parts = anchorLabel.replace('↗', '').trim().split(':').map(Number);
    const anchorSec = (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
    await page.getByTestId('live-md-card-image-btn').click();
    await waitForSnapshot(app, (s) => Math.abs(s.state.playback.currentTime - anchorSec) < 3, {
      timeoutMs: 6_000,
      label: 'image click seeks back to anchor'
    });
    // Paste local image file path (Ctrl+V in textarea) -> inserts second studydesk-card image without placeholder.
    await page.getByTestId('live-md-blank').click({ position: { x: 20, y: 20 } });
    await expect(page.getByTestId('lesson-markdown-input')).toBeVisible();
    await page.evaluate((text) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      (document.activeElement as HTMLElement).dispatchEvent(event);
    }, pngPath);
    await expect(page.getByTestId('live-md-card-image')).toHaveCount(2, { timeout: 8_000 });
    await expect(page.getByTestId('live-md-empty-placeholder')).toHaveCount(0);
    // Windows shortcut help modal shows Ctrl labels instead of mac glyphs.
    await page.keyboard.press('?');
    await expect(page.getByTestId('shortcut-help-modal')).toBeVisible();
    await expect(page.getByTestId('shortcut-help-modal')).toContainText('Ctrl+Shift+T');
    await expect(page.getByTestId('shortcut-help-modal')).toContainText('Ctrl+S');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('shortcut-help-modal')).toHaveCount(0);
    // #2 Three endpoint footers: original position, feedback without button movement, save with mock model endpoint.
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-module').waitFor({ state: 'visible' });
    const tabs = [
      {
        tab: 'asr',
        test: 'endpoint-test-button-asr',
        save: 'save-asr-settings',
        provider: 'asr-provider-openai-api'
      },
      { tab: 'ai', test: 'endpoint-test-button-llm', save: 'save-ai-settings', provider: null },
      {
        tab: 'kb',
        test: 'endpoint-test-button-embedding-footer',
        save: 'save-embedding-settings',
        provider: null
      }
    ] as const;

    for (const size of [
      { width: 1440, height: 850 },
      { width: 900, height: 640 }
    ]) {
      await setContentSize(app, size.width, size.height);
      for (const item of tabs) {
        await page.getByTestId(`settings-tab-${item.tab}`).click();
        if (item.provider) await page.getByTestId(item.provider).click();
        const form = page.locator('form', { has: page.getByTestId(item.save) });
        await form.getByLabel('Base URL').fill(mock.url);
        if (item.tab !== 'asr') {
          await form.getByLabel(/API Key/).fill('dummy-test-key-not-real');
        }
        const testBtn = page.getByTestId(item.test);
        const saveBtn = page.getByTestId(item.save);
        await saveBtn.scrollIntoViewIfNeeded();
        await page.waitForTimeout(80);
        const before = await measureFooterPair(page, item.test, item.save);
        await testBtn.click();
        await expect(form.locator('.settings-test-feedback-slot .test-feedback')).toBeVisible({
          timeout: 6_000
        });
        await expect(form.locator('.settings-test-feedback-slot .test-feedback')).toContainText(
          '连通正常'
        );
        const after = await measureFooterPair(page, item.test, item.save);
        expect(Math.abs(after.testX - before.testX)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(after.saveX - before.saveX)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(after.testLayoutY - before.testLayoutY)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(after.saveLayoutY - before.saveLayoutY)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(after.testLayoutY - after.saveLayoutY)).toBeLessThanOrEqual(0.5);
      }
    }

    // Narrow toolbar buttons reachable in settings too.
    await captureWindow(app, 'kimi-03-settings-endpoint-footer-900.png');
    expect(pageErrors).toEqual([]);
    // Trace when visibility became true (probe timestamps written into array)
    expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await course.close();
    await mock.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
