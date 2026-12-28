import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Shared, in-process per-task operation lease used by pipeline runs and the
 * video-distill service entry points (offline ASR, private AI draft generation,
 * Vault publish, pack rebinding / completion / deletion guards).
 *
 * - Acquisition is strictly synchronous, so callers acquire before their first
 *   `await` (no TOCTOU window between two retries or start/retry overlap).
 * - Re-entry without an inherited lease is rejected immediately (never queued),
 *   so a busy task never blocks operations on other tasks.
 * - Pipeline steps running inside `runWithTaskOperationLease` inherit the lease
 *   through AsyncLocalStorage and do not deadlock when calling `runOfflineAsr`,
 *   `generateAiDraft` or `publishAiDraft` on the same task.
 */
export interface TaskOperationLease {
  readonly scope: string;
  readonly taskId: string;
  readonly owner: string;
  readonly kind: string;
  readonly token: symbol;
  released: boolean;
}

interface LeaseScopeState {
  byTask: Map<string, TaskOperationLease>;
}

const scopes = new Map<string, LeaseScopeState>();
const leaseStorage = new AsyncLocalStorage<ReadonlyArray<TaskOperationLease>>();

function stateFor(scope: string): LeaseScopeState {
  let state = scopes.get(scope);
  if (!state) {
    state = { byTask: new Map() };
    scopes.set(scope, state);
  }
  return state;
}

export function acquireTaskOperationLease(
  scope: string,
  taskId: string,
  owner: string,
  kind: string
): { ok: true; lease: TaskOperationLease } | { ok: false; holder: TaskOperationLease } {
  const state = stateFor(scope);
  const existing = state.byTask.get(taskId);
  if (existing && !existing.released) return { ok: false, holder: existing };
  const lease: TaskOperationLease = {
    scope,
    taskId,
    owner,
    kind,
    token: Symbol(`task-lease:${taskId}`),
    released: false
  };
  state.byTask.set(taskId, lease);
  return { ok: true, lease };
}

export function releaseTaskOperationLease(lease: TaskOperationLease): void {
  if (lease.released) return;
  lease.released = true;
  const state = scopes.get(lease.scope);
  if (state?.byTask.get(lease.taskId) === lease) {
    state.byTask.delete(lease.taskId);
  }
}

export function runWithTaskOperationLease<T>(lease: TaskOperationLease, fn: () => T): T {
  const inherited = leaseStorage.getStore() ?? [];
  return leaseStorage.run([...inherited, lease], fn);
}

export function currentTaskOperationLease(
  scope: string,
  taskId: string
): TaskOperationLease | undefined {
  const stack = leaseStorage.getStore();
  if (!stack) return undefined;
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const candidate = stack[i]!;
    if (!candidate.released && candidate.scope === scope && candidate.taskId === taskId) {
      return candidate;
    }
  }
  return undefined;
}

/** Returns the live holder of a task lease (pipeline / manual ASR / draft / publish). */
export function getActiveTaskOperation(
  scope: string,
  taskId: string
): { owner: string; kind: string } | null {
  const existing = scopes.get(scope)?.byTask.get(taskId);
  if (!existing || existing.released) return null;
  return { owner: existing.owner, kind: existing.kind };
}

export function isTaskOperationActive(scope: string, taskId: string): boolean {
  return getActiveTaskOperation(scope, taskId) !== null;
}

/**
 * Guards user-facing task mutations (IPC `TasksUpdate` / `TasksDelete`, HTTP
 * `PATCH`/`DELETE /api/tasks/:id`) while a pipeline, offline ASR, draft
 * generation, or publish operation holds the per-task lease.
 *
 * Allowed inside the holding lease's own async context; outside it:
 * - `packId` rebind, `aiDraftPath` overwrite, `status: distilled`, material updates
 *   or delete are rejected so the user cannot silently pull the task out from
 *   under an in-flight run.
 * - Cancellation (`status: 'cancelled'`) is the user's escape hatch and stays
 *   allowed through `service.cancelTask`, which bumps `draftGenerationSeq` so any
 *   late in-flight draft callback is discarded.
 * - Direct `TaskStore.updateTask` (e.g. test/internal rebinding) is NOT blocked,
 *   and stale results still fail the (taskId, packId, generationSeq) CAS check.
 */
