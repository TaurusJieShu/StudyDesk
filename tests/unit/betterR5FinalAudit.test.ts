import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { retainPipelineRuns } from '../../src/entities/pipeline/pipelineStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { createMainPipelineEngine } from '../../src/main/pipelineEngine';
import { OpenAiApiTranscriber, resetOpenAiResponseFormatCache } from '../../src/main/transcriber';
import { defaultDraftsDir, readPrivateDraftPointer } from '../../src/plugins/video-distill/aiDraft';
import { DistillPipelineService } from '../../src/plugins/video-distill/pipelineService';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  inspectVaultPublishRecovery,
  readVaultPublishIntent,
  recordExclusiveNoteProof,
  writeVaultPublishIntent
} from '../../src/plugins/video-distill/vaultPublishJournal';
import { MAX_PIPELINE_RUNS, type PipelineRunRecord } from '../../src/shared/pipeline';

const DAY = '2026-12-27';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetOpenAiResponseFormatCache();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makePng(fill: number): Buffer {
  const png = new PNG({ width: 16, height: 16 });
  png.data.fill(fill);
  return PNG.sync.write(png);
}

function createAuditHarness(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeRoot = path.join(root, 'store');
  const vaultRoot = path.join(root, 'vault');
  const draftsDir = defaultDraftsDir(storeRoot);
  const store = new StudyStore(storeRoot);
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const vault = new NotesVault(vaultRoot);
  vault.init();

  const sourceUrl = 'http://127.0.0.1:9/audit-lesson';
  const packId = packIdFor(DAY, '终审课程', sourceUrl);
  const taskId = 'task_audit_1';
  tasks.createTask({
    id: taskId,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    subject: '计算机',
    course: '终审课程',
    title: '第一讲',
    lesson: '第一讲',
    packId,
    day: DAY,
    sourceUrl,
    durationSeconds: 30,
    frameCount: 1,
    segmentCount: 1
  });
  const savedCard = store.saveCard({
    id: 'card_audit_1',
    day: DAY,
    created: `${DAY}T02:00:00Z`,
    source: 'webview',
    track: 'distill',
    course: '终审课程',
    courseUrl: sourceUrl,
    anchorSeconds: 5,
    taskId,
    png: makePng(64),
    width: 16,
    height: 16,
    transcript: [{ time: 5, text: '原始转写内容' }],
    durationSeconds: 30,
    transcriptSource: 'captions',
    transcriptTimeBase: 'course_absolute'
  });

  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'openai-api',
    generateAiDraft: async (task) => ({
      ok: true,
      taskId: task.id,
      draftMarkdown: '# 终审笔记\n\n- 要点一\n',
      model: 'synthetic-model',
      chars: 20
    })
  });
  const events = new EventBus();
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber: {
      name: 'openai-api',
      detail: 'synthetic',
      transcribe: async () => ({ ok: true, segments: [] })
    },
    events,
    routes: new PluginRouteRegistry(),
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:1/',
    log: () => {},
    safeRun: async (_id, _label, fn) => fn()
  };
  service.setContext(ctx);
  cleanups.push(async () => {
    await service.dispose();
    annotations.close();
    tasks.close();
    store.close();
  });

  return {
    root,
    storeRoot,
    vaultRoot,
    draftsDir,
    store,
    tasks,
    vault,
    service,
    taskId,
    packId,
    cardPath: store.resolveAsset(savedCard.card.image)
  };
}

