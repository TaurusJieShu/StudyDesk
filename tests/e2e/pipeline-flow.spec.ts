import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { launchApp, REPO_ROOT, snapshot, waitForSnapshot, windowVisibility } from './helpers';

const FIXTURE = path.join(REPO_ROOT, 'tests/fixtures/single-distill');
const DAY = '2026-12-24';
const CLOCK = '2026-12-24T22:50:00+08:00';
// Fake test-only credential for the local isolated fake LLM server (not a real secret).
const FAKE_LLM_KEY = 'fake-llm-e2e-key';

interface FixtureLesson {
  key: string;
  lesson: string;
  frames: number[];
  transcript: Array<{ time: number; text: string }>;
}

const material = JSON.parse(
  fs.readFileSync(path.join(FIXTURE, 'material.json'), 'utf8')
) as FixtureLesson[];

interface FakeLlmServer {
  url: string;
  requests: Array<{ path: string; method: string; auth: string }>;
  chatCount: () => number;
  setMode: (mode: 'ok' | 'fail-once') => void;
  close: () => Promise<void>;
}

async function startFakeLlm(): Promise<FakeLlmServer> {
  let mode: 'ok' | 'fail-once' = 'ok';
  let chats = 0;
  const requests: FakeLlmServer['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const requestPath = req.url ?? '';
      const method = req.method ?? 'GET';
      requests.push({
        path: requestPath,
        method,
        auth: String(req.headers.authorization ?? '')
      });
      const send = (status: number, payload: unknown): void => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        });
        res.end(body);
      };
      if (method === 'GET' && requestPath.startsWith('/v1/models')) {
        send(200, { data: [{ id: 'fake-pipeline-model' }] });
        return;
      }
      if (method !== 'POST' || !requestPath.startsWith('/v1/chat/completions')) {
        send(404, { error: { message: 'not found' } });
        return;
      }
      if (req.headers.authorization !== `Bearer ${FAKE_LLM_KEY}`) {
        send(401, { error: { message: 'unauthorized' } });
        return;
      }
      chats += 1;
      if (mode === 'fail-once') {
        mode = 'ok';
        send(503, { error: { message: 'fake model temporarily unavailable' } });
        return;
      }
      const content = [
        `# 流水线 E2E 初稿 ${chats}`,
        '',
        '## 要点',
        '',
        '- 栈后进先出（LIFO）[待证]',
        '- 队列先进先出（FIFO）[待证]',
        '- 本稿由隔离假模型生成，仅用于测试。',
        ''
      ].join('\n');
      expect(bodyText).toContain('fake-pipeline-model');
      send(200, { choices: [{ message: { content } }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    chatCount: () => chats,
    setMode: (next) => {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}

function seedWorkspace(root: string) {
  const vaultDir = path.join(root, 'vault');
  const userDataDir = path.join(root, 'user-data');
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const subject = '合成样例';
  const course = '隔离流水线课程';
  const lessons = material.map((fixture, lessonIndex) => {
    const sourceUrl = `http://127.0.0.1:9/pipeline-lesson-${lessonIndex}`;
    const packId = packIdFor(DAY, course, sourceUrl);
    const task = tasks.createTask({
      id: `task_pipeline_${lessonIndex + 1}`,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      subject,
      course,
      title: fixture.lesson,
      lesson: fixture.lesson,
      packId,
      day: DAY,
      sourceUrl,
      durationSeconds: 30,
      frameCount: fixture.frames.length,
      segmentCount: fixture.transcript.length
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
        png: fs.readFileSync(path.join(FIXTURE, `${fixture.key}-${anchorSeconds}.png`))
      });
    });
    return { fixture, task, subject, course };
  });
  tasks.close();
  store.close();
  return { vaultDir, userDataDir, subject, course, lessons };
}

test('configurable pipeline: private default, named schemes, explicit Vault write, failure and retry', async () => {
  test.setTimeout(55_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pipeline-e2e-'));
  const llm = await startFakeLlm();
  const { vaultDir, userDataDir, lessons } = seedWorkspace(root);
  const firstLesson = lessons[0]!;
  const secondLesson = lessons[1]!;
  const pageErrors: string[] = [];
  try {
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: CLOCK }
    });
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (error) => pageErrors.push(error.message));
    try {
      await waitForSnapshot(
        app,
        (snap) =>
          snap.state.tasks.length === 2 &&
          snap.state.pipelines?.length === 2 &&
          snap.state.pipelineRuns !== undefined,
        { timeoutMs: 15_000, label: 'seeded pipeline state' }
      );

      await page.getByTestId('nav-tasks').click();
      await expect(page.getByTestId('tasks-module')).toBeVisible();
      for (const testId of [
        'open-local-video-drawer',
        'open-web-distill-drawer',
        'open-manual-promote-drawer',
        'open-pipeline-modal'
      ]) {
        await expect(page.getByTestId(testId)).toBeVisible();
      }

      await page.getByTestId('open-pipeline-modal').click();
      await expect(page.getByTestId('pipeline-modal')).toBeVisible();
      await page.getByTestId('pipeline-task-select').selectOption(firstLesson.task.id);
      await expect(page.getByTestId('pipeline-private-note')).toBeVisible();
      await expect(page.getByTestId('pipeline-write-warning')).toHaveCount(0);

      // Missing LLM config is surfaced as a precondition and blocks running.
      await expect(page.getByTestId('pipeline-validation')).toContainText('未配置 AI 模型');
      await expect(page.getByTestId('pipeline-run')).toBeDisabled();

      const savedSettings = await page.evaluate(
        async ({ baseUrl, apiKey }) =>
          window.studydesk.updateSettings({
            llm: { enabled: true, baseUrl, apiKey, model: 'fake-pipeline-model' }
          }),
        { baseUrl: `${llm.url}/v1`, apiKey: FAKE_LLM_KEY }
      );
      expect(savedSettings.ok).toBe(true);
      await waitForSnapshot(app, (snap) => snap.state.settingsSummary?.hasLlmConfigured === true, {
        timeoutMs: 10_000,
        label: 'fake LLM configured'
      });
      await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过');
      await expect(page.getByTestId('pipeline-run')).toBeEnabled();

      // 1) Default scheme: transcribe (skipped) → private AI draft, no Vault write.
      const runCountBeforePrivate = (await snapshot(app)).state.pipelineRuns?.length ?? 0;
      await page.getByTestId('pipeline-run').click();
      const afterPrivate = await waitForSnapshot(
        app,
        (snap) =>
          (snap.state.pipelineRuns?.length ?? 0) > runCountBeforePrivate &&
          snap.state.pipelineRuns?.[0]?.taskId === firstLesson.task.id &&
          snap.state.pipelineRuns?.[0]?.status === 'succeeded',
        { timeoutMs: 20_000, label: 'private draft run finished' }
      );
      expect(afterPrivate.state.pipelineRuns?.[0]?.stepRuns[0]?.status).toBe('skipped');
      expect(afterPrivate.state.pipelineRuns?.[0]?.stepRuns[1]?.status).toBe('succeeded');
      expect(afterPrivate.state.pipelineRuns?.[0]?.relPath ?? null).toBeNull();
      await expect(page.getByTestId('pipeline-run-status')).toHaveText('已完成');
      await expect(page.getByTestId('pipeline-run-step-transcribe')).toContainText('跳过');
      await expect(page.getByTestId('pipeline-run-step-ai_draft')).toContainText('完成');
      await expect(page.getByTestId('pipeline-latest-run')).toContainText('未写入 Vault');
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(0);
      expect(afterPrivate.state.tasks.find((task) => task.id === firstLesson.task.id)?.status).toBe(
        'ready_for_agent'
      );
      expect(llm.chatCount()).toBe(1);

      // 2) Named scheme CRUD + reorder validation + explicit write.
      await page.getByTestId('pipeline-new').click();
      await page.getByTestId('pipeline-name-input').fill('E2E 自定义写入');
      await page.getByTestId('pipeline-step-toggle-write_vault').check();
      await expect(page.getByTestId('pipeline-write-warning')).toBeVisible();
      // Move write_vault above ai_draft → invalid order blocks running.
      await page.getByTestId('pipeline-step-up-write_vault').click();
      await expect(page.getByTestId('pipeline-validation')).toContainText(
        '必须排在「AI 私有初稿」之后'
      );
      await expect(page.getByTestId('pipeline-run')).toBeDisabled();
      // Restore the canonical order and save.
      await page.getByTestId('pipeline-step-down-write_vault').click();
      await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过');
      await page.getByTestId('pipeline-save').click();
      const saved = await waitForSnapshot(
        app,
        (snap) =>
          snap.state.pipelines?.some(
            (pipeline) =>
              pipeline.name === 'E2E 自定义写入' &&
              pipeline.steps.find((step) => step.kind === 'write_vault')?.enabled === true
          ) === true,
        { timeoutMs: 8_000, label: 'custom scheme saved' }
      );
      const customScheme = saved.state.pipelines!.find(
        (pipeline) => pipeline.name === 'E2E 自定义写入'
      )!;
      expect(saved.state.selectedPipelineId).toBe(customScheme.id);
      await expect(page.getByTestId('pipeline-dirty-hint')).toHaveText('已保存');

      // Selecting multiple saved schemes persists the active selection.
      await page.getByTestId('pipeline-select').selectOption('pipeline-private-draft');
      await waitForSnapshot(
        app,
        (snap) => snap.state.selectedPipelineId === 'pipeline-private-draft',
        { timeoutMs: 8_000, label: 'select private scheme' }
      );
      await expect(page.getByTestId('pipeline-private-note')).toBeVisible();
      await page.getByTestId('pipeline-select').selectOption(customScheme.id);
      await waitForSnapshot(app, (snap) => snap.state.selectedPipelineId === customScheme.id, {
        timeoutMs: 8_000,
        label: 'select custom scheme'
      });
      await expect(page.getByTestId('pipeline-write-warning')).toBeVisible();
      await page.getByTestId('pipeline-task-select').selectOption(firstLesson.task.id);
      await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过');

      const runCountBeforeWrite = (await snapshot(app)).state.pipelineRuns?.length ?? 0;
      await page.getByTestId('pipeline-run').click();
      const afterWrite = await waitForSnapshot(
        app,
        (snap) =>
          (snap.state.pipelineRuns?.length ?? 0) > runCountBeforeWrite &&
          snap.state.pipelineRuns?.[0]?.taskId === firstLesson.task.id &&
          snap.state.pipelineRuns?.[0]?.status === 'succeeded',
        { timeoutMs: 20_000, label: 'explicit Vault write run finished' }
      );
      const writeRun = afterWrite.state.pipelineRuns![0]!;
      expect(writeRun.stepRuns.map((stepRun) => stepRun.status)).toEqual([
        'skipped',
        'succeeded',
        'succeeded'
      ]);
      // The note must use the fresh draft generated in this run, not the earlier private draft.
      expect(writeRun.stepRuns[1]?.draftHash).not.toBe(
        afterPrivate.state.pipelineRuns?.[0]?.stepRuns[1]?.draftHash
      );
      expect(writeRun.relPath).toBe(
        `notes/${firstLesson.subject}/${firstLesson.course}/${firstLesson.fixture.lesson}.md`
      );
      const notePath = path.join(vaultDir, ...writeRun.relPath!.split('/'));
      const noteText = fs.readFileSync(notePath, 'utf8');
      expect(noteText).toContain('流水线 E2E 初稿 2');
      expect(noteText).not.toContain('流水线 E2E 初稿 1');
      expect(noteText).toContain(`distill_task_id: "${firstLesson.task.id}"`);
      expect(afterWrite.state.tasks.find((task) => task.id === firstLesson.task.id)?.status).toBe(
        'distilled'
      );
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(1);
      await expect(page.getByTestId('pipeline-run-status')).toHaveText('已完成');
      await expect(page.getByTestId('pipeline-latest-run')).toContainText(writeRun.relPath!);
      await expect(page.getByTestId('pipeline-run')).toBeDisabled();

      // 3) Failure path on task 2: fake model returns 503 → step/run failed, no Vault write.
      llm.setMode('fail-once');
      await page.getByTestId('pipeline-task-select').selectOption(secondLesson.task.id);
      await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过');
      const runCountBeforeFail = (await snapshot(app)).state.pipelineRuns?.length ?? 0;
      await page.getByTestId('pipeline-run').click();
      const afterFail = await waitForSnapshot(
        app,
        (snap) =>
          (snap.state.pipelineRuns?.length ?? 0) > runCountBeforeFail &&
          snap.state.pipelineRuns?.[0]?.taskId === secondLesson.task.id &&
          snap.state.pipelineRuns?.[0]?.status === 'failed',
        { timeoutMs: 20_000, label: 'fake LLM failure run finished' }
      );
      const failedRun = afterFail.state.pipelineRuns![0]!;
      expect(failedRun.stepRuns[1]?.status).toBe('failed');
      expect(failedRun.stepRuns[2]?.status).toBe('pending');
      expect(failedRun.error ?? '').toContain('503');
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(1);
      expect(afterFail.state.tasks.find((task) => task.id === secondLesson.task.id)?.status).toBe(
        'ready_for_agent'
      );
      await expect(page.getByTestId('pipeline-run-status')).toHaveText('失败');
      await expect(page.getByTestId('pipeline-run-step-ai_draft')).toContainText('失败');
      await expect(page.getByTestId('pipeline-retry')).toBeVisible();

      // 4) Rapid double-click retry → single retry run, fresh draft written once, task distilled.
      await page.getByTestId('pipeline-retry').evaluate((element) => {
        const button = element as HTMLButtonElement;
        button.click();
        button.click();
      });
      const afterRetry = await waitForSnapshot(
        app,
        (snap) => {
          const forTask = (snap.state.pipelineRuns ?? []).filter(
            (run) => run.taskId === secondLesson.task.id
          );
          return forTask.length === 2 && forTask[0]?.status === 'succeeded';
        },
        { timeoutMs: 20_000, label: 'retry run finished' }
      );
      const retriedRun = afterRetry.state.pipelineRuns!.find(
        (run) => run.taskId === secondLesson.task.id && run.status === 'succeeded'
      )!;
      expect(retriedRun.retryOf).toBe(failedRun.id);
      expect(retriedRun.stepRuns.map((stepRun) => stepRun.status)).toEqual([
        'skipped',
        'succeeded',
        'succeeded'
      ]);
      expect(
        afterRetry.state.pipelineRuns!.filter((run) => run.taskId === secondLesson.task.id)
      ).toHaveLength(2);
      expect(new NotesVault(vaultDir).listNotes()).toHaveLength(2);
      expect(afterRetry.state.tasks.find((task) => task.id === secondLesson.task.id)?.status).toBe(
        'distilled'
      );
      const secondNote = fs.readFileSync(
        path.join(vaultDir, ...retriedRun.relPath!.split('/')),
        'utf8'
      );
      expect(secondNote).toContain(`distill_task_id: "${secondLesson.task.id}"`);
      // task 1 chat + task 1 write + task 2 failed + task 2 retry = 4 chat completions.
      expect(llm.chatCount()).toBe(4);
      await expect(page.getByTestId('pipeline-run-status')).toHaveText('已完成');

      const finalSnap = await snapshot(app);
      expect(finalSnap.diagnostics.crashReports).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect((await windowVisibility(app)).every((win) => win.visible === false)).toBe(true);
      console.log(
        `pipeline e2e: notes=${new NotesVault(vaultDir).listNotes().length} runs=${finalSnap.state.pipelineRuns?.length ?? 0} chatCalls=${llm.chatCount()}`
      );
    } finally {
      await app.close();
    }
  } finally {
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
