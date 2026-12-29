/** Only active publishing runs prevent archiving a verified stale intent. */
export function isActiveVaultPublishRun(
  run: { taskId?: unknown; status?: unknown; steps?: unknown },
  taskId: string
): boolean {
  return (
    run.taskId === taskId &&
    ['running', 'queued'].includes(String(run.status)) &&
    (!Array.isArray(run.steps) ||
      run.steps.some(
        (step: { kind?: unknown; enabled?: unknown }) =>
          step.kind === 'write_vault' && step.enabled !== false
      ))
  );
}

export interface VaultPublishIntentRunContext {
  taskId?: string;
  runId?: string;
  pipelineId?: string;
  packId?: string | null;
  generationSeq?: number;
  draftHash?: string;
  relPath?: string;
  receipt?: { fileHash?: string };
}

export interface VaultPublishRunAssessment {
  active: boolean;
  pending: boolean;
  malformed: boolean;
}

/**
 * True only when a live pipeline run is currently executing its `write_vault`
 * step. A run that is still transcribing/drafting (or any historical
 * failed/interrupted/succeeded record) must never hold a Vault path lock.
 */
export function isVaultWritePhaseRun(run: unknown, taskId: string): boolean {
  if (!run || typeof run !== 'object' || Array.isArray(run)) return false;
  const record = run as {
    taskId?: unknown;
    status?: unknown;
    currentStepIndex?: unknown;
    steps?: unknown;
    stepRuns?: unknown;
  };
  if (record.taskId !== taskId) return false;
  if (record.status !== 'running' && record.status !== 'queued') return false;
  const steps = Array.isArray(record.steps) ? record.steps : [];
  const stepRuns = Array.isArray(record.stepRuns) ? record.stepRuns : [];
  const index = typeof record.currentStepIndex === 'number' ? record.currentStepIndex : null;
  if (index !== null) {
    const step = steps[index] as { kind?: unknown; enabled?: unknown } | undefined;
    if (step && step.kind === 'write_vault' && step.enabled !== false) return true;
    const stepRun = stepRuns[index] as { kind?: unknown; status?: unknown } | undefined;
    if (stepRun && stepRun.kind === 'write_vault' && stepRun.status === 'running') return true;
  }
  return stepRuns.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const stepRun = entry as { kind?: unknown; status?: unknown };
    return stepRun.kind === 'write_vault' && stepRun.status === 'running';
  });
}

interface NormalizedStepRun {
  kind: string;
  status: string;
  draftHash: string | null;
  draftGenerationSeq: number | null;
  relPath: string | null;
}

interface NormalizedPublishRun {
  id: string | null;
  taskId: string;
  status: string;
  packId: string | null;
  stepRuns: NormalizedStepRun[];
  writesVault: boolean;
  draftHash: string | null;
  relPath: string | null;
  generationSeq: number | null;
  abandoned: boolean;
}

const KNOWN_RUN_STATUSES = new Set(['running', 'queued', 'succeeded', 'failed', 'interrupted']);
const ABANDONED_RUN_STATUSES = new Set(['abandoned', 'cancelled']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeStepRuns(raw: unknown): NormalizedStepRun[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: NormalizedStepRun[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return null;
    const kind = nonEmptyString(entry.kind);
    const status = nonEmptyString(entry.status);
    if (!kind || !status) return null;
    out.push({
      kind,
      status,
      draftHash:
        kind === 'ai_draft' || kind === 'write_vault' ? nonEmptyString(entry.draftHash) : null,
      draftGenerationSeq: finiteNumber(entry.draftGenerationSeq),
      relPath: kind === 'write_vault' ? nonEmptyString(entry.relPath) : null
    });
  }
  return out;
}

function normalizePublishRun(raw: unknown): NormalizedPublishRun | null {
  if (!isRecord(raw)) return null;
  const taskId = nonEmptyString(raw.taskId);
  const status = nonEmptyString(raw.status);
  if (!taskId || !status) return null;
  if (!KNOWN_RUN_STATUSES.has(status) && !ABANDONED_RUN_STATUSES.has(status)) return null;
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) return null;
  const steps: Array<{ kind: string; enabled: boolean }> = [];
  for (const step of raw.steps) {
    if (!isRecord(step)) return null;
    const kind = nonEmptyString(step.kind);
    if (!kind) return null;
    if (step.enabled !== undefined && typeof step.enabled !== 'boolean') return null;
    steps.push({ kind, enabled: step.enabled !== false });
  }
  if (raw.packId !== undefined && raw.packId !== null && typeof raw.packId !== 'string')
    return null;
  const stepRuns = normalizeStepRuns(raw.stepRuns);
  if (!stepRuns) return null;
  const writesVault = steps.some((step) => step.kind === 'write_vault' && step.enabled);
  if (writesVault && raw.stepRuns !== undefined) {
    const writeStep = stepRuns.find((step) => step.kind === 'write_vault');
    if (status === 'succeeded' && (!writeStep || writeStep.status !== 'succeeded')) return null;
  }
  const draftRun = stepRuns.find((step) => step.kind === 'ai_draft');
  const writeRun = stepRuns.find((step) => step.kind === 'write_vault');
  const generationSeq =
    finiteNumber(raw.generationSeq) ??
    finiteNumber(raw.draftGenerationSeq) ??
    writeRun?.draftGenerationSeq ??
    draftRun?.draftGenerationSeq ??
    null;
  return {
    id: nonEmptyString(raw.id) ?? nonEmptyString(raw.runId),
    taskId,
    status,
    packId: typeof raw.packId === 'string' ? raw.packId : null,
    stepRuns,
    writesVault,
    draftHash: nonEmptyString(raw.draftHash) ?? draftRun?.draftHash ?? writeRun?.draftHash ?? null,
    relPath: nonEmptyString(raw.relPath) ?? writeRun?.relPath ?? null,
    generationSeq,
    abandoned:
      raw.abandoned === true || raw.recoveryAbandoned === true || ABANDONED_RUN_STATUSES.has(status)
  };
}

