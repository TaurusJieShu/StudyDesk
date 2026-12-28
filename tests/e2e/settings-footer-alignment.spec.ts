import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { callTest, launchApp, REPO_ROOT, waitForSnapshot, windowVisibility } from './helpers';

const SCREENSHOT_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'notes-settings', 'screenshots');
const FIXED_NOW = '2026-12-27T10:00:00+08:00';
const NO_PROXY_VALUE = '127.0.0.1,localhost';
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 900, height: 640 };
const MOCK_API_KEY = 'mock-endpoint-key';

process.env.NO_PROXY = NO_PROXY_VALUE;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  centerY: number;
  right: number;
}

interface FooterMeasurement {
  footer: {
    rect: Rect;
    display: string;
    alignItems: string;
  };
  slot: {
    rect: Rect;
    text: string;
    title: string;
  };
  actions: {
    rect: Rect;
  };
  test: {
    rect: Rect;
    disabled: boolean;
    ariaBusy: string | null;
    phase: string | null;
    className: string;
  };
  save: {
    rect: Rect;
    disabled: boolean;
    ariaBusy: string | null;
    phase: string | null;
    className: string;
  };
  stackedAncestorCount: number;
  scrollTop: number;
}

interface PhaseRecord {
  reason: string;
  scrollTop: number;
  test: { rect: Rect; disabled: boolean; phase: string | null };
  save: { rect: Rect; disabled: boolean; phase: string | null };
}

let mockServer: http.Server;
let mockPort = 0;
let mockDelayMs = 0;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

function startMockEndpointServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    req.resume();
    const respond = (): void => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          data: [{ id: 'whisper-1' }, { id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }]
        })
      );
    };
    if (mockDelayMs > 0) setTimeout(respond, mockDelayMs);
    else respond();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      mockPort = (server.address() as AddressInfo).port;
      resolve(server);
    });
  });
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

async function captureShot(
  app: ElectronApplication,
  name: string,
  minWidth: number,
  minHeight: number
): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const outPath = path.join(SCREENSHOT_DIR, name);
  const result = await callTest<{
    path: string;
    bytes: number;
    pixelWidth: number;
    pixelHeight: number;
  }>(app, 'captureWindow', outPath);
  expect(result.path).toBe(outPath);
  expect(result.bytes).toBeGreaterThan(10_000);
  const png = PNG.sync.read(fs.readFileSync(outPath));
  expect(png.width).toBe(result.pixelWidth);
  expect(png.height).toBe(result.pixelHeight);
  expect(png.width).toBeGreaterThanOrEqual(minWidth);
  expect(png.height).toBeGreaterThanOrEqual(minHeight);
  const windows = await windowVisibility(app);
  expect(windows.every((win) => win.visible === false)).toBe(true);
}

async function measureFooter(
  page: Page,
  testId: string,
  saveId: string
): Promise<FooterMeasurement> {
  return page.evaluate(
    ({ testId, saveId }) => {
      const toRect = (element: Element | null): Rect => {
        if (!element) throw new Error(`missing element for ${testId}/${saveId}`);
        const box = element.getBoundingClientRect();
        return {
          x: Number(box.x.toFixed(2)),
          y: Number(box.y.toFixed(2)),
          width: Number(box.width.toFixed(2)),
          height: Number(box.height.toFixed(2)),
          centerY: Number((box.y + box.height / 2).toFixed(2)),
          right: Number((box.x + box.width).toFixed(2))
        };
      };
      const footer = document.querySelector('.settings-footer-bar--endpoint');
      const slot = footer?.querySelector('.settings-test-feedback-slot') ?? null;
      const actions = footer?.querySelector('.settings-footer-actions') ?? null;
      const test = document.querySelector(`[data-testid="${testId}"]`);
      const save = document.querySelector(`[data-testid="${saveId}"]`);
      if (!footer || !slot || !actions || !test || !save) {
        throw new Error(`footer missing for ${testId}/${saveId}`);
      }
      const footerStyle = getComputedStyle(footer);
      const feedback = slot.querySelector('.test-feedback');
      const scroller = document.querySelector('.settings-module');
      const buttonState = (button: Element) => ({
        rect: toRect(button),
        disabled: (button as HTMLButtonElement).disabled,
        ariaBusy: button.getAttribute('aria-busy'),
        phase: button.getAttribute('data-phase'),
        className: button.className
      });
      return {
        footer: {
          rect: toRect(footer),
          display: footerStyle.display,
          alignItems: footerStyle.alignItems
        },
        slot: {
          rect: toRect(slot),
          text: feedback?.textContent?.trim() ?? '',
          title: feedback?.getAttribute('title') ?? ''
        },
        actions: { rect: toRect(actions) },
        test: buttonState(test),
        save: buttonState(save),
        stackedAncestorCount: document.querySelectorAll('.settings-inline-actions--stack').length,
        scrollTop: Number((scroller ? scroller.scrollTop : window.scrollY).toFixed(2))
      };
    },
    { testId, saveId }
  );
}

