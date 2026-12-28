import {
  enabledPipelineSteps,
  normalizePipelineName,
  normalizePipelineSteps,
  taskNeedsTranscription,
  validatePipelineDefinition,
  validatePipelineForTask,
  validatePipelineName,
  validatePipelineStepsShape,
  type DistillPipelineRecord,
  type PipelineCatalog,
  type PipelineLlmStatus,
  type PipelineMutationResult,
  type PipelineRunRecord,
  type PipelineRunResult,
  type PipelineStep,
  type PipelineStepRun,
  type PipelineStepRunStatus,
  type PipelineValidationContext,
  type PipelineValidationIssue,
  type PipelineValidationResult,
  type PipelineVaultTarget
} from '../../shared/pipeline';
import type { AiDraftResult, DistillTask, DistillTaskActionResult } from '../../shared/tasks';
import {
  PipelineStore,
  clonePipelineCatalog,
  newPipelineId,
  newPipelineRunId,
  type PipelineCatalogDocument
} from '../../entities/pipeline/pipelineStore';
import {
  acquireTaskOperationLease,
  releaseTaskOperationLease,
  runWithTaskOperationLease,
  type TaskOperationLease
} from './taskOperationLease';

const PIPELINE_TASK_LEASE_SCOPE = 'video-distill-task';

export type PipelineVaultRecoveryInspection =
  | { state: 'none' }
  | { state: 'missing_file' }
  | {
      state: 'recoverable';
      relPath: string;
      draftHash: string;
      generationSeq?: number;
      runId?: string;
      pipelineId?: string;
    }
  | { state: 'conflict'; reason: string; relPath?: string; needsReview?: boolean };

export interface DistillPipelineEngine {
  getTask(taskId: string): DistillTask | null;
  getLlmStatus(): PipelineLlmStatus;
  findExistingVaultNote(taskId: string): string | null;
  vaultTargetForTask(
    task: Pick<DistillTask, 'subject' | 'course' | 'lesson' | 'title'>
  ): PipelineVaultTarget | null;
  transcribe(taskId: string): Promise<DistillTaskActionResult>;
  generateAiDraft(taskId: string, expectedPackId?: string | null): Promise<AiDraftResult>;
  publishAiDraft(input: {
    taskId: string;
    expectedDraftHash: string;
    expectedDraftId?: string;
    expectedPackId?: string | null;
    runId?: string;
    pipelineId?: string;
  }): Promise<AiDraftResult>;
  markDistilled(
    taskId: string,
    expectedPackId?: string | null,
    expectedDraftHash?: string
  ): Promise<DistillTaskActionResult> | DistillTaskActionResult;
  markPublishNeedsReview?(taskId: string, reason: string): void;
  restoreReadyForCompletion?(taskId: string): void;
  restoreFailedStatus?(taskId: string, error: string | null): void;
  readLatestDraft?(taskId: string): Promise<Pick<AiDraftResult, 'draftHash' | 'draftId'> | null>;
  readLatestDraftHash?(taskId: string): Promise<string | null>;
  preparePublishIntent?(intent: {
    taskId: string;
    packId: string | null;
    draftHash: string;
    relPath: string;
    generationSeq?: number;
    runId?: string;
    pipelineId?: string;
    materialVersion?: string;
  }): void;
  recordPublishReceipt?(receipt: {
    taskId: string;
    packId: string | null;
    draftHash: string;
    relPath: string;
    generationSeq?: number;
  }): void;
  clearPublishIntent?(taskId: string): void;
  inspectPublishRecovery?(target: {
    taskId: string;
    packId: string | null;
  }): PipelineVaultRecoveryInspection;
}

export type PipelineChangeReason = 'catalog' | 'run' | 'run-step' | 'run-finished';

export interface PipelineChangeEvent {
  reason: PipelineChangeReason;
  run?: PipelineRunRecord;
  taskId?: string;
}

export interface DistillPipelineServiceOptions {
  storePath: string;
  engine: DistillPipelineEngine;
  now?: () => Date;
  onChange?: (event: PipelineChangeEvent) => void;
  log?: (event: string, detail?: Record<string, unknown>) => void;
}

class PipelineStopError extends Error {
  readonly interrupted: boolean;

  constructor(message: string, interrupted: boolean) {
    super(message);
    this.name = 'PipelineStopError';
    this.interrupted = interrupted;
  }
}

class PipelinePersistenceError extends Error {
  constructor(cause: unknown) {
    super(`无法保存流水线状态：${errorMessage(cause)}`, { cause });
  }
}

/**
 * Merge a persisted step checkpoint into an original run record. Only non-write
 * steps that completed with matching start time and position are accepted.
 */
function mergeRunWithCheckpoint(
  run: PipelineRunRecord,
  checkpoint: PipelineRunRecord
): PipelineRunRecord | null {
  if (
    checkpoint.id !== run.id ||
    checkpoint.taskId !== run.taskId ||
    checkpoint.pipelineId !== run.pipelineId ||
    checkpoint.packId !== run.packId
  ) {
    return null;
  }
  let mergedAny = false;
  const stepRuns = run.stepRuns.map((step, index) => {
    if (step.kind === 'write_vault' || step.status === 'succeeded' || step.status === 'skipped') {
      return step;
    }
    const done = checkpoint.stepRuns[index];
    if (
      !done ||
      done.kind !== step.kind ||
      (done.status !== 'succeeded' && done.status !== 'skipped') ||
      !done.startedAt ||
      (step.startedAt !== undefined && done.startedAt !== step.startedAt) ||
      (step.kind === 'ai_draft' && !done.draftHash)
    ) {
      return step;
    }
    mergedAny = true;
    return { ...done };
  });
  if (!mergedAny) return run;
  const draftStep = stepRuns.find(
    (step) => step.kind === 'ai_draft' && step.status === 'succeeded'
  );
  return {
    ...run,
    stepRuns,
    draftHash: draftStep?.draftHash ?? run.draftHash
  };
}

interface StepOutcome {
  status: Extract<PipelineStepRunStatus, 'succeeded' | 'skipped'>;
  message: string;
  draftHash?: string;
  draftPath?: string;
  draftId?: string;
  draftGenerationSeq?: number;
  model?: string;
  chars?: number;
  relPath?: string;
  processedChunks?: number;
  succeededChunks?: number;
  failedChunks?: number;
  newSegments?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanMessage(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  return (text || fallback).slice(0, 1000);
}

function cloneRun(run: PipelineRunRecord): PipelineRunRecord {
  return {
    ...run,
    steps: run.steps.map((step) => ({ ...step })),
    stepRuns: run.stepRuns.map((stepRun) => ({ ...stepRun }))
  };
}

function pendingStepRun(index: number, kind: PipelineStepRun['kind']): PipelineStepRun {
  return { index, kind, status: 'pending' };
}

/**
 * Independent orchestrator for configurable one-click distillation pipelines.
 *
 * Execution is strictly sequential: each step is awaited to real completion
 * before the next step starts. Runs are persisted after every transition,
 * guarded by a per-task single-flight lock (rapid double-clicks can never
 * launch two runs for the same task), and bound to the task's pack id.
 */
export class DistillPipelineService {
  private readonly store: PipelineStore;
  private readonly engine: DistillPipelineEngine;
  private readonly now: () => Date;
  private readonly onChange?: (event: PipelineChangeEvent) => void;
  private readonly log?: (event: string, detail?: Record<string, unknown>) => void;
  private readonly activeByTask = new Map<string, string>();
  private document: PipelineCatalogDocument;
  private savedRuns: PipelineRunRecord[];
  private disposed = false;
  private readonly loadWarning: string | null;
  private readonly recoveredRunIds: string[];