function sameGeneration(left: NormalizedPublishRun, right: NormalizedPublishRun): boolean {
  if (left.packId !== right.packId) return false;
  if (
    left.generationSeq !== null &&
    right.generationSeq !== null &&
    left.generationSeq !== right.generationSeq
  )
    return false;
  if (left.draftHash && right.draftHash && left.draftHash !== right.draftHash) return false;
  if (left.relPath && right.relPath && left.relPath !== right.relPath) return false;
  // A shared target path alone does NOT prove the same draft generation: only
  // matching generation sequence or draft hash can establish that, so legacy
  // records lacking both stay conservatively unresolved.
  return Boolean(
    (left.generationSeq !== null && left.generationSeq === right.generationSeq) ||
    (left.draftHash && left.draftHash === right.draftHash)
  );
}

/**
 * Astra #06 P1-08: catalog and pending copies of the same run id may only be
 * merged when their normalized identity matches exactly:
 * `id / taskId / status / generation / writeStep`.
 * Any contradiction is a conflict — never silently drop the second record.
 */
function sameWriteStep(left: NormalizedPublishRun, right: NormalizedPublishRun): boolean {
  if (left.writesVault !== right.writesVault) return false;
  const leftSteps = left.stepRuns.filter((step) => step.kind === 'write_vault');
  const rightSteps = right.stepRuns.filter((step) => step.kind === 'write_vault');
  if (leftSteps.length !== rightSteps.length) return false;
  const signature = (run: NormalizedPublishRun, step: NormalizedStepRun) => ({
    status: step.status,
    draftHash: step.draftHash ?? run.draftHash,
    draftGenerationSeq: step.draftGenerationSeq ?? run.generationSeq,
    relPath: step.relPath ?? run.relPath
  });
  return leftSteps.every((step, index) => {
    const other = rightSteps[index];
    if (!other) return false;
    return JSON.stringify(signature(left, step)) === JSON.stringify(signature(right, other));
  });
}

function sameRunIdentity(left: NormalizedPublishRun, right: NormalizedPublishRun): boolean {
  return (
    left.id !== null &&
    left.id === right.id &&
    left.taskId === right.taskId &&
    left.status === right.status &&
    left.packId === right.packId &&
    left.generationSeq === right.generationSeq &&
    left.draftHash === right.draftHash &&
    left.relPath === right.relPath &&
    // Audit #07 P1-08: normalized abandoned (incl. recoveryAbandoned alias) is
    // part of the identity; a conflict must keep both records and fail closed.
    left.abandoned === right.abandoned &&
    sameWriteStep(left, right)
  );
}

export interface VaultPublishRunMergeResult {
  /** Merged records; conflicting duplicates are BOTH retained so locks stay closed. */
  runs: unknown[];
  /** True when any record was malformed or two records with the same id contradicted. */
  malformed: boolean;
}

/**
 * Normalize and merge catalog + pending pipeline run records. A mirrored run
 * is only collapsed when `id/taskId/status/generation/writeStep` are all
 * identical; any conflict keeps both records and marks `malformed: true`.
 */
