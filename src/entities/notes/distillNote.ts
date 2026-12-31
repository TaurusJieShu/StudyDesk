import crypto from 'node:crypto';
import path from 'node:path';
import {
  checkDistillCompletion,
  evaluatePartialAsrRescue,
  formatPartialAsrRescueHint,
  type DistillTask
} from '../../shared/tasks';
import { canonicalizeLessonUrl } from '../../shared/url';
import { discoverNoteAssets } from './noteAssets';
import { lintNoteDraft } from './noteLint';
import {
  bindingMatchesTaskPack,
  hasNoteContent,
  noteBody,
  parseDistillNoteBindings,
  type BeforeExclusiveNoteLink,
  type DistillNoteBindings,
  type NotesVault,
  type NoteWriteInput,
  type NoteWriteResult
} from './notesVault';

type DistillSource = Pick<DistillTask, 'id' | 'packId' | 'status'> & {
  sourceUrl?: string | null;
  frameCount?: number;
  segmentCount?: number;
  audioChunkCount?: number;
  pendingAudioChunks?: number;
  failedAudioChunks?: number;
  preview?: DistillTask['preview'];
};

export interface DistillAdditionalSourceInput {
  taskId?: string;
  task_id?: string;
  packId?: string;
  pack_id?: string;
}

export interface NormalizedAdditionalSource {
  taskId: string;
  packId?: string;
}

export type ParseAdditionalSourcesResult =
  | { ok: true; sources: NormalizedAdditionalSource[] | undefined }
  | { ok: false; error: string };

const TASK_ID_SAFE_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeAdditionalSources(
  raw: unknown,
  primaryTaskId?: string | null,
  primaryPackId?: string | null,
  options: { requirePrimaryTask?: boolean; strictTaskIdPattern?: boolean } = {}
): ParseAdditionalSourcesResult {
  if (raw === undefined) return { ok: true, sources: undefined };
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'additional_sources 必须是数组' };
  }
  const primaryId = typeof primaryTaskId === 'string' ? primaryTaskId.trim() : '';
  const primaryPack = typeof primaryPackId === 'string' ? primaryPackId.trim() : '';
  if (options.requirePrimaryTask !== false && !primaryId) {
    return { ok: false, error: '传入 additional_sources 时必须同时提供主任务 taskId' };
  }
  const byTaskId = new Map<string, NormalizedAdditionalSource>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `additional_sources[${i}] 必须是对象` };
    }
    const record = entry as Record<string, unknown>;
    const hasCamelTask = Object.prototype.hasOwnProperty.call(record, 'taskId') && record.taskId !== undefined;
    const hasSnakeTask = Object.prototype.hasOwnProperty.call(record, 'task_id') && record.task_id !== undefined;
    if (!hasCamelTask && !hasSnakeTask) {
      return { ok: false, error: `additional_sources[${i}] 缺少 task_id / taskId` };
    }
    if (hasCamelTask && typeof record.taskId !== 'string') {
      return { ok: false, error: `additional_sources[${i}].taskId 必须是非空字符串` };
    }
    if (hasSnakeTask && typeof record.task_id !== 'string') {
      return { ok: false, error: `additional_sources[${i}].task_id 必须是非空字符串` };
    }
    const camelTask = hasCamelTask ? (record.taskId as string).trim() : '';
    const snakeTask = hasSnakeTask ? (record.task_id as string).trim() : '';
    if (hasCamelTask && !camelTask) {
      return { ok: false, error: `additional_sources[${i}].taskId 不能为空` };
    }
    if (hasSnakeTask && !snakeTask) {
      return { ok: false, error: `additional_sources[${i}].task_id 不能为空` };
    }
    if (hasCamelTask && hasSnakeTask && camelTask !== snakeTask) {
      return { ok: false, error: `additional_sources[${i}] 的 taskId 与 task_id 不一致` };
    }
    const taskId = snakeTask || camelTask;
    if (options.strictTaskIdPattern && !TASK_ID_SAFE_RE.test(taskId)) {
      return { ok: false, error: `additional_sources[${i}].task_id 格式不合法` };
    }

    const hasCamelPack = Object.prototype.hasOwnProperty.call(record, 'packId') && record.packId !== undefined;
    const hasSnakePack = Object.prototype.hasOwnProperty.call(record, 'pack_id') && record.pack_id !== undefined;
    if (hasCamelPack && typeof record.packId !== 'string') {
      return { ok: false, error: `additional_sources[${i}].packId 必须是非空字符串` };
    }
    if (hasSnakePack && typeof record.pack_id !== 'string') {
      return { ok: false, error: `additional_sources[${i}].pack_id 必须是非空字符串` };
    }
    const camelPack = hasCamelPack ? (record.packId as string).trim() : '';
    const snakePack = hasSnakePack ? (record.pack_id as string).trim() : '';
    if (hasCamelPack && !camelPack) {
      return { ok: false, error: `additional_sources[${i}].packId 不能为空` };
    }
    if (hasSnakePack && !snakePack) {
      return { ok: false, error: `additional_sources[${i}].pack_id 不能为空` };
    }
    if (hasCamelPack && hasSnakePack && camelPack !== snakePack) {
      return { ok: false, error: `additional_sources[${i}] 的 packId 与 pack_id 不一致` };
    }
    const packId = snakePack || camelPack || undefined;

    if (primaryId && taskId === primaryId) {
      if (packId !== undefined && primaryPack && packId !== primaryPack) {
        return { ok: false, error: `任务 ${taskId} 在 additional_sources 中指定了冲突的 packId` };
      }
      // Keep packId assertions for the primary task until callers verify them
      // against the live task record in storage; only omit pack-less duplicates.
      if (packId === undefined) continue;
    }
    const existing = byTaskId.get(taskId);
    if (existing) {
      if (existing.packId !== undefined && packId !== undefined && existing.packId !== packId) {
        return { ok: false, error: `任务 ${taskId} 在 additional_sources 中指定了冲突的 packId` };
      }
      if (existing.packId === undefined && packId !== undefined) {
        existing.packId = packId;
      }
      continue;
    }
    byTaskId.set(taskId, packId !== undefined ? { taskId, packId } : { taskId });
  }
  return { ok: true, sources: [...byTaskId.values()] };
}

