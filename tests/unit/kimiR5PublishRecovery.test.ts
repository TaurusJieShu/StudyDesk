import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSync } from 'esbuild';
import { PNG } from 'pngjs';
import { TaskStore } from '../../src/core/taskStore';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { PipelineStore } from '../../src/entities/pipeline/pipelineStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { NotesVault, noteBody } from '../../src/entities/notes/notesVault';
import { writeDistillNote, distillCompletionError } from '../../src/entities/notes/distillNote';
import { packIdFor } from '../../src/entities/vpm/pack';
import type { PipelineRunRecord } from '../../src/shared/pipeline';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import { defaultDraftsDir, draftHashForMarkdown } from '../../src/plugins/video-distill/aiDraft';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  DistillPipelineService,
  type DistillPipelineEngine
} from '../../src/plugins/video-distill/pipelineService';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';
import {
  inspectVaultPublishRecovery,
  readVaultPublishIntent
} from '../../src/plugins/video-distill/vaultPublishJournal';

const DAY = '2026-01-01';
const SOURCE_URL = 'http://127.0.0.1:1/synthetic';
const roots: string[] = [];
const services: VideoDistillServiceImpl[] = [];
const pipelines: DistillPipelineService[] = [];

afterEach(async () => {
  for (const p of pipelines.splice(0)) p.dispose();
  for (const s of services.splice(0)) await s.dispose();
  for (const root of roots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

function makeRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

interface Harness {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  vault: NotesVault;
  draftsDir: string;
  storePath: string;
  packId: string;
  taskId: string;
  service: VideoDistillServiceImpl;
  engine: DistillPipelineEngine;
  genCalls: () => number;
  createPipeline: (engineOverride?: Partial<DistillPipelineEngine>) => DistillPipelineService;
  reopenService: () => VideoDistillServiceImpl;
}

function createHarness(prefix: string, options: { withCard?: boolean } = {}): Harness {
  const root = makeRoot(prefix);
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
  const packId = packIdFor(DAY, 'Course', SOURCE_URL);
  const taskId = `task-${path.basename(root).slice(-6)}`;
  tasks.createTask({
    id: taskId,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: 'Lesson',
    subject: 'Subject',
    course: 'Course',
    lesson: 'Lesson',
    day: DAY,
    sourceUrl: SOURCE_URL,
    packId,
    frameCount: 1,
    segmentCount: 1,
    durationSeconds: 10
  });
  if (options.withCard !== false) {
    const png = new PNG({ width: 16, height: 16 });
    png.data.fill(70);
    store.saveCard({
      id: `${taskId}-card`,
      day: DAY,
      created: `${DAY}T00:00:00Z`,
      source: 'webview',
      track: 'distill',
      course: 'Course',
      courseUrl: SOURCE_URL,
      anchorSeconds: 0,
      taskId,
      png: PNG.sync.write(png),
      width: 16,
      height: 16,
      transcript: [{ time: 1, text: 'original words' }],
      durationSeconds: 10,
      transcriptSource: 'captions',
      transcriptTimeBase: 'course_absolute'
    });
  }
  let generationCalls = 0;
  const makeService = () => {
    const service = new VideoDistillServiceImpl({
      getDefaultAsrProvider: () => 'openai-api',
      generateAiDraft: async (t) => {
        generationCalls += 1;
        return {
          ok: true,
          taskId: t.id,
          draftMarkdown: `# Synthetic note\n\n- Item ${t.segmentCount}`,
          model: 'synthetic',
          chars: 30
        };
      }
    });
    service.setContext({
      userDataDir: root,
      vaultRoot: vault.root,
      store,
      tasks,
      annotations,
      transcriber: {
        name: 'openai-api',
        detail: 'synthetic',
        transcribe: async () => ({
          ok: true,
          engine: 'openai-api',
          detail: 'synthetic',
          segments: []
        })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => SOURCE_URL,
      log: () => {},
      safeRun: async (_id, _label, fn) => fn()
    });
    services.push(service);
    return service;
  };
  const service = makeService();
  const settings = {
    ...DEFAULT_STUDYDESK_SETTINGS,
    llm: { enabled: true, baseUrl: SOURCE_URL, apiKey: 'synthetic', model: 'synthetic' }
  };
  const engine = createMainPipelineEngine({
    getService: () => service,
    getTask: (id) => tasks.getTask(id),
    updateTaskProgressLabel: (id, label) => {
      tasks.updateTask({ id, progressLabel: label });
    },
    markDistilled: (id, pack, hash) => {
      const current = tasks.getTask(id);
      if (!current || current.packId !== pack) return { ok: false };
      const note = vault.findDistillNote(id);
      if (note && draftHashForMarkdown(noteBody(note.content)) !== hash) return { ok: false };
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
  return {
    root,
    store,
    tasks,
    annotations,
    vault,
    draftsDir,
    storePath,
    packId,
    taskId,
    service,
    engine,
    genCalls: () => generationCalls,
    createPipeline: (engineOverride) => {
      const p = new DistillPipelineService({
        storePath,
        engine: engineOverride ? { ...engine, ...engineOverride } : engine
      });
      pipelines.push(p);
      return p;
    },
    reopenService: () => {
      const next = makeService();
      next.setContext({
        userDataDir: root,
        vaultRoot: vault.root,
        store,
        tasks,
        annotations,
        transcriber: {
          name: 'openai-api',
          detail: 'synthetic',
          transcribe: async () => ({
            ok: true,
            engine: 'openai-api',
            detail: 'synthetic',
            segments: []
          })
        },
        events: new EventBus(),
        routes: new PluginRouteRegistry(),
        getDay: () => DAY,
        getReceiverUrl: () => SOURCE_URL,
        log: () => {},
        safeRun: async (_id, _label, fn) => fn()
      });
      return next;
    }
  };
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

describe('Kimi R5 缺陷 2：同 pack 素材变化后流水线不得把旧成品登记为当前版完成', () => {
  it('材料相同、仅生成新版私有稿时仍可核实并补登记原发布（不重生成、不改写原文件）', async () => {
    const h = createHarness('sd-r5-d2-same-');
    let failMark = true;
    const p = h.createPipeline({
      markDistilled: (...markArgs) =>
        failMark
          ? { ok: false, error: 'injected mark failure' }
          : h.engine.markDistilled(...markArgs)
    });
    const first = await p.startRun({ pipelineId: 'pipeline-write-vault', taskId: h.taskId });
    expect(first.ok).toBe(false);
    const note = h.vault.findDistillNote(h.taskId)!;
    const abs = h.vault.validateNoteRelPath(note.relPath);
    const ino = fs.statSync(abs, { bigint: true }).ino;
    const bytes = fs.readFileSync(abs);

    // Only generate a newer private draft — material stays identical.
    const nextDraft = await h.service.generateAiDraft(h.taskId);
    expect(nextDraft.ok).toBe(true);
    expect(nextDraft.draftHash).toBe(first.run?.draftHash);
    const callsBeforeRetry = h.genCalls();

    // A fresh run of the same (or rewritten) scheme must NOT claim another run's write.
    const claim = await p.startRun({ pipelineId: 'pipeline-write-vault', taskId: h.taskId });
    expect(claim.ok).toBe(false);

    failMark = false;
    const reopened = h.createPipeline();
    const retry = await reopened.retryRun(first.run!.id);
    expect(retry.ok, retry.error).toBe(true);
    expect(retry.run?.id).toBe(first.run!.id);
    expect(h.genCalls()).toBe(callsBeforeRetry);
    expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
    expect(fs.readFileSync(abs)).toEqual(bytes);
    expect(h.tasks.getTask(h.taskId)?.status).toBe('distilled');
  });

  it('素材真实更新后保护原产物和凭证、显示材料已更新/待复核，不登记为已完成', async () => {
    const h = createHarness('sd-r5-d2-evidence-');
    const p = h.createPipeline({
      markDistilled: () => ({ ok: false, error: 'injected registration fault' })
    });
    const first = await p.startRun({ pipelineId: 'pipeline-write-vault', taskId: h.taskId });
    expect(first.ok).toBe(false);
    const note = h.vault.findDistillNote(h.taskId)!;
    const abs = h.vault.validateNoteRelPath(note.relPath);
    const ino = fs.statSync(abs, { bigint: true }).ino;
    const bytes = fs.readFileSync(abs);
    const receiptBefore = readVaultPublishIntent(h.draftsDir, h.taskId)?.receipt;
    expect(receiptBefore).toBeDefined();

    expect(
      h.store.setTranscript(
        DAY,
        `${h.taskId}-card`,
        [{ time: 1, text: 'NEW evidence after write' }],
        null,
        { transcriptSource: 'captions', transcriptTimeBase: 'course_absolute' }
      )
    ).toBeTruthy();
    const preview = await h.service.readAiDraft(h.taskId);
    expect(preview.requiresConfirm).not.toBe(true);

    const reopened = h.createPipeline();
    const retry = await reopened.retryRun(first.run!.id);
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(/材料已更新|素材.*已.*变化/);
    const task = h.tasks.getTask(h.taskId)!;
    expect(task.status).toBe('ready_for_agent');
    expect(task.progressLabel).toContain('材料已更新');
    expect(retry.run?.needsReview).toBe(true);
    expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
    expect(fs.readFileSync(abs)).toEqual(bytes);
    expect(readVaultPublishIntent(h.draftsDir, h.taskId)?.receipt?.fileHash).toBe(
      receiptBefore!.fileHash
    );
    expect(h.genCalls()).toBe(1);
    expect(
      (
        await h.service.publishAiDraft({
          taskId: h.taskId,
          expectedDraftHash: first.run!.draftHash!,
          expectedPackId: h.packId
        })
      ).ok
    ).toBe(false);
    expect(h.tasks.getTask(h.taskId)?.status).toBe('ready_for_agent');
  });
});

describe('Kimi R5 缺陷 3：手动独占写成功而回执失败后按原意图和文件身份恢复', () => {
  it('新草稿后旧预览或显式恢复入口均可恢复回执（重开服务后无需重写和重新生成）', async () => {
    const h = createHarness('sd-r5-d3-manual-');
    const firstDraft = await h.service.generateAiDraft(h.taskId);
    expect(firstDraft.ok).toBe(true);
    const publish = (
      draftId?: string,
      draftHash = firstDraft.draftHash!,
      recoverPending?: boolean
    ) =>
      h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: draftHash,
        ...(draftId !== undefined ? { expectedDraftId: draftId } : {}),
        expectedPackId: h.packId,
        ...(recoverPending ? { recoverPending: true } : {})
      });
    const first = await injectReceiptRenameEio(() => publish(firstDraft.draftId));
    expect(first.ok).toBe(false);
    const intent = readVaultPublishIntent(h.draftsDir, h.taskId)!;
    expect(intent.proof).toBeDefined();
    expect(intent.receipt).toBeUndefined();
    const abs = h.vault.validateNoteRelPath(intent.relPath);
    const ino = fs.statSync(abs, { bigint: true }).ino;
    const bytes = fs.readFileSync(abs);

    // Generate a new draft with the same body and a new draftId.
    const next = await h.service.generateAiDraft(h.taskId);
    expect(next.draftHash).toBe(firstDraft.draftHash);
    expect(next.draftId).not.toBe(firstDraft.draftId);

    // Reopen service to prove recovery is durable on disk, not in memory.
    const reopened = h.reopenService();
    // Conflicting run/pipeline source must not be claimable by a manual write.
    const wrongSource = await reopened.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: firstDraft.draftHash!,
      expectedDraftId: firstDraft.draftId,
      expectedPackId: h.packId,
      runId: 'prun_foreign'
    } as Parameters<typeof reopened.publishAiDraft>[0]);
    expect(wrongSource.ok).toBe(false);
    // Forged snapshot identity must not claim recovery.
    const forgedId = await reopened.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: firstDraft.draftHash!,
      expectedDraftId: 'e'.repeat(64),
      expectedPackId: h.packId
    });
    expect(forgedId.ok).toBe(false);
    expect(forgedId.canRecoverPending).toBe(true);

    const recovered = await reopened.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: firstDraft.draftHash!,
      expectedPackId: h.packId,
      recoverPending: true
    });
    expect(recovered.ok, recovered.error).toBe(true);
    expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
    expect(fs.readFileSync(abs)).toEqual(bytes);
    expect(readVaultPublishIntent(h.draftsDir, h.taskId)?.receipt?.fileHash).toBe(
      intent.proof!.fileHash
    );
    expect(h.genCalls()).toBe(2);
  });

  it('拒绝伪造文件（外部写入或替换 inode）、素材版次错误和非法路径', async () => {
    const h = createHarness('sd-r5-d3-reject-');
    const draft = await h.service.generateAiDraft(h.taskId);
    const first = await injectReceiptRenameEio(() =>
      h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: draft.draftHash!,
        expectedDraftId: draft.draftId,
        expectedPackId: h.packId
      })
    );
    expect(first.ok).toBe(false);
    const intent = readVaultPublishIntent(h.draftsDir, h.taskId)!;
    const abs = h.vault.validateNoteRelPath(intent.relPath);
    const bytes = fs.readFileSync(abs);

    // Replace with an external file of identical bytes (different inode).
    fs.unlinkSync(abs);
    fs.writeFileSync(abs, bytes);
    const forgedRetry = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: draft.draftHash!,
      expectedDraftId: draft.draftId,
      expectedPackId: h.packId,
      recoverPending: true
    });
    expect(forgedRetry.ok).toBe(false);
    expect(forgedRetry.conflict).toBe(true);
    expect(readVaultPublishIntent(h.draftsDir, h.taskId)?.receipt).toBeUndefined();

    // Material version changed -> reject recovery, keep original receipt/proof state untouched.
    h.store.setTranscript(
      DAY,
      `${h.taskId}-card`,
      [{ time: 1, text: 'material changed version' }],
      null,
      { transcriptSource: 'captions', transcriptTimeBase: 'course_absolute' }
    );
    const staleMaterial = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: draft.draftHash!,
      expectedPackId: h.packId,
      recoverPending: true
    });
    expect(staleMaterial.ok).toBe(false);
    expect(staleMaterial.conflict).toBe(true);
  });

  it('同 pack 的旧手动意图在无回执时也不会被另一个 task 或 MCP source 冒领', () => {
    const h = createHarness('sd-r5-d3-mcp-', { withCard: true });
    const task = h.tasks.getTask(h.taskId)!;
    const other = h.tasks.createTask({
      ...task,
      id: `${task.id}-other`,
      lesson: 'Lesson 2',
      title: 'Lesson 2'
    });
    const written = writeDistillNote(
      h.vault,
      other,
      { subject: 'Subject', course: 'Course', lesson: 'Lesson 2', body: '# Other\n\nbody' },
      other.packId
    );
    expect(written.ok).toBe(true);
    const inspected = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: h.draftsDir,
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: 'ready_for_agent'
    });
    expect(inspected.state).toBe('none');
  });
});

