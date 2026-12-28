import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { expect, test } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { launchApp, waitForSnapshot } from './helpers';

const DAY = '2026-12-27';
const CLOCK = '2026-12-27T10:00:00+08:00';
const LLM_KEY = '{{SECRET_3ocpevun}}';

function makePng(color: number): Buffer {
  const png = new PNG({ width: 24, height: 16 });
  png.data.fill(color);
  return PNG.sync.write(png, { deflateLevel: 0 });
}

test('Kimi R5 Electron: pack aliases lease guard + cancel escape hatch, and frame-byte binding across reopen', async () => {
  test.setTimeout(50_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-r5-e2e-draft-'));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'user-data');
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const course = 'KimiR5课程';
  const urlA = 'http://127.0.0.1:9/kimi-r5-a';
  const urlB = 'http://127.0.0.1:9/kimi-r5-b';
  const packA = packIdFor(DAY, course, urlA);
  const taskA = tasks.createTask({
    id: 'kimi-r5-task-a',
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: '讲次A',
    lesson: '讲次A',
    course,
    subject: '数据结构',
    sourceUrl: urlA,
    day: DAY,
    packId: packA,
    frameCount: 1,
    segmentCount: 1,
    durationSeconds: 60
  });
  const taskB = tasks.createTask({
    id: 'kimi-r5-task-b',
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: '讲次B',
    lesson: '讲次B',
    course,
    subject: '数据结构',
    sourceUrl: urlB,
    day: DAY,
    packId: packIdFor(DAY, course, urlB),
    frameCount: 1,
    segmentCount: 1,
    durationSeconds: 60
  });
  const cardA = store.saveCard({
    id: 'kimi-r5-card-a',
    day: DAY,
    created: `${DAY}T09:00:00+08:00`,
    course,
    courseUrl: urlA,
    track: 'distill',
    taskId: taskA.id,
    anchorSeconds: 0,
    png: makePng(70),
    width: 24,
    height: 16,
    transcript: [{ time: 0, text: '原始转写A' }],
    transcriptSource: 'captions',
    durationSeconds: 60
  });
  store.saveCard({
    id: 'kimi-r5-card-b',
    day: DAY,
    created: `${DAY}T09:01:00+08:00`,
    course,
    courseUrl: urlB,
    track: 'distill',
    taskId: taskB.id,
    anchorSeconds: 0,
    png: makePng(90),
    width: 24,
    height: 16,
    transcript: [{ time: 0, text: '原始转写B' }],
    transcriptSource: 'captions',
    durationSeconds: 60
  });
  tasks.close();
  store.close();

  let holdNextA = false;
  let pendingRelease: (() => void) | null = null;
  let chatCount = 0;
  const llmServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const reply = () =>
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '模型生成的稳定私有草稿正文。' } }]
          })
        );
      if (req.method === 'POST' && req.url?.startsWith('/v1/chat/completions')) {
        chatCount += 1;
        if (holdNextA) {
          holdNextA = false;
          pendingRelease = reply;
          return;
        }
      }
      reply();
    });
  });
  await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
  const llmPort = (llmServer.address() as AddressInfo).port;

  let app: Awaited<ReturnType<typeof launchApp>>['app'] | null = null;
  try {
    const launched = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    app = launched.app;
    let page = launched.page;
    page.setDefaultTimeout(10_000);
    await waitForSnapshot(app, (snap) => snap.state.tasks.length === 2, { timeoutMs: 15_000 });
    await page.evaluate(
      async ({ url, key }) => {
        await window.studydesk.updateSettings({
          llm: { enabled: true, baseUrl: `${url}/v1`, apiKey: key, model: 'fake-kimi-r5' }
        });
      },
      { url: `http://127.0.0.1:${llmPort}`, key: LLM_KEY }
    );

    const receiver = await app.evaluate(() => {
      const api = (globalThis as { __studydeskTest?: { snapshot: () => unknown } })
        .__studydeskTest!;
      const snap = api.snapshot() as { diagnostics: { receiver: { url: string; token: string } } };
      return snap.diagnostics.receiver;
    });

    // Phase 1: hold task A generation, test HTTP aliases on real receiver.
    holdNextA = true;
    const genA = page.evaluate((id) => window.studydesk.generateAiDraft(id), taskA.id);
    await expect.poll(() => chatCount, { timeoutMs: 10_000 }).toBe(1);

    const auth = {
      Authorization: `Bearer ${receiver.token}`,
      'Content-Type': 'application/json'
    };
    for (const target of [taskA.id, packA, `by-pack/${packA}`]) {
      for (const body of [{ packId: 'pack-hijack' }, { status: 'distilled' }]) {
        const r = await fetch(`${receiver.url}/api/tasks/${encodeURIComponent(target)}`, {
          method: 'PATCH',
          headers: auth,
          body: JSON.stringify(body)
        });
        expect(r.status).toBe(409);
      }
      const d = await fetch(`${receiver.url}/api/tasks/${encodeURIComponent(target)}`, {
        method: 'DELETE',
        headers: auth
      });
      expect(d.status).toBe(409);
    }

    // Task B still runs in parallel while task A lease is held.
    const genB = await page.evaluate((id) => window.studydesk.generateAiDraft(id), taskB.id);
    expect(genB.ok).toBe(true);

    // Cancel via by-pack alias is allowed (200) and invalidates the held model callback.
    const cancelResp = await fetch(
      `${receiver.url}/api/tasks/by-pack/${encodeURIComponent(packA)}`,
      {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ status: 'cancelled' })
      }
    );
    expect(cancelResp.status).toBe(200);
    pendingRelease!();
    const afterCancel = await genA;
    expect(afterCancel.ok).toBe(false);
    const taskAAfterCancel = (await app.evaluate(() => {
      const api = (globalThis as { __studydeskTest?: { snapshot: () => unknown } })
        .__studydeskTest!;
      return api.snapshot();
    })) as { state: { tasks: Array<{ id: string; status: string }> } };
    expect(taskAAfterCancel.state.tasks.find((t) => t.id === taskA.id)?.status).toBe('cancelled');

    // Reopen task A into a fresh ready_for_agent task sharing pack A (since cancelled is terminal).
    // Simpler: generate on task B and test frame byte binding on task B across reopen.
    expect(genB.ok).toBe(true);
    const cardBImage = path.join(userDataDir, 'store', 'assets', `${DAY}`, 'kimi-r5-card-b.png');
    const originalBytes = fs.readFileSync(cardBImage);
    fs.writeFileSync(cardBImage, makePng(180));
    fs.utimesSync(
      cardBImage,
      new Date(Math.floor(fs.statSync(cardBImage).mtimeMs / 1000) * 1000),
      new Date(Math.floor(fs.statSync(cardBImage).mtimeMs / 1000) * 1000)
    );

    const manualOldOnB = await page.evaluate(
      async ({ id, draftHash, draftId }) =>
        window.studydesk.publishAiDraft({
          taskId: id,
          expectedDraftHash: draftHash,
          expectedDraftId: draftId
        }),
      { id: taskB.id, draftHash: genB.draftHash!, draftId: genB.draftId! }
    );
    expect(manualOldOnB.ok).toBe(false);

    // Close and reopen Electron on the same store; old draftId still rejected.
    await app.close();
    app = null;
    const re = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    app = re.app;
    page = re.page;
    page.setDefaultTimeout(10_000);
    await waitForSnapshot(app, (snap) => snap.state.tasks.length === 2, { timeoutMs: 15_000 });
    const rePreview = await page.evaluate((id) => window.studydesk.readAiDraft(id), taskB.id);
    expect(rePreview.ok).toBe(false);
    const reOldPublish = await page.evaluate(
      async ({ id, draftHash, draftId }) =>
        window.studydesk.publishAiDraft({
          taskId: id,
          expectedDraftHash: draftHash,
          expectedDraftId: draftId
        }),
      { id: taskB.id, draftHash: genB.draftHash!, draftId: genB.draftId! }
    );
    expect(reOldPublish.ok).toBe(false);

    // Regenerate on unchanged text -> new draftId -> publish succeeds.
    const reGenB = await page.evaluate((id) => window.studydesk.generateAiDraft(id), taskB.id);
    expect(reGenB.ok).toBe(true);
    expect(reGenB.draftHash).toBe(genB.draftHash);
    expect(reGenB.draftId).not.toBe(genB.draftId);
    const published = await page.evaluate(
      async ({ id, draftHash, draftId }) =>
        window.studydesk.publishAiDraft({
          taskId: id,
          expectedDraftHash: draftHash,
          expectedDraftId: draftId
        }),
      { id: taskB.id, draftHash: reGenB.draftHash!, draftId: reGenB.draftId! }
    );
    expect(published.ok, published.error).toBe(true);
    const vault = new NotesVault(vaultDir);
    expect(vault.listNotes()).toHaveLength(1);
    expect(vault.findDistillNote(taskB.id)).not.toBeNull();
    void cardA;
    void originalBytes;
  } finally {
    if (app) await app.close().catch(() => undefined);
    pendingRelease?.();
    await new Promise<void>((resolve) => llmServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
