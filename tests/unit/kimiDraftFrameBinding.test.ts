import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { AnnotationStore } from '../../src/core/annotationStore';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { defaultDraftsDir, readPrivateDraftPointer } from '../../src/plugins/video-distill/aiDraft';
import { DistillPipelineService } from '../../src/plugins/video-distill/pipelineService';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import type { AiDraftResult, DistillTask } from '../../src/shared/tasks';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';

const DAY = '2026-12-27';
const MARKDOWN = '# 帧绑定草稿\n\n- 稳定正文内容';
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    try {
      fs.chmodSync(root, 0o700);
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
});

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function pngBytes(color: number, size = 16): Buffer {
  const png = new PNG({ width: size, height: size });
  png.data.fill(color);
  return PNG.sync.write(png, { deflateLevel: 0 });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function createEnv(
  root: string,
  options: ConstructorParameters<typeof VideoDistillServiceImpl>[0] = {}
) {
  const vaultRoot = path.join(root, 'vault');
  const vault = new NotesVault(vaultRoot);
  vault.init();
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber: {
      name: 'fake-asr',
      detail: 'synthetic',
      transcribe: async () => ({
        ok: true,
        engine: 'fake',
        detail: 'synthetic',
        segments: [{ time: 0, text: 'hello' }]
      })
    },
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:1',
    log: () => {},
    safeRun: async (_id, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'local-whisper',
    ...options,
    generateAiDraft:
      options.generateAiDraft ??
      (async (task: DistillTask) => ({
        ok: true,
        taskId: task.id,
        draftMarkdown: MARKDOWN,
        model: 'synthetic-model',
        chars: MARKDOWN.length
      }))
  });
  service.setContext(ctx);
  const route = createVideoDistillRoutes(service, ctx);
  const server = http.createServer((req, res) => {
    void route(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await service.dispose().catch(() => undefined);
    tasks.close();
    annotations.close();
    store.close();
  };
  return { root, vault, vaultRoot, store, tasks, ctx, service, baseUrl, close };
}

type Env = Awaited<ReturnType<typeof createEnv>>;

function seedTask(env: Env, overrides: Record<string, unknown> = {}): DistillTask {
  const id = (overrides.id as string) ?? `task_${crypto.randomBytes(4).toString('hex')}`;
  const course = (overrides.course as string) ?? `课程-${id}`;
  const sourceUrl = (overrides.sourceUrl as string) ?? `http://127.0.0.1:9/lesson-${id}`;
  return env.tasks.createTask({
    id,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: `讲次-${id}`,
    lesson: `讲次-${id}`,
    subject: '数学',
    course,
    sourceUrl,
    day: DAY,
    packId: packIdFor(DAY, course, sourceUrl),
    frameCount: 1,
    segmentCount: 1,
    durationSeconds: 60,
    ...overrides
  } as Parameters<TaskStore['createTask']>[0]);
}

function addCard(env: Env, task: DistillTask, id: string, extra: Record<string, unknown> = {}) {
  return env.store.saveCard({
    id,
    day: task.day,
    created: `${DAY}T09:00:00+08:00`,
    source: 'webview',
    track: 'distill',
    course: task.course,
    courseUrl: task.sourceUrl,
    taskId: task.id,
    anchorSeconds: 0,
    png: pngBytes(70),
    width: 16,
    height: 16,
    transcript: [{ time: 0, text: '原始转写' }],
    durationSeconds: 60,
    ...extra
  } as Parameters<StudyStore['saveCard']>[0]);
}

function overwritePreservingMeta(filePath: string, bytes: Buffer): void {
  const before = fs.statSync(filePath);
  expect(bytes.length).toBe(before.size);
  fs.writeFileSync(filePath, bytes);
  fs.utimesSync(filePath, before.atimeMs / 1000, before.mtimeMs / 1000);
  const after = fs.statSync(filePath);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
}

function manualPublish(env: Env, task: DistillTask, draft: AiDraftResult) {
  return env.service.publishAiDraft({
    taskId: task.id,
    expectedDraftHash: draft.draftHash!,
    expectedDraftId: draft.draftId,
    expectedPackId: task.packId ?? null
  });
}

async function httpPublish(env: Env, taskId: string, draft: AiDraftResult) {
  const res = await fetch(
    `${env.baseUrl}/api/tasks/${encodeURIComponent(taskId)}/ai-draft/publish`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        expectedDraftHash: draft.draftHash,
        expectedDraftId: draft.draftId
      })
    }
  );
  return { status: res.status, body: (await res.json()) as AiDraftResult };
}