export function mergeVaultPublishRunSources(
  catalogRuns: readonly unknown[],
  pendingRuns: readonly unknown[]
): VaultPublishRunMergeResult {
  const runs: unknown[] = [];
  const seenById = new Map<string, NormalizedPublishRun>();
  let malformed = false;
  for (const raw of [...catalogRuns, ...pendingRuns]) {
    const normalized = normalizePublishRun(raw);
    if (!normalized) {
      malformed = true;
      runs.push(raw);
      continue;
    }
    if (!normalized.id) {
      runs.push(raw);
      continue;
    }
    const existing = seenById.get(normalized.id);
    if (!existing) {
      seenById.set(normalized.id, normalized);
      runs.push(raw);
      continue;
    }
    if (!sameRunIdentity(existing, normalized)) {
      // Conflicting duplicate: mark malformed AND retain the conflicting record
      // so every downstream active/pending check fails closed.
      malformed = true;
      runs.push(raw);
      continue;
    }
    // Exact mirror (possibly using runId/draftGenerationSeq aliases): collapse.
  }
  return { runs, malformed };
}

function runMatchesIntent(
  run: NormalizedPublishRun,
  intent: VaultPublishIntentRunContext | undefined
): boolean {
  if (!intent) return false;
  if (intent.runId && run.id !== intent.runId) return false;
  if (intent.packId !== undefined && intent.packId !== null && run.packId !== intent.packId)
    return false;
  if (
    intent.generationSeq !== undefined &&
    (run.generationSeq === null || run.generationSeq !== intent.generationSeq)
  )
    return false;
  if (intent.draftHash && run.draftHash !== intent.draftHash) return false;
  if (intent.relPath && run.relPath !== intent.relPath) return false;
  return Boolean(
    intent.runId || intent.generationSeq !== undefined || intent.draftHash || intent.relPath
  );
}

function isRunSupersededBySameGenerationSuccess(
  failed: NormalizedPublishRun,
  successes: NormalizedPublishRun[],
  intent: VaultPublishIntentRunContext | undefined,
  taskStatus: string | null | undefined
): boolean {
  if (!intent || !failed.id) return false;
  for (const success of successes) {
    if (!success.id || success.id === failed.id) continue;
    if (success.stepRuns.length > 0) {
      const writeStep = success.stepRuns.find((step) => step.kind === 'write_vault');
      if (!writeStep || writeStep.status !== 'succeeded') continue;
    }
    if (!sameGeneration(success, failed)) continue;
    if (intent.packId !== undefined && intent.packId !== null) {
      if (success.packId !== intent.packId) continue;
    }
    if (!runMatchesIntent(success, intent)) continue;
    if (
      success.generationSeq !== null &&
      failed.generationSeq !== null &&
      success.generationSeq !== failed.generationSeq
    )
      continue;
    if (
      intent.generationSeq !== undefined &&
      success.generationSeq !== null &&
      success.generationSeq !== intent.generationSeq
    )
      continue;
    if (intent.draftHash && success.draftHash && success.draftHash !== intent.draftHash) continue;
    if (intent.relPath && success.relPath && success.relPath !== intent.relPath) continue;
    const recoveryBoundToSuccess =
      (intent.runId !== undefined && intent.runId === success.id && failed.id !== intent.runId) ||
      (!intent.runId && Boolean(intent.receipt?.fileHash)) ||
      taskStatus === 'distilled';
    if (recoveryBoundToSuccess) return true;
  }
  return false;
}

/**
 * Strict fail-closed evaluation of pipeline run history for a pending publish
 * intent: unreadable/unknown records, empty steps, active runs and unresolved
 * failed/interrupted runs all block cleanup. A historical failure is ignored
 * only when explicitly abandoned (cancelled task / abandoned run) or proven
 * superseded by a same-generation success whose intent is no longer retryable.
 */
export function assessVaultPublishRuns(
  runs: readonly unknown[],
  params: {
    taskId: string;
    taskStatus?: string | null;
    intent?: VaultPublishIntentRunContext;
  }
): VaultPublishRunAssessment {
  const normalized: NormalizedPublishRun[] = [];
  const seenById = new Map<string, NormalizedPublishRun>();
  for (const raw of runs) {
    const run = normalizePublishRun(raw);
    if (!run) return { active: true, pending: true, malformed: true };
    if (run.id) {
      const existing = seenById.get(run.id);
      if (existing) {
        if (!sameRunIdentity(existing, run)) {
          return { active: true, pending: true, malformed: true };
        }
        continue;
      }
      seenById.set(run.id, run);
    }
    normalized.push(run);
  }
  const taskRuns = normalized.filter((run) => run.taskId === params.taskId);
  const successes = taskRuns.filter((run) => run.status === 'succeeded' && run.writesVault);
  let active = false;
  let unresolved = false;
  for (const run of taskRuns) {
    if (!run.writesVault) continue;
    if (run.status === 'running' || run.status === 'queued') {
      active = true;
      continue;
    }
    if (run.status === 'failed' || run.status === 'interrupted') {
      if (run.abandoned || params.taskStatus === 'cancelled') continue;
      if (isRunSupersededBySameGenerationSuccess(run, successes, params.intent, params.taskStatus))
        continue;
      unresolved = true;
    }
  }
  return { active, pending: active || unresolved, malformed: false };
}