async function scrollFooterIntoView(page: Page): Promise<void> {
  await page.locator('.settings-footer-bar--endpoint').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
}

function expectAligned(measurement: FooterMeasurement, label: string): void {
  expect(measurement.footer.display, `${label} footer display`).toBe('grid');
  expect(measurement.footer.alignItems, `${label} footer align`).toBe('center');
  expect(measurement.stackedAncestorCount, `${label} stack style`).toBe(0);
  expect(measurement.test.rect.height, `${label} test height`).toBeCloseTo(30, 1);
  expect(measurement.save.rect.height, `${label} save height`).toBeCloseTo(30, 1);
  expect(
    Math.abs(measurement.test.rect.height - measurement.save.rect.height),
    `${label} equal height`
  ).toBeLessThanOrEqual(0.5);
  expect(
    Math.abs(measurement.test.rect.centerY - measurement.save.rect.centerY),
    `${label} vertical center`
  ).toBeLessThanOrEqual(0.5);
  expect(measurement.test.rect.x, `${label} test before save`).toBeLessThan(
    measurement.save.rect.x
  );
  expect(
    measurement.save.rect.x - measurement.test.rect.right,
    `${label} action gap`
  ).toBeGreaterThanOrEqual(7);
  expect(
    measurement.save.rect.x - measurement.test.rect.right,
    `${label} action gap`
  ).toBeLessThanOrEqual(9);
  expect(
    Math.abs(measurement.slot.rect.centerY - measurement.test.rect.centerY),
    `${label} feedback slot center`
  ).toBeLessThanOrEqual(0.5);
  expect(measurement.slot.rect.height, `${label} feedback slot height`).toBeCloseTo(20, 1);
  expect(measurement.save.rect.right, `${label} right edge`).toBeLessThanOrEqual(
    measurement.footer.rect.right + 0.5
  );
  expect(measurement.test.rect.x, `${label} left edge`).toBeGreaterThanOrEqual(
    measurement.footer.rect.x - 0.5
  );
  expect(measurement.test.className, `${label} compact test button`).not.toContain('compact');
  expect(measurement.save.className, `${label} compact save button`).not.toContain('compact');
}

function expectStable(
  baseline: FooterMeasurement,
  current: FooterMeasurement,
  label: string
): void {
  for (const key of ['test', 'save'] as const) {
    const before = baseline[key].rect;
    const after = current[key].rect;
    expect(Math.abs(after.x - before.x), `${label} ${key} x`).toBeLessThanOrEqual(0.5);
    const beforeLayoutY = before.y + baseline.scrollTop;
    const afterLayoutY = after.y + current.scrollTop;
    expect(Math.abs(afterLayoutY - beforeLayoutY), `${label} ${key} layout y`).toBeLessThanOrEqual(
      0.5
    );
    expect(Math.abs(after.width - before.width), `${label} ${key} width`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.height - before.height), `${label} ${key} height`).toBeLessThanOrEqual(
      0.5
    );
  }
}