describe('Better R5 独立终审修复回归', () => {
  it('1. 存在待恢复手动 Vault 写入时，启动含 write_vault 的流水线必须拒绝且不生成 undefined runId', async () => {
    const h = createAuditHarness('sd-audit-manual-pipe-');
    const gen = await h.service.generateAiDraft(h.taskId);
    expect(gen.ok).toBe(true);

    const origRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (
        String(to).endsWith(`/publish-intents/${h.taskId}.json`) &&
        JSON.parse(String(fs.readFileSync(from, 'utf8'))).receipt
      ) {
        throw Object.assign(new Error('injected receipt EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    }) as typeof fs.renameSync;
    try {
      const pub = await h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: gen.draftHash,
        expectedDraftId: gen.draftId,
        expectedPackId: h.packId
      });
      expect(pub.ok).toBe(false);
    } finally {
      fs.renameSync = origRename;
    }

    const engine = createMainPipelineEngine({
      getService: () => h.service,
      getTask: (id) => h.tasks.getTask(id),
      getSettings: () =>
        ({
          llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }
        }) as never,
      markDistilled: (id) => {
        const updated = h.tasks.updateTask({ id, status: 'distilled' });
        return updated ? { ok: true, task: updated } : { ok: false, error: 'missing' };
      },
      notesVault: h.vault,
      draftsDir: h.draftsDir
    });
    const pipelineService = new DistillPipelineService({
      storePath: path.join(h.root, 'pipelines.json'),
      engine
    });
    const started = await pipelineService.startRun({
      pipelineId: 'pipeline-write-vault',
      taskId: h.taskId
    });
    expect(started.ok).toBe(false);
    expect(started.error).toContain('原发布入口');
    expect(pipelineService.getCatalogSnapshot().runs).toHaveLength(0);
    pipelineService.dispose();
  });

  it('2. link 后缺失 linkedAt 时先只读巡检再删文件，仍封存 linkedAt 且绝不静默重建；缺 vault 参数拒绝覆盖既有 proof', async () => {
    const h = createAuditHarness('sd-audit-linked-seal-');
    const gen = await h.service.generateAiDraft(h.taskId);
    expect(gen.ok).toBe(true);

    // Simulate process dying right after linkSync (before linkedAt and receipt).
    const origRename = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith(`/publish-intents/${h.taskId}.json`)) {
        const parsed = JSON.parse(String(fs.readFileSync(from, 'utf8'))) as {
          linkedAt?: string;
          receipt?: unknown;
        };
        if (parsed.linkedAt || parsed.receipt) {
          throw Object.assign(new Error('injected post-link crash'), { code: 'EIO' });
        }
      }
      return origRename(from, to);
    }) as typeof fs.renameSync;
    try {
      const pub = await h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: gen.draftHash,
        expectedDraftId: gen.draftId,
        expectedPackId: h.packId
      });
      expect(pub.ok).toBe(false);
    } finally {
      fs.renameSync = origRename;
    }

    const beforeInspect = readVaultPublishIntent(h.draftsDir, h.taskId)!;
    expect(beforeInspect.proof).toBeDefined();
    expect(beforeInspect.linkedAt).toBeUndefined();
    expect(beforeInspect.receipt).toBeUndefined();

    // Calling writeVaultPublishIntent / recordExclusiveNoteProof without `vault` must refuse to clobber proof.
    expect(() =>
      writeVaultPublishIntent(h.draftsDir, {
        taskId: h.taskId,
        packId: h.packId,
        draftHash: 'b'.repeat(64),
        generationSeq: 99,
        relPath: beforeInspect.relPath
      })
    ).toThrow(/拒绝替换/);
    expect(() =>
      recordExclusiveNoteProof(h.draftsDir, beforeInspect, {
        ...beforeInspect.proof!,
        ino: '999999999'
      })
    ).toThrow(/拒绝覆盖/);

    // First read-only inspect (e.g. readAiDraft while target still exists) seals linkedAt.
    const firstInspect = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: h.draftsDir,
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: 'ready_for_agent',
      task: h.tasks.getTask(h.taskId),
      getMaterialVersion: (t) => h.service.getDraftMaterialVersion(t)
    });
    expect(firstInspect.state).toBe('recoverable');
    const afterInspect = readVaultPublishIntent(h.draftsDir, h.taskId)!;
    expect(afterInspect.linkedAt).toBeTruthy();

    // Now user deletes the Vault file -> subsequent inspect & retry MUST conflict, never rebuild.
    const noteAbs = h.vault.validateNoteRelPath(beforeInspect.relPath);
    fs.unlinkSync(noteAbs);
    const afterDelete = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: h.draftsDir,
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: 'ready_for_agent'
    });
    expect(afterDelete.state).toBe('conflict');
    const retry = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: gen.draftHash,
      expectedDraftId: gen.draftId,
      expectedPackId: h.packId
    });
    expect(retry.ok).toBe(false);
    expect(retry.conflict).toBe(true);
    expect(fs.existsSync(noteAbs)).toBe(false);
  });

  it('3. publishAiDraftExclusive 在 readCurrentAiDraft 与写盘之间换帧时必须拦截（不以新哈希发布旧稿）', async () => {
    const h = createAuditHarness('sd-audit-toctou-');
    const gen = await h.service.generateAiDraft(h.taskId);
    expect(gen.ok).toBe(true);
    const pointerBefore = readPrivateDraftPointer(h.draftsDir, h.taskId)!;

    // Intercept `draftMaterialVersion` so the first call (inside readCurrentAiDraft) sees the
    // original frame, then swap the frame bytes before the second pre-write verification call.
    const svc = h.service as unknown as {
      draftMaterialVersion: (ctx: PluginKernelContext, task: unknown) => Promise<string>;
    };
    const origDraftMaterialVersion = svc.draftMaterialVersion.bind(h.service);
    let calls = 0;
    svc.draftMaterialVersion = async (ctxArg, taskArg) => {
      calls += 1;
      const result = await origDraftMaterialVersion(ctxArg, taskArg);
      if (calls === 1) {
        fs.writeFileSync(h.cardPath, makePng(220));
      }
      return result;
    };

    const pub = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: gen.draftHash,
      expectedDraftId: gen.draftId,
      expectedPackId: h.packId
    });
    expect(pub.ok).toBe(false);
    expect(pub.staleDraft).toBe(true);
    expect(h.vault.listNotes()).toHaveLength(0);
    expect(readPrivateDraftPointer(h.draftsDir, h.taskId)?.materialVersion).toBe(
      pointerBefore.materialVersion
    );
  });

  it('4. failed 任务在恢复回执或 markDistilled 失败时保留原 failed 状态与错误信息，不静默清空', async () => {
    const h = createAuditHarness('sd-audit-rollback-');
    const gen = await h.service.generateAiDraft(h.taskId);
    expect(gen.ok).toBe(true);

    // Write Vault note but fail receipt persistence.
    const origRename = fs.renameSync;
    let failReceipt = true;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (
        failReceipt &&
        String(to).endsWith(`/publish-intents/${h.taskId}.json`) &&
        JSON.parse(String(fs.readFileSync(from, 'utf8'))).receipt
      ) {
        throw Object.assign(new Error('persistent receipt EIO'), { code: 'EIO' });
      }
      return origRename(from, to);
    }) as typeof fs.renameSync;
    try {
      const first = await h.service.publishAiDraft({
        taskId: h.taskId,
        expectedDraftHash: gen.draftHash,
        expectedDraftId: gen.draftId,
        expectedPackId: h.packId
      });
      expect(first.ok).toBe(false);

      // Simulate unrelated ASR retry failure leaving task in `failed`.
      h.tasks.updateTask({ id: h.taskId, status: 'failed', error: 'ASR 时间戳无效' });

      // Manual recovery fails writing receipt -> status & error must NOT be wiped to ready_for_agent.
      const recFail = await h.service.publishAiDraft({
        taskId: h.taskId,
        recoverPending: true,
        expectedPackId: h.packId
      });
      expect(recFail.ok).toBe(false);
      expect(h.tasks.getTask(h.taskId)).toMatchObject({
        status: 'failed',
        error: 'ASR 时间戳无效'
      });

      // Once receipt persistence works again, manual recovery succeeds and restores ready_for_agent.
      failReceipt = false;
      const recOk = await h.service.publishAiDraft({
        taskId: h.taskId,
        recoverPending: true,
        expectedPackId: h.packId
      });
      expect(recOk.ok, recOk.error).toBe(true);
      expect(h.tasks.getTask(h.taskId)?.status).toBe('ready_for_agent');
    } finally {
      fs.renameSync = origRename;
    }

    // Pipeline rollback test: if markDistilled fails, restoreFailedStatus restores failed + original error.
    const h2 = createAuditHarness('sd-audit-pipe-rollback-');
    let failMark = true;
    const engine = createMainPipelineEngine({
      getService: () => h2.service,
      getTask: (id) => h2.tasks.getTask(id),
      getSettings: () =>
        ({
          llm: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm' }
        }) as never,
      restoreTaskStatus: (id) => {
        h2.tasks.updateTask({ id, status: 'ready_for_agent', error: null });
      },
      restoreTaskFailureStatus: (id, err) => {
        h2.tasks.updateTask({ id, status: 'failed', error: err });
      },
      markDistilled: (id) => {
        if (failMark) return { ok: false, error: 'markDistilled EIO' };
        const updated = h2.tasks.updateTask({ id, status: 'distilled' });
        return updated ? { ok: true, task: updated } : { ok: false, error: 'missing' };
      },
      notesVault: h2.vault,
      draftsDir: h2.draftsDir
    });
    const pipelineService = new DistillPipelineService({
      storePath: path.join(h2.root, 'pipelines.json'),
      engine
    });
    const firstRun = await pipelineService.startRun({
      pipelineId: 'pipeline-write-vault',
      taskId: h2.taskId
    });
    expect(firstRun.ok).toBe(false);

    h2.tasks.updateTask({ id: h2.taskId, status: 'failed', error: '离线补转失败' });
    const retryStillFails = await pipelineService.retryRun(firstRun.run!.id);
    expect(retryStillFails.ok).toBe(false);
    expect(h2.tasks.getTask(h2.taskId)).toMatchObject({
      status: 'failed',
      error: '离线补转失败'
    });

    failMark = false;
    const retryOk = await pipelineService.retryRun(firstRun.run!.id);
    expect(retryOk.ok, retryOk.error).toBe(true);
    expect(h2.tasks.getTask(h2.taskId)?.status).toBe('distilled');
    pipelineService.dispose();
  });

  it('5. retainPipelineRuns 真正淘汰超出 MAX_PIPELINE_RUNS 的普通历史，同时永久保留未完成的 write_vault 运行', () => {
    const mkRun = (
      id: string,
      minute: number,
      status: PipelineRunRecord['status'],
      hasWriteVault: boolean
    ): PipelineRunRecord => {
      const ts = new Date(Date.UTC(2026, 11, 27, 0, minute, 0)).toISOString();
      return {
        id,
        pipelineId: 'p1',
        pipelineName: 'P1',
        steps: hasWriteVault
          ? [
              { kind: 'ai_draft', enabled: true },
              { kind: 'write_vault', enabled: true }
            ]
          : [{ kind: 'ai_draft', enabled: true }],
        taskId: 't1',
        taskTitle: 'T1',
        packId: 'pack-1',
        status,
        currentStepIndex: null,
        stepRuns: [],
        draftHash: null,
        relPath: null,
        error: null,
        createdAt: ts,
        startedAt: ts,
        finishedAt: status === 'succeeded' ? ts : null,
        updatedAt: ts,
        retryOf: null
      };
    };

    const runs: PipelineRunRecord[] = [
      mkRun('pending-old-1', 1, 'failed', true),
      mkRun('pending-old-2', 2, 'interrupted', true)
    ];
    for (let i = 0; i < MAX_PIPELINE_RUNS + 20; i += 1) {
      runs.push(mkRun(`ok-${String(i).padStart(3, '0')}`, 10 + i, 'succeeded', false));
    }
    const retained = retainPipelineRuns(runs);
    expect(retained).toHaveLength(MAX_PIPELINE_RUNS + 2);
    expect(retained.some((r) => r.id === 'pending-old-1')).toBe(true);
    expect(retained.some((r) => r.id === 'pending-old-2')).toBe(true);
    // Newest ordinary runs are kept; oldest ordinary run ok-000 is evicted.
    expect(
      retained.some((r) => r.id === `ok-${String(MAX_PIPELINE_RUNS + 19).padStart(3, '0')}`)
    ).toBe(true);
    expect(retained.some((r) => r.id === 'ok-000')).toBe(false);
  });

  it('6. ASR 响应仅有 segments:null（无 text）或省略 start 但 end 为负值时均拒绝，不冒充静音或合法估算', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-audit-asr-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wav = path.join(dir, 'dummy.wav');
    fs.writeFileSync(wav, Buffer.alloc(64));

    let responseBody: unknown = { segments: null };
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responseBody));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const asr = new OpenAiApiTranscriber(() => ({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));

    responseBody = { segments: null };
    const nullSegmentsOnly = await asr.transcribe(wav);
    expect(nullSegmentsOnly.ok).toBe(false);
    expect(nullSegmentsOnly.silent).not.toBe(true);

    responseBody = { text: '', segments: null };
    const emptyTextNullSegments = await asr.transcribe(wav);
    expect(emptyTextNullSegments.ok).toBe(true);
    expect(emptyTextNullSegments.silent).toBe(true);

    responseBody = { segments: [{ end: -1, text: 'negative end only' }] };
    const negativeEnd = await asr.transcribe(wav);
    expect(negativeEnd.ok).toBe(false);
  });

  it('7. checkPublishMaterialChanged 在 DB 损坏无法核验时 fail-closed，存在 live hook 时无需重开 SQLite', async () => {
    const h = createAuditHarness('sd-audit-fail-closed-');
    const gen = await h.service.generateAiDraft(h.taskId);
    expect(gen.ok).toBe(true);
    const pub = await h.service.publishAiDraft({
      taskId: h.taskId,
      expectedDraftHash: gen.draftHash,
      expectedDraftId: gen.draftId,
      expectedPackId: h.packId
    });
    expect(pub.ok).toBe(true);

    // Live hook detects frame change even if standalone DB is untouched or unavailable.
    const liveTask = h.tasks.getTask(h.taskId)!;
    const mismatch = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: h.draftsDir,
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: liveTask.status,
      task: liveTask,
      getMaterialVersion: () => `frames-v2:${'f'.repeat(64)}`
    });
    expect(mismatch.state).toBe('conflict');
    if (mismatch.state === 'conflict') {
      expect(mismatch.materialUpdated).toBe(true);
    }

    // Without live hook, if studydesk.db exists on disk yet is corrupted/unreadable -> fail closed.
    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-audit-corrupt-db-'));
    cleanups.push(() => fs.rmSync(isolatedRoot, { recursive: true, force: true }));
    fs.cpSync(h.draftsDir, path.join(isolatedRoot, 'drafts'), { recursive: true });
    fs.writeFileSync(path.join(isolatedRoot, 'studydesk.db'), 'not-a-sqlite-db');
    const failClosed = inspectVaultPublishRecovery({
      vault: h.vault,
      draftsDir: path.join(isolatedRoot, 'drafts'),
      taskId: h.taskId,
      livePackId: h.packId,
      taskStatus: 'ready_for_agent'
    });
    expect(failClosed.state).toBe('conflict');
    if (failClosed.state === 'conflict') {
      expect(failClosed.materialUpdated).toBe(true);
    }
  });
});
