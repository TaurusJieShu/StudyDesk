/**
 * StudyDesk v0.7.5 — crash-resilient persistent distill recovery & fair lanes.
 *
 * - `writeQueueCheckpoint` / `readQueueCheckpoint` persist completed frame and
 *   ASR chunk indices to `<workDir>/checkpoint.json` via temp-file + rename so a
 *   crash never leaves a half-written JSON checkpoint.
 * - `recoverNonTerminalTasks` scans `preparing` / `queued` tasks after restart,
 *   verifies the local source file and optional `size` + `mtimeMs` fingerprint,
 *   and returns tasks safe to requeue with their completed-work indices.
 * - `FairLaneScheduler` runs independent serialized lanes (`frames`, `asr`,
 *   `ocr`) with round-robin task ticks, so one huge video cannot starve shorter
 *   tasks and cancellation drops queued units cleanly.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DistillTask } from '../../shared/tasks';

export const CHECKPOINT_FILE_NAME = 'checkpoint.json';
export const QUEUE_CHECKPOINT_VERSION = 1;

export const DISTILL_LANES = ['frames', 'asr', 'ocr'] as const;
export type DistillLane = (typeof DISTILL_LANES)[number];

export interface SourceFingerprint {
  size: number;
  mtimeMs: number;
}

export interface QueueCheckpoint {
  version: 1;
  taskId: string;
  sourcePath: string | null;
  sourceFingerprint: SourceFingerprint | null;
  completedFrameIndices: number[];
  completedAsrChunkIndices: number[];
  frameCount: number | null;
  asrChunkCount: number | null;
  updatedAt: number;
}

export interface QueueCheckpointInput {
  version?: 1;
  taskId: string;
  sourcePath?: string | null;
  sourceFingerprint?: SourceFingerprint | null;
  completedFrameIndices?: readonly number[];
  completedAsrChunkIndices?: readonly number[];
  frameCount?: number | null;
  asrChunkCount?: number | null;
  updatedAt?: number;
}

export type QueueCheckpointReadResult =
  | { ok: true; checkpoint: QueueCheckpoint; filePath: string }
  | { ok: false; missing: boolean; filePath: string; reason: string };

export interface RecoveredTask {
  taskId: string;
  task: DistillTask;
  checkpointPath: string | null;
  checkpoint: QueueCheckpoint | null;
  resumedFromCheckpoint: boolean;
  completedFrameIndices: number[];
  completedAsrChunkIndices: number[];
  sourceFingerprint: SourceFingerprint | null;
  note: string;
}

export interface FailedRecoveryTask {
  taskId: string;
  reason: string;
  checkpointPath?: string | null;
}

export interface RecoveryResult {
  requeued: RecoveredTask[];
  failed: FailedRecoveryTask[];
}

export interface RecoverNonTerminalOptions {
  /** Resolve a per-task work directory; `<workDir>/checkpoint.json` is checked. */
  workDirFor?: (task: DistillTask) => string | null | undefined;
  /** Convenience alias: a shared work directory or a per-task resolver. */
  workDir?: string | ((task: DistillTask) => string | null | undefined);
  /** Per-task work dirs live at `<checkpointRoot>/<encoded taskId>`. */
  checkpointRoot?: string;
  /** Override the exact checkpoint path (work dir or `.json` file accepted). */
  checkpointPathFor?: (task: DistillTask) => string | null | undefined;
  /** Override source fingerprint probing (defaults to `fs.statSync`). */
  fingerprintFor?: (task: DistillTask) => SourceFingerprint | null | undefined;
}

export type LaneUnitOutcome =
  { status: 'completed' } | { status: 'failed'; error: string } | { status: 'cancelled' };

export interface FairLaneSchedulerOptions {
  onUnitError?: (info: { lane: DistillLane; taskId: string; error: string }) => void;
}

interface QueuedLaneUnit {
  taskId: string;
  lane: DistillLane;
  runUnit: () => void | Promise<void>;
  resolve: (outcome: LaneUnitOutcome) => void;
}

interface LaneState {
  pending: Map<string, QueuedLaneUnit[]>;
  ring: string[];
  running: boolean;
  pumpScheduled: boolean;
}

let tempFileCounter = 0;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateFingerprint(value: unknown): SourceFingerprint {
  if (!isRecord(value)) {
    throw new Error('sourceFingerprint 必须是包含 size 与 mtimeMs 的对象');
  }
  const size = value.size;
  const mtimeMs = value.mtimeMs;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    throw new Error('sourceFingerprint.size 必须是非负有限数字');
  }
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) {
    throw new Error('sourceFingerprint.mtimeMs 必须是有限数字');
  }
  return { size, mtimeMs };
}