  constructor(options: DistillPipelineServiceOptions) {
    this.store = new PipelineStore(options.storePath, { now: options.now });
    this.engine = options.engine;
    this.now = options.now ?? (() => new Date());
    this.onChange = options.onChange;
    this.log = options.log;
    const loaded = this.store.load();
    this.document = loaded.document;
    this.savedRuns = loaded.document.runs.map(cloneRun);
    this.loadWarning = loaded.warning;
    this.recoveredRunIds = loaded.interruptedRunIds;
    if (this.loadWarning) {
      this.log?.('pipeline-store-warning', { warning: this.loadWarning });
    }
    if (this.recoveredRunIds.length > 0) {
      this.log?.('pipeline-runs-interrupted-on-restart', {
        runIds: this.recoveredRunIds
      });
    }
  }

  getLoadWarning(): string | null {
    return this.loadWarning;
  }

  getRecoveredRunIds(): string[] {
    return [...this.recoveredRunIds];
  }

  dispose(): void {
    this.disposed = true;
  }

  getCatalogSnapshot(): PipelineCatalog {
    return clonePipelineCatalog(this.document);
  }

  savePipeline(raw: unknown): PipelineMutationResult {
    if (!isRecord(raw)) {
      return { ok: false, error: '方案数据格式不正确' };
    }
    const nameIssues = validatePipelineName(raw.name);
    if (nameIssues.length > 0) {
      return { ok: false, error: nameIssues[0]!.message, issues: nameIssues };
    }
    const shapeIssues = validatePipelineStepsShape(raw.steps);
    if (shapeIssues.length > 0) {
      return { ok: false, error: shapeIssues[0]!.message, issues: shapeIssues };
    }
    const name = normalizePipelineName(raw.name);
    const steps = normalizePipelineSteps(raw.steps);
    const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
    const existingIndex = rawId
      ? this.document.pipelines.findIndex((pipeline) => pipeline.id === rawId)
      : -1;
    if (rawId && existingIndex < 0) {
      return {
        ok: false,
        error: '方案不存在或已被删除，请刷新后重试',
        issues: [{ code: 'pipeline_missing', message: '方案不存在或已被删除，请刷新后重试' }]
      };
    }
    const duplicate = this.document.pipelines.some(
      (pipeline) =>
        pipeline.id !== (existingIndex >= 0 ? this.document.pipelines[existingIndex]!.id : '') &&
        pipeline.name.trim().toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      const issue: PipelineValidationIssue = {
        code: 'name_duplicate',
        message: `已有同名方案「${name}」，请换一个名称`
      };
      return { ok: false, error: issue.message, issues: [issue] };
    }

    const nowIso = this.now().toISOString();
    const pipelines = [...this.document.pipelines];
    let selectedPipelineId = this.document.selectedPipelineId;
    let record: DistillPipelineRecord;
    if (existingIndex >= 0) {
      const existing = this.document.pipelines[existingIndex]!;
      record = { ...existing, name, steps, updatedAt: nowIso };
      pipelines[existingIndex] = record;
    } else {
      record = { id: newPipelineId(), name, steps, createdAt: nowIso, updatedAt: nowIso };
      pipelines.push(record);
      selectedPipelineId = record.id;
    }
    const error = this.commitCatalog(pipelines, selectedPipelineId || record.id);
    if (error) return { ok: false, error };
    const issues = validatePipelineDefinition(
      { name: record.name, steps: record.steps },
      { llm: this.engine.getLlmStatus() }
    );
    return {
      ok: true,
      pipeline: { ...record, steps: record.steps.map((step) => ({ ...step })) },
      pipelines: this.document.pipelines.map((pipeline) => ({
        ...pipeline,
        steps: pipeline.steps.map((step) => ({ ...step }))
      })),
      selectedPipelineId: this.document.selectedPipelineId,
      issues
    };
  }

  deletePipeline(rawId: unknown): PipelineMutationResult {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    const index = this.document.pipelines.findIndex((pipeline) => pipeline.id === id);
    if (index < 0) {
      return { ok: false, error: '方案不存在或已被删除' };
    }
    if (this.document.pipelines.length <= 1) {
      return { ok: false, error: '至少保留一个流水线方案' };
    }
    if (this.isPipelineRunning(id)) {
      return { ok: false, error: '该方案正在运行，请等待完成后再删除' };
    }
    const pipelines = this.document.pipelines.filter((pipeline) => pipeline.id !== id);
    const selectedPipelineId =
      this.document.selectedPipelineId === id
        ? (pipelines[0]?.id ?? null)
        : this.document.selectedPipelineId;
    const error = this.commitCatalog(pipelines, selectedPipelineId);
    if (error) return { ok: false, error };
    return {
      ok: true,
      pipelines: this.document.pipelines.map((pipeline) => ({
        ...pipeline,
        steps: pipeline.steps.map((step) => ({ ...step }))
      })),
      selectedPipelineId: this.document.selectedPipelineId
    };
  }

  selectPipeline(rawId: unknown): PipelineMutationResult {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    const pipeline = this.document.pipelines.find((entry) => entry.id === id);
    if (!pipeline) return { ok: false, error: '方案不存在或已被删除' };
    if (this.document.selectedPipelineId !== id) {
      const error = this.commitCatalog(this.document.pipelines, id);
      if (error) return { ok: false, error };
    }
    return {
      ok: true,
      pipeline: { ...pipeline, steps: pipeline.steps.map((step) => ({ ...step })) },
      pipelines: this.document.pipelines.map((entry) => ({
        ...entry,
        steps: entry.steps.map((step) => ({ ...step }))
      })),
      selectedPipelineId: this.document.selectedPipelineId
    };
  }

