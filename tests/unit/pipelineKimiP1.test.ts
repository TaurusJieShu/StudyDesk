import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { AnnotationStore } from '../../src/core/annotationStore';
import { TaskStore } from '../../src/core/taskStore';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';
import { distillCompletionError } from '../../src/entities/notes/distillNote';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import {
  defaultDraftsDir,
  generateAiDraftForTask,
  publishAiDraftToVault,
  privateDraftLatestMetaPath,
  readPrivateAiDraftVersion,
  readPrivateDraftPointer,
  writePrivateDraftVersion
} from '../../src/plugins/video-distill/aiDraft';
import {
  DistillPipelineService,
  type DistillPipelineEngine
} from '../../src/plugins/video-distill/pipelineService';
import {
  createVaultPublishRecoveryHooks,
  readVaultPublishIntent,
  recordExclusiveNoteProof
} from '../../src/plugins/video-distill/vaultPublishJournal';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import type { PipelineStep, PipelineStepKind } from '../../src/shared/pipeline';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';
import type { AiDraftResult, DistillTask, DistillTaskActionResult } from '../../src/shared/tasks';

const DAY = '2026-12-27';
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best effort cleanup for temporary fixtures.
    }
  }
});

function makeTempRoot(prefix = 'studydesk-kimi-p1-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function steps(...kinds: PipelineStepKind[]): PipelineStep[] {
  return kinds.map((kind) => ({ kind, enabled: true }));
}

