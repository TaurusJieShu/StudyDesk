import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { distillCompletionError } from '../../src/entities/notes/distillNote';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  PipelineStore,
  createDefaultPipelineDocument
} from '../../src/entities/pipeline/pipelineStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { resolvePipelineLlmStatus } from '../../src/main/pipelineEngine';
import {
  defaultDraftsDir,
  publishAiDraftToVault,
  readPrivateAiDraftVersion,
  readPrivateDraftPointer,
  writePrivateDraftVersion
} from '../../src/plugins/video-distill/aiDraft';
import {
  DistillPipelineService,
  type DistillPipelineEngine
} from '../../src/plugins/video-distill/pipelineService';
import {
  enabledPipelineSteps,
  normalizePipelineSteps,
  taskNeedsTranscription,
  validatePipelineDefinition,
  validatePipelineForTask,
  validatePipelineStepsShape,
  type DistillPipelineRecord,
  type PipelineRunRecord,
  type PipelineStep,
  type PipelineStepKind,
  type PipelineValidationIssue
} from '../../src/shared/pipeline';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';
import type { AiDraftResult, DistillTask, DistillTaskActionResult } from '../../src/shared/tasks';

const DAY = '2026-12-27';
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best effort cleanup for temp user data / vault.
    }
  }
});

function makeTempRoot(prefix = 'studydesk-pipeline-unit-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function steps(...entries: Array<[PipelineStepKind, boolean]>): PipelineStep[] {
  return entries.map(([kind, enabled]) => ({ kind, enabled }));
}

function issueCodes(issues: readonly PipelineValidationIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface FakeHooks {
  beforeTranscribe?: (taskId: string) => Promise<void> | void;
  transcribe?: (taskId: string, task: DistillTask) => Promise<DistillTaskActionResult>;
  afterGenerate?: (taskId: string, result: AiDraftResult) => Promise<void> | void;
  generate?: (taskId: string, task: DistillTask) => Promise<AiDraftResult>;
  publish?: (taskId: string, expectedDraftHash: string) => Promise<AiDraftResult>;
  markDistilled?: (taskId: string) => Promise<DistillTaskActionResult> | DistillTaskActionResult;
}

interface HarnessOptions {
  llmConfigured?: boolean;
  hooks?: FakeHooks;
  now?: () => Date;
}

function setupHarness(options: HarnessOptions = {}) {
  const root = makeTempRoot();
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
  const events: string[] = [];
  const hooks: FakeHooks = { ...(options.hooks ?? {}) };
  let llmConfigured = options.llmConfigured ?? true;
  let draftSeq = 0;
  let taskSeq = 0;

  const defaultTranscribe = async (taskId: string): Promise<DistillTaskActionResult> => {
    const task = taskStore.getTask(taskId);
    if (!task) return { ok: false, error: '任务不存在' };
    const pending = (task.pendingAudioChunks ?? 0) + (task.failedAudioChunks ?? 0);
    if (pending <= 0) {
      return {
        ok: true,
        task,
        processedChunks: 0,
        succeededChunks: 0,
        failedChunks: 0,
        newSegments: 0,
        message: '没有待转写音频'
      };
    }
    const updated = taskStore.updateTask({
      id: taskId,
      status: 'ready_for_agent',
      progress: 100,
      progressLabel: '离线 ASR 完成（fake）',
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      audioChunkCount: Math.max(task.audioChunkCount ?? 0, pending),
      segmentCount: (task.segmentCount ?? 0) + 3,
      hasAudio: true
    });
    return {
      ok: true,
      task: updated ?? task,
      processedChunks: pending,
      succeededChunks: pending,
      failedChunks: 0,
      newSegments: 3,
      message: `假引擎转写完成：处理 ${pending} 段音频`
    };
  };

  const defaultGenerate = async (taskId: string): Promise<AiDraftResult> => {
    if (!llmConfigured) {
      return { ok: false, taskId, error: '未配置 OpenAI 兼容 AI 模型' };
    }
    const task = taskStore.getTask(taskId);
    if (!task) return { ok: false, taskId, error: '任务不存在' };
    draftSeq += 1;
    const draftMarkdown = `# 假引擎初稿 ${draftSeq}\n\n- 栈是后进先出。\n- 队列是先进先出。\n`;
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
  };

  const defaultPublish = async (
    taskId: string,
    expectedDraftHash: string
  ): Promise<AiDraftResult> => {
    const pointer = readPrivateDraftPointer(draftsDir, taskId);
    if (!pointer || pointer.draftHash !== expectedDraftHash) {
      return {
        ok: false,
        taskId,
        staleDraft: true,
        ...(pointer?.draftHash ? { draftHash: pointer.draftHash } : {}),
        error: '该任务的 AI 草稿已被重新生成，请先重新预览最新版本后再确认存入 Vault。'
      };
    }
    const snapshot = readPrivateAiDraftVersion(draftsDir, taskId, expectedDraftHash);
    if (!snapshot.ok || !snapshot.draftMarkdown) {
      return {
        ok: false,
        taskId,
        staleDraft: true,
        error: snapshot.error ?? '找不到对应版本的私有初稿'
      };
    }
    const current = taskStore.getTask(taskId);
    if (!current) return { ok: false, taskId, error: '任务不存在' };
    return publishAiDraftToVault({
      notesVault: vault,
      task: current,
      draftMarkdown: snapshot.draftMarkdown,
      model: snapshot.model
    });
  };

  const defaultMarkDistilled = (taskId: string): DistillTaskActionResult => {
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
  };

  const engine: DistillPipelineEngine = {
    getTask: (taskId) => taskStore.getTask(taskId),
    getLlmStatus: () =>
      llmConfigured
        ? { configured: true }
        : { configured: false, message: '未配置 AI 模型（fake）' },
    findExistingVaultNote: (taskId) => {
      try {
        return vault.findDistillNote(taskId)?.relPath ?? null;
      } catch {
        return null;
      }
    },
    vaultTargetForTask: (task) => {
      try {
        const subject = task.subject.trim() || '未分类';
        const course = task.course.trim() || '未命名课程';
        const lesson = task.lesson.trim() || task.title.trim() || '未命名讲次';
        const relPath = vault.noteRelPath(subject, course, lesson, 'other');
        const exists = fs.existsSync(path.join(vault.root, ...relPath.split('/')));
        return { relPath, exists };
      } catch {
        return null;
      }
    },
    transcribe: async (taskId) => {
      calls.push({ name: 'transcribe', taskId });
      events.push(`transcribe:start:${taskId}`);
      if (hooks.beforeTranscribe) await hooks.beforeTranscribe(taskId);
      const task = taskStore.getTask(taskId);
      if (!task) return { ok: false, error: '任务不存在' };
      const result = hooks.transcribe
        ? await hooks.transcribe(taskId, task)
        : await defaultTranscribe(taskId);
      events.push(`transcribe:end:${taskId}:${result.ok ? 'ok' : 'fail'}`);
      return result;
    },
    generateAiDraft: async (taskId) => {
      calls.push({ name: 'generate', taskId });
      events.push(`generate:start:${taskId}`);
      const task = taskStore.getTask(taskId);
      if (!task) return { ok: false, taskId, error: '任务不存在' };
      const result = hooks.generate
        ? await hooks.generate(taskId, task)
        : await defaultGenerate(taskId);
      events.push(`generate:end:${taskId}:${result.ok ? 'ok' : 'fail'}`);
      if (result.ok && hooks.afterGenerate) await hooks.afterGenerate(taskId, result);
      return result;
    },
    publishAiDraft: async ({ taskId, expectedDraftHash }) => {
      calls.push({ name: 'publish', taskId });
      events.push(`write_vault:start:${taskId}`);
      const result = hooks.publish
        ? await hooks.publish(taskId, expectedDraftHash)
        : await defaultPublish(taskId, expectedDraftHash);
      events.push(`write_vault:end:${taskId}:${result.ok ? 'ok' : 'fail'}`);
      return result;
    },
    markDistilled: (taskId) => {
      calls.push({ name: 'mark', taskId });
      return hooks.markDistilled ? hooks.markDistilled(taskId) : defaultMarkDistilled(taskId);
    },
    readLatestDraftHash: async (taskId) =>
      readPrivateDraftPointer(draftsDir, taskId)?.draftHash ?? null
  };

  const service = new DistillPipelineService({
    storePath,
    engine,
    now: options.now
  });

  const createTask = (
    overrides: Partial<Parameters<TaskStore['createTask']>[0]> = {}
  ): DistillTask => {
    taskSeq += 1;
    const id = typeof overrides.id === 'string' && overrides.id ? overrides.id : `task_${taskSeq}`;
    const subject = overrides.subject ?? '数据结构';
    const course = overrides.course ?? '数据结构课程';
    const lesson = overrides.lesson ?? `第 ${taskSeq} 讲`;
    const sourceUrl = overrides.sourceUrl ?? `https://example.test/lesson/${id}`;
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
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      ...overrides
    });
  };

  const schemeIds = () => {
    const catalog = service.getCatalogSnapshot();
    const privateScheme = catalog.pipelines.find(
      (pipeline) => pipeline.id === 'pipeline-private-draft'
    )!;
    const writeScheme = catalog.pipelines.find(
      (pipeline) => pipeline.id === 'pipeline-write-vault'
    )!;
    return { privateScheme, writeScheme };
  };

  const saveScheme = (name: string, schemeSteps: PipelineStep[], id?: string) => {
    const result = service.savePipeline({ ...(id ? { id } : {}), name, steps: schemeSteps });
    expect(result.ok, result.error).toBe(true);
    return result.pipeline as DistillPipelineRecord;
  };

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
    hooks,
    calls,
    events,
    createTask,
    schemeIds,
    saveScheme,
    defaultTranscribe,
    defaultGenerate,
    defaultPublish,
    defaultMarkDistilled,
    setLlmConfigured: (value: boolean) => {
      llmConfigured = value;
    },
    cleanup: () => {
      service.dispose();
      taskStore.close();
    }
  };
}