  validatePipeline(raw: unknown): PipelineValidationResult {
    const input = isRecord(raw) ? raw : {};
    const llm = this.engine.getLlmStatus();
    let name = normalizePipelineName(input.name);
    let steps: PipelineStep[] = [];
    let shapeIssues: PipelineValidationIssue[] = [];
    const pipelineIdInput = typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    const storedPipeline = pipelineIdInput
      ? this.document.pipelines.find((entry) => entry.id === pipelineIdInput)
      : undefined;
    if (Array.isArray(input.steps)) {
      shapeIssues = validatePipelineStepsShape(input.steps);
      steps = normalizePipelineSteps(input.steps);
      if (typeof input.name === 'string') name = normalizePipelineName(input.name);
      else if (storedPipeline) name = storedPipeline.name;
    } else if (storedPipeline) {
      name = storedPipeline.name;
      steps = storedPipeline.steps.map((step) => ({ ...step }));
    } else if (pipelineIdInput) {
      return {
        ok: false,
        issues: [{ code: 'pipeline_missing', message: '方案不存在或已被删除' }],
        llmConfigured: llm.configured
      };
    }
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
    const duplicateName =
      Boolean(name) &&
      this.document.pipelines.some(
        (pipeline) =>
          pipeline.id !== pipelineIdInput &&
          pipeline.name.trim().toLowerCase() === name.trim().toLowerCase()
      );
    const ctx: PipelineValidationContext = { llm, duplicateName };
    if (taskId) {
      const task = this.engine.getTask(taskId);
      if (task) {
        ctx.existingVaultNote = this.engine.findExistingVaultNote(taskId);
        if (steps.some((step) => step.enabled && step.kind === 'write_vault')) {
          ctx.vaultTarget = this.engine.vaultTargetForTask(task);
        }
      }
      const issues = [...shapeIssues, ...validatePipelineForTask({ name, steps }, task, ctx)];
      return { ok: issues.length === 0, issues, llmConfigured: llm.configured };
    }
    const issues = [...shapeIssues, ...validatePipelineDefinition({ name, steps }, ctx)];
    return { ok: issues.length === 0, issues, llmConfigured: llm.configured };
  }

  async startRun(raw: unknown): Promise<PipelineRunResult> {
    if (this.disposed) {
      return { ok: false, error: '应用正在退出，暂不接受新的流水线运行' };
    }
    const input = isRecord(raw) ? raw : {};
    const pipelineId = typeof input.pipelineId === 'string' ? input.pipelineId.trim() : '';
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
    if (!pipelineId) return { ok: false, error: '请选择要运行的流水线方案' };
    if (!taskId) return { ok: false, error: '请选择目标任务' };

    const pipeline = this.document.pipelines.find((entry) => entry.id === pipelineId);
    if (!pipeline) {
      return {
        ok: false,
        error: '方案不存在或已被删除',
        issues: [{ code: 'pipeline_missing', message: '方案不存在或已被删除' }]
      };
    }
    const activeRunId = this.activeByTask.get(taskId);
    if (activeRunId) {
      const activeRun = this.findRun(activeRunId);
      return {
        ok: false,
        error: '该任务已有流水线在运行，请等待完成（已阻止重复点击）',
        ...(activeRun ? { run: cloneRun(activeRun) } : {})
      };
    }
    // Acquire the shared per-task lease synchronously BEFORE any `await` or I/O.
    // This blocks manual ASR / draft / publish and other pipelines on this task
    // without blocking runs on other tasks.
    const leaseResult = acquireTaskOperationLease(
      PIPELINE_TASK_LEASE_SCOPE,
      taskId,
      'DistillPipelineService.startRun',
      'pipeline'
    );
    if (!leaseResult.ok) {
      return {
        ok: false,
        issues: [
          {
            code: 'task_busy',
            message: `该任务正被${leaseResult.holder.kind === 'asr' ? '离线转写' : leaseResult.holder.kind === 'draft' ? '草稿生成' : '其他操作'}占用，请等待完成后再运行流水线`
          }
        ],
        error: `该任务正被其他操作占用（离线转写/草稿生成/发布），请等待完成后再运行流水线`
      };
    }
    try {
      return await this.startRunWithLease(leaseResult.lease, pipelineId, taskId);
    } finally {
      releaseTaskOperationLease(leaseResult.lease);
    }
  }

  private async startRunWithLease(
    lease: TaskOperationLease,
    pipelineId: string,
    taskId: string
  ): Promise<PipelineRunResult> {
    const pipeline = this.document.pipelines.find((entry) => entry.id === pipelineId);
    if (!pipeline) {
      return {
        ok: false,
        error: '方案不存在或已被删除',
        issues: [{ code: 'pipeline_missing', message: '方案不存在或已被删除' }]
      };
    }
    const task = this.engine.getTask(taskId);
    const steps = enabledPipelineSteps(pipeline.steps);
    const taskVaultState = this.checkVaultRecovery(task);
    if (taskVaultState.state === 'conflict') {
      if (taskVaultState.needsReview) {
        this.engine.markPublishNeedsReview?.(taskId, taskVaultState.reason);
      }
      return { ok: false, error: taskVaultState.reason };
    }
    if (taskVaultState.state === 'recoverable') {
      if (taskVaultState.runId) {
        const ownerRun = this.findRun(taskVaultState.runId);
        // Any recoverable write owned by a known run must be retried through that run,
        // never claimed by a fresh run (even of the same scheme after editing it).
        if (ownerRun && ownerRun.status !== 'succeeded') {
          return {
            ok: false,
            error: `已有 Vault 成品属于原流水线运行（${taskVaultState.runId}），请重试原运行以完成登记`
          };
        }
        // If the original run record is no longer in the catalog (e.g. evicted or
        // file deleted), only a write-enabled run of the original scheme may
        // converge it; private-only schemes or another scheme must not take over.
        if (!ownerRun) {
          const pendingEntry = this.store.loadPendingRunEntry(taskVaultState.runId);
          const samePlan =
            taskVaultState.pipelineId === pipelineId &&
            steps.some((step) => step.kind === 'write_vault') &&
            (!pendingEntry ||
              pendingEntry.run.status === 'succeeded' ||
              JSON.stringify(enabledPipelineSteps(pendingEntry.run.steps)) ===
                JSON.stringify(steps));
          if (!samePlan) {
            return {
              ok: false,
              error: `已有 Vault 成品属于原流水线运行（${taskVaultState.runId}），请重试原运行以完成登记`
            };
          }
        }
      } else {
        // A pending Vault write without a runId belongs to a manual or MCP publish
        // and must never be claimed by a fresh pipeline run (nor create an undefined runId).
        return {
          ok: false,
          error: '任务已有待完成登记的 Vault 独占写入，请先在原发布入口完成恢复登记'
        };
      }
    }
    const recoveryOnStart = steps.some((step) => step.kind === 'write_vault')
      ? taskVaultState
      : ({ state: 'none' } as const);
    const issues = this.validateForTask(pipeline.name, pipeline.steps, task, {
      allowExistingNoteForRecovery: recoveryOnStart.state === 'recoverable'
    });
    if (issues.length > 0) {
      return { ok: false, error: issues[0]!.message, issues };
    }
    if (!task) return { ok: false, error: '目标任务不存在，可能已被移除' };

    const nowIso = this.now().toISOString();
    const startIndex =
      recoveryOnStart.state === 'recoverable'
        ? steps.findIndex((step) => step.kind === 'write_vault')
        : 0;
    const stepRuns = steps.map((step, index) =>
      index < startIndex
        ? {
            ...pendingStepRun(index, step.kind),
            status: 'skipped' as const,
            message: 'Vault 成品已由本任务先前写入且核对一致，本次直接补做完成登记（不重新生成）',
            finishedAt: nowIso
          }
        : pendingStepRun(index, step.kind)
    );
    const run: PipelineRunRecord = {
      id: recoveryOnStart.state === 'recoverable' ? recoveryOnStart.runId! : newPipelineRunId(),
      pipelineId: pipeline.id,
      pipelineName: pipeline.name,
      steps,
      taskId,
      taskTitle: task.title || task.lesson || taskId,
      packId: task.packId,
      status: 'running',
      currentStepIndex: startIndex,
      stepRuns,
      draftHash:
        startIndex > 0 && recoveryOnStart.state === 'recoverable'
          ? recoveryOnStart.draftHash
          : null,
      relPath: null,
      error: null,
      createdAt: nowIso,
      startedAt: nowIso,
      finishedAt: null,
      updatedAt: nowIso,
      retryOf: null
    };
    const persistenceError = this.commitRunStart(run);
    if (persistenceError) return { ok: false, error: persistenceError };
    this.log?.('pipeline-run-started', {
      runId: run.id,
      pipelineId: pipeline.id,
      taskId,
      steps: steps.map((step) => step.kind)
    });
    return runWithTaskOperationLease(lease, () => this.executeRun(run.id, startIndex));
  }

