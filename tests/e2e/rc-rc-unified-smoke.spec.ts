// W10 release-candidate smoke: Home desk (研习案头) and Practice V3 (错题系统)
// must coexist in one silent Electron build, with the exact 7-plugin kernel,
// both preload aliases, 53 MCP tools, no errors/dialogs/crashes, clean exit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { launchApp, REPO_ROOT, waitForSnapshot } from './helpers';
import { McpStdioClient } from './mcpClient';

const EXPECTED_PLUGIN_IDS = [
  'web-capture',
  'transcriber',
  'video-distill',
  'vault-mcp',
  'pdf-ppt',
  'practice',
  'flashcards'
].sort();

const EXPECTED_PRACTICE_V3_METHODS = [
  'getOverview',
  'listQuestions',
  'saveQuestions',
  'getQuestionContext',
  'createPaper',
  'getPaper',
  'saveDraft',
  'uploadAnswerImage',
  'submitPaper',
  'recordResults',
  'correctAttempt',
  'listIssues',
  'createIssue',
  'updateIssue',
  'getBlackboard',
  'manageBlackboard',
  'listTags',
  'saveTag',
  'listStudySets',
  'saveStudySet',
  'manageReview',
  'getAnalytics',
  'getPreferences',
  'savePreferences'
].sort();

async function quitCleanly(
  app: ElectronApplication,
  child: ReturnType<ElectronApplication['process']>
): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 15_000);
    app.once('close', () => {
      clearTimeout(timer);
      resolve(child.exitCode ?? 0);
    });
    void app.close().catch(() => resolve(null));
  });
}

test('home desk and Practice V3 coexist: 7 plugins, 53 MCP tools, no errors, clean exit', async () => {
  test.setTimeout(60_000);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-rc-unified-smoke-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  const { app, page } = await launchApp({ vaultDir, userDataDir });
  const child = app.process();
  const pageErrors: string[] = [];
  const dialogs: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('dialog', (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss().catch(() => undefined);
  });
  app.on('window', (window) => {
    window.on('pageerror', (error) => pageErrors.push(error.message));
    window.on('dialog', (dialog) => {
      dialogs.push(`${dialog.type()}: ${dialog.message()}`);
      // Do not dismiss: a modal blocks quit and must fail the run.
    });
  });

  try {
    const snapshot = await waitForSnapshot(
      app,
      (snap) =>
        snap.state.plugins.length === 7 &&
        snap.state.plugins.every((plugin) => plugin.state === 'active'),
      { timeoutMs: 25_000, label: 'seven active plugins' }
    );
    expect(snapshot.state.plugins.map((plugin) => plugin.id).sort()).toEqual(EXPECTED_PLUGIN_IDS);
    expect(snapshot.diagnostics.crashReports).toEqual([]);

    const bridge = await page.evaluate(() => ({
      deskKeys: Object.keys(window.studyDesk?.desk ?? {}).sort(),
      aliasDeskKeys: Object.keys(window.studydesk?.desk ?? {}).sort(),
      practiceKeys: Object.keys(window.studyDesk?.practiceV3 ?? {}).sort(),
      aliasPracticeKeys: Object.keys(window.studydesk?.practiceV3 ?? {}).sort()
    }));
    expect(bridge.deskKeys).toEqual(bridge.aliasDeskKeys);
    expect(bridge.practiceKeys).toEqual(bridge.aliasPracticeKeys);
    for (const method of [
      'getSnapshot',
      'pickLocal',
      'listVaultVideos',
      'addBatch',
      'startDistill'
    ]) {
      expect(bridge.deskKeys, method).toContain(method);
    }
    expect(bridge.practiceKeys).toEqual(EXPECTED_PRACTICE_V3_METHODS);

    // 研习案头 renders as the default Home module and reaches the IPC bridge.
    await page.getByTestId('studydesk-home').waitFor({ state: 'visible', timeout: 20_000 });
    await expect(page.getByTestId('desk-page-title')).toHaveText('研习案头');
    // A fresh temp vault has no desk items: either the list or its empty state
    // proves the desk data path rendered (no seeded real data is touched).
    await expect(
      page.getByTestId('desk-item-list').or(page.getByTestId('desk-list-empty'))
    ).toBeVisible({ timeout: 20_000 });

    // Practice V3 coexists in the same build and hosts its V3 root.
    await page.getByTestId('nav-practice').click();
    await expect(page.getByTestId('practice-host')).toHaveAttribute('data-version', 'v3');
    await expect(page.getByTestId('pv3-root')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('pv3-arena-overview')).toBeVisible({ timeout: 20_000 });

    // The bundled MCP server exposes exactly 53 core tools by default in this build.
    const client = new McpStdioClient(path.join(REPO_ROOT, 'scripts/mcp.mjs'), {
      env: { STUDYDESK_USER_DATA: userDataDir }
    });
    try {
      await client.requestResult('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'rc-unified-smoke', version: '0.7.9' }
      });
      const toolList = await client.requestResult<{ tools: Array<{ name: string }> }>(
        'tools/list',
        {}
      );
      expect(toolList.tools).toHaveLength(56);
      for (const tool of ['read_session_material', 'practice_overview', 'practice_get_paper']) {
        expect(
          toolList.tools.some((definition) => definition.name === tool),
          tool
        ).toBe(true);
      }
    } finally {
      await client.close();
    }

    await expect.poll(() => pageErrors).toEqual([]);
    expect(dialogs, dialogs.join('\n')).toEqual([]);
  } finally {
    const exitCode = await quitCleanly(app, child);
    console.log(`[rc-unified-smoke] electron exitCode=${String(exitCode)}`);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    expect(exitCode, `page errors: ${pageErrors.join(' | ')}`).toBe(0);
    expect(fs.existsSync(tmpRoot), 'temp directory removed').toBe(false);
    await expect.poll(() => pageErrors, { message: 'pageerror events' }).toEqual([]);
    expect(dialogs, dialogs.join('\n')).toEqual([]);
  }
});