const LEASE_PROTECTED_PATCH_KEYS = [
  'packId',
  'aiDraftPath',
  'aiDraftModel',
  'aiDraftAt',
  'draftGenerationSeq',
  'cardIds',
  'audioCardIds',
  'frameCount',
  'segmentCount',
  'audioChunkCount',
  'durationSeconds',
  'title',
  'subject',
  'course',
  'lesson',
  'sourceUrl',
  'localPath'
] as const;

export function isPureTaskCancellation(patch: Record<string, unknown> | null | undefined): boolean {
  if (!patch || patch.status !== 'cancelled') return false;
  return !LEASE_PROTECTED_PATCH_KEYS.some((key) => key in patch && patch[key] !== undefined);
}

export function guardTaskMutationWhileLeased(input: {
  taskId: string;
  action: 'update' | 'delete';
  patch?: Record<string, unknown> | null;
}): string | null {
  const { taskId, action, patch } = input;
  if (!taskId) return null;
  const lease = currentTaskOperationLease('video-distill-task', taskId);
  if (lease) return null; // Executing inside the owning pipeline / service flow.
  const active = getActiveTaskOperation('video-distill-task', taskId);
  if (!active) return null;

  if (action === 'delete') {
    return '该任务正在执行流水线或草稿/转写操作，暂不可删除；请等待完成后再操作';
  }
  if (!patch) return null;
  if ('packId' in patch && patch.packId !== undefined) {
    return '该任务正在执行流水线或草稿操作，运行期间不可换绑素材包（已阻止 packId 变更）';
  }
  if (
    ['aiDraftPath', 'aiDraftModel', 'aiDraftAt', 'draftGenerationSeq'].some(
      (key) => key in patch && patch[key] !== undefined
    )
  ) {
    return '该任务正在执行流水线或草稿操作，运行期间不可手动改写草稿指针或代次';
  }
  const status = patch.status;
  if (status === 'cancelled' && isPureTaskCancellation(patch)) {
    return null;
  }
  if (status === 'distilled' || status === 'cancelled') {
    return status === 'distilled'
      ? '该任务正在执行流水线或草稿操作，请等待运行结束后再标记完成'
      : '取消任务不能同时修改素材包或其他受保护字段';
  }
  if (LEASE_PROTECTED_PATCH_KEYS.some((key) => key in patch && patch[key] !== undefined)) {
    return '该任务正在执行流水线或草稿操作，运行期间不可修改任务素材或课程归属';
  }
  return null;
}

/** Guard for card/frame membership or transcription writes against a leased task. */
export function guardTaskMaterialMutationWhileLeased(taskId: string): string | null {
  if (!taskId) return null;
  if (currentTaskOperationLease('video-distill-task', taskId)) return null;
  if (!getActiveTaskOperation('video-distill-task', taskId)) return null;
  return '该任务正在执行流水线或草稿操作，运行期间不可增删素材、修改卡片归属或合并入池';
}

export interface TaskOperationGateOk {
  ok: true;
  inherited: boolean;
  run: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface TaskOperationGateBusy {
  ok: false;
  error: string;
  holderKind: string;
}

/**
 * Synchronous gate for service entry points. Call at the very top of a public
 * async method (before any `await`). If the caller already runs inside a lease
 * for this task (a pipeline step), the gate inherits it without re-locking.
 */
export function enterTaskOperationGate(
  scope: string,
  taskId: string,
  owner: string,
  kind: string,
  options?: { allowConcurrent?: boolean }
): TaskOperationGateOk | TaskOperationGateBusy {
  const inherited = currentTaskOperationLease(scope, taskId);
  if (inherited) {
    return { ok: true, inherited: true, run: (fn) => fn() };
  }
  if (options?.allowConcurrent) {
    return { ok: true, inherited: true, run: (fn) => fn() };
  }
  const acquired = acquireTaskOperationLease(scope, taskId, owner, kind);
  if (!acquired.ok) {
    const holderLabel =
      acquired.holder.kind === 'pipeline'
        ? '流水线'
        : acquired.holder.kind === 'asr'
          ? '离线转写'
          : acquired.holder.kind === 'publish'
            ? '草稿发布'
            : acquired.holder.kind === 'backfill'
              ? '缺口补录'
              : 'AI 初稿生成';
    return {
      ok: false,
      holderKind: acquired.holder.kind,
      error: `该任务正在运行${holderLabel}，请等待完成后再操作（已按任务互斥拒绝并发）`
    };
  }
  const lease = acquired.lease;
  return {
    ok: true,
    inherited: false,
    run: async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await runWithTaskOperationLease(lease, fn);
      } finally {
        releaseTaskOperationLease(lease);
      }
    }
  };
}
