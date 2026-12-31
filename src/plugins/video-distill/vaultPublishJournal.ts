import crypto from 'node:crypto';
import { withWindowsRetrySync } from '../../shared/winPathCompat';
import fs from 'node:fs';
import path from 'node:path';
import {
  bindingMatchesTaskPack,
  hashVaultContent,
  matchesExclusiveNoteIdentity,
  noteBody,
  parseDistillNoteBindings,
  type ExclusiveNoteProof,
  type NotesVault
} from '../../entities/notes/notesVault';
import {
  listVerifiedDistillNotes,
  resolveVerifiedDistillNote
} from '../../entities/notes/distillNote';
import {
  checkDistillCompletion,
  evaluatePartialAsrRescue,
  formatPartialAsrRescueHint,
  type DistillTask
} from '../../shared/tasks';
import { draftHashForMarkdown, readPrivateDraftPointer } from './aiDraft';
import { StudyStore } from '../../entities/store/studyStore';
import { TaskStore } from '../../core/taskStore';
import { computeTaskMaterialVersion } from './materialVersion';

/**
 * The private intent records the synced staging inode before link(2). A final
 * file with that identity and the recorded bytes proves the exclusive link
 * happened, including when the process died before writing its receipt.
 */
export interface VaultPublishReceipt {
  relPath: string;
  fileHash: string;
  bodyHash: string;
  draftHash: string;
  packId: string | null;
  generationSeq: number;
  writtenAt: string;
}

export interface VaultPublishIntent {
  version: 1;
  taskId: string;
  packId: string | null;
  draftHash: string;
  generationSeq: number;
  relPath: string;
  createdAt: string;
  updatedAt: string;
  /** Persisted immediately after `link(2)` succeeds, before staging cleanup. */
  linkedAt?: string;
  receipt?: VaultPublishReceipt;
  proof?: ExclusiveNoteProof;
  runId?: string;
  pipelineId?: string;
  source?: 'mcp';
  /** Private snapshot identity that produced this publish intent (when known). */
  draftId?: string;
  /** Content/material version hash captured when this publish intent was prepared. */
  materialVersion?: string;
  /** Publish-specific material fingerprint (independent of draft fingerprint formula changes). */
  publishMaterialVersion?: string;
}

export function vaultPublishJournalDir(draftsDir: string): string {
  return path.join(draftsDir, 'publish-intents');
}

function safeSegment(taskId: string): string {
  return (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function vaultPublishIntentPath(draftsDir: string, taskId: string): string {
  return path.join(vaultPublishJournalDir(draftsDir), `${safeSegment(taskId)}.json`);
}

function isHexHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isMaterialVersion(value: unknown): value is string {
  return isHexHash(value) || (typeof value === 'string' && /^frames-v2:[a-f0-9]{64}$/.test(value));
}

function isSafeRelPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('notes/') &&
    value.endsWith('.md') &&
    !value.split('/').some((part) => part === '..' || part === '.' || part === '')
  );
}

function atomicWritePrivateJson(target: string, value: unknown): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const temp = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    let fd: number | null = null;
    let owned: fs.BigIntStats | null = null;
    let acquired = false;
    try {
      try {
        fd = fs.openSync(temp, 'wx', 0o600);
        acquired = true;
        owned = fs.fstatSync(fd, { bigint: true });
      } catch (error) {
        // EEXIST means this name was never ours: pick a fresh random suffix
        // instead of deleting whatever file already occupies it.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
        throw error;
      }
      try {
        fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
        owned = fs.fstatSync(fd, { bigint: true });
      } finally {
        fs.closeSync(fd);
        fd = null;
      }
      const current = fs.lstatSync(temp, { bigint: true });
      if (
        !owned ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        current.dev !== owned.dev ||
        current.ino !== owned.ino ||
        current.size !== owned.size
      ) {
        throw new Error('发布意图临时文件身份在校验期间发生变化');
      }
      withWindowsRetrySync(() => fs.renameSync(temp, target));
      return;
    } catch (error) {
      try {
        if (acquired && owned) {
          const current = fs.lstatSync(temp, { bigint: true });
          if (
            current.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === owned.dev &&
            current.ino === owned.ino
          ) {
            fs.rmSync(temp, { force: true });
          }
        }
      } catch {
        // Best effort cleanup of only the identity we proved we created.
      }
      throw error;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // best effort close
        }
      }
    }
  }
  throw new Error(`无法创建发布意图临时文件：${target}`);
}

