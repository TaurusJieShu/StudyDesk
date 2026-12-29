import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readVaultPublishIntent,
  vaultPublishIntentPath,
  type VaultPublishIntent
} from '../../plugins/video-distill/vaultPublishJournal';
import type { VaultProtectionState } from '../../shared/vaultWorkspace';
import type { VaultFileIdentity, VaultProtectionPort } from './vaultWorkspacePorts';

export interface VaultPublishLockOptions {
  draftsDir: string;
  getTaskStatus(taskId: string): string | null | undefined;
  /**
   * True only while the task is definitively publishing/writing to the Vault
   * right now (an in-process publish lease or a pipeline currently executing
   * its write_vault step). Historical, failed or unknown runs return false.
   */
  hasActiveRun?(taskId: string, intent?: VaultPublishIntent): boolean;
  getBoundTaskId?(relPath: string): string | null;
  /** Serializes stale-journal cleanup with pipeline/draft/ASR operations for the same task. */
  withTaskLock?<T>(taskId: string, fn: () => T): T;
  /** Injectable clock for deterministic tests. */
  now?(): number;
  /** Residual intents without a live writer stop reserving their path after this TTL. */
  intentTtlMs?: number;
}

const ACTIVE_WRITE_MESSAGE = '后台正在写入该笔记，请稍候片刻再操作';
const DEFAULT_INTENT_TTL_MS = 5 * 60 * 1000;
const ACTIVE_WRITING_STATUSES = new Set(['queued', 'preparing']);
const TERMINAL_STALE_STATUSES = new Set(['distilled', 'cancelled']);

interface IntentRecord {
  name: string;
  path: string;
  raw: string;
  stat: fs.BigIntStats;
  intent: VaultPublishIntent;
}

interface CorruptIntentRecord {
  name: string;
  path: string;
  stat: fs.BigIntStats;
}

interface IntentWriteState {
  active: boolean;
  liveProbeDecided: boolean;
  status: string | null;
  statusUnknown: boolean;
}

function normalizeAliasPath(relPath: string): string {
  return relPath
    .split('/')
    .map((part) => part.normalize('NFC').toLowerCase())
    .join('/');
}

/**
 * Vault 成品笔记归用户所有：只有当关联任务此刻确实处于活跃发布/写入中时
 * 才短暂锁定路径；任务缺失、已终态、或残留过期 intent/journal 一律放行并
 * 自动归档清理，绝不锁死用户文件。
 */
export class VaultPublishLock implements VaultProtectionPort {
  constructor(private readonly options: VaultPublishLockOptions) {}

  inspectReservedTarget(relPath: string, subtree = true): VaultProtectionState {
    return this.inspectPathProtection(relPath, subtree, true);
  }

  /** Only paths with a genuinely live writer reserve their names. */
  listReservedTargets(): string[] {
    const { records } = this.readIntentRecords();
    return records
      .filter((record) => this.isActivelyWriting(record.intent.taskId, record.intent))
      .map((record) => record.intent.relPath);
  }

  inspectPathProtection(
    relPath: string,
    isDirectory = false,
    exactTarget = false
  ): VaultProtectionState {
    relPath = relPath.replace(/\/+$/, '');
    if (path.posix.basename(relPath) === '_MOC.md') {
      return {
        locked: true,
        state: 'generated_moc',
        lockSource: 'course_moc',
        reason: '课程地图 _MOC.md 为自动生成文件，默认只读'
      };
    }
    if (relPath !== 'notes' && !relPath.startsWith('notes/'))
      return { locked: false, state: 'none' };

    const { records, corrupt } = this.readIntentRecords();
    if (corrupt.length > 0) this.archiveExpiredCorruptRecords(corrupt);

    let boundTask: string | null = null;
    if (!exactTarget) {
      try {
        boundTask = this.options.getBoundTaskId?.(relPath) ?? null;
      } catch {
        // 无法读取绑定信息不代表正在写入，绝不因此锁死用户文件。
        boundTask = null;
      }
    }

    const relKey = normalizeAliasPath(relPath);
    const staleMatches: IntentRecord[] = [];
    const activeByTask = new Map<string, boolean>();
    for (const record of records) {
      const { intent } = record;
      const targetKey = normalizeAliasPath(intent.relPath);
      const exactMatch = intent.relPath === relPath || targetKey === relKey;
      const subtreeMatch = isDirectory && targetKey.startsWith(`${relKey}/`);
      if (!exactMatch && !subtreeMatch && boundTask !== intent.taskId) continue;

      let active = activeByTask.get(intent.taskId);
      if (active === undefined) {
        active = this.evaluateWriteState(intent.taskId, intent).active;
        activeByTask.set(intent.taskId, active);
      }
      if (active) {
        return {
          locked: true,
          state: 'active_intent',
          lockSource: 'active_run',
          canClearStaleLock: false,
          lockingTaskId: intent.taskId,
          taskId: intent.taskId,
          reason: ACTIVE_WRITE_MESSAGE
        };
      }
      if (this.shouldArchiveStaleIntent(intent)) staleMatches.push(record);
    }

    for (const record of staleMatches) this.archiveIntentRecord(record);
    return { locked: false, state: 'none' };
  }

