import type { DistillTask } from './tasks';

/**
 * Configurable one-click distillation pipeline contracts.
 *
 * A pipeline is a named, ordered list of steps. The canonical chain is
 * `transcribe → ai_draft → write_vault`; any subset may be enabled. The AI
 * draft is always private unless the user explicitly enables `write_vault`,
 * and `write_vault` is only valid after a fresh `ai_draft` step in the same
 * run (so an older private draft can never be published by accident).
 */
export const PIPELINE_STEP_KINDS = ['transcribe', 'ai_draft', 'write_vault'] as const;
export type PipelineStepKind = (typeof PIPELINE_STEP_KINDS)[number];

export const PIPELINE_NAME_MAX = 64;
export const MAX_PIPELINE_RUNS = 60;

export const PIPELINE_STEP_LABELS: Record<PipelineStepKind, string> = {
  transcribe: '转写',
  ai_draft: 'AI 私有初稿',
  write_vault: '写入 Vault'
};

export const PIPELINE_STEP_DESCRIPTIONS: Record<PipelineStepKind, string> = {
  transcribe: '等待待转写音频真实完成（没有待转写音频时沿用已有转写）',
  ai_draft: '调用已配置的 OpenAI 兼容模型生成私有初稿，默认不进入 Vault',
  write_vault: '仅将本轮新初稿写入 Vault（每课一份，不覆盖、不重复、不写旧稿）'
};

export const PIPELINE_STEP_SHORT_DESCRIPTIONS: Record<PipelineStepKind, string> = {
  transcribe: '转写待处理音频',
  ai_draft: '生成私有 [待证] 初稿',
  write_vault: '自动入库（需显式开启）'
};

export interface PipelineStep {
  kind: PipelineStepKind;
  enabled: boolean;
}

export interface DistillPipelineRecord {
  id: string;
  name: string;
  steps: PipelineStep[];
  createdAt: string;
  updatedAt: string;
}

export type PipelineRunStatus = 'running' | 'succeeded' | 'failed' | 'interrupted';
export type PipelineStepRunStatus = 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed';

export const PIPELINE_RUN_STATUS_LABELS: Record<PipelineRunStatus, string> = {
  running: '运行中',
  succeeded: '已完成',
  failed: '失败',
  interrupted: '已中断'
};

export const PIPELINE_STEP_RUN_STATUS_LABELS: Record<PipelineStepRunStatus, string> = {
  pending: '等待',
  running: '进行中',
  succeeded: '完成',
  skipped: '跳过',
  failed: '失败'
};

export interface PipelineStepRun {
  index: number;
  kind: PipelineStepKind;
  status: PipelineStepRunStatus;
  message?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Private AI draft version produced by this run (bound to write_vault). */
  draftHash?: string;
  draftId?: string;
  draftGenerationSeq?: number;
  draftPath?: string;
  model?: string;
  chars?: number;
  /** Vault-relative finished note path written by write_vault. */
  relPath?: string;
  processedChunks?: number;
  succeededChunks?: number;
  failedChunks?: number;
  newSegments?: number;
}

export interface PipelineRunRecord {
  id: string;
  pipelineId: string;
  pipelineName: string;
  /** Enabled steps snapshotted at run start, in execution order. */
  steps: PipelineStep[];
  taskId: string;
  taskTitle: string;
  packId: string | null;
  status: PipelineRunStatus;
  currentStepIndex: number | null;
  stepRuns: PipelineStepRun[];
  draftHash?: string | null;
  relPath?: string | null;
  error: string | null;
  /** True when an existing Vault artifact cannot be auto-registered for the current source material. */
  needsReview?: boolean;
  createdAt: string;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  retryOf?: string | null;
}

export interface PipelineCatalog {
  pipelines: DistillPipelineRecord[];
  selectedPipelineId: string | null;
  runs: PipelineRunRecord[];
}

export interface PipelineSaveInput {
  id?: string;
  name: string;
  steps: PipelineStep[];
}

export interface PipelineMutationResult {
  ok: boolean;
  pipeline?: DistillPipelineRecord;
  pipelines?: DistillPipelineRecord[];
  selectedPipelineId?: string | null;
  issues?: PipelineValidationIssue[];
  error?: string;
}

export interface PipelineValidateInput {
  pipelineId?: string;
  name?: string;
  steps?: PipelineStep[];
  taskId?: string;
}

export interface PipelineValidationResult {
  ok: boolean;
  issues: PipelineValidationIssue[];
  llmConfigured?: boolean;
}