export function readVaultPublishIntent(
  draftsDir: string,
  taskId: string
): VaultPublishIntent | null {
  try {
    const target = vaultPublishIntentPath(draftsDir, taskId);
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as Partial<VaultPublishIntent>;
    if (parsed.version !== 1) return null;
    if (typeof parsed.taskId !== 'string' || parsed.taskId !== taskId) return null;
    if (!isHexHash(parsed.draftHash) || !isSafeRelPath(parsed.relPath)) return null;
    const packId =
      parsed.packId === null || typeof parsed.packId === 'string' ? parsed.packId : null;
    const generationSeq =
      typeof parsed.generationSeq === 'number' && Number.isFinite(parsed.generationSeq)
        ? parsed.generationSeq
        : 0;
    const intent: VaultPublishIntent = {
      version: 1,
      taskId: parsed.taskId,
      packId,
      draftHash: parsed.draftHash,
      generationSeq,
      relPath: parsed.relPath,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : ''
    };
    if (typeof parsed.linkedAt === 'string' && parsed.linkedAt) intent.linkedAt = parsed.linkedAt;
    if (typeof parsed.runId === 'string' && parsed.runId) intent.runId = parsed.runId;
    if (typeof parsed.pipelineId === 'string' && parsed.pipelineId)
      intent.pipelineId = parsed.pipelineId;
    if (typeof parsed.draftId === 'string' && isHexHash(parsed.draftId)) {
      intent.draftId = parsed.draftId;
    }
    if (parsed.source === 'mcp') intent.source = parsed.source;
    if (isMaterialVersion(parsed.materialVersion)) intent.materialVersion = parsed.materialVersion;
    if (isHexHash(parsed.publishMaterialVersion)) {
      intent.publishMaterialVersion = parsed.publishMaterialVersion;
    }
    const proof = parsed.proof;
    if (
      proof &&
      [proof.dev, proof.ino, proof.birthtimeNs].every(
        (value) => typeof value === 'string' && /^\d+$/.test(value)
      ) &&
      isHexHash(proof.fileHash) &&
      typeof proof.tempName === 'string' &&
      /^\.studydesk-tmp-\d+-[a-f0-9]{12}$/.test(proof.tempName)
    ) {
      intent.proof = proof;
    }
    const rawReceipt = (parsed as { receipt?: unknown }).receipt;
    if (rawReceipt && typeof rawReceipt === 'object') {
      const r = rawReceipt as Partial<VaultPublishReceipt>;
      if (
        r.relPath === intent.relPath &&
        isHexHash(r.fileHash) &&
        isHexHash(r.bodyHash) &&
        r.draftHash === intent.draftHash
      ) {
        intent.receipt = {
          relPath: intent.relPath,
          fileHash: r.fileHash,
          bodyHash: r.bodyHash,
          draftHash: intent.draftHash,
          packId,
          generationSeq,
          writtenAt: typeof r.writtenAt === 'string' ? r.writtenAt : ''
        };
      }
    }
    return intent;
  } catch {
    return null;
  }
}

export function writeVaultPublishIntent(
  draftsDir: string,
  input: Omit<VaultPublishIntent, 'version' | 'createdAt' | 'updatedAt'> & {
    createdAt?: string;
    vault?: NotesVault;
  }
): VaultPublishIntent {
  const now = new Date().toISOString();
  const previous = readVaultPublishIntent(draftsDir, input.taskId);
  const { vault, ...inputFields } = input;
  const intent: VaultPublishIntent = {
    version: 1,
    taskId: inputFields.taskId,
    packId: inputFields.packId,
    draftHash: inputFields.draftHash,
    generationSeq: inputFields.generationSeq,
    relPath: inputFields.relPath,
    createdAt: inputFields.createdAt || now,
    updatedAt: now,
    ...(inputFields.runId ? { runId: inputFields.runId } : {}),
    ...(inputFields.pipelineId ? { pipelineId: inputFields.pipelineId } : {}),
    ...(inputFields.source ? { source: inputFields.source } : {}),
    ...(inputFields.draftId
      ? { draftId: inputFields.draftId }
      : previous?.draftId
        ? { draftId: previous.draftId }
        : {}),
    ...(inputFields.materialVersion
      ? { materialVersion: inputFields.materialVersion }
      : previous?.materialVersion
        ? { materialVersion: previous.materialVersion }
        : {}),
    ...(inputFields.publishMaterialVersion
      ? { publishMaterialVersion: inputFields.publishMaterialVersion }
      : previous?.publishMaterialVersion
        ? { publishMaterialVersion: previous.publishMaterialVersion }
        : {})
  };
  if (previous?.receipt) {
    if (
      previous.packId === intent.packId &&
      previous.draftHash === intent.draftHash &&
      previous.relPath === intent.relPath &&
      previous.generationSeq === intent.generationSeq
    ) {
      return previous;
    }
    throw new Error('已有 Vault 提交回执，拒绝替换');
  }
  const sameWriteIdentity = Boolean(
    previous &&
    !previous.proof &&
    !previous.linkedAt &&
    previous.packId === intent.packId &&
    previous.draftHash === intent.draftHash &&
    previous.generationSeq === intent.generationSeq &&
    previous.relPath === intent.relPath &&
    previous.runId === intent.runId &&
    previous.pipelineId === intent.pipelineId &&
    previous.source === intent.source &&
    previous.draftId === intent.draftId &&
    previous.materialVersion === intent.materialVersion &&
    previous.publishMaterialVersion === intent.publishMaterialVersion
  );
  if (sameWriteIdentity && previous) {
    return previous;
  }
  // Never discard a linked staging proof (and its link/receipt recovery state).
  if (previous?.proof && !previous.receipt) {
    const provablyNeverLinked =
      !previous.linkedAt && Boolean(vault) && stagingLinkState(vault!, previous) === 'not_linked';
    if (!provablyNeverLinked) {
      throw new Error('已有待恢复的 Vault 独占写入凭证，拒绝替换提交意图');
    }
    if (vault) cleanupStaging(vault, previous);
  }
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, input.taskId), intent);
  return intent;
}

/** Restores a previously validated intent verbatim (used to undo a raced attempt). */
export function restoreVaultPublishIntent(draftsDir: string, intent: VaultPublishIntent): void {
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, intent.taskId), intent);
}

export function recordExclusiveNoteProof(
  draftsDir: string,
  intent: VaultPublishIntent,
  proof: ExclusiveNoteProof,
  vault?: NotesVault
): void {
  const current = readVaultPublishIntent(draftsDir, intent.taskId);
  if (current?.receipt || intent.receipt) throw new Error('已有 Vault 提交回执，拒绝替换');
  if (current?.proof && !matchesExclusiveNoteProof(current.proof, proof)) {
    const provablyNeverLinked =
      !current.linkedAt && Boolean(vault) && stagingLinkState(vault!, current) === 'not_linked';
    if (!provablyNeverLinked) {
      throw new Error('已有不同的 Vault 独占写入凭证，拒绝覆盖');
    }
    if (vault) cleanupStaging(vault, current);
  }
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, intent.taskId), {
    ...(current ?? intent),
    proof,
    ...(intent.materialVersion ? { materialVersion: intent.materialVersion } : {}),
    ...(intent.publishMaterialVersion
      ? { publishMaterialVersion: intent.publishMaterialVersion }
      : {}),
    ...(intent.draftId ? { draftId: intent.draftId } : {}),
    updatedAt: new Date().toISOString()
  });
}

