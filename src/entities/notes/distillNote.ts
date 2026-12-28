import crypto from 'node:crypto';
import path from 'node:path';
import { checkDistillCompletion, type DistillTask } from '../../shared/tasks';
import { discoverNoteAssets } from './noteAssets';
import { lintNoteDraft } from './noteLint';
import {
  hasNoteContent,
  noteBody,
  type BeforeExclusiveNoteLink,
  type NotesVault,
  type NoteWriteInput,
  type NoteWriteResult
} from './notesVault';

type DistillSource = Pick<DistillTask, 'id' | 'packId' | 'status'>;

export interface WriteDistillNoteOptions {
  /** Explicit opt-in to replace an AI draft placeholder at the target path. */
  supersedeAiDraft?: boolean;
  /** Receives the old AI draft bytes before the replacement is published. */
  onSupersedeAiDraft?: (backup: { relPath: string; fileHash: string; content: string }) => void;
}

function bodyHashForContent(content: string): string {
  return crypto.createHash('sha256').update(noteBody(content), 'utf8').digest('hex');
}

function bodyHashForMarkdown(body: string): string {
  return crypto.createHash('sha256').update(noteBody(body), 'utf8').digest('hex');
}

function isTaskNoteMeta(meta: Record<string, string>, task: DistillSource): boolean {
  return meta.studydesk === 'note' && meta.distill_task_id === task.id;
}

/**
 * Writes the single finished note for a distill task.
 *
 * - Exclusive create (atomic `link(2)`) for normal writes.
 * - Identical-body retries reuse the existing task note instead of failing.
 * - An AI draft placeholder at the target path is never silently overwritten:
 *   the caller must pass `options.supersedeAiDraft`, after which the draft is
 *   archived (via callback) and atomically replaced.
 * - User-authored notes are never overwritten.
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
  if (task.status !== 'ready_for_agent' && task.status !== 'distilled') {
    return { ok: false, error: '任务素材尚未就绪，无法写回蒸馏笔记' };
  }
  if (task.status === 'distilled') {
    return {
      ok: false,
      conflict: true,
      error: '任务已完成，请在成品笔记库查看已有笔记'
    };
  }

  const packId = task.packId ?? '';
  const targetRelPath = vault.noteRelPath(
    input.subject,
    input.course,
    input.lesson,
    'other',
    input.variant ?? 1
  );
  const requestedBodyHash = bodyHashForMarkdown(body);
  const taskNotes = vault.findDistillNotes(task.id);
  const nonDraftNotes = taskNotes.filter((entry) => !entry.isAiDraft);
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
    if (target.isAiDraft) {
      if (nonDraftNotes.length > 0) {
        const same = nonDraftNotes.find(
          (entry) =>
            entry.packId === packId && bodyHashForContent(entry.content) === requestedBodyHash
        );
        if (same) {
          return { ok: true, path: same.relPath, bytes: same.bytes, reused: true };
        }
        return {
          ok: false,
          conflict: true,
          existingRelPath: nonDraftNotes[0]!.relPath,
          existingHash: bodyHashForContent(nonDraftNotes[0]!.content),
          error: 'exists（任务已有蒸馏笔记，请打开已有笔记审阅或编辑）'
        };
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
            distill_task_id: task.id,
            distill_pack_id: packId,
            ...(input.extraFrontmatter ?? {})
          }
        },
        { archive: options.onSupersedeAiDraft }
      );
      return replaced.ok ? { ...replaced, supersededDraft: true } : replaced;
    }

    const meta = target.meta;
    if (
      isTaskNoteMeta(meta, task) &&
      (meta.distill_pack_id ?? '') === packId &&
      target.content !== undefined &&
      bodyHashForContent(target.content) === requestedBodyHash
    ) {
      return {
        ok: true,
        path: targetRelPath,
        bytes: Buffer.byteLength(target.content, 'utf8'),
        reused: true
      };
    }
    if (isTaskNoteMeta(meta, task)) {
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
  if (nonDraftNotes.length > 0) {
    const same = nonDraftNotes.find(
      (entry) => entry.packId === packId && bodyHashForContent(entry.content) === requestedBodyHash
    );
    if (same) {
      return { ok: true, path: same.relPath, bytes: same.bytes, reused: true };
    }
    return {
      ok: false,
      conflict: true,
      existingRelPath: nonDraftNotes[0]!.relPath,
      existingHash: bodyHashForContent(nonDraftNotes[0]!.content),
      error: 'exists（任务已有蒸馏笔记，请打开已有笔记审阅或编辑）'
    };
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
        distill_task_id: task.id,
        distill_pack_id: packId,
        ...(input.extraFrontmatter ?? {})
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

/**
 * Finds and verifies a real Vault note bound to `taskId` + `packId`. Prefers
 * agent/finished notes over AI drafts when both exist. Every returned note is
 * re-read safely from disk (no symlink traversal, inside Vault),
 * frontmatter-verified, checked for a non-empty body and passed noteLint.
 */
export function resolveVerifiedDistillNote(
  vault: NotesVault,
  task: Pick<DistillTask, 'id' | 'packId'>,
  explicitNotePath?: string | null
): VerifiedDistillNoteResult {
  const expectedPack = task.packId ?? '';
  const inspect = (relPath: string): VerifiedDistillNote | null => {
    const target = vault.inspectNoteTarget(relPath);
    if (!target.ok || !target.exists || !target.isRegularFile || !target.content) return null;
    const meta = target.meta;
    if (meta.studydesk !== 'note' || meta.distill_task_id !== task.id) return null;
    if ((meta.distill_pack_id ?? '') !== expectedPack) return null;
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
  };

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
    const verified = inspect(normalized);
    if (!verified) {
      return {
        ok: false,
        error: `指定笔记未通过核验：${normalized} 必须是 Vault 内的普通笔记、frontmatter 为 studydesk: note 且 distill_task_id=${task.id} / distill_pack_id=${expectedPack}，正文非空并通过 lint`
      };
    }
    return { ok: true, note: verified };
  }

  const all = vault.findDistillNotes(task.id);
  const candidates: VerifiedDistillNote[] = [];
  for (const entry of all) {
    const verified = inspect(entry.relPath);
    if (verified) candidates.push(verified);
  }
  if (candidates.length === 0) {
    const anyPackMatch = all.find(
      (entry) => entry.packId === expectedPack && hasNoteContent(noteBody(entry.content))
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
