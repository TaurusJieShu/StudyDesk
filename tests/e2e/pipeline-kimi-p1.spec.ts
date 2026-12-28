import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { launchApp, REPO_ROOT, waitForSnapshot } from './helpers';

const FIXTURE = path.join(REPO_ROOT, 'tests/fixtures/single-distill');
const DAY = '2026-12-24';
const CLOCK = '2026-12-24T22:50:00+08:00';
const FAKE_LLM_KEY = '{{SECRET_jjwm5fsp}}';

interface FixtureLesson {
  key: string;
  lesson: string;
  frames: number[];
  transcript: Array<{ time: number; text: string }>;
}

const material = JSON.parse(
  fs.readFileSync(path.join(FIXTURE, 'material.json'), 'utf8')
) as FixtureLesson[];

interface ControlledLlm {
  url: string;
  chatCount: () => number;
  pendingCount: () => number;
  setHold: (hold: boolean) => void;
  failNext: (count: number) => void;
  releaseNext: () => boolean;
  close: () => Promise<void>;
}

async function startControlledLlm(): Promise<ControlledLlm> {
  let hold = false;
  let failures = 0;
  let chats = 0;
  const pending: Array<() => void> = [];
  const markdown = [
    '# Kimi P1 E2E 合成初稿',
    '',
    '## 要点',
    '',
    '- 栈后进先出（LIFO）[待证]',
    '- 队列先进先出（FIFO）[待证]',
    '- 本稿由隔离假模型生成，仅用于互斥与恢复核对。',
    ''
  ].join('\n');

  const respondOk = (res: http.ServerResponse, content: string) => {
    const body = JSON.stringify({ choices: [{ message: { content } }] });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = req.url ?? '';
      if (req.method === 'GET' && url.startsWith('/v1/models')) {
        const body = JSON.stringify({ data: [{ id: 'fake-pipeline-model' }] });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      if (req.method !== 'POST' || !url.startsWith('/v1/chat/completions')) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (String(req.headers.authorization ?? '') !== `Bearer ${FAKE_LLM_KEY}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      chats += 1;
      if (failures > 0) {
        failures -= 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'injected transient LLM failure' } }));
        return;
      }
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const suffix = bodyText.includes('讲次A-Kimi') ? '（任务A）' : '（其他任务）';
      // Hold ONLY the very first chat request (A); subsequent requests (task B) run immediately.
      if (hold && chats === 1) {
        pending.push(() => respondOk(res, `${markdown}${suffix}\n`));
        return;
      }
      respondOk(res, `${markdown}${suffix}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    chatCount: () => chats,
    pendingCount: () => pending.length,
    setHold: (next) => {
      hold = next;
    },
    failNext: (count) => {
      failures = count;
    },
    releaseNext: () => {
      const next = pending.shift();
      if (!next) return false;
      next();
      return true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const release of pending.splice(0)) release();
        server.close(() => resolve());
      })
  };
}

function seedWorkspace(prefix: string, options?: { nullPackForFirst?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'user-data');
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const subject = '合成样例';
  const course = 'Kimi 互斥课程';
  const lessons = [0, 1].map((lessonIndex) => {
    const fixture = material[lessonIndex]!;
    const lesson = lessonIndex === 0 ? '讲次A-Kimi' : '讲次B-并发对照';
    const sourceUrl = `http://127.0.0.1:9/kimi-lesson-${lessonIndex}`;
    const packId =
      options?.nullPackForFirst && lessonIndex === 0 ? null : packIdFor(DAY, course, sourceUrl);
    const task = tasks.createTask({
      id: `task_kimi_${lessonIndex + 1}`,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      subject,
      course,
      title: lesson,
      lesson,
      packId,
      day: DAY,
      sourceUrl,
      durationSeconds: 30,
      frameCount: fixture.frames.length,
      segmentCount: fixture.transcript.length
    });
    store.saveLessonNote({
      courseUrl: sourceUrl,
      courseTitle: course,
      day: DAY,
      markdown: `# ${lesson} 随堂笔记\n\n- 用户要点：后进先出与先进先出对比`
    });
    fixture.frames.forEach((anchorSeconds, frameIndex) => {
      store.saveCard({
        id: `20261224-225${lessonIndex}${frameIndex}-000000${lessonIndex}${frameIndex}`,
        day: DAY,
        created: `2026-12-24T22:50:0${frameIndex}+08:00`,
        course,
        courseUrl: sourceUrl,
        anchorSeconds,
        width: 820,
        height: 440,
        durationSeconds: 30,
        transcript: frameIndex === 0 ? fixture.transcript : [],
        transcriptSource: frameIndex === 0 ? 'captions' : null,
        transcriptTimeBase: 'course_absolute',
        taskId: task.id,
        png: fs.readFileSync(path.join(FIXTURE, `${fixture.key}-${anchorSeconds}.png`))
      });
    });
    return { task, lesson, sourceUrl };
  });
  tasks.close();
  store.close();
  return { root, vaultDir, userDataDir, subject, course, lessons };
}