function matchesExclusiveNoteProof(left: ExclusiveNoteProof, right: ExclusiveNoteProof): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.birthtimeNs === right.birthtimeNs &&
    left.fileHash === right.fileHash &&
    left.tempName === right.tempName
  );
}

/**
 * Persisted after `link(2)` returns and before the staging name is removed.
 * Its presence proves the exclusive link happened even if the process dies
 * before writing the final receipt.
 */
export function recordExclusiveNoteLinked(
  draftsDir: string,
  intent: VaultPublishIntent,
  proof: ExclusiveNoteProof
): void {
  const current = readVaultPublishIntent(draftsDir, intent.taskId);
  if (!current || current.receipt) return;
  if (!current.proof || !matchesExclusiveNoteProof(current.proof, proof)) {
    throw new Error('Vault 独占创建凭证与提交意图不一致');
  }
  if (current.linkedAt) return;
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, current.taskId), {
    ...current,
    proof,
    linkedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
}

function persistLinkedAtMarker(draftsDir: string, intent: VaultPublishIntent): void {
  const current = readVaultPublishIntent(draftsDir, intent.taskId);
  if (!current || current.linkedAt || current.receipt || !current.proof) return;
  if (
    current.proof.ino !== intent.proof?.ino ||
    current.proof.dev !== intent.proof?.dev ||
    current.proof.birthtimeNs !== intent.proof?.birthtimeNs
  ) {
    return;
  }
  const now = new Date().toISOString();
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, intent.taskId), {
    ...current,
    linkedAt: now,
    updatedAt: now
  });
}

function stagingLinkState(
  vault: NotesVault,
  intent: VaultPublishIntent
): 'linked' | 'not_linked' | 'unknown' {
  if (!intent.proof) return 'not_linked';
  try {
    const temp = path.join(
      path.dirname(vault.validateNoteRelPath(intent.relPath)),
      intent.proof.tempName
    );
    const st = fs.lstatSync(temp, { bigint: true });
    if (!matchesExclusiveNoteIdentity(st, intent.proof)) return 'unknown';
    // link(2) increments nlink and advances ctime without touching mtime/birthtime.
    // Because staging is retained until the receipt is durable, ctime > mtime
    // proves link(2) already ran even if the target was deleted or moved.
    return st.nlink > 1n || st.ctimeNs > st.mtimeNs ? 'linked' : 'not_linked';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    // Linked writes persist `linkedAt` immediately after linkSync and keep their
    // staging name until the receipt is durable. A missing staging name without
    // `linkedAt` is therefore an unlinked intent whose staging was cleaned up.
    return 'not_linked';
  }
}

function cleanupStaging(vault: NotesVault, intent: VaultPublishIntent): void {
  const { proof } = intent;
  if (!proof) return;
  try {
    const temp = path.join(path.dirname(vault.validateNoteRelPath(intent.relPath)), proof.tempName);
    if (matchesExclusiveNoteIdentity(fs.lstatSync(temp, { bigint: true }), proof)) {
      fs.unlinkSync(temp);
    }
  } catch {
    // The writer normally removes the staging name itself.
  }
}

function cleanupInterruptedStaging(vault: NotesVault, intent: VaultPublishIntent): void {
  if (!intent.proof || intent.receipt || intent.linkedAt) return;
  if (stagingLinkState(vault, intent) !== 'not_linked') return;
  const pid = Number(intent.proof.tempName.split('-')[2]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') cleanupStaging(vault, intent);
  }
}

export function writeVaultPublishReceipt(
  vault: NotesVault,
  draftsDir: string,
  relPath: string,
  taskId: string,
  options?: {
    livePackId?: string | null;
    task?: DistillTask | null;
    getMaterialVersion?: (task: DistillTask) => string | null;
  }
): VaultPublishReceipt {
  const intent = readVaultPublishIntent(draftsDir, taskId);
  if (!intent || intent.relPath !== relPath) throw new Error('缺少匹配的 Vault 提交意图');
  const inspection = inspectVaultPublishRecovery({
    vault,
    draftsDir,
    taskId,
    livePackId: options && 'livePackId' in options ? (options.livePackId ?? null) : intent.packId,
    taskStatus: options?.task?.status ?? '',
    task: options?.task,
    getMaterialVersion: options?.getMaterialVersion
  });
  if (inspection.state !== 'recoverable' || !intent.proof) {
    throw new Error(
      inspection.state === 'conflict' ? inspection.reason : '无法证实 Vault 独占创建'
    );
  }
  const effectiveIntent = inspection.intent;
  if (effectiveIntent.receipt) {
    cleanupStaging(vault, effectiveIntent);
    return effectiveIntent.receipt;
  }
  const receipt: VaultPublishReceipt = {
    relPath,
    fileHash: effectiveIntent.proof!.fileHash,
    bodyHash: effectiveIntent.draftHash,
    draftHash: effectiveIntent.draftHash,
    packId: effectiveIntent.packId,
    generationSeq: effectiveIntent.generationSeq,
    writtenAt: new Date().toISOString()
  };
  atomicWritePrivateJson(vaultPublishIntentPath(draftsDir, taskId), {
    ...effectiveIntent,
    linkedAt: effectiveIntent.linkedAt ?? new Date().toISOString(),
    updatedAt: receipt.writtenAt,
    receipt
  });
  cleanupStaging(vault, effectiveIntent);
  return receipt;
}

