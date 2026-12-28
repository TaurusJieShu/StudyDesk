import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_PIPELINE_RUNS,
  PIPELINE_STEP_KINDS,
  normalizePipelineName,
  normalizePipelineSteps,
  type DistillPipelineRecord,
  type PipelineCatalog,
  type PipelineRunRecord,
  type PipelineStep,
  type PipelineStepKind,
  type PipelineStepRun,
  type PipelineStepRunStatus
} from '../../shared/pipeline';

export const PIPELINE_STORE_VERSION = 1;
export const PIPELINE_PENDING_STORE_VERSION = 1;

export interface PendingPipelineRunEntry {
  run: PipelineRunRecord;
  pipelineSnapshot: DistillPipelineRecord;
}

interface PendingPipelineRunDocument {
  version: 1;
  entries: PendingPipelineRunEntry[];
}

/**
 * Keep at most `MAX_PIPELINE_RUNS` ordinary history rows in the catalog, while
 * never evicting a run that still owns an unregistered write (`running` /
 * `failed` / `interrupted` with `write_vault`).
 */
export function retainPipelineRuns(
  runs: readonly PipelineRunRecord[],
  maxOrdinary = MAX_PIPELINE_RUNS
): PipelineRunRecord[] {
  const sorted = [...runs].sort((left, right) => {
    const delta = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    return delta !== 0 ? delta : right.id.localeCompare(left.id);
  });
  let ordinaryKept = 0;
  const kept: PipelineRunRecord[] = [];
  for (const run of sorted) {
    if (needsPendingRetention(run)) {
      kept.push(run);
    } else if (ordinaryKept < maxOrdinary) {
      kept.push(run);
      ordinaryKept += 1;
    }
  }
  return kept;
}

export interface PipelineCatalogDocument extends PipelineCatalog {
  version: 1;
}

export interface PipelineStoreLoadResult {
  document: PipelineCatalogDocument;
  warning: string | null;
  backupPath: string | null;
  seeded: boolean;
  interruptedRunIds: string[];
}

const RUN_STATUSES = new Set(['running', 'succeeded', 'failed', 'interrupted']);
const STEP_RUN_STATUSES = new Set(['pending', 'running', 'succeeded', 'skipped', 'failed']);

const PRIVATE_DEFAULT_STEPS: PipelineStep[] = [
  { kind: 'transcribe', enabled: true },
  { kind: 'ai_draft', enabled: true },
  { kind: 'write_vault', enabled: false }
];