describe('Kimi R5 缺陷 4：区分从未 link 与已 link 后删除/移动/消失', () => {
  it('仅写入 proof 从未 link 时重试正常写入成功', async () => {
    const h = createHarness('sd-r5-d4-unlinked-');
    const draft = await h.service.generateAiDraft(h.taskId);
    const origLink = fs.linkSync;
    let linkCalled = 0;
    fs.linkSync = (() => {
      linkCalled += 1;
      throw Object.assign(new Error('simulated EIO before link'), { code: 'EIO' });
    }) as typeof fs.linkSync;
    let first;
    try {
      first = await h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: draft.draftHash!,
        expectedDraftId: draft.draftId,
        expectedPackId: h.packId
      });
    } finally {
      fs.linkSync = origLink;
    }
    expect(first.ok).toBe(false);
    expect(linkCalled).toBe(1);
    const inspection = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: h.draftsDir,
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: 'ready_for_agent'
    });
    expect(inspection.state).toBe('no_file');
    const retry = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: draft.draftHash!,
      expectedDraftId: draft.draftId,
      expectedPackId: h.packId
    });
    expect(retry.ok, retry.error).toBe(true);
    expect(h.vault.listNotes()).toHaveLength(1);
  });

  it('已 link、回执未落盘后用户删除或移动笔记，重试和重开均不静默重建并保留凭证', async () => {
    for (const action of ['delete', 'move'] as const) {
      const h = createHarness(`sd-r5-d4-${action}-`);
      const draft = await h.service.generateAiDraft(h.taskId);
      const publish = () =>
        h.service.publishAiDraft({
          taskId: h.taskId,
          expectedDraftHash: draft.draftHash!,
          expectedDraftId: draft.draftId,
          expectedPackId: h.packId
        });
      const first = await injectReceiptRenameEio(publish);
      expect(first.ok).toBe(false);
      const intent = readVaultPublishIntent(h.draftsDir, h.taskId)!;
      expect(intent.proof).toBeDefined();
      expect(intent.linkedAt).toBeDefined();
      const abs = h.vault.validateNoteRelPath(intent.relPath);
      if (action === 'delete') fs.unlinkSync(abs);
      else fs.renameSync(abs, path.join(h.vault.root, 'moved-away.md'));

      const immediate = await publish();
      expect(immediate.ok).toBe(false);
      expect(immediate.conflict).toBe(true);
      expect(fs.existsSync(abs)).toBe(false);

      // Reopen service and also try pipeline retry — neither may recreate the file.
      const reopened = h.reopenService();
      const afterReopen = await reopened.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: draft.draftHash!,
        expectedDraftId: draft.draftId,
        expectedPackId: h.packId
      });
      expect(afterReopen.ok).toBe(false);
      expect(afterReopen.error).toContain('已被删除、移动');
      expect(fs.existsSync(abs)).toBe(false);
      const afterIntent = readVaultPublishIntent(h.draftsDir, h.taskId);
      expect(afterIntent?.proof?.ino).toBe(intent.proof!.ino);
    }
  });
});