export function clearVaultPublishIntent(
  draftsDir: string,
  taskId: string,
  onlyIfRelPath?: string,
  vault?: NotesVault
): void {
  try {
    const existing = readVaultPublishIntent(draftsDir, taskId);
    if (onlyIfRelPath) {
      if (existing && existing.relPath !== onlyIfRelPath) return;
    }
    if (existing?.receipt && vault) {
      cleanupStaging(vault, existing);
    }
    fs.rmSync(vaultPublishIntentPath(draftsDir, taskId), { force: true });
  } catch {
    // A stale journal entry is harmless: recovery always re-verifies on-disk bytes.
  }
}

export type PipelinePublishRecoveryInspection =
  | { state: 'none' }
  | { state: 'missing_file' }
  | {
      state: 'recoverable';
      relPath: string;
      draftHash: string;
      generationSeq: number;
      runId?: string;
      pipelineId?: string;
    }
  | { state: 'conflict'; reason: string; relPath?: string; needsReview?: boolean };

/**
 * Shared engine hooks used by the pipeline orchestrator. All checks read live
 * files from disk and compare frontmatter + body hash + receipt file hash.
 */
/**
 * Shared engine hooks used by the pipeline orchestrator. All checks read live
 * files from disk and compare frontmatter + body hash + receipt file hash.
 */
export function createVaultPublishRecoveryHooks(input: {
  draftsDir: string;
  vault: NotesVault;
  getTask?: (taskId: string) => DistillTask | null;
  getMaterialVersion?: (task: DistillTask) => string | null;
}): {
  preparePublishIntent: (intent: {
    taskId: string;
    packId: string | null;
    draftHash: string;
    relPath: string;
    generationSeq?: number;
    runId?: string;
    pipelineId?: string;
    materialVersion?: string;
    publishMaterialVersion?: string;
    draftId?: string;
  }) => void;
  recordPublishReceipt: (receipt: {
    taskId: string;
    packId: string | null;
    draftHash: string;
    relPath: string;
    generationSeq?: number;
  }) => void;
  clearPublishIntent: (taskId: string) => void;
  inspectPublishRecovery: (target: {
    taskId: string;
    packId: string | null;
  }) => PipelinePublishRecoveryInspection;
} {
  const { draftsDir, vault } = input;
  return {
    preparePublishIntent: (intent) => {
      const existing = readVaultPublishIntent(draftsDir, intent.taskId);
      const pointer = readPrivateDraftPointer(draftsDir, intent.taskId);
      const materialVersion =
        intent.materialVersion ??
        (pointer && pointer.draftHash === intent.draftHash ? pointer.materialVersion : undefined) ??
        existing?.materialVersion;
      const draftId =
        intent.draftId ??
        (pointer && pointer.draftHash === intent.draftHash ? pointer.draftId : undefined) ??
        existing?.draftId;
      const publishMaterialVersion =
        intent.publishMaterialVersion ??
        computePublishMaterialVersionForTask(draftsDir, intent.taskId) ??
        existing?.publishMaterialVersion;
      writeVaultPublishIntent(draftsDir, {
        taskId: intent.taskId,
        packId: intent.packId,
        draftHash: intent.draftHash,
        generationSeq: intent.generationSeq ?? 0,
        relPath: intent.relPath,
        runId: intent.runId,
        pipelineId: intent.pipelineId,
        draftId,
        materialVersion,
        publishMaterialVersion,
        vault
      });
    },
    recordPublishReceipt: (receipt) => {
      if (
        receipt.generationSeq !== undefined &&
        readVaultPublishIntent(draftsDir, receipt.taskId)?.generationSeq !== receipt.generationSeq
      ) {
        throw new Error('Vault 提交意图的草稿代次已变化，无法保存回执');
      }
      writeVaultPublishReceipt(vault, draftsDir, receipt.relPath, receipt.taskId, {
        task: input.getTask ? input.getTask(receipt.taskId) : undefined,
        livePackId: receipt.packId,
        getMaterialVersion: input.getMaterialVersion
      });
    },
    clearPublishIntent: (taskId) => {
      clearVaultPublishIntent(draftsDir, taskId, undefined, vault);
    },
    inspectPublishRecovery: (target) => {
      const task = input.getTask ? input.getTask(target.taskId) : null;
      const inspection = inspectVaultPublishRecovery({
        draftsDir,
        vault,
        taskId: target.taskId,
        livePackId: target.packId,
        taskStatus: task?.status ?? '',
        task,
        getMaterialVersion: input.getMaterialVersion
      });
      if (inspection.state === 'none') return { state: 'none' };
      if (inspection.state === 'no_file') return { state: 'missing_file' };
      if (inspection.state === 'conflict') {
        return {
          state: 'conflict',
          reason: inspection.reason,
          ...(inspection.relPath ? { relPath: inspection.relPath } : {}),
          ...(inspection.materialUpdated ? { needsReview: true } : {})
        };
      }
      return {
        state: 'recoverable',
        relPath: inspection.relPath,
        draftHash: inspection.draftHash,
        generationSeq: inspection.intent.generationSeq,
        runId: inspection.intent.runId,
        pipelineId: inspection.intent.pipelineId
      };
    }
  };
}

export type VaultPublishRecoveryInspection =
  | { state: 'none' }
  | {
      state: 'no_file';
      intent: VaultPublishIntent;
    }
  | {
      state: 'recoverable';
      relPath: string;
      draftHash: string;
      intent: VaultPublishIntent;
    }
  | {
      state: 'conflict';
      relPath?: string;
      reason: string;
      intent: VaultPublishIntent;
      materialUpdated?: boolean;
    };

