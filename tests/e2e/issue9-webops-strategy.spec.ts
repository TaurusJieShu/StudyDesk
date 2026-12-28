import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import {
  callTest,
  launchApp,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  waitForSnapshot
} from './helpers';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'issue-9');
const NO_PROXY_VALUE = '127.0.0.1,localhost';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function expectRectStable(before: Rect, after: Rect, label: string, tolerance = 0.5): void {
  expect(Math.abs(after.width - before.width), `${label} width`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.height - before.height), `${label} height`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.x - before.x), `${label} x`).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(after.y - before.y), `${label} y`).toBeLessThanOrEqual(tolerance);
}

async function rectOf(page: Page, selector: string): Promise<Rect> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`bounding box missing: ${selector}`);
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

async function setContentSize(
  app: ElectronApplication,
  width: number,
  height: number
): Promise<void> {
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
  await waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.bounds?.window[0] === width && snap.diagnostics.bounds.window[1] === height,
    { timeoutMs: 10_000, label: `window resized to ${width}x${height}` }
  );
}

async function captureWindowShot(
  app: ElectronApplication,
  name: string
): Promise<{ width: number; height: number; bytes: number }> {
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  expect(result.bytes).toBeGreaterThan(20_000);
  expect(result.pixelWidth).toBeGreaterThanOrEqual(2400);
  expect(result.pixelHeight).toBeGreaterThanOrEqual(1400);
  return { width: result.pixelWidth, height: result.pixelHeight, bytes: result.bytes };
}

async function waitForReady(app: ElectronApplication): Promise<void> {
  await waitForSnapshot(
    app,
    (snap) =>
      snap.diagnostics.receiver !== null &&
      snap.state.playback.found &&
      snap.state.plugins.every((plugin) => plugin.state === 'active'),
    { timeoutMs: 30_000, label: 'issue #9 app ready' }
  );
}

function startDynamicCourseServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>12.2 二叉树的中序遍历 · 动态采集回归</title>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; background: #0d1319; overflow: hidden; }
      video { display: block; width: 100%; height: 100%; object-fit: contain; background: #05080b; }
    </style>
  </head>
  <body>
    <video id="dynamic-video" autoplay muted loop playsinline></video>
    <script>
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      let frame = 0;
      function draw() {
        ctx.fillStyle = 'hsl(' + ((frame * 67) % 360) + ' 78% 42%)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#fffdf9';
        ctx.font = 'bold 72px sans-serif';
        ctx.fillText('FRAME ' + frame, 130, 210);
        frame += 1;
      }
      draw();
      const video = document.getElementById('dynamic-video');
      video.srcObject = canvas.captureStream(4);
      video.play().catch(() => undefined);
      setInterval(draw, 700);
    </script>
  </body>
</html>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}/course.html`,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

test.beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

test('#9 ☰ 工具条恢复：不再被原生课程视图遮挡，可真实点击并打开独立策略叠层', async () => {
  test.setTimeout(60_000);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-issue9-webops-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const courseServer = await startCourseServer();
  const { app, page } = await launchApp({
    vaultDir,
    userDataDir,
    courseUrl: courseServer.url,
    env: { NO_PROXY: NO_PROXY_VALUE }
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  try {
    await waitForReady(app);
    await setContentSize(app, 1440, 900);
    await expect(page.getByTestId('webops-floating-bar')).toHaveCount(0);

    const browserBefore = await rectOf(page, '.browser-bar');
    const slotBefore = await rectOf(page, '[data-testid="course-viewport-slot"]');
    const notesBefore = await rectOf(page, '.notes-panel');

    await page.getByTestId('toggle-webops-bar').click();
    const toolbar = page.getByTestId('webops-floating-bar');
    await expect(toolbar).toBeVisible();
    const toolbarRect = await rectOf(page, '[data-testid="webops-floating-bar"]');
    expect(toolbarRect.x).toBeGreaterThanOrEqual(browserBefore.x - 0.5);
    expect(toolbarRect.x + toolbarRect.width).toBeLessThanOrEqual(
      browserBefore.x + browserBefore.width + 0.5
    );
    expect(toolbarRect.y).toBeGreaterThanOrEqual(browserBefore.y - 0.5);
    expect(toolbarRect.y + toolbarRect.height).toBeLessThanOrEqual(
      browserBefore.y + browserBefore.height + 0.5
    );
    expectRectStable(browserBefore, await rectOf(page, '.browser-bar'), 'browser bar');
    expectRectStable(
      slotBefore,
      await rectOf(page, '[data-testid="course-viewport-slot"]'),
      'slot'
    );

    const zoomBefore = (await snapshot(app)).state.browserNav.zoomFactor ?? 1;
    await toolbar.getByRole('button', { name: '放大课程网页' }).click();
    await waitForSnapshot(app, (snap) => (snap.state.browserNav.zoomFactor ?? 1) > zoomBefore, {
      timeoutMs: 8000,
      label: 'webops zoom click takes effect'
    });
    await captureWindowShot(app, '02-after-webops-in-browser-bar.png');

    await page.getByTestId('btn-open-distill-strategy').click();
    const modal = page.getByTestId('distill-strategy-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('strategy-scope-note')).toContainText('保存后用于下一次启动');
    expect(
      await page
        .getByTestId('distill-strategy-overlay')
        .evaluate((element) => getComputedStyle(element).position)
    ).toBe('fixed');
    expectRectStable(
      slotBefore,
      await rectOf(page, '[data-testid="course-viewport-slot"]'),
      'slot'
    );
    expectRectStable(notesBefore, await rectOf(page, '.notes-panel'), 'notes panel');
    await waitForSnapshot(app, (snap) => snap.diagnostics.bounds?.courseVisible === false, {
      timeoutMs: 8000,
      label: 'native view hidden under strategy modal'
    });
    await captureWindowShot(app, '03-strategy-modal.png');

    for (let i = 0; i < 12; i += 1) await page.keyboard.press('Tab');
    expect(
      await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[data-testid="distill-strategy-modal"]'))
      )
    ).toBe(true);

    await page.getByTestId('strategy-interval').fill('17');
    await page.getByTestId('strategy-cancel').click();
    await expect(modal).toHaveCount(0);
    await waitForSnapshot(app, (snap) => snap.diagnostics.bounds?.courseVisible === true, {
      timeoutMs: 8000,
      label: 'native view restored after cancel'
    });
    expect((await snapshot(app)).state.settingsSummary?.defaultIntervalSeconds).toBe(10);

    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-distill-strategy').click();
    await expect(page.getByTestId('distill-strategy-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('distill-strategy-modal')).toHaveCount(0);
    await expect(page.getByTestId('open-distill-strategy')).toBeFocused();
    expect(pageErrors).toEqual([]);
  } finally {
    await app.close();
    await courseServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('#9 快捷策略校验/取消/保存重启回读、当前与后续范围及实际采集生效', async () => {
  test.setTimeout(90_000);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-issue9-strategy-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const courseServer = await startDynamicCourseServer();
  let app: ElectronApplication | null = null;
  const pageErrors: string[] = [];
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { NO_PROXY: NO_PROXY_VALUE }
    });
    app = launched.app;
    const page = launched.page;
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await waitForReady(app);
    await setContentSize(app, 1440, 900);

    await page.getByTestId('toggle-webops-bar').click();
    await page.getByTestId('btn-open-distill-strategy').click();
    const modal = page.getByTestId('distill-strategy-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('strategy-save')).toBeEnabled();

    await page.getByTestId('strategy-interval').fill('2');
    await expect(page.getByTestId('strategy-interval-error')).toContainText('3–120');
    await expect(page.getByTestId('strategy-save')).toBeDisabled();
    await page.getByTestId('strategy-interval').fill('3');
    await expect(page.getByTestId('strategy-interval-error')).toHaveCount(0);
    await expect(page.getByTestId('strategy-save')).toBeEnabled();

    await page.getByTestId('strategy-mode-interval').click();
    await page.getByTestId('strategy-sensitivity-high').click();
    await page.getByTestId('strategy-capture-audio').uncheck();
    await page.getByTestId('strategy-save').click();
    await expect(modal).toHaveCount(0);
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.settingsSummary?.defaultDetectionMode === 'interval' &&
        snap.state.settingsSummary?.defaultIntervalSeconds === 3 &&
        snap.state.settingsSummary?.defaultSensitivity === 'high' &&
        snap.state.settingsSummary?.captureAudio === false,
      { timeoutMs: 8000, label: 'saved quick strategy reflected in summary' }
    );
    const configYaml = fs.readFileSync(path.join(userDataDir, 'config.yaml'), 'utf8');
    expect(configYaml).toContain('defaultDetectionMode: interval');
    expect(configYaml).toContain('defaultIntervalSeconds: 3');
    expect(configYaml).toContain('defaultSensitivity: high');
    expect(configYaml).toContain('captureAudio: false');

    await page.getByTestId('btn-auto-distill').click();
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.autoCapture.active &&
        snap.state.autoCapture.mode === 'interval' &&
        snap.state.autoCapture.intervalSeconds === 3 &&
        snap.state.autoCapture.sensitivity === 'high' &&
        snap.state.autoCapture.captureAudio === false,
      { timeoutMs: 12_000, label: 'first task applies saved strategy' }
    );
    const captured = await waitForSnapshot(
      app,
      (snap) => snap.state.autoCapture.capturedFrames >= 3,
      { timeoutMs: 14_000, intervalMs: 250, label: '3-second interval capture cadence' }
    );
    expect(captured.state.autoCapture.capturedFrames).toBeGreaterThanOrEqual(3);
    expect(captured.state.tasks[0]?.coverageNote ?? '').toContain('interval=3s');

    await page.getByTestId('toggle-webops-bar').click();
    await page.getByTestId('btn-open-distill-strategy').click();
    await expect(page.getByTestId('strategy-scope-note')).toContainText(
      '当前任务运行中 · 修改仅对后续任务生效'
    );
    await expect(page.getByTestId('strategy-scope-note')).toContainText('固定间隔 · 3s · 高');
    await captureWindowShot(app, '04-strategy-active-scope.png');

    await page.getByTestId('strategy-mode-scene').click();
    await page.getByTestId('strategy-interval').fill('7');
    await page.getByTestId('strategy-sensitivity-low').click();
    await page.getByTestId('strategy-save').click();
    await expect(modal).toHaveCount(0);
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.settingsSummary?.defaultDetectionMode === 'scene' &&
        snap.state.settingsSummary?.defaultIntervalSeconds === 7 &&
        snap.state.settingsSummary?.defaultSensitivity === 'low',
      { timeoutMs: 8000, label: 'second strategy saved' }
    );
    const during = await snapshot(app);
    expect(during.state.autoCapture).toMatchObject({
      active: true,
      mode: 'interval',
      intervalSeconds: 3,
      sensitivity: 'high'
    });

    await page.getByTestId('btn-auto-distill').click();
    await waitForSnapshot(app, (snap) => !snap.state.autoCapture.active, {
      timeoutMs: 15_000,
      label: 'first capture stopped'
    });
    await page.getByTestId('btn-auto-distill').click();
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.autoCapture.active &&
        snap.state.autoCapture.mode === 'scene' &&
        snap.state.autoCapture.intervalSeconds === 7 &&
        snap.state.autoCapture.sensitivity === 'low' &&
        snap.state.autoCapture.captureAudio === false,
      { timeoutMs: 12_000, label: 'subsequent task applies new strategy' }
    );
    await page.getByTestId('btn-auto-distill').click();
    await waitForSnapshot(app, (snap) => !snap.state.autoCapture.active, {
      timeoutMs: 15_000,
      label: 'subsequent capture stopped'
    });

    await app.close();
    app = null;
    const relaunched = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: courseServer.url,
      env: { NO_PROXY: NO_PROXY_VALUE }
    });
    app = relaunched.app;
    const restartedPage = relaunched.page;
    restartedPage.on('pageerror', (error) => pageErrors.push(error.message));
    await waitForReady(app);
    await setContentSize(app, 1440, 900);
    await restartedPage.getByTestId('toggle-webops-bar').click();
    await restartedPage.getByTestId('btn-open-distill-strategy').click();
    const restartedModal = restartedPage.getByTestId('distill-strategy-modal');
    await expect(restartedModal).toBeVisible();
    await expect(restartedPage.getByTestId('strategy-interval')).toHaveValue('7');
    await expect(restartedPage.getByTestId('strategy-mode-scene')).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(restartedPage.getByTestId('strategy-sensitivity-low')).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await expect(restartedPage.getByTestId('strategy-capture-audio')).not.toBeChecked();
    await captureWindowShot(app, '05-strategy-after-restart.png');
    expect(pageErrors).toEqual([]);
  } finally {
    if (app) await app.close();
    await courseServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