function pipelineEngine(env: Env) {
  return createMainPipelineEngine({
    getService: () => env.service,
    getTask: (id) => env.tasks.getTask(id),
    getSettings: () => ({
      ...DEFAULT_STUDYDESK_SETTINGS,
      llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'fake', apiKey: 'fake' }
    }),
    notesVault: env.vault,
    storeRoot: env.store.root,
    markDistilled: (id, packId, hash) => {
      const current = env.tasks.getTask(id);
      if (!current || current.packId !== packId) return { ok: false, error: 'pack mismatch' };
      const note = env.vault.findDistillNote(id);
      if (!note || !hash || !note.content.includes('稳定正文内容')) {
        return { ok: false, error: 'missing vault note' };
      }
      return {
        ok: true,
        task: env.tasks.updateTask({ id, status: 'distilled', progress: 100 })!
      };
    }
  });
}

describe('缺陷 1：草稿绑定实际图片字节', () => {
  it('同路径同尺寸同 mtime 换帧后：预览失效、手动/HTTP/流水线发布拒绝，重生成同正文新 draftId 落盘且旧 draftId 仍拒', async () => {
    const root = makeRoot('kimi-frame-replace-');
    let env = await createEnv(root);
    const task = seedTask(env);
    const card = addCard(env, task, 'card-main');
    let closed = false;
    try {
      const original = await env.service.generateAiDraft(task.id);
      expect(original.ok, original.error).toBe(true);
      const originalBytesOnDisk = fs.readFileSync(original.draftPath!, 'utf8');
      const cardsBefore = env.store.listAllWithMeta();

      overwritePreservingMeta(card.imagePath, pngBytes(199));
      expect(env.store.listAllWithMeta()).toEqual(cardsBefore);

      const preview = await env.service.readAiDraft(task.id);
      expect(preview.requiresConfirm).toBeFalsy();
      expect(preview.ok).toBe(false);

      const manual = await manualPublish(env, task, original);
      expect(manual.ok).toBe(false);
      expect(manual.staleDraft).toBe(true);
      const http = await httpPublish(env, task.id, original);
      expect(http.status).toBe(409);
      expect(http.body.ok).toBe(false);
      expect(env.vault.listNotes()).toHaveLength(0);

      // Reopen both service and SQLite connections on the same store root.
      await env.close();
      closed = true;
      env = await createEnv(root);
      closed = false;
      expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await manualPublish(env, task, original)).ok).toBe(false);
      expect((await httpPublish(env, task.id, original)).status).toBe(409);
      expect(env.vault.listNotes()).toHaveLength(0);

      // Same text regeneration binds to the new frame bytes and yields a fresh draftId.
      const regenerated = await env.service.generateAiDraft(task.id);
      expect(regenerated.ok, regenerated.error).toBe(true);
      expect(regenerated.draftHash).toBe(original.draftHash);
      expect(regenerated.draftId).not.toBe(original.draftId);
      expect((await manualPublish(env, task, original)).ok).toBe(false);
      expect((await httpPublish(env, task.id, original)).status).toBe(409);
      const published = await manualPublish(env, task, regenerated);
      expect(published.ok, published.error).toBe(true);
      expect(env.vault.listNotes()).toHaveLength(1);
      expect(fs.readFileSync(original.draftPath!, 'utf8')).toBe(originalBytesOnDisk);
      expect(fs.readFileSync(original.draftPath!, 'utf8')).toContain('稳定正文内容');
    } finally {
      if (!closed) await env.close();
    }
  });

  it('同字节重存（同路径、不同 inode/mtime、相同内容）不改变草稿确认资格', async () => {
    const env = await createEnv(makeRoot('kimi-frame-resave-'));
    const task = seedTask(env);
    const card = addCard(env, task, 'card-resave');
    try {
      const draft = await env.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      const bytes = fs.readFileSync(card.imagePath);
      const tmpPath = path.join(path.dirname(card.imagePath), 'replacement-tmp.png');
      fs.writeFileSync(tmpPath, bytes);
      fs.renameSync(tmpPath, card.imagePath);
      fs.utimesSync(
        card.imagePath,
        new Date('2020-01-01T00:00:00Z'),
        new Date('2020-01-01T00:00:00Z')
      );
      expect((await env.service.readAiDraft(task.id)).ok).toBe(true);
      const published = await manualPublish(env, task, draft);
      expect(published.ok, published.error).toBe(true);
      expect(published.publishedToVault).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('缺图、0 权限不可读文件、目录冒充文件：生成前拒绝（不调模型），已生成草稿预览与发布全部失效', async () => {
    const generate = vi.fn(async (task: DistillTask) => ({
      ok: true,
      taskId: task.id,
      draftMarkdown: MARKDOWN,
      model: 'synthetic-model'
    }));
    const env = await createEnv(makeRoot('kimi-frame-missing-'), { generateAiDraft: generate });
    const task = seedTask(env);
    const card = addCard(env, task, 'card-missing');
    try {
      const draft = await env.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);

      fs.unlinkSync(card.imagePath);
      expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await manualPublish(env, task, draft)).ok).toBe(false);
      expect((await httpPublish(env, task.id, draft)).status).toBe(409);
      expect((await env.service.generateAiDraft(task.id)).ok).toBe(false);
      expect(generate).toHaveBeenCalledTimes(1);

      fs.writeFileSync(card.imagePath, pngBytes(70), { mode: 0o600 });
      expect((await env.service.readAiDraft(task.id)).ok).toBe(true);
      fs.chmodSync(card.imagePath, 0);
      try {
        expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
        expect((await manualPublish(env, task, draft)).ok).toBe(false);
        expect((await env.service.generateAiDraft(task.id)).ok).toBe(false);
        expect(generate).toHaveBeenCalledTimes(1);
      } finally {
        fs.chmodSync(card.imagePath, 0o600);
      }

      fs.unlinkSync(card.imagePath);
      fs.mkdirSync(card.imagePath);
      expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await env.service.generateAiDraft(task.id)).ok).toBe(false);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(env.vault.listNotes()).toHaveLength(0);
    } finally {
      try {
        fs.chmodSync(card.imagePath, 0o700);
      } catch {
        // ignore
      }
      await env.close();
    }
  });

  it('纯音频/无图卡（audioOnly=true、hasImage=false、无 PNG 文件）不被当作缺图，可正常生成与发布', async () => {
    const env = await createEnv(makeRoot('kimi-audio-only-'));
    const task = seedTask(env, { frameCount: 0, audioChunkCount: 1 });
    try {
      const card = addCard(env, task, 'audio-card', {
        audioOnly: true,
        hasImage: false,
        audio: env.store.writeAudio(DAY, 'audio-card', Buffer.from('RIFF....WAVE'), 'wav')
      });
      fs.unlinkSync(card.imagePath);
      const draft = await env.service.generateAiDraft(task.id);
      expect(draft.ok, draft.error).toBe(true);
      expect((await manualPublish(env, task, draft)).ok).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('路径逃逸图片拒绝读取且不触碰素材目录外的文件', async () => {
    const root = makeRoot('kimi-frame-escape-');
    const secretAbs = path.join(root, 'secret-outside-assets.png');
    fs.writeFileSync(secretAbs, pngBytes(12));
    const env = await createEnv(root);
    const task = seedTask(env);
    addCard(env, task, 'card-escape');
    try {
      const db = (
        env.store as unknown as {
          database: () => { prepare: (sql: string) => { run: (...v: string[]) => unknown } };
        }
      ).database();
      db.prepare('UPDATE cards SET image = ? WHERE id = ?').run(
        '../secret-outside-assets.png',
        'card-escape'
      );
      const spy = vi.spyOn(fs.promises, 'open');
      try {
        const res = await env.service.generateAiDraft(task.id);
        expect(res.ok).toBe(false);
        for (const call of spy.mock.calls) {
          expect(path.resolve(String(call[0]))).not.toBe(path.resolve(secretAbs));
        }
      } finally {
        spy.mockRestore();
      }
      expect((await env.service.generateAiDraft(task.id)).ok).toBe(false);
    } finally {
      await env.close();
    }
  });

  it('生成模型运行期间换帧：迟到结果被丢弃、不推进指针；其他任务并行生成不受影响', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    let calls = 0;
    const env = await createEnv(makeRoot('kimi-frame-midgen-'), {
      generateAiDraft: async (task: DistillTask) => {
        calls += 1;
        if (calls === 1) {
          started.resolve();
          await gate.promise;
        }
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'm' };
      }
    });
    const taskA = seedTask(env, { id: 'task-A' });
    const taskB = seedTask(env, { id: 'task-B' });
    const cardA = addCard(env, taskA, 'card-A');
    addCard(env, taskB, 'card-B');
    try {
      const pendingA = env.service.generateAiDraft(taskA.id);
      await started.promise;
      overwritePreservingMeta(cardA.imagePath, pngBytes(201));

      // Unrelated task B generates and patches pack concurrently without interference.
      const bDraft = await env.service.generateAiDraft(taskB.id);
      expect(bDraft.ok).toBe(true);
      const bUpdated = env.tasks.updateTask({ id: taskB.id, packId: 'pack-b-new' });
      expect(bUpdated?.packId).toBe('pack-b-new');

      gate.resolve();
      const resultA = await pendingA;
      expect(resultA.ok).toBe(false);
      expect(resultA.error).toContain('素材');
      expect(readPrivateDraftPointer(defaultDraftsDir(env.store.root), taskA.id)).toBeNull();
      expect(env.tasks.getTask(taskA.id)?.aiDraftPath ?? null).toBeNull();
      expect(env.vault.listNotes()).toHaveLength(0);
    } finally {
      gate.resolve();
      await env.close();
    }
  });

  it('同图多卡单次校验只读一次文件；同 pack 不同任务共享帧各自失效、无关任务不误伤', async () => {
    const env = await createEnv(makeRoot('kimi-frame-shared-'));
    const sibling = seedTask(env, { id: 'sibling' });
    const task = seedTask(env, {
      id: 'owner',
      packId: sibling.packId,
      course: sibling.course,
      sourceUrl: sibling.sourceUrl
    });
    const unrelated = seedTask(env, { id: 'unrelated' });
    const shared = addCard(env, sibling, 'shared-card');
    addCard(env, task, 'owner-card', { sharedImageRel: shared.card.image });
    const otherCard = addCard(env, unrelated, 'unrelated-card');
    try {
      expect(task.packId).toBe(sibling.packId);
      const openSpy = vi.spyOn(fs.promises, 'open');
      const ownerDraft = await env.service.generateAiDraft(task.id);
      expect(ownerDraft.ok).toBe(true);
      const siblingDraft = await env.service.generateAiDraft(sibling.id);
      expect(siblingDraft.ok).toBe(true);
      const unrelatedDraft = await env.service.generateAiDraft(unrelated.id);
      expect(unrelatedDraft.ok).toBe(true);

      openSpy.mockClear();
      expect((await env.service.readAiDraft(task.id)).ok).toBe(true);
      const sharedReal = fs.realpathSync(shared.imagePath);
      const opensForShared = openSpy.mock.calls.filter(([file]) => {
        try {
          return fs.realpathSync(String(file)) === sharedReal;
        } catch {
          return false;
        }
      });
      expect(opensForShared).toHaveLength(1);
      openSpy.mockRestore();

      fs.unlinkSync(otherCard.imagePath);
      expect((await env.service.readAiDraft(unrelated.id)).ok).toBe(false);
      expect((await env.service.readAiDraft(task.id)).ok).toBe(true);

      overwritePreservingMeta(shared.imagePath, pngBytes(210));
      expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await env.service.readAiDraft(sibling.id)).ok).toBe(false);
      expect((await manualPublish(env, task, ownerDraft)).ok).toBe(false);
      expect((await manualPublish(env, sibling, siblingDraft)).ok).toBe(false);
      expect((await manualPublish(env, unrelated, unrelatedDraft)).ok).toBe(false);
    } finally {
      await env.close();
    }
  });

  it('流水线 write_vault 前换帧：旧 draftId 的流水线 retry 拒绝写入；修复后全新运行可落盘', async () => {
    const root = makeRoot('kimi-frame-pipeline-');
    const env = await createEnv(root);
    const task = seedTask(env);
    const card = addCard(env, task, 'card-pipeline');
    const storePath = path.join(root, 'pipelines.json');
    const engine = pipelineEngine(env);
    const first = new DistillPipelineService({
      storePath,
      engine: {
        ...engine,
        publishAiDraft: async () => ({
          ok: false,
          taskId: task.id,
          error: 'injected interruption before Vault write'
        })
      }
    });
    try {
      const started = await first.startRun({
        pipelineId: 'pipeline-write-vault',
        taskId: task.id
      });
      expect(started.ok).toBe(false);
      expect(started.run?.status).toBe('failed');
      const boundDraftId = started.run?.stepRuns.find((s) => s.kind === 'ai_draft')?.draftId;
      expect(boundDraftId).toBeTruthy();
      first.dispose();

      overwritePreservingMeta(card.imagePath, pngBytes(222));
      const reopened = new DistillPipelineService({ storePath, engine });
      try {
        const retry = await reopened.retryRun(started.run!.id);
        expect(retry.ok).toBe(false);
        expect(env.vault.findDistillNote(task.id)).toBeNull();
        expect(env.tasks.getTask(task.id)?.status).toBe('ready_for_agent');

        // Same text can be regenerated into a new draftId and published by a new run.
        const freshRun = await reopened.startRun({
          pipelineId: 'pipeline-write-vault',
          taskId: task.id
        });
        expect(freshRun.ok, freshRun.error).toBe(true);
        expect(env.vault.findDistillNote(task.id)?.content).toContain('稳定正文内容');
        expect(env.tasks.getTask(task.id)?.status).toBe('distilled');
      } finally {
        reopened.dispose();
      }
    } finally {
      first.dispose();
      await env.close();
    }
  });

  it('22 分钟样本（约 160 张 400KB 帧 + 24MB 大图 + 300+ 转写）异步哈希开销与事件循环停顿有界', async () => {
    const env = await createEnv(makeRoot('kimi-frame-22min-'));
    const task = seedTask(env, { durationSeconds: 1320, frameCount: 160, segmentCount: 300 });
    const imageAbsPaths: string[] = [];
    try {
      for (let i = 0; i < 160; i += 1) {
        const id = `f-${i}`;
        const block = crypto.randomBytes(64 * 1024);
        const chunks: Buffer[] = [];
        for (let k = 0; k < 6; k += 1) chunks.push(block);
        const card = addCard(env, task, id, {
          anchorSeconds: Math.floor(i * 8.25),
          png: Buffer.concat(chunks),
          audio: undefined
        });
        imageAbsPaths.push(card.imagePath);
      }
      // One 24 MB uncompressed high-res frame exercises large-image streaming.
      const big = addCard(env, task, 'f-big', {
        anchorSeconds: 1310,
        png: crypto.randomBytes(24 * 1024 * 1024),
        width: 3840,
        height: 2160
      });
      imageAbsPaths.push(big.imagePath);

      // Seed 300+ transcript segments on cards so ledger matches a real 22 min lesson.
      for (let i = 0; i < 66; i += 1) {
        const card = env.store.readCard(DAY, `f-${i}`)!;
        env.store.setTranscript(
          DAY,
          card.id,
          Array.from({ length: 5 }, (_, j) => ({
            time: i * 20 + j,
            text: `第 ${i} 段转写 ${j} 教师讲解栈与队列的性质和边界条件`
          })),
          card.audio
        );
      }
      env.tasks.updateTask({
        id: task.id,
        segmentCount: 330,
        frameCount: 161,
        audioChunkCount: 66
      });

      let maxLagMs = 0;
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        maxLagMs = Math.max(maxLagMs, now - lastTick);
        lastTick = now;
      }, 5);

      const t0 = performance.now();
      const draft = await env.service.generateAiDraft(task.id);
      const genMs = performance.now() - t0;
      expect(draft.ok, draft.error).toBe(true);

      const t1 = performance.now();
      const preview = await env.service.readAiDraft(task.id);
      const previewMs = performance.now() - t1;
      clearInterval(timer);

      expect(preview.ok).toBe(true);
      expect(preview.requiresConfirm).toBe(true);
      // Baseline budget on local SSD: single read verification < 1.5s, event-loop stall < 120ms.
      expect(previewMs).toBeLessThan(1500);
      expect(maxLagMs).toBeLessThan(120);
      const totalBytes = imageAbsPaths.reduce((s, p) => s + fs.statSync(p).size, 0);
      console.log(
        `[22min-overhead] images=${imageAbsPaths.length} MiB=${(totalBytes / 1024 / 1024).toFixed(1)} generateMs=${genMs.toFixed(1)} previewMs=${previewMs.toFixed(1)} maxEventLoopLagMs=${maxLagMs.toFixed(1)}`
      );
    } finally {
      await env.close();
    }
  });
});