function normalizeIndexList(value: unknown, field: string): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} 必须是整数数组`);
  const indices = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      throw new Error(`${field} 只能包含非负整数`);
    }
    indices.add(item);
  }
  return [...indices].sort((a, b) => a - b);
}

function normalizeOptionalCount(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} 必须是非负整数或 null`);
  }
  return value;
}

/**
 * Resolve a work directory or explicit checkpoint filename to the checkpoint
 * file path (`<workDir>/checkpoint.json`).
 */
export function checkpointFilePath(target: string): string {
  const trimmed = typeof target === 'string' ? target.trim() : '';
  if (!trimmed) throw new Error('检查点路径不能为空');
  const resolved = path.resolve(trimmed);
  return path.basename(resolved).toLowerCase().endsWith('.json')
    ? resolved
    : path.join(resolved, CHECKPOINT_FILE_NAME);
}

function normalizeCheckpointInput(input: QueueCheckpointInput): QueueCheckpoint {
  const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
  if (!taskId) throw new Error('检查点 taskId 不能为空');
  const sourcePath =
    typeof input.sourcePath === 'string' && input.sourcePath.trim()
      ? input.sourcePath.trim()
      : null;
  let sourceFingerprint: SourceFingerprint | null = null;
  if (input.sourceFingerprint !== undefined && input.sourceFingerprint !== null) {
    try {
      sourceFingerprint = validateFingerprint(input.sourceFingerprint);
    } catch (error) {
      throw new Error(`检查点源文件指纹损坏：${errorMessage(error)}`);
    }
  }
  return {
    version: QUEUE_CHECKPOINT_VERSION,
    taskId,
    sourcePath,
    sourceFingerprint,
    completedFrameIndices: normalizeIndexList(input.completedFrameIndices, 'completedFrameIndices'),
    completedAsrChunkIndices: normalizeIndexList(
      input.completedAsrChunkIndices,
      'completedAsrChunkIndices'
    ),
    frameCount: normalizeOptionalCount(input.frameCount, 'frameCount'),
    asrChunkCount: normalizeOptionalCount(input.asrChunkCount, 'asrChunkCount'),
    updatedAt:
      typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt)
        ? input.updatedAt
        : Date.now()
  };
}

