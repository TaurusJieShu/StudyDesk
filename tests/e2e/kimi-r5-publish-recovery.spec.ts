import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { TaskStore } from '../../src/core/taskStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { launchApp } from './helpers';
import { PNG } from 'pngjs';

const DAY = '2026-01-02';
const CLOCK = '2026-01-02T10:00:00+08:00';
const FAKE_LLM_KEY = 'e2e-r5-publish-key';

async function startFakeLlm() {
  let chats = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
      const body = JSON.stringify({ data: [{ id: 'fake-model' }] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/v1/chat/completions')) {
      chats += 1;
      const content = '# E2E 合成恢复笔记\n\n- 栈与队列要点 [待证]\n';
      const body = JSON.stringify({ choices: [{ message: { content } }] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    chatCount: () => chats,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function seedWorkspace(prefix: string, taskIds: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'user-data');
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  for (const id of taskIds) {
    const sourceUrl = `http://127.0.0.1:9/${id}`;
    tasks.createTask({
      id,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      subject: '数据结构',
      course: '恢复验收课程',
      title: id,
      lesson: id,
      packId: packIdFor(DAY, '恢复验收课程', sourceUrl),
      day: DAY,
      sourceUrl,
      durationSeconds: 10,
      frameCount: 1,
      segmentCount: 2
    });
    store.saveLessonNote({
      courseUrl: sourceUrl,
      courseTitle: '恢复验收课程',
      day: DAY,
      markdown: '# 随堂笔记\n\n- 要点'
    });
    const png = new PNG({ width: 16, height: 16 });
    png.data.fill(110);
    store.saveCard({
      id: `${id}-card`,
      day: DAY,
      created: `${DAY}T02:00:00Z`,
      source: 'webview',
      track: 'distill',
      course: '恢复验收课程',
      courseUrl: sourceUrl,
      anchorSeconds: 0,
      taskId: id,
      png: PNG.sync.write(png),
      width: 16,
      height: 16,
      transcript: [{ time: 0, text: '合成转写原话' }],
      durationSeconds: 10,
      transcriptSource: 'captions',
      transcriptTimeBase: 'course_absolute'
    });
  }
  tasks.close();
  store.close();
  return { root, vaultDir, userDataDir };
}

async function configureLlm(page: Page, baseUrl: string) {
  const saved = await page.evaluate(
    async ({ base, key }) =>
      window.studydesk.updateSettings({
        llm: { enabled: true, baseUrl: base, apiKey: key, model: 'fake-model' }
      }),
    { base: `${baseUrl}/v1`, key: FAKE_LLM_KEY }
  );
  expect(saved.ok).toBe(true);
}

async function injectReceiptEioOnce(app: ElectronApplication, taskId: string) {
  await app.evaluate(
    (_electron, params) => {
      const fs = process.mainModule!.require('node:fs') as typeof fs;
      const original = fs.renameSync;
      (fs as unknown as { __r5OriginalRename?: typeof fs.renameSync }).__r5OriginalRename =
        original;
      let armed = true;
      (fs as unknown as { __r5Disarm?: () => void }).__r5Disarm = () => {
        armed = false;
        fs.renameSync = original;
      };
      fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (
          armed &&
          String(to).endsWith(`/publish-intents/${params.taskId}.json`) &&
          JSON.parse(String(fs.readFileSync(from, 'utf8'))).receipt
        ) {
          armed = false;
          throw Object.assign(new Error('E2E injected receipt-only EIO'), { code: 'EIO' });
        }
        return original(from, to);
      }) as typeof fs.renameSync;
    },
    { taskId }
  );
}

async function disarmReceiptEio(app: ElectronApplication) {
  await app.evaluate(() => {
    const fs = process.mainModule!.require('node:fs') as typeof fs & {
      __r5Disarm?: () => void;
    };
    fs.__r5Disarm?.();
  });
}

async function generatePrivateDraft(page: Page, taskId: string): Promise<void> {
  const res = await page.evaluate(async (id) => {
    const draft = await window.studydesk.generateAiDraft!(id);
    return { ok: draft.ok, draftId: draft.draftId, error: draft.error };
  }, taskId);
  expect(res.ok, res.error).toBe(true);
}

test('Kimi R5 缺陷 3：桌面手动发布回执失败后重新生成私有稿，通过原意图恢复入口不重写、不重生成完成补登记', async () => {
  test.setTimeout(55_000);
  const taskId = 'task_r5_manual_recover';
  const llm = await startFakeLlm();
  const { root, vaultDir, userDataDir } = seedWorkspace('sd-e2e-r5-manual-', [taskId]);
  try {
    let { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: CLOCK }
    });
    page.setDefaultTimeout(10_000);
    try {
      await configureLlm(page, llm.url);
      await generatePrivateDraft(page, taskId);
      await injectReceiptEioOnce(app, taskId);

      // First manual publish writes exclusively to Vault, then fails saving its receipt.
      const first = await page.evaluate(async (id) => {
        const draft = await window.studydesk.readAiDraft!(id);
        return window.studydesk.publishAiDraft!({
          taskId: id,
          expectedDraftHash: draft.draftHash,
          expectedDraftId: draft.draftId,
          expectedPackId: draft.packId
        });
      }, taskId);
      expect(first.ok).toBe(false);
      await disarmReceiptEio(app);

      const vault = new NotesVault(vaultDir);
      expect(vault.listNotes()).toHaveLength(1);
      const relPath = vault.listNotes()[0]!.relPath;
      const noteAbs = path.join(vaultDir, ...relPath.split('/'));
      const inoBefore = fs.statSync(noteAbs).ino;
      const bytesBefore = fs.readFileSync(noteAbs);
      const chatsBefore = llm.chatCount();
      expect(chatsBefore).toBe(1);

      // Generate a newer private draft with the same body.
      await generatePrivateDraft(page, taskId);
      expect(llm.chatCount()).toBe(chatsBefore + 1);

      // UI path: open review draft and publish -> recoverable conflict -> click recover button.
      await page.getByTestId('nav-tasks').click();
      const row = page.locator(`[data-task-id="${taskId}"]`);
      await row.getByTestId('btn-review-ai-draft').click();
      await page.getByTestId('btn-publish-ai-draft').click();
      await expect(page.getByTestId('btn-recover-pending-publish')).toBeVisible({
        timeout: 10_000
      });
      await page.getByTestId('btn-recover-pending-publish').click();
      await expect(page.getByTestId('ai-draft-stale-alert')).toHaveCount(0);

      expect(fs.statSync(noteAbs).ino).toBe(inoBefore);
      expect(fs.readFileSync(noteAbs)).toEqual(bytesBefore);
      expect(llm.chatCount()).toBe(chatsBefore + 1);
      expect(vault.listNotes()).toHaveLength(1);

      // Full Electron restart: receipt persists, zero regeneration needed.
      await app.close();
      const second = await launchApp({
        vaultDir,
        userDataDir,
        env: { STUDYDESK_NOW: CLOCK }
      });
      app = second.app;
      page = second.page;
      const afterRestart = await page.evaluate(async (id) => {
        const tasks = await window.studydesk.listTasks();
        return tasks.find((t) => t.id === id)?.status;
      }, taskId);
      expect(afterRestart).toBe('ready_for_agent');
      expect(fs.statSync(noteAbs).ino).toBe(inoBefore);
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Kimi R5 缺陷 4：桌面手动发布回执未落盘且用户删除笔记后，重试与重启均不静默重建文件', async () => {
  test.setTimeout(55_000);
  const taskId = 'task_r5_deleted';
  const llm = await startFakeLlm();
  const { root, vaultDir, userDataDir } = seedWorkspace('sd-e2e-r5-deleted-', [taskId]);
  try {
    let { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: CLOCK }
    });
    page.setDefaultTimeout(10_000);
    try {
      await configureLlm(page, llm.url);
      await generatePrivateDraft(page, taskId);
      await injectReceiptEioOnce(app, taskId);
      const first = await page.evaluate(async (id) => {
        const draft = await window.studydesk.readAiDraft!(id);
        return window.studydesk.publishAiDraft!({
          taskId: id,
          expectedDraftHash: draft.draftHash,
          expectedDraftId: draft.draftId,
          expectedPackId: draft.packId
        });
      }, taskId);
      expect(first.ok).toBe(false);
      await disarmReceiptEio(app);
      const vault = new NotesVault(vaultDir);
      const relPath = vault.listNotes()[0]!.relPath;
      const noteAbs = path.join(vaultDir, ...relPath.split('/'));
      fs.unlinkSync(noteAbs);

      const retry = await page.evaluate(
        async ({ id, rel }) => {
          const draft = await window.studydesk.readAiDraft!(id);
          const r = await window.studydesk.publishAiDraft!({
            taskId: id,
            expectedDraftHash: draft.draftHash!,
            expectedPackId: draft.packId
          });
          return { ok: r.ok, conflict: r.conflict, error: r.error, rel };
        },
        { id: taskId, rel: relPath }
      );
      expect(retry.ok).toBe(false);
      expect(retry.conflict).toBe(true);
      expect(fs.existsSync(noteAbs)).toBe(false);

      await app.close();
      const reopened = await launchApp({
        vaultDir,
        userDataDir,
        env: { STUDYDESK_NOW: CLOCK }
      });
      app = reopened.app;
      page = reopened.page;
      const afterReopen = await page.evaluate(async (id) => {
        const r = await window.studydesk.publishAiDraft!({
          taskId: id,
          recoverPending: true
        });
        return { ok: r.ok, error: r.error };
      }, taskId);
      expect(afterReopen.ok).toBe(false);
      expect(fs.existsSync(noteAbs)).toBe(false);
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