export interface PipelineRunInput {
  pipelineId: string;
  taskId: string;
  /** Optional client idempotency token so rapid clicks resolve to one run. */
  clientRequestId?: string;
}

export interface PipelineRetryInput {
  runId: string;
}

export interface PipelineRunResult {
  ok: boolean;
  run?: PipelineRunRecord;
  error?: string;
  issues?: PipelineValidationIssue[];
}

export interface PipelineLlmStatus {
  configured: boolean;
  message?: string;
}

export interface PipelineVaultTarget {
  relPath: string;
  exists: boolean;
}

export interface PipelineValidationContext {
  llm?: PipelineLlmStatus;
  existingVaultNote?: string | null;
  vaultTarget?: PipelineVaultTarget | null;
  duplicateName?: boolean;
}

export type PipelineValidationIssueCode =
  | 'pipeline_missing'
  | 'name_empty'
  | 'name_too_long'
  | 'name_duplicate'
  | 'invalid_step_kind'
  | 'duplicate_step'
  | 'invalid_steps'
  | 'no_enabled_step'
  | 'write_requires_draft'
  | 'write_after_draft'
  | 'transcribe_before_draft'
  | 'transcribe_before_write'
  | 'llm_missing'
  | 'task_missing'
  | 'task_cancelled'
  | 'task_preparing'
  | 'task_distilled'
  | 'task_failed_requires_transcribe'
  | 'transcription_required'
  | 'existing_note'
  | 'vault_target_exists'
  | 'task_busy';

export interface PipelineValidationIssue {
  code: PipelineValidationIssueCode;
  message: string;
  stepKind?: PipelineStepKind;
  stepIndex?: number;
}

export interface PipelineSelfHealAction {
  id: string;
  label: string;
  /** Candidate steps after applying this recovery; the caller still validates before running. */
  steps: PipelineStep[];
}

export function normalizePipelineName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ').slice(0, PIPELINE_NAME_MAX);
}

export function isPipelineStepKind(raw: unknown): raw is PipelineStepKind {
  return typeof raw === 'string' && (PIPELINE_STEP_KINDS as readonly string[]).includes(raw);
}

export function normalizePipelineSteps(raw: unknown): PipelineStep[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<PipelineStepKind>();
  const steps: PipelineStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = (entry as { kind?: unknown }).kind;
    if (!isPipelineStepKind(kind) || seen.has(kind)) continue;
    seen.add(kind);
    steps.push({ kind, enabled: (entry as { enabled?: unknown }).enabled === true });
  }
  return steps;
}

export function enabledPipelineSteps(steps: readonly PipelineStep[]): PipelineStep[] {
  return steps
    .filter((step) => step.enabled && isPipelineStepKind(step.kind))
    .map((step) => ({ kind: step.kind, enabled: true }));
}

export function enabledPipelineKinds(steps: readonly PipelineStep[]): PipelineStepKind[] {
  return enabledPipelineSteps(steps).map((step) => step.kind);
}

export function describePipelinePlan(steps: readonly PipelineStep[]): string {
  const kinds = enabledPipelineKinds(steps);
  if (kinds.length === 0) return '未启用步骤';
  return kinds.map((kind) => PIPELINE_STEP_LABELS[kind]).join(' → ');
}

/**
 * True when the transcribe step has real work: pending/failed audio chunks,
 * or recorded audio that has not produced any transcript yet (legacy card
 * audio / retryable chunk rows). Tasks that already have a transcript can
 * reuse it without re-running ASR.
 */
export function taskNeedsTranscription(
  task: Pick<
    DistillTask,
    'pendingAudioChunks' | 'failedAudioChunks' | 'hasAudio' | 'audioChunkCount' | 'segmentCount'
  >
): boolean {
  const pending = (task.pendingAudioChunks ?? 0) + (task.failedAudioChunks ?? 0);
  if (pending > 0) return true;
  const hasTranscript = (task.segmentCount ?? 0) > 0;
  return !hasTranscript && (task.hasAudio === true || (task.audioChunkCount ?? 0) > 0);
}

/**
 * Shape checks for a persisted or IPC-submitted step list. Unknown / duplicate
 * step kinds are rejected rather than silently repaired so a corrupted scheme
 * can never execute something the user did not configure.
 */