  async retryRun(rawRunId: unknown): Promise<PipelineRunResult> {
    if (this.disposed) {
      return { ok: false, error: '应用正在退出，暂不接受流水线重试' };
    }
    const runId = typeof rawRunId === 'string' ? rawRunId.trim() : '';
    let source = this.findRun(runId);
    if (!source) {
      // Catalog rows may have been evicted or externally pruned, but a pending
      // write's original run + scheme snapshot + AI checkpoint stay on disk.
      const pending = this.store.loadPendingRunEntry(runId);
      if (!pending) return { ok: false, error: '找不到要重试的流水线运行记录' };
      source = pending.run;
    }
    if (source.status !== 'failed' && source.status !== 'interrupted') {
      return { ok: false, error: '只有失败或中断的流水线运行可以重试' };
    }
    const activeRunId = this.activeByTask.get(source.taskId);
    if (activeRunId) {
      const activeRun = this.findRun(activeRunId);
      return {
        ok: false,
        error: '该任务已有流水线在运行，请等待完成（已阻止重复点击）',
        ...(activeRun ? { run: cloneRun(activeRun) } : {})
      };
    }
    // Critical: claim the per-task lease BEFORE `await readLatestDraftHash` so
    // two windows retrying the same run can never both pass the preflight await.
    const leaseResult = acquireTaskOperationLease(
      PIPELINE_TASK_LEASE_SCOPE,
      source.taskId,
      'DistillPipelineService.retryRun',
      'pipeline'
    );
    if (!leaseResult.ok) {
      return {
        ok: false,
        error: `该任务正被其他操作占用，无法并发重试流水线（${leaseResult.holder.kind === 'pipeline' ? '已有流水线在运行' : '手动操作进行中'}）`
      };
    }
    try {
      // Restore the latest persisted checkpoint for this exact run so completed
      // non-write steps (AI draft hash / draftId / generationSeq) survive catalog
      // truncation and in-memory pruning.
      const checkpoint = this.store.readRunCheckpoint(source.id, source.taskId, source.pipelineId);
      if (checkpoint) {
        const merged = mergeRunWithCheckpoint(source, checkpoint);
        if (merged) source = merged;
      }
      return await this.retryRunWithLease(leaseResult.lease, source);
    } finally {
      releaseTaskOperationLease(leaseResult.lease);
    }
  }