function createMediaService(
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
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber: {
      name: 'fake-asr',
      detail: 'fake-asr',
      transcribe: async () => ({
        ok: true,
        segments: [{ time: 0, text: '转写片段' }],
        engine: 'fake-asr',
        detail: 'fake-asr'
      })
    },
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:1',
    log: (type, data) => logs.push({ type, data: (data ?? {}) as Record<string, unknown> }),
    safeRun: async (_id, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl(options);
  service.setContext(ctx);
  return {
    root,
    vaultRoot,
    vault,
    store,
    tasks,
    annotations,
    ctx,
    service,
    routes,
    logs,
    draftsDir: defaultDraftsDir(store.root),
    close: async () => {
      await service.dispose().catch(() => undefined);
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

type MediaFixture = ReturnType<typeof createMediaService>;

function seedTask(
  fixture: MediaFixture,
  overrides: Partial<Parameters<TaskStore['createTask']>[0]> = {}
): DistillTask {
  const id = overrides.id ?? `task_${Math.random().toString(36).slice(2, 10)}`;
  const subject = overrides.subject ?? '数据结构';
  const course = overrides.course ?? `课程-${id}`;
  const lesson = overrides.lesson ?? `讲次-${id}`;
  const sourceUrl = overrides.sourceUrl ?? `https://example.test/${id}`;
  return fixture.tasks.createTask({
    id,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: lesson,
    subject,
    course,
    lesson,
    day: DAY,
    sourceUrl,
    packId: packIdFor(DAY, course, sourceUrl),
    frameCount: 2,
    segmentCount: 3,
    hasAudio: false,
    ...overrides
  });
}

function seedOfflineChunkTask(fixture: MediaFixture, id: string): DistillTask {
  const course = `离线课程-${id}`;
  const sourceUrl = `https://example.test/offline-${id}`;
  const task = fixture.tasks.createTask({
    id,
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: `离线任务 ${id}`,
    subject: '数据结构',
    course,
    lesson: '离线讲次',
    day: DAY,
    sourceUrl,
    packId: packIdFor(DAY, course, sourceUrl),
    asrProvider: 'local-whisper',
    pendingAudioChunks: 1,
    audioChunkCount: 1,
    audioRecordedSeconds: 1,
    hasAudio: true
  });
  const wav = Buffer.alloc(44 + 16000 * 2, 0);
  const wavRel = fixture.store.writeAudio(DAY, `${id}-audio`, wav, 'wav');
  fixture.store.saveCard({
    id: `card-${id}`,
    day: DAY,
    created: `${DAY}T09:00:00+08:00`,
    track: 'distill',
    course,
    courseUrl: sourceUrl,
    anchorSeconds: 0,
    note: '',
    audio: wavRel,
    transcript: [],
    transcriptStatus: 'pending',
    taskId: task.id,
    width: 64,
    height: 36,
    png: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    )
  } as Parameters<StudyStore['saveCard']>[0]);
  fixture.tasks.recordAudioChunk({
    taskId: task.id,
    cardId: `card-${id}`,
    chunkIndex: 0,
    captureSessionId: `session-${id}`,
    audioRelPath: wavRel,
    startSec: 0,
    endSec: 1,
    asrProvider: 'local-whisper',
    status: 'pending',
    source: 'web-auto-capture'
  });
  return fixture.tasks.getTask(task.id)!;
}

interface PipelineHarness {
  root: string;
  vaultRoot: string;
  storeRoot: string;
  storePath: string;
  draftsDir: string;
  vault: NotesVault;
  taskStore: TaskStore;
  service: DistillPipelineService;
  engine: DistillPipelineEngine;
  calls: Array<{ name: string; taskId: string }>;
  createTask: (overrides?: Partial<Parameters<TaskStore['createTask']>[0]>) => DistillTask;
  schemeIds: () => { privateSchemeId: string; writeSchemeId: string };
  saveScheme: (name: string, schemeSteps: PipelineStep[]) => string;
  close: () => void;
}

function setupPipelineHarness(
  root = makeTempRoot('studydesk-kimi-pipeline-'),
  overrides: {
    engineOverrides?: Partial<DistillPipelineEngine>;
    generateImpl?: (taskId: string) => Promise<AiDraftResult>;
    publishImpl?: (input: { taskId: string; expectedDraftHash: string }) => Promise<AiDraftResult>;
    markDistilledImpl?: (
      taskId: string
    ) => Promise<DistillTaskActionResult> | DistillTaskActionResult;
  } = {}
): PipelineHarness {
  const vaultRoot = path.join(root, 'vault');
  const storeRoot = path.join(root, 'store');
  fs.mkdirSync(storeRoot, { recursive: true });
  const vault = new NotesVault(vaultRoot);
  vault.init();
  const taskStore = new TaskStore(path.join(storeRoot, 'studydesk.db'));
  taskStore.init();
  const draftsDir = defaultDraftsDir(storeRoot);
  const storePath = path.join(root, 'pipelines.json');
  const calls: Array<{ name: string; taskId: string }> = [];
  let draftSeq = 0;

  const generateImpl =
    overrides.generateImpl ??
    (async (taskId: string) => {
      const task = taskStore.getTask(taskId);
      if (!task) return { ok: false, taskId, error: '任务不存在' };
      draftSeq += 1;
      const draftMarkdown = `# 流水线初稿 ${draftSeq}\n\n- 要点 ${draftSeq}\n`;
      const saved = writePrivateDraftVersion({
        draftsDir,
        taskId,
        model: 'fake-llm',
        draftMarkdown
      });
      taskStore.updateTask({
        id: taskId,
        aiDraftPath: saved.draftPath,
        aiDraftModel: 'fake-llm',
        aiDraftAt: saved.createdAt
      });
      return {
        ok: true,
        taskId,
        draftPath: saved.draftPath,
        draftHash: saved.draftHash,
        draftMarkdown,
        publishedToVault: false,
        requiresConfirm: true,
        model: 'fake-llm',
        chars: draftMarkdown.length
      };
    });

  const publishImpl =
    overrides.publishImpl ??
    (async ({ taskId, expectedDraftHash }: { taskId: string; expectedDraftHash: string }) => {
      const pointer = readPrivateDraftPointer(draftsDir, taskId);
      if (!pointer || pointer.draftHash !== expectedDraftHash) {
        return { ok: false, taskId, staleDraft: true, error: 'AI 初稿版本已变化（旧稿）' };
      }
      const snapshot = readPrivateAiDraftVersion(draftsDir, taskId, expectedDraftHash);
      const current = taskStore.getTask(taskId);
      if (!snapshot.ok || !snapshot.draftMarkdown || !current) {
        return { ok: false, taskId, error: '找不到草稿快照' };
      }
      const intent = readVaultPublishIntent(draftsDir, taskId);
      if (!intent) return { ok: false, taskId, error: 'missing pipeline intent' };
      return publishAiDraftToVault(
        {
          notesVault: vault,
          task: current,
          draftMarkdown: snapshot.draftMarkdown,
          model: snapshot.model
        },
        (proof) => recordExclusiveNoteProof(draftsDir, intent, proof)
      );
    });

  const markDistilledImpl =
    overrides.markDistilledImpl ??
    ((taskId: string) => {
      const task = taskStore.getTask(taskId);
      if (!task) return { ok: false, error: '任务不存在' };
      const error = distillCompletionError(vault, task);
      if (error) return { ok: false, error };
      if (task.status === 'distilled') return { ok: true, task };
      const updated = taskStore.updateTask({
        id: taskId,
        status: 'distilled',
        progress: 100,
        progressLabel: '已蒸馏并写回成品笔记'
      });
      return updated ? { ok: true, task: updated } : { ok: false, error: '任务更新失败' };
    });

  const engine: DistillPipelineEngine = {
    getTask: (taskId) => taskStore.getTask(taskId),
    getLlmStatus: () => ({ configured: true }),
    findExistingVaultNote: (taskId) => vault.findDistillNote(taskId)?.relPath ?? null,
    vaultTargetForTask: (task) => {
      const relPath = vault.noteRelPath(
        task.subject.trim() || '未分类',
        task.course.trim() || '未命名课程',
        task.lesson.trim() || task.title.trim() || '未命名讲次',
        'other'
      );
      return { relPath, exists: fs.existsSync(path.join(vaultRoot, ...relPath.split('/'))) };
    },
    transcribe: async (taskId) => {
      calls.push({ name: 'transcribe', taskId });
      const task = taskStore.getTask(taskId)!;
      const pending = (task.pendingAudioChunks ?? 0) + (task.failedAudioChunks ?? 0);
      if (pending <= 0) return { ok: true, task, processedChunks: 0, failedChunks: 0 };
      const updated = taskStore.updateTask({
        id: taskId,
        status: 'ready_for_agent',
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        segmentCount: (task.segmentCount ?? 0) + 1
      });
      return { ok: true, task: updated ?? task, processedChunks: pending, failedChunks: 0 };
    },
    generateAiDraft: async (taskId) => {
      calls.push({ name: 'generate', taskId });
      return generateImpl(taskId);
    },
    publishAiDraft: async (input) => {
      calls.push({ name: 'publish', taskId: input.taskId });
      return publishImpl(input);
    },
    markDistilled: (taskId) => {
      calls.push({ name: 'mark', taskId });
      return markDistilledImpl(taskId);
    },
    readLatestDraftHash: async (taskId) =>
      readPrivateDraftPointer(draftsDir, taskId)?.draftHash ?? null,
    ...createVaultPublishRecoveryHooks({ draftsDir, vault }),
    ...overrides.engineOverrides
  };

  const service = new DistillPipelineService({ storePath, engine });
  return {
    root,
    vaultRoot,
    storeRoot,
    storePath,
    draftsDir,
    vault,
    taskStore,
    service,
    engine,
    calls,
    createTask: (overrides = {}) => {
      const id = overrides.id ?? `task_${Math.random().toString(36).slice(2, 10)}`;
      const subject = overrides.subject ?? '数据结构';
      const course = overrides.course ?? `课程-${id}`;
      const lesson = overrides.lesson ?? `讲次-${id}`;
      const sourceUrl = overrides.sourceUrl ?? `https://example.test/${id}`;
      return taskStore.createTask({
        id,
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: lesson,
        subject,
        course,
        lesson,
        day: DAY,
        sourceUrl,
        packId: packIdFor(DAY, course, sourceUrl),
        frameCount: 2,
        segmentCount: 3,
        hasAudio: false,
        ...overrides
      });
    },
    schemeIds: () => {
      const pipelines = service.getCatalogSnapshot().pipelines;
      return {
        privateSchemeId: pipelines.find((p) => p.id === 'pipeline-private-draft')!.id,
        writeSchemeId: pipelines.find((p) => p.id === 'pipeline-write-vault')!.id
      };
    },
    saveScheme: (name, schemeSteps) => {
      const saved = service.savePipeline({ name, steps: schemeSteps });
      if (!saved.ok || !saved.pipeline) throw new Error(saved.error || 'save failed');
      return saved.pipeline.id;
    },
    close: () => {
      service.dispose();
      taskStore.close();
    }
  };
}

describe('P1 #1 draft ownership & pack binding (SOL #1)', () => {
  it('rejects a late draft when the task pack changed from null to pack B during generation', async () => {
    const gate = deferred<string>();
    const started = deferred<void>();
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => {
        started.resolve();
        const markdown = await gate.promise;
        return {
          ok: true,
          taskId: task.id,
          draftMarkdown: markdown,
          model: 'mock-llm',
          chars: markdown.length
        };
      }
    });
    try {
      const task = seedTask(fixture, { packId: null });
      const pending = fixture.service.generateAiDraft(task.id);
      await started.promise;
      const packB = packIdFor(DAY, task.course, `${task.sourceUrl}?b=1`);
      fixture.tasks.updateTask({ id: task.id, packId: packB });
      gate.resolve('# 空 pack 时期生成的旧稿 A\n\n- 属于空素材上下文\n');
      const result = await pending;
      expect(result.ok).toBe(false);

      const live = fixture.tasks.getTask(task.id)!;
      expect(live.packId).toBe(packB);
      expect(readPrivateDraftPointer(fixture.draftsDir, task.id)).toBeNull();
      expect(live.aiDraftPath ?? null).toBeNull();
      expect(fixture.vault.listNotes()).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('out-of-order completion A after B never overwrites latest.json or task.aiDraftPath', async () => {
    const firstGate = deferred<string>();
    const firstStarted = deferred<void>();
    let generation = 0;
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => {
        generation += 1;
        const mine = generation;
        if (mine === 1) {
          firstStarted.resolve();
          const markdown = await firstGate.promise;
          return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-llm' };
        }
        const markdown = '# 草稿 B（后发先至）\n\n- 新版本 B\n';
        return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-llm' };
      }
    });
    try {
      const task = seedTask(fixture);
      const serviceAny = fixture.service as unknown as {
        generateAiDraft: (
          taskId: string,
          options?: { expectedPackId?: string | null; allowConcurrent?: boolean }
        ) => Promise<AiDraftResult>;
      };
      const pA = serviceAny.generateAiDraft(task.id, { allowConcurrent: true });
      await firstStarted.promise;
      const resultB = await serviceAny.generateAiDraft(task.id, { allowConcurrent: true });
      firstGate.resolve('# 草稿 A（迟到）\n\n- 旧版本 A\n');
      const resultA = await pA;

      expect(resultB.ok).toBe(true);
      expect(resultA.ok).toBe(false);
      const pointer = readPrivateDraftPointer(fixture.draftsDir, task.id);
      expect(pointer?.draftHash).toBe(resultB.draftHash);
      expect(fixture.tasks.getTask(task.id)?.aiDraftPath).toBe(resultB.draftPath);
    } finally {
      await fixture.close();
    }
  });

  it('concurrent generateAiDraft calls on the same task reject re-entry before awaiting LLM', async () => {
    const gate = deferred<string>();
    const started = deferred<void>();
    let calls = 0;
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => {
        calls += 1;
        if (calls === 1) {
          started.resolve();
          await gate.promise;
        }
        const markdown = calls === 1 ? '# 第一次草稿\n\n- A\n' : '# 并发第二次草稿\n\n- B\n';
        return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-llm' };
      }
    });
    try {
      const task = seedTask(fixture);
      const first = fixture.service.generateAiDraft(task.id);
      await started.promise;
      const second = await fixture.service.generateAiDraft(task.id);
      expect(second.ok).toBe(false);
      expect(calls).toBe(1);
      gate.resolve('# 草稿\n\n- 内容\n');
      const firstResult = await first;
      expect(firstResult.ok).toBe(true);
    } finally {
      gate.resolve('# 草稿\n\n- 内容\n');
      await fixture.close();
    }
  });

  it('rejects publishing when expectedPackId differs from the task pack', async () => {
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => ({
        ok: true,
        taskId: task.id,
        draftMarkdown: '# 草稿\n\n- 正文\n',
        model: 'mock-llm'
      })
    });
    try {
      const task = seedTask(fixture);
      const gen = await fixture.service.generateAiDraft(task.id);
      expect(gen.ok).toBe(true);
      const wrongPack = packIdFor(DAY, '别的课程', 'https://example.test/other');
      const pub = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: gen.draftHash!,
        expectedPackId: wrongPack
      } as Parameters<VideoDistillServiceImpl['publishAiDraft']>[0]);
      expect(pub.ok).toBe(false);
      expect(fixture.vault.listNotes()).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('never publishes a draft snapshot created under a different pack binding', async () => {
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => ({
        ok: true,
        taskId: task.id,
        draftMarkdown: task.packId ? '# pack B 稿\n\n- B\n' : '# 空 pack 稿\n\n- A\n',
        model: 'mock-llm'
      })
    });
    try {
      const task = seedTask(fixture, { packId: null });
      const genA = await fixture.service.generateAiDraft(task.id);
      expect(genA.ok).toBe(true);
      const packB = packIdFor(DAY, task.course, `${task.sourceUrl}?packB`);
      fixture.tasks.updateTask({ id: task.id, packId: packB });

      const pubA = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: genA.draftHash!
      });
      expect(pubA.ok).toBe(false);
      expect(fixture.vault.listNotes()).toHaveLength(0);
    } finally {
      await fixture.close();
    }
  });

  it('generateAiDraftForTask with strict pack binding does not fall back to another pack by URL/course', async () => {
    const root = makeTempRoot('studydesk-kimi-pack-fallback-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vault = new NotesVault(path.join(root, 'vault'));
    vault.init();
    const settings: StudyDeskSettings = JSON.parse(
      JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)
    ) as StudyDeskSettings;
    settings.llm = {
      enabled: true,
      baseUrl: '',
      apiKey: 'test-key',
      model: 'mock-model'
    };
    let llmHits = 0;
    const server = http.createServer((_req, res) => {
      llmHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '# 不应生成的草稿' } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    settings.llm.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const task = {
      id: 'task-null-pack',
      packId: null,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: '空 pack 任务',
      subject: '数据结构',
      course: '数据结构课程',
      lesson: '第 1 讲',
      sourceUrl: 'https://example.test/lesson-1',
      day: DAY
    } as DistillTask;
    let manifestRequested: unknown = 'not-called';
    try {
      const result = await generateAiDraftForTask({
        task,
        store,
        vpmService: {
          getManifest: (pack) => {
            manifestRequested = pack;
            throw new Error('unexpected manifest read');
          },
          listPacks: () => ({
            packs: [
              {
                pack: 'pack-other',
                capture: {
                  day: DAY,
                  course: task.course,
                  course_url: task.sourceUrl,
                  card_ids: []
                }
              } as never
            ]
          }),
          getTranscript: () => ({ segments: [{ start: 0, text: '不应被读取的 B 转写' }] })
        },
        notesVault: vault,
        settings,
        draftsDir: path.join(root, 'drafts'),
        strictPackBinding: true
      } as Parameters<typeof generateAiDraftForTask>[0]);
      expect(result.ok).toBe(false);
      expect(llmHits).toBe(0);
      expect(manifestRequested).toBe('not-called');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});

describe('P1 #2 task mutual exclusion across pipeline, retry and manual entries (SOL #2)', () => {
  it('rejects concurrent retryRun calls that overlap at an awaited preflight step', async () => {
    const harness = setupPipelineHarness();
    try {
      let failWrite = true;
      const publish = harness.engine.publishAiDraft;
      harness.engine.publishAiDraft = async (input) => {
        if (failWrite) {
          failWrite = false;
          harness.calls.push({ name: 'publish', taskId: input.taskId });
          return { ok: false, taskId: input.taskId, error: '第一次写入失败' };
        }
        return publish(input);
      };
      const task = harness.createTask();
      const first = await harness.service.startRun({
        pipelineId: harness.schemeIds().writeSchemeId,
        taskId: task.id
      });
      expect(first.ok).toBe(false);

      const [retryA, retryB] = await Promise.all([
        harness.service.retryRun(first.run!.id),
        harness.service.retryRun(first.run!.id)
      ]);
      expect([retryA.ok, retryB.ok].filter(Boolean)).toHaveLength(1);
      expect([retryA.ok, retryB.ok].filter((ok) => !ok)).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it('rejects startRun while retryRun is suspended before its first run registration', async () => {
    const gate = deferred<void>();
    const harness = setupPipelineHarness();
    try {
      const schemeId = harness.saveScheme('草稿+写入', steps('ai_draft', 'write_vault'));
      let failWrite = true;
      const publish = harness.engine.publishAiDraft;
      harness.engine.publishAiDraft = async (input) => {
        if (failWrite) {
          failWrite = false;
          harness.calls.push({ name: 'publish', taskId: input.taskId });
          return { ok: false, taskId: input.taskId, error: '写入失败' };
        }
        return publish(input);
      };
      harness.engine.readLatestDraftHash = async (taskId) => {
        const callsSoFar = harness.calls.filter((c) => c.name === 'publish').length;
        if (callsSoFar === 1) await gate.promise;
        return readPrivateDraftPointer(harness.draftsDir, taskId)?.draftHash ?? null;
      };
      const task = harness.createTask();
      const failed = await harness.service.startRun({ pipelineId: schemeId, taskId: task.id });
      expect(failed.ok).toBe(false);

      const retryPromise = harness.service.retryRun(failed.run!.id);
      const startPromise = harness.service.startRun({ pipelineId: schemeId, taskId: task.id });
      gate.resolve();
      const [retried, started] = await Promise.all([retryPromise, startPromise]);
      expect([retried.ok, started.ok].filter(Boolean)).toHaveLength(1);
    } finally {
      gate.resolve();
      harness.close();
    }
  });

  it('keeps a retried run bound to source.packId and refuses a task rebound to another pack', async () => {
    const harness = setupPipelineHarness();
    try {
      const schemeId = harness.saveScheme('仅初稿', steps('ai_draft'));
      let failOnce = true;
      harness.engine.generateAiDraft = async (taskId) => {
        harness.calls.push({ name: 'generate', taskId });
        if (failOnce) {
          failOnce = false;
          return { ok: false, taskId, error: 'LLM 暂时失败' };
        }
        return {
          ok: true,
          taskId,
          draftHash: 'a'.repeat(64),
          publishedToVault: false
        };
      };
      const task = harness.createTask();
      const failed = await harness.service.startRun({ pipelineId: schemeId, taskId: task.id });
      expect(failed.ok).toBe(false);
      expect(failed.run?.packId).toBe(task.packId);

      harness.taskStore.updateTask({
        id: task.id,
        packId: packIdFor(DAY, '别的课', 'https://other')
      });
      const retried = await harness.service.retryRun(failed.run!.id);
      expect(retried.ok).toBe(false);
      expect(harness.calls.filter((c) => c.name === 'generate')).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it('rejects pipeline start while manual ASR holds the same task, without blocking another task', async () => {
    const root = makeTempRoot('studydesk-kimi-asr-vs-pipeline-');
    const asrStarted = deferred<void>();
    const asrGate = deferred<void>();
    const fixture = createMediaService(root, {
      generateAiDraft: async (task) => ({
        ok: true,
        taskId: task.id,
        draftMarkdown: '# 另一任务草稿\n\n- 内容\n',
        model: 'mock-llm'
      })
    });
    fixture.ctx.transcriber.transcribe = async () => {
      asrStarted.resolve();
      await asrGate.promise;
      return {
        ok: true,
        segments: [{ time: 0, text: '离线片段' }],
        engine: 'fake-asr',
        detail: 'fake-asr'
      };
    };
    const pipelineStorePath = path.join(root, 'pipelines-shared.json');
    const draftsDir = fixture.draftsDir;
    const engine: DistillPipelineEngine = {
      getTask: (id) => fixture.tasks.getTask(id),
      getLlmStatus: () => ({ configured: true }),
      findExistingVaultNote: (id) => fixture.vault.findDistillNote(id)?.relPath ?? null,
      vaultTargetForTask: (task) => {
        const relPath = fixture.vault.noteRelPath(
          task.subject || '未分类',
          task.course || '课程',
          task.lesson || task.title || '讲次',
          'other'
        );
        return { relPath, exists: fs.existsSync(path.join(fixture.vaultRoot, relPath)) };
      },
      transcribe: (id) => fixture.service.runOfflineAsr(id),
      generateAiDraft: (id) => fixture.service.generateAiDraft(id),
      publishAiDraft: (input) => fixture.service.publishAiDraft(input),
      markDistilled: (id) => {
        const t = fixture.tasks.getTask(id)!;
        const err = distillCompletionError(fixture.vault, t);
        if (err) return { ok: false, error: err };
        const updated = fixture.tasks.updateTask({ id: id, status: 'distilled', progress: 100 });
        return { ok: true, task: updated ?? t };
      },
      readLatestDraftHash: async (id) => readPrivateDraftPointer(draftsDir, id)?.draftHash ?? null
    };
    const pipeline = new DistillPipelineService({ storePath: pipelineStorePath, engine });
    try {
      const taskA = seedOfflineChunkTask(fixture, 'task_asr_busy');
      const taskB = seedTask(fixture, { id: 'task_free_other' });

      const asrPromise = fixture.service.runOfflineAsr(taskA.id);
      await asrStarted.promise;

      const startA = await pipeline.startRun({
        pipelineId: 'pipeline-private-draft',
        taskId: taskA.id
      });
      expect(startA.ok).toBe(false);
      expect(startA.run).toBeUndefined();

      const startB = await pipeline.startRun({
        pipelineId: 'pipeline-private-draft',
        taskId: taskB.id
      });
      expect(startB.ok, startB.error).toBe(true);

      asrGate.resolve();
      await asrPromise;
    } finally {
      asrGate.resolve();
      pipeline.dispose();
      await fixture.close();
    }
  });

  it('rejects manual ASR / generate / publish on a task while pipeline holds that task', async () => {
    const root = makeTempRoot('studydesk-kimi-pipeline-vs-manual-');
    const draftStarted = deferred<void>();
    const draftGate = deferred<void>();
    let llmCalls = 0;
    const fixture = createMediaService(root, {
      generateAiDraft: async (task) => {
        llmCalls += 1;
        if (llmCalls === 1) {
          draftStarted.resolve();
          await draftGate.promise;
        }
        const markdown = '# 流水线私有初稿\n\n- 要点\n';
        return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-llm' };
      }
    });
    const draftsDir = fixture.draftsDir;
    const engine: DistillPipelineEngine = {
      getTask: (id) => fixture.tasks.getTask(id),
      getLlmStatus: () => ({ configured: true }),
      findExistingVaultNote: (id) => fixture.vault.findDistillNote(id)?.relPath ?? null,
      vaultTargetForTask: (task) => {
        const relPath = fixture.vault.noteRelPath(
          task.subject || '未分类',
          task.course || '课程',
          task.lesson || task.title || '讲次',
          'other'
        );
        return { relPath, exists: fs.existsSync(path.join(fixture.vaultRoot, relPath)) };
      },
      transcribe: (id) => fixture.service.runOfflineAsr(id),
      generateAiDraft: (id) => fixture.service.generateAiDraft(id),
      publishAiDraft: (input) => fixture.service.publishAiDraft(input),
      markDistilled: (id) => {
        const t = fixture.tasks.getTask(id)!;
        const err = distillCompletionError(fixture.vault, t);
        if (err) return { ok: false, error: err };
        const updated = fixture.tasks.updateTask({ id: id, status: 'distilled', progress: 100 });
        return { ok: true, task: updated ?? t };
      },
      readLatestDraftHash: async (id) => readPrivateDraftPointer(draftsDir, id)?.draftHash ?? null
    };
    const pipeline = new DistillPipelineService({
      storePath: path.join(root, 'pipelines.json'),
      engine
    });
    try {
      const task = seedTask(fixture);
      const runPromise = pipeline.startRun({
        pipelineId: 'pipeline-write-vault',
        taskId: task.id
      });
      await draftStarted.promise;

      const manualDraft = await fixture.service.generateAiDraft(task.id);
      const manualAsr = await fixture.service.runOfflineAsr(task.id);
      const manualPublish = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: 'd'.repeat(64)
      });
      expect(manualDraft.ok).toBe(false);
      expect(manualAsr.ok).toBe(false);
      expect(manualPublish.ok).toBe(false);
      expect(llmCalls).toBe(1);

      draftGate.resolve();
      const runResult = await runPromise;
      expect(runResult.ok, runResult.error).toBe(true);
      expect(llmCalls).toBe(1);
    } finally {
      draftGate.resolve();
      pipeline.dispose();
      await fixture.close();
    }
  });
});

describe('P1 #3 Vault written but completion not registered (SOL #3)', () => {
  it('recovers by completing registration only after markDistilled failure, without re-calling LLM or publish', async () => {
    let failMark = true;
    const harness = setupPipelineHarness(undefined, {
      markDistilledImpl: (taskId) => {
        if (failMark) return { ok: false, error: '模拟完成登记失败（写盘后崩溃/IO 异常）' };
        const task = harness.taskStore.getTask(taskId)!;
        const updated = harness.taskStore.updateTask({
          id: taskId,
          status: 'distilled',
          progress: 100
        });
        return { ok: true, task: updated ?? task };
      }
    });
    try {
      const task = harness.createTask();
      const { writeSchemeId } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeSchemeId,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      expect(first.error).toContain('标记任务完成失败');
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');
      const noteBefore = fs.readFileSync(
        path.join(harness.vaultRoot, ...harness.vault.listNotes()[0]!.relPath.split('/')),
        'utf8'
      );
      const generateBefore = harness.calls.filter((c) => c.name === 'generate').length;
      const publishBefore = harness.calls.filter((c) => c.name === 'publish').length;

      failMark = false;
      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok, retried.error).toBe(true);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('distilled');
      expect(harness.calls.filter((c) => c.name === 'generate')).toHaveLength(generateBefore);
      expect(harness.calls.filter((c) => c.name === 'publish')).toHaveLength(publishBefore);
      expect(
        fs.readFileSync(
          path.join(harness.vaultRoot, ...harness.vault.listNotes()[0]!.relPath.split('/')),
          'utf8'
        )
      ).toBe(noteBefore);
    } finally {
      harness.close();
    }
  });

  it('refuses recovery without overwriting when the user edited the Vault note after write', async () => {
    let failMark = true;
    const harness = setupPipelineHarness(undefined, {
      markDistilledImpl: (taskId) => {
        if (failMark) return { ok: false, error: '模拟 markDistilled 失败' };
        const task = harness.taskStore.getTask(taskId)!;
        return {
          ok: true,
          task:
            harness.taskStore.updateTask({ id: taskId, status: 'distilled', progress: 100 }) ?? task
        };
      }
    });
    try {
      const task = harness.createTask();
      const { writeSchemeId } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeSchemeId,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      const noteSummary = harness.vault.listNotes()[0]!;
      const noteAbs = path.join(harness.vaultRoot, ...noteSummary.relPath.split('/'));
      const edited = `${fs.readFileSync(noteAbs, 'utf8')}\n用户手动补充了一段心得。\n`;
      fs.writeFileSync(noteAbs, edited, 'utf8');

      failMark = false;
      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok).toBe(false);
      expect(retried.error ?? '').not.toContain('已有 Vault 成品笔记');
      expect(harness.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');
      expect(fs.readFileSync(noteAbs, 'utf8')).toBe(edited);
    } finally {
      harness.close();
    }
  });

  it('refuses recovery when task pack changed or note belongs to another task/pack', async () => {
    let failMark = true;
    const harness = setupPipelineHarness(undefined, {
      markDistilledImpl: () =>
        failMark
          ? { ok: false, error: '模拟 markDistilled 失败' }
          : { ok: false, error: '不应调用' }
    });
    try {
      const task = harness.createTask();
      const { writeSchemeId } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeSchemeId,
        taskId: task.id
      });
      expect(first.ok).toBe(false);

      harness.taskStore.updateTask({
        id: task.id,
        packId: packIdFor(DAY, '另一课程', 'https://example.test/rebound')
      });
      failMark = false;
      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok).toBe(false);
      expect(retried.error ?? '').not.toContain('已有 Vault 成品笔记');
      expect(harness.calls.filter((c) => c.name === 'publish')).toHaveLength(1);
      expect(harness.vault.listNotes()).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it('a fresh startRun after run records were lost still recovers via durable intent+receipt instead of failing existing_note', async () => {
    let failMark = true;
    const root = makeTempRoot('studydesk-kimi-fresh-start-recovery-');
    const makeHarness = () =>
      setupPipelineHarness(root, {
        markDistilledImpl: (taskId) => {
          if (failMark) return { ok: false, error: '模拟崩溃前 markDistilled 失败' };
          const task = harness.taskStore.getTask(taskId)!;
          const updated = harness.taskStore.updateTask({
            id: taskId,
            status: 'distilled',
            progress: 100
          });
          return { ok: true, task: updated ?? task };
        }
      });
    const harness = makeHarness();
    try {
      const task = harness.createTask();
      const { writeSchemeId } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeSchemeId,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      // Simulate losing the catalog run history (e.g. 60-run ring buffer eviction or fresh catalog file)
      // while pipelines journal intent+receipt persist on disk.
      fs.rmSync(harness.storePath, { force: true });

      failMark = false;
      const restarted = new DistillPipelineService({
        storePath: harness.storePath,
        engine: harness.engine
      });
      try {
        const fresh = await restarted.startRun({
          pipelineId: 'pipeline-write-vault',
          taskId: task.id
        });
        expect(fresh.ok, fresh.error).toBe(true);
        expect(harness.calls.filter((c) => c.name === 'generate')).toHaveLength(1);
        expect(harness.calls.filter((c) => c.name === 'publish')).toHaveLength(1);
        expect(harness.vault.listNotes()).toHaveLength(1);
      } finally {
        restarted.dispose();
      }
    } finally {
      harness.close();
    }
  });
});

describe('HTTP routes and cancel edge cases for P1 ownership & lease', () => {
  it('uses the resolved task lease for HTTP mutations through both pack aliases and taskId', async () => {
    const root = makeTempRoot('studydesk-http-lease-');
    const draftStarted = deferred<void>();
    const draftGate = deferred<void>();
    const fixture = createMediaService(root, {
      generateAiDraft: async (task) => {
        if (task.id === 'leased-http-task') {
          draftStarted.resolve();
          await draftGate.promise;
        } else {
          throw new Error('synthetic generation exception');
        }
        return {
          ok: true,
          taskId: task.id,
          draftMarkdown: '# 草稿\n\n- 要点\n',
          model: 'mock-llm'
        };
      }
    });
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = http.createServer((req, res) => {
      void fixture.routes
        .match(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'))
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end();
          }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const pipeline = new DistillPipelineService({
      storePath: path.join(root, 'pipelines.json'),
      engine: {
        getTask: (id) => fixture.tasks.getTask(id),
        getLlmStatus: () => ({ configured: true }),
        findExistingVaultNote: (id) => fixture.vault.findDistillNote(id)?.relPath ?? null,
        vaultTargetForTask: () => null,
        transcribe: (id) => fixture.service.runOfflineAsr(id),
        generateAiDraft: (id, packId) =>
          fixture.service.generateAiDraft(id, { expectedPackId: packId }),
        publishAiDraft: (input) => fixture.service.publishAiDraft(input),
        markDistilled: (id) => ({ ok: true, task: fixture.tasks.getTask(id)! }),
        readLatestDraftHash: async (id) =>
          readPrivateDraftPointer(fixture.draftsDir, id)?.draftHash ?? null
      }
    });

    try {
      const task = seedTask(fixture, { id: 'leased-http-task' });
      const runPromise = pipeline.startRun({
        pipelineId: 'pipeline-private-draft',
        taskId: task.id
      });
      await draftStarted.promise;

      const send = (target: string, patch?: Record<string, unknown>) =>
        fetch(`${baseUrl}/api/tasks/${target}`, {
          method: patch ? 'PATCH' : 'DELETE',
          signal: AbortSignal.timeout(5000),
          ...(patch
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }
            : {})
        });
      const taskBefore = fixture.tasks.getTask(task.id);
      const changed = vi.fn();
      const unsubscribe = fixture.ctx.events.on('tasks:changed', changed);
      const cancelSpy = vi.spyOn(fixture.service, 'cancelTask');
      for (const target of [task.id, task.packId!, `by-pack/${task.packId}`]) {
        for (const patch of [
          { packId: 'pack-other-http', progressLabel: 'must not commit' },
          { packId: null },
          { status: 'distilled' },
          { frameCount: 77 }
        ]) {
          expect((await send(target, patch)).status).toBe(409);
        }
      }
      expect((await send(task.id)).status).toBe(409);
      expect((await send(task.packId!)).status).toBe(409);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(fixture.tasks.getTask(task.id)).toEqual(taskBefore);
      unsubscribe();

      expect((await send(`by-pack/${task.packId}`, { progressLabel: 'allowed' })).status).toBe(200);
      expect(fixture.tasks.getTask(task.id)?.progressLabel).toBe('allowed');

      const other = seedTask(fixture, { packId: task.packId });
      const ambiguous = await send(task.packId!, { packId: 'keep-both' });
      expect(ambiguous.status).toBe(409);
      expect((await ambiguous.json()).candidates).toEqual(
        expect.arrayContaining([task.id, other.id])
      );
      expect((await fixture.service.generateAiDraft(other.id)).error).toContain(
        'synthetic generation exception'
      );
      expect((await send(other.id, { packId: 'other-after-exception' })).status).toBe(200);

      // HTTP POST ai-draft during pipeline draft is rejected by shared lease.
      const genResp = await fetch(`${baseUrl}/api/tasks/${task.id}/ai-draft`, { method: 'POST' });
      expect(genResp.status).toBe(422);

      draftGate.resolve();
      const runResult = await runPromise;
      expect(runResult.ok, runResult.error).toBe(true);
      expect(runResult.run?.packId).toBe(task.packId);
      expect((await send(`by-pack/${task.packId}`, { packId: 'after-release' })).status).toBe(200);
      expect(fixture.tasks.getTask(task.id)?.packId).toBe('after-release');
    } finally {
      draftGate.resolve();
      pipeline.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fixture.close();
    }
  });

  it('task cancellation while LLM is in flight invalidates generation seq so cancelled task never gets a new draft pointer', async () => {
    const gate = deferred<string>();
    const started = deferred<void>();
    const fixture = createMediaService(makeTempRoot(), {
      generateAiDraft: async (task) => {
        started.resolve();
        const markdown = await gate.promise;
        return { ok: true, taskId: task.id, draftMarkdown: markdown, model: 'mock-llm' };
      }
    });
    try {
      const task = seedTask(fixture);
      const pending = fixture.service.generateAiDraft(task.id);
      await started.promise;
      const cancelled = fixture.service.cancelTask(task.id);
      expect(cancelled.ok).toBe(true);
      gate.resolve('# 迟到草稿\n\n- 不应写入已取消任务\n');
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(readPrivateDraftPointer(fixture.draftsDir, task.id)).toBeNull();
      expect(fixture.tasks.getTask(task.id)?.aiDraftPath ?? null).toBeNull();
    } finally {
      gate.resolve('# 兜底\n');
      await fixture.close();
    }
  });

  it('empty pack task that materializes into pack B mid-pipeline stops before draft write and before Vault write', async () => {
    const harness = setupPipelineHarness();
    try {
      const task = harness.createTask({ packId: null, segmentCount: 3 });
      const schemeId = harness.saveScheme('私有初稿', [{ kind: 'ai_draft', enabled: true }]);
      harness.engine.generateAiDraft = async (taskId) => {
        harness.calls.push({ name: 'generate', taskId });
        harness.taskStore.updateTask({
          id: taskId,
          packId: packIdFor(DAY, '后来物化的课程', 'https://example.test/materialized-b')
        });
        return {
          ok: true,
          taskId,
          draftHash: 'e'.repeat(64),
          draftMarkdown: '# 空 pack 稿',
          publishedToVault: false
        };
      };
      const result = await harness.service.startRun({ pipelineId: schemeId, taskId: task.id });
      expect(result.ok).toBe(false);
      expect(result.run?.packId).toBeNull();
      expect(result.error).toContain('素材绑定已变化');
      expect(harness.vault.listNotes()).toHaveLength(0);
    } finally {
      harness.close();
    }
  });
});

describe('private draft material and commit identity', () => {
  const markdown = '# Synthetic draft\n\n- Stable model response';
  const options = {
    generateAiDraft: async (task: DistillTask) => ({
      ok: true,
      taskId: task.id,
      draftMarkdown: markdown
    }),
    getDefaultAsrProvider: () => 'local-whisper' as const,
    finalChunkGraceMs: 0
  };

  function confirm(fixture: MediaFixture, draft: AiDraftResult) {
    return fixture.service.publishAiDraft({
      taskId: draft.taskId,
      expectedDraftHash: draft.draftHash,
      expectedDraftId: draft.draftId
    });
  }

  function frame(color: number): Buffer {
    const png = new PNG({ width: 16, height: 16 });
    png.data.fill(color);
    return PNG.sync.write(png, { deflateLevel: 0 });
  }

  function saveFrame(
    fixture: MediaFixture,
    task: DistillTask,
    id: string,
    sharedImageRel?: string
  ) {
    return fixture.store.saveCard({
      id,
      day: task.day,
      created: `${task.day}T00:00:00Z`,
      source: 'webview',
      track: 'distill',
      course: task.course,
      courseUrl: task.sourceUrl,
      taskId: task.id,
      anchorSeconds: 0,
      png: frame(70),
      width: 16,
      height: 16,
      ...(sharedImageRel ? { sharedImageRel } : {})
    });
  }

  it('invalidates a same-size, same-mtime replacement of a shared pack frame and publishes a newly bound draft', async () => {
    const fixture = createMediaService(makeTempRoot(), options);
    const task = seedTask(fixture);
    const sibling = seedTask(fixture, {
      packId: task.packId,
      course: task.course,
      sourceUrl: task.sourceUrl
    });
    const unrelated = seedTask(fixture);
    const shared = saveFrame(fixture, sibling, 'sibling-frame');
    const duplicate = saveFrame(fixture, task, 'shared-frame', shared.card.image);
    const outside = saveFrame(fixture, unrelated, 'unrelated-frame');
    fs.unlinkSync(outside.imagePath);
    const writeAtSameTime = (bytes: Buffer) => {
      const seconds = 1_700_000_000;
      fs.writeFileSync(shared.imagePath, bytes);
      fs.utimesSync(shared.imagePath, seconds, seconds);
    };
    try {
      expect(duplicate.imagePath).toBe(shared.imagePath);
      writeAtSameTime(frame(70));
      const open = vi.spyOn(fs.promises, 'open');
      let old: AiDraftResult;
      try {
        old = await fixture.service.generateAiDraft(task.id);
        expect(open.mock.calls.map(([file]) => fs.realpathSync(String(file)))).toEqual([
          fs.realpathSync(shared.imagePath),
          fs.realpathSync(shared.imagePath)
        ]);
      } finally {
        open.mockRestore();
      }
      expect(old.ok, old.error).toBe(true);
      const siblingDraft = await fixture.service.generateAiDraft(sibling.id);
      expect(siblingDraft.ok).toBe(true);
      expect(siblingDraft.draftId).not.toBe(old.draftId);
      writeAtSameTime(frame(70));
      expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
        requiresConfirm: true,
        draftId: old.draftId
      });
      const stat = fs.statSync(shared.imagePath);
      const cards = fixture.store.listAllWithMeta();
      writeAtSameTime(frame(99));
      expect(fs.statSync(shared.imagePath)).toMatchObject({
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino
      });
      expect(fixture.store.listAllWithMeta()).toEqual(cards);
      expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
        ok: false,
        staleDraft: true
      });
      expect(await fixture.service.readAiDraft(sibling.id)).toMatchObject({
        ok: false,
        staleDraft: true
      });
      expect(await confirm(fixture, old)).toMatchObject({ ok: false, staleDraft: true });
      expect(fixture.vault.listNotes()).toHaveLength(0);
      const replacement = await fixture.service.generateAiDraft(task.id);
      expect(replacement).toMatchObject({
        ok: true,
        requiresConfirm: true,
        draftHash: old.draftHash
      });
      expect(replacement.draftId).not.toBe(old.draftId);
      expect((await confirm(fixture, old)).ok).toBe(false);
      const published = await confirm(fixture, replacement);
      expect(published).toMatchObject({ ok: true, publishedToVault: true });
      expect(fs.readFileSync(published.absPath!, 'utf8')).toContain(markdown);
      expect(fixture.vault.listNotes()).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it('rejects missing and unreadable frames and discards output if frame bytes change while the model runs', async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const generate = vi.fn(async (task: DistillTask) => {
      started.resolve();
      await release.promise;
      return options.generateAiDraft(task);
    });
    const fixture = createMediaService(makeTempRoot(), { generateAiDraft: generate });
    const task = seedTask(fixture);
    const { imagePath } = saveFrame(fixture, task, 'changing-frame');
    try {
      fs.unlinkSync(imagePath);
      expect((await fixture.service.generateAiDraft(task.id)).ok).toBe(false);
      fs.writeFileSync(imagePath, frame(70), { mode: 0 });
      expect((await fixture.service.generateAiDraft(task.id)).ok).toBe(false);
      expect(generate).not.toHaveBeenCalled();
      fs.chmodSync(imagePath, 0o600);
      const run = fixture.service.generateAiDraft(task.id);
      await started.promise;
      fs.writeFileSync(imagePath, frame(99));
      release.resolve();
      expect(await run).toMatchObject({ ok: false, error: expect.stringContaining('素材已变化') });
      expect(readPrivateDraftPointer(fixture.draftsDir, task.id)).toBeNull();
      expect(fixture.tasks.getTask(task.id)?.aiDraftPath).toBeNull();
      const fresh = await fixture.service.generateAiDraft(task.id);
      expect(fresh.ok).toBe(true);
      for (const remove of [false, true]) {
        if (remove) fs.unlinkSync(imagePath);
        else fs.chmodSync(imagePath, 0);
        expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
          ok: false,
          staleDraft: true
        });
        expect(await confirm(fixture, fresh)).toMatchObject({ ok: false, staleDraft: true });
      }
      expect(fixture.vault.listNotes()).toHaveLength(0);
    } finally {
      release.resolve();
      await fixture.close();
    }
  });

  it('reads a pre-frame-binding snapshot as history and requires a new confirmation', async () => {
    const fixture = createMediaService(makeTempRoot(), options);
    const task = seedTask(fixture);
    try {
      const generationSeq = fixture.tasks.claimDraftGenerationSeq(task.id, task.packId!)!;
      const old = writePrivateDraftVersion({
        draftsDir: fixture.draftsDir,
        taskId: task.id,
        packId: task.packId,
        generationSeq,
        model: 'synthetic',
        draftMarkdown: markdown,
        materialVersion: 'a'.repeat(64)
      });
      expect(
        fixture.tasks.updateDraftPointerIfCurrent({
          id: task.id,
          expectedPackId: task.packId!,
          expectedGenerationSeq: generationSeq,
          aiDraftPath: old.draftPath,
          aiDraftModel: 'synthetic',
          aiDraftAt: old.createdAt
        })
      ).toBe(true);
      const history = await fixture.service.readAiDraft(task.id);
      expect(history).toMatchObject({ ok: true, requiresConfirm: false, draftMarkdown: markdown });
      expect(await confirm(fixture, history)).toMatchObject({ ok: false, staleDraft: true });
      const fresh = await fixture.service.generateAiDraft(task.id);
      expect(fresh).toMatchObject({
        ok: true,
        draftHash: history.draftHash,
        requiresConfirm: true
      });
      expect((await confirm(fixture, fresh)).ok).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('protects Vault writes after frame byte changes as needs-review while unchanged-material new drafts still recover', async () => {
    const generate = vi.fn(options.generateAiDraft);
    const fixture = createMediaService(makeTempRoot(), { generateAiDraft: generate });
    const mark = vi.fn((id: string): DistillTaskActionResult => ({
      ok: true,
      task: fixture.tasks.updateTask({ id, status: 'distilled', progress: 100 })!
    }));
    const engine = createMainPipelineEngine({
      getService: () => fixture.service,
      getTask: (id) => fixture.tasks.getTask(id),
      updateTaskProgressLabel: (id, label) => {
        fixture.tasks.updateTask({ id, progressLabel: label });
      },
      getSettings: () => ({
        ...DEFAULT_STUDYDESK_SETTINGS,
        llm: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:1/v1',
          model: 'fixture',
          apiKey: 'fixture'
        }
      }),
      notesVault: fixture.vault,
      storeRoot: fixture.store.root,
      markDistilled: mark
    });
    try {
      // 1) Vault not yet written: frame change must reject old draft and allow a fresh run.
      {
        const task = seedTask(fixture);
        const { imagePath } = saveFrame(fixture, task, 'frame-unwritten');
        const storePath = path.join(fixture.root, 'run-unwritten.json');
        const initial = new DistillPipelineService({
          storePath,
          engine: {
            ...engine,
            publishAiDraft: async () => ({
              ok: false,
              taskId: task.id,
              error: 'synthetic write fault'
            })
          }
        });
        const start = await initial
          .startRun({ taskId: task.id, pipelineId: 'pipeline-write-vault' })
          .finally(() => initial.dispose());
        expect(start).toMatchObject({ ok: false, run: { status: 'failed' } });
        expect(fixture.vault.findDistillNote(task.id)).toBeNull();

        fs.writeFileSync(imagePath, frame(99));
        expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
          ok: false,
          staleDraft: true
        });
        const calls = generate.mock.calls.length;
        const reopened = new DistillPipelineService({ storePath, engine });
        try {
          const retry = await reopened.retryRun(start.run!.id);
          expect(retry.ok).toBe(false);
          expect(generate).toHaveBeenCalledTimes(calls);
          expect(fixture.vault.findDistillNote(task.id)).toBeNull();
          expect(fixture.tasks.getTask(task.id)?.status).toBe('ready_for_agent');
          const fresh = await reopened.startRun({
            taskId: task.id,
            pipelineId: 'pipeline-write-vault'
          });
          expect(fresh.ok, fresh.error).toBe(true);
          expect(fixture.vault.findDistillNote(task.id)?.content).toContain(markdown);
        } finally {
          reopened.dispose();
        }
      }

      // 2) Vault already exclusively written (receipt save failed) + frame bytes changed:
      //    original file/inode/bytes/proof protected, never registered as current completion.
      {
        const task = seedTask(fixture);
        const { imagePath } = saveFrame(fixture, task, 'frame-written-changed');
        const storePath = path.join(fixture.root, 'run-written-changed.json');
        let failReceipt = true;
        const rename = fs.renameSync;
        const receiptFaultSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (
            failReceipt &&
            String(to).includes('publish-intents') &&
            JSON.parse(fs.readFileSync(from, 'utf8')).receipt
          ) {
            throw Object.assign(new Error('synthetic registration fault'), { code: 'EIO' });
          }
          return rename(from, to);
        });
        let start;
        const first = new DistillPipelineService({ storePath, engine });
        try {
          start = await first.startRun({ taskId: task.id, pipelineId: 'pipeline-write-vault' });
        } finally {
          first.dispose();
          failReceipt = false;
          receiptFaultSpy.mockRestore();
        }
        expect(start.ok).toBe(false);
        expect(start.run?.status).toBe('failed');
        const note = fixture.vault.findDistillNote(task.id)!;
        expect(note).toBeTruthy();
        const file = fixture.vault.validateNoteRelPath(note.relPath);
        const bytes = fs.readFileSync(file);
        const inode = fs.statSync(file).ino;
        const proofBefore = readVaultPublishIntent(fixture.draftsDir, task.id)?.proof;
        expect(proofBefore).toBeTruthy();
        expect(readVaultPublishIntent(fixture.draftsDir, task.id)?.receipt).toBeUndefined();

        fs.writeFileSync(imagePath, frame(99));
        expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
          ok: false,
          staleDraft: true
        });
        const calls = generate.mock.calls.length;
        const reopened = new DistillPipelineService({ storePath, engine });
        try {
          const retry = await reopened.retryRun(start.run!.id);
          expect(retry.ok).toBe(false);
          expect(retry.run?.needsReview).toBe(true);
          expect(retry.error).toContain('待复核');
          expect(generate).toHaveBeenCalledTimes(calls);
          expect(fs.readFileSync(file)).toEqual(bytes);
          expect(fs.statSync(file).ino).toBe(inode);
          expect(readVaultPublishIntent(fixture.draftsDir, task.id)?.proof).toEqual(proofBefore);
          expect(fixture.tasks.getTask(task.id)?.status).toBe('ready_for_agent');
          expect(fixture.tasks.getTask(task.id)?.progressLabel).toContain('待复核');
          expect(mark.mock.calls.filter(([id]) => id === task.id)).toHaveLength(0);
        } finally {
          reopened.dispose();
        }
      }

      // 3) Same material (frame bytes unchanged), only a newer private draft generated:
      //    original exclusive Vault write still recovers by registration only.
      {
        const task = seedTask(fixture);
        saveFrame(fixture, task, 'frame-written-same');
        const storePath = path.join(fixture.root, 'run-written-same.json');
        const rename = fs.renameSync;
        let failReceipt = true;
        const receiptFaultSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (
            failReceipt &&
            String(to).includes('publish-intents') &&
            JSON.parse(fs.readFileSync(from, 'utf8')).receipt
          ) {
            throw Object.assign(new Error('synthetic registration fault'), { code: 'EIO' });
          }
          return rename(from, to);
        });
        let start;
        const first = new DistillPipelineService({ storePath, engine });
        try {
          start = await first.startRun({
            taskId: task.id,
            pipelineId: 'pipeline-write-vault'
          });
        } finally {
          first.dispose();
          failReceipt = false;
          receiptFaultSpy.mockRestore();
        }
        expect(start.ok).toBe(false);
        const note = fixture.vault.findDistillNote(task.id)!;
        const file = fixture.vault.validateNoteRelPath(note.relPath);
        const bytes = fs.readFileSync(file);
        const inode = fs.statSync(file).ino;

        const nextDraft = await fixture.service.generateAiDraft(task.id);
        expect(nextDraft.ok).toBe(true);
        expect(nextDraft.draftId).not.toBe(
          start.run?.stepRuns.find((s) => s.kind === 'ai_draft')?.draftId
        );
        expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
          ok: true,
          requiresConfirm: true,
          draftId: nextDraft.draftId
        });
        const calls = generate.mock.calls.length;
        const reopened = new DistillPipelineService({ storePath, engine });
        try {
          const retry = await reopened.retryRun(start.run!.id);
          expect(retry.ok, retry.error).toBe(true);
          expect(generate).toHaveBeenCalledTimes(calls);
          expect(fs.readFileSync(file)).toEqual(bytes);
          expect(fs.statSync(file).ino).toBe(inode);
          expect(fixture.tasks.getTask(task.id)?.status).toBe('distilled');
        } finally {
          reopened.dispose();
        }
      }
    } finally {
      await fixture.close();
    }
  });

  it.each(['version', 'sqlite', 'latest'] as const)(
    'fails closed across restart after a %s write failure, then commits a fresh draft',
    async (boundary) => {
      const root = makeTempRoot();
      let fixture = createMediaService(root, options);
      const task = seedTask(fixture);
      try {
        const original = await fixture.service.generateAiDraft(task.id);
        expect(original.ok).toBe(true);
        const database = new DatabaseSync(fixture.store.dbPath);
        const latestPath = privateDraftLatestMetaPath(fixture.draftsDir, task.id);
        const rename = fs.renameSync;
        const failure = Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
        const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (
            (boundary === 'latest' && to === latestPath) ||
            (boundary === 'version' && String(to).endsWith('.md'))
          )
            throw failure;
          rename(from, to);
        });
        if (boundary === 'sqlite') {
          database.exec(`CREATE TRIGGER fail_draft_commit BEFORE UPDATE OF ai_draft_path ON distill_tasks
            WHEN NEW.ai_draft_path IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic EIO'); END`);
        }
        try {
          const failed = await fixture.service
            .generateAiDraft(task.id)
            .catch((error: unknown) => error);
          expect(failed).toMatchObject({
            ok: false,
            error: expect.stringContaining('synthetic EIO')
          });
        } finally {
          renameSpy.mockRestore();
          database.exec('DROP TRIGGER IF EXISTS fail_draft_commit');
          database.close();
        }
        await fixture.close();
        fixture = createMediaService(root, options);
        expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
        expect(fixture.tasks.getTask(task.id)?.aiDraftPath).toBeNull();
        expect((await confirm(fixture, original)).ok).toBe(false);
        expect(fixture.vault.listNotes()).toHaveLength(0);
        expect(fs.readFileSync(original.draftPath!, 'utf8')).toContain(markdown);
        const repaired = await fixture.service.generateAiDraft(task.id);
        expect(repaired).toMatchObject({ ok: true, draftHash: original.draftHash });
        expect(repaired.draftPath).not.toBe(original.draftPath);
        expect((await confirm(fixture, repaired)).ok).toBe(true);
      } finally {
        await fixture.close();
      }
    }
  );

  it.each(['pack-a', null])(
    'publishes the confirmed same-text snapshot after rebinding from %s',
    async (packId) => {
      const fixture = createMediaService(makeTempRoot(), options);
      try {
        const task = seedTask(fixture, { packId });
        const first = await fixture.service.generateAiDraft(task.id);
        expect(first.ok).toBe(true);
        fixture.tasks.updateTask({ id: task.id, packId: 'pack-b' });
        const second = await fixture.service.generateAiDraft(task.id);
        expect(second).toMatchObject({ ok: true, draftHash: first.draftHash, packId: 'pack-b' });
        expect(second.draftPath).not.toBe(first.draftPath);
        expect(second.draftId).not.toBe(first.draftId);
        expect(fs.readFileSync(first.draftPath!, 'utf8')).toContain(markdown);
        expect((await confirm(fixture, first)).ok).toBe(false);
        expect((await confirm(fixture, { ...second, draftId: undefined })).ok).toBe(false);
        expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
          ok: true,
          draftId: second.draftId
        });
        expect((await confirm(fixture, second)).ok).toBe(true);
      } finally {
        await fixture.close();
      }
    }
  );

  it('keeps unbound history readable and rejects truncated or swapped snapshots', async () => {
    const fixture = createMediaService(makeTempRoot(), options);
    try {
      const task = seedTask(fixture);
      const history = writePrivateDraftVersion({
        draftsDir: fixture.draftsDir,
        taskId: task.id,
        model: 'legacy',
        draftMarkdown: markdown
      });
      fixture.tasks.updateTask({ id: task.id, aiDraftPath: history.draftPath });
      expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
        ok: true,
        requiresConfirm: false,
        draftMarkdown: markdown
      });
      expect(
        (await confirm(fixture, { ok: true, taskId: task.id, draftHash: history.draftHash })).ok
      ).toBe(false);

      const first = await fixture.service.generateAiDraft(task.id);
      const second = await fixture.service.generateAiDraft(task.id);
      const valid = fs.readFileSync(second.draftPath!);
      fs.writeFileSync(second.draftPath!, valid.subarray(0, 40));
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await confirm(fixture, second)).ok).toBe(false);
      fs.copyFileSync(first.draftPath!, second.draftPath!);
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await confirm(fixture, second)).ok).toBe(false);
      fs.writeFileSync(second.draftPath!, valid);
      expect((await confirm(fixture, second)).ok).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('rejects rebuilt same-count evidence during generation and after preview, and allows a new draft', async () => {
    const started = deferred<void>();
    const unblock = deferred<void>();
    const fixture = createMediaService(makeTempRoot(), {
      ...options,
      generateAiDraft: async (task) => {
        started.resolve();
        await unblock.promise;
        return options.generateAiDraft(task);
      }
    });
    try {
      const task = seedOfflineChunkTask(fixture, 'rebuild');
      const row = fixture.tasks.listAudioChunks(task.id)[0]!;
      const first = fixture.service.generateAiDraft(task.id);
      await started.promise;
      fixture.store.setTranscript(
        DAY,
        row.cardId,
        [{ time: 0.1, text: 'Rebuilt evidence' }],
        row.audioRelPath
      );
      unblock.resolve();
      expect((await first).ok).toBe(false);
      const second = await fixture.service.generateAiDraft(task.id);
      expect(second.ok).toBe(true);
      fixture.store.setTranscript(
        DAY,
        row.cardId,
        [{ time: 0.1, text: 'Edited evidence' }],
        row.audioRelPath
      );
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await confirm(fixture, second)).ok).toBe(false);
      const fresh = await fixture.service.generateAiDraft(task.id);
      expect((await confirm(fixture, fresh)).ok).toBe(true);
    } finally {
      unblock.resolve();
      await fixture.close();
    }
  });

  it('rejects both orders of same-task backfill overlap and releases its lease at seal', async () => {
    const started = deferred<void>();
    const unblock = deferred<void>();
    const fixture = createMediaService(makeTempRoot(), {
      ...options,
      generateAiDraft: async (task) => {
        if (task.id === 'backfill') {
          started.resolve();
          await unblock.promise;
        }
        return options.generateAiDraft(task);
      }
    });
    try {
      const task = seedTask(fixture, {
        id: 'backfill',
        kind: 'web_distill',
        asrProvider: 'local-whisper',
        sourceUrl: 'http://127.0.0.1:1/synthetic',
        durationSeconds: 300
      });
      const other = seedTask(fixture, { id: 'unrelated' });
      const image = new PNG({ width: 64, height: 48 });
      image.data.fill(112);
      const png = PNG.sync.write(image);
      const wav = Buffer.alloc(16044);
      wav.write('RIFF', 0);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24);
      wav.writeUInt32LE(16000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36);
      wav.writeUInt32LE(wav.length - 44, 40);
      for (const anchorSeconds of [0, 180]) {
        const id = `seed-${anchorSeconds}`;
        fixture.store.saveCard({
          id,
          day: DAY,
          created: `${DAY}T09:00:00+08:00`,
          source: 'webview',
          track: 'distill',
          taskId: task.id,
          course: task.course,
          courseUrl: task.sourceUrl!,
          anchorSeconds,
          transcript: [{ time: 0, text: 'Before backfill' }],
          audio: fixture.store.writeAudio(DAY, id, wav, 'wav'),
          audioWindowStart: anchorSeconds,
          audioDurationSeconds: 120,
          durationSeconds: 300,
          png,
          width: 64,
          height: 48
        });
      }
      fixture.tasks.updateTask({
        id: task.id,
        frameCount: 2,
        segmentCount: 2,
        audioChunkCount: 2,
        hasAudio: true
      });
      const backfill = {
        taskId: task.id,
        gapStartSeconds: 120,
        gapEndSeconds: 180,
        captureFrame: async () => null
      };
      const inFlight = fixture.service.generateAiDraft(task.id);
      await started.promise;
      expect((await fixture.service.startGapBackfill(backfill)).ok).toBe(false);
      expect((await fixture.service.generateAiDraft(other.id)).ok).toBe(true);
      unblock.resolve();
      const draft = await inFlight;
      expect(draft.ok).toBe(true);
      const quietStart = await fixture.service.startGapBackfill(backfill);
      expect(quietStart.ok, quietStart.error).toBe(true);
      expect((await fixture.service.generateAiDraft(task.id)).ok).toBe(false);
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await confirm(fixture, draft)).ok).toBe(false);
      await fixture.service.stopWebDistill();
      expect(await fixture.service.readAiDraft(task.id)).toMatchObject({
        ok: true,
        draftId: draft.draftId
      });

      expect(
        (
          await fixture.service.startGapBackfill({
            ...backfill,
            captureFrame: async () => ({
              png,
              anchorSeconds: 130,
              durationSeconds: 300,
              title: task.title,
              url: task.sourceUrl!,
              paused: false,
              captureSource: 'video-canvas',
              playbackRate: 1,
              seeking: false,
              readyState: 4
            })
          })
        ).state
      ).toBe('capturing');
      await vi.waitFor(() => expect(fixture.store.listAllWithMeta()).toHaveLength(3));
      await fixture.service.stopWebDistill();
      expect(fixture.tasks.getTask(task.id)?.packId).toBe(task.packId);
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      expect((await confirm(fixture, draft)).ok).toBe(false);
      expect((await confirm(fixture, await fixture.service.generateAiDraft(task.id))).ok).toBe(
        true
      );
    } finally {
      unblock.resolve();
      await fixture.close();
    }
  });

  it('does not let an old pipeline retry publish a same-text replacement after reopening its history', async () => {
    const fixture = createMediaService(makeTempRoot(), options);
    const task = seedTask(fixture);
    const settings = {
      ...DEFAULT_STUDYDESK_SETTINGS,
      llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture', apiKey: 'fixture' }
    };
    const engine = createMainPipelineEngine({
      getService: () => fixture.service,
      getTask: (id) => fixture.tasks.getTask(id),
      getSettings: () => settings,
      notesVault: fixture.vault,
      storeRoot: fixture.store.root,
      markDistilled: () => ({ ok: true })
    });
    const storePath = path.join(fixture.root, 'pipeline.json');
    const first = new DistillPipelineService({
      storePath,
      engine: {
        ...engine,
        publishAiDraft: async () => ({
          ok: false,
          taskId: task.id,
          error: 'synthetic interruption'
        })
      }
    });
    try {
      const interrupted = await first.startRun({
        taskId: task.id,
        pipelineId: 'pipeline-write-vault'
      });
      expect(interrupted).toMatchObject({ ok: false, run: { status: 'failed' } });
      const replacement = await fixture.service.generateAiDraft(task.id);
      expect(replacement.ok).toBe(true);
      expect(replacement.draftHash).toBe(interrupted.run?.draftHash);
      first.dispose();
      const reopened = new DistillPipelineService({ storePath, engine });
      try {
        expect((await reopened.retryRun(interrupted.run!.id)).ok).toBe(false);
        expect(fixture.vault.listNotes()).toHaveLength(0);
      } finally {
        reopened.dispose();
      }
    } finally {
      first.dispose();
      await fixture.close();
    }
  });
});