/** Resolve the live material fingerprint for a task without mutating SQLite. */
function readStandaloneMaterialVersion(draftsDir: string, taskId: string): string | null {
  const storeRoot = path.resolve(path.dirname(draftsDir));
  const dbPath = path.join(storeRoot, 'studydesk.db');
  if (!fs.existsSync(dbPath)) return null;
  let study: StudyStore | null = null;
  let tasks: TaskStore | null = null;
  try {
    const studyStore = new StudyStore(storeRoot, { readOnly: true });
    const taskStore = new TaskStore({ dbPath, readOnly: true });
    study = studyStore;
    tasks = taskStore;
    const liveTask = taskStore.getTask(taskId);
    if (!liveTask) return null;
    return computeTaskMaterialVersion(studyStore, taskStore, liveTask);
  } catch {
    return null;
  } finally {
    tasks?.close();
    study?.close();
  }
}

function computePublishMaterialVersionForTask(
  draftsDir: string,
  taskId: string
): string | undefined {
  return readStandaloneMaterialVersion(draftsDir, taskId) ?? undefined;
}

export function computeStandalonePublishMaterialVersion(
  draftsDir: string,
  taskId: string
): string | undefined {
  return computePublishMaterialVersionForTask(draftsDir, taskId);
}
/**
 * Strictly verifies a persisted intent (+ optional receipt) against what is
 * actually on disk right now for this exact task. Never trusts memory state.
 */
function checkPublishMaterialChanged(
  draftsDir: string,
  taskId: string,
  intent: VaultPublishIntent,
  task?: DistillTask | null,
  getMaterialVersion?: (task: DistillTask) => string | null
): boolean {
  const FRAME_PREFIX = 'frames-v2:';
  // 1. If an independent publish fingerprint was persisted, prefer the caller's
  //    live frame-bound material hook (avoids opening extra SQLite connections
  //    and works with in-memory or custom DB paths), falling back to standalone
  //    read-only SQLite inspection.
  if (intent.publishMaterialVersion) {
    if (getMaterialVersion) {
      const liveTask = task ?? getLiveTask(draftsDir, taskId);
      if (liveTask) {
        try {
          const liveVersion = getMaterialVersion(liveTask);
          if (liveVersion) {
            const normalized = liveVersion.startsWith(FRAME_PREFIX)
              ? liveVersion.slice(FRAME_PREFIX.length)
              : liveVersion;
            if (isHexHash(normalized)) {
              return normalized !== intent.publishMaterialVersion;
            }
          }
        } catch {
          // Fall through to standalone SQLite verification.
        }
      }
    }
    const currentStandalone = readStandaloneMaterialVersion(draftsDir, taskId);
    if (currentStandalone !== null) {
      return currentStandalone !== intent.publishMaterialVersion;
    }
    // Fail closed when the task database exists on disk yet live material
    // verification failed; never silently treat an unreadable store as unchanged.
    const dbPath = path.join(path.resolve(path.dirname(draftsDir)), 'studydesk.db');
    if (fs.existsSync(dbPath)) {
      return true;
    }
  }
  // 2. Legacy intents without publishMaterialVersion: fall back to the live
  //    service material hook (when supplied), else compare the draft pointer.
  if (!intent.publishMaterialVersion && intent.materialVersion && getMaterialVersion) {
    const liveTask = task ?? getLiveTask(draftsDir, taskId);
    if (liveTask) {
      try {
        const liveVersion = getMaterialVersion(liveTask);
        if (liveVersion) {
          const bothFrameBound =
            liveVersion.startsWith(FRAME_PREFIX) && intent.materialVersion.startsWith(FRAME_PREFIX);
          const bothLegacyHex = isHexHash(liveVersion) && isHexHash(intent.materialVersion);
          if (bothFrameBound || bothLegacyHex) {
            return liveVersion !== intent.materialVersion;
          }
        }
      } catch {
        return true;
      }
    }
  }
  if (!intent.publishMaterialVersion && intent.materialVersion) {
    const pointer = readPrivateDraftPointer(draftsDir, taskId);
    if (pointer?.materialVersion && pointer.draftHash === intent.draftHash) {
      return pointer.materialVersion !== intent.materialVersion;
    }
  }
  return false;
}

function getLiveTask(draftsDir: string, taskId: string): DistillTask | null {
  const dbPath = path.join(path.dirname(draftsDir), 'studydesk.db');
  if (!fs.existsSync(dbPath)) return null;
  let tasks: TaskStore | null = null;
  try {
    tasks = new TaskStore({ dbPath, readOnly: true });
    return tasks.getTask(taskId);
  } catch {
    return null;
  } finally {
    tasks?.close();
  }
}

/**
 * Strictly verifies a persisted intent (+ optional receipt) against what is
 * actually on disk right now for this exact task. Never trusts memory state.
 */