export function validatePipelineStepsShape(raw: unknown): PipelineValidationIssue[] {
  if (!Array.isArray(raw)) {
    return [{ code: 'invalid_steps', message: '步骤列表格式不正确' }];
  }
  const issues: PipelineValidationIssue[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    const kind =
      entry && typeof entry === 'object' ? (entry as { kind?: unknown }).kind : undefined;
    if (!isPipelineStepKind(kind)) {
      issues.push({ code: 'invalid_step_kind', stepIndex: index, message: '包含未知的步骤类型' });
      return;
    }
    if (seen.has(kind)) {
      issues.push({
        code: 'duplicate_step',
        stepKind: kind,
        stepIndex: index,
        message: `步骤「${PIPELINE_STEP_LABELS[kind]}」重复`
      });
      return;
    }
    seen.add(kind);
  });
  return issues;
}

export function validatePipelineName(
  rawName: unknown,
  options: { duplicateName?: boolean } = {}
): PipelineValidationIssue[] {
  const issues: PipelineValidationIssue[] = [];
  const name = normalizePipelineName(rawName);
  if (!name) {
    issues.push({ code: 'name_empty', message: '方案名称不能为空' });
  } else if (typeof rawName === 'string' && rawName.trim().length > PIPELINE_NAME_MAX) {
    issues.push({
      code: 'name_too_long',
      message: `方案名称不能超过 ${PIPELINE_NAME_MAX} 个字符`
    });
  }
  if (name && options.duplicateName) {
    issues.push({ code: 'name_duplicate', message: `已有同名方案「${name}」，请换一个名称` });
  }
  return issues;
}

/**
 * Structural / dependency / configuration checks for a pipeline definition.
 * Enabled steps must respect `transcribe → ai_draft → write_vault`; disabled
 * steps may sit anywhere because they are never executed.
 */
export function validatePipelineDefinition(
  input: { name: string; steps: PipelineStep[] },
  ctx: PipelineValidationContext = {}
): PipelineValidationIssue[] {
  const issues: PipelineValidationIssue[] = [];
  issues.push(...validatePipelineName(input.name, { duplicateName: ctx.duplicateName }));
  issues.push(...validatePipelineStepsShape(input.steps));
  if (issues.some((issue) => issue.code === 'invalid_steps')) return issues;

  const enabled = input.steps
    .map((step, index) => ({ kind: step.kind, enabled: step.enabled, index }))
    .filter((step) => step.enabled && isPipelineStepKind(step.kind));
  if (enabled.length === 0) {
    issues.push({ code: 'no_enabled_step', message: '至少启用一个步骤才能运行方案' });
    return issues;
  }

  const indexByKind = new Map<PipelineStepKind, number>();
  for (const step of enabled) {
    if (!indexByKind.has(step.kind)) indexByKind.set(step.kind, step.index);
  }
  const transcribeIndex = indexByKind.get('transcribe');
  const draftIndex = indexByKind.get('ai_draft');
  const writeIndex = indexByKind.get('write_vault');

  if (writeIndex !== undefined) {
    if (draftIndex === undefined) {
      issues.push({
        code: 'write_requires_draft',
        stepKind: 'write_vault',
        stepIndex: writeIndex,
        message:
          '「写入 Vault」必须与「AI 私有初稿」同时启用：只允许写入本轮新生成的初稿，避免误写旧稿'
      });
    } else if (writeIndex < draftIndex) {
      issues.push({
        code: 'write_after_draft',
        stepKind: 'write_vault',
        stepIndex: writeIndex,
        message:
          '「写入 Vault」必须排在「AI 私有初稿」之后：只允许写入本轮新生成的初稿，避免误写旧稿'
      });
    }
    if (transcribeIndex !== undefined && transcribeIndex > writeIndex) {
      issues.push({
        code: 'transcribe_before_write',
        stepKind: 'transcribe',
        stepIndex: transcribeIndex,
        message: '「转写」必须排在「写入 Vault」之前'
      });
    }
  }

  if (draftIndex !== undefined) {
    if (transcribeIndex !== undefined && transcribeIndex > draftIndex) {
      issues.push({
        code: 'transcribe_before_draft',
        stepKind: 'transcribe',
        stepIndex: transcribeIndex,
        message: '「转写」必须排在「AI 私有初稿」之前，避免用未完成的转录生成初稿'
      });
    }
    if (ctx.llm && !ctx.llm.configured) {
      issues.push({
        code: 'llm_missing',
        message:
          ctx.llm.message ||
          '未配置 AI 模型：请先在「设置 → AI 模型与蒸馏」配置 OpenAI 兼容接口（仅「转写」步骤不需要模型）'
      });
    }
  }

  return issues;
}

/**
 * Task-scoped preconditions: material must be ready, the task must not be
 * cancelled/completed, and an explicit write step must never overwrite or
 * duplicate an existing finished note.
 */