export function parseAdditionalSourcesFromRecord(
  record: Record<string, unknown>,
  primaryTaskId?: string | null,
  primaryPackId?: string | null,
  options: { requirePrimaryTask?: boolean; strictTaskIdPattern?: boolean } = {}
): ParseAdditionalSourcesResult {
  const hasSnake =
    Object.prototype.hasOwnProperty.call(record, 'additional_sources') &&
    record.additional_sources !== undefined;
  const hasCamel =
    Object.prototype.hasOwnProperty.call(record, 'additionalSources') &&
    record.additionalSources !== undefined;
  if (hasSnake && hasCamel) {
    return { ok: false, error: '不能同时传入 additional_sources 和 additionalSources' };
  }
  const raw = hasSnake ? record.additional_sources : hasCamel ? record.additionalSources : undefined;
  return normalizeAdditionalSources(raw, primaryTaskId, primaryPackId, options);
}

export interface WriteDistillNoteOptions {
  /** Explicit opt-in to replace an AI draft placeholder at the target path. */
  supersedeAiDraft?: boolean;
  /** Receives the old AI draft bytes before the replacement is published. */
  onSupersedeAiDraft?: (backup: { relPath: string; fileHash: string; content: string }) => void;
  /** Additional distill tasks bound to the same shared finished note (N:1). */
  additionalTasks?: DistillSource[];
  /** Explicit consent to bind and write back a `failed` task that still has usable frames/ASR chunks (Issue #35). */
  allowPartialAsr?: boolean;
  /** Optional audio chunk lookup for accurate partial-ASR eligibility and hints. */
  getTaskAudioChunks?: (
    taskId: string
  ) => ReadonlyArray<{ status: string; segments?: ReadonlyArray<unknown> }>;
}