  private async retryRunWithLease(
    lease: TaskOperationLease,
    source: PipelineRunRecord
  ): Promise<PipelineRunResult> {
    let startIndex = source.stepRuns.findIndex(
      (stepRun) => stepRun.status !== 'succeeded' && stepRun.status !== 'skipped'
    );

    const task = this.engine.getTask(source.taskId);
    if (task && (task.packId ?? null) !== (source.packId ?? null)) {
      return {
        ok: false,
        error: `任务素材包绑定已变化（原运行绑定 ${source.packId ?? '空'}，当前 ${task.packId ?? '空'}），已拒绝重试以防写错素材`
      };
    }
    // For a run whose write_vault already produced a durable intent/receipt, verify
    // the intent against the original run's own steps, regardless of scheme edits.
    const recovery = this.checkVaultRecovery(task);
    if (recovery.state === 'conflict') {
      if (recovery.needsReview) {
        this.engine.markPublishNeedsReview?.(source.taskId, recovery.reason);
      }
      if (!this.findRun(source.id)) {
        this.persistRecoveredOriginalRun(source);
      }
      const reviewedRun: PipelineRunRecord = recovery.needsReview
        ? { ...source, needsReview: true }
        : source;
      return {
        ok: false,
        run: cloneRun(reviewedRun),
        error: recovery.reason
      };
    }
    // A recovered note must match this run's own AI draft hash (never a draft
    // belonging to a different run/task generation).
    const sourceDraftHash = source.draftHash ?? null;
    const sourceDraft = source.stepRuns.find((step) => step.kind === 'ai_draft');
    const recoveryMatchesRun =
      recovery.state === 'recoverable' &&
      sourceDraftHash === recovery.draftHash &&
      recovery.runId === source.id &&
      recovery.pipelineId === source.pipelineId &&
      (sourceDraft?.draftGenerationSeq === undefined ||
        sourceDraft.draftGenerationSeq === recovery.generationSeq);
    if (recovery.state === 'recoverable' && !recoveryMatchesRun) {
      return {
        ok: false,
        error:
          'Vault 提交意图对应的草稿版本与待重试运行不一致，已拒绝自动补登记（保留原文件不覆盖）'
      };
    }
    if (task?.status === 'distilled' && recoveryMatchesRun) {
      // markDistilled succeeded right before a crash prevented run status from
      // being persisted as succeeded. Converge the interrupted record without
      // touching the Vault or re-running any step.
      const nowIso = this.now().toISOString();
      const finishedRun: PipelineRunRecord = {
        ...source,
        status: 'succeeded',
        currentStepIndex: null,
        error: null,
        finishedAt: source.finishedAt ?? nowIso,
        updatedAt: nowIso,
        relPath: recovery.relPath || source.relPath || null,
        stepRuns: source.stepRuns.map((stepRun) => {
          if (stepRun.kind === 'write_vault') {
            return {
              ...stepRun,
              error: undefined,
              status: 'succeeded' as const,
              message: `已核对 Vault 成品（${recovery.relPath}）并完成登记（崩溃后幂等收尾）`,
              relPath: recovery.relPath,
              finishedAt: stepRun.finishedAt ?? nowIso
            };
          }
          return stepRun;
        })
      };
      try {
        this.recordRecoveryReceipt(finishedRun, recovery.relPath);
        const baseRuns = this.findRun(source.id)
          ? this.document.runs
          : [source, ...this.document.runs];
        this.persistAndNotify('run-finished', finishedRun, {
          ...this.document,
          runs: baseRuns.map((entry) => (entry.id === source.id ? finishedRun : entry))
        });
        this.engine.clearPublishIntent?.(source.taskId);
        return { ok: true, run: cloneRun(finishedRun) };
      } catch (error) {
        return { ok: false, run: cloneRun(source), error: errorMessage(error) };
      }
    }
    if (task?.status === 'distilled') {
      return { ok: false, error: '任务已完成，无需重复运行流水线（不会重复写入）' };
    }
    if (startIndex < 0) {
      startIndex = source.stepRuns.length;
    }
    const resumableWrite = recoveryMatchesRun;
    const issues = this.validateForTask(source.pipelineName, source.steps, task, {
      allowExistingNoteForRecovery: resumableWrite
    });
    if (issues.length > 0) {
      return { ok: false, error: issues[0]!.message, issues };
    }
    if (!task) return { ok: false, error: '目标任务不存在，可能已被移除' };

    let stepRuns = source.stepRuns.map((stepRun) => ({ ...stepRun }));
    let draftHash: string | null = source.draftHash ?? null;
    const draftIndex = stepRuns.findIndex((stepRun) => stepRun.kind === 'ai_draft');
    const startKind = stepRuns[startIndex]?.kind;
    if (resumableWrite) {
      // Vault file is already durably written and verified against our intent +
      // receipt; only complete the write_vault registration step on retry.
      startIndex = stepRuns.findIndex((stepRun) => stepRun.kind === 'write_vault');
      if (startIndex < 0) return { ok: false, error: '运行记录缺少「写入 Vault」步骤' };
    } else if (startKind === 'write_vault') {
      if (this.engine.readLatestDraft) {
        const latest = await this.engine.readLatestDraft(source.taskId);
        const previousId = stepRuns[draftIndex]?.draftId;
        if (!previousId || latest?.draftId !== previousId || latest.draftHash !== draftHash) {
          return { ok: false, error: '该次运行绑定的草稿已失效，请从当前素材启动新运行' };
        }
      }
      let needsFreshDraft = !draftHash || draftIndex < 0;
      if (!needsFreshDraft && this.engine.readLatestDraftHash) {
        try {
          const latest = await this.engine.readLatestDraftHash(source.taskId);
          if (!latest || latest !== draftHash) needsFreshDraft = true;
        } catch {
          needsFreshDraft = true;
        }
      }
      if (needsFreshDraft) {
        if (draftIndex < 0) {
          return {
            ok: false,
            error: '重试记录缺少「AI 私有初稿」步骤，无法安全写入 Vault'
          };
        }
        startIndex = draftIndex;
        draftHash = null;
      }
    }
    if (startIndex <= draftIndex) draftHash = null;

    // Re-verify pack binding AFTER the awaited readLatestDraftHash preflight so a
    // rebound during preflight never creates a retry run bound to the new pack.
    const taskAfterPreflight = this.engine.getTask(source.taskId);
    if (!taskAfterPreflight || (taskAfterPreflight.packId ?? null) !== (source.packId ?? null)) {
      return {
        ok: false,
        error: '重试预检期间任务素材包绑定发生变化（或任务已移除），已取消本次重试'
      };
    }

    stepRuns = stepRuns.map((stepRun, index) => {
      if (index < startIndex) return stepRun;
      return pendingStepRun(index, stepRun.kind);
    });

    const nowIso = this.now().toISOString();
    const run: PipelineRunRecord = {
      id: resumableWrite ? source.id : newPipelineRunId(),
      pipelineId: source.pipelineId,
      pipelineName: source.pipelineName,
      steps: source.steps.map((step) => ({ ...step })),
      taskId: source.taskId,
      taskTitle: source.taskTitle,
      packId: source.packId,
      status: 'running',
      currentStepIndex: startIndex,
      stepRuns,
      draftHash,
      relPath: startIndex <= draftIndex ? null : (source.relPath ?? null),
      error: null,
      createdAt: resumableWrite ? source.createdAt : nowIso,
      startedAt: resumableWrite ? source.startedAt : nowIso,
      finishedAt: null,
      updatedAt: nowIso,
      retryOf: resumableWrite ? source.retryOf : source.id
    };
    const persistenceError = this.commitRunStart(run);
    if (persistenceError) return { ok: false, run: cloneRun(source), error: persistenceError };
    if (!resumableWrite) this.store.clearStepCheckpoint(source.id);
    this.log?.('pipeline-run-retry', {
      runId: run.id,
      retryOf: resumableWrite ? source.retryOf : source.id,
      taskId: run.taskId,
      fromStep: startIndex
    });
    return runWithTaskOperationLease(lease, () => this.executeRun(run.id, startIndex));
  }

  private validateForTask(
    name: string,
    steps: PipelineStep[],
    task: DistillTask | null,
    options?: { allowExistingNoteForRecovery?: boolean }
  ): PipelineValidationIssue[] {
    const ctx: PipelineValidationContext = { llm: this.engine.getLlmStatus() };
    if (task) {
      ctx.existingVaultNote = this.engine.findExistingVaultNote(task.id);
      if (steps.some((step) => step.enabled && step.kind === 'write_vault')) {
        ctx.vaultTarget = this.engine.vaultTargetForTask(task);
      }
    }
    const allIssues = validatePipelineForTask({ name, steps }, task, ctx);
    if (options?.allowExistingNoteForRecovery) {
      return allIssues.filter(
        (issue) =>
          issue.code !== 'existing_note' &&
          issue.code !== 'vault_target_exists' &&
          issue.code !== 'llm_missing' &&
          // Recovery only completes write_vault on an already-verified exclusive
          // note; an unrelated failed ASR retry (e.g. invalid timestamps leaving
          // task.status='failed') must not block completing that prior publish.
          issue.code !== 'task_failed_requires_transcribe'
      );
    }
    return allIssues;
  }

  private checkVaultRecovery(task: DistillTask | null): PipelineVaultRecoveryInspection {
    if (!task || task.status === 'cancelled' || !this.engine.inspectPublishRecovery) {
      return { state: 'none' };
    }
    try {
      const inspection = this.engine.inspectPublishRecovery({
        taskId: task.id,
        packId: task.packId ?? null
      });
      return inspection;
    } catch (error) {
      return { state: 'conflict', reason: errorMessage(error) };
    }
  }