export function inspectVaultPublishRecovery(input: {
  draftsDir: string;
  vault: NotesVault;
  taskId: string;
  livePackId: string | null;
  taskStatus: string;
  task?: DistillTask | null;
  getMaterialVersion?: (task: DistillTask) => string | null;
}): VaultPublishRecoveryInspection {
  const { draftsDir, vault, taskId, livePackId, taskStatus } = input;
  const intent = readVaultPublishIntent(draftsDir, taskId);
  if (!intent || intent.taskId !== taskId) return { state: 'none' };

  const targetAbs = safeResolveRel(vault, intent.relPath);
  if (!targetAbs) {
    cleanupInterruptedStaging(vault, intent);
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: 'Vault 提交意图中的笔记路径不合法，已保留凭证并拒绝恢复',
      intent
    };
  }

  if (!fs.existsSync(targetAbs)) {
    const other = safeFindDistillNote(vault, taskId);
    const linkedByMarker = Boolean(intent.linkedAt);
    const stageState = stagingLinkState(vault, intent);
    cleanupInterruptedStaging(vault, intent);
    if (other) {
      return {
        state: 'conflict',
        relPath: other.relPath,
        reason: `该任务已存在其他路径的 Vault 笔记（${other.relPath}），与本次提交意图（${intent.relPath}）不一致，已阻止覆盖或自动补登记`,
        intent
      };
    }
    if (intent.receipt) {
      return {
        state: 'conflict',
        relPath: intent.relPath,
        reason: '已发布的 Vault 笔记已被移除或移动，已保留提交回执与恢复信息；重试不会静默重建文件',
        intent
      };
    }
    if (intent.packId !== livePackId) {
      return { state: 'none' };
    }
    if (linkedByMarker || stageState === 'linked') {
      if (!linkedByMarker) {
        persistLinkedAtMarker(draftsDir, intent);
      }
      return {
        state: 'conflict',
        relPath: intent.relPath,
        reason:
          '此前已完成 Vault 独占写入（已 link），但成品笔记已被删除、移动或同步移除；已保留原提交凭证与恢复信息，不会静默重建文件',
        intent
      };
    }
    return { state: 'no_file', intent };
  }

  if (intent.packId !== livePackId) {
    cleanupInterruptedStaging(vault, intent);
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: '任务素材包绑定在 Vault 写入后发生变化，已保留原文件且拒绝补登记',
      intent
    };
  }

  let content: string;
  let fileHash: string;
  let matchesIdentity = false;
  try {
    const stat = fs.lstatSync(targetAbs, { bigint: true });
    if (!stat.isFile()) throw new Error('目标不是普通文件');
    const fd = fs.openSync(targetAbs, 'r');
    try {
      const bytes = fs.readFileSync(fd);
      matchesIdentity =
        !!intent.proof &&
        matchesExclusiveNoteIdentity(stat, intent.proof) &&
        matchesExclusiveNoteIdentity(fs.fstatSync(fd, { bigint: true }), intent.proof) &&
        matchesExclusiveNoteIdentity(fs.lstatSync(targetAbs, { bigint: true }), intent.proof);
      fileHash = hashVaultContent(bytes);
      content = bytes.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: `读取 Vault 笔记失败，无法核对提交回执：${error instanceof Error ? error.message : String(error)}`,
      intent
    };
  }

  const bindings = parseDistillNoteBindings(content);
  if (bindings.hasConflict) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: `Vault 笔记系统绑定存在冲突（pack_mismatch / 格式非法）：${bindings.conflictReason ?? '绑定不一致'}`,
      intent
    };
  }
  if (!bindings.isStudyDeskNote || !bindings.taskIds.includes(taskId)) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: '目标路径上的笔记不属于当前任务（distill_task_id 不匹配），已保留原文件不覆盖',
      intent
    };
  }
  const expectedPackMeta = (intent.packId ?? '').trim();
  if (!bindingMatchesTaskPack(bindings, taskId, expectedPackMeta)) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: 'pack_mismatch：Vault 笔记的素材包归属与提交意图不配对，已保留原文件不覆盖',
      intent
    };
  }

  const bodyHash = draftHashForMarkdown(noteBody(content));
  if (bodyHash !== intent.draftHash) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason:
        'Vault 笔记正文已被修改，与本轮写入草稿不一致；已保留你的修改，拒绝覆盖或自动标记完成',
      intent
    };
  }

  if (!matchesIdentity || !intent.proof) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason: '无法证实该 Vault 笔记由本次发布独占创建，已保留原文件',
      intent
    };
  }
  // We have proven `link(2)` created `targetAbs`. Durably seal `linkedAt` if the
  // process previously died in the window between linkSync and afterLink, and
  // keep the staging name until the final receipt is persisted (or linkedAt is
  // durably on disk) so a subsequent user delete can never silently rebuild.
  if (!intent.linkedAt) {
    try {
      persistLinkedAtMarker(draftsDir, intent);
      const sealed = readVaultPublishIntent(draftsDir, taskId);
      if (sealed?.linkedAt) {
        intent.linkedAt = sealed.linkedAt;
      }
    } catch {
      // Keep staging intact so stagingLinkState still proves link(2) ran.
    }
  }
  if (intent.receipt) {
    cleanupStaging(vault, intent);
  }

  if (
    intent.proof.fileHash !== fileHash ||
    (intent.receipt && intent.receipt.fileHash !== fileHash)
  ) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason:
        'Vault 笔记文件内容与写入回执不一致（可能被手动编辑或外部同步改动），已保留原文件不覆盖',
      intent
    };
  }

  void taskStatus;
  const materialChanged = checkPublishMaterialChanged(
    draftsDir,
    taskId,
    intent,
    input.task,
    input.getMaterialVersion
  );
  if (materialChanged) {
    return {
      state: 'conflict',
      relPath: intent.relPath,
      reason:
        '任务素材已更新（转写或素材内容在写入 Vault 后发生变化），与本次提交的素材版本不一致；已保留原文件与凭证，待复核原产物与最新素材，不会登记为当前版已完成',
      intent,
      materialUpdated: true
    };
  }

  // Manual publishes recover by original intent, file identity and material version;
  // a newer private draft alone does not invalidate that verified write. Pipeline and
  // MCP publishes still bind to their own run or source.
  if (!intent.source && !intent.runId && !intent.materialVersion) {
    const latestPointer = readPrivateDraftPointer(draftsDir, taskId);
    if (
      latestPointer &&
      (latestPointer.draftHash !== intent.draftHash ||
        (latestPointer.draftGenerationSeq != null &&
          latestPointer.draftGenerationSeq !== intent.generationSeq))
    ) {
      return {
        state: 'conflict',
        relPath: intent.relPath,
        reason:
          '任务的私有草稿版本已更新（与本轮提交意图的草稿哈希不一致），已保留 Vault 原文件且不自动标记完成',
        intent
      };
    }
  }
  return {
    state: 'recoverable',
    relPath: intent.relPath,
    draftHash: intent.draftHash,
    intent
  };
}

