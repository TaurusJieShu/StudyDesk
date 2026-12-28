import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  defaultDraftsDir,
  draftHashForMarkdown,
  readPrivateDraftPointer
} from '../../src/plugins/video-distill/aiDraft';
import { DistillPipelineService } from '../../src/plugins/video-distill/pipelineService';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { distillCompletionError } from '../../src/entities/notes/distillNote';
import { readVaultPublishIntent } from '../../src/plugins/video-distill/vaultPublishJournal';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import type { DistillTask } from '../../src/shared/tasks';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';

const DAY = '2026-12-27';
const CLOCK = '2026-12-27T10:00:00.000Z';
const MARKDOWN = '# 跨支组合笔记\n\n- 原始正文证据';
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort temp cleanup
    }
  }
});

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function pngBytes(color: number): Buffer {
  const png = new PNG({ width: 16, height: 16 });
  png.data.fill(color);
  return PNG.sync.write(png, { deflateLevel: 0 });
}

async function createEnv(
  root = makeRoot('sd-kimi-r5-cross-'),
  hooks: {
    generateAiDraft?: (
      task: DistillTask
    ) => Promise<{ ok: true; taskId: string; draftMarkdown: string; model: string }>;
    asrTranscribe?: (file: string) => Promise<unknown>;
  } = {}
) {
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const vault = new NotesVault(path.join(root, 'vault'));
  vault.init();
  const draftsDir = defaultDraftsDir(store.root);
  const storePath = path.join(root, 'pipelines.json');
  const events = new EventBus();

  let asrCalls = 0;
  const defaultGenerate = async (t: DistillTask) => ({
    ok: true as const,
    taskId: t.id,
    draftMarkdown: MARKDOWN,
    model: 'cross-synthetic-llm'
  });
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'openai-api',
    generateAiDraft: hooks.generateAiDraft ?? defaultGenerate
  });
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: vault.root,
    store,
    tasks,
    annotations,
    transcriber: {
      name: 'openai-api',
      detail: 'loopback-asr',
      transcribe: async (file: string) => {
        asrCalls += 1;
        if (hooks.asrTranscribe) return (await hooks.asrTranscribe(file)) as never;
        return {
          ok: true,
          engine: 'openai-api',
          detail: 'stub',
          segments: [{ time: 0, text: '转写' }]
        };
      }
    },
    events,
    routes: new PluginRouteRegistry(),
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:1/receiver',
    log: () => {},
    safeRun: async (_id, _label, fn) => fn()
  };
  service.setContext(ctx);
  const settings = {
    ...DEFAULT_STUDYDESK_SETTINGS,
    asr: {
      ...DEFAULT_STUDYDESK_SETTINGS.asr,
      provider: 'openai-api' as const,
      openai: {
        ...DEFAULT_STUDYDESK_SETTINGS.asr.openai,
        enabled: true,
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'stub'
      }
    },
    llm: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'synthetic',
      model: 'synthetic'
    }
  };
  const engine = createMainPipelineEngine({
    getService: () => service,
    getTask: (id) => tasks.getTask(id),
    updateTaskProgressLabel: (id, label) => {
      tasks.updateTask({ id, progressLabel: label });
    },
    restoreTaskStatus: (id) => {
      tasks.updateTask({ id, status: 'ready_for_agent', error: null });
    },
    markDistilled: (id, pack, hash) => {
      const current = tasks.getTask(id);
      if (!current || current.packId !== pack) return { ok: false, error: 'pack mismatch' };
      const note = vault.findDistillNote(id);
      if (note && draftHashForMarkdown(noteBodyOf(note.content)) !== hash) {
        return { ok: false, error: 'body hash mismatch' };
      }
      const error = distillCompletionError(vault, current);
      return error
        ? { ok: false, error }
        : {
            ok: true,
            task: tasks.updateTask({ id, status: 'distilled', progress: 100 }) ?? current
          };
    },
    notesVault: vault,
    storeRoot: store.root,
    getSettings: () => settings
  });

  const close = async () => {
    await service.dispose();
    annotations.close();
    tasks.close();
    store.close();
  };

  return {
    root,
    store,
    tasks,
    annotations,
    vault,
    draftsDir,
    storePath,
    service,
    engine,
    ctx,
    settings,
    asrCalls: () => asrCalls,
    close
  };
}