  private async executeRun(runId: string, startIndex: number): Promise<PipelineRunResult> {
    const run = this.findRun(runId);
    if (!run) {
      for (const [taskId, activeRunId] of this.activeByTask) {
        if (activeRunId === runId) this.activeByTask.delete(taskId);
      }
      return { ok: false, error: '流水线运行记录不存在' };
    }
    let failedStepIndex: number | null = null;
    let savedStepCheckpoint = false;
    try {
      for (let index = startIndex; index < run.stepRuns.length; index += 1) {
        if (this.disposed) {
          throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
        }
        const stepRun = run.stepRuns[index]!;
        const nowIso = this.now().toISOString();
        stepRun.status = 'running';
        stepRun.startedAt = nowIso;
        delete stepRun.finishedAt;
        delete stepRun.error;
        delete stepRun.message;
        run.currentStepIndex = index;
        run.updatedAt = nowIso;
        failedStepIndex = index;
        this.persistAndNotify('run-step', run);

        const fresh = this.engine.getTask(run.taskId);
        if (!fresh) throw new Error('任务已不存在（可能已被移除），流水线已停止');
        if (fresh.status === 'cancelled') throw new Error('任务已取消，流水线已停止');
        if ((fresh.packId ?? null) !== (run.packId ?? null)) {
          throw new Error('任务素材绑定已变化，已停止流水线以防写入错位');
        }
        if (fresh.status === 'distilled') {
          throw new Error('任务已完成，已停止流水线（不会重复写入或改写旧稿）');
        }

        const outcome = await this.runStep(run, index, fresh);
        if (this.disposed) {
          throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
        }
        const afterStepTask = this.engine.getTask(run.taskId);
        if (!afterStepTask || (afterStepTask.packId ?? null) !== (run.packId ?? null)) {
          throw new Error('任务素材绑定已变化或任务已移除，已丢弃本步骤迟到结果并停止流水线');
        }

        stepRun.status = outcome.status;
        stepRun.message = outcome.message;
        stepRun.finishedAt = this.now().toISOString();
        if (outcome.draftHash !== undefined) {
          stepRun.draftHash = outcome.draftHash;
          run.draftHash = outcome.draftHash;
        }
        if (outcome.draftId !== undefined) stepRun.draftId = outcome.draftId;
        if (outcome.draftGenerationSeq !== undefined) {
          stepRun.draftGenerationSeq = outcome.draftGenerationSeq;
        }
        if (outcome.draftPath !== undefined) stepRun.draftPath = outcome.draftPath;
        if (outcome.model !== undefined) stepRun.model = outcome.model;
        if (outcome.chars !== undefined) stepRun.chars = outcome.chars;
        if (outcome.relPath !== undefined) {
          stepRun.relPath = outcome.relPath;
          run.relPath = outcome.relPath;
        }
        if (outcome.processedChunks !== undefined)
          stepRun.processedChunks = outcome.processedChunks;
        if (outcome.succeededChunks !== undefined)
          stepRun.succeededChunks = outcome.succeededChunks;
        if (outcome.failedChunks !== undefined) stepRun.failedChunks = outcome.failedChunks;
        if (outcome.newSegments !== undefined) stepRun.newSegments = outcome.newSegments;
        run.updatedAt = stepRun.finishedAt;
        // Persist non-write step completion (AI draft hash / draftId / generationSeq)
        // to a sidecar checkpoint immediately so it survives later catalog pruning.
        if (stepRun.kind !== 'write_vault') {
          try {
            this.store.saveStepCheckpoint(run);
          } catch (checkpointError) {
            this.log?.('pipeline-step-checkpoint-save-failed', {
              runId: run.id,
              message: errorMessage(checkpointError)
            });
          }
        }
        try {
          this.persistAndNotify('run-step', run);
        } catch (error) {
          if (stepRun.kind !== 'write_vault') {
            try {
              this.store.saveStepCheckpoint(run);
              savedStepCheckpoint = true;
            } catch (checkpointError) {
              this.log?.('pipeline-step-checkpoint-save-failed', {
                runId: run.id,
                message: errorMessage(checkpointError)
              });
            }
          }
          throw error;
        }
      }

      const finishedAt = this.now().toISOString();
      run.status = 'succeeded';
      run.currentStepIndex = null;
      run.error = null;
      run.finishedAt = finishedAt;
      run.updatedAt = finishedAt;
      this.persistAndNotify('run-finished', run);
      this.log?.('pipeline-run-succeeded', {
        runId: run.id,
        taskId: run.taskId,
        relPath: run.relPath ?? null
      });
      if (run.steps.some((step) => step.kind === 'write_vault')) {
        this.engine.clearPublishIntent?.(run.taskId);
      }
      return { ok: true, run: cloneRun(run) };
    } catch (error) {
      const persistenceFailed = error instanceof PipelinePersistenceError;
      const interrupted =
        persistenceFailed || (error instanceof PipelineStopError && error.interrupted);
      let message = cleanMessage(errorMessage(error), '流水线运行失败');
      const finishedAt = this.now().toISOString();
      const failedIndex = failedStepIndex ?? run.currentStepIndex ?? startIndex;
      const saved = this.savedRuns.find((entry) => entry.id === run.id);
      const failedRun = persistenceFailed && saved && !savedStepCheckpoint ? cloneRun(saved) : run;
      const stepRun = failedRun.stepRuns[failedIndex];
      if (stepRun && stepRun.status !== 'succeeded' && stepRun.status !== 'skipped') {
        stepRun.status = 'failed';
        stepRun.error = message;
        stepRun.finishedAt = finishedAt;
      }
      failedRun.status = interrupted ? 'interrupted' : 'failed';
      failedRun.currentStepIndex = failedIndex;
      failedRun.error = message;
      failedRun.finishedAt = finishedAt;
      failedRun.updatedAt = finishedAt;
      if (persistenceFailed) {
        this.showUnsavedFailure(failedRun);
      } else {
        try {
          this.persistAndNotify('run-finished', failedRun);
        } catch (saveError) {
          message = `${message}；${errorMessage(saveError)}`;
          failedRun.error = message;
          this.showUnsavedFailure(failedRun);
        }
      }
      this.log?.('pipeline-run-failed', {
        runId: run.id,
        taskId: run.taskId,
        stepIndex: failedIndex,
        error: message,
        interrupted
      });
      return { ok: false, run: cloneRun(failedRun), error: message };
    } finally {
      if (this.activeByTask.get(run.taskId) === run.id) {
        this.activeByTask.delete(run.taskId);
      }
    }
  }

  private async runStep(
    run: PipelineRunRecord,
    index: number,
    task: DistillTask
  ): Promise<StepOutcome> {
    const stepRun = run.stepRuns[index]!;
    switch (stepRun.kind) {
      case 'transcribe':
        return this.runTranscribeStep(run, task);
      case 'ai_draft':
        return this.runAiDraftStep(run);
      case 'write_vault':
        return this.runWriteVaultStep(run, index, task);
      default:
        throw new Error('未知的流水线步骤类型');
    }
  }

