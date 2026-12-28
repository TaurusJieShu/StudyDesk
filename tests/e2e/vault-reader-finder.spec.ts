import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { callTest, launchApp, windowVisibility } from './helpers';

interface RevealCalls {
  legacy: string[];
  open: Array<{ args: string[]; timeout: number }>;
}

interface FinderProbe {
  calls: RevealCalls;
  finish: ((fail: boolean) => void) | null;
}

test('vault drawer reveals the exact note and reports Finder and missing-file errors', async () => {
  test.skip(process.platform !== 'darwin', 'macOS Finder command');
  test.setTimeout(30_000);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-reader-finder-'));
  const vaultDir = path.join(base, '临时 Vault');
  const relPath = 'notes/合成学科/深度 学习/02 深度学习介绍 AI 草稿.md';
  const draftPath = path.join(vaultDir, relPath);
  const outsidePath = path.join(base, '外部 笔记.md');
  fs.mkdirSync(path.dirname(draftPath), { recursive: true });
  fs.writeFileSync(draftPath, '# 02 深度学习介绍 · AI 草稿\n\n这是隔离的测试笔记。\n');
  fs.writeFileSync(outsidePath, '# 外部笔记\n');
  const { app, page } = await launchApp({
    vaultDir,
    userDataDir: path.join(base, 'app'),
    env: { STUDYDESK_COURSE_URL: '', STUDYDESK_E2E_ALLOW_AUDIO: '0' }
  });
  try {
    page.setDefaultTimeout(5_000);
    await app.evaluate(({ shell }) => {
      const calls: RevealCalls = { legacy: [], open: [] };
      const probe: FinderProbe = { calls, finish: null };
      Object.assign(globalThis, { finderProbe: probe });
      shell.showItemInFolder = (target: string) => {
        calls.legacy.push(target);
      };
      const cp = process.getBuiltinModule('node:child_process')!;
      const execFile = cp.execFile;
      cp.execFile = ((
        file: string,
        args: string[],
        options: { timeout: number },
        callback: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        if (file !== '/usr/bin/open') return execFile(file, args, options, callback);
        calls.open.push({ args: [...args], timeout: options.timeout });
        probe.finish = (failed) => {
          probe.finish = null;
          callback(failed ? new Error('synthetic OS failure') : null, '', '');
        };
      }) as typeof cp.execFile;
    });
    const readCalls = () =>
      app.evaluate(
        () => (globalThis as typeof globalThis & { finderProbe: FinderProbe }).finderProbe.calls
      );
    const finishRequest = (fail: boolean) =>
      app.evaluate((_electron, failed) => {
        const { finish } = (globalThis as typeof globalThis & { finderProbe: FinderProbe })
          .finderProbe;
        if (!finish) throw new Error('Finder request did not reach the system boundary');
        finish(failed);
      }, fail);
    const evidence = process.env.STUDYDESK_EVIDENCE_DIR;
    const saveCalls = (name: string, calls: RevealCalls) => {
      if (!evidence) return;
      fs.mkdirSync(evidence, { recursive: true });
      fs.writeFileSync(path.join(evidence, `${name}.json`), `${JSON.stringify(calls, null, 2)}\n`);
    };
    expect((await windowVisibility(app)).every((win) => !win.visible)).toBe(true);
    await page.getByTestId('nav-vault').click();
    await page.locator('.vault-note-card').filter({ hasText: '02 深度学习介绍' }).click();
    const reader = page.getByTestId('vault-reader');
    await expect(reader.getByText('这是隔离的测试笔记。')).toBeVisible({ timeout: 5_000 });
    const reveal = reader.getByTestId('vault-reader-reveal');
    await expect(reveal).toHaveAccessibleName('在 Finder 打开');
    const idleBox = await reveal.boundingBox();
    await reveal.click();
    await expect
      .poll(
        async () => {
          const calls = await readCalls();
          return calls.legacy.length + calls.open.length;
        },
        { timeout: 5_000 }
      )
      .toBe(1);
    const firstCall = await readCalls();
    saveCalls('finder-first-call', firstCall);
    expect(firstCall.legacy).toEqual([]);
    expect(firstCall.open).toEqual([{ args: ['-R', fs.realpathSync(draftPath)], timeout: 5_000 }]);
    await expect(reveal).toHaveAttribute('data-phase', 'busy');
    expect(await reveal.boundingBox()).toEqual(idleBox);
    await finishRequest(false);
    await expect(reveal).toHaveAttribute('data-phase', 'idle');

    await reveal.click();
    await expect.poll(async () => (await readCalls()).open.length, { timeout: 5_000 }).toBe(2);
    await finishRequest(true);
    await expect(reader.getByRole('alert')).toHaveText('Finder 未能定位笔记，请重试。');
    await expect(reveal).toHaveAttribute('data-phase', 'failed');
    expect(await reveal.boundingBox()).toEqual(idleBox);

    fs.rmSync(draftPath);
    await reveal.click();
    await expect(reader.getByRole('alert')).toHaveText('笔记文件已移动或删除。');
    expect((await readCalls()).open).toHaveLength(2);
    if (evidence) {
      const screenshot = path.resolve(evidence, 'finder-missing.png');
      expect(
        (await callTest<{ bytes: number }>(app, 'captureWindow', screenshot)).bytes
      ).toBeGreaterThan(10_000);
    }

    fs.symlinkSync(outsidePath, draftPath);
    await reveal.click();
    await expect(reader.getByRole('alert')).toHaveText('笔记路径超出 Vault 范围。');
    const invalidPaths = [
      `${outsidePath}`,
      '../外部 笔记.md',
      'notes/合成学科/深度 学习/../../../../外部 笔记.md'
    ];
    for (const invalid of invalidPaths) {
      await expect(
        page.evaluate((target) => window.studydesk.revealVaultNote(target), invalid)
      ).resolves.toEqual({ ok: false, error: '笔记路径不合法。' });
    }
    const finalCalls = await readCalls();
    expect(finalCalls.open).toHaveLength(2);
    expect(finalCalls.legacy).toEqual([]);
    saveCalls('finder-all-calls', finalCalls);
  } finally {
    await app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