  /**
   * Explicit maintenance entry point. Stale journals are normally archived
   * automatically during inspection; this simply archives matching non-active
   * records without touching the user's note.
   */
  clearStalePublishLock(
    relPath: string,
    _bytes?: Buffer,
    _identity?: VaultFileIdentity,
    _absPath?: string
  ): void {
    relPath = relPath.replace(/\/+$/, '');
    if (relPath !== 'notes' && !relPath.startsWith('notes/')) return;
    let boundTask: string | null = null;
    try {
      boundTask = this.options.getBoundTaskId?.(relPath) ?? null;
    } catch {
      boundTask = null;
    }
    const relKey = normalizeAliasPath(relPath);
    const matching = this.readIntentRecords().records.filter((record) => {
      const targetKey = normalizeAliasPath(record.intent.relPath);
      return (
        record.intent.relPath === relPath ||
        targetKey === relKey ||
        boundTask === record.intent.taskId
      );
    });
    for (const record of matching) {
      const taskId = record.intent.taskId;
      const execute = (): void => {
        const fresh = this.readIntentRecords().records.find((entry) => entry.name === record.name);
        if (!fresh) return;
        if (this.isActivelyWriting(taskId, fresh.intent)) throw new Error(ACTIVE_WRITE_MESSAGE);
        this.archiveIntentRecord(fresh);
      };
      if (this.options.withTaskLock) this.options.withTaskLock(taskId, execute);
      else execute();
    }
  }

  private readTaskStatus(taskId: string): { status: string | null; unknown: boolean } {
    try {
      const raw = this.options.getTaskStatus(taskId);
      if (typeof raw !== 'string' || !raw) return { status: null, unknown: false };
      return { status: raw, unknown: false };
    } catch {
      return { status: null, unknown: true };
    }
  }

  private isActivelyWriting(taskId: string, intent: VaultPublishIntent): boolean {
    return this.evaluateWriteState(taskId, intent).active;
  }

  private evaluateWriteState(taskId: string, intent: VaultPublishIntent): IntentWriteState {
    const task = this.readTaskStatus(taskId);
    // 任务不存在 / 已删除：绝不锁定用户文件（即使外部状态回调异常）。
    if (!task.unknown && task.status === null) {
      return {
        active: false,
        liveProbeDecided: false,
        status: task.status,
        statusUnknown: task.unknown
      };
    }

    const liveRunProbe = this.options.hasActiveRun;
    let activeRun = false;
    let liveRunDecided = false;
    if (typeof liveRunProbe === 'function') {
      try {
        const result = liveRunProbe.call(this.options, taskId, intent);
        if (result === false) {
          activeRun = false;
          liveRunDecided = true;
        } else if (result === true) {
          activeRun = true;
          liveRunDecided = true;
        }
      } catch {
        liveRunDecided = false;
      }
    }
    if (activeRun) {
      return {
        active: true,
        liveProbeDecided: true,
        status: task.status,
        statusUnknown: task.unknown
      };
    }
    // A live probe that explicitly says "not writing" is authoritative: a
    // fresh residual intent plus a queued/preparing task label must not lock
    // the note for five minutes. Status TTL remains only for callers without
    // an injected live probe.
    if (liveRunDecided) {
      return {
        active: false,
        liveProbeDecided: true,
        status: task.status,
        statusUnknown: task.unknown
      };
    }

    return {
      active: Boolean(
        task.status && ACTIVE_WRITING_STATUSES.has(task.status) && !this.isIntentExpired(intent)
      ),
      liveProbeDecided: false,
      status: task.status,
      statusUnknown: task.unknown
    };
  }