/** Explicit completion of a tracked write must still verify the current Vault file. */
export function trackedVaultCompletionError(
  vault: NotesVault,
  draftsDir: string,
  task: DistillTask,
  getMaterialVersion?: (task: DistillTask) => string | null
): string | null {
  if (task.status === 'distilled') return null;
  const recovery = inspectVaultPublishRecovery({
    vault,
    draftsDir,
    taskId: task.id,
    livePackId: task.packId ?? null,
    taskStatus: task.status,
    task,
    getMaterialVersion
  });
  if (recovery.state === 'conflict') return recovery.reason;
  if (recovery.state === 'no_file') return '尚未完成 Vault 独占写入';
  if (recovery.state === 'recoverable' && recovery.intent.runId) {
    return '请重试原流水线运行以完成 Vault 登记';
  }
  if (recovery.state === 'recoverable' && !recovery.intent.receipt) {
    return '请重试原 Vault 写入以保存提交回执';
  }
  return null;
}

/**
 * Removes a publish intent that never proved a linked Vault write (e.g. a
 * rejected `write_note` attempt that raced with an existing target). Intents
 * carrying a proof that matches the target or a staging link are retained for
 * crash recovery.
 */
export function discardUnlinkedPublishIntent(
  draftsDir: string,
  taskId: string,
  vault?: NotesVault
): boolean {
  const intent = readVaultPublishIntent(draftsDir, taskId);
  if (!intent || intent.receipt || intent.linkedAt || !intent.proof) return false;
  if (vault) {
    try {
      const targetAbs = vault.validateNoteRelPath(intent.relPath);
      const targetStat = fs.lstatSync(targetAbs, { bigint: true });
      if (matchesExclusiveNoteIdentity(targetStat, intent.proof)) return false;
    } catch {
      // Target absent — still unlinked.
    }
    if (stagingLinkState(vault, intent) === 'linked') return false;
    cleanupStaging(vault, intent);
  }
  try {
    fs.rmSync(vaultPublishIntentPath(draftsDir, taskId), { force: true });
    return true;
  } catch {
    return false;
  }
}

export interface VaultCompletionVerification {
  error: string | null;
  warnings: string[];
  relPath?: string;
}

/**
 * Verification used by `mark_task_distilled` endpoints.
 *
 * A real, safely re-read Vault note bound to this taskId + packId that passes
 * frontmatter, non-empty body and noteLint checks is authoritative for task
 * completion. Publish-journal mismatches (legacy path, rejected intent hash,
 * missing exclusive proof, or material drift) are downgraded to explicit
 * warnings instead of locking the task forever in `ready_for_agent`. Missing,
 * unverifiable or user-owned notes still fail closed.
 */
export function verifyVaultCompletionForTask(input: {
  vault: NotesVault;
  draftsDir?: string | null;
  task: DistillTask;
  expectedPackId?: unknown;
  getMaterialVersion?: (task: DistillTask) => string | null;
  notePath?: string | null;
  /** When true (batch N:1 completion), verify note pairing even if task is already distilled. */
  requireNoteEvenIfDistilled?: boolean;
  /** Explicit consent to close a `failed` task with partial usable material (Issue #35). */
  allowPartialAsr?: boolean;
  getTaskAudioChunks?: (
    taskId: string
  ) => ReadonlyArray<{ status: string; segments?: ReadonlyArray<unknown> }>;
}): VaultCompletionVerification & { hint?: string; partialAsrRescued?: boolean } {
  const chunks = input.getTaskAudioChunks?.(input.task.id);
  const conflict = checkDistillCompletion(input.task, input.expectedPackId, {
    allowPartialAsr: input.allowPartialAsr,
    chunks
  });
  if (conflict) {
    const rescue =
      input.task.status === 'failed'
        ? evaluatePartialAsrRescue(input.task, chunks)
        : null;
    const hint =
      rescue?.rescuable && input.allowPartialAsr !== true
        ? formatPartialAsrRescueHint(input.task.id, rescue.summary, 'mark')
        : undefined;
    return { error: conflict, warnings: [], ...(hint ? { hint } : {}) };
  }
  const partialAsrRescued = input.task.status === 'failed' && input.allowPartialAsr === true;
  if (input.task.status === 'distilled' && !input.requireNoteEvenIfDistilled) {
    return { error: null, warnings: [] };
  }

  const verified = resolveVerifiedDistillNote(input.vault, input.task, input.notePath, {
    nonDraftOnly: true
  });
  if (!verified.ok) return { error: verified.error, warnings: [] };
  const note = verified.note;
  const warnings: string[] = [];
  if (input.draftsDir && input.task.status !== 'distilled') {
    const inspection = inspectVaultPublishRecovery({
      vault: input.vault,
      draftsDir: input.draftsDir,
      taskId: input.task.id,
      livePackId: input.task.packId ?? null,
      taskStatus: input.task.status,
      task: input.task,
      getMaterialVersion: input.getMaterialVersion
    });
    if (inspection.state === 'conflict') {
      warnings.push(
        `已核验 Vault 成品笔记 ${note.relPath}（frontmatter/lint 均通过），但发布意图状态不一致：${inspection.reason}。已按实际核验的笔记推进完成；未改写或覆盖任何文件。`
      );
    } else if (inspection.state === 'recoverable') {
      if (inspection.relPath !== note.relPath || inspection.draftHash !== note.bodyHash) {
        warnings.push(
          `发布意图记录的是 ${inspection.relPath}（草稿哈希 ${inspection.draftHash.slice(
            0,
            12
          )}…），实际核验的成品笔记为 ${note.relPath}（正文哈希 ${note.bodyHash.slice(
            0,
            12
          )}…）；已按实际核验笔记推进完成，未改写或覆盖任何文件。`
        );
      }
    } else if (inspection.state === 'no_file') {
      warnings.push(
        `发布意图尚无对应文件，已按实际核验的 Vault 成品笔记 ${note.relPath} 推进完成；未改写或覆盖任何文件。`
      );
    }
  }
  return {
    error: null,
    warnings,
    relPath: note.relPath,
    ...(partialAsrRescued ? { partialAsrRescued: true } : {})
  };
}