describe('pipeline shared validation', () => {
  it('accepts the default private and explicit-write schemes with an LLM configured', () => {
    const privateIssues = validatePipelineDefinition(
      {
        name: '默认 · 私有初稿',
        steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', false])
      },
      { llm: { configured: true } }
    );
    expect(privateIssues).toEqual([]);
    const writeIssues = validatePipelineDefinition(
      {
        name: '一键成品 · 写入 Vault',
        steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', true])
      },
      { llm: { configured: true } }
    );
    expect(writeIssues).toEqual([]);
  });

  it('requires an LLM only when AI draft / Vault write steps are enabled', () => {
    const onlyTranscribe = validatePipelineDefinition(
      { name: '只转写', steps: steps(['transcribe', true], ['ai_draft', false]) },
      { llm: { configured: false } }
    );
    expect(onlyTranscribe).toEqual([]);
    const draftOnly = validatePipelineDefinition(
      { name: '仅初稿', steps: steps(['ai_draft', true]) },
      { llm: { configured: false, message: '未配置 AI 模型（fake）' } }
    );
    expect(issueCodes(draftOnly)).toContain('llm_missing');
    expect(draftOnly[0]?.message).toContain('未配置 AI 模型（fake）');
  });

  it('blocks Vault writes without a fresh AI draft and enforces transcribe → draft → write order', () => {
    const noDraft = validatePipelineDefinition(
      { name: '直接写', steps: steps(['write_vault', true]) },
      { llm: { configured: true } }
    );
    expect(issueCodes(noDraft)).toContain('write_requires_draft');

    const writeFirst = validatePipelineDefinition(
      {
        name: '顺序错误',
        steps: steps(['write_vault', true], ['ai_draft', true], ['transcribe', true])
      },
      { llm: { configured: true } }
    );
    expect(issueCodes(writeFirst)).toEqual(
      expect.arrayContaining([
        'write_after_draft',
        'transcribe_before_draft',
        'transcribe_before_write'
      ])
    );

    const draftFirst = validatePipelineDefinition(
      {
        name: '草稿在前',
        steps: steps(['ai_draft', true], ['transcribe', true])
      },
      { llm: { configured: true } }
    );
    expect(issueCodes(draftFirst)).toContain('transcribe_before_draft');
  });

  it('validates names, step shapes, duplicates and empty enabled sets', () => {
    expect(
      issueCodes(validatePipelineDefinition({ name: '   ', steps: steps(['transcribe', true]) }))
    ).toContain('name_empty');
    expect(
      issueCodes(
        validatePipelineDefinition({ name: 'x'.repeat(65), steps: steps(['transcribe', true]) })
      )
    ).toContain('name_too_long');
    expect(issueCodes(validatePipelineDefinition({ name: '无步骤', steps: [] }))).toContain(
      'no_enabled_step'
    );
    expect(
      issueCodes(
        validatePipelineDefinition(
          { name: '重名', steps: steps(['transcribe', true]) },
          { duplicateName: true }
        )
      )
    ).toContain('name_duplicate');
    expect(
      issueCodes(
        validatePipelineStepsShape([
          { kind: 'transcribe', enabled: true },
          { kind: 'transcribe', enabled: false },
          { kind: 'bogus', enabled: true }
        ])
      )
    ).toEqual(expect.arrayContaining(['duplicate_step', 'invalid_step_kind']));
    expect(
      issueCodes(
        validatePipelineDefinition({
          name: '重复',
          steps: [
            { kind: 'transcribe', enabled: true },
            { kind: 'transcribe', enabled: true }
          ]
        })
      )
    ).toContain('duplicate_step');
  });

  it('ignores disabled steps while ordering enabled steps and normalizes incoming step lists', () => {
    const issueList = validatePipelineDefinition(
      {
        name: '禁用步骤可乱序',
        steps: steps(['write_vault', false], ['ai_draft', true], ['transcribe', false])
      },
      { llm: { configured: true } }
    );
    expect(issueList).toEqual([]);
    expect(
      normalizePipelineSteps([
        { kind: 'ai_draft', enabled: true },
        { kind: 'ai_draft', enabled: false },
        { kind: 'unknown', enabled: true },
        { kind: 'transcribe', enabled: 'yes' }
      ])
    ).toEqual([
      { kind: 'ai_draft', enabled: true },
      { kind: 'transcribe', enabled: false }
    ]);
    expect(enabledPipelineSteps(steps(['transcribe', false], ['ai_draft', true]))).toEqual([
      { kind: 'ai_draft', enabled: true }
    ]);
  });

  it('blocks cancelled / preparing / completed / non-retryable failed tasks', () => {
    const baseSteps = steps(['transcribe', true], ['ai_draft', true], ['write_vault', true]);
    const task = (overrides: Partial<DistillTask>): DistillTask => ({
      id: 'task_validation',
      packId: 'pack',
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: '第 1 讲',
      subject: '数据结构',
      course: '数据结构课程',
      lesson: '第 1 讲',
      sourceUrl: '',
      localPath: null,
      day: DAY,
      progress: 100,
      progressLabel: '',
      frameCount: 1,
      segmentCount: 2,
      durationSeconds: 30,
      coverageNote: '',
      error: null,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      ...overrides
    });
    const check = (overrides: Partial<DistillTask>) =>
      issueCodes(
        validatePipelineForTask({ name: '校验', steps: baseSteps }, task(overrides), {
          llm: { configured: true }
        })
      );
    expect(check({ status: 'preparing' })).toContain('task_preparing');
    expect(check({ status: 'queued' })).toContain('task_preparing');
    expect(check({ status: 'cancelled' })).toContain('task_cancelled');
    expect(check({ status: 'distilled' })).toContain('task_distilled');
    expect(check({ status: 'failed' })).toContain('task_failed_requires_transcribe');
    expect(check({ status: 'failed', pendingAudioChunks: 1 })).toEqual([]);
    expect(
      issueCodes(
        validatePipelineForTask({ name: '校验', steps: baseSteps }, null, {
          llm: { configured: true }
        })
      )
    ).toContain('task_missing');
    expect(
      issueCodes(
        validatePipelineForTask({ name: '校验', steps: baseSteps }, task({}), {
          llm: { configured: true },
          existingVaultNote: 'notes/a/b/c.md'
        })
      )
    ).toContain('existing_note');
    expect(
      issueCodes(
        validatePipelineForTask({ name: '校验', steps: baseSteps }, task({}), {
          llm: { configured: true },
          vaultTarget: { relPath: 'notes/a/b/c.md', exists: true }
        })
      )
    ).toContain('vault_target_exists');
  });

  it('reports LLM configuration status from real settings', () => {
    const settings: StudyDeskSettings = {
      ...DEFAULT_STUDYDESK_SETTINGS,
      llm: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' }
    };
    expect(resolvePipelineLlmStatus(settings)).toEqual({ configured: true });
    expect(
      resolvePipelineLlmStatus({ ...settings, llm: { ...settings.llm, enabled: false } }).configured
    ).toBe(false);
    expect(
      resolvePipelineLlmStatus({ ...settings, llm: { ...settings.llm, model: ' ' } }).configured
    ).toBe(false);
  });

  it('detects real transcription work without re-running ASR for already-transcribed tasks', () => {
    expect(
      taskNeedsTranscription({
        pendingAudioChunks: 1,
        failedAudioChunks: 0,
        hasAudio: true,
        audioChunkCount: 1,
        segmentCount: 0
      })
    ).toBe(true);
    expect(
      taskNeedsTranscription({
        pendingAudioChunks: 0,
        failedAudioChunks: 1,
        hasAudio: true,
        audioChunkCount: 1,
        segmentCount: 0
      })
    ).toBe(true);
    expect(
      taskNeedsTranscription({
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        hasAudio: true,
        audioChunkCount: 1,
        segmentCount: 0
      })
    ).toBe(true);
    expect(
      taskNeedsTranscription({
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        hasAudio: true,
        audioChunkCount: 1,
        segmentCount: 4
      })
    ).toBe(false);
    expect(
      taskNeedsTranscription({
        pendingAudioChunks: 0,
        failedAudioChunks: 0,
        hasAudio: false,
        audioChunkCount: 0,
        segmentCount: 0
      })
    ).toBe(false);
  });
});