describe('Kimi R5 缺陷 8：方案改写叠加 60 条历史淘汰后原运行仍可恢复', () => {
  it('保留原 runId、原方案快照和 AI 检查点跨淘汰、编辑/删除与重开找回，同名方案不代领', async () => {
    const h = createHarness('sd-r5-d8-catalog-');
    let failMark = true;
    const engineOverride = {
      markDistilled: (...args: Parameters<DistillPipelineEngine['markDistilled']>) =>
        failMark
          ? { ok: false, error: 'synthetic registration I/O fault' }
          : h.engine.markDistilled(...args)
    };
    const p = h.createPipeline(engineOverride);
    const steps = [
      { kind: 'transcribe' as const, enabled: true },
      { kind: 'ai_draft' as const, enabled: true },
      { kind: 'write_vault' as const, enabled: true }
    ];
    const saved = p.savePipeline({ name: 'Synthetic custom publish', steps });
    expect(saved.ok).toBe(true);
    const first = await p.startRun({ pipelineId: saved.pipeline!.id, taskId: h.taskId });
    expect(first.ok).toBe(false);
    const runId = first.run!.id;
    const pipelineStore = new PipelineStore(h.storePath);
    const readPendingIds = () => {
      const pending = JSON.parse(fs.readFileSync(`${h.storePath}.pending.json`, 'utf8'));
      return pending.entries.map((entry: { run: { id: string } }) => entry.run.id);
    };
    expect(readPendingIds()).toContain(runId);
    expect(pipelineStore.readRunCheckpoint(runId, h.taskId, saved.pipeline!.id)).not.toBeNull();
    const note = h.vault.findDistillNote(h.taskId)!;
    const abs = h.vault.validateNoteRelPath(note.relPath);
    const ino = fs.statSync(abs, { bigint: true }).ino;
    const bytes = fs.readFileSync(abs);
    const originalAi = first.run!.stepRuns.find((s) => s.kind === 'ai_draft')!;
    expect(originalAi.draftId).toBeTruthy();
    expect(readVaultPublishIntent(h.draftsDir, h.taskId)?.receipt).toBeDefined();

    // Edit scheme to private-only, try same-name startRun, then delete the scheme.
    const edited = p.savePipeline({
      id: saved.pipeline!.id,
      name: 'Synthetic custom publish',
      steps: [{ kind: 'ai_draft', enabled: true }]
    });
    expect(edited.ok).toBe(true);
    expect(p.deletePipeline(saved.pipeline!.id).ok).toBe(true);

    const other = h.tasks.createTask({
      ...h.tasks.getTask(h.taskId)!,
      id: 'eviction-other-task',
      lesson: 'Other lesson',
      title: 'Other lesson'
    });
    for (let i = 0; i < 65; i++) {
      const run = await p.startRun({ pipelineId: 'pipeline-private-draft', taskId: other.id });
      expect(run.ok).toBe(true);
    }
    // After eviction and scheme deletion/edit, startRun on another or same-name scheme must NOT claim.
    const usurpAfterEviction = await p.startRun({
      pipelineId: 'pipeline-private-draft',
      taskId: h.taskId
    });
    expect(usurpAfterEviction.ok).toBe(false);
    const usurpDefaultWrite = await p.startRun({
      pipelineId: 'pipeline-write-vault',
      taskId: h.taskId
    });
    expect(usurpDefaultWrite.ok).toBe(false);
    const sameNameNew = p.savePipeline({
      name: 'Synthetic custom publish',
      steps: [{ kind: 'ai_draft', enabled: true }]
    });
    expect(sameNameNew.ok).toBe(true);
    const usurpSameNameNew = await p.startRun({
      pipelineId: sameNameNew.pipeline!.id,
      taskId: h.taskId
    });
    expect(usurpSameNameNew.ok).toBe(false);
    p.dispose();
    failMark = false;

    const reopened = h.createPipeline(engineOverride);
    const genBeforeRetry = h.genCalls();
    const retry = await reopened.retryRun(runId);
    expect(retry.ok, retry.error).toBe(true);
    expect(retry.run!.id).toBe(first.run!.id);
    expect(retry.run!.pipelineId).toBe(saved.pipeline!.id);
    expect(retry.run!.steps.some((s) => s.kind === 'write_vault')).toBe(true);
    const retriedAi = retry.run!.stepRuns.find((s) => s.kind === 'ai_draft')!;
    expect(retriedAi.draftHash).toBe(originalAi.draftHash);
    expect(retriedAi.draftId).toBe(originalAi.draftId);
    expect(h.genCalls()).toBe(genBeforeRetry);
    expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
    expect(fs.readFileSync(abs)).toEqual(bytes);
    expect(h.vault.listNotes()).toHaveLength(1);
    expect(h.tasks.getTask(h.taskId)?.status).toBe('distilled');
    expect(readPendingIds()).not.toContain(runId);
    expect(pipelineStore.readRunCheckpoint(runId, h.taskId, saved.pipeline!.id)).toBeNull();

    // Retrying a succeeded run is rejected (no duplicate registration).
    const again = await reopened.retryRun(runId);
    expect(again.ok).toBe(false);
    expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
    reopened.dispose();

    for (let restart = 0; restart < 2; restart++) {
      const restarted = h.createPipeline(engineOverride);
      expect(restarted.getRecoveredRunIds()).not.toContain(runId);
      const runs = restarted.getCatalogSnapshot().runs;
      expect(runs).toHaveLength(60);
      expect(runs.some((run) => run.id === runId)).toBe(false);
      expect(readPendingIds()).not.toContain(runId);
      expect(pipelineStore.readRunCheckpoint(runId, h.taskId, saved.pipeline!.id)).toBeNull();
      expect(fs.statSync(abs, { bigint: true }).ino).toBe(ino);
      expect(fs.readFileSync(abs)).toEqual(bytes);
      restarted.dispose();
    }
  }, 20_000);

  it('待登记索引更新失败时保留旧运行的终态，重开后补清理再淘汰', () => {
    const root = makeRoot('sd-r5-d8-sidecar-fault-');
    const storePath = path.join(root, 'pipelines.json');
    const pendingPath = `${storePath}.pending.json`;
    const store = new PipelineStore(storePath);
    const { document } = store.load();
    const scheme = document.pipelines.find((entry) => entry.id === 'pipeline-write-vault')!;
    const oldDate = '2026-01-01T00:00:00.000Z';
    const pending: PipelineRunRecord = {
      id: 'old-run',
      pipelineId: scheme.id,
      pipelineName: scheme.name,
      steps: scheme.steps,
      taskId: 'old-task',
      taskTitle: 'Old task',
      packId: null,
      status: 'running',
      currentStepIndex: 2,
      stepRuns: [],
      draftHash: null,
      relPath: null,
      error: null,
      createdAt: oldDate,
      startedAt: oldDate,
      finishedAt: null,
      updatedAt: oldDate,
      retryOf: null
    };
    const history = Array.from({ length: 65 }, (_, index): PipelineRunRecord => ({
      ...pending,
      id: `another-run-${index}`,
      status: 'succeeded',
      createdAt: '2026-01-02T00:00:00.000Z'
    }));
    store.save({ ...document, runs: [pending, ...history] });
    store.saveRunCheckpoint(pending);
    expect(store.loadPendingRunEntry(pending.id)?.run.status).toBe('running');

    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === pendingPath) {
        throw Object.assign(new Error('synthetic index fault'), { code: 'EIO' });
      }
      return rename(from, to);
    };
    try {
      store.save({ ...document, runs: [{ ...pending, status: 'succeeded' }, ...history] });
    } finally {
      fs.renameSync = rename;
    }
    expect(store.loadPendingRunEntry(pending.id)?.run.status).toBe('running');
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    expect(persisted.runs).toContainEqual(
      expect.objectContaining({ id: pending.id, status: 'succeeded' })
    );

    const reopened = new PipelineStore(storePath).load();
    expect(reopened.interruptedRunIds).toEqual([]);
    expect(reopened.document.runs).toHaveLength(60);
    expect(reopened.document.runs.some((run) => run.id === pending.id)).toBe(false);
    expect(store.loadPendingRunEntry(pending.id)).toBeNull();
    expect(store.readRunCheckpoint(pending.id, pending.taskId, scheme.id)).toBeNull();
  });

  it('原运行行即使从 pipelines.json 被清除，仍可从持久化待登记索引与原 AI 检查点找回', async () => {
    const h = createHarness('sd-r5-d8-pruned-row-');
    let failMark = true;
    const p = h.createPipeline({
      markDistilled: () => (failMark ? { ok: false, error: 'registration fault' } : { ok: true })
    });
    const saved = p.savePipeline({
      name: 'Custom publish row test',
      steps: [
        { kind: 'ai_draft', enabled: true },
        { kind: 'write_vault', enabled: true }
      ]
    });
    const first = await p.startRun({ pipelineId: saved.pipeline!.id, taskId: h.taskId });
    expect(first.ok).toBe(false);
    const ai = first.run!.stepRuns.find((s) => s.kind === 'ai_draft')!;
    p.savePipeline({
      id: saved.pipeline!.id,
      name: 'Custom publish renamed',
      steps: [{ kind: 'ai_draft', enabled: true }]
    });
    const doc = JSON.parse(fs.readFileSync(h.storePath, 'utf8'));
    doc.runs = doc.runs.filter((entry: { id: string }) => entry.id !== first.run!.id);
    fs.writeFileSync(h.storePath, JSON.stringify(doc, null, 2));
    p.dispose();

    failMark = true; // Even if markDistilled still fails, the first attempt must reach write_vault without regenerating.
    const p2 = h.createPipeline({
      markDistilled: () => ({ ok: true })
    });
    const callsBefore = h.genCalls();
    const retry = await p2.retryRun(first.run!.id);
    expect(retry.ok, retry.error).toBe(true);
    expect(retry.run!.id).toBe(first.run!.id);
    expect(retry.run!.pipelineName).toBe('Custom publish row test');
    const retriedAi = retry.run!.stepRuns.find((s) => s.kind === 'ai_draft')!;
    expect(retriedAi.draftHash).toBe(ai.draftHash);
    expect(retriedAi.draftId).toBe(ai.draftId);
    expect(h.genCalls()).toBe(callsBefore);
    expect(h.vault.listNotes()).toHaveLength(1);
  });
});