const WRITE_DEFAULT_STEPS: PipelineStep[] = [
  { kind: 'transcribe', enabled: true },
  { kind: 'ai_draft', enabled: true },
  { kind: 'write_vault', enabled: true }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function timestampOr(value: unknown, fallback: string): string {
  const text = nonEmptyString(value);
  if (!text) return fallback;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function optionalTimestamp(value: unknown): string | undefined {
  const text = nonEmptyString(value);
  if (!text) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export function newPipelineId(): string {
  return `pipe_${crypto.randomBytes(8).toString('hex')}`;
}

export function newPipelineRunId(): string {
  return `prun_${crypto.randomBytes(8).toString('hex')}`;
}

export function createDefaultPipelines(nowIso: string): DistillPipelineRecord[] {
  return [
    {
      id: 'pipeline-private-draft',
      name: '默认 · 私有初稿',
      steps: PRIVATE_DEFAULT_STEPS.map((step) => ({ ...step })),
      createdAt: nowIso,
      updatedAt: nowIso
    },
    {
      id: 'pipeline-write-vault',
      name: '一键成品 · 写入 Vault',
      steps: WRITE_DEFAULT_STEPS.map((step) => ({ ...step })),
      createdAt: nowIso,
      updatedAt: nowIso
    }
  ];
}

export function createDefaultPipelineDocument(
  nowIso: string = new Date().toISOString()
): PipelineCatalogDocument {
  const pipelines = createDefaultPipelines(nowIso);
  return {
    version: 1,
    pipelines,
    selectedPipelineId: pipelines[0]?.id ?? null,
    runs: []
  };
}

function sanitizePipelineRecord(
  raw: unknown,
  nowIso: string,
  usedIds: Set<string>
): DistillPipelineRecord | null {
  if (!isRecord(raw)) return null;
  const name = normalizePipelineName(raw.name);
  if (!name) return null;
  let id = nonEmptyString(raw.id);
  if (!id || usedIds.has(id)) id = newPipelineId();
  usedIds.add(id);
  const steps = normalizePipelineSteps(raw.steps);
  const createdAt = timestampOr(raw.createdAt, nowIso);
  const updatedAt = timestampOr(raw.updatedAt, createdAt);
  return { id, name, steps, createdAt, updatedAt };
}

function sanitizeStepRun(raw: unknown, index: number): PipelineStepRun | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(PIPELINE_STEP_KINDS as readonly string[]).includes(kind)) {
    return null;
  }
  const rawStatus = typeof raw.status === 'string' ? raw.status : 'pending';
  const status = (
    STEP_RUN_STATUSES.has(rawStatus) ? rawStatus : 'pending'
  ) as PipelineStepRunStatus;
  const stepRun: PipelineStepRun = {
    index,
    kind: kind as PipelineStepKind,
    status
  };
  const message = nonEmptyString(raw.message);
  if (message) stepRun.message = message;
  const error = nonEmptyString(raw.error);
  if (error) stepRun.error = error;
  const startedAt = optionalTimestamp(raw.startedAt);
  if (startedAt) stepRun.startedAt = startedAt;
  const finishedAt = optionalTimestamp(raw.finishedAt);
  if (finishedAt) stepRun.finishedAt = finishedAt;
  const draftHash = nonEmptyString(raw.draftHash);
  if (draftHash) stepRun.draftHash = draftHash;
  const draftId = nonEmptyString(raw.draftId);
  if (draftId) stepRun.draftId = draftId;
  if (
    typeof raw.draftGenerationSeq === 'number' &&
    Number.isSafeInteger(raw.draftGenerationSeq) &&
    raw.draftGenerationSeq > 0
  ) {
    stepRun.draftGenerationSeq = raw.draftGenerationSeq;
  }
  const draftPath = nonEmptyString(raw.draftPath);
  if (draftPath) stepRun.draftPath = draftPath;
  const model = nonEmptyString(raw.model);
  if (model) stepRun.model = model;
  const relPath = nonEmptyString(raw.relPath);
  if (relPath) stepRun.relPath = relPath;
  for (const numericField of [
    'chars',
    'processedChunks',
    'succeededChunks',
    'failedChunks',
    'newSegments'
  ] as const) {
    const value = raw[numericField];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      stepRun[numericField] = Math.trunc(value);
    }
  }
  return stepRun;
}

function sanitizeRunRecord(raw: unknown, nowIso: string): PipelineRunRecord | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const pipelineId = nonEmptyString(raw.pipelineId);
  const taskId = nonEmptyString(raw.taskId);
  if (!id || !pipelineId || !taskId) return null;
  const rawStatus = typeof raw.status === 'string' ? raw.status : '';
  const status = (
    RUN_STATUSES.has(rawStatus) ? rawStatus : 'failed'
  ) as PipelineRunRecord['status'];
  const steps = normalizePipelineSteps(raw.steps).filter((step) => step.enabled);
  const rawStepRuns = Array.isArray(raw.stepRuns) ? raw.stepRuns : [];
  const stepRuns: PipelineStepRun[] = [];
  rawStepRuns.forEach((entry, index) => {
    const parsed = sanitizeStepRun(entry, index);
    if (parsed) stepRuns.push(parsed);
  });
  const createdAt = timestampOr(raw.createdAt, nowIso);
  const startedAt = timestampOr(raw.startedAt, createdAt);
  const updatedAt = timestampOr(raw.updatedAt, startedAt);
  const finishedAtRaw = optionalTimestamp(raw.finishedAt);
  let packId: string | null = null;
  if (typeof raw.packId === 'string' && raw.packId.trim()) packId = raw.packId.trim();
  else if (raw.packId === null) packId = null;
  else if (raw.packId === undefined) packId = null;
  const currentStepRaw = raw.currentStepIndex;
  const currentStepIndex =
    typeof currentStepRaw === 'number' && Number.isInteger(currentStepRaw) && currentStepRaw >= 0
      ? currentStepRaw
      : null;
  const draftHash = nonEmptyString(raw.draftHash);
  const relPath = nonEmptyString(raw.relPath);
  const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : null;
  const retryOf = nonEmptyString(raw.retryOf);
  return {
    id,
    pipelineId,
    pipelineName: nonEmptyString(raw.pipelineName) || '未命名方案',
    steps,
    taskId,
    taskTitle: nonEmptyString(raw.taskTitle) || taskId,
    packId,
    status,
    currentStepIndex,
    stepRuns,
    draftHash: draftHash || null,
    relPath: relPath || null,
    error,
    ...(raw.needsReview === true ? { needsReview: true } : {}),
    createdAt,
    startedAt,
    finishedAt: finishedAtRaw ?? null,
    updatedAt,
    retryOf: retryOf || null
  };
}

