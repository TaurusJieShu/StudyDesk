import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { launchApp, snapshot, waitForSnapshot } from './helpers';

const DAY = '2026-12-27';
const CLOCK = '2026-12-27T10:00:00+08:00';
const FAKE_LLM_KEY = '{{SECRET_d99e0fcv}}';

function makePng(color: number): Buffer {
  const png = new PNG({ width: 24, height: 16 });
  png.data.fill(color);
  return PNG.sync.write(png, { deflateLevel: 0 });
}

async function startLoopbackLlm(bodyMarkdown = '# 跨支 E2E 合成笔记\n\n- 要点一 [待证]\n') {
  let chats = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/v1/chat/completions')) {
      chats += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: bodyMarkdown } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    chats: () => chats,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

interface SeededTaskInfo {
  id: string;
  packId: string;
  courseUrl: string;
  cardId: string;
  imageAbs: string;
}

function seedTask(
  userDataDir: string,
  id: string,
  lesson: string,
  opts: { course?: string; courseUrl?: string } = {}
): SeededTaskInfo {
  const course = opts.course ?? '跨支集成合成课';
  const courseUrl = opts.courseUrl ?? `https://example.test/${id}`;
  const packId = packIdFor(DAY, course, courseUrl);
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  tasks.createTask({
    id,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    subject: '数据结构',
    course,
    title: lesson,
    lesson,
    packId,
    day: DAY,
    sourceUrl: courseUrl,
    durationSeconds: 60,
    frameCount: 1,
    segmentCount: 1
  });
  const saved = store.saveCard({
    id: `${id}-card`,
    day: DAY,
    created: `${DAY}T02:00:00Z`,
    source: 'webview',
    track: 'distill',
    course,
    courseUrl,
    anchorSeconds: 0,
    taskId: id,
    png: makePng(110),
    width: 24,
    height: 16,
    transcript: [{ time: 1, text: '初始转写原话' }],
    durationSeconds: 60,
    transcriptSource: 'captions',
    transcriptTimeBase: 'course_absolute'
  });
  tasks.close();
  store.close();
  return { id, packId, courseUrl, cardId: `${id}-card`, imageAbs: saved.imagePath };
}

async function configureLoopbackLlm(page: Page, baseUrl: string) {
  const res = await page.evaluate(
    async ({ base, key }) =>
      window.studydesk.updateSettings({
        llm: { enabled: true, baseUrl: base, apiKey: key, model: 'fake-model' }
      }),
    { base: `${baseUrl}/v1`, key: FAKE_LLM_KEY }
  );
  expect(res.ok).toBe(true);
}

async function injectReceiptEio(app: ElectronApplication, taskId: string, persist = false) {
  await app.evaluate(
    (_electron, params) => {
      const fs = process.mainModule!.require('node:fs') as typeof fs;
      const marker = Symbol.for('__kimiR5CrossOrigRename');
      const globals = globalThis as Record<symbol, unknown>;
      if (!globals[marker]) {
        const original = fs.renameSync;
        globals[marker] = original;
        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
          const targets: string[] =
            ((globalThis as Record<string, unknown>).__kimiR5EioTaskIds as string[] | undefined) ??
            [];
          if (
            String(to).includes('publish-intents') &&
            targets.some((id) => String(to).endsWith(`/publish-intents/${id}.json`)) &&
            JSON.parse(String(fs.readFileSync(from, 'utf8'))).receipt
          ) {
            if (!persist) {
              (globalThis as Record<string, unknown>).__kimiR5EioTaskIds = [];
            }
            throw Object.assign(new Error('E2E cross-branch receipt EIO'), { code: 'EIO' });
          }
          return original(from, to);
        }) as typeof fs.renameSync;
      }
      (globalThis as Record<string, unknown>).__kimiR5EioTaskIds = params.persist
        ? [params.taskId]
        : [params.taskId];
    },
    { taskId, persist }
  );
}