export function validatePipelineForTask(
  input: { name: string; steps: PipelineStep[] },
  task: DistillTask | null,
  ctx: PipelineValidationContext = {}
): PipelineValidationIssue[] {
  const issues = validatePipelineDefinition(input, ctx);
  if (!task) {
    issues.push({ code: 'task_missing', message: '目标任务不存在，可能已被移除' });
    return issues;
  }
  const enabled = input.steps.filter((step) => step.enabled);
  const hasStep = (kind: PipelineStepKind): boolean => enabled.some((step) => step.kind === kind);

  if (task.status === 'cancelled') {
    issues.push({ code: 'task_cancelled', message: '该任务已取消，无法运行流水线' });
  } else if (task.status === 'queued' || task.status === 'preparing') {
    issues.push({
      code: 'task_preparing',
      message: '任务仍在备料中，请等待素材就绪后再运行流水线'
    });
  } else if (task.status === 'distilled') {
    issues.push({
      code: 'task_distilled',
      message: '任务已完成并写回成品笔记，无需再运行流水线（不会重复写入）'
    });
  } else if (task.status === 'failed') {
    const retryableAudio = hasStep('transcribe') && taskNeedsTranscription(task);
    if (!retryableAudio) {
      issues.push({
        code: 'task_failed_requires_transcribe',
        message: '任务当前为失败状态：只有启用「转写」且仍有待转写音频时，才能通过流水线重试'
      });
    }
  }

  if (
    hasStep('ai_draft') &&
    !hasStep('transcribe') &&
    task.segmentCount === 0 &&
    taskNeedsTranscription(task)
  ) {
    issues.push({
      code: 'transcription_required',
      message: '尚无转写，但有待转写音频，请先启用转写步骤。'
    });
  }

  if (hasStep('write_vault')) {
    if (ctx.existingVaultNote) {
      issues.push({
        code: 'existing_note',
        message: `该任务已有 Vault 成品笔记（${ctx.existingVaultNote}），每课只保留一份，不会重复写入`
      });
    } else if (ctx.vaultTarget?.exists) {
      issues.push({
        code: 'vault_target_exists',
        message: `目标笔记已存在（${ctx.vaultTarget.relPath}），每课只保留一份，不会覆盖或重复写入`
      });
    }
  }
  return issues;
}

export function pipelineIssueMessages(issues: readonly PipelineValidationIssue[]): string[] {
  return issues.map((issue) => issue.message);
}

/**
 * One-click recovery choices for the known preconditions. The UI saves the
 * resulting scheme before running; keeping the transforms here makes them
 * testable without rendering React.
 */
export function pipelineSelfHealActions(
  steps: readonly PipelineStep[],
  issues: readonly PipelineValidationIssue[],
  task: DistillTask | null
): PipelineSelfHealAction[] {
  const codes = new Set(issues.map((issue) => issue.code));
  const actions: PipelineSelfHealAction[] = [];
  const disableWrite = (): PipelineStep[] =>
    steps.map((step) => (step.kind === 'write_vault' ? { ...step, enabled: false } : step));
  const disableDraftAndWrite = (): PipelineStep[] => {
    const disabled = steps.map((step) =>
      step.kind === 'ai_draft' || step.kind === 'write_vault' ? { ...step, enabled: false } : step
    );
    if (disabled.some((step) => step.enabled)) return disabled;
    const hasTranscribe = disabled.some((step) => step.kind === 'transcribe');
    return hasTranscribe
      ? disabled.map((step) => (step.kind === 'transcribe' ? { ...step, enabled: true } : step))
      : [...disabled, { kind: 'transcribe', enabled: true }];
  };
  if (
    (codes.has('existing_note') || codes.has('vault_target_exists')) &&
    steps.some((step) => step.kind === 'write_vault' && step.enabled)
  ) {
    actions.push({
      id: 'disable-write',
      label: '仅生成私有初稿（关闭写入 Vault）',
      steps: disableWrite()
    });
  }
  if (codes.has('llm_missing')) {
    actions.push({
      id: 'disable-llm-draft',
      label: '关闭 AI 和写入步骤',
      steps: disableDraftAndWrite()
    });
  }
  if (
    (codes.has('task_failed_requires_transcribe') || codes.has('transcription_required')) &&
    task !== null &&
    taskNeedsTranscription(task)
  ) {
    actions.push({
      id: 'enable-transcribe',
      label: '自动启用转写步骤',
      steps: [
        { kind: 'transcribe', enabled: true },
        ...steps.filter((step) => step.kind !== 'transcribe')
      ]
    });
  }
  return actions;
}