function fsyncDirectoryBestEffort(directory: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is not supported on every platform or filesystem.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

/**
 * Atomically write a queue checkpoint (temp file + fsync + rename). `target`
 * may be either a work directory or an explicit `.json` checkpoint path.
 */
export function writeQueueCheckpoint(target: string, input: QueueCheckpointInput): string {
  const filePath = checkpointFilePath(target);
  const checkpoint = normalizeCheckpointInput(input);
  const directory = path.dirname(filePath);
  tempFileCounter += 1;
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${tempFileCounter}.tmp`;
  const payload = `${JSON.stringify(checkpoint, null, 2)}\n`;
  try {
    fs.mkdirSync(directory, { recursive: true });
    const fd = fs.openSync(tempPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
    fsyncDirectoryBestEffort(directory);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw new Error(`写入队列检查点失败（${filePath}）：${errorMessage(error)}`);
  }
  return filePath;
}

/**
 * Read and validate a queue checkpoint. Missing files and corrupt content are
 * reported with a clear human-readable reason instead of throwing.
 */
export function readQueueCheckpoint(target: string): QueueCheckpointReadResult {
  const filePath = checkpointFilePath(target);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false,
        missing: true,
        filePath,
        reason: `检查点文件不存在：${filePath}`
      };
    }
    return {
      ok: false,
      missing: false,
      filePath,
      reason: `读取检查点失败（${filePath}）：${errorMessage(error)}`
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: `检查点 JSON 已损坏，无法安全续跑：${errorMessage(error)}`
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: '检查点内容损坏：根节点必须是 JSON 对象'
    };
  }
  const rawVersion = parsed.version;
  if (rawVersion !== undefined && rawVersion !== QUEUE_CHECKPOINT_VERSION) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: `不支持的检查点版本：${String(rawVersion)}（当前仅支持 ${QUEUE_CHECKPOINT_VERSION}）`
    };
  }
  const taskId = typeof parsed.taskId === 'string' ? parsed.taskId.trim() : '';
  if (!taskId) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: '检查点内容损坏：taskId 必须是非空字符串'
    };
  }
  if (
    parsed.sourcePath !== undefined &&
    parsed.sourcePath !== null &&
    typeof parsed.sourcePath !== 'string'
  ) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: '检查点内容损坏：sourcePath 必须是字符串或 null'
    };
  }
  let sourceFingerprint: SourceFingerprint | null = null;
  if (parsed.sourceFingerprint !== undefined && parsed.sourceFingerprint !== null) {
    try {
      sourceFingerprint = validateFingerprint(parsed.sourceFingerprint);
    } catch (error) {
      return {
        ok: false,
        missing: false,
        filePath,
        reason: `检查点源文件指纹损坏：${errorMessage(error)}`
      };
    }
  }
  let completedFrameIndices: number[];
  let completedAsrChunkIndices: number[];
  let frameCount: number | null;
  let asrChunkCount: number | null;
  try {
    completedFrameIndices = normalizeIndexList(
      parsed.completedFrameIndices,
      'completedFrameIndices'
    );
    completedAsrChunkIndices = normalizeIndexList(
      parsed.completedAsrChunkIndices,
      'completedAsrChunkIndices'
    );
    frameCount = normalizeOptionalCount(parsed.frameCount, 'frameCount');
    asrChunkCount = normalizeOptionalCount(parsed.asrChunkCount, 'asrChunkCount');
  } catch (error) {
    return {
      ok: false,
      missing: false,
      filePath,
      reason: `检查点内容损坏：${errorMessage(error)}`
    };
  }
  const sourcePath =
    typeof parsed.sourcePath === 'string' && parsed.sourcePath.trim()
      ? parsed.sourcePath.trim()
      : null;
  const updatedAt =
    typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : 0;
  return {
    ok: true,
    filePath,
    checkpoint: {
      version: QUEUE_CHECKPOINT_VERSION,
      taskId,
      sourcePath,
      sourceFingerprint,
      completedFrameIndices,
      completedAsrChunkIndices,
      frameCount,
      asrChunkCount,
      updatedAt
    }
  };
}

function resolveCheckpointTarget(
  task: DistillTask,
  options: RecoverNonTerminalOptions
): string | null {
  const explicit = options.checkpointPathFor?.(task);
  if (typeof explicit === 'string' && explicit.trim()) return checkpointFilePath(explicit);
  const workDir =
    options.workDirFor?.(task) ??
    (typeof options.workDir === 'function' ? options.workDir(task) : undefined);
  if (typeof workDir === 'string' && workDir.trim()) return checkpointFilePath(workDir);
  if (typeof options.workDir === 'string' && options.workDir.trim()) {
    return checkpointFilePath(options.workDir);
  }
  if (typeof options.checkpointRoot === 'string' && options.checkpointRoot.trim()) {
    return checkpointFilePath(
      path.join(options.checkpointRoot.trim(), encodeURIComponent(task.id))
    );
  }
  return null;
}

type SourceProbeResult =
  { ok: true; fingerprint: SourceFingerprint } | { ok: false; reason: string };

function fingerprintFromDisk(filePath: string): SourceProbeResult {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { ok: false, reason: `源文件不是常规文件：${filePath}` };
    }
    return { ok: true, fingerprint: { size: stat.size, mtimeMs: stat.mtimeMs } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: false,
        reason: `源文件不存在：${filePath}（应用退出后文件可能被移动或删除）`
      };
    }
    return {
      ok: false,
      reason: `无法访问源文件：${filePath}（${errorMessage(error)}）`
    };
  }
}

function probeSourceFingerprint(
  task: DistillTask,
  filePath: string,
  options: RecoverNonTerminalOptions
): SourceProbeResult {
  if (!options.fingerprintFor) return fingerprintFromDisk(filePath);
  let raw: SourceFingerprint | null | undefined;
  try {
    raw = options.fingerprintFor(task);
  } catch (error) {
    return {
      ok: false,
      reason: `检查源文件失败：${filePath}（${errorMessage(error)}）`
    };
  }
  if (raw === null || raw === undefined) {
    return { ok: false, reason: `源文件不存在或无法访问：${filePath}` };
  }
  try {
    return { ok: true, fingerprint: validateFingerprint(raw) };
  } catch (error) {
    return {
      ok: false,
      reason: `源文件指纹无效：${filePath}（${errorMessage(error)}）`
    };
  }
}

function fingerprintMismatchReason(
  saved: SourceFingerprint,
  actual: SourceFingerprint
): string | null {
  const sameSize = saved.size === actual.size;
  const sameMtime = Math.abs(saved.mtimeMs - actual.mtimeMs) <= 0.001;
  if (sameSize && sameMtime) return null;
  return (
    `源文件指纹不匹配（文件可能已修改或替换）：检查点记录 ` +
    `size=${saved.size}、mtimeMs=${saved.mtimeMs}，当前 size=${actual.size}、mtimeMs=${actual.mtimeMs}`
  );
}

/**
 * Scan non-terminal (`preparing` / `queued`) tasks after a restart. Valid
 * checkpoints are returned for requeueing; missing/changed local sources or
 * corrupt checkpoints are reported in `failed` with a clear human reason.
 */
export function recoverNonTerminalTasks(
  tasks: readonly DistillTask[],
  options: RecoverNonTerminalOptions = {}
): RecoveryResult {
  const requeued: RecoveredTask[] = [];
  const failed: FailedRecoveryTask[] = [];

  for (const task of tasks) {
    if (task.status !== 'preparing' && task.status !== 'queued') continue;
    const fail = (reason: string, checkpointPath: string | null): void => {
      failed.push(
        checkpointPath ? { taskId: task.id, reason, checkpointPath } : { taskId: task.id, reason }
      );
    };

    const target = resolveCheckpointTarget(task, options);
    let checkpoint: QueueCheckpoint | null = null;
    let checkpointPath: string | null = null;
    if (target) {
      const read = readQueueCheckpoint(target);
      checkpointPath = read.filePath;
      if (!read.ok) {
        if (!read.missing) {
          fail(read.reason, read.filePath);
          continue;
        }
      } else {
        checkpoint = read.checkpoint;
        if (checkpoint.taskId !== task.id) {
          fail(
            `检查点任务不匹配：文件记录的 taskId=${checkpoint.taskId}，当前任务为 ${task.id}`,
            checkpointPath
          );
          continue;
        }
      }
    }

    const taskSourcePath = typeof task.localPath === 'string' ? task.localPath.trim() : '';
    const checkpointSourcePath = checkpoint?.sourcePath?.trim() ?? '';
    const sourcePath = taskSourcePath || checkpointSourcePath;
    let actualFingerprint: SourceFingerprint | null = null;
    if (!sourcePath) {
      if (task.kind === 'local_video') {
        fail('本地视频任务缺少源文件路径（localPath），无法重新排队', checkpointPath);
        continue;
      }
      if (checkpoint?.sourceFingerprint) {
        fail('检查点记录了源文件指纹，但任务缺少本地源文件路径，无法验证续跑', checkpointPath);
        continue;
      }
    } else {
      const probe = probeSourceFingerprint(task, sourcePath, options);
      if (!probe.ok) {
        fail(probe.reason, checkpointPath);
        continue;
      }
      actualFingerprint = probe.fingerprint;
      if (checkpoint?.sourceFingerprint) {
        const mismatch = fingerprintMismatchReason(checkpoint.sourceFingerprint, actualFingerprint);
        if (mismatch) {
          fail(mismatch, checkpointPath);
          continue;
        }
      }
    }

    const completedFrameIndices = checkpoint?.completedFrameIndices ?? [];
    const completedAsrChunkIndices = checkpoint?.completedAsrChunkIndices ?? [];
    requeued.push({
      taskId: task.id,
      task,
      checkpointPath,
      checkpoint,
      resumedFromCheckpoint: checkpoint !== null,
      completedFrameIndices,
      completedAsrChunkIndices,
      sourceFingerprint: actualFingerprint,
      note: checkpoint
        ? `断点恢复：已完成画面 ${completedFrameIndices.length} 个、ASR 分片 ${completedAsrChunkIndices.length} 个，重新排队续跑`
        : '未找到可用检查点，重新排队从头执行'
    });
  }

  return { requeued, failed };
}

function createLaneState(): LaneState {
  return { pending: new Map(), ring: [], running: false, pumpScheduled: false };
}

/**
 * Independent serialized lanes with round-robin task ticks. Each lane runs at
 * most one unit at a time; different lanes advance concurrently.
 */
export class FairLaneScheduler {
  private readonly lanes: Record<DistillLane, LaneState> = {
    frames: createLaneState(),
    asr: createLaneState(),
    ocr: createLaneState()
  };
  private readonly onUnitError: FairLaneSchedulerOptions['onUnitError'];

  constructor(options: FairLaneSchedulerOptions = {}) {
    this.onUnitError = options.onUnitError;
  }

  enqueueUnit(
    lane: DistillLane,
    taskId: string,
    runUnit: () => void | Promise<void>
  ): Promise<LaneUnitOutcome> {
    const state = this.lanes[lane];
    if (!state) throw new Error(`未知队列 lane：${String(lane)}`);
    const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!normalizedTaskId) throw new Error('taskId 不能为空');
    if (typeof runUnit !== 'function') throw new TypeError('runUnit 必须是函数');

    let resolveOutcome!: (outcome: LaneUnitOutcome) => void;
    const outcome = new Promise<LaneUnitOutcome>((resolve) => {
      resolveOutcome = resolve;
    });
    const unit: QueuedLaneUnit = {
      taskId: normalizedTaskId,
      lane,
      runUnit,
      resolve: resolveOutcome
    };
    const existing = state.pending.get(normalizedTaskId);
    if (existing && existing.length > 0) {
      existing.push(unit);
    } else {
      state.pending.set(normalizedTaskId, [unit]);
      if (!state.ring.includes(normalizedTaskId)) state.ring.push(normalizedTaskId);
    }
    this.schedulePump(lane);
    return outcome;
  }

  /**
   * Remove all pending (not yet started) units for `taskId` across every lane.
   * In-flight units are allowed to finish; completed checkpoints stay intact.
   * Returns the number of cancelled pending units.
   */
  cancelTask(taskId: string): number {
    const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (!normalizedTaskId) return 0;
    let cancelled = 0;
    for (const lane of DISTILL_LANES) {
      const state = this.lanes[lane];
      const queue = state.pending.get(normalizedTaskId);
      if (queue && queue.length > 0) {
        cancelled += queue.length;
        state.pending.delete(normalizedTaskId);
        for (const unit of queue) unit.resolve({ status: 'cancelled' });
      } else {
        state.pending.delete(normalizedTaskId);
      }
      if (state.ring.includes(normalizedTaskId)) {
        state.ring = state.ring.filter((id) => id !== normalizedTaskId);
      }
    }
    return cancelled;
  }

  pendingCount(lane?: DistillLane, taskId?: string): number {
    const lanes = lane ? [lane] : [...DISTILL_LANES];
    const normalizedTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    let count = 0;
    for (const name of lanes) {
      const state = this.lanes[name];
      if (normalizedTaskId) {
        count += state.pending.get(normalizedTaskId)?.length ?? 0;
      } else {
        for (const queue of state.pending.values()) count += queue.length;
      }
    }
    return count;
  }

  isLaneRunning(lane: DistillLane): boolean {
    return this.lanes[lane].running;
  }

  isIdle(): boolean {
    return DISTILL_LANES.every(
      (lane) => !this.lanes[lane].running && this.lanes[lane].pending.size === 0
    );
  }

  private schedulePump(lane: DistillLane): void {
    const state = this.lanes[lane];
    if (state.running || state.pumpScheduled) return;
    state.pumpScheduled = true;
    queueMicrotask(() => {
      state.pumpScheduled = false;
      this.pump(lane);
    });
  }

  private pump(lane: DistillLane): void {
    const state = this.lanes[lane];
    if (state.running) return;
    let unit: QueuedLaneUnit | null = null;
    while (state.ring.length > 0) {
      const taskId = state.ring.shift();
      if (taskId === undefined) break;
      const queue = state.pending.get(taskId);
      if (!queue || queue.length === 0) {
        state.pending.delete(taskId);
        continue;
      }
      unit = queue.shift() ?? null;
      if (queue.length === 0) state.pending.delete(taskId);
      break;
    }
    if (!unit) return;

    const active = unit;
    state.running = true;
    let result: Promise<void> | void;
    try {
      result = active.runUnit();
    } catch (error) {
      this.finishUnit(lane, active, { status: 'failed', error: errorMessage(error) });
      return;
    }
    Promise.resolve(result).then(
      () => this.finishUnit(lane, active, { status: 'completed' }),
      (error) => this.finishUnit(lane, active, { status: 'failed', error: errorMessage(error) })
    );
  }

  private finishUnit(lane: DistillLane, unit: QueuedLaneUnit, outcome: LaneUnitOutcome): void {
    const state = this.lanes[lane];
    state.running = false;
    unit.resolve(outcome);
    if (outcome.status === 'failed') {
      try {
        this.onUnitError?.({ lane, taskId: unit.taskId, error: outcome.error });
      } catch {
        // Listener failures must not stall the lane.
      }
    }
    const remaining = state.pending.get(unit.taskId);
    if (remaining && remaining.length > 0 && !state.ring.includes(unit.taskId)) {
      state.ring.push(unit.taskId);
    }
    this.schedulePump(lane);
  }
}