async function installPhaseRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const records: PhaseRecord[] = [];
    const host = window as unknown as { __footerPhaseRecords?: PhaseRecord[] };
    host.__footerPhaseRecords = records;
    const readRect = (element: Element): Rect => {
      const box = element.getBoundingClientRect();
      return {
        x: Number(box.x.toFixed(2)),
        y: Number(box.y.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
        centerY: Number((box.y + box.height / 2).toFixed(2)),
        right: Number((box.x + box.width).toFixed(2))
      };
    };
    const snapshot = (reason: string): void => {
      const testButton = document.querySelector('[data-testid="endpoint-test-button-asr"]');
      const saveButton = document.querySelector('[data-testid="save-asr-settings"]');
      if (!testButton || !saveButton) return;
      const scroller = document.querySelector('.settings-module');
      records.push({
        reason,
        scrollTop: Number((scroller ? scroller.scrollTop : window.scrollY).toFixed(2)),
        test: {
          rect: readRect(testButton),
          disabled: (testButton as HTMLButtonElement).disabled,
          phase: testButton.getAttribute('data-phase')
        },
        save: {
          rect: readRect(saveButton),
          disabled: (saveButton as HTMLButtonElement).disabled,
          phase: saveButton.getAttribute('data-phase')
        }
      });
    };
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== 'attributes' || mutation.attributeName !== 'data-phase') continue;
        const target = mutation.target as Element;
        const testId = target.getAttribute('data-testid') ?? '';
        if (testId !== 'endpoint-test-button-asr' && testId !== 'save-asr-settings') continue;
        snapshot(`${testId}:${target.getAttribute('data-phase')}`);
      }
    });
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-phase']
    });
    snapshot('initial');
  });
}

async function readPhaseRecords(page: Page): Promise<PhaseRecord[]> {
  return page.evaluate(
    () => (window as unknown as { __footerPhaseRecords?: PhaseRecord[] }).__footerPhaseRecords ?? []
  );
}