function dedupeOrdered(values: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function dedupeTaskPackPairs(
  tasks: ReadonlyArray<DistillSource>
): Array<{ taskId: string; packId: string }> {
  const out: Array<{ taskId: string; packId: string }> = [];
  const seen = new Set<string>();
  for (const entry of tasks) {
    const taskId = entry.id.trim();
    if (!taskId || seen.has(taskId)) continue;
    seen.add(taskId);
    out.push({ taskId, packId: (entry.packId ?? '').trim() });
  }
  return out;
}

function toPublicWebCanonicalUrl(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  const canonical = canonicalizeLessonUrl(trimmed);
  try {
    const parsed = new URL(canonical);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return canonical;
  } catch {
    return '';
  }
}

function bindingsMatchExact(
  bindings: DistillNoteBindings,
  expectedPairs: ReadonlyArray<{ taskId: string; packId: string }>
): boolean {
  if (!bindings.isStudyDeskNote || bindings.hasConflict) return false;
  if (bindings.taskIds.length !== expectedPairs.length) return false;
  const actual = new Map<string, string>();
  for (let i = 0; i < bindings.taskIds.length; i += 1) {
    const tid = bindings.taskIds[i]!;
    if (actual.has(tid)) return false;
    actual.set(tid, bindings.packIds[i] ?? '');
  }
  if (actual.size !== expectedPairs.length) return false;
  return expectedPairs.every((pair) => actual.get(pair.taskId) === pair.packId);
}

function bodyHashForContent(content: string): string {
  return crypto.createHash('sha256').update(noteBody(content), 'utf8').digest('hex');
}

function bodyHashForMarkdown(body: string): string {
  return crypto.createHash('sha256').update(noteBody(body), 'utf8').digest('hex');
}

function buildBindingExtraFrontmatter(
  primaryTask: DistillSource,
  allTasks: ReadonlyArray<DistillSource>
): Record<string, string | string[]> {
  const packId = (primaryTask.packId ?? '').trim();
  if (allTasks.length < 2) {
    return {
      distill_task_id: primaryTask.id,
      distill_pack_id: packId
    };
  }
  const pairs = dedupeTaskPackPairs([primaryTask, ...allTasks]);
  const taskIds = pairs.map((pair) => pair.taskId);
  const packIds = pairs.map((pair) => pair.packId);
  const sourceUrls = dedupeOrdered(allTasks.map((entry) => toPublicWebCanonicalUrl(entry.sourceUrl)));
  return {
    distill_task_id: primaryTask.id,
    distill_pack_id: packId,
    distill_task_ids: taskIds,
    distill_pack_ids: packIds,
    ...(sourceUrls.length > 0 ? { distill_source_urls: sourceUrls } : {})
  };
}

/**
 * Writes the single finished note for a distill task (or a shared N:1 note
 * when `options.additionalTasks` binds extra part tasks to the same file).
 *
 * - Exclusive create (atomic `link(2)`) for normal writes.
 * - Identical-body retries with the same task/pack set reuse the existing note.
 * - An AI draft placeholder at the target path is never silently overwritten:
 *   the caller must pass `options.supersedeAiDraft`, after which the draft is
 *   archived (via callback) and atomically replaced.
 * - User-authored notes and notes belonging to unrelated tasks are never overwritten.
 */
export function writeDistillNote(
  vault: NotesVault,
  task: DistillSource,
  input: NoteWriteInput,
  expectedPackId?: string | null,
  beforeLink?: BeforeExclusiveNoteLink,
  afterLink?: BeforeExclusiveNoteLink,
  options: WriteDistillNoteOptions = {}
): NoteWriteResult {
  const body = input.body ?? input.markdown ?? '';
  if (!hasNoteContent(body)) return { ok: false, error: '笔记正文不能为空' };
  if (expectedPackId !== undefined && (task.packId ?? null) !== (expectedPackId ?? null)) {
    return { ok: false, conflict: true, error: `任务 ${task.id} 不属于指定 pack` };
  }
  const allTasks: DistillSource[] = [task];
  const seenTaskIds = new Set<string>([task.id]);
  for (const extra of options.additionalTasks ?? []) {
    if (!extra || seenTaskIds.has(extra.id)) continue;
    seenTaskIds.add(extra.id);
    allTasks.push(extra);
  }
  let usedPartialAsrRescue = false;
  for (const entry of allTasks) {
    if (entry.status === 'failed') {
      const rescue = evaluatePartialAsrRescue(
        entry as DistillTask,
        options.getTaskAudioChunks?.(entry.id)
      );
      if (rescue.rescuable && options.allowPartialAsr === true) {
        usedPartialAsrRescue = true;
        continue;
      }
      if (rescue.rescuable) {
        const hint = formatPartialAsrRescueHint(entry.id, rescue.summary, 'write');
        return {
          ok: false,
          code: 'PARTIAL_ASR_CONFIRMATION_REQUIRED',
          hint,
          error: hint
        };
      }
      return {
        ok: false,
        error:
          entry.id === task.id
            ? '任务素材尚未就绪，无法写回蒸馏笔记'
            : `附加任务 ${entry.id} 素材尚未就绪，无法写回蒸馏笔记`
      };
    }
    if (entry.status !== 'ready_for_agent' && entry.status !== 'distilled') {
      return {
        ok: false,
        error:
          entry.id === task.id
            ? '任务素材尚未就绪，无法写回蒸馏笔记'
            : `附加任务 ${entry.id} 素材尚未就绪，无法写回蒸馏笔记`
      };
    }
    if (entry.status === 'distilled') {
      return {
        ok: false,
        conflict: true,
        error:
          entry.id === task.id
            ? '任务已完成，请在成品笔记库查看已有笔记'
            : `附加任务 ${entry.id} 已完成，请在成品笔记库查看已有笔记`
      };
    }
  }

  const allPairs = dedupeTaskPackPairs(allTasks);
  const allTaskIds = allPairs.map((pair) => pair.taskId);
  const bindingFrontmatter: Record<string, string | string[] | boolean> = {
    ...buildBindingExtraFrontmatter(task, allTasks),
    ...(usedPartialAsrRescue ? { partial_asr: true } : {})
  };
  const isMultiSource = allTasks.length >= 2;
  const targetRelPath = vault.noteRelPath(
    input.subject,
    input.course,
    input.lesson,
    'other',
    input.variant ?? 1
  );
  const requestedBodyHash = bodyHashForMarkdown(body);
  const nonDraftEntries: Array<{
    taskId: string;
    entry: ReturnType<NotesVault['findDistillNotes']>[number];
  }> = [];
  for (const member of allTasks) {
    for (const entry of vault.findDistillNotes(member.id)) {
      if (!entry.isAiDraft) nonDraftEntries.push({ taskId: member.id, entry });
    }
  }
  const uniqueNonDraft = new Map<string, ReturnType<NotesVault['findDistillNotes']>[number]>();
  for (const item of nonDraftEntries) uniqueNonDraft.set(item.entry.relPath, item.entry);
  const otherTaskConflict = (excludeRelPath?: string): NoteWriteResult | null => {
    const offending = nonDraftEntries.find((item) => item.entry.relPath !== excludeRelPath);
    if (!offending) return null;
    return {
      ok: false,
      conflict: true,
      existingRelPath: offending.entry.relPath,
      existingHash: bodyHashForContent(offending.entry.content),
      error: isMultiSource
        ? `exists（任务 ${offending.taskId} 已绑定到其他成品笔记：${offending.entry.relPath}）`
        : 'exists（任务已有蒸馏笔记，请打开已有笔记审阅或编辑）'
    };
  };
  const target = vault.inspectNoteTarget(targetRelPath);

  if (!target.ok) {
    return {
      ok: false,
      error: `无法安全校验目标笔记路径：${target.error ?? targetRelPath}`
    };
  }

  if (target.exists) {
    if (!target.isRegularFile) {
      return {
        ok: false,
        conflict: true,
        path: targetRelPath,
        existingPath: targetRelPath,
        existingRelPath: targetRelPath,
        existingHash: target.hash,
        error: 'exists（目标路径不是普通笔记文件，拒绝覆盖）'
      };
    }
    const targetBindings = parseDistillNoteBindings(target.content ?? '');
    if (targetBindings.hasConflict) {
      return {
        ok: false,
        conflict: true,
        path: targetRelPath,
        existingPath: targetRelPath,
        existingRelPath: targetRelPath,
        existingHash: target.hash,
        error: `exists（目标笔记系统绑定存在冲突，拒绝覆盖：${targetBindings.conflictReason ?? '绑定不一致'}）`
      };
    }
    if (target.isAiDraft) {
      if (uniqueNonDraft.size > 0) {
        if (uniqueNonDraft.size === 1) {
          const only = [...uniqueNonDraft.values()][0]!;
          const onlyBindings = parseDistillNoteBindings(only.content);
          if (
            bindingsMatchExact(onlyBindings, allPairs) &&
            bodyHashForContent(only.content) === requestedBodyHash
          ) {
            return { ok: true, path: only.relPath, bytes: only.bytes, reused: true };
          }
        }
        const conflict = otherTaskConflict();
        if (conflict) return conflict;
      }
      if (!options.supersedeAiDraft) {
        return {
          ok: false,
          conflict: true,
          code: 'AI_DRAFT_AT_TARGET',
          path: targetRelPath,
          existingPath: targetRelPath,
          existingRelPath: targetRelPath,
          existingHash: target.hash,
          error:
            'exists（目标路径已有 AI 预整理草稿 organized_by=ai-draft，未自动覆盖；如确认用成品笔记替换，请显式传 supersedeDraft:true 或 overwrite:true，不会覆盖用户手工成品笔记）'
        };
      }
      if (beforeLink || afterLink) {
        return { ok: false, error: 'AI 草稿替换不支持独占创建凭证' };
      }
      const replaced = vault.supersedeAiDraftNote(
        {
          subject: input.subject,
          course: input.course,
          lesson: input.lesson,
          kind: 'other',
          body,
          organizedBy: input.organizedBy ?? 'agent',
          sourceMaterial: input.sourceMaterial,
          extraFrontmatter: {
            ...(input.extraFrontmatter ?? {}),
            ...bindingFrontmatter
          }
        },
        { archive: options.onSupersedeAiDraft }
      );
      return replaced.ok ? { ...replaced, supersededDraft: true } : replaced;
    }
    if (
      target.content !== undefined &&
      bindingsMatchExact(targetBindings, allPairs) &&
      bodyHashForContent(target.content) === requestedBodyHash
    ) {
      const elsewhere = otherTaskConflict(targetRelPath);
      if (elsewhere) return elsewhere;
      return {
        ok: true,
        path: targetRelPath,
        bytes: Buffer.byteLength(target.content, 'utf8'),
        reused: true
      };
    }
    if (
      targetBindings.isStudyDeskNote &&
      targetBindings.taskIds.some((id) => allTaskIds.includes(id))
    ) {
      return {
        ok: false,
        conflict: true,
        path: targetRelPath,
        existingPath: targetRelPath,
        existingRelPath: targetRelPath,
        existingHash: target.hash,
        error: 'exists（任务已有蒸馏笔记，请打开已有笔记审阅或编辑）'
      };
    }
    return {
      ok: false,
      conflict: true,
      path: targetRelPath,
      existingPath: targetRelPath,
      existingRelPath: targetRelPath,
      existingHash: target.hash,
      error: 'exists（已有完整笔记默认不覆盖；不会覆盖用户手工成品笔记）'
    };
  }

  // Target is free: only a finished (non-AI-draft) note blocks the write. An
  // AI draft at another path does not stop the agent from writing a real note.
  if (uniqueNonDraft.size > 0) {
    if (uniqueNonDraft.size === 1) {
      const only = [...uniqueNonDraft.values()][0]!;
      const onlyBindings = parseDistillNoteBindings(only.content);
      if (
        bindingsMatchExact(onlyBindings, allPairs) &&
        bodyHashForContent(only.content) === requestedBodyHash
      ) {
        return { ok: true, path: only.relPath, bytes: only.bytes, reused: true };
      }
    }
    const conflict = otherTaskConflict();
    if (conflict) return conflict;
  }

  return vault.writeNote(
    {
      subject: input.subject,
      course: input.course,
      lesson: input.lesson,
      kind: 'other',
      body,
      organizedBy: input.organizedBy,
      sourceMaterial: input.sourceMaterial,
      extraFrontmatter: {
        ...(input.extraFrontmatter ?? {}),
        ...bindingFrontmatter
      }
    },
    beforeLink,
    afterLink
  );
}

export interface VerifiedDistillNote {
  relPath: string;
  packId: string;
  content: string;
  bodyHash: string;
  isAiDraft: boolean;
  organizedBy: string;
}

export type VerifiedDistillNoteResult =
  { ok: true; note: VerifiedDistillNote } | { ok: false; error: string };

function normalizeExplicitNotePath(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\u0000')) return null;
  const parts = normalized.split('/');
  if (
    parts.length < 4 ||
    parts[0] !== 'notes' ||
    !normalized.endsWith('.md') ||
    parts.some((part) => part === '' || part === '.' || part === '..')
  ) {
    return null;
  }
  return parts.join('/');
}

function inspectVerifiedDistillNote(
  vault: NotesVault,
  task: Pick<DistillTask, 'id' | 'packId'>,
  relPath: string
): VerifiedDistillNote | null {
  const expectedPack = (task.packId ?? '').trim();
  const target = vault.inspectNoteTarget(relPath);
  if (!target.ok || !target.exists || !target.isRegularFile || !target.content) return null;
  const meta = target.meta;
  const bindings = parseDistillNoteBindings(target.content);
  if (!bindingMatchesTaskPack(bindings, task.id, expectedPack)) return null;
  if (!hasNoteContent(noteBody(target.content))) return null;
  const lint = lintNoteDraft({
    kind: 'other',
    body: noteBody(target.content),
    availableAssets: discoverNoteAssets(vault, path.posix.dirname(relPath))
  });
  if (!lint.ok) return null;
  return {
    relPath,
    packId: expectedPack,
    content: target.content,
    bodyHash: bodyHashForContent(target.content),
    isAiDraft: target.isAiDraft,
    organizedBy: meta.organized_by ?? ''
  };
}

export function listVerifiedDistillNotes(
  vault: NotesVault,
  task: Pick<DistillTask, 'id' | 'packId'>,
  options: { nonDraftOnly?: boolean } = {}
): VerifiedDistillNote[] {
  const candidates: VerifiedDistillNote[] = [];
  for (const entry of vault.findDistillNotes(task.id)) {
    if (options.nonDraftOnly && entry.isAiDraft) continue;
    const verified = inspectVerifiedDistillNote(vault, task, entry.relPath);
    if (verified && (!options.nonDraftOnly || !verified.isAiDraft)) candidates.push(verified);
  }
  return candidates;
}

/**
 * Finds and verifies a real Vault note bound to `taskId` + `packId`. Prefers
 * agent/finished notes over AI drafts when both exist. Callers enforcing
 * finished-only completion (such as `verifyVaultCompletionForTask` and
 * `verifySharedBatchCompletion`) pass `{ nonDraftOnly: true }` so both
 * explicit `note_path` and auto-discovery strictly reject `organized_by: ai-draft`.
 */
export function resolveVerifiedDistillNote(
  vault: NotesVault,
  task: Pick<DistillTask, 'id' | 'packId'>,
  explicitNotePath?: string | null,
  options: { nonDraftOnly?: boolean } = {}
): VerifiedDistillNoteResult {
  const expectedPack = (task.packId ?? '').trim();
  const nonDraftOnly = options.nonDraftOnly ?? false;

  if (typeof explicitNotePath === 'string' && explicitNotePath.trim()) {
    const normalized = normalizeExplicitNotePath(explicitNotePath);
    if (!normalized) {
      return {
        ok: false,
        error: '显式传入的笔记路径不合法（必须是 Vault notes/ 下的 .md 相对路径）'
      };
    }
    const target = vault.inspectNoteTarget(normalized);
    if (!target.ok) {
      return { ok: false, error: `无法安全读取指定笔记：${target.error ?? normalized}` };
    }
    if (nonDraftOnly && target.isAiDraft) {
      return {
        ok: false,
        error: `指定笔记是 AI 预整理草稿（organized_by: ai-draft），不能作为成品笔记结单：${normalized}`
      };
    }
    const verified = inspectVerifiedDistillNote(vault, task, normalized);
    if (!verified) {
      return {
        ok: false,
        error: `指定笔记未通过核验（pack_mismatch 或绑定冲突）：${normalized} 必须是 Vault 内的普通笔记、frontmatter 为 studydesk: note 且严格配对 (${task.id}, ${expectedPack})，正文非空并通过 lint`
      };
    }
    if (nonDraftOnly && verified.isAiDraft) {
      return {
        ok: false,
        error: `指定笔记是 AI 预整理草稿（organized_by: ai-draft），不能作为成品笔记结单：${normalized}`
      };
    }
    return { ok: true, note: verified };
  }

  const all = vault.findDistillNotes(task.id);
  const candidates = listVerifiedDistillNotes(vault, task, { nonDraftOnly });
  if (candidates.length === 0) {
    if (nonDraftOnly && all.length > 0 && all.every((entry) => entry.isAiDraft)) {
      return {
        ok: false,
        error: '仅找到 AI 预整理草稿（organized_by: ai-draft），请先写回非草稿成品笔记再标为已完成'
      };
    }
    const anyPackMatch = all.find(
      (entry) =>
        (!nonDraftOnly || !entry.isAiDraft) &&
        bindingMatchesTaskPack(parseDistillNoteBindings(entry.content), task.id, expectedPack) &&
        hasNoteContent(noteBody(entry.content))
    );
    if (anyPackMatch) {
      const lint = lintNoteDraft({
        kind: 'other',
        body: noteBody(anyPackMatch.content),
        availableAssets: discoverNoteAssets(vault, path.posix.dirname(anyPackMatch.relPath))
      });
      if (!lint.ok) return { ok: false, error: '请先修复成品笔记中的资源引用，再标为已完成' };
    }
    return { ok: false, error: '请先为这个任务成功写回一篇非空的蒸馏笔记，再标为已完成' };
  }
  const chosen = candidates.find((entry) => !entry.isAiDraft) ?? candidates[0]!;
  return { ok: true, note: chosen };
}

/** Every user-facing task status update shares this check, including desktop IPC. */
export function distillCompletionError(
  vault: NotesVault | undefined,
  task: DistillTask,
  expectedPackId?: unknown
): string | null {
  const conflict = checkDistillCompletion(task, expectedPackId);
  if (conflict) return conflict;
  if (task.status === 'distilled') return null;
  if (!vault) return '请先为这个任务成功写回一篇非空的蒸馏笔记，再标为已完成';
  const verified = resolveVerifiedDistillNote(vault, task);
  return verified.ok ? null : verified.error;
}