  private async runTranscribeStep(run: PipelineRunRecord, task: DistillTask): Promise<StepOutcome> {
    if (!taskNeedsTranscription(task)) {
      return {
        status: 'skipped',
        message: '没有待转写音频，沿用已有转写/素材继续'
      };
    }
    const result = await this.engine.transcribe(run.taskId);
    if (this.disposed) {
      throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
    }
    if (!result.ok) {
      throw new Error(cleanMessage(result.error || result.message, '离线转写失败'));
    }
    const fresh = this.engine.getTask(run.taskId);
    const remaining = (fresh?.pendingAudioChunks ?? 0) + (fresh?.failedAudioChunks ?? 0);
    const failedChunks = result.failedChunks ?? fresh?.failedAudioChunks ?? 0;
    if (failedChunks > 0 || remaining > 0) {
      const detail = cleanMessage(
        result.error || result.message,
        `仍有 ${Math.max(remaining, failedChunks)} 段音频未成功转写`
      );
      throw new Error(`转写未完全完成（可重试）：${detail}`);
    }
    const processed = result.processedChunks ?? 0;
    const newSegments = result.newSegments ?? 0;
    return {
      status: 'succeeded',
      message: cleanMessage(
        result.message,
        `转写完成：处理 ${processed} 段音频，新增 ${newSegments} 段转写`
      ),
      processedChunks: result.processedChunks,
      succeededChunks: result.succeededChunks,
      failedChunks: result.failedChunks,
      newSegments: result.newSegments
    };
  }

  private async runAiDraftStep(run: PipelineRunRecord): Promise<StepOutcome> {
    const expectedPackId = run.packId;
    const result = await this.engine.generateAiDraft(run.taskId, expectedPackId);
    if (this.disposed) {
      throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
    }
    if (!result.ok) {
      throw new Error(cleanMessage(result.error, 'AI 私有初稿生成失败'));
    }
    if (result.taskId && result.taskId !== run.taskId) {
      throw new Error('AI 初稿返回的任务与当前任务不一致，已停止');
    }
    if (result.packId !== undefined && (result.packId ?? null) !== expectedPackId) {
      throw new Error('AI 初稿返回的素材包归属与本轮运行绑定不一致，已停止');
    }
    const liveAfter = this.engine.getTask(run.taskId);
    if (!liveAfter) {
      throw new Error('任务已不存在（可能已被移除），流水线已停止');
    }
    if ((liveAfter.packId ?? null) !== expectedPackId) {
      throw new Error('AI 初稿返回后任务素材绑定已变化，已停止以防错写');
    }
    if (result.publishedToVault === true) {
      throw new Error('「AI 私有初稿」步骤返回了已入库结果，已停止以防绕过显式写入确认');
    }
    const draftHash =
      typeof result.draftHash === 'string' ? result.draftHash.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(draftHash)) {
      throw new Error('AI 初稿缺少可校验的版本哈希，已停止（不会发布未绑定版本的草稿）');
    }
    if (
      this.engine.readLatestDraft &&
      (!result.draftId || result.draftGenerationSeq !== liveAfter.draftGenerationSeq)
    ) {
      throw new Error('AI 初稿缺少当前素材绑定的草稿身份');
    }
    const chars = result.chars ?? result.draftMarkdown?.length ?? 0;
    return {
      status: 'succeeded',
      message: `已生成私有 AI 初稿（${chars} 字${result.model ? ` · ${result.model}` : ''}），未写入 Vault`,
      draftHash,
      ...(result.draftPath ? { draftPath: result.draftPath } : {}),
      ...(result.draftId
        ? { draftId: result.draftId, draftGenerationSeq: result.draftGenerationSeq }
        : {}),
      ...(result.model ? { model: result.model } : {}),
      chars
    };
  }

  private async runWriteVaultStep(
    run: PipelineRunRecord,
    index: number,
    task: DistillTask
  ): Promise<StepOutcome> {
    const draftStep = [...run.stepRuns.slice(0, index)]
      .reverse()
      .find(
        (stepRun) =>
          stepRun.kind === 'ai_draft' &&
          stepRun.status === 'succeeded' &&
          Boolean(stepRun.draftHash)
      );
    // Recovery path: a previous attempt already wrote this exact note to Vault
    // (proven by durable intent/receipt + frontmatter + body hash + file hash),
    // crashed or failed before markDistilled. Only complete registration.
    const recovery = this.checkVaultRecovery(task);
    if (recovery.state === 'recoverable') {
      const expectedRunDraftHash = draftStep?.draftHash ?? run.draftHash ?? null;
      if (
        recovery.draftHash !== expectedRunDraftHash ||
        recovery.runId !== run.id ||
        recovery.pipelineId !== run.pipelineId ||
        (draftStep?.draftGenerationSeq !== undefined &&
          draftStep.draftGenerationSeq !== recovery.generationSeq)
      ) {
        throw new Error(
          'Vault 既有提交意图对应的草稿哈希与本步骤预期不一致，已保留原文件且不自动标记完成'
        );
      }
      run.draftHash = recovery.draftHash;
      if (recovery.relPath) {
        run.relPath = recovery.relPath;
      }
      this.persistAndNotify('run-step', run);
      this.recordRecoveryReceipt(run, recovery.relPath);
      await this.completeDistilledRegistration(run);
      return {
        status: 'succeeded',
        message: `已核对既有 Vault 成品笔记（${recovery.relPath}）内容、归属与提交回执一致，仅补做完成登记（未覆盖原文件、未重新生成）`,
        relPath: recovery.relPath
      };
    }
    if (recovery.state === 'conflict') {
      throw new Error(recovery.reason);
    }

    if (task.status !== 'ready_for_agent') {
      throw new Error(`任务当前状态为 ${task.status}，无法写入并标记为已完成`);
    }

    const draftHash = draftStep?.draftHash;
    if (!draftHash || run.draftHash !== draftHash) {
      throw new Error('缺少本轮「AI 私有初稿」绑定的版本哈希，已阻止写入 Vault（不会误写旧稿）');
    }
    const existingNote = this.engine.findExistingVaultNote(run.taskId);
    if (existingNote) {
      throw new Error(
        `该任务已有 Vault 成品笔记（${existingNote}），每课只保留一份，已阻止重复写入`
      );
    }
    const target = this.engine.vaultTargetForTask(task);
    if (target?.exists) {
      throw new Error(`目标笔记已存在（${target.relPath}），每课只保留一份，已阻止覆盖`);
    }
    if (this.engine.readLatestDraft) {
      const latest = await this.engine.readLatestDraft(run.taskId);
      if (this.disposed) {
        throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
      }
      const current = this.engine.getTask(run.taskId);
      if (
        !current ||
        current.packId !== task.packId ||
        current.draftGenerationSeq !== draftStep.draftGenerationSeq ||
        !draftStep.draftId ||
        latest?.draftId !== draftStep.draftId ||
        latest.draftHash !== draftHash
      ) {
        throw new Error('私有 AI 初稿已失效，请从当前素材启动新运行');
      }
    } else if (this.engine.readLatestDraftHash) {
      const latest = await this.engine.readLatestDraftHash(run.taskId);
      if (this.disposed) {
        throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
      }
      if (!latest || latest !== draftHash) {
        throw new Error('私有 AI 初稿已被更新，已阻止写入旧稿；请重试生成最新初稿后再写入');
      }
    }
    const generationSeq =
      draftStep.draftGenerationSeq ??
      (typeof task.draftGenerationSeq === 'number' && task.draftGenerationSeq > 0
        ? task.draftGenerationSeq
        : undefined);
    if (this.engine.preparePublishIntent && target) {
      this.engine.preparePublishIntent({
        taskId: run.taskId,
        packId: task.packId ?? null,
        draftHash,
        relPath: target.relPath,
        runId: run.id,
        pipelineId: run.pipelineId,
        ...(generationSeq !== undefined ? { generationSeq } : {})
      });
    }
    const published = await this.engine.publishAiDraft({
      taskId: run.taskId,
      expectedDraftHash: draftHash,
      expectedDraftId: draftStep.draftId,
      expectedPackId: task.packId ?? null,
      runId: run.id,
      pipelineId: run.pipelineId
    });
    if (this.disposed) {
      throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
    }
    if (!published.ok) {
      throw new Error(
        cleanMessage(
          published.error,
          published.staleDraft ? 'AI 初稿版本已变化，已阻止写入旧稿' : '写入 Vault 失败'
        )
      );
    }
    if (published.publishedToVault !== true) {
      throw new Error('写入 Vault 未获得确认，已停止');
    }
    if (published.taskId && published.taskId !== run.taskId) {
      throw new Error('Vault 写入返回的任务与当前任务不一致，已停止');
    }
    const publishedRelPath =
      typeof published.relPath === 'string' && published.relPath
        ? published.relPath
        : (target?.relPath ?? '');
    run.relPath = publishedRelPath || run.relPath;
    this.persistAndNotify('run-step', run);
    this.recordRecoveryReceipt(run, publishedRelPath);
    await this.completeDistilledRegistration(run);
    return {
      status: 'succeeded',
      message: `已写入 Vault：${publishedRelPath || '成品笔记'}（每课一份，不覆盖、不重复）`,
      ...(publishedRelPath ? { relPath: publishedRelPath } : {})
    };
  }

