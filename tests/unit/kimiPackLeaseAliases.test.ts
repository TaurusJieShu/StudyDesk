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
import { readPrivateDraftPointer } from '../../src/plugins/video-distill/aiDraft';
import { DistillPipelineService } from '../../src/plugins/video-distill/pipelineService';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  acquireTaskOperationLease,
  releaseTaskOperationLease,
  runWithTaskOperationLease
} from '../../src/plugins/video-distill/taskOperationLease';
import { createVideoDistillPlugin } from '../../src/plugins/video-distill';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import type { DistillTask } from '../../src/shared/tasks';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-kimi-lease-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

const requireMcp = async () => {
  const mcp = (await import('../../scripts/notes-mcp-server.mjs')) as unknown as {
    createNoteTools: (opts: { apiUrl: string; token: string }) => unknown;
    handleRequest: (
      msg: unknown,
      tools: unknown
    ) => Promise<{ result: { isError?: boolean; structuredContent?: Record<string, unknown> } }>;
  };
  return mcp;
};

const DAY = '2026-12-27';
const MARKDOWN = '# 互斥测试草稿\n\n- 要点 A';
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function tinyPng(color = 80): Buffer {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(color);
  return PNG.sync.write(png, { deflateLevel: 0 });
}

async function createHarness(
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
        segments: [{ time: 0.1, text: '转写测试' }]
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
        model: 'synthetic',
        chars: MARKDOWN.length
      }))
  });
  service.setContext(ctx);
  routes.registerRoute('video-distill', createVideoDistillRoutes(service, ctx));
  const server = http.createServer((req, res) => {
    void routes
      .list()
      .reduce<Promise<boolean>>(
        (chain, entry) =>
          chain.then((handled) =>
            handled
              ? true
              : Promise.resolve(
                  entry.handler(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'))
                )
          ),
        Promise.resolve(false)
      )
      .then(() => {
        if (!res.writableEnded) res.end();
      });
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
  return { root, vault, vaultRoot, store, tasks, ctx, routes, events, service, baseUrl, close };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

function seedTask(h: Harness, overrides: Record<string, unknown> = {}): DistillTask {
  const id = (overrides.id as string) ?? `t_${crypto.randomBytes(4).toString('hex')}`;
  const course = (overrides.course as string) ?? `课程-${id}`;
  const sourceUrl = (overrides.sourceUrl as string) ?? `http://127.0.0.1:9/${id}`;
  return h.tasks.createTask({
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
    durationSeconds: 120,
    ...overrides
  } as Parameters<TaskStore['createTask']>[0]);
}

function saveVisualCard(h: Harness, task: DistillTask, id: string, anchorSeconds = 0) {
  return h.store.saveCard({
    id,
    day: task.day,
    created: `${DAY}T09:00:00+08:00`,
    source: 'webview',
    track: 'distill',
    course: task.course,
    courseUrl: task.sourceUrl,
    taskId: task.id,
    anchorSeconds,
    png: tinyPng(70),
    width: 8,
    height: 8,
    transcript: [{ time: anchorSeconds, text: '原句' }]
  });
}

async function patchUrl(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(5_000),
    body: JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function deleteUrl(url: string) {
  const res = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(5_000) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('缺陷 5：解析真实 taskId 后统一任务租约/互斥', () => {
  it('PATCH :taskId / :packId 别名 / by-pack/:packId 与 DELETE 别名在租约期间对关键修改返回 409 且无写库/事件/取消副作用', async () => {
    const draftStarted = deferred<void>();
    const draftGate = deferred<void>();
    const h = await createHarness(makeRoot('kimi-alias-patch-'), {
      generateAiDraft: async (task) => {
        draftStarted.resolve();
        await draftGate.promise;
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'synthetic' };
      }
    });
    const packId = packIdFor(DAY, '别名课程', 'http://127.0.0.1:9/alias-lesson');
    const task = seedTask(h, { id: 'leased-task-1', packId, course: '别名课程' });
    const unrelated = seedTask(h, { id: 'unrelated-task', packId: 'pack-unrelated' });
    const changed = vi.fn();
    const unsub = h.events.on('tasks:changed', changed);
    const cancelSpy = vi.spyOn(h.service, 'cancelTask');
    try {
      const pending = h.service.generateAiDraft(task.id);
      await draftStarted.promise;
      const before = h.tasks.getTask(task.id);
      changed.mockClear();

      const protectedPatches = [
        { packId: 'pack-b' },
        { packId: null },
        { status: 'distilled' },
        { packId: 'pack-b', progressLabel: 'combined' },
        { status: 'cancelled', packId: 'pack-b' },
        { frameCount: 99 },
        { segmentCount: 0 }
      ];
      for (const target of [task.id, task.packId!, `by-pack/${task.packId}`]) {
        for (const patch of protectedPatches) {
          const r = await patchUrl(`${h.baseUrl}/api/tasks/${target}`, patch);
          expect(r.status, `${target} ${JSON.stringify(patch)}`).toBe(409);
        }
        const d = await deleteUrl(`${h.baseUrl}/api/tasks/${target}`);
        expect(d.status, `DELETE ${target}`).toBe(409);
      }
      // Direct IPC-style guard also blocks pointer / generation overwrite while leased.
      const { guardTaskMutationWhileLeased } =
        await import('../../src/plugins/video-distill/taskOperationLease');
      expect(
        guardTaskMutationWhileLeased({
          taskId: task.id,
          action: 'update',
          patch: { aiDraftPath: '/tmp/forged.md' }
        })
      ).toBeTruthy();
      expect(
        guardTaskMutationWhileLeased({
          taskId: task.id,
          action: 'update',
          patch: { draftGenerationSeq: 999 }
        })
      ).toBeTruthy();

      expect(h.tasks.getTask(task.id)).toEqual(before);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();

      // Lease-free operations (unrelated task, harmless label update) keep working.
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/${unrelated.id}`, { packId: 'pack-u2' })).status
      ).toBe(200);
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/${task.id}`, { progressLabel: '普通进度文案' }))
          .status
      ).toBe(200);

      draftGate.resolve();
      const draft = await pending;
      expect(draft.ok).toBe(true);
      expect(h.tasks.getTask(task.id)?.packId).toBe(packId);

      // Ambiguity is checked BEFORE lease: 409 with candidates, no mutation.
      const samePackOther = seedTask(h, { id: 'same-pack-ready', packId });
      expect(samePackOther.packId).toBe(task.packId);
      const ambiguous = await patchUrl(`${h.baseUrl}/api/tasks/${task.packId}`, {
        progressLabel: 'should-not-resolve'
      });
      expect(ambiguous.status).toBe(409);
      expect(h.tasks.getTask(task.id)?.progressLabel).toBe('普通进度文案');
      h.tasks.updateTask({ id: samePackOther.id, status: 'distilled' });
      // Note: status distilled directly only for un-leased sibling to restore unique ready task.

      // Lease released: packId updates succeed now via all three aliases.
      expect(
        (
          await patchUrl(`${h.baseUrl}/api/tasks/${task.packId}`, {
            packId: 'pack-after-release-1'
          })
        ).status
      ).toBe(200);
      const currentPackAfterFirst = h.tasks.getTask(task.id)!.packId!;
      expect(
        (
          await patchUrl(`${h.baseUrl}/api/tasks/by-pack/${currentPackAfterFirst}`, {
            packId: 'pack-after-release-2'
          })
        ).status
      ).toBe(200);
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/${task.id}`, { packId: 'pack-after-release-3' }))
          .status
      ).toBe(200);
      expect(h.tasks.getTask(task.id)?.packId).toBe('pack-after-release-3');
    } finally {
      draftGate.resolve();
      unsub();
      await h.close();
    }
  });

  it('租约异常释放；任务未找到或别名歧义在锁预检前返回正确状态', async () => {
    const h = await createHarness(makeRoot('kimi-lease-release-'), {
      generateAiDraft: async () => {
        throw new Error('synthetic model explosion');
      }
    });
    const task = seedTask(h, { id: 'thrower', packId: 'pack-throw' });
    try {
      const r = await h.service.generateAiDraft(task.id);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('synthetic model explosion');
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/${task.id}`, { packId: 'pack-after-throw' })).status
      ).toBe(200);
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/does-not-exist`, { packId: 'x' })).status
      ).toBe(404);
      expect(
        (await patchUrl(`${h.baseUrl}/api/tasks/by-pack/does-not-exist`, { packId: 'x' })).status
      ).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('流水线持有租约时：手动 generateAiDraft、runOfflineAsr、publishAiDraft、startGapBackfill 与 HTTP 别名入口交叉互斥且其他任务并行', async () => {
    const llmStarted = deferred<void>();
    const llmGate = deferred<void>();
    const h = await createHarness(makeRoot('kimi-pipeline-overlap-'), {
      generateAiDraft: async (task) => {
        if (task.id === 'pipe-task') {
          llmStarted.resolve();
          await llmGate.promise;
        }
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'synthetic' };
      }
    });
    const packId = packIdFor(DAY, '流水线课程', 'http://127.0.0.1:9/pipe');
    const task = seedTask(h, { id: 'pipe-task', packId, course: '流水线课程', lesson: '流水线课' });
    const other = seedTask(h, { id: 'parallel-task', packId: 'pack-parallel' });
    saveVisualCard(h, task, 'pipe-card');
    saveVisualCard(h, other, 'parallel-card');
    const engine = createMainPipelineEngine({
      getService: () => h.service,
      getTask: (id) => h.tasks.getTask(id),
      getSettings: () => ({
        ...DEFAULT_STUDYDESK_SETTINGS,
        llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'fake', apiKey: 'fake' }
      }),
      notesVault: h.vault,
      storeRoot: h.store.root,
      markDistilled: (id) => ({
        ok: true,
        task: h.tasks.updateTask({ id, status: 'distilled', progress: 100 })!
      })
    });
    const pipeline = new DistillPipelineService({
      storePath: path.join(h.root, 'pipelines.json'),
      engine
    });
    try {
      const running = pipeline.startRun({
        pipelineId: 'pipeline-private-draft',
        taskId: task.id
      });
      await llmStarted.promise;

      expect((await h.service.generateAiDraft(task.id)).ok).toBe(false);
      expect((await h.service.runOfflineAsr(task.id)).ok).toBe(false);
      expect(
        (await h.service.publishAiDraft({ taskId: task.id, expectedDraftHash: 'a'.repeat(64) })).ok
      ).toBe(false);
      expect(
        (
          await h.service.startGapBackfill({
            taskId: task.id,
            gapStartSeconds: 10,
            gapEndSeconds: 20,
            captureFrame: async () => null
          })
        ).ok
      ).toBe(false);

      expect(
        (await pipeline.startRun({ pipelineId: 'pipeline-private-draft', taskId: task.id })).ok
      ).toBe(false);
      const otherRun = await pipeline.startRun({
        pipelineId: 'pipeline-private-draft',
        taskId: other.id
      });
      expect(otherRun.ok, otherRun.error).toBe(true);

      for (const target of [task.id, task.packId!, `by-pack/${task.packId}`]) {
        expect(
          (await patchUrl(`${h.baseUrl}/api/tasks/${target}`, { packId: 'pack-hijack' })).status
        ).toBe(409);
        expect(
          (await patchUrl(`${h.baseUrl}/api/tasks/${target}`, { status: 'distilled' })).status
        ).toBe(409);
      }

      const genHttp = await fetch(
        `${h.baseUrl}/api/tasks/${encodeURIComponent(task.id)}/ai-draft`,
        { method: 'POST', signal: AbortSignal.timeout(5_000) }
      );
      expect(genHttp.status).toBe(422);
      const asrHttp = await fetch(
        `${h.baseUrl}/api/tasks/${encodeURIComponent(task.id)}/offline-asr`,
        { method: 'POST', signal: AbortSignal.timeout(5_000) }
      );
      expect(asrHttp.status).toBe(422);

      llmGate.resolve();
      const result = await running;
      expect(result.ok, result.error).toBe(true);
      expect(h.tasks.getTask(task.id)?.packId).toBe(packId);
    } finally {
      llmGate.resolve();
      pipeline.dispose();
      await h.close();
    }
  });

  it('素材更新入口（手动加帧 handler、手动速记入池、扩展入池写库）在租约期间拒绝改动目标素材且不越界其他任务', async () => {
    const { handleTasksAddFrame } = await import('../../src/main/main');
    const llmStarted = deferred<void>();
    const llmGate = deferred<void>();
    const h = await createHarness(makeRoot('kimi-material-guard-'), {
      generateAiDraft: async (task) => {
        llmStarted.resolve();
        await llmGate.promise;
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'synthetic' };
      }
    });
    const task = seedTask(h, {
      id: 'material-task',
      kind: 'web_distill',
      source: 'extension',
      sessionId: 'sess-mat-task'
    });
    const other = seedTask(h, { id: 'material-other' });
    const card = saveVisualCard(h, task, 'material-card-0');
    saveVisualCard(h, other, 'other-card-0');
    try {
      const pending = h.service.generateAiDraft(task.id);
      await llmStarted.promise;
      const taskCardsBefore = h.store.listAllWithMeta().filter((c) => c.taskId === task.id);

      const dataUrl = `data:image/png;base64,${tinyPng(200).toString('base64')}`;
      const addRes = handleTasksAddFrame(
        { store: h.store, tasks: h.tasks },
        { taskId: task.id, dataUrl, anchorSeconds: 12 }
      );
      expect(addRes.ok).toBe(false);
      expect(addRes.error).toBeTruthy();

      const promoted = h.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-mat-task',
        cardIds: [card.card.id]
      } as Parameters<VideoDistillServiceImpl['promoteManualSession']>[0]);
      expect(promoted.ok).toBe(false);
      expect(promoted.error).toBeTruthy();

      const otherAdd = handleTasksAddFrame(
        { store: h.store, tasks: h.tasks },
        { taskId: other.id, dataUrl, anchorSeconds: 15 }
      );
      expect(otherAdd.ok).toBe(true);

      llmGate.resolve();
      expect((await pending).ok).toBe(true);
      expect(h.store.listAllWithMeta().filter((c) => c.taskId === task.id)).toHaveLength(
        taskCardsBefore.length
      );
      expect(h.tasks.getTask(task.id)?.frameCount).toBe(task.frameCount);
    } finally {
      llmGate.resolve();
      await h.close();
    }
  });

  it('HTTP 集成（receiver 插件路由与兜底 + 真实 MCP 工具经 HTTP）在生成租约期间拒绝换绑/标记完成/write_note', async () => {
    const { createReceiver } = await import('../../src/main/receiver');
    const { createNotesApi } = await import('../../src/entities/notes/notesApi');
    const { createNoteTools, handleRequest } = await requireMcp();
    const draftStarted = deferred<void>();
    const draftGate = deferred<void>();
    const h = await createHarness(makeRoot('kimi-mcp-overlap-'), {
      generateAiDraft: async (task) => {
        draftStarted.resolve();
        await draftGate.promise;
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'synthetic' };
      }
    });
    const token = '{{SECRET_iu3zrwzc}}';
    const notesApi = createNotesApi({
      store: h.store,
      vaultRoot: h.vault.root,
      defaultDay: () => DAY,
      exportRoot: path.join(h.root, 'exports'),
      apiBase: () => 'http://127.0.0.1:1',
      getTask: (id: string) => h.tasks.getTask(id)
    });
    const receiver = await createReceiver({
      token,
      port: 0,
      tasks: h.tasks,
      notesVault: h.vault,
      notes: notesApi,
      routes: h.routes,
      onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
    });
    const task = seedTask(h, { id: 'mcp-lease-task' });
    saveVisualCard(h, task, 'mcp-card');
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    try {
      const pendingDraft = h.service.generateAiDraft(task.id);
      await draftStarted.promise;

      const r1 = await fetch(`${receiver.url}/api/tasks/by-pack/${task.packId}`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ packId: 'pack-mcp-hijack' })
      });
      expect(r1.status).toBe(409);
      const r2 = await fetch(`${receiver.url}/api/tasks/${task.packId}`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ packId: 'pack-mcp-hijack' })
      });
      expect(r2.status).toBe(409);

      const hNoRoutes = await createHarness(makeRoot('kimi-receiver-fallback-'));
      const task2 = seedTask(hNoRoutes, { id: 'fallback-task', packId: task.packId });
      const receiver2 = await createReceiver({
        token,
        port: 0,
        tasks: hNoRoutes.tasks,
        notesVault: hNoRoutes.vault,
        onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
      });
      try {
        const lease = acquireTaskOperationLease(
          'video-distill-task',
          task2.id,
          'test-lease',
          'draft'
        );
        expect(lease.ok).toBe(true);
        const rPack = await fetch(
          `${receiver2.url}/api/tasks/${encodeURIComponent(task2.packId!)}`,
          {
            method: 'PATCH',
            headers: auth,
            body: JSON.stringify({ packId: 'pack-fallback-hijack' })
          }
        );
        expect(rPack.status).toBe(409);
        const rByPack = await fetch(`${receiver2.url}/api/tasks/by-pack/${task2.packId}`, {
          method: 'PATCH',
          headers: auth,
          body: JSON.stringify({ packId: 'pack-fallback-hijack' })
        });
        expect(rByPack.status).toBe(409);
        const rDelete = await fetch(`${receiver2.url}/api/tasks/${task2.packId}`, {
          method: 'DELETE',
          headers: auth
        });
        expect(rDelete.status).toBe(409);
        if (lease.ok) releaseTaskOperationLease(lease.lease);
      } finally {
        await receiver2.close();
        await hNoRoutes.close();
      }

      const tools = createNoteTools({ apiUrl: receiver.url, token });
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await handleRequest(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          tools
        );
        return res.result;
      };
      const mcpWrite = await call('write_note', {
        taskId: task.id,
        packId: task.packId,
        subject: task.subject,
        course: task.course,
        lesson: task.lesson,
        body: 'MCP 试图并发写入的笔记正文内容'
      });
      expect(mcpWrite.isError).toBe(true);
      const mcpMarkByPack = await call('mark_task_distilled', { packId: task.packId });
      expect(mcpMarkByPack.isError).toBe(true);
      const mcpMarkById = await call('mark_task_distilled', {
        taskId: task.id,
        packId: task.packId
      });
      expect(mcpMarkById.isError).toBe(true);

      draftGate.resolve();
      await pendingDraft;
      expect(h.tasks.getTask(task.id)?.status).not.toBe('distilled');
      expect(h.vault.findDistillNote(task.id)).toBeNull();
      expect(h.tasks.getTask(task.id)?.packId).toBe(task.packId);
    } finally {
      draftGate.resolve();
      await receiver.close();
      await h.close();
    }
  });

  it('租约期间通过 taskId / packId / by-pack 别名取消任务均返回成功、推进代次，且迟到草稿与流水线发布均不写库/不写 Vault/不登记完成', async () => {
    for (const targetKind of ['id', 'pack', 'by-pack'] as const) {
      const llmStarted = deferred<void>();
      const llmGate = deferred<void>();
      const h = await createHarness(makeRoot(`kimi-cancel-${targetKind}-`), {
        generateAiDraft: async (task) => {
          llmStarted.resolve();
          await llmGate.promise;
          return {
            ok: true,
            taskId: task.id,
            draftMarkdown: MARKDOWN,
            draftHash: 'e'.repeat(64),
            model: 'late-model',
            chars: MARKDOWN.length
          };
        }
      });
      const task = seedTask(h, { id: `cancel-${targetKind}`, packId: `pack-cancel-${targetKind}` });
      saveVisualCard(h, task, `cancel-card-${targetKind}`);
      const storePath = path.join(h.root, 'pipelines.json');
      const engine = createMainPipelineEngine({
        getService: () => h.service,
        getTask: (id) => h.tasks.getTask(id),
        getSettings: () => ({
          ...DEFAULT_STUDYDESK_SETTINGS,
          llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'fake', apiKey: 'fake' }
        }),
        notesVault: h.vault,
        storeRoot: h.store.root,
        markDistilled: (id) => {
          const live = h.tasks.getTask(id)!;
          if (live.status === 'cancelled') return { ok: false, error: 'cancelled' };
          return {
            ok: true,
            task: h.tasks.updateTask({ id, status: 'distilled', progress: 100 })!
          };
        }
      });
      const pipeline = new DistillPipelineService({ storePath, engine });
      try {
        const runPromise = pipeline.startRun({
          pipelineId: 'pipeline-write-vault',
          taskId: task.id
        });
        await llmStarted.promise;
        const seqBefore = h.tasks.getTask(task.id)!.draftGenerationSeq ?? 0;
        const target =
          targetKind === 'id'
            ? task.id
            : targetKind === 'pack'
              ? task.packId!
              : `by-pack/${task.packId}`;
        const cancelled = await patchUrl(`${h.baseUrl}/api/tasks/${encodeURIComponent(target)}`, {
          status: 'cancelled'
        });
        expect(cancelled.status, `${targetKind}: ${JSON.stringify(cancelled.body)}`).toBe(200);
        const afterCancel = h.tasks.getTask(task.id)!;
        expect(afterCancel.status).toBe('cancelled');
        expect(afterCancel.draftGenerationSeq).toBeGreaterThan(seqBefore);

        llmGate.resolve();
        const run = await runPromise;
        expect(run.ok).toBe(false);
        expect(h.tasks.getTask(task.id)?.aiDraftPath ?? null).toBeNull();
        expect(readPrivateDraftPointer(path.join(h.store.root, 'drafts'), task.id)).toBeNull();
        expect(h.vault.findDistillNote(task.id)).toBeNull();
        expect(h.vault.listNotes()).toHaveLength(0);
        expect(h.tasks.getTask(task.id)?.status).toBe('cancelled');
      } finally {
        llmGate.resolve();
        pipeline.dispose();
        await h.close();
      }
    }
  });

  it('已有私有草稿后通过别名取消任务：手动 publish、HTTP publish 与旧流水线 retry 均不写 Vault、不标记完成', async () => {
    const h = await createHarness(makeRoot('kimi-cancel-after-draft-'));
    const packId = packIdFor(DAY, '取消课程', 'http://127.0.0.1:9/cancel-after');
    const task = seedTask(h, { id: 'task-cancel-after', packId, course: '取消课程' });
    saveVisualCard(h, task, 'cancel-after-card');
    const draft = await h.service.generateAiDraft(task.id);
    expect(draft.ok).toBe(true);

    const engine = createMainPipelineEngine({
      getService: () => h.service,
      getTask: (id) => h.tasks.getTask(id),
      getSettings: () => ({
        ...DEFAULT_STUDYDESK_SETTINGS,
        llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'fake', apiKey: 'fake' }
      }),
      notesVault: h.vault,
      storeRoot: h.store.root,
      markDistilled: (id) => {
        const live = h.tasks.getTask(id)!;
        return {
          ok: true,
          task: h.tasks.updateTask({
            id,
            status: live.status === 'cancelled' ? 'cancelled' : 'distilled'
          })!
        };
      }
    });
    const storePath = path.join(h.root, 'pipelines.json');
    const pipeline = new DistillPipelineService({
      storePath,
      engine: {
        ...engine,
        publishAiDraft: async () => ({
          ok: false,
          taskId: task.id,
          error: 'stop before Vault write to create retryable run'
        })
      }
    });
    try {
      const started = await pipeline.startRun({
        pipelineId: 'pipeline-write-vault',
        taskId: task.id
      });
      expect(started.ok).toBe(false);
      pipeline.dispose();

      const cancelled = await patchUrl(
        `${h.baseUrl}/api/tasks/${encodeURIComponent(task.packId!)}`,
        {
          status: 'cancelled'
        }
      );
      expect(cancelled.status).toBe(200);
      expect(h.tasks.getTask(task.id)?.status).toBe('cancelled');

      const manual = await h.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: draft.draftHash!,
        expectedDraftId: draft.draftId
      });
      expect(manual.ok).toBe(false);

      const httpPub = await fetch(
        `${h.baseUrl}/api/tasks/${encodeURIComponent(task.id)}/ai-draft/publish`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expectedDraftHash: draft.draftHash,
            expectedDraftId: draft.draftId
          })
        }
      );
      expect([409, 422]).toContain(httpPub.status);
      expect(httpPub.status).not.toBe(200);

      const reopened = new DistillPipelineService({ storePath, engine });
      try {
        const retry = await reopened.retryRun(started.run!.id);
        expect(retry.ok).toBe(false);
      } finally {
        reopened.dispose();
      }
      expect(h.vault.listNotes()).toHaveLength(0);
      expect(h.tasks.getTask(task.id)?.status).toBe('cancelled');
    } finally {
      pipeline.dispose();
      await h.close();
    }
  });

  it('内部服务在持有本任务租约上下文中更新任务进度不死锁；退出后外部变更恢复允许', async () => {
    const h = await createHarness(makeRoot('kimi-self-lease-'), {
      generateAiDraft: async (task) => {
        const updated = h.tasks.updateTask({ id: task.id, progress: 55 });
        expect(updated?.progress).toBe(55);
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'm' };
      }
    });
    const task = seedTask(h, { id: 'self-task' });
    try {
      const draft = await h.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      expect(h.tasks.getTask(task.id)?.progress).toBe(55);
      const lease = acquireTaskOperationLease('video-distill-task', task.id, 'x', 'draft');
      expect(lease.ok).toBe(true);
      if (lease.ok) {
        // Direct HTTP from an external socket is outside AsyncLocalStorage by design;
        // verify internal same-context guard via guardTaskMutationWhileLeased directly.
        const { guardTaskMutationWhileLeased } =
          await import('../../src/plugins/video-distill/taskOperationLease');
        const blockedOutside = guardTaskMutationWhileLeased({
          taskId: task.id,
          action: 'update',
          patch: { packId: 'pack-outside' }
        });
        const allowedInside = runWithTaskOperationLease(lease.lease, () =>
          guardTaskMutationWhileLeased({
            taskId: task.id,
            action: 'update',
            patch: { packId: 'pack-inner' }
          })
        );
        expect(blockedOutside).toBeTruthy();
        expect(allowedInside).toBeNull();
        h.tasks.updateTask({ id: task.id, packId: 'pack-inner' });
        releaseTaskOperationLease(lease.lease);
      }
      expect(h.tasks.getTask(task.id)?.packId).toBe('pack-inner');
    } finally {
      await h.close();
    }
  });

  it('createVideoDistillPlugin 提供的路由经 kernel 注册后在真实 SQLite 下拦截 by-pack 租约', async () => {
    const root = makeRoot('kimi-plugin-route-');
    const ctxStore = new StudyStore(path.join(root, 'store'));
    ctxStore.init();
    const tasks = new TaskStore(ctxStore.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(ctxStore.dbPath);
    annotations.init();
    const routes = new PluginRouteRegistry();
    const events = new EventBus();
    const vaultRoot = path.join(root, 'vault');
    const ctx: PluginKernelContext = {
      userDataDir: root,
      vaultRoot,
      store: ctxStore,
      tasks,
      annotations,
      transcriber: {
        name: 'x',
        detail: 'x',
        transcribe: async () => ({ ok: false, error: 'none' })
      },
      events,
      routes,
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:1',
      log: () => {},
      safeRun: async (_id, _label, fn) => fn()
    };
    const started = deferred<void>();
    const gate = deferred<void>();
    const plugin = createVideoDistillPlugin({
      generateAiDraft: async (task: DistillTask) => {
        started.resolve();
        await gate.promise;
        return { ok: true, taskId: task.id, draftMarkdown: MARKDOWN, model: 'm' };
      }
    } as never);
    try {
      plugin.init(ctx);
      const task = tasks.createTask({
        id: 'plugin-task',
        packId: 'pack-plugin-alias',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '插件任务',
        day: DAY
      });
      const gen = plugin.service!.generateAiDraft(task.id);
      await started.promise;
      const handler = routes.list()[0]!.handler;
      const server = http.createServer((req, res) => {
        void handler(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const r = await patchUrl(`${baseUrl}/api/tasks/by-pack/pack-plugin-alias`, {
          packId: 'pack-plugin-hijack'
        });
        expect(r.status).toBe(409);
        expect(String(r.body.error)).toContain('素材包');
        expect(tasks.getTask(task.id)?.packId).toBe('pack-plugin-alias');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        gate.resolve();
        await gen;
      }
    } finally {
      gate.resolve();
      plugin.dispose?.();
      tasks.close();
      annotations.close();
      ctxStore.close();
    }
  });
});