describe('pipeline catalog persistence and restart recovery', () => {
  it('seeds a default private scheme plus an explicit write scheme', () => {
    const root = makeTempRoot();
    const store = new PipelineStore(path.join(root, 'pipelines.json'));
    const loaded = store.load();
    expect(loaded.seeded).toBe(true);
    expect(loaded.document.pipelines).toHaveLength(2);
    expect(loaded.document.selectedPipelineId).toBe('pipeline-private-draft');
    const privateScheme = loaded.document.pipelines.find(
      (pipeline) => pipeline.id === 'pipeline-private-draft'
    )!;
    expect(privateScheme.steps.find((step) => step.kind === 'write_vault')?.enabled).toBe(false);
    const writeScheme = loaded.document.pipelines.find(
      (pipeline) => pipeline.id === 'pipeline-write-vault'
    )!;
    expect(writeScheme.steps.find((step) => step.kind === 'write_vault')?.enabled).toBe(true);
    expect(fs.existsSync(store.filePath)).toBe(true);
  });

  it('persists multiple named schemes, selection, edits and deletions across restarts', () => {
    const root = makeTempRoot();
    const storePath = path.join(root, 'pipelines.json');
    const first = new DistillPipelineService({
      storePath,
      engine: {
        getTask: () => null,
        getLlmStatus: () => ({ configured: true }),
        findExistingVaultNote: () => null,
        vaultTargetForTask: () => null,
        transcribe: async () => ({ ok: true }),
        generateAiDraft: async (taskId) => ({ ok: false, taskId, error: 'unused' }),
        publishAiDraft: async (input) => ({ ok: false, taskId: input.taskId, error: 'unused' }),
        markDistilled: () => ({ ok: true })
      }
    });
    const saved = first.savePipeline({
      name: '我的方案',
      steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', false])
    });
    expect(saved.ok).toBe(true);
    const id = saved.pipeline!.id;
    expect(saved.selectedPipelineId).toBe(id);
    first.selectPipeline('pipeline-write-vault');
    const renamed = first.savePipeline({
      id,
      name: '我的方案（改名）',
      steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', true])
    });
    expect(renamed.ok).toBe(true);
    const duplicate = first.savePipeline({
      id: 'pipeline-write-vault',
      name: '我的方案（改名）',
      steps: steps(['transcribe', true])
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toContain('同名');
    expect(first.deletePipeline('pipeline-private-draft').ok).toBe(true);
    first.dispose();

    const reloaded = new DistillPipelineService({
      storePath,
      engine: {
        getTask: () => null,
        getLlmStatus: () => ({ configured: true }),
        findExistingVaultNote: () => null,
        vaultTargetForTask: () => null,
        transcribe: async () => ({ ok: true }),
        generateAiDraft: async (taskId) => ({ ok: false, taskId, error: 'unused' }),
        publishAiDraft: async (input) => ({ ok: false, taskId: input.taskId, error: 'unused' }),
        markDistilled: () => ({ ok: true })
      }
    });
    const catalog = reloaded.getCatalogSnapshot();
    expect(catalog.pipelines.map((pipeline) => pipeline.name)).toEqual([
      '一键成品 · 写入 Vault',
      '我的方案（改名）'
    ]);
    expect(catalog.selectedPipelineId).toBe('pipeline-write-vault');
    expect(catalog.pipelines.find((pipeline) => pipeline.id === id)?.steps).toEqual(
      steps(['transcribe', true], ['ai_draft', true], ['write_vault', true])
    );
    expect(reloaded.deletePipeline('pipeline-write-vault').ok).toBe(true);
    expect(reloaded.deletePipeline(id).ok).toBe(false);
    expect(reloaded.deletePipeline(id).error).toContain('至少保留一个');
    reloaded.dispose();
  });

  it('backs up a corrupt catalog and recovers default schemes', () => {
    const root = makeTempRoot();
    const storePath = path.join(root, 'pipelines.json');
    fs.writeFileSync(storePath, '{not valid json', 'utf8');
    const store = new PipelineStore(storePath);
    const loaded = store.load();
    expect(loaded.warning).toBeTruthy();
    expect(loaded.seeded).toBe(true);
    expect(loaded.backupPath).toBeTruthy();
    expect(fs.readFileSync(loaded.backupPath!, 'utf8')).toBe('{not valid json');
    expect(loaded.document.pipelines.length).toBeGreaterThanOrEqual(1);
  });

  it('marks runs that were running at exit as interrupted (never auto-replayed)', () => {
    const root = makeTempRoot();
    const storePath = path.join(root, 'pipelines.json');
    const document = createDefaultPipelineDocument('2026-12-27T10:00:00.000Z');
    const interruptedRun: PipelineRunRecord = {
      id: 'prun_interrupted',
      pipelineId: 'pipeline-write-vault',
      pipelineName: '一键成品 · 写入 Vault',
      steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', true]),
      taskId: 'task_1',
      taskTitle: '第 1 讲',
      packId: 'pack_1',
      status: 'running',
      currentStepIndex: 1,
      stepRuns: [
        { index: 0, kind: 'transcribe', status: 'succeeded', message: '完成' },
        { index: 1, kind: 'ai_draft', status: 'running', startedAt: '2026-12-27T10:00:01.000Z' },
        { index: 2, kind: 'write_vault', status: 'pending' }
      ],
      draftHash: null,
      relPath: null,
      error: null,
      createdAt: '2026-12-27T10:00:00.000Z',
      startedAt: '2026-12-27T10:00:00.000Z',
      finishedAt: null,
      updatedAt: '2026-12-27T10:00:01.000Z',
      retryOf: null
    };
    const store = new PipelineStore(storePath);
    store.save({ ...document, runs: [interruptedRun] });

    const loaded = store.load();
    expect(loaded.interruptedRunIds).toEqual(['prun_interrupted']);
    const run = loaded.document.runs[0]!;
    expect(run.status).toBe('interrupted');
    expect(run.stepRuns[1]?.status).toBe('failed');
    expect(run.error).toContain('重启');
    expect(run.finishedAt).toBeTruthy();
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as {
      runs: Array<{ status: string }>;
    };
    expect(persisted.runs[0]?.status).toBe('interrupted');
  });
});

describe('pipeline service with isolated fake engine and temporary Vault', () => {
  it('runs the default private scheme without touching the Vault', async () => {
    const harness = setupHarness();
    try {
      const task = harness.createTask({ segmentCount: 4 });
      const { privateScheme } = harness.schemeIds();
      const result = await harness.service.startRun({
        pipelineId: privateScheme.id,
        taskId: task.id
      });
      expect(result.ok, result.error).toBe(true);
      const run = result.run!;
      expect(run.status).toBe('succeeded');
      expect(run.steps.map((step) => step.kind)).toEqual(['transcribe', 'ai_draft']);
      expect(run.stepRuns.map((stepRun) => stepRun.status)).toEqual(['skipped', 'succeeded']);
      expect(run.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(run.stepRuns[1]?.message).toContain('未写入 Vault');
      expect(harness.calls.filter((call) => call.name === 'transcribe')).toHaveLength(0);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(1);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(0);
      expect(harness.vault.listNotes()).toHaveLength(0);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');
      expect(fs.readdirSync(harness.draftsDir).some((name) => name.startsWith(`${task.id}-`))).toBe(
        true
      );
    } finally {
      harness.cleanup();
    }
  });

  it('runs transcribe → private draft → explicit Vault write, waiting for each real completion and marking distilled', async () => {
    const harness = setupHarness();
    try {
      let transcriptFinished = false;
      let draftFinished = false;
      harness.hooks.beforeTranscribe = async (taskId) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        transcriptFinished = taskId.length > 0;
      };
      harness.hooks.generate = async (taskId, task) => {
        expect(transcriptFinished).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 15));
        draftFinished = true;
        const saved = writePrivateDraftVersion({
          draftsDir: harness.draftsDir,
          taskId,
          model: 'fake-llm',
          draftMarkdown: '# 顺序验证初稿\n\n- 只有真实等待后才会进入下一步。\n'
        });
        void task;
        return {
          ok: true,
          taskId,
          draftHash: saved.draftHash,
          draftPath: saved.draftPath,
          draftMarkdown: '# 顺序验证初稿\n\n- 只有真实等待后才会进入下一步。\n',
          publishedToVault: false,
          requiresConfirm: true,
          model: 'fake-llm',
          chars: 30
        };
      };
      harness.hooks.publish = async (taskId, expectedDraftHash) => {
        expect(draftFinished).toBe(true);
        return harness.defaultPublish(taskId, expectedDraftHash);
      };
      harness.hooks.afterGenerate = () => {
        draftFinished = true;
      };
      const task = harness.createTask({
        segmentCount: 0,
        hasAudio: true,
        pendingAudioChunks: 1,
        audioChunkCount: 1
      });
      const { writeScheme } = harness.schemeIds();
      const result = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(result.ok, result.error).toBe(true);
      const run = result.run!;
      expect(run.status).toBe('succeeded');
      expect(run.steps.map((step) => step.kind)).toEqual(['transcribe', 'ai_draft', 'write_vault']);
      expect(run.stepRuns.map((stepRun) => stepRun.status)).toEqual([
        'succeeded',
        'succeeded',
        'succeeded'
      ]);
      expect(run.relPath).toBe('notes/数据结构/数据结构课程/第 1 讲.md');
      expect(run.stepRuns[1]?.draftHash).toBe(run.draftHash);
      expect(harness.vault.listNotes()).toHaveLength(1);
      const notePath = path.join(harness.vaultRoot, ...run.relPath!.split('/'));
      const noteText = fs.readFileSync(notePath, 'utf8');
      expect(noteText).toContain('# 顺序验证初稿');
      expect(noteText).toContain(`distill_task_id: "${task.id}"`);
      expect(noteText).toContain(`distill_pack_id: "${task.packId}"`);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('distilled');
      expect(harness.events.filter((entry) => entry.endsWith(':start:' + task.id))).toEqual([
        `transcribe:start:${task.id}`,
        `generate:start:${task.id}`,
        `write_vault:start:${task.id}`
      ]);
      expect(harness.calls.map((call) => call.name)).toEqual([
        'transcribe',
        'generate',
        'publish',
        'mark'
      ]);
    } finally {
      harness.cleanup();
    }
  });

  it('supports partial pipelines: AI draft only and transcribe only', async () => {
    const harness = setupHarness();
    try {
      const draftOnly = harness.saveScheme(
        '仅私有初稿',
        steps(['transcribe', false], ['ai_draft', true], ['write_vault', false])
      );
      const taskA = harness.createTask({ segmentCount: 5 });
      const draftRun = await harness.service.startRun({
        pipelineId: draftOnly.id,
        taskId: taskA.id
      });
      expect(draftRun.ok, draftRun.error).toBe(true);
      expect(draftRun.run?.steps.map((step) => step.kind)).toEqual(['ai_draft']);
      expect(harness.calls.map((call) => call.name)).toEqual(['generate']);
      expect(harness.vault.listNotes()).toHaveLength(0);
      expect(harness.taskStore.getTask(taskA.id)?.status).toBe('ready_for_agent');

      const transcribeOnly = harness.saveScheme(
        '只转写',
        steps(['transcribe', true], ['ai_draft', false], ['write_vault', false])
      );
      const taskB = harness.createTask({
        segmentCount: 0,
        hasAudio: true,
        pendingAudioChunks: 1,
        audioChunkCount: 1
      });
      const asrRun = await harness.service.startRun({
        pipelineId: transcribeOnly.id,
        taskId: taskB.id
      });
      expect(asrRun.ok, asrRun.error).toBe(true);
      expect(asrRun.run?.steps.map((step) => step.kind)).toEqual(['transcribe']);
      expect(asrRun.run?.stepRuns[0]?.status).toBe('succeeded');
      expect(harness.taskStore.getTask(taskB.id)?.segmentCount).toBe(3);
      expect(harness.taskStore.getTask(taskB.id)?.pendingAudioChunks).toBe(0);
      expect(harness.vault.listNotes()).toHaveLength(0);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('fails the transcribe step on partial ASR and stops before AI draft', async () => {
    const harness = setupHarness();
    try {
      harness.hooks.transcribe = async (taskId, task) => {
        harness.taskStore.updateTask({
          id: taskId,
          pendingAudioChunks: 0,
          failedAudioChunks: 1,
          segmentCount: 1
        });
        return {
          ok: true,
          task,
          processedChunks: 1,
          succeededChunks: 1,
          failedChunks: 1,
          newSegments: 1,
          error: '第二段转写失败',
          message: '部分完成'
        };
      };
      const task = harness.createTask({
        hasAudio: true,
        pendingAudioChunks: 2,
        failedAudioChunks: 0,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const result = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(result.ok).toBe(false);
      expect(result.run?.status).toBe('failed');
      expect(result.run?.stepRuns[0]?.status).toBe('failed');
      expect(result.run?.stepRuns[0]?.error).toContain('转写未完全完成');
      expect(result.run?.stepRuns[1]?.status).toBe('pending');
      expect(harness.calls.map((call) => call.name)).toEqual(['transcribe']);
      expect(harness.vault.listNotes()).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  it('retries a failed transcribe run and completes the remaining steps once', async () => {
    const harness = setupHarness();
    try {
      let failOnce = true;
      harness.hooks.transcribe = async (taskId) => {
        if (failOnce) {
          failOnce = false;
          return { ok: false, error: '假引擎 ASR 暂时不可用', failedChunks: 1 };
        }
        const task = harness.taskStore.getTask(taskId)!;
        const updated = harness.taskStore.updateTask({
          id: taskId,
          pendingAudioChunks: 0,
          failedAudioChunks: 0,
          segmentCount: 4
        });
        return {
          ok: true,
          task: updated ?? task,
          processedChunks: 1,
          succeededChunks: 1,
          failedChunks: 0,
          newSegments: 4,
          message: '重试转写完成'
        };
      };
      const task = harness.createTask({
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      expect(first.run?.status).toBe('failed');
      expect(harness.calls.map((call) => call.name)).toEqual(['transcribe']);

      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok, retried.error).toBe(true);
      expect(retried.run?.status).toBe('succeeded');
      expect(retried.run?.retryOf).toBe(first.run!.id);
      expect(retried.run?.steps.map((step) => step.kind)).toEqual([
        'transcribe',
        'ai_draft',
        'write_vault'
      ]);
      expect(retried.run?.stepRuns.map((stepRun) => stepRun.status)).toEqual([
        'succeeded',
        'succeeded',
        'succeeded'
      ]);
      expect(harness.calls.filter((call) => call.name === 'transcribe')).toHaveLength(2);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(1);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(1);
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('distilled');
    } finally {
      harness.cleanup();
    }
  });

  it('retries from the failed AI draft step without re-running the succeeded transcribe step', async () => {
    const harness = setupHarness();
    try {
      let failOnce = true;
      harness.hooks.generate = async (taskId, task) => {
        if (failOnce) {
          failOnce = false;
          return { ok: false, taskId, error: '假模型 503' };
        }
        harness.hooks.generate = undefined;
        void task;
        return harness.defaultGenerate(taskId);
      };
      const task = harness.createTask({
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      expect(first.run?.stepRuns[0]?.status).toBe('succeeded');
      expect(first.run?.stepRuns[1]?.status).toBe('failed');
      expect(first.run?.stepRuns[2]?.status).toBe('pending');
      expect(harness.calls.map((call) => call.name)).toEqual(['transcribe', 'generate']);
      expect(harness.vault.listNotes()).toHaveLength(0);

      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok, retried.error).toBe(true);
      expect(harness.calls.filter((call) => call.name === 'transcribe')).toHaveLength(1);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(2);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(1);
      expect(harness.vault.listNotes()).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('retries a failed Vault write with the same draft hash and publishes exactly once', async () => {
    const harness = setupHarness();
    try {
      let failOnce = true;
      harness.hooks.publish = async (taskId, expectedDraftHash) => {
        if (failOnce) {
          failOnce = false;
          return { ok: false, taskId, error: '假引擎 Vault 写入失败' };
        }
        const pointer = readPrivateDraftPointer(harness.draftsDir, taskId);
        expect(pointer?.draftHash).toBe(expectedDraftHash);
        const snapshot = readPrivateAiDraftVersion(harness.draftsDir, taskId, expectedDraftHash);
        const current = harness.taskStore.getTask(taskId)!;
        return publishAiDraftToVault({
          notesVault: harness.vault,
          task: current,
          draftMarkdown: snapshot.draftMarkdown ?? '',
          model: snapshot.model
        });
      };
      const task = harness.createTask({ segmentCount: 3 });
      const { writeScheme } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      expect(first.run?.stepRuns[2]?.status).toBe('failed');
      expect(first.run?.draftHash).toMatch(/^[a-f0-9]{64}$/);
      expect(harness.vault.listNotes()).toHaveLength(0);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');

      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok, retried.error).toBe(true);
      expect(retried.run?.draftHash).toBe(first.run?.draftHash);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(1);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(2);
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('distilled');
    } finally {
      harness.cleanup();
    }
  });

  it('rejects an old draft (stale pointer), never writes it, and regenerates on retry', async () => {
    const harness = setupHarness();
    try {
      let staleInjected = false;
      harness.hooks.afterGenerate = async (taskId) => {
        if (staleInjected) return;
        staleInjected = true;
        writePrivateDraftVersion({
          draftsDir: harness.draftsDir,
          taskId,
          model: 'another-session',
          draftMarkdown: '# 别人的更新初稿\n\n- 这是更新的版本，不应被旧流水线覆盖。\n'
        });
      };
      const task = harness.createTask({ segmentCount: 3 });
      const { writeScheme } = harness.schemeIds();
      const first = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(first.ok).toBe(false);
      expect(first.run?.stepRuns[1]?.status).toBe('succeeded');
      expect(first.run?.stepRuns[2]?.status).toBe('failed');
      expect(first.run?.error).toContain('旧稿');
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(0);
      expect(harness.vault.listNotes()).toHaveLength(0);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');

      const retried = await harness.service.retryRun(first.run!.id);
      expect(retried.ok, retried.error).toBe(true);
      expect(harness.calls.filter((call) => call.name === 'generate')).toHaveLength(2);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(1);
      const notes = harness.vault.listNotes();
      expect(notes).toHaveLength(1);
      const content = fs.readFileSync(
        path.join(harness.vaultRoot, ...notes[0]!.relPath.split('/')),
        'utf8'
      );
      expect(content).not.toContain('别人的更新初稿');
      expect(content).toContain('假引擎初稿 2');
    } finally {
      harness.cleanup();
    }
  });

  it('never overwrites or duplicates a lesson note across tasks', async () => {
    const harness = setupHarness();
    try {
      const firstTask = harness.createTask({
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '栈与队列',
        title: '栈与队列'
      });
      const secondTask = harness.createTask({
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '栈与队列',
        title: '栈与队列'
      });
      const { writeScheme } = harness.schemeIds();
      const firstRun = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: firstTask.id
      });
      expect(firstRun.ok, firstRun.error).toBe(true);
      const relPath = firstRun.run!.relPath!;
      const notePath = path.join(harness.vaultRoot, ...relPath.split('/'));
      const originalBytes = fs.readFileSync(notePath);

      const secondRun = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: secondTask.id
      });
      expect(secondRun.ok).toBe(false);
      expect(secondRun.issues?.map((issue) => issue.code)).toContain('vault_target_exists');
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(fs.readFileSync(notePath).equals(originalBytes)).toBe(true);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(1);

      const duplicate = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: firstTask.id
      });
      expect(duplicate.ok).toBe(false);
      expect(duplicate.issues?.map((issue) => issue.code)).toContain('task_distilled');
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('refuses to write when a task-bound note already exists but the task is not marked distilled', async () => {
    const harness = setupHarness();
    try {
      const task = harness.createTask({ segmentCount: 3 });
      harness.vault.writeNote({
        subject: task.subject,
        course: task.course,
        lesson: task.lesson,
        kind: 'other',
        body: '# 已有人工成品笔记\n',
        organizedBy: 'agent',
        extraFrontmatter: {
          distill_task_id: task.id,
          distill_pack_id: task.packId ?? ''
        }
      });
      const { writeScheme } = harness.schemeIds();
      const validation = harness.service.validatePipeline({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(validation.ok).toBe(false);
      expect(validation.issues.map((issue) => issue.code)).toContain('existing_note');
      const run = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(run.ok).toBe(false);
      expect(harness.calls).toHaveLength(0);
      expect(harness.vault.listNotes()).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('blocks a missing LLM configuration before doing any work, but allows transcribe-only', async () => {
    const harness = setupHarness({ llmConfigured: false });
    try {
      const task = harness.createTask({
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const { privateScheme } = harness.schemeIds();
      const blocked = await harness.service.startRun({
        pipelineId: privateScheme.id,
        taskId: task.id
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.issues?.map((issue) => issue.code)).toContain('llm_missing');
      expect(harness.calls).toHaveLength(0);

      const transcribeOnly = harness.saveScheme(
        '无模型也可转写',
        steps(['transcribe', true], ['ai_draft', false], ['write_vault', false])
      );
      const allowed = await harness.service.startRun({
        pipelineId: transcribeOnly.id,
        taskId: task.id
      });
      expect(allowed.ok, allowed.error).toBe(true);
      expect(harness.calls.map((call) => call.name)).toEqual(['transcribe']);
    } finally {
      harness.cleanup();
    }
  });

  it('blocks unready, cancelled and completed tasks with clear validation issues', async () => {
    const harness = setupHarness();
    try {
      const { writeScheme } = harness.schemeIds();
      const preparing = harness.createTask({ status: 'preparing' });
      const preparingRun = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: preparing.id
      });
      expect(preparingRun.ok).toBe(false);
      expect(preparingRun.issues?.map((issue) => issue.code)).toContain('task_preparing');

      const cancelled = harness.createTask({ status: 'cancelled' });
      const cancelledRun = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: cancelled.id
      });
      expect(cancelledRun.ok).toBe(false);
      expect(cancelledRun.issues?.map((issue) => issue.code)).toContain('task_cancelled');

      const done = harness.createTask({ status: 'distilled' });
      const doneRun = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: done.id
      });
      expect(doneRun.ok).toBe(false);
      expect(doneRun.issues?.map((issue) => issue.code)).toContain('task_distilled');
      expect(harness.calls).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  it('allows a failed ASR task to retry through an enabled transcribe step', async () => {
    const harness = setupHarness();
    try {
      const failedTask = harness.createTask({
        status: 'failed',
        hasAudio: true,
        pendingAudioChunks: 0,
        failedAudioChunks: 1,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const run = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: failedTask.id
      });
      expect(run.ok, run.error).toBe(true);
      expect(harness.taskStore.getTask(failedTask.id)?.status).toBe('distilled');
      expect(harness.vault.listNotes()).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('deduplicates rapid start clicks for one task while keeping the first run single-flight', async () => {
    const harness = setupHarness();
    try {
      const gate = deferred<void>();
      let started = false;
      harness.hooks.beforeTranscribe = async () => {
        started = true;
        await gate.promise;
      };
      const task = harness.createTask({
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const first = harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(started).toBe(true);
      const second = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(second.ok).toBe(false);
      expect(second.error).toContain('已有流水线在运行');
      expect(second.run?.status).toBe('running');
      expect(harness.calls.filter((call) => call.name === 'transcribe')).toHaveLength(1);
      const runsWhileActive = harness.service
        .getCatalogSnapshot()
        .runs.filter((run) => run.taskId === task.id);
      expect(runsWhileActive).toHaveLength(1);
      gate.resolve();
      const finished = await first;
      expect(finished.ok, finished.error).toBe(true);
      expect(harness.vault.listNotes()).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

  it('isolates concurrent runs on different tasks and keeps each draft bound to its own task', async () => {
    const harness = setupHarness();
    try {
      const gateA = deferred<void>();
      const gateB = deferred<void>();
      const startedA = deferred<void>();
      const startedB = deferred<void>();
      harness.hooks.beforeTranscribe = async (taskId) => {
        if (taskId === 'task_a') {
          startedA.resolve();
          await gateA.promise;
        } else if (taskId === 'task_b') {
          startedB.resolve();
          await gateB.promise;
        }
      };
      const taskA = harness.createTask({
        id: 'task_a',
        lesson: 'A 讲',
        title: 'A 讲',
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const taskB = harness.createTask({
        id: 'task_b',
        lesson: 'B 讲',
        title: 'B 讲',
        hasAudio: true,
        pendingAudioChunks: 1,
        segmentCount: 0
      });
      const { writeScheme } = harness.schemeIds();
      const runA = harness.service.startRun({ pipelineId: writeScheme.id, taskId: taskA.id });
      const runB = harness.service.startRun({ pipelineId: writeScheme.id, taskId: taskB.id });
      await Promise.all([startedA.promise, startedB.promise]);
      gateB.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      gateA.resolve();
      const [resultA, resultB] = await Promise.all([runA, runB]);
      expect(resultA.ok, resultA.error).toBe(true);
      expect(resultB.ok, resultB.error).toBe(true);
      expect(resultA.run?.relPath).not.toBe(resultB.run?.relPath);
      const notes = harness.vault.listNotes();
      expect(notes).toHaveLength(2);
      const noteA = fs.readFileSync(
        path.join(harness.vaultRoot, ...resultA.run!.relPath!.split('/')),
        'utf8'
      );
      const noteB = fs.readFileSync(
        path.join(harness.vaultRoot, ...resultB.run!.relPath!.split('/')),
        'utf8'
      );
      expect(noteA).toContain(`distill_task_id: "${taskA.id}"`);
      expect(noteA).not.toContain(`distill_task_id: "${taskB.id}"`);
      expect(noteB).toContain(`distill_task_id: "${taskB.id}"`);
      expect(harness.taskStore.getTask(taskA.id)?.status).toBe('distilled');
      expect(harness.taskStore.getTask(taskB.id)?.status).toBe('distilled');
    } finally {
      harness.cleanup();
    }
  });

  it('stops safely when the task pack binding changes or the task is removed mid-run', async () => {
    const harness = setupHarness();
    try {
      let mutate = true;
      const task = harness.createTask({ segmentCount: 3 });
      harness.hooks.generate = async (taskId) => {
        const result = await harness.defaultGenerate(taskId);
        if (mutate) {
          mutate = false;
          harness.taskStore.updateTask({ id: taskId, packId: 'pack_changed' });
        }
        return result;
      };
      const { writeScheme } = harness.schemeIds();
      const result = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(result.ok).toBe(false);
      expect(result.run?.status).toBe('failed');
      expect(result.run?.error).toContain('素材绑定已变化');
      expect(harness.calls.filter((call) => call.name === 'publish')).toHaveLength(0);
      expect(harness.vault.listNotes()).toHaveLength(0);

      const other = harness.createTask({ segmentCount: 3 });
      harness.hooks.generate = async (taskId) => {
        const draft = await harness.defaultGenerate(taskId);
        harness.taskStore.deleteTask(taskId);
        return draft;
      };
      const removed = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: other.id
      });
      expect(removed.ok).toBe(false);
      expect(removed.run?.error).toContain('任务已不存在');
      expect(harness.vault.listNotes()).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });

  it('keeps finished runs, pending retries and schemes across a simulated restart', async () => {
    const harness = setupHarness();
    try {
      const task = harness.createTask({ segmentCount: 3 });
      const { writeScheme } = harness.schemeIds();
      const result = await harness.service.startRun({
        pipelineId: writeScheme.id,
        taskId: task.id
      });
      expect(result.ok, result.error).toBe(true);
      harness.service.dispose();

      const reloaded = new DistillPipelineService({
        storePath: harness.storePath,
        engine: harness.engine
      });
      const catalog = reloaded.getCatalogSnapshot();
      expect(catalog.selectedPipelineId).toBe('pipeline-private-draft');
      expect(catalog.pipelines.map((pipeline) => pipeline.id)).toEqual([
        'pipeline-private-draft',
        'pipeline-write-vault'
      ]);
      expect(catalog.runs).toHaveLength(1);
      expect(catalog.runs[0]?.status).toBe('succeeded');
      expect(catalog.runs[0]?.relPath).toBe(result.run?.relPath);
      const again = await reloaded.retryRun(catalog.runs[0]!.id);
      expect(again.ok).toBe(false);
      expect(again.error).toContain('只有失败或中断');
      reloaded.dispose();
    } finally {
      harness.cleanup();
    }
  });

  it('retries an interrupted run after restart from the first unfinished step', async () => {
    const harness = setupHarness();
    try {
      const task = harness.createTask({ segmentCount: 3 });
      const store = new PipelineStore(harness.storePath);
      const doc = store.load().document;
      const interrupted: PipelineRunRecord = {
        id: 'prun_restart_retry',
        pipelineId: 'pipeline-write-vault',
        pipelineName: '一键成品 · 写入 Vault',
        steps: steps(['transcribe', true], ['ai_draft', true], ['write_vault', true]),
        taskId: task.id,
        taskTitle: task.title,
        packId: task.packId,
        status: 'running',
        currentStepIndex: 1,
        stepRuns: [
          { index: 0, kind: 'transcribe', status: 'skipped', message: '沿用已有转写' },
          { index: 1, kind: 'ai_draft', status: 'running', startedAt: '2026-12-27T10:00:01.000Z' },
          { index: 2, kind: 'write_vault', status: 'pending' }
        ],
        draftHash: null,
        relPath: null,
        error: null,
        createdAt: '2026-12-27T10:00:00.000Z',
        startedAt: '2026-12-27T10:00:00.000Z',
        finishedAt: null,
        updatedAt: '2026-12-27T10:00:01.000Z',
        retryOf: null
      };
      store.save({ ...doc, runs: [interrupted] });
      const reloaded = new DistillPipelineService({
        storePath: harness.storePath,
        engine: harness.engine
      });
      expect(reloaded.getRecoveredRunIds()).toContain('prun_restart_retry');
      expect(reloaded.getCatalogSnapshot().runs[0]?.status).toBe('interrupted');
      const retried = await reloaded.retryRun('prun_restart_retry');
      expect(retried.ok, retried.error).toBe(true);
      expect(retried.run?.retryOf).toBe('prun_restart_retry');
      expect(retried.run?.stepRuns[0]?.status).toBe('skipped');
      expect(retried.run?.stepRuns[1]?.status).toBe('succeeded');
      expect(retried.run?.stepRuns[2]?.status).toBe('succeeded');
      expect(harness.calls.map((call) => call.name)).toEqual(['generate', 'publish', 'mark']);
      expect(harness.vault.listNotes()).toHaveLength(1);
      expect(harness.taskStore.getTask(task.id)?.status).toBe('distilled');
      reloaded.dispose();
    } finally {
      harness.cleanup();
    }
  });
});

describe('pipeline UI static contracts (independent component, minimal queue entry)', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const read = (relPath: string): string => fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
  const modalSource = read('src/renderer/src/ui/PipelineModal.tsx');
  const cssSource = read('src/renderer/src/styles/pipeline.css');
  const queueSource = read('src/renderer/src/modules/DistillQueueModule.tsx');

  it('renders the modal through a fixed portal with in-place StableActionButton states', () => {
    expect(modalSource).toContain('createPortal');
    expect(modalSource).toContain('sa-overlay-veil');
    expect(modalSource).toContain('sa-overlay-card');
    expect(modalSource).toContain("import { StableActionButton } from './StableActionButton'");
    expect(modalSource).toContain('data-testid="pipeline-modal"');
    expect(modalSource).toContain('data-testid="pipeline-select"');
    expect(modalSource).toContain('data-testid="pipeline-name-input"');
    expect(modalSource).toContain('data-testid="pipeline-save"');
    expect(modalSource).toContain('data-testid="pipeline-new"');
    expect(modalSource).toContain('data-testid="pipeline-delete"');
    expect(modalSource).toContain('data-testid="pipeline-steps"');
    expect(modalSource).toContain('data-testid={`pipeline-step-toggle-${step.kind}`}');
    expect(modalSource).toContain('data-testid={`pipeline-step-up-${step.kind}`}');
    expect(modalSource).toContain('data-testid={`pipeline-step-down-${step.kind}`}');
    expect(modalSource).toContain('data-testid={`pipeline-step-remove-${step.kind}`}');
    expect(modalSource).toContain('data-testid={`pipeline-step-add-${kind}`}');
    expect(modalSource).toContain('data-testid="pipeline-task-select"');
    expect(modalSource).toContain('data-testid="pipeline-validation"');
    expect(modalSource).toContain('data-testid="pipeline-issue"');
    expect(modalSource).toContain('data-testid="pipeline-run"');
    expect(modalSource).toContain('data-testid="pipeline-retry"');
    expect(modalSource).toContain('data-testid="pipeline-latest-run"');
    expect(modalSource).toContain('data-testid="pipeline-run-status"');
    expect(modalSource).toContain('data-testid="pipeline-write-warning"');
    expect(modalSource).toContain('data-testid="pipeline-private-note"');
    expect(modalSource).toContain('runInFlightRef');
    expect(modalSource).toContain('retryInFlightRef');
    expect(modalSource).toContain('saveInFlightRef');
  });

  it('uses Paper tokens only in pipeline.css (no raw hex colors) and never squeezes the queue flow', () => {
    expect(cssSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssSource).toContain('.pipeline-overlay');
    expect(cssSource).toContain('.pipeline-modal-card');
    expect(cssSource).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('adds only the necessary queue-page entry and keeps existing buttons / strategy control untouched', () => {
    expect(queueSource).toContain('data-testid="open-pipeline-modal"');
    expect(queueSource).toContain('<PipelineModal');
    expect(queueSource).toContain('data-testid="open-local-video-drawer"');
    expect(queueSource).toContain('data-testid="open-web-distill-drawer"');
    expect(queueSource).toContain('data-testid="open-manual-promote-drawer"');
    expect(queueSource).toContain('data-testid="btn-inspect-task"');
    expect(queueSource).toContain('data-testid="btn-run-offline-asr"');
    expect(queueSource).toContain('data-testid="btn-review-ai-draft"');
    expect(queueSource).toContain('data-testid="btn-task-ai-draft"');
    expect(queueSource).toContain('data-testid="btn-publish-ai-draft"');
    expect(queueSource).toContain('抽帧策略');
  });
});