  private recordRecoveryReceipt(run: PipelineRunRecord, relPath: string): void {
    if (!this.engine.inspectPublishRecovery) return;
    const recovery = this.checkVaultRecovery(this.engine.getTask(run.taskId));
    if (
      recovery.state !== 'recoverable' ||
      recovery.runId !== run.id ||
      recovery.pipelineId !== run.pipelineId ||
      recovery.draftHash !== run.draftHash ||
      recovery.relPath !== relPath
    ) {
      throw new Error(
        recovery.state === 'conflict' ? recovery.reason : '无法证实 Vault 成品属于本轮运行'
      );
    }
    this.engine.recordPublishReceipt?.({
      taskId: run.taskId,
      packId: run.packId,
      draftHash: recovery.draftHash,
      relPath,
      generationSeq: recovery.generationSeq
    });
  }

  private async completeDistilledRegistration(run: PipelineRunRecord): Promise<void> {
    // Re-verify the durable intent/receipt (including source material version)
    // immediately before marking the task distilled so a source update between
    // write and registration never gets stamped as "current version completed".
    if (this.engine.inspectPublishRecovery) {
      const current = this.checkVaultRecovery(this.engine.getTask(run.taskId));
      if (current.state === 'conflict') {
        throw new Error(`Vault 成品已写入，但${current.reason}`);
      }
      if (
        current.state === 'recoverable' &&
        (current.runId !== run.id ||
          current.pipelineId !== run.pipelineId ||
          (run.draftHash && current.draftHash !== run.draftHash))
      ) {
        throw new Error('Vault 既有提交凭证与本轮运行不一致，已保留原文件且拒绝标记为当前版已完成');
      }
    }
    const taskBeforeRestore = this.engine.getTask(run.taskId);
    const wasFailed = taskBeforeRestore?.status === 'failed';
    const previousError = taskBeforeRestore?.error ?? null;
    if (wasFailed) {
      this.engine.restoreReadyForCompletion?.(run.taskId);
    }
    const rollbackFailedStatus = () => {
      if (wasFailed) {
        this.engine.restoreFailedStatus?.(run.taskId, previousError);
      }
    };
    let marked: DistillTaskActionResult;
    try {
      marked = await this.engine.markDistilled(
        run.taskId,
        run.packId ?? null,
        run.draftHash ?? undefined
      );
    } catch (error) {
      rollbackFailedStatus();
      if (this.disposed) {
        throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
      }
      throw new Error(
        `已写入 Vault，但标记任务完成失败：${cleanMessage(errorMessage(error), '未知错误')}`
      );
    }
    if (this.disposed) {
      if (!marked.ok) rollbackFailedStatus();
      throw new PipelineStopError('应用正在退出，流水线已中断；重启后可重试未完成步骤', true);
    }
    if (!marked.ok) {
      rollbackFailedStatus();
      throw new Error(
        `已写入 Vault，但标记任务完成失败：${cleanMessage(marked.error, '未知错误')}`
      );
    }
  }

  private findRun(runId: string): PipelineRunRecord | undefined {
    return this.document.runs.find((run) => run.id === runId);
  }

  private isPipelineRunning(pipelineId: string): boolean {
    for (const runId of this.activeByTask.values()) {
      const run = this.findRun(runId);
      if (run && run.pipelineId === pipelineId) return true;
    }
    return false;
  }

  private commitCatalog(
    pipelines: DistillPipelineRecord[],
    selectedPipelineId: string | null
  ): string | null {
    try {
      this.persistAndNotify('catalog', undefined, {
        ...this.document,
        pipelines,
        selectedPipelineId
      });
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  private commitRunStart(run: PipelineRunRecord): string | null {
    const runs = [run, ...this.document.runs.filter((entry) => entry.id !== run.id)];
    try {
      this.persistAndNotify('run', run, {
        ...this.document,
        runs
      });
      this.activeByTask.set(run.taskId, run.id);
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  private showUnsavedFailure(run: PipelineRunRecord): void {
    const exists = this.document.runs.some((entry) => entry.id === run.id);
    this.document.runs = exists
      ? this.document.runs.map((entry) => (entry.id === run.id ? run : entry))
      : [run, ...this.document.runs];
    this.notify('run-finished', run);
  }

  private persistRecoveredOriginalRun(source: PipelineRunRecord): void {
    if (this.findRun(source.id)) return;
    const candidate = { ...this.document, runs: [cloneRun(source), ...this.document.runs] };
    try {
      this.document = this.store.save(candidate);
    } catch {
      // Catalog write may be unavailable; the sidecar pending index still holds it.
      this.document = candidate;
    }
    this.notify('run', source);
  }

  private persistAndNotify(
    reason: PipelineChangeReason,
    run?: PipelineRunRecord,
    candidate = this.document
  ): void {
    try {
      this.document = this.store.save(candidate);
    } catch (error) {
      this.log?.('pipeline-store-save-failed', { reason, message: errorMessage(error) });
      throw new PipelinePersistenceError(error);
    }
    this.savedRuns = this.document.runs.map(cloneRun);
    this.notify(reason, run);
  }

  private notify(reason: PipelineChangeReason, run?: PipelineRunRecord): void {
    try {
      this.onChange?.({
        reason,
        ...(run ? { run: cloneRun(run), taskId: run.taskId } : {})
      });
    } catch (error) {
      this.log?.('pipeline-change-listener-failed', {
        reason,
        message: errorMessage(error)
      });
    }
  }
}