describe('Kimi R5 缺陷 4（真实子进程 SIGKILL 窗口）', () => {
  let workerPath: string | null = null;

  function getWorker(): string {
    if (workerPath && fs.existsSync(workerPath)) return workerPath;
    const rootDir = path.resolve(__dirname, '../..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-r5-sigkill-worker-'));
    roots.push(dir);
    const entry = path.join(dir, 'worker.ts');
    workerPath = path.join(dir, 'worker.cjs');
    fs.writeFileSync(
      entry,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `import { StudyStore } from ${JSON.stringify(path.join(rootDir, 'src/entities/store/studyStore.ts'))};`,
        `import { TaskStore } from ${JSON.stringify(path.join(rootDir, 'src/core/taskStore.ts'))};`,
        `import { AnnotationStore } from ${JSON.stringify(path.join(rootDir, 'src/core/annotationStore.ts'))};`,
        `import { NotesVault } from ${JSON.stringify(path.join(rootDir, 'src/entities/notes/notesVault.ts'))};`,
        `import { EventBus } from ${JSON.stringify(path.join(rootDir, 'src/core/eventBus.ts'))};`,
        `import { PluginRouteRegistry } from ${JSON.stringify(path.join(rootDir, 'src/core/routeRegistry.ts'))};`,
        `import { VideoDistillServiceImpl } from ${JSON.stringify(path.join(rootDir, 'src/plugins/video-distill/service.ts'))};`,
        `import { inspectVaultPublishRecovery, readVaultPublishIntent } from ${JSON.stringify(path.join(rootDir, 'src/plugins/video-distill/vaultPublishJournal.ts'))};`,
        'const mode = process.argv[2];',
        'const root = process.argv[3];',
        'async function makeService() {',
        "  const store = new StudyStore(path.join(root, 'store')); store.init();",
        '  const tasks = new TaskStore(store.dbPath); tasks.init();',
        '  const annotations = new AnnotationStore(store.dbPath); annotations.init();',
        "  const vault = new NotesVault(path.join(root, 'vault')); vault.init();",
        '  const service = new VideoDistillServiceImpl({ getDefaultAsrProvider: () => "openai-api",',
        '    generateAiDraft: async t => ({ ok: true, taskId: t.id, draftMarkdown: "# Note body\\n\\nhello", model: "m", chars: 20 }) });',
        '  service.setContext({ userDataDir: root, vaultRoot: vault.root, store, tasks, annotations,',
        "    transcriber: { name: 'openai-api', detail: 's', transcribe: async () => ({ ok: true, segments: [] }) },",
        "    events: new EventBus(), routes: new PluginRouteRegistry(), getDay: () => '2026-01-01', getReceiverUrl: () => 'http://127.0.0.1:1/', log: () => {},",
        '    safeRun: async (_i, _l, fn) => fn() });',
        '  return { store, tasks, annotations, vault, service };',
        '}',
        'async function main() {',
        "  if (mode === 'seed') {",
        '    const { store, tasks, annotations } = await makeService();',
        "    tasks.createTask({ id: 't1', kind: 'manual_notes', status: 'ready_for_agent', title: 'L', subject: 'S', course: 'C', lesson: 'L', day: '2026-01-01', sourceUrl: 'http://127.0.0.1:1/', packId: 'pack-a', frameCount: 1, segmentCount: 1 });",
        '    tasks.close(); annotations.close(); store.close(); return;',
        '  }',
        '  const { store, tasks, annotations, vault, service } = await makeService();',
        '  const gen = await service.generateAiDraft("t1");',
        '  const pub = () => service.publishAiDraft({ taskId: "t1", expectedDraftHash: gen.draftHash, expectedDraftId: gen.draftId, expectedPackId: "pack-a" });',
        "  if (mode === 'kill_before_link' || mode === 'kill_after_link') {",
        '    const origLink = fs.linkSync;',
        '    fs.linkSync = (from, to) => {',
        "      const isNote = String(to).endsWith('.md') && String(to).includes('/notes/');",
        "      if (isNote && mode === 'kill_before_link') process.kill(process.pid, 'SIGKILL');",
        '      origLink(from, to);',
        "      if (isNote && mode === 'kill_after_link') process.kill(process.pid, 'SIGKILL');",
        '      return undefined;',
        '    };',
        '    await pub();',
        '  } else {',
        "    const intentBefore = readVaultPublishIntent(path.join(root, 'store', 'drafts'), 't1');",
        '    const notesBefore = vault.listNotes();',
        "    if (process.argv[4] === 'delete' && notesBefore[0]) fs.unlinkSync(vault.validateNoteRelPath(notesBefore[0].relPath));",
        "    if (process.argv[4] === 'move' && notesBefore[0]) fs.renameSync(vault.validateNoteRelPath(notesBefore[0].relPath), path.join(root, 'vault', 'moved-away.md'));",
        '    const inspection = inspectVaultPublishRecovery({ vault, draftsDir: path.join(root, "store", "drafts"), taskId: "t1", livePackId: "pack-a", taskStatus: "ready_for_agent" });',
        '    const r = await pub();',
        '    const notesAfter = vault.listNotes();',
        '    const intentAfter = readVaultPublishIntent(path.join(root, "store", "drafts"), "t1");',
        '    console.log("OUT:" + JSON.stringify({ ok: r.ok, conflict: r.conflict, error: r.error, inspection: inspection.state, notesAfter: notesAfter.length, proofKept: Boolean(intentAfter?.proof), sameProofIno: intentAfter?.proof?.ino === intentBefore?.proof?.ino, receiptSaved: Boolean(intentAfter?.receipt) }));',
        '  }',
        '  await service.dispose(); tasks.close(); annotations.close(); store.close();',
        '}',
        'main().catch(e => { console.error(e); process.exit(2); });'
      ].join('\n')
    );
    buildSync({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: workerPath,
      external: ['electron'],
      logLevel: 'silent'
    });
    return workerPath;
  }

  function runWorker(mode: string, root: string, action?: string) {
    return spawnSync(process.execPath, [getWorker(), mode, root, ...(action ? [action] : [])], {
      encoding: 'utf8',
      timeout: 30_000
    });
  }

  it('真实 SIGKILL：从未 link（link 前）重开正常重试；已 link（link 后、回执前）删除或移动后重开绝不重建', () => {
    // 1) Never linked -> retry writes once.
    const neverLinked = makeRoot('sd-r5-sk-before-');
    runWorker('seed', neverLinked);
    expect(runWorker('kill_before_link', neverLinked).signal).toBe('SIGKILL');
    const neverRetry = runWorker('resume', neverLinked, 'none');
    const neverOut = JSON.parse(
      neverRetry.stdout
        .trim()
        .split('\n')
        .find((l) => l.startsWith('OUT:'))!
        .slice(4)
    );
    expect(neverOut).toMatchObject({
      ok: true,
      inspection: 'no_file',
      notesAfter: 1,
      receiptSaved: true
    });

    // 2) Linked right before SIGKILL (before linkedAt persisted), then deleted -> no silent rebuild.
    const linkedDel = makeRoot('sd-r5-sk-link-del-');
    runWorker('seed', linkedDel);
    expect(runWorker('kill_after_link', linkedDel).signal).toBe('SIGKILL');
    const delRetry = runWorker('resume', linkedDel, 'delete');
    const delOut = JSON.parse(
      delRetry.stdout
        .trim()
        .split('\n')
        .find((l) => l.startsWith('OUT:'))!
        .slice(4)
    );
    expect(delOut).toMatchObject({
      ok: false,
      conflict: true,
      inspection: 'conflict',
      notesAfter: 0,
      proofKept: true,
      sameProofIno: true
    });
    expect(delOut.error).toContain('已被删除、移动');

    // 3) Linked, then moved away -> no silent rebuild at original path.
    const linkedMove = makeRoot('sd-r5-sk-link-move-');
    runWorker('seed', linkedMove);
    expect(runWorker('kill_after_link', linkedMove).signal).toBe('SIGKILL');
    const moveRetry = runWorker('resume', linkedMove, 'move');
    const moveOut = JSON.parse(
      moveRetry.stdout
        .trim()
        .split('\n')
        .find((l) => l.startsWith('OUT:'))!
        .slice(4)
    );
    expect(moveOut).toMatchObject({ ok: false, conflict: true, notesAfter: 0 });
    expect(fs.existsSync(path.join(linkedMove, 'vault', 'moved-away.md'))).toBe(true);
  });
});
