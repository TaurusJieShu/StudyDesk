import fs from 'node:fs';
import crypto from 'node:crypto';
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
  hasPendingRun(taskId: string, intent?: VaultPublishIntent): boolean;
  hasActiveRun?(taskId: string, intent?: VaultPublishIntent): boolean;
  getBoundTaskId?(relPath: string): string | null;
  /** Serializes stale-lock cleanup with pipeline/draft/ASR operations for the same task. */
  withTaskLock?<T>(taskId: string, fn: () => T): T;
}

const KNOWN_TASK_STATUSES = new Set([
  'draft',
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
]);
const BUSY_TASK_STATUSES = new Set(['queued', 'preparing']);

function normalizeAliasPath(relPath: string): string {
  return relPath
    .split('/')
    .map((part) => part.normalize('NFC').toLowerCase())
    .join('/');
}

function sameIdentity(left: VaultFileIdentity, right: VaultFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

/** Re-read the journal on every inspection so a newly reserved target is protected. */
export class VaultPublishLock implements VaultProtectionPort {
  constructor(private readonly options: VaultPublishLockOptions) {}

  inspectReservedTarget(relPath: string, subtree = true): VaultProtectionState {
    return this.inspectPathProtection(relPath, subtree, true);
  }

  /** All currently reserved publish targets; corrupt journals fail closed by throwing. */
  listReservedTargets(): string[] {
    return this.readIntentRecords().map((record) => record.intent.relPath);
  }

  private readIntentRecords(): Array<{ name: string; intent: VaultPublishIntent }> {
    const dir = path.join(this.options.draftsDir, 'publish-intents');
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: Array<{ name: string; intent: VaultPublishIntent }> = [];
    for (const name of entries.filter((entry) => entry.endsWith('.json'))) {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as {
        taskId?: unknown;
        proof?: unknown;
        receipt?: unknown;
      };
      if (
        typeof raw?.taskId !== 'string' ||
        !raw.taskId ||
        path.basename(vaultPublishIntentPath(this.options.draftsDir, raw.taskId)) !== name
      )
        throw new Error('发布意图文件名校验失败');
      const intent = readVaultPublishIntent(this.options.draftsDir, raw.taskId);
      if (
        !intent ||
        intent.relPath.includes('\\') ||
        intent.relPath.split('/').some((part) => !part || part.startsWith('.'))
      )
        throw new Error('发布意图内容校验失败');
      if (raw.proof !== undefined && !intent.proof) throw new Error('发布凭证损坏');
      if (raw.receipt !== undefined && !intent.receipt) throw new Error('发布回执损坏');
      records.push({ name, intent });
    }
    return records;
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
    let records: Array<{ name: string; intent: VaultPublishIntent }>;
    try {
      records = this.readIntentRecords();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { locked: false, state: 'none' };
      return { locked: true, state: 'corrupt_intent', reason: '发布意图损坏，需先恢复或检查' };
    }
    let boundTask: string | null = null;
    if (!exactTarget) {
      try {
        boundTask = this.options.getBoundTaskId?.(relPath) ?? null;
      } catch {
        return { locked: true, state: 'pending_run', reason: '无法确认笔记任务绑定' };
      }
    }
    const relKey = normalizeAliasPath(relPath);
    for (const { intent } of records) {
      const taskId = intent.taskId as string;
      const target = intent.relPath as string;
      const targetKey = normalizeAliasPath(target);
      const exactMatch = target === relPath || targetKey === relKey;
      const subtreeMatch = isDirectory && targetKey.startsWith(`${relKey}/`);
      if (!exactMatch && !subtreeMatch && boundTask !== taskId) continue;
      try {
        const taskStatus = this.options.getTaskStatus(taskId);
        if (taskStatus == null || !KNOWN_TASK_STATUSES.has(String(taskStatus))) {
          return {
            locked: true,
            state: 'pending_run',
            lockSource: 'unknown',
            canClearStaleLock: false,
            lockingTaskId: taskId,
            taskId,
            reason: '无法确认关联任务状态，已按 fail-closed 保留锁定'
          };
        }
        const pending = this.options.hasPendingRun(taskId, intent);
        const active = this.options.hasActiveRun
          ? this.options.hasActiveRun(taskId, intent)
          : pending;
        if (String(taskStatus) === 'distilled' && !pending && !active) continue;
        const busyTask = BUSY_TASK_STATUSES.has(String(taskStatus));
        const blocking = Boolean(pending || active || busyTask);
        const hasCredential = Boolean(intent.receipt?.fileHash || intent.proof?.fileHash);
        return {
          locked: true,
          state: pending ? 'pending_run' : 'active_intent',
          lockSource: blocking ? 'unknown' : 'stale_intent',
          canClearStaleLock: !blocking && hasCredential,
          lockingTaskId: taskId,
          remediationHint: blocking
            ? '请先检查关联任务的运行或恢复状态，也可另存副本。'
            : intent.receipt?.fileHash || intent.proof?.fileHash
              ? '可另存副本，或在核对笔记后解除过期锁定。'
              : '可另存副本；原记录缺少完整性凭证，请检查发布恢复状态。',
          taskId,
          reason: pending ? '关联任务正在运行或仍有待恢复的流水线' : '存在未清理的发布意图'
        };
      } catch {
        return {
          locked: true,
          state: 'pending_run',
          lockSource: 'unknown',
          canClearStaleLock: false,
          lockingTaskId: taskId,
          taskId,
          reason: '无法确认发布任务状态'
        };
      }
    }
    return { locked: false, state: 'none' };
  }

  /**
   * Archive only an unchanged, identity-verified target; never alter the
   * Markdown file. All checks and the archive rename run inside the task mutex.
   */
  clearStalePublishLock(
    relPath: string,
    bytes: Buffer,
    identity?: VaultFileIdentity,
    absPath?: string
  ): void {
    const initial = this.inspectPathProtection(relPath);
    if (
      !initial.locked ||
      initial.lockSource !== 'stale_intent' ||
      !initial.taskId ||
      !initial.canClearStaleLock
    )
      throw new Error('无法确认锁定已过期，不能解除');
    const taskId = initial.taskId;
    const execute = (): void => {
      const state = this.inspectPathProtection(relPath);
      if (
        !state.locked ||
        state.lockSource !== 'stale_intent' ||
        state.taskId !== taskId ||
        !state.canClearStaleLock
      )
        throw new Error('锁定状态已变化，无法确认可以解除');
      const taskStatus = this.options.getTaskStatus(taskId);
      if (taskStatus == null || !KNOWN_TASK_STATUSES.has(String(taskStatus)))
        throw new Error('关联任务状态未知，拒绝解除锁定');
      const source = vaultPublishIntentPath(this.options.draftsDir, taskId);
      const rawBefore = fs.readFileSync(source, 'utf8');
      const statBefore = fs.lstatSync(source, { bigint: true });
      let rawParsed: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawBefore) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('invalid');
        rawParsed = parsed as Record<string, unknown>;
      } catch {
        throw new Error('发布意图 JSON 损坏，拒绝解除锁定');
      }
      const intent = readVaultPublishIntent(this.options.draftsDir, taskId);
      if (!intent || intent.taskId !== taskId || intent.relPath !== relPath)
        throw new Error('发布意图与目标不一致，拒绝解除锁定');
      if (rawParsed.proof !== undefined && !intent.proof)
        throw new Error('发布凭证损坏，拒绝解除锁定');
      if (rawParsed.receipt !== undefined && !intent.receipt)
        throw new Error('发布回执损坏，拒绝解除锁定');
      if (this.options.getBoundTaskId) {
        const bound = this.options.getBoundTaskId(relPath);
        if (bound && bound !== taskId)
          throw new Error('笔记绑定的任务与发布意图不一致，拒绝解除锁定');
      }
      let currentBytes = bytes;
      let currentIdentity = identity;
      if (absPath) {
        const pathStat = fs.lstatSync(absPath, { bigint: true });
        if (pathStat.isSymbolicLink() || !pathStat.isFile())
          throw new Error('目标笔记不是普通文件，拒绝解除锁定');
        const liveIdentity: VaultFileIdentity = {
          dev: pathStat.dev.toString(),
          ino: pathStat.ino.toString(),
          birthtimeNs: pathStat.birthtimeNs.toString()
        };
        if (identity && !sameIdentity(identity, liveIdentity))
          throw new Error('目标笔记文件身份在解锁前发生变化');
        const fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const fdStat = fs.fstatSync(fd, { bigint: true });
          if (!fdStat.isFile()) throw new Error('目标笔记不是普通文件');
          if (
            fdStat.dev !== pathStat.dev ||
            fdStat.ino !== pathStat.ino ||
            fdStat.birthtimeNs !== pathStat.birthtimeNs
          )
            throw new Error('目标笔记文件身份在解锁前发生变化');
          currentBytes = fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        currentIdentity = liveIdentity;
      }
      const actualHash = crypto.createHash('sha256').update(currentBytes).digest('hex');
      const { proof, receipt } = intent;
      if (!proof && !receipt) throw new Error('缺少可核验的发布凭证或回执，拒绝解除锁定');
      if (proof) {
        if (!currentIdentity) throw new Error('缺少目标文件身份，无法核验独占写入凭证');
        if (!sameIdentity(currentIdentity, proof))
          throw new Error('目标笔记文件身份与发布凭证不一致，拒绝解除锁定');
        if (proof.fileHash !== actualHash)
          throw new Error('目标笔记内容与发布凭证不一致，拒绝解除锁定');
      }
      if (receipt) {
        if (receipt.relPath !== relPath) throw new Error('发布回执目标不一致，拒绝解除锁定');
        if (receipt.draftHash !== intent.draftHash)
          throw new Error('发布回执与意图草稿版本不一致，拒绝解除锁定');
        if (receipt.fileHash !== actualHash)
          throw new Error('目标笔记内容与发布回执不一致，拒绝解除锁定');
        if (proof && proof.fileHash !== receipt.fileHash)
          throw new Error('发布凭证与回执哈希不一致，拒绝解除锁定');
      }
      const rawAfter = fs.readFileSync(source, 'utf8');
      const statAfter = fs.lstatSync(source, { bigint: true });
      if (
        rawAfter !== rawBefore ||
        statAfter.dev !== statBefore.dev ||
        statAfter.ino !== statBefore.ino ||
        statAfter.size !== statBefore.size ||
        statAfter.mtimeNs !== statBefore.mtimeNs
      )
        throw new Error('发布意图在解锁校验期间发生变化');
      if (absPath && currentIdentity) {
        const finalStat = fs.lstatSync(absPath, { bigint: true });
        if (
          finalStat.isSymbolicLink() ||
          !finalStat.isFile() ||
          !sameIdentity(currentIdentity, {
            dev: finalStat.dev.toString(),
            ino: finalStat.ino.toString(),
            birthtimeNs: finalStat.birthtimeNs.toString()
          })
        )
          throw new Error('目标笔记在归档前发生变化');
      }
      if (
        (this.options.hasActiveRun ? this.options.hasActiveRun(taskId, intent) : false) ||
        this.options.hasPendingRun(taskId, intent)
      )
        throw new Error('任务正在运行或等待恢复，拒绝解除锁定');

      // Astra #06 P1-08: re-verify target content hash and intent identity
      // immediately before archiving so a same-inode rewrite (or a changed
      // intent/proof/receipt during the checks above) can never slip through.
      const recheckedRaw = fs.readFileSync(source, 'utf8');
      const recheckedStat = fs.lstatSync(source, { bigint: true });
      if (
        recheckedRaw !== rawBefore ||
        recheckedStat.dev !== statBefore.dev ||
        recheckedStat.ino !== statBefore.ino ||
        recheckedStat.size !== statBefore.size ||
        recheckedStat.mtimeNs !== statBefore.mtimeNs
      )
        throw new Error('发布意图在归档前发生变化');
      const recheckedIntent = readVaultPublishIntent(this.options.draftsDir, taskId);
      if (
        !recheckedIntent ||
        recheckedIntent.taskId !== taskId ||
        recheckedIntent.relPath !== relPath
      )
        throw new Error('发布意图身份在归档前发生变化，拒绝解除锁定');
      const recheckedProof = recheckedIntent.proof;
      const recheckedReceipt = recheckedIntent.receipt;
      if (!recheckedProof && !recheckedReceipt)
        throw new Error('缺少可核验的发布凭证或回执，拒绝解除锁定');
      if (recheckedProof) {
        if (!currentIdentity || !sameIdentity(currentIdentity, recheckedProof))
          throw new Error('目标笔记文件身份与发布凭证不一致，拒绝解除锁定');
        if (recheckedProof.fileHash !== actualHash)
          throw new Error('目标笔记内容与发布凭证不一致，拒绝解除锁定');
      }
      if (recheckedReceipt) {
        if (recheckedReceipt.relPath !== relPath)
          throw new Error('发布回执目标不一致，拒绝解除锁定');
        if (recheckedReceipt.draftHash !== recheckedIntent.draftHash)
          throw new Error('发布回执与意图草稿版本不一致，拒绝解除锁定');
        if (recheckedReceipt.fileHash !== actualHash)
          throw new Error('目标笔记内容与发布回执不一致，拒绝解除锁定');
        if (recheckedProof && recheckedProof.fileHash !== recheckedReceipt.fileHash)
          throw new Error('发布凭证与回执哈希不一致，拒绝解除锁定');
      }
      if (absPath) {
        const liveStat = fs.lstatSync(absPath, { bigint: true });
        if (liveStat.isSymbolicLink() || !liveStat.isFile())
          throw new Error('目标笔记不是普通文件，拒绝解除锁定');
        const liveIdentity: VaultFileIdentity = {
          dev: liveStat.dev.toString(),
          ino: liveStat.ino.toString(),
          birthtimeNs: liveStat.birthtimeNs.toString()
        };
        if (!currentIdentity || !sameIdentity(currentIdentity, liveIdentity))
          throw new Error('目标笔记在归档前发生变化');
        const fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        let finalHash = '';
        try {
          const fdStat = fs.fstatSync(fd, { bigint: true });
          if (!fdStat.isFile()) throw new Error('目标笔记不是普通文件，拒绝解除锁定');
          if (
            !sameIdentity(currentIdentity, {
              dev: fdStat.dev.toString(),
              ino: fdStat.ino.toString(),
              birthtimeNs: fdStat.birthtimeNs.toString()
            })
          )
            throw new Error('目标笔记在归档前发生变化');
          finalHash = crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
        } finally {
          fs.closeSync(fd);
        }
        if (finalHash !== actualHash) throw new Error('目标笔记内容在归档前发生变化，拒绝解除锁定');
        const postStat = fs.lstatSync(absPath, { bigint: true });
        if (
          postStat.isSymbolicLink() ||
          !postStat.isFile() ||
          !sameIdentity(currentIdentity, {
            dev: postStat.dev.toString(),
            ino: postStat.ino.toString(),
            birthtimeNs: postStat.birthtimeNs.toString()
          })
        )
          throw new Error('目标笔记在归档前发生变化');
      }
      const archive = path.join(this.options.draftsDir, 'publish-intents-archive');
      fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
      fs.renameSync(
        source,
        path.join(archive, `${path.basename(source)}-${crypto.randomBytes(12).toString('hex')}`)
      );
    };
    if (this.options.withTaskLock) this.options.withTaskLock(taskId, execute);
    else execute();
  }
}