export type SharedBatchCompletionResult =
  | {
      ok: true;
      sharedNotePath: string;
      plans: Array<{
        task: DistillTask;
        relPath: string;
        warnings: string[];
        partialAsrRescued?: boolean;
      }>;
    }
  | { ok: false; error: string; hint?: string };

/**
 * Shared pre-verification for multi-source (`additional_sources`) batch
 * `mark_task_distilled`. Resolves ONE unique shared finished note and verifies
 * every participating task (including already-distilled ones) against that
 * exact path and its positional `(taskId, packId)` pair.
 */
export function verifySharedBatchCompletion(input: {
  vault: NotesVault;
  draftsDir?: string | null;
  targets: ReadonlyArray<{ task: DistillTask; expectedPackId: unknown }>;
  notePath?: string | null;
  getMaterialVersion?: (task: DistillTask) => string | null;
  allowPartialAsr?: boolean;
  getTaskAudioChunks?: (
    taskId: string
  ) => ReadonlyArray<{ status: string; segments?: ReadonlyArray<unknown> }>;
}): SharedBatchCompletionResult {
  if (input.targets.length === 0) {
    return { ok: false, error: '批量结单缺少目标任务' };
  }
  for (const target of input.targets) {
    const chunks = input.getTaskAudioChunks?.(target.task.id);
    const conflict = checkDistillCompletion(target.task, target.expectedPackId, {
      allowPartialAsr: input.allowPartialAsr,
      chunks
    });
    if (conflict) {
      const rescue =
        target.task.status === 'failed'
          ? evaluatePartialAsrRescue(target.task, chunks)
          : null;
      const hint =
        rescue?.rescuable && input.allowPartialAsr !== true
          ? formatPartialAsrRescueHint(target.task.id, rescue.summary, 'mark')
          : undefined;
      return {
        ok: false,
        error: `任务 ${target.task.id} 核验失败：${conflict}`,
        ...(hint ? { hint } : {})
      };
    }
  }
  const uniqueTargets: Array<{ task: DistillTask; expectedPackId: unknown }> = [];
  const seenIds = new Set<string>();
  for (const target of input.targets) {
    if (seenIds.has(target.task.id)) continue;
    seenIds.add(target.task.id);
    uniqueTargets.push(target);
  }

  let sharedNotePath =
    typeof input.notePath === 'string' && input.notePath.trim() ? input.notePath.trim() : '';
  if (!sharedNotePath) {
    for (const target of uniqueTargets) {
      const candidates = listVerifiedDistillNotes(input.vault, target.task, { nonDraftOnly: true });
      if (candidates.length === 0) {
        return {
          ok: false,
          error: `任务 ${target.task.id} 尚未写回已核验的非草稿成品笔记，无法批量结单`
        };
      }
      if (candidates.length > 1) {
        return {
          ok: false,
          error: `任务 ${target.task.id} 命中多份非草稿成品笔记（${candidates.map((c) => c.relPath).join('、')}），存在歧义，请显式指定 note_path`
        };
      }
      const resolvedPath = candidates[0]!.relPath;
      if (!sharedNotePath) {
        sharedNotePath = resolvedPath;
      } else if (sharedNotePath !== resolvedPath) {
        return {
          ok: false,
          error: `多源批量结单失败：任务 ${target.task.id} 指向 ${resolvedPath}，与共享目标 ${sharedNotePath} 不一致`
        };
      }
    }
  }

  const plans: Array<{
    task: DistillTask;
    relPath: string;
    warnings: string[];
    partialAsrRescued?: boolean;
  }> = [];
  for (const target of uniqueTargets) {
    const verification = verifyVaultCompletionForTask({
      vault: input.vault,
      draftsDir: input.draftsDir,
      task: target.task,
      expectedPackId: target.expectedPackId,
      notePath: sharedNotePath,
      requireNoteEvenIfDistilled: true,
      getMaterialVersion: input.getMaterialVersion,
      allowPartialAsr: input.allowPartialAsr,
      getTaskAudioChunks: input.getTaskAudioChunks
    });
    if (verification.error || !verification.relPath) {
      return {
        ok: false,
        error: `任务 ${target.task.id} 核验失败：${verification.error ?? '缺少已核验笔记路径'}`,
        ...(verification.hint ? { hint: verification.hint } : {})
      };
    }
    plans.push({
      task: target.task,
      relPath: verification.relPath,
      warnings: verification.warnings,
      ...(verification.partialAsrRescued ? { partialAsrRescued: true } : {})
    });
  }
  return { ok: true, sharedNotePath, plans };
}

function safeResolveRel(vault: NotesVault, relPath: string): string | null {
  try {
    return vault.validateNoteRelPath(relPath);
  } catch {
    return null;
  }
}

function safeFindDistillNote(vault: NotesVault, taskId: string) {
  try {
    return vault.findDistillNote(taskId);
  } catch {
    return null;
  }
}