function sanitizePendingPipelineEntry(
  raw: unknown,
  nowIso: string
): PendingPipelineRunEntry | null {
  if (!isRecord(raw)) return null;
  const run = sanitizeRunRecord(raw.run, nowIso);
  if (!run) return null;
  const usedIds = new Set<string>();
  const pipelineSnapshot = sanitizePipelineRecord(raw.pipelineSnapshot, nowIso, usedIds);
  if (!pipelineSnapshot || pipelineSnapshot.id !== run.pipelineId) return null;
  return { run, pipelineSnapshot };
}

function needsPendingRetention(run: PipelineRunRecord): boolean {
  return (
    (run.status === 'failed' || run.status === 'interrupted' || run.status === 'running') &&
    run.steps.some((step) => step.enabled && step.kind === 'write_vault')
  );
}

/**
 * Best-effort recovery for schemes / runs written by another app version.
 * Returns null when the root shape is unusable so the caller can back the file
 * up and seed defaults without losing the corrupt bytes.
 */
export function sanitizePipelineCatalog(
  raw: unknown,
  nowIso: string = new Date().toISOString(),
  maxOrdinary = MAX_PIPELINE_RUNS
): PipelineCatalogDocument | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1) return null;
  if (!Array.isArray(raw.pipelines)) return null;
  const usedIds = new Set<string>();
  const pipelines: DistillPipelineRecord[] = [];
  for (const entry of raw.pipelines) {
    const pipeline = sanitizePipelineRecord(entry, nowIso, usedIds);
    if (pipeline) pipelines.push(pipeline);
  }
  if (pipelines.length === 0) {
    const defaults = createDefaultPipelines(nowIso);
    pipelines.push(...defaults);
    for (const pipeline of defaults) usedIds.add(pipeline.id);
  }
  let selectedPipelineId: string | null = nonEmptyString(raw.selectedPipelineId) || null;
  if (!selectedPipelineId || !usedIds.has(selectedPipelineId)) {
    selectedPipelineId = pipelines[0]?.id ?? null;
  }
  const usedRunIds = new Set<string>();
  const runs: PipelineRunRecord[] = [];
  const rawRuns = Array.isArray(raw.runs) ? raw.runs : [];
  for (const entry of rawRuns) {
    const run = sanitizeRunRecord(entry, nowIso);
    if (!run || usedRunIds.has(run.id)) continue;
    usedRunIds.add(run.id);
    runs.push(run);
  }
  const retainedRuns = retainPipelineRuns(runs, maxOrdinary);
  return {
    version: 1,
    pipelines,
    selectedPipelineId,
    runs: retainedRuns
  };
}

/**
 * A crash or quit during a pipeline run leaves `running` rows on disk. On the
 * next launch they are marked `interrupted` (never auto-replayed) so the user
 * can explicitly retry from the first unfinished step without duplicate writes.
 */
