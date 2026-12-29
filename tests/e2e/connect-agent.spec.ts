import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import { callTest, launchApp, REPO_ROOT, waitForSnapshot } from './helpers';
import { seedStoreFromSample } from './packSeed';

// Seeded cards live on PACK_DAY (2026-12-24); pin the app clock so this spec
// stays deterministic after the 05:00 study-day rollover.
const FIXED_NOW = '2026-12-24T22:50:00+08:00';

let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;
let screenshotDir: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-agent-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  screenshotDir = process.env.STUDYDESK_EVIDENCE_DIR
    ? path.join(path.resolve(REPO_ROOT, process.env.STUDYDESK_EVIDENCE_DIR), 'screenshots')
    : path.join(tmpRoot, 'screenshots');
  seedStoreFromSample(userDataDir);
  fs.mkdirSync(screenshotDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('设置 → 外部连接（MCP / Chrome）', () => {
  test('显示接收端/命令/配置（不含 token），自检列出 46 个核心工具并拿到 pack，可复制配置', async () => {
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: FIXED_NOW }
    });
    try {
      const ready = await waitForSnapshot(
        app,
        (snap) => snap.cards.length === 3 && snap.diagnostics.receiver !== null,
        { label: 'app with seeded pack ready' }
      );
      const receiver = ready.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');

      await page.getByTestId('nav-settings').click();
      await expect(page.getByTestId('settings-module')).toBeVisible();
      await page.getByTestId('settings-tab-connections').click();
      await expect(page.getByTestId('settings-tab-connections')).toHaveAttribute(
        'aria-selected',
        'true'
      );

      const connectionsText = await page.getByTestId('settings-module').innerText();
      expect(connectionsText).toContain(
        '连接外部 Agent（本机 MCP · 46 核心工具；开启样本收集后 48）'
      );
      expect(connectionsText).toContain('Chrome 扩展联动与 Cookie 复用');
      expect(connectionsText).toContain(receiver.url);
      expect(connectionsText).toContain('本机鉴权已就绪');
      expect(connectionsText).not.toContain(receiver.token);
      await expect(page.getByTestId('btn-reveal-chrome-ext')).toBeVisible();
      await expect(page.getByTestId('agent-copy-config')).toBeVisible();

      await page.getByTestId('agent-view-config').click();
      const configModal = page.getByTestId('mcp-config-modal');
      await expect(configModal).toBeVisible();
      const configSnippet = await configModal.locator('pre.agent-code').first().innerText();
      expect(configSnippet).toContain('"studiedesk"');
      expect(configSnippet).toContain('scripts/mcp.mjs');
      await page.keyboard.press('Escape');
      await expect(configModal).toBeHidden();

      await page.getByTestId('agent-run-check').click();
      const result = page.getByTestId('agent-check-output');
      await expect(result).toBeVisible({ timeout: 30_000 });
      await expect(result).toContainText('连接自检通过', { timeout: 30_000 });
      await expect(result).toContainText('MCP 工具：46 个', { timeout: 30_000 });
      const checkText = await result.innerText();
      expect(checkText).toContain('MCP 工具：46 个');
      expect(checkText).toContain('list_distill_tasks');
      expect(checkText).toContain('mark_task_distilled');
      expect(checkText).toContain('search_knowledge_base');
      expect(checkText).toContain('6466dc8f9dc9f8538f0c9442c210a889');
      expect(checkText).toContain('get_transcript');
      expect(checkText).toContain('next_offset=null');
      expect(checkText).toContain('原生图片');
      expect(checkText).toContain('结论：可连接');
      expect(checkText).not.toContain(receiver.token);

      await page.getByTestId('agent-copy-config').click();
      await expect
        .poll(async () => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('scripts/mcp.mjs');
      const clipboardText = await app.evaluate(({ clipboard }) => clipboard.readText());
      expect(clipboardText).toContain('scripts/mcp.mjs');
      expect(clipboardText).not.toContain(receiver.token);

      await page.waitForTimeout(250);
      await callTest(app, 'captureWindow', path.join(screenshotDir, '18-connect-agent.png'));
      await result.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      await callTest(app, 'captureWindow', path.join(screenshotDir, '18b-connect-agent-check.png'));
    } finally {
      await app.close();
    }
  });
});