function noteBodyOf(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
}

function seedTaskWithFrame(
  env: Awaited<ReturnType<typeof createEnv>>,
  overrides: Partial<Parameters<env['tasks']['createTask']>[0]> = {},
  color = 70
) {
  const id = overrides.id ?? `task-${Math.random().toString(36).slice(2, 8)}`;
  const course = overrides.course ?? `课程-${id}`;
  const sourceUrl = overrides.sourceUrl ?? `https://example.test/${id}`;
  const packId = overrides.packId ?? packIdFor(DAY, course, sourceUrl);
  const task = env.tasks.createTask({
    id,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: id,
    subject: '数据结构',
    course,
    lesson: id,
    day: DAY,
    sourceUrl,
    packId,
    durationSeconds: 300,
    frameCount: 1,
    segmentCount: 1,
    ...overrides
  });
  const card = env.store.saveCard({
    id: `${id}-card`,
    day: DAY,
    created: CLOCK,
    source: 'webview',
    track: 'distill',
    course: task.course,
    courseUrl: sourceUrl,
    anchorSeconds: 0,
    taskId: task.id,
    png: pngBytes(color),
    width: 16,
    height: 16,
    transcript: [{ time: 0, text: `原始转写-${id}` }],
    durationSeconds: 300,
    transcriptSource: 'captions',
    transcriptTimeBase: 'course_absolute'
  });
  return { task: env.tasks.getTask(task.id)!, card: card.card, imagePath: card.imagePath };
}