beforeAll(async () => {
  mockServer = await startMockEndpointServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-settings-footer-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('SettingsModule 底部测试/保存按钮等高垂直居中且状态切换稳定', () => {
  test('ASR / AI / Embedding 宽窄窗口对齐与测试中、保存中、禁用、反馈状态几何稳定', async () => {
    test.setTimeout(55_000);
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.plugins.length > 0 && snap.state.plugins.every((p) => p.state === 'active'),
        { timeoutMs: 20_000, label: 'app ready' }
      );
      await page.getByTestId('nav-settings').click();
      await page.getByTestId('settings-module').waitFor({ state: 'visible', timeout: 10_000 });
      await setContentSize(app, WIDE.width, WIDE.height);

      await page.getByTestId('settings-tab-asr').click();
      await page.getByTestId('asr-provider-openai-api').click();
      const asrForm = page.locator('form', { has: page.getByTestId('save-asr-settings') });
      const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;
      await asrForm.getByLabel('Base URL').fill(mockBaseUrl);
      await page.waitForTimeout(200);

      const tabs = [
        {
          tab: 'asr',
          label: 'ASR',
          testId: 'endpoint-test-button-asr',
          saveId: 'save-asr-settings',
          shot: 'asr'
        },
        {
          tab: 'ai',
          label: 'AI',
          testId: 'endpoint-test-button-llm',
          saveId: 'save-ai-settings',
          shot: 'ai'
        },
        {
          tab: 'kb',
          label: 'Embedding',
          testId: 'endpoint-test-button-embedding-footer',
          saveId: 'save-embedding-settings',
          shot: 'embedding'
        }
      ] as const;

      for (const size of [WIDE, NARROW]) {
        await setContentSize(app, size.width, size.height);
        for (const item of tabs) {
          await page.getByTestId(`settings-tab-${item.tab}`).click();
          if (item.tab === 'asr') {
            await page.getByTestId('asr-provider-openai-api').click();
          }
          await scrollFooterIntoView(page);
          const measurement = await measureFooter(page, item.testId, item.saveId);
          expectAligned(measurement, `${item.label} ${size.width}x${size.height}`);
          const suffix = size === WIDE ? 'wide' : 'narrow';
          const index = size === WIDE ? 1 : 4;
          await captureShot(
            app,
            `settings-0${index + tabs.indexOf(item)}-${item.shot}-${suffix}.png`,
            size.width,
            size.height
          );
        }
      }

      // Stability checks at narrow width (ASR has a deterministic local mock endpoint).
      await page.getByTestId('settings-tab-asr').click();
      await page.getByTestId('asr-provider-openai-api').click();
      await scrollFooterIntoView(page);
      const baseline = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      await installPhaseRecorder(page);

      const testButton = page.getByTestId('endpoint-test-button-asr');
      const saveButton = page.getByTestId('save-asr-settings');
      const feedback = page.locator('.settings-test-feedback-slot .test-feedback');

      mockDelayMs = 650;
      await testButton.click();
      await expect(testButton).toHaveAttribute('aria-busy', 'true');
      await expect(testButton).toBeDisabled();
      const testing = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      expectAligned(testing, 'ASR testing');
      expectStable(baseline, testing, 'ASR testing');
      expect(testing.test.phase).toBe('busy');

      await expect(feedback).toBeVisible({ timeout: 10_000 });
      await expect(feedback).toContainText('连通正常');
      const withFeedback = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      expectAligned(withFeedback, 'ASR feedback');
      expectStable(baseline, withFeedback, 'ASR feedback');
      expect(withFeedback.slot.text).toContain('连通正常');
      expect(withFeedback.slot.title).toContain('连通正常');
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 7_000 });
      await captureShot(app, 'settings-07-asr-feedback-narrow.png', NARROW.width, NARROW.height);

      // Save: verify done state + every recorded phase stays fixed.
      mockDelayMs = 0;
      await saveButton.click();
      await expect(
        page.getByTestId('toast').filter({ hasText: 'ASR 与语音转写设置已保存' }).first()
      ).toBeVisible({
        timeout: 10_000
      });
      await expect(saveButton).toHaveAttribute('data-phase', 'done', { timeout: 10_000 });
      const saved = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      expectAligned(saved, 'ASR saved');
      expectStable(baseline, saved, 'ASR saved');

      const saveRecords = await readPhaseRecords(page);
      for (const record of saveRecords) {
        expect(Math.abs(record.test.rect.width - baseline.test.rect.width)).toBeLessThanOrEqual(
          0.5
        );
        expect(Math.abs(record.save.rect.width - baseline.save.rect.width)).toBeLessThanOrEqual(
          0.5
        );
        const baselineSaveY = baseline.save.rect.y + baseline.scrollTop;
        const baselineTestY = baseline.test.rect.y + baseline.scrollTop;
        expect(Math.abs(record.save.rect.y + record.scrollTop - baselineSaveY)).toBeLessThanOrEqual(
          0.5
        );
        expect(Math.abs(record.test.rect.y + record.scrollTop - baselineTestY)).toBeLessThanOrEqual(
          0.5
        );
      }
      expect(saveRecords.some((record) => record.save.phase === 'done')).toBe(true);
      expect(saveRecords.some((record) => record.save.phase === 'busy')).toBe(true);

      // Saving a key adds the inline "已保存" marker; re-baseline after that content settles,
      // then prove the origin-change disabled state still keeps the footer actions fixed.
      await page.locator('.endpoint-box input[type="password"]').first().fill(MOCK_API_KEY);
      await saveButton.click();
      await expect(
        page.getByTestId('toast').filter({ hasText: 'ASR 与语音转写设置已保存' }).first()
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.key-saved-tag').filter({ hasText: '已保存' })).toBeVisible({
        timeout: 10_000
      });
      await scrollFooterIntoView(page);
      const keyedBaseline = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      expectAligned(keyedBaseline, 'ASR keyed baseline');

      await asrForm.getByLabel('Base URL').fill(`http://127.0.0.1:${mockPort + 1}/v1`);
      await expect(page.getByTestId('origin-key-warning-asr')).toBeVisible({ timeout: 5_000 });
      await expect(testButton).toBeDisabled();
      await scrollFooterIntoView(page);
      const disabled = await measureFooter(page, tabs[0].testId, tabs[0].saveId);
      expectAligned(disabled, 'ASR disabled');
      expectStable(keyedBaseline, disabled, 'ASR disabled');
      expect(disabled.test.disabled).toBe(true);

      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