async function clearReceiptEio(app: ElectronApplication) {
  await app.evaluate(() => {
    (globalThis as Record<string, unknown>).__kimiR5EioTaskIds = [];
  });
}

function findVaultNoteAbs(vaultDir: string, needle: string): string | null {
  if (!fs.existsSync(vaultDir)) return null;
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : entry.name.endsWith('.md') ? [full] : [];
    });
  return walk(vaultDir).find((file) => file.includes(needle)) ?? null;
}

test('Cross R5 Electron 1 (A×B): Vault 独占写成后回执失败，生成新私有稿仍可按原凭证恢复；换帧后拒绝恢复且保护原文件', async () => {
  test.setTimeout(58_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-r5-e2e-cross-1-'));
  const userDataDir = path.join(root, 'user-data');
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const seed = seedTask(userDataDir, 'task_cross_e2e_frame', '换帧恢复讲次');
  const llm = await startLoopbackLlm();
  let app: ElectronApplication | null = null;
  try {
    const firstLaunch = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: homeDir, STUDYDESK_NOW: CLOCK }
    });
    app = firstLaunch.app;
    const page = firstLaunch.page;
    await configureLoopbackLlm(page, llm.baseUrl);

    const draft1 = await page.evaluate((id) => window.studydesk.generateAiDraft!(id), seed.id);
    expect(draft1.ok).toBe(true);
    await injectReceiptEio(app, seed.id);
    const written = await page.evaluate(
      async ({ id, packId }) => {
        const preview = await window.studydesk.readAiDraft!(id);
        return window.studydesk.publishAiDraft!({
          taskId: id,
          expectedDraftHash: preview.draftHash!,
          expectedDraftId: preview.draftId!,
          expectedPackId: packId
        });
      },
      { id: seed.id, packId: seed.packId }
    );
    expect(written.ok).toBe(false);
    await clearReceiptEio(app);

    const noteAbs = findVaultNoteAbs(vaultDir, '换帧恢复讲次')!;
    expect(noteAbs).toBeTruthy();
    const bytesBefore = fs.readFileSync(noteAbs);
    const inoBefore = fs.statSync(noteAbs).ino;

    // Same material, only a newer private draft generated: original write still recoverable.
    const draft2 = await page.evaluate((id) => window.studydesk.generateAiDraft!(id), seed.id);
    expect(draft2.ok).toBe(true);
    expect(draft2.draftId).not.toBe(draft1.draftId);
    const recoverUnchangedMaterial = await page.evaluate(
      async ({ id, packId }) =>
        window.studydesk.publishAiDraft!({
          taskId: id,
          recoverPending: true,
          expectedPackId: packId
        }),
      { id: seed.id, packId: seed.packId }
    );
    expect(recoverUnchangedMaterial.ok, recoverUnchangedMaterial.error).toBe(true);

    // Case 2: second task whose Vault write loses receipt, then frame bytes replaced before recovery.
    const seedB = seedTask(userDataDir, 'task_cross_e2e_frame_b', '换帧后拒绝讲次', {
      course: '跨支集成第二课',
      courseUrl: 'https://example.test/cross-b'
    });
    await injectReceiptEio(app, seedB.id);
    const writtenB = await page.evaluate(
      async ({ id, packId }) => {
        await window.studydesk.generateAiDraft!(id);
        const preview = await window.studydesk.readAiDraft!(id);
        return window.studydesk.publishAiDraft!({
          taskId: id,
          expectedDraftHash: preview.draftHash!,
          expectedDraftId: preview.draftId!,
          expectedPackId: packId
        });
      },
      { id: seedB.id, packId: seedB.packId }
    );
    expect(writtenB.ok).toBe(false);
    await clearReceiptEio(app);
    const noteBAbs = findVaultNoteAbs(vaultDir, '换帧后拒绝讲次')!;
    const bytesB = fs.readFileSync(noteBAbs);
    const inoB = fs.statSync(noteBAbs).ino;

    // In-place same-size frame byte replacement: SQLite card metadata untouched.
    fs.writeFileSync(seedB.imageAbs, makePng(211));
    const recoverAfterFrameChange = await page.evaluate(
      async ({ id, packId }) =>
        window.studydesk.publishAiDraft!({
          taskId: id,
          recoverPending: true,
          expectedPackId: packId
        }),
      { id: seedB.id, packId: seedB.packId }
    );
    expect(recoverAfterFrameChange.ok).toBe(false);
    expect(recoverAfterFrameChange.conflict).toBe(true);
    expect(recoverAfterFrameChange.error).toContain('素材已更新');

    // Full Electron restart: same refusal, original bytes & inode intact, task not marked distilled.
    await app.close();
    app = null;
    const relaunch = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: homeDir, STUDYDESK_NOW: CLOCK }
    });
    app = relaunch.app;
    const afterRestart = await relaunch.page.evaluate(async (id) => {
      const r = await window.studydesk.publishAiDraft!({
        taskId: id,
        recoverPending: true
      });
      const tasks = await window.studydesk.listTasks();
      return {
        ok: r.ok,
        conflict: r.conflict,
        status: tasks.find((t) => t.id === id)?.status
      };
    }, seedB.id);
    expect(afterRestart).toMatchObject({ ok: false, conflict: true, status: 'ready_for_agent' });
    expect(fs.readFileSync(noteBAbs)).toEqual(bytesB);
    expect(fs.statSync(noteBAbs).ino).toBe(inoB);
    expect(fs.readFileSync(noteAbs)).toEqual(bytesBefore);
    expect(fs.statSync(noteAbs).ino).toBe(inoBefore);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cross R5 Electron 2 (A×B real SIGKILL): 流水线 Vault link 成功回执未落盘窗口真实 SIGKILL，重开后未换帧只补登记、换帧拒登并标待复核', async () => {
  test.setTimeout(58_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-r5-e2e-cross-2-'));
  const userDataDir = path.join(root, 'user-data');
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const seedA = seedTask(userDataDir, 'task_cross_sigkill_a', '强杀恢复A讲次');
  const seedB = seedTask(userDataDir, 'task_cross_sigkill_b', '强杀换帧B讲次', {
    course: '强杀换帧课程B',
    courseUrl: 'https://example.test/sigkill-b'
  });
  const llm = await startLoopbackLlm('# 强杀窗口恢复笔记\n\n- 崩溃一致性要点\n');
  let app: ElectronApplication | null = null;

  const launchClean = async () => {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: homeDir, STUDYDESK_NOW: CLOCK, NO_PROXY: '127.0.0.1,localhost' }
    });
    app = launched.app;
    launched.page.setDefaultTimeout(8_000);
    await configureLoopbackLlm(launched.page, llm.baseUrl);
    return launched;
  };

  const runAndKillAtLinkBeforeReceipt = async (taskId: string): Promise<string | null> => {
    const currentApp = app!;
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      currentApp.process().once('exit', (code, signal) => resolve({ code, signal }));
    });
    await currentApp.evaluate(() => {
      const proc = process as unknown as {
        mainModule?: {
          constructor: { _cache: Record<string, { exports: Record<string, unknown> }> };
        };
      };
      const cache = proc.mainModule!.constructor._cache;
      const journalKey = Object.keys(cache).find((k) =>
        k.endsWith('plugins/video-distill/vaultPublishJournal.js')
      );
      if (!journalKey) throw new Error('vaultPublishJournal not in require cache');
      const journal = cache[journalKey]!.exports as {
        writeVaultPublishReceipt: (...args: unknown[]) => unknown;
      };
      const orig = journal.writeVaultPublishReceipt;
      journal.writeVaultPublishReceipt = function (...args: unknown[]) {
        // Vault link(2) and afterLink have already completed; receipt is not yet written.
        process.kill(process.pid, 'SIGKILL');
        return orig.apply(this, args);
      };
    }, taskId);
    const runPromise = currentApp
      .windows()
      .find((w) => w.url().includes('index.html'))!
      .evaluate(
        async ({ taskId: tid }) =>
          window.studydesk.runPipeline({ pipelineId: 'pipeline-write-vault', taskId: tid }),
        { taskId }
      )
      .catch(() => null);
    const exitInfo = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('SIGKILL did not arrive within 20s')), 20_000)
      )
    ]);
    await runPromise.catch(() => undefined);
    app = null;
    expect(exitInfo.signal).toBe('SIGKILL');
    return exitInfo.signal;
  };

  try {
    await launchClean();
    const sigA = await runAndKillAtLinkBeforeReceipt(seedA.id);
    expect(sigA).toBe('SIGKILL');
    const noteAAbs = findVaultNoteAbs(vaultDir, '强杀恢复A讲次')!;
    expect(noteAAbs).toBeTruthy();
    const bytesA = fs.readFileSync(noteAAbs);
    const inoA = fs.statSync(noteAAbs).ino;
    expect(findVaultNoteAbs(vaultDir, '强杀换帧B讲次')).toBeNull();

    const afterA = await launchClean();
    const chatsBeforeA = llm.chats();
    const recoveredA = await afterA.page.evaluate(
      async ({ taskId, packId }) => {
        // Run pipeline write scheme for task: checkVaultRecovery must direct to original run retry.
        const catalog = await window.studydesk.listPipelines();
        const failedRun = catalog.runs.find((r) => r.taskId === taskId && r.status !== 'succeeded');
        const ret = failedRun
          ? await window.studydesk.retryPipelineRun(failedRun.id)
          : await window.studydesk.runPipeline({ pipelineId: 'pipeline-write-vault', taskId });
        return { ok: ret.ok, runStatus: ret.run?.status, packId };
      },
      { taskId: seedA.id, packId: seedA.packId }
    );
    expect(recoveredA.ok, JSON.stringify(recoveredA)).toBe(true);
    expect(llm.chats()).toBe(chatsBeforeA);
    expect(fs.readFileSync(noteAAbs)).toEqual(bytesA);
    expect(fs.statSync(noteAAbs).ino).toBe(inoA);
    const statusA = await afterA.page.evaluate(async (id) => {
      const list = await window.studydesk.listTasks();
      return list.find((t) => t.id === id)?.status;
    }, seedA.id);
    expect(statusA).toBe('distilled');

    // Task B: kill after link before receipt, then replace frame bytes BEFORE reopening.
    const sigB = await runAndKillAtLinkBeforeReceipt(seedB.id);
    expect(sigB).toBe('SIGKILL');
    const noteBAbs = findVaultNoteAbs(vaultDir, '强杀换帧B讲次')!;
    expect(noteBAbs).toBeTruthy();
    const bytesB = fs.readFileSync(noteBAbs);
    const inoB = fs.statSync(noteBAbs).ino;
    fs.writeFileSync(seedB.imageAbs, makePng(233));

    const afterB = await launchClean();
    const chatsBeforeB = llm.chats();
    const outcomeB = await afterB.page.evaluate(async (taskId) => {
      const catalog = await window.studydesk.listPipelines();
      const failedRun = catalog.runs.find((r) => r.taskId === taskId && r.status !== 'succeeded');
      const ret = failedRun
        ? await window.studydesk.retryPipelineRun(failedRun.id)
        : await window.studydesk.runPipeline({ pipelineId: 'pipeline-write-vault', taskId });
      const tasks = await window.studydesk.listTasks();
      const task = tasks.find((t) => t.id === taskId);
      return {
        ok: ret.ok,
        needsReview: ret.run?.needsReview,
        progressLabel: task?.progressLabel,
        status: task?.status
      };
    }, seedB.id);
    expect(outcomeB.ok).toBe(false);
    expect(outcomeB.needsReview).toBe(true);
    expect(outcomeB.progressLabel).toContain('待复核');
    expect(outcomeB.status).toBe('ready_for_agent');
    expect(llm.chats()).toBe(chatsBeforeB);
    expect(fs.readFileSync(noteBAbs)).toEqual(bytesB);
    expect(fs.statSync(noteBAbs).ino).toBe(inoB);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await llm.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Cross R5 Electron 3 (B×C): 非法 ASR 时间留缺口、设置写盘失败回滚原值，均不阻断原 Vault 独占写入的恢复', async () => {
  test.setTimeout(58_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-r5-e2e-cross-3-'));
  const userDataDir = path.join(root, 'user-data');
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });

  const videoPath = path.join(root, 'invalid-asr.mp4');
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=96x64:r=50',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=10',
      '-t',
      '10',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      videoPath
    ],
    { timeout: 12_000 }
  );

  let asrBody: Record<string, unknown> = {
    segments: [{ start: 'invalid-time', text: '非法时间句' }]
  };
  const asrServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(asrBody));
    });
  });
  await new Promise<void>((resolve) => asrServer.listen(0, '127.0.0.1', resolve));
  const asrBase = `http://127.0.0.1:${(asrServer.address() as AddressInfo).port}`;
  const llm = await startLoopbackLlm();

  let app: ElectronApplication | null = null;
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: homeDir, STUDYDESK_NOW: CLOCK }
    });
    app = launched.app;
    const page = launched.page;
    await configureLoopbackLlm(page, llm.baseUrl);
    await page.evaluate(
      async (baseUrl) =>
        window.studydesk.updateSettings({
          asr: {
            provider: 'openai-api',
            mode: 'realtime',
            openai: { enabled: true, baseUrl, model: 'loopback-ts' }
          }
        }),
      `${asrBase}/v1`
    );

    // 1) Real ffmpeg MP4 -> invalid ASR timestamps -> failed audio chunk gap in SQLite, no estimated text.
    const submitted = await page.evaluate(
      (filePath) =>
        window.studydesk.submitLocalVideo({
          filePath,
          title: '非法时间恢复课',
          course: '非法时间恢复课'
        }),
      videoPath
    );
    expect(submitted.ok).toBe(true);
    const asrTaskId = submitted.task!.id;
    await waitForSnapshot(
      app,
      (snap) => {
        const t = snap.state.tasks.find((item) => item.id === asrTaskId);
        return t?.status === 'ready_for_agent' && (t.failedAudioChunks ?? 0) >= 1;
      },
      { timeoutMs: 20_000 }
    ).catch(async () => {
      await page.evaluate((id) => window.studydesk.runOfflineAsr(id), asrTaskId);
    });
    const asrTaskSnap = (await snapshot(app)).state.tasks.find((t) => t.id === asrTaskId)!;
    expect(asrTaskSnap.segmentCount).toBe(0);
    expect(asrTaskSnap.failedAudioChunks).toBeGreaterThanOrEqual(1);

    // 2) Settings write failure rolls back to persisted value (56s) instead of applying failed candidate (33s).
    expect(
      await page.evaluate(() =>
        window.studydesk.updateSettings({
          distill: {
            defaultIntervalSeconds: 56,
            defaultDetectionMode: 'interval',
            defaultSensitivity: 'high'
          }
        })
      )
    ).toMatchObject({ ok: true, persisted: true });

    // Save a real task with already-linked Vault note and receipt EIO first (task X).
    const seedX = seedTask(userDataDir, 'task_cross_asr_settings_x', '共存恢复讲次X', {
      course: '共存恢复课程X',
      courseUrl: 'https://example.test/coexist-x'
    });
    const draftX = await page.evaluate((id) => window.studydesk.generateAiDraft!(id), seedX.id);
    expect(draftX.ok).toBe(true);
    await injectReceiptEio(app, seedX.id);
    const pubX = await page.evaluate(
      async ({ id, packId }) => {
        const preview = await window.studydesk.readAiDraft!(id);
        return window.studydesk.publishAiDraft!({
          taskId: id,
          expectedDraftHash: preview.draftHash!,
          expectedDraftId: preview.draftId!,
          expectedPackId: packId
        });
      },
      { id: seedX.id, packId: seedX.packId }
    );
    expect(pubX.ok).toBe(false);
    await clearReceiptEio(app);

    await app.evaluate((_electron, dir) => {
      const fs = process.mainModule!.require('node:fs') as {
        chmodSync: (p: string, mode: number) => void;
      };
      fs.chmodSync(dir, 0o500);
    }, userDataDir);
    let failedSave: Awaited<ReturnType<typeof window.studydesk.updateSettings>>;
    try {
      failedSave = await page.evaluate(() =>
        window.studydesk.updateSettings({
          distill: {
            defaultIntervalSeconds: 33,
            defaultDetectionMode: 'scene',
            defaultSensitivity: 'low'
          }
        })
      );
    } finally {
      await app!.evaluate((_electron, dir) => {
        const fs = process.mainModule!.require('node:fs') as {
          chmodSync: (p: string, mode: number) => void;
        };
        fs.chmodSync(dir, 0o700);
      }, userDataDir);
    }
    expect(failedSave.ok).toBe(false);
    expect(failedSave.persisted).toBe(false);
    expect(failedSave.settings?.distill.defaultIntervalSeconds).toBe(56);
    expect(failedSave.settings?.distill.defaultDetectionMode).toBe('interval');
    const afterFailedSave = await page.evaluate(() => window.studydesk.getSettings());
    expect(afterFailedSave.distill.defaultIntervalSeconds).toBe(56);
    expect(afterFailedSave.distill.defaultDetectionMode).toBe('interval');

    // 3) Invalid ASR retry on task A and manual invalid ASR retry attempt around task X's pending recovery:
    asrBody = { segments: [{ start: { seconds: 0.1 }, text: '非法对象时间句' }] };
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), asrTaskId);
    const asrTaskAfter = (await snapshot(app)).state.tasks.find((t) => t.id === asrTaskId)!;
    expect(asrTaskAfter.segmentCount).toBe(0);
    expect(asrTaskAfter.failedAudioChunks).toBeGreaterThanOrEqual(1);

    // Even if task X later experiences a failed status from an ASR attempt, recoverPending on its verified Vault write must succeed.
    const tasksStore = new TaskStore(path.join(userDataDir, 'store', 'studydesk.db'));
    tasksStore.init();
    tasksStore.updateTask({
      id: seedX.id,
      status: 'failed',
      error: '模拟离线 ASR 非法时间导致的失败状态'
    });
    tasksStore.close();

    const recoveredX = await page.evaluate(
      async (id) =>
        window.studydesk.publishAiDraft!({
          taskId: id,
          recoverPending: true
        }),
      seedX.id
    );
    expect(recoveredX.ok, recoveredX.error).toBe(true);
    expect(recoveredX.publishedToVault).toBe(true);
    const taskXStatus = await page.evaluate(async (id) => {
      const list = await window.studydesk.listTasks();
      return list.find((t) => t.id === id)?.status;
    }, seedX.id);
    expect(taskXStatus).toBe('ready_for_agent');

    // ASR task's Vault note must NOT exist and its transcript stays empty (no invalid text leaked).
    const vault = new NotesVault(vaultDir);
    expect(vault.findDistillNote(asrTaskId)).toBeNull();
    const store = new StudyStore(path.join(userDataDir, 'store'));
    expect(store.readCardWithMeta(`${asrTaskId}-card`)?.transcript ?? []).toEqual([]);
    store.close();
  } finally {
    if (app) await app.close().catch(() => undefined);
    await llm.close();
    await new Promise<void>((resolve) => asrServer.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