async function configureFakeLlm(page: Page, url: string) {
  const saved = await page.evaluate(
    async ({ baseUrl, apiKey }) =>
      window.studydesk.updateSettings({
        llm: { enabled: true, baseUrl, apiKey, model: 'fake-pipeline-model' }
      }),
    { baseUrl: `${url}/v1`, apiKey: FAKE_LLM_KEY }
  );
  expect(saved.ok).toBe(true);
}

async function snapshotTasks(app: ElectronApplication) {
  const snap = await app.evaluate(() => {
    const api = (globalThis as { __studydeskTest?: { snapshot: () => unknown } }).__studydeskTest;
    return api!.snapshot() as {
      state: {
        tasks: Array<{
          id: string;
          packId: string | null;
          aiDraftPath?: string | null;
          status: string;
        }>;
      };
    };
  });
  return snap.state.tasks;
}

test('P1 #2 dual real Electron windows mutually exclude pipeline/draft/ASR/publish/pack-update per task, allow other tasks, and elect one retry winner', async () => {
  test.setTimeout(50_000);
  const llm = await startControlledLlm();
  const { root, vaultDir, userDataDir, lessons } = seedWorkspace('studydesk-kimi-e2e-mutex-');
  const taskA = lessons[0]!.task;
  const taskB = lessons[1]!.task;
  try {
    const { app, page } = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    page.setDefaultTimeout(10_000);
    try {
      await waitForSnapshot(app, (snap) => snap.state.tasks.length === 2, { timeoutMs: 15_000 });
      await configureFakeLlm(page, llm.url);

      const opened = await page.evaluate(() => window.studydesk.openModuleWindow('tasks'));
      expect(opened.ok).toBe(true);
      const page2 = await new Promise<Page>((resolve) => {
        const check = () => {
          const found = app.windows().find((w) => w !== page && w.url().includes('index.html'));
          if (found) resolve(found);
          else setTimeout(check, 100);
        };
        check();
      });
      await page2.waitForLoadState('domcontentloaded');
      page2.setDefaultTimeout(10_000);

      llm.setHold(true);
      const runAPromise = page.evaluate(
        (id) => window.studydesk.runPipeline({ pipelineId: 'pipeline-private-draft', taskId: id }),
        taskA.id
      );
      const deadline = Date.now() + 10_000;
      while (llm.pendingCount() < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(llm.pendingCount()).toBe(1);

      const blockedFromWindow2 = await page2.evaluate(async (id) => {
        const [draft, asr, pub, packUpdate, remove, run] = await Promise.all([
          window.studydesk.generateAiDraft(id),
          window.studydesk.runOfflineAsr(id),
          window.studydesk.publishAiDraft({ taskId: id, expectedDraftHash: 'a'.repeat(64) }),
          window.studydesk.updateTask({ id, packId: 'pack_rebound_from_window2' }),
          window.studydesk.deleteTask(id),
          window.studydesk.runPipeline({ pipelineId: 'pipeline-private-draft', taskId: id })
        ]);
        return { draft, asr, pub, packUpdate, remove, run };
      }, taskA.id);
      expect(blockedFromWindow2.draft.ok).toBe(false);
      expect(blockedFromWindow2.asr.ok).toBe(false);
      expect(blockedFromWindow2.pub.ok).toBe(false);
      expect(blockedFromWindow2.packUpdate.ok).toBe(false);
      expect(blockedFromWindow2.remove.ok).toBe(false);
      expect(blockedFromWindow2.run.ok).toBe(false);
      expect((await snapshotTasks(app)).find((t) => t.id === taskA.id)).toMatchObject({
        packId: taskA.packId,
        status: 'ready_for_agent'
      });

      const runB = await page2.evaluate(
        (id) => window.studydesk.runPipeline({ pipelineId: 'pipeline-private-draft', taskId: id }),
        taskB.id
      );
      expect(runB.ok, runB.error).toBe(true);

      expect(llm.releaseNext()).toBe(true);
      const runA = await runAPromise;
      expect(runA.ok, runA.error).toBe(true);
      expect(runA.run?.packId).toBe(taskA.packId);

      llm.setHold(false);
      llm.failNext(1);
      const failedRun = await page.evaluate(
        (id) => window.studydesk.runPipeline({ pipelineId: 'pipeline-private-draft', taskId: id }),
        taskA.id
      );
      expect(failedRun.ok).toBe(false);
      expect(failedRun.run?.status).toBe('failed');
      const chatsBeforeRetry = llm.chatCount();

      const [retry1, retry2] = await Promise.all([
        page.evaluate((id) => window.studydesk.retryPipelineRun(id), failedRun.run!.id),
        page2.evaluate((id) => window.studydesk.retryPipelineRun(id), failedRun.run!.id)
      ]);
      const winners = [retry1, retry2].filter((r) => r.ok);
      const losers = [retry1, retry2].filter((r) => !r.ok);
      expect(winners, JSON.stringify({ retry1, retry2 })).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(llm.chatCount() - chatsBeforeRetry).toBe(1);
      await page2.close().catch(() => undefined);
      await app.close().catch(() => undefined);
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1 #1 task with null pack rebound to pack B during Electron AI generation never advances latest.json or writes into pack B', async () => {
  test.setTimeout(50_000);
  const llm = await startControlledLlm();
  const { root, vaultDir, userDataDir, course, lessons } = seedWorkspace(
    'studydesk-kimi-e2e-nullpack-',
    { nullPackForFirst: true }
  );
  const taskA = lessons[0]!.task;
  try {
    const { app, page } = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    try {
      await waitForSnapshot(app, (snap) => snap.state.tasks.some((t) => t.id === taskA.id), {
        timeoutMs: 15_000
      });
      await configureFakeLlm(page, llm.url);
      llm.setHold(true);

      const genPromise = page.evaluate((id) => window.studydesk.generateAiDraft(id), taskA.id);
      const deadline = Date.now() + 10_000;
      while (llm.pendingCount() < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(llm.pendingCount()).toBe(1);

      const packB = packIdFor(DAY, course, lessons[1]!.sourceUrl);
      const externalTasks = new TaskStore(path.join(userDataDir, 'store', 'studydesk.db'));
      externalTasks.init();
      externalTasks.updateTask({ id: taskA.id, packId: packB });
      externalTasks.close();

      expect(llm.releaseNext()).toBe(true);
      const genResult = await genPromise;
      expect(genResult.ok).toBe(false);

      const latestMetaPath = path.join(userDataDir, 'store', 'drafts', `${taskA.id}.latest.json`);
      expect(fs.existsSync(latestMetaPath)).toBe(false);
      const liveTask = (await snapshotTasks(app)).find((t) => t.id === taskA.id)!;
      expect(liveTask.packId).toBe(packB);
      expect(liveTask.aiDraftPath ?? null).toBeNull();
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(0);

      const genB = await page.evaluate((id) => window.studydesk.generateAiDraft(id), taskA.id);
      expect(genB.ok, genB.error).toBe(true);
      expect(fs.existsSync(latestMetaPath)).toBe(true);
      const pointer = JSON.parse(fs.readFileSync(latestMetaPath, 'utf8')) as {
        packId?: string | null;
      };
      expect(pointer.packId).toBe(packB);
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(0);
      await app.close().catch(() => undefined);
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1 #3 Electron writes Vault then fails markDistilled -> PipelineModal UI retry only completes registration; user-edited note is protected', async () => {
  test.setTimeout(50_000);
  const llm = await startControlledLlm();
  const { root, vaultDir, userDataDir, lessons } = seedWorkspace('studydesk-kimi-e2e-recovery-');
  const taskA = lessons[0]!.task;
  const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
  try {
    const { app, page } = await launchApp({ vaultDir, userDataDir, env: { STUDYDESK_NOW: CLOCK } });
    page.setDefaultTimeout(10_000);
    try {
      await waitForSnapshot(app, (snap) => snap.state.tasks.some((t) => t.id === taskA.id), {
        timeoutMs: 15_000
      });
      await configureFakeLlm(page, llm.url);

      const db = new DatabaseSync(dbPath);
      db.exec(
        "CREATE TRIGGER fail_distill_status BEFORE UPDATE OF status ON distill_tasks WHEN NEW.status = 'distilled' BEGIN SELECT RAISE(ABORT, 'E2E injected markDistilled interruption'); END;"
      );
      db.close();

      await page.getByTestId('nav-tasks').click();
      await page.getByTestId('open-pipeline-modal').click();
      await expect(page.getByTestId('pipeline-modal')).toBeVisible();
      await page.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
      await page.getByTestId('pipeline-task-select').selectOption(taskA.id);
      await page.getByTestId('pipeline-run').click();

      await expect(page.getByTestId('pipeline-latest-run')).toContainText('标记任务完成失败', {
        timeout: 20_000
      });
      const vault = new NotesVault(vaultDir);
      expect(vault.listNotes()).toHaveLength(1);
      const noteSummary = vault.listNotes()[0]!;
      const noteAbs = path.join(vaultDir, ...noteSummary.relPath.split('/'));
      const noteBytesAfterWrite = fs.readFileSync(noteAbs);
      expect((await snapshotTasks(app)).find((t) => t.id === taskA.id)?.status).toBe(
        'ready_for_agent'
      );
      const chatsAfterFirstWrite = llm.chatCount();
      expect(chatsAfterFirstWrite).toBe(1);

      const dbClear = new DatabaseSync(dbPath);
      dbClear.exec('DROP TRIGGER fail_distill_status;');
      dbClear.close();

      await page.getByTestId('pipeline-retry').click();
      await expect(page.getByTestId('pipeline-run-status')).toHaveText('已完成', {
        timeout: 20_000
      });
      expect(llm.chatCount()).toBe(chatsAfterFirstWrite);
      expect(fs.readFileSync(noteAbs).equals(noteBytesAfterWrite)).toBe(true);
      expect((await snapshotTasks(app)).find((t) => t.id === taskA.id)?.status).toBe('distilled');
      expect(vault.listNotes()).toHaveLength(1);

      const taskB = lessons[1]!.task;
      const db2 = new DatabaseSync(dbPath);
      db2.exec(
        `CREATE TRIGGER fail_distill_status_b BEFORE UPDATE OF status ON distill_tasks WHEN NEW.status = 'distilled' AND OLD.id = '${taskB.id}' BEGIN SELECT RAISE(ABORT, 'E2E injected markDistilled interruption B'); END;`
      );
      db2.close();

      await page.getByTestId('pipeline-task-select').selectOption(taskB.id);
      await expect(page.getByTestId('pipeline-run')).toBeEnabled();
      await page.getByTestId('pipeline-run').click();
      await expect(page.getByTestId('pipeline-latest-run')).toContainText('标记任务完成失败', {
        timeout: 20_000
      });
      const allNotes = vault.listNotes();
      expect(allNotes).toHaveLength(2);
      const noteB = allNotes.find((n) => n.relPath !== noteSummary.relPath)!;
      const noteBAbs = path.join(vaultDir, ...noteB.relPath.split('/'));
      const editedB = `${fs.readFileSync(noteBAbs, 'utf8')}\n用户在崩溃后手动编辑了这一行，绝不能被覆盖。\n`;
      fs.writeFileSync(noteBAbs, editedB, 'utf8');

      const dbClear2 = new DatabaseSync(dbPath);
      dbClear2.exec('DROP TRIGGER fail_distill_status_b;');
      dbClear2.close();

      await page.getByTestId('pipeline-retry').click();
      await expect(page.getByTestId('pipeline-modal')).toContainText('已被修改', {
        timeout: 20_000
      });
      expect(fs.readFileSync(noteBAbs, 'utf8')).toBe(editedB);
      expect((await snapshotTasks(app)).find((t) => t.id === taskB.id)?.status).toBe(
        'ready_for_agent'
      );
      await app.close().catch(() => undefined);
    } finally {
      await app.close().catch(() => undefined);
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