export function recoverInterruptedRuns(
  document: PipelineCatalogDocument,
  nowIso: string = new Date().toISOString()
): { document: PipelineCatalogDocument; interruptedRunIds: string[] } {
  const interruptedRunIds: string[] = [];
  const runs = document.runs.map((run) => {
    if (run.status !== 'running') return run;
    interruptedRunIds.push(run.id);
    const stepRuns = run.stepRuns.map((stepRun) => {
      if (stepRun.status !== 'running') return stepRun;
      return {
        ...stepRun,
        status: 'failed' as const,
        error: stepRun.error || '应用重启导致步骤中断，可重试',
        finishedAt: stepRun.finishedAt ?? nowIso
      };
    });
    return {
      ...run,
      status: 'interrupted' as const,
      stepRuns,
      currentStepIndex: null,
      error: run.error || '应用重启，流水线已中断；可重试未完成步骤',
      finishedAt: run.finishedAt ?? nowIso,
      updatedAt: nowIso
    };
  });
  return { document: { ...document, runs }, interruptedRunIds };
}

function atomicWriteJson(target: string, payload: string): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const temp = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, target);
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // Best effort (not supported on Windows).
      }
      return;
    } catch (error) {
      lastError = error;
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Best effort.
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' && attempt < 4) continue;
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`无法写入流水线配置：${target}`);
}

export class PipelineStore {
  readonly filePath: string;
  private readonly pendingFilePath: string;
  private readonly now: () => Date;

  constructor(filePath: string, options: { now?: () => Date } = {}) {
    this.filePath = path.resolve(filePath);
    this.pendingFilePath = path.join(
      path.dirname(this.filePath),
      `${path.basename(this.filePath)}.pending.json`
    );
    this.now = options.now ?? (() => new Date());
  }