  private isIntentExpired(intent: VaultPublishIntent): boolean {
    const stamp = intent.updatedAt || intent.createdAt;
    const parsed = stamp ? Date.parse(stamp) : Number.NaN;
    if (!Number.isFinite(parsed)) return true;
    return this.nowMs() - parsed > this.intentTtlMs();
  }

  private shouldArchiveStaleIntent(intent: VaultPublishIntent): boolean {
    const state = this.evaluateWriteState(intent.taskId, intent);
    if (state.statusUnknown) return this.isIntentExpired(intent);
    if (state.status === null) return true;
    if (TERMINAL_STALE_STATUSES.has(state.status)) return true;
    // The exact five-minute false lock: a live probe says no writer, yet the
    // task label still says queued/preparing. Archive it now.
    if (state.liveProbeDecided && ACTIVE_WRITING_STATUSES.has(state.status)) return true;
    return this.isIntentExpired(intent);
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private intentTtlMs(): number {
    return this.options.intentTtlMs ?? DEFAULT_INTENT_TTL_MS;
  }

  private archiveIntentRecord(record: IntentRecord): void {
    try {
      const currentStat = fs.lstatSync(record.path, { bigint: true });
      if (
        !currentStat.isFile() ||
        currentStat.dev !== record.stat.dev ||
        currentStat.ino !== record.stat.ino ||
        currentStat.size !== record.stat.size ||
        currentStat.mtimeNs !== record.stat.mtimeNs
      )
        return;
      if (fs.readFileSync(record.path, 'utf8') !== record.raw) return;
      this.moveToArchive(record.path);
    } catch {
      // Best effort: a vanished or concurrently rewritten journal must never block the user.
    }
  }

  private archiveExpiredCorruptRecords(records: CorruptIntentRecord[]): void {
    const cutoff = this.nowMs() - this.intentTtlMs();
    for (const record of records) {
      try {
        if (Number(record.stat.mtimeMs) > cutoff) continue;
        const current = fs.lstatSync(record.path, { bigint: true });
        if (
          current.dev !== record.stat.dev ||
          current.ino !== record.stat.ino ||
          current.size !== record.stat.size ||
          current.mtimeNs !== record.stat.mtimeNs
        )
          continue;
        this.moveToArchive(record.path);
      } catch {
        // ignore unreadable/vanished corrupt journal
      }
    }
  }

  private moveToArchive(filePath: string): void {
    const archive = path.join(this.options.draftsDir, 'publish-intents-archive');
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    fs.renameSync(
      filePath,
      path.join(archive, `${path.basename(filePath)}-${crypto.randomBytes(12).toString('hex')}`)
    );
  }

  private readIntentRecords(): {
    records: IntentRecord[];
    corrupt: CorruptIntentRecord[];
  } {
    const dir = path.join(this.options.draftsDir, 'publish-intents');
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return { records: [], corrupt: [] };
    }
    const records: IntentRecord[] = [];
    const corrupt: CorruptIntentRecord[] = [];
    for (const name of entries.filter((entry) => entry.endsWith('.json'))) {
      const filePath = path.join(dir, name);
      try {
        const stat = fs.lstatSync(filePath, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink()) {
          corrupt.push({ name, path: filePath, stat });
          continue;
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw) as {
          taskId?: unknown;
          proof?: unknown;
          receipt?: unknown;
        };
        if (
          typeof parsed?.taskId !== 'string' ||
          !parsed.taskId ||
          path.basename(vaultPublishIntentPath(this.options.draftsDir, parsed.taskId)) !== name
        ) {
          corrupt.push({ name, path: filePath, stat });
          continue;
        }
        const intent = readVaultPublishIntent(this.options.draftsDir, parsed.taskId);
        if (
          !intent ||
          intent.relPath.includes('\\') ||
          intent.relPath.split('/').some((part) => !part || part.startsWith('.'))
        ) {
          corrupt.push({ name, path: filePath, stat });
          continue;
        }
        if (parsed.proof !== undefined && !intent.proof) {
          corrupt.push({ name, path: filePath, stat });
          continue;
        }
        if (parsed.receipt !== undefined && !intent.receipt) {
          corrupt.push({ name, path: filePath, stat });
          continue;
        }
        records.push({ name, path: filePath, raw, stat, intent });
      } catch {
        try {
          const stat = fs.lstatSync(filePath, { bigint: true });
          corrupt.push({ name, path: filePath, stat });
        } catch {
          // vanished or unreadable; ignore
        }
      }
    }
    return { records, corrupt };
  }
}