async function startHttpRoutes(env: Awaited<ReturnType<typeof createEnv>>) {
  const route = createVideoDistillRoutes(env.service, {
    store: env.store,
    tasks: env.tasks,
    vaultRoot: env.vault.root,
    events: new EventBus(),
    log: () => {}
  } as unknown as PluginKernelContext);
  const server = http.createServer((req, res) => {
    void route(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { base, close };
}

async function injectReceiptRenameEio<T>(fn: () => Promise<T>): Promise<T> {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (
      String(to).includes('publish-intents') &&
      JSON.parse(fs.readFileSync(from, 'utf8')).receipt
    ) {
      throw Object.assign(new Error('injected receipt-only EIO'), { code: 'EIO' });
    }
    return rename(from, to);
  };
  try {
    return await fn();
  } finally {
    fs.renameSync = rename;
  }
}

describe('Kimi R5 cross-branch integration (A draft/lease × B publish recovery × C ASR/settings)', () => {
  it('场景1：补录使旧稿失效后别名取消直达 cancelTask，纯取消逃生通道与混合取消拒绝语义一致', async () => {
    const env = await createEnv(makeRoot('sd-r5-cross-cancel-'));
    const { task } = seedTaskWithFrame(env, { kind: 'web_distill', durationSeconds: 300 });
    const httpServer = await startHttpRoutes(env);
    try {
      const firstDraft = await env.service.generateAiDraft(task.id);
      expect(firstDraft.ok).toBe(true);
      const seqBefore = env.tasks.getTask(task.id)!.draftGenerationSeq!;

      // Start real gap backfill (acquires backfill lease, status -> preparing).
      const backfill = await env.service.startGapBackfill({
        taskId: task.id,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: async () => ({
          png: pngBytes(80),
          anchorSeconds: 125,
          durationSeconds: 300,
          title: task.title,
          url: task.sourceUrl,
          paused: false,
          captureSource: 'video-canvas',
          playbackRate: 1,
          seeking: false,
          readyState: 4
        })
      });
      expect(backfill.ok, backfill.error).toBe(true);
      expect(backfill.state).toBe('capturing');

      // Backfill progress (status preparing) means old draft preview is blocked during backfill.
      const duringBackfillPreview = await env.service.readAiDraft(task.id);
      expect(duringBackfillPreview.ok).toBe(false);

      // M04 pack alias only resolves a unique ready_for_agent task; during preparing it returns 409
      // without mutating task state.
      const aliasWhilePreparing = await fetch(
        `${httpServer.base}/api/tasks/by-pack/${encodeURIComponent(task.packId!)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'cancelled' })
        }
      );
      expect(aliasWhilePreparing.status).toBe(409);
      expect(env.tasks.getTask(task.id)?.status).toBe('preparing');

      // Direct taskId pure cancellation works while backfill lease is held and stops backfill.
      const directCancel = await fetch(
        `${httpServer.base}/api/tasks/${encodeURIComponent(task.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'cancelled' })
        }
      );
      expect(directCancel.status).toBe(200);
      const cancelled = env.tasks.getTask(task.id)!;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.draftGenerationSeq!).toBeGreaterThan(seqBefore);

      // Old draft (pre-backfill) can never be published after cancellation.
      const pubOld = await env.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: firstDraft.draftHash!,
        expectedDraftId: firstDraft.draftId!,
        expectedPackId: task.packId
      });
      expect(pubOld.ok).toBe(false);
      expect(env.vault.listNotes()).toHaveLength(0);
    } finally {
      await httpServer.close();
      await env.close();
    }
  });

  it('场景1补充：LLM 在途且补录推进代次使旧稿失效后，by-pack 别名纯取消直达 cancelTask 且迟到回调丢弃', async () => {
    let started!: () => void;
    const startedPromise = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const modelGate = new Promise<void>((r) => (release = r));
    let call = 0;
    const env = await createEnv(makeRoot('sd-r5-cross-late-'), {
      generateAiDraft: async (t) => {
        call += 1;
        if (call === 1) return { ok: true, taskId: t.id, draftMarkdown: MARKDOWN, model: 'm' };
        started();
        await modelGate;
        return { ok: true, taskId: t.id, draftMarkdown: `${MARKDOWN}-迟到`, model: 'm' };
      }
    });
    const { task } = seedTaskWithFrame(env, { kind: 'web_distill', durationSeconds: 300 });
    const httpServer = await startHttpRoutes(env);
    try {
      const draft1 = await env.service.generateAiDraft(task.id);
      expect(draft1.ok).toBe(true);
      const pendingLate = env.service.generateAiDraft(task.id);
      await startedPromise;

      // Backfill material commit advances generationSeq while keeping task ready_for_agent & pack bound.
      env.tasks.updateTask({ id: task.id, segmentCount: 2 });
      const currentSeq = env.tasks.getTask(task.id)!.draftGenerationSeq!;
      env.tasks.claimDraftGenerationSeq(task.id, task.packId);
      expect(env.tasks.getTask(task.id)!.draftGenerationSeq).toBeGreaterThan(currentSeq);

      // Old draft1 is already stale by generation/material; pure cancel by :packId alias still allowed under LLM lease.
      const cancelRes = await fetch(
        `${httpServer.base}/api/tasks/${encodeURIComponent(task.packId!)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'cancelled' })
        }
      );
      expect(cancelRes.status).toBe(200);
      expect(env.tasks.getTask(task.id)?.status).toBe('cancelled');

      release();
      const lateResult = await pendingLate;
      expect(lateResult.ok).toBe(false);

      expect(env.tasks.getTask(task.id)?.status).toBe('cancelled');
      expect(readPrivateDraftPointer(env.draftsDir, task.id)?.draftId).toBe(draft1.draftId);
      expect((await env.service.readAiDraft(task.id)).ok).toBe(false);
      const publishRetry = await env.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: draft1.draftHash!,
        expectedDraftId: draft1.draftId!,
        expectedPackId: task.packId
      });
      expect(publishRetry.ok).toBe(false);
      expect(env.vault.listNotes()).toHaveLength(0);
    } finally {
      release();
      await httpServer.close();
      await env.close();
    }
  });

  it('场景2：Vault 已独占写成后换帧（手动回执丢失）拒绝恢复登记，仅换私有稿未换帧则可恢复', async () => {
    const env = await createEnv(makeRoot('sd-r5-cross-frame-after-vault-'));
    const { task, imagePath } = seedTaskWithFrame(env, { id: 'frame-after-vault' });
    try {
      const draft = await env.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      const first = await injectReceiptRenameEio(() =>
        env.service.publishAiDraft({
          taskId: task.id,
          expectedDraftHash: draft.draftHash!,
          expectedDraftId: draft.draftId!,
          expectedPackId: task.packId
        })
      );
      expect(first.ok).toBe(false);
      const note = env.vault.findDistillNote(task.id)!;
      const file = env.vault.validateNoteRelPath(note.relPath);
      const bytes = fs.readFileSync(file);
      const ino = fs.statSync(file).ino;
      const proof = readVaultPublishIntent(env.draftsDir, task.id)?.proof;
      expect(proof).toBeTruthy();
      expect(readVaultPublishIntent(env.draftsDir, task.id)?.receipt).toBeUndefined();

      // Same task regenerates an unchanged-body private draft -> new draftId on unchanged material.
      const secondDraft = await env.service.generateAiDraft(task.id);
      expect(secondDraft.ok).toBe(true);
      expect(secondDraft.draftId).not.toBe(draft.draftId);

      // Frame bytes replaced in place (metadata unchanged) -> neither recoverPending nor new draft publishes.
      fs.writeFileSync(imagePath, pngBytes(199));
      const recoverAfterFrameChange = await env.service.publishAiDraft({
        taskId: task.id,
        recoverPending: true,
        expectedPackId: task.packId
      });
      expect(recoverAfterFrameChange.ok).toBe(false);
      expect(recoverAfterFrameChange.conflict).toBe(true);
      expect(recoverAfterFrameChange.error).toContain('素材已更新');

      const publishNewDraft = await env.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: secondDraft.draftHash!,
        expectedDraftId: secondDraft.draftId!,
        expectedPackId: task.packId
      });
      expect(publishNewDraft.ok).toBe(false);
      expect(fs.readFileSync(file)).toEqual(bytes);
      expect(fs.statSync(file).ino).toBe(ino);
      expect(readVaultPublishIntent(env.draftsDir, task.id)?.proof).toEqual(proof);
      expect(env.tasks.getTask(task.id)?.status).toBe('ready_for_agent');

      // Control on a sibling task: material unchanged, only private draft replaced -> recoverPending succeeds.
      const control = seedTaskWithFrame(env, {
        id: 'frame-after-vault-control',
        course: '对照课程',
        sourceUrl: 'https://example.test/control'
      });
      const cDraft = await env.service.generateAiDraft(control.task.id);
      const cFirst = await injectReceiptRenameEio(() =>
        env.service.publishAiDraft({
          taskId: control.task.id,
          expectedDraftHash: cDraft.draftHash!,
          expectedDraftId: cDraft.draftId!,
          expectedPackId: control.task.packId
        })
      );
      expect(cFirst.ok).toBe(false);
      await env.service.generateAiDraft(control.task.id);
      const cRecover = await env.service.publishAiDraft({
        taskId: control.task.id,
        recoverPending: true,
        expectedPackId: control.task.packId
      });
      expect(cRecover.ok, cRecover.error).toBe(true);
      expect(cRecover.publishedToVault).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('场景3：真实子进程 SIGKILL 于 link 后/回执前，重开后材料未变可补登记、换帧后拒绝登记且原文件保护', async () => {
    const parent = await createEnv(makeRoot('sd-r5-cross-sigkill-'));
    await parent.close();

    const runWorker = (root: string, mode: string) => {
      const workerPath = path.join(root, `worker-${mode}.cjs`);
      const script = `
        const fs = require('node:fs');
        const path = require('node:path');
        const dist = ${JSON.stringify(path.resolve(process.cwd(), 'dist'))};
        const { StudyStore } = require(path.join(dist, 'entities/store/studyStore.js'));
        const { TaskStore } = require(path.join(dist, 'core/taskStore.js'));
        const { AnnotationStore } = require(path.join(dist, 'core/annotationStore.js'));
        const { NotesVault } = require(path.join(dist, 'entities/notes/notesVault.js'));
        const { EventBus } = require(path.join(dist, 'core/eventBus.js'));
        const { PluginRouteRegistry } = require(path.join(dist, 'core/routeRegistry.js'));
        const { VideoDistillServiceImpl } = require(path.join(dist, 'plugins/video-distill/service.js'));
        const { PNG } = require(${JSON.stringify(path.resolve(process.cwd(), 'node_modules/pngjs'))});
        (async () => {
          const root = process.argv[2];
          const store = new StudyStore(path.join(root, 'store')); store.init();
          const tasks = new TaskStore(store.dbPath); tasks.init();
          const annotations = new AnnotationStore(store.dbPath); annotations.init();
          const vault = new NotesVault(path.join(root, 'vault')); vault.init();
          const packId = 'pack-sigkill';
          tasks.createTask({ id: 'task-sigkill', kind: 'manual_notes', status: 'ready_for_agent',
            title: 'SIGKILL课', lesson: 'SIGKILL课', subject: '数学', course: 'SIGKILL课程',
            day: '${DAY}', sourceUrl: 'https://example.test/sigkill', packId, durationSeconds: 10, frameCount: 1, segmentCount: 1 });
          const png = new PNG({ width: 16, height: 16 }); png.data.fill(50);
          store.saveCard({ id: 'card-sigkill', day: '${DAY}', created: '${CLOCK}', source: 'webview', track: 'distill',
            course: 'SIGKILL课程', courseUrl: 'https://example.test/sigkill', anchorSeconds: 0, taskId: 'task-sigkill',
            png: PNG.sync.write(png), width: 16, height: 16, transcript: [{ time: 0, text: '原话' }], durationSeconds: 10 });
          const svc = new VideoDistillServiceImpl({ generateAiDraft: async (t) => ({ ok: true, taskId: t.id, draftMarkdown: ${JSON.stringify(MARKDOWN)}, model: 'm' }) });
          svc.setContext({ userDataDir: root, vaultRoot: vault.root, store, tasks, annotations,
            transcriber: { name: 'x', detail: 'x', transcribe: async () => ({ ok: true, segments: [] }) },
            events: new EventBus(), routes: new PluginRouteRegistry(), getDay: () => '${DAY}',
            getReceiverUrl: () => 'http://127.0.0.1:1', log: () => {}, safeRun: async (_i, _l, fn) => fn() });
          const draft = await svc.generateAiDraft('task-sigkill');
          if (process.argv[3] === 'kill-link') {
            const origLink = fs.linkSync;
            fs.linkSync = (s, d) => {
              const r = origLink(s, d);
              if (String(d).endsWith('.md') && String(d).includes('/notes/')) process.kill(process.pid, 'SIGKILL');
              return r;
            };
          }
          await svc.publishAiDraft({ taskId: 'task-sigkill', expectedDraftHash: draft.draftHash, expectedDraftId: draft.draftId, expectedPackId: packId });
          process.exit(0);
        })().catch(e => { console.error(e); process.exit(2); });
      `;
      fs.writeFileSync(workerPath, script);
      return spawnSync(process.execPath, [workerPath, root, mode], {
        timeout: 20_000,
        encoding: 'utf8'
      });
    };

    const rootA = path.join(parent.root, 'case-a');
    const rootB = path.join(parent.root, 'case-b');
    for (const r of [rootA, rootB]) {
      fs.mkdirSync(r, { recursive: true });
      const res = runWorker(r, 'kill-link');
      expect(res.signal, res.stderr).toBe('SIGKILL');
      const vault = new NotesVault(path.join(r, 'vault'));
      const note = vault.findDistillNote('task-sigkill');
      expect(note).toBeTruthy();
      const file = vault.validateNoteRelPath(note!.relPath);
      const ino = fs.statSync(file).ino;
      const bytes = fs.readFileSync(file);

      if (r === rootB) {
        // Change frame bytes BEFORE reopening -> recovery must refuse registration, keep file.
        const assetsDir = path.join(r, 'store', 'assets', DAY);
        const frames = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.png'));
        expect(frames.length).toBeGreaterThan(0);
        fs.writeFileSync(path.join(assetsDir, frames[0]!), pngBytes(222));
      }

      // Reopen in parent process using real service + pipeline-free direct publish/recoverPending.
      const store = new StudyStore(path.join(r, 'store'));
      store.init();
      const tasks = new TaskStore(store.dbPath);
      tasks.init();
      const annotations = new AnnotationStore(store.dbPath);
      annotations.init();
      const v = new NotesVault(path.join(r, 'vault'));
      v.init();
      const service = new VideoDistillServiceImpl({
        generateAiDraft: async (t) => ({
          ok: true,
          taskId: t.id,
          draftMarkdown: MARKDOWN,
          model: 'm'
        })
      });
      service.setContext({
        userDataDir: r,
        vaultRoot: v.root,
        store,
        tasks,
        annotations,
        transcriber: {
          name: 'x',
          detail: 'x',
          transcribe: async () => ({ ok: true, segments: [] })
        },
        events: new EventBus(),
        routes: new PluginRouteRegistry(),
        getDay: () => DAY,
        getReceiverUrl: () => 'http://127.0.0.1:1',
        log: () => {},
        safeRun: async (_i, _l, fn) => fn()
      });
      try {
        const recovered = await service.publishAiDraft({
          taskId: 'task-sigkill',
          recoverPending: true,
          expectedPackId: 'pack-sigkill'
        });
        if (r === rootA) {
          expect(recovered.ok, recovered.error).toBe(true);
          expect(recovered.publishedToVault).toBe(true);
        } else {
          expect(recovered.ok).toBe(false);
          expect(recovered.conflict).toBe(true);
        }
        expect(fs.statSync(file).ino).toBe(ino);
        expect(fs.readFileSync(file)).toEqual(bytes);
      } finally {
        await service.dispose();
        annotations.close();
        tasks.close();
        store.close();
      }
    }
  });

  it('场景4：非法 ASR 时间被拒绝且不污染素材指纹，原已写 Vault 的发布恢复与流水线补登记不受影响', async () => {
    const root = makeRoot('sd-r5-cross-asr-publish-');
    const wavAbs = path.join(root, 'chunk.wav');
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
        'sine=frequency=440:sample_rate=16000:duration=1',
        wavAbs
      ],
      { timeout: 10_000 }
    );

    let asrMode: 'valid' | 'invalid_string' | 'invalid_object' = 'valid';
    const endpoint = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (asrMode === 'valid') {
          res.end(
            JSON.stringify({ segments: [{ start: 0.1, end: 0.8, text: '缺口修复后的原话' }] })
          );
        } else if (asrMode === 'invalid_string') {
          res.end(
            JSON.stringify({ segments: [{ start: 'invalid-time', text: '非法时间文本不应入库' }] })
          );
        } else {
          res.end(
            JSON.stringify({ segments: [{ start: { seconds: 0.1 }, text: '非法对象时间' }] })
          );
        }
      });
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    const endpointBase = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;

    // Use real OpenAiApiTranscriber against loopback HTTP.
    const { OpenAiApiTranscriber } = await import('../../src/main/transcriber');
    const asr = new OpenAiApiTranscriber(() => ({
      baseUrl: `${endpointBase}/v1`,
      apiKey: '',
      model: 'loopback-asr',
      language: 'zh'
    }));
    const env = await createEnv(root, {
      asrTranscribe: (file) => asr.transcribe(file)
    });
    try {
      const { task } = seedTaskWithFrame(env, {
        id: 'task-asr-invalid-recovery',
        asrProvider: 'openai-api',
        kind: 'manual_notes'
      });
      // Attach a failed audio chunk row pointing at a real WAV file so runOfflineAsr actually runs and hits invalid timestamps.
      const wavRel = env.store.writeAudio(DAY, `${task.id}-audio`, fs.readFileSync(wavAbs), 'wav');
      const audioRow = env.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: `${task.id}-card`,
        chunkIndex: 0,
        captureSessionId: `session-${task.id}`,
        audioRelPath: wavRel,
        startSec: 0,
        endSec: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        source: 'web-auto-capture'
      });
      env.tasks.updateTask({
        id: task.id,
        hasAudio: true,
        audioChunkCount: 1,
        failedAudioChunks: 1
      });

      // 1) Manual exclusive write + receipt EIO BEFORE the failed ASR retry.
      const draft = await env.service.generateAiDraft(task.id);
      expect(draft.ok).toBe(true);
      const first = await injectReceiptRenameEio(() =>
        env.service.publishAiDraft({
          taskId: task.id,
          expectedDraftHash: draft.draftHash!,
          expectedDraftId: draft.draftId!,
          expectedPackId: task.packId
        })
      );
      expect(first.ok).toBe(false);
      const note = env.vault.findDistillNote(task.id)!;
      const noteAbs = env.vault.validateNoteRelPath(note.relPath);
      const ino = fs.statSync(noteAbs).ino;
      const bytes = fs.readFileSync(noteAbs);

      // 2) Run offline ASR retry receiving explicit invalid timestamps -> chunk stays failed, invalid text NOT stored.
      asrMode = 'invalid_string';
      const asrRetry = await env.service.runOfflineAsr(task.id);
      expect(asrRetry.ok).toBe(false);
      const rowsAfterInvalid = env.tasks.listAudioChunks(task.id);
      expect(rowsAfterInvalid.find((r) => r.id === audioRow.id)?.status).toBe('failed');
      const cardAfter = env.store.readCardWithMeta(`${task.id}-card`)!;
      expect(JSON.stringify(cardAfter.transcript)).not.toContain('非法时间文本不应入库');
      expect(cardAfter.transcript).toEqual([{ time: 0, text: `原始转写-${task.id}` }]);

      // 3) Original manual publish recovery still succeeds (no rewrite, no LLM call, same inode/bytes).
      const recovered = await env.service.publishAiDraft({
        taskId: task.id,
        recoverPending: true,
        expectedPackId: task.packId
      });
      expect(recovered.ok, recovered.error).toBe(true);
      expect(fs.statSync(noteAbs).ino).toBe(ino);
      expect(fs.readFileSync(noteAbs)).toEqual(bytes);

      // 4) Pipeline variant on a second task: Vault write -> registration fault -> invalid ASR retry -> retryRun still completes registration.
      const p2 = seedTaskWithFrame(env, {
        id: 'task-asr-invalid-pipeline',
        course: '非法时间流水线课',
        sourceUrl: 'https://example.test/asr-pipeline',
        asrProvider: 'openai-api',
        kind: 'manual_notes'
      });
      const wavBytes = fs.readFileSync(wavAbs);
      const wavRel2 = env.store.writeAudio(DAY, `${p2.task.id}-audio-a`, wavBytes, 'wav');
      const wavRel3 = env.store.writeAudio(DAY, `${p2.task.id}-audio-b`, wavBytes, 'wav');
      const cardB = env.store.saveCard({
        id: `${p2.task.id}-card-b`,
        day: DAY,
        created: CLOCK,
        source: 'webview',
        track: 'distill',
        course: p2.task.course,
        courseUrl: p2.task.sourceUrl,
        anchorSeconds: 2,
        taskId: p2.task.id,
        png: pngBytes(90),
        width: 16,
        height: 16,
        audio: wavRel3,
        audioWindowStart: 2,
        audioDurationSeconds: 1,
        transcript: [],
        durationSeconds: 1,
        transcriptStatus: 'pending'
      });
      env.store.setTranscript(DAY, `${p2.task.id}-card`, [], wavRel2);
      env.tasks.recordAudioChunk({
        taskId: p2.task.id,
        cardId: `${p2.task.id}-card`,
        chunkIndex: 0,
        captureSessionId: `session-${p2.task.id}`,
        audioRelPath: wavRel2,
        startSec: 0,
        endSec: 1,
        asrProvider: 'openai-api',
        status: 'failed',
        source: 'web-auto-capture'
      });
      const rowB = env.tasks.recordAudioChunk({
        taskId: p2.task.id,
        cardId: cardB.card.id,
        chunkIndex: 1,
        captureSessionId: `session-${p2.task.id}`,
        audioRelPath: wavRel3,
        startSec: 2,
        endSec: 3,
        asrProvider: 'openai-api',
        status: 'failed',
        source: 'local-video-split'
      });
      env.tasks.updateTask({
        id: p2.task.id,
        hasAudio: true,
        audioChunkCount: 2,
        failedAudioChunks: 2
      });

      // Initial run: loopback ASR returns legal timestamps -> transcribe succeeds, Vault written,
      // then markDistilled fails (injected registration fault).
      asrMode = 'valid';
      const pipe = new DistillPipelineService({
        storePath: env.storePath,
        engine: {
          ...env.engine,
          markDistilled: () => ({
            ok: false,
            error: 'injected registration failure before ASR retry'
          })
        }
      });
      const started = await pipe.startRun({
        pipelineId: 'pipeline-write-vault',
        taskId: p2.task.id
      });
      expect(started.ok, JSON.stringify(started)).toBe(false);
      pipe.dispose();
      const pNote = env.vault.findDistillNote(p2.task.id)!;
      expect(
        pNote,
        JSON.stringify({ err: started.error, runErr: started.run?.error })
      ).toBeTruthy();
      const pFile = env.vault.validateNoteRelPath(pNote.relPath);
      const pIno = fs.statSync(pFile).ino;
      const pBytes = fs.readFileSync(pFile);

      // A user-triggered re-transcription of rowB fails at the provider boundary with invalid_object
      // timestamps. Its existing transcript text is untouched, only failure status fields change.
      env.tasks.updateAudioChunk(rowB.id, { status: 'failed' });
      asrMode = 'invalid_object';
      const asrRetry2 = await env.service.runOfflineAsr(p2.task.id);
      expect(asrRetry2.ok).toBe(false);
      const rowBAfter = env.tasks.listAudioChunks(p2.task.id).find((r) => r.id === rowB.id)!;
      expect(rowBAfter.status).toBe('failed');
      expect(JSON.stringify(rowBAfter.segments)).not.toContain('非法对象时间');

      // Retry the original pipeline run: since material evidence is unchanged, recovery is verified
      // and only registration is completed (skipping transcribe), restoring failed task state.
      const reopened = new DistillPipelineService({ storePath: env.storePath, engine: env.engine });
      try {
        const retry = await reopened.retryRun(started.run!.id);
        expect(retry.ok, retry.error).toBe(true);
        expect(env.tasks.getTask(p2.task.id)?.status).toBe('distilled');
        expect(fs.statSync(pFile).ino).toBe(pIno);
        expect(fs.readFileSync(pFile)).toEqual(pBytes);
        expect(env.vault.listNotes()).toHaveLength(2);
      } finally {
        reopened.dispose();
      }
    } finally {
      await env.close();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
  });
});