  load(): PipelineStoreLoadResult {
    const nowIso = this.now().toISOString();
    let rawText: string | null = null;
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          document: createDefaultPipelineDocument(nowIso),
          warning: `读取流水线配置失败：${error instanceof Error ? error.message : String(error)}`,
          backupPath: null,
          seeded: true,
          interruptedRunIds: []
        };
      }
    }

    if (rawText === null) {
      const document = createDefaultPipelineDocument(nowIso);
      try {
        this.save(document);
      } catch {
        // A read-only userData dir must not prevent the app from launching.
      }
      return { document, warning: null, backupPath: null, seeded: true, interruptedRunIds: [] };
    }

    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parseFailed = true;
    }
    // A catalog run's status takes precedence over its pending copy, even if it
    // is old enough to leave ordinary history after the two files are reconciled.
    const sanitized = parseFailed ? null : sanitizePipelineCatalog(parsed, nowIso, Infinity);
    if (!sanitized) {
      const backupPath = this.backupCorrupt(rawText, nowIso);
      const document = createDefaultPipelineDocument(nowIso);
      try {
        this.save(document);
      } catch {
        // Keep defaults in memory; persistence errors surface through main config warnings if needed.
      }
      return {
        document,
        warning: `流水线配置无法解析，已备份到 ${backupPath ?? '（备份失败）'} 并恢复默认方案`,
        backupPath,
        seeded: true,
        interruptedRunIds: []
      };
    }

    const pendingEntries = this.loadPendingEntries(nowIso);
    const mergedRuns = new Map(sanitized.runs.map((run) => [run.id, run]));
    let pendingNeedsSync = false;
    for (const entry of pendingEntries) {
      const catalogRun = mergedRuns.get(entry.run.id);
      if (!needsPendingRetention(catalogRun ?? entry.run)) {
        pendingNeedsSync = true;
      } else if (!catalogRun) {
        mergedRuns.set(entry.run.id, entry.run);
        pendingNeedsSync = true;
      } else if (catalogRun.status !== entry.run.status) {
        pendingNeedsSync = true;
      }
    }
    const document = {
      ...sanitized,
      runs: [...mergedRuns.values()].map((run) => this.readStepCheckpoint(run))
    };
    const recovered = recoverInterruptedRuns(document, nowIso);
    const retainedRuns = retainPipelineRuns(recovered.document.runs);
    let savedDocument = { ...recovered.document, runs: retainedRuns };
    if (
      recovered.interruptedRunIds.length > 0 ||
      pendingNeedsSync ||
      retainedRuns.length < recovered.document.runs.length
    ) {
      try {
        savedDocument = this.save(recovered.document);
      } catch (error) {
        return {
          document: recovered.document,
          warning: `无法保存流水线恢复状态：${error instanceof Error ? error.message : String(error)}`,
          backupPath: null,
          seeded: false,
          interruptedRunIds: recovered.interruptedRunIds
        };
      }
    }
    return {
      document: savedDocument,
      warning: null,
      backupPath: null,
      seeded: false,
      interruptedRunIds: recovered.interruptedRunIds
    };
  }

  save(document: PipelineCatalogDocument): PipelineCatalogDocument {
    const runs = retainPipelineRuns(document.runs);
    const trimmed = { ...document, runs };
    // Commit the full status so a restart before sidecar cleanup can use it to
    // suppress any older pending copy. Drop history only after cleanup.
    const committed = runs.length === document.runs.length ? trimmed : document;
    this.writeCatalog(committed);
    try {
      this.savePendingRuns(document, new Set(runs.map((run) => run.id)));
      if (committed !== trimmed) this.writeCatalog(trimmed);
      return trimmed;
    } catch {
      // Keep terminal rows authoritative on disk and in memory until a later
      // save or restart can finish reconciling the side index and checkpoints.
      return committed;
    }
  }

  private writeCatalog(document: PipelineCatalogDocument): void {
    atomicWriteJson(this.filePath, `${JSON.stringify(document, null, 2)}\n`);
  }

  private savePendingRuns(document: PipelineCatalogDocument, retainedIds: Set<string>): void {
    const previous = this.loadPendingEntries(this.now().toISOString());
    const runsById = new Map(document.runs.map((run) => [run.id, run]));
    const snapshotsByPipeline = new Map<string, DistillPipelineRecord>();
    for (const entry of previous)
      snapshotsByPipeline.set(entry.pipelineSnapshot.id, entry.pipelineSnapshot);
    for (const pipeline of document.pipelines) snapshotsByPipeline.set(pipeline.id, pipeline);

    const keep = new Map<string, PendingPipelineRunEntry>();
    const checkpointsToClear = new Set<string>();
    for (const entry of previous) {
      const fresh = runsById.get(entry.run.id) ?? entry.run;
      if (needsPendingRetention(fresh)) {
        keep.set(fresh.id, { run: fresh, pipelineSnapshot: entry.pipelineSnapshot });
      } else {
        checkpointsToClear.add(fresh.id);
      }
    }
    for (const run of document.runs) {
      if (!needsPendingRetention(run)) {
        if (run.status === 'succeeded' || (run.status === 'failed' && !retainedIds.has(run.id))) {
          checkpointsToClear.add(run.id);
        }
        continue;
      }
      const priorSnap = previous.find(
        (entry) =>
          entry.pipelineSnapshot.id === run.pipelineId &&
          JSON.stringify(entry.pipelineSnapshot.steps) === JSON.stringify(run.steps)
      )?.pipelineSnapshot;
      const currentScheme = document.pipelines.find(
        (pipeline) =>
          pipeline.id === run.pipelineId &&
          JSON.stringify(pipeline.steps) === JSON.stringify(run.steps)
      );
      const snap = priorSnap ??
        currentScheme ??
        snapshotsByPipeline.get(run.pipelineId) ?? {
          id: run.pipelineId,
          name: run.pipelineName,
          steps: run.steps.map((step) => ({ ...step })),
          createdAt: run.createdAt,
          updatedAt: run.updatedAt
        };
      keep.set(run.id, {
        run,
        pipelineSnapshot: {
          ...snap,
          name: priorSnap ? snap.name : run.pipelineName,
          steps: run.steps.map((s) => ({ ...s })),
          updatedAt: priorSnap ? snap.updatedAt : run.startedAt || run.updatedAt
        }
      });
    }
    for (const runId of checkpointsToClear) {
      fs.rmSync(this.stepCheckpointPath(runId), { force: true });
    }
    this.savePendingEntries([...keep.values()]);
  }

  private loadPendingEntries(nowIso: string): PendingPipelineRunEntry[] {
    try {
      if (!fs.existsSync(this.pendingFilePath)) return [];
      const parsed: unknown = JSON.parse(fs.readFileSync(this.pendingFilePath, 'utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return [];
      const out: PendingPipelineRunEntry[] = [];
      const seen = new Set<string>();
      for (const raw of parsed.entries) {
        const entry = sanitizePendingPipelineEntry(raw, nowIso);
        if (!entry || seen.has(entry.run.id)) continue;
        seen.add(entry.run.id);
        out.push(entry);
      }
      return out;
    } catch {
      return [];
    }
  }

  loadPendingRunEntry(runId: string): PendingPipelineRunEntry | null {
    const id = typeof runId === 'string' ? runId.trim() : '';
    if (!id) return null;
    const nowIso = this.now().toISOString();
    return this.loadPendingEntries(nowIso).find((entry) => entry.run.id === id) ?? null;
  }

  private savePendingEntries(entries: PendingPipelineRunEntry[]): void {
    const doc: PendingPipelineRunDocument = {
      version: PIPELINE_PENDING_STORE_VERSION,
      entries
    };
    atomicWriteJson(this.pendingFilePath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  /**
   * A completed private step may update the task store before the catalog can
   * commit it. Keep that step's result outside the catalog until it is merged.
   */
  saveStepCheckpoint(run: PipelineRunRecord): void {
    atomicWriteJson(this.stepCheckpointPath(run.id), JSON.stringify(run));
  }

  /**
   * Persist the latest non-write step progress (AI draft identity, generation,
   * model output binding) outside the bounded run list so a step failure or
   * catalog truncation can always resume from the real completed draft.
   */
  saveRunCheckpoint(run: PipelineRunRecord): void {
    atomicWriteJson(this.stepCheckpointPath(run.id), JSON.stringify(run));
  }

  readRunCheckpoint(runId: string, taskId: string, pipelineId: string): PipelineRunRecord | null {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.stepCheckpointPath(runId), 'utf8'));
      const parsed = sanitizeRunRecord(raw, this.now().toISOString());
      if (
        !parsed ||
        parsed.id !== runId ||
        parsed.taskId !== taskId ||
        parsed.pipelineId !== pipelineId
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  clearStepCheckpoint(runId: string): void {
    try {
      fs.rmSync(this.stepCheckpointPath(runId), { force: true });
    } catch {
      // The checkpoint only applies to the exact in-progress step.
    }
  }

  private stepCheckpointPath(runId: string): string {
    const name = crypto.createHash('sha256').update(runId).digest('hex');
    return path.join(
      path.dirname(this.filePath),
      `.${path.basename(this.filePath)}-steps`,
      `${name}.json`
    );
  }

  private readStepCheckpoint(run: PipelineRunRecord): PipelineRunRecord {
    const index = run.currentStepIndex;
    if (run.status !== 'running' || index == null) return run;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.stepCheckpointPath(run.id), 'utf8'));
      const next = sanitizeRunRecord(raw, this.now().toISOString());
      const step = run.stepRuns[index];
      const completed = next?.stepRuns[index];
      if (
        !next ||
        next.id !== run.id ||
        next.taskId !== run.taskId ||
        next.packId !== run.packId ||
        next.pipelineId !== run.pipelineId ||
        next.currentStepIndex !== index ||
        !step ||
        step.status !== 'running' ||
        step.kind === 'write_vault' ||
        completed?.kind !== step.kind ||
        completed.startedAt !== step.startedAt ||
        (completed.status !== 'succeeded' && completed.status !== 'skipped')
      )
        return run;
      const stepRuns = run.stepRuns.map((entry, i) => (i === index ? completed : entry));
      return { ...run, stepRuns, draftHash: completed.draftHash ?? run.draftHash };
    } catch {
      return run;
    }
  }

  private backupCorrupt(rawText: string, nowIso: string): string | null {
    const slug = nowIso.replace(/[:.]/g, '-');
    const target = `${this.filePath}.corrupt-${slug}.bak`;
    try {
      fs.writeFileSync(target, rawText, { flag: 'wx', mode: 0o600 });
      return target;
    } catch {
      return null;
    }
  }
}

export function clonePipelineCatalog(document: PipelineCatalogDocument): PipelineCatalog {
  return {
    pipelines: document.pipelines.map((pipeline) => ({
      ...pipeline,
      steps: pipeline.steps.map((step) => ({ ...step }))
    })),
    selectedPipelineId: document.selectedPipelineId,
    runs: document.runs.map((run) => ({
      ...run,
      steps: run.steps.map((step) => ({ ...step })),
      stepRuns: run.stepRuns.map((stepRun) => ({ ...stepRun }))
    }))
  };
}
