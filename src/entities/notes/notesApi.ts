import type { FrameFeedbackStore } from '../feedback/frameFeedbackStore';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exportMaterialPack, type ExportPackResult } from '../store/exportPack';
import { buildSessionMaterial } from '../store/sessionMaterial';
import type { StudyStore } from '../store/studyStore';
import type { DistillTask } from '../../shared/tasks';
import { discoverCourseAssets, resolveCourseDirRel } from './noteAssets';
import {
  parseAdditionalSourcesFromRecord,
  writeDistillNote,
  type DistillAdditionalSourceInput,
  type NormalizedAdditionalSource
} from './distillNote';
import { defaultDraftsDir, draftHashForMarkdown } from '../../plugins/video-distill/aiDraft';
import { getActiveTaskOperation } from '../../plugins/video-distill/taskOperationLease';
import {
  clearVaultPublishIntent,
  discardUnlinkedPublishIntent,
  inspectVaultPublishRecovery,
  readVaultPublishIntent,
  recordExclusiveNoteLinked,
  recordExclusiveNoteProof,
  restoreVaultPublishIntent,
  writeVaultPublishIntent,
  writeVaultPublishReceipt,
  type VaultPublishIntent
} from '../../plugins/video-distill/vaultPublishJournal';
import { isSameLessonUrl } from '../../shared/url';
import {
  assertSafeCourseMocTarget,
  buildBacklinkIndex,
  buildCourseMocMarkdown,
  COURSE_MOC_FILENAME,
  writeCourseMoc,
  type CourseMocInput,
  type CourseMocIssue
} from './courseMoc';
import {
  lintNoteDraft,
  type LintFinding,
  type NoteDraftKind,
  type NoteLintResult
} from './noteLint';
import {
  NotesVault,
  type NoteAssetInput,
  type NoteAssetResult,
  type NoteReadRequest,
  type NoteReadResult,
  type NoteSummary,
  type NoteWriteInput,
  type NoteWriteResult
} from './notesVault';

export interface NoteLintSummary {
  ok: boolean;
  errors: LintFinding[];
  warnings: LintFinding[];
}

/** Additive write payload: historical NoteWriteInput fields plus opt-in lint/issue hints. */
export interface NotesWriteInput extends NoteWriteInput {
  taskId?: string;
  packId?: string;
  /** Optional extra tasks bound to the same shared finished note (N:1). */
  additionalSources?: DistillAdditionalSourceInput[];
  additional_sources?: DistillAdditionalSourceInput[];
  /** Explicit opt-in to replace an AI draft placeholder at the target path. */
  supersedeDraft?: boolean;
  /** Explicit opt-in: refuse the write when noteLint reports any errors. */
  strictLint?: boolean;
  /** Preview only: allow clearly-identified concept diagrams during linting. */
  allowConceptDiagrams?: boolean;
  /** Explicit opt-in to bind and write back a `failed` task with partial usable material (Issue #35). */
  allowPartialAsr?: boolean;
  allow_partial_asr?: boolean;
  /** Open issue ids that a review note must keep mentioning. */
  openIssueIds?: string[];
}

/** Shared JSON write shape for the desktop and demo receivers. */
export function parseNoteWriteRequest(raw: unknown): NotesWriteInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const {
    subject,
    course,
    lesson,
    kind,
    body,
    taskId,
    packId,
    organizedBy,
    sourceMaterial,
    overwrite,
    supersedeDraft,
    strictLint
  } = record;
  if (
    typeof subject !== 'string' ||
    typeof course !== 'string' ||
    typeof lesson !== 'string' ||
    typeof body !== 'string' ||
    (kind !== undefined && kind !== 'other' && kind !== 'preview' && kind !== 'review') ||
    (packId !== undefined &&
      (typeof packId !== 'string' || !packId.trim() || taskId === undefined)) ||
    (taskId !== undefined &&
      (typeof taskId !== 'string' || !taskId.trim() || (kind !== undefined && kind !== 'other')))
  )
    return null;
  const trimmedTaskId = typeof taskId === 'string' ? taskId.trim() : undefined;
  const trimmedPackId = typeof packId === 'string' ? packId.trim() : undefined;
  const hasSnakeExtras =
    Object.prototype.hasOwnProperty.call(record, 'additional_sources') &&
    record.additional_sources !== undefined;
  const hasCamelExtras =
    Object.prototype.hasOwnProperty.call(record, 'additionalSources') &&
    record.additionalSources !== undefined;
  if (hasSnakeExtras && hasCamelExtras) return null;
  const rawExtras = hasSnakeExtras
    ? record.additional_sources
    : hasCamelExtras
      ? record.additionalSources
      : undefined;
  // Let empty additional_sources without taskId flow into notesApi.writeNote so
  // HTTP receivers reject it with 409 rather than bypassing taskless guards.
  const isTasklessEmptyExtras =
    !trimmedTaskId && Array.isArray(rawExtras) && rawExtras.length === 0;
  const parsedAdditional = parseAdditionalSourcesFromRecord(record, trimmedTaskId, trimmedPackId, {
    requirePrimaryTask: !isTasklessEmptyExtras
  });
  if (!parsedAdditional.ok) return null;
  const hasSnakePartial =
    Object.prototype.hasOwnProperty.call(record, 'allow_partial_asr') &&
    record.allow_partial_asr !== undefined;
  const hasCamelPartial =
    Object.prototype.hasOwnProperty.call(record, 'allowPartialAsr') &&
    record.allowPartialAsr !== undefined;
  if (hasSnakePartial && typeof record.allow_partial_asr !== 'boolean') return null;
  if (hasCamelPartial && typeof record.allowPartialAsr !== 'boolean') return null;
  const allowPartialAsr =
    record.allow_partial_asr === true || record.allowPartialAsr === true;
  return {
    subject,
    course,
    lesson,
    kind,
    body,
    taskId: trimmedTaskId,
    packId: trimmedPackId,
    ...(parsedAdditional.sources !== undefined
      ? { additionalSources: parsedAdditional.sources }
      : {}),
    organizedBy: typeof organizedBy === 'string' ? organizedBy : undefined,
    sourceMaterial: typeof sourceMaterial === 'string' ? sourceMaterial : undefined,
    overwrite: overwrite === true,
    supersedeDraft: supersedeDraft === true,
    strictLint: strictLint === true,
    ...(allowPartialAsr ? { allowPartialAsr: true } : {})
  };
}

export interface NotesWriteResult extends NoteWriteResult {
  /** Structured lint outcome attached to every write attempt (blocked or not). */
  lint: NoteLintSummary;
  code?: 'NOTE_LINT_BLOCKED' | 'AI_DRAFT_AT_TARGET' | string;
}

export interface NotesLintRequest {
  subject: string;
  course: string;
  lesson?: string;
  kind: NoteDraftKind;
  body?: string;
  markdown?: string;
  allowConceptDiagrams?: boolean;
  openIssueIds?: string[];
  /** Extra note-relative asset paths (`assets/...`) merged with Vault discovery. */
  availableAssets?: string[];
}

export interface NotesLintReport extends NoteLintResult {
  /** Note-relative asset paths discovered from the Vault course directory. */
  availableAssets: string[];
}

export interface NotesCourseMocRequest {
  subject: string;
  course: string;
  write?: boolean;
  generatedAt?: string;
  openIssues?: CourseMocIssue[];
}

export interface NotesCourseMocResult {
  ok: boolean;
  subject: string;
  course: string;
  relPath: string;
  absPath: string;
  markdown: string;
  written: boolean;
  noteCount: number;
  bytes: number;
  hash: string;
  error?: string;
}

export interface NotesApi {
  getSession: (
    day: string | null,
    scope?: NotesSessionScope
  ) => { ok: boolean; material?: unknown; error?: string };
  writeNote: (input: NotesWriteInput) => NotesWriteResult;
  /** Restricted read-only access to Vault-managed finished notes. */
  readNote: (input: NoteReadRequest) => NoteReadResult;
  writeAsset: (input: NoteAssetInput & { cardId?: string; artifactId?: string }) => NoteAssetResult;
  listNotes: () => NoteSummary[];
  exportPack: (input: NotesExportRequest) => ExportPackResult;
  /** Dry-run lintNoteDraft against the note body + real Vault course assets. */
  lintNote: (input: NotesLintRequest) => NotesLintReport;
  /**
   * Builds (and, with `write: true`, atomically writes) the course `_MOC.md`
   * from the actual Vault notes; lecture notes are only ever read.
   */
  buildCourseMoc: (input: NotesCourseMocRequest) => NotesCourseMocResult;
}

/** Optional scope shared by `/api/notes/session` and `/api/notes/export` (M12). */
export interface NotesSessionScope {
  packId?: string | null;
  courseUrl?: string | null;
  includeAllDay?: boolean;
}

export interface NotesExportRequest extends NotesSessionScope {
  day: string | null;
  subject: string;
  course: string;
  lesson: string;
  /** Explicit consent to embed the private foreground note (default false). */
  includeForegroundNote?: boolean;
}

export interface CreateNotesApiOptions {
  frameFeedback?: FrameFeedbackStore;
  resolveArtifactCardId?: (artifactId: string) => string | undefined;
  store: StudyStore;
  vaultRoot: string;
  defaultDay: () => string;
  exportRoot: string;
  apiBase: () => string;
  onNoteWritten?: () => void;
  /** Fired after a distilled finished note is published so the desk red line records it. */
  onDistillNotePublished?: (task: DistillTask, relPath: string) => void;
  getTask?: (id: string) => DistillTask | null;
  /** Optional audio chunk lookup for partial-ASR rescue eligibility (Issue #35). */
  getTaskAudioChunks?: (
    taskId: string
  ) => ReadonlyArray<{ status: string; segments?: ReadonlyArray<unknown> }>;
}

function readVaultNoteBody(vault: NotesVault, relPath: string): string {
  try {
    return fs.readFileSync(path.join(vault.root, ...relPath.split('/')), 'utf8');
  } catch {
    return '';
  }
}

function validateMocSegment(
  raw: unknown,
  label: string
): { ok: true; value: string } | { ok: false; error: string } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { ok: false, error: `${label} 不能为空` };
  if (value === '.' || value === '..') return { ok: false, error: `${label} 不能是 . 或 ..` };
  if (value.includes('\0') || value.includes('/') || value.includes('\\')) {
    return { ok: false, error: `${label} 不能包含路径分隔符` };
  }
  return { ok: true, value };
}

/**
 * Shared notes read/write contract used by both the Electron receiver (real
 * vault) and the standalone demo server (isolated demo vault).
 */
function archiveAiDraftBackup(
  draftsDir: string,
  taskId: string,
  relPath: string,
  content: string
): string {
  const dir = path.join(draftsDir, 'ai-draft-archive');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeTask = (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
  const base =
    path.posix
      .basename(relPath, '.md')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 60) || 'draft';
  const target = path.join(
    dir,
    `${safeTask}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${base}.md`
  );
  fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return target;
}

function writeMcpDistillNote(
  vault: NotesVault,
  draftsDir: string,
  task: DistillTask,
  input: NoteWriteInput & { packId?: string | null; supersedeDraft?: boolean; allowPartialAsr?: boolean },
  additionalTasks: DistillTask[] = [],
  getTaskAudioChunks?: CreateNotesApiOptions['getTaskAudioChunks']
): NoteWriteResult {
  const allTasks = [task, ...additionalTasks];
  for (const member of allTasks) {
    if (getActiveTaskOperation('video-distill-task', member.id)) {
      return { ok: false, conflict: true, error: '该任务正在运行其他操作，暂不可写入 Vault' };
    }
  }
  const packId = task.packId ?? null;
  if (input.packId !== undefined && input.packId !== packId) {
    return { ok: false, conflict: true, error: `任务 ${task.id} 不属于指定 pack` };
  }
  const distillWriteOptions =
    additionalTasks.length > 0 || input.allowPartialAsr === true || getTaskAudioChunks
      ? {
          ...(additionalTasks.length > 0 ? { additionalTasks } : {}),
          ...(input.allowPartialAsr === true ? { allowPartialAsr: true } : {}),
          ...(getTaskAudioChunks ? { getTaskAudioChunks } : {})
        }
      : undefined;
  try {
    const relPath = vault.noteRelPath(input.subject, input.course, input.lesson, 'other');
    const target = vault.inspectNoteTarget(relPath);
    if (!target.ok) {
      return {
        ok: false,
        conflict: true,
        path: relPath,
        existingRelPath: relPath,
        error: target.error ?? `无法安全读取目标笔记：${relPath}`
      };
    }
    const draftHash = draftHashForMarkdown(input.body ?? input.markdown ?? '');
    const supersedeDraft = input.supersedeDraft === true || input.overwrite === true;

    if (target.exists && target.isAiDraft) {
      if (!supersedeDraft) {
        return {
          ok: false,
          conflict: true,
          code: 'AI_DRAFT_AT_TARGET',
          path: relPath,
          existingPath: relPath,
          existingRelPath: relPath,
          existingHash: target.hash,
          error:
            'exists（目标路径已有 AI 预整理草稿 organized_by=ai-draft，未自动覆盖；如确认用成品笔记替换，请显式传 supersedeDraft:true 或 overwrite:true，不会覆盖用户手工成品笔记）'
        };
      }
      let archivedDraftPath: string | undefined;
      const written = writeDistillNote(vault, task, input, packId, undefined, undefined, {
        ...(distillWriteOptions ?? {}),
        supersedeAiDraft: true,
        onSupersedeAiDraft: (backup) => {
          archivedDraftPath = archiveAiDraftBackup(
            draftsDir,
            task.id,
            backup.relPath,
            backup.content
          );
        }
      });
      if (!written.ok) return written;
      if (!written.reused) {
        // The replaced AI draft may carry its own publish intent/receipt; clear
        // it so mark_task_distilled never deadlocks on a stale file hash.
        clearVaultPublishIntent(draftsDir, task.id, relPath, vault);
      }
      return {
        ...written,
        ...(written.supersededDraft || !written.reused ? { supersededDraft: true } : {}),
        ...(archivedDraftPath ? { archivedDraftPath } : {})
      };
    }

    const existing = inspectVaultPublishRecovery({
      vault,
      draftsDir,
      taskId: task.id,
      livePackId: packId,
      taskStatus: task.status
    });
    for (const extraTask of additionalTasks) {
      const extraExisting = inspectVaultPublishRecovery({
        vault,
        draftsDir,
        taskId: extraTask.id,
        livePackId: extraTask.packId ?? null,
        taskStatus: extraTask.status
      });
      if (
        extraExisting.state === 'conflict' &&
        (extraExisting.intent.proof || extraExisting.intent.receipt)
      ) {
        return {
          ok: false,
          conflict: true,
          ...(extraExisting.relPath ? { existingRelPath: extraExisting.relPath } : {}),
          error: extraExisting.reason
        };
      }
    }

    if (target.exists) {
      // A real published write whose on-disk file changed (e.g. the user edited
      // frontmatter or body) must fail closed: never report success, rotate the
      // receipt, or overwrite the user's revision.
      if (existing.state === 'conflict' && (existing.intent.proof || existing.intent.receipt)) {
        return {
          ok: false,
          conflict: true,
          ...(existing.relPath ? { existingRelPath: existing.relPath } : {}),
          error: existing.reason
        };
      }
      // Existing non-AI note at the target: let writeDistillNote reuse an
      // identical task note or refuse. Never touch publish intents on refusal.
      const written = writeDistillNote(
        vault,
        task,
        input,
        packId,
        undefined,
        undefined,
        distillWriteOptions
      );
      if (!written.ok) return written;
      if (
        written.reused &&
        written.path &&
        existing.state === 'recoverable' &&
        existing.intent.source === 'mcp' &&
        existing.intent.relPath === written.path &&
        existing.draftHash === draftHash
      ) {
        writeVaultPublishReceipt(vault, draftsDir, written.path, task.id, {
          task,
          livePackId: packId
        });
      }
      return written;
    }

    const taskNotes = vault.findDistillNotes(task.id);
    const hasNonDraftNote = taskNotes.some((entry) => !entry.isAiDraft);
    const hasAiDraftNote = taskNotes.some((entry) => entry.isAiDraft);

    if (existing.state === 'conflict') {
      if (!hasAiDraftNote || hasNonDraftNote) {
        return {
          ok: false,
          conflict: true,
          ...(existing.relPath ? { existingRelPath: existing.relPath } : {}),
          error: existing.reason
        };
      }
      // A stale/corrupt intent left behind by a rejected write (or an AI draft
      // at another path) must not deadlock a fresh real note. Do not rotate the
      // old intent here; mark_task_distilled reports the mismatch as warnings.
      return writeDistillNote(vault, task, input, packId, undefined, undefined, distillWriteOptions);
    }

    if (existing.state === 'recoverable') {
      if (
        additionalTasks.length === 0 &&
        existing.intent.source === 'mcp' &&
        existing.intent.relPath === relPath &&
        existing.draftHash === draftHash
      ) {
        writeVaultPublishReceipt(vault, draftsDir, relPath, task.id, {
          task,
          livePackId: packId
        });
        return { ok: true, path: relPath, reused: true };
      }
      // A recoverable intent for another path/body belongs to an AI draft or
      // earlier attempt; write the independent note without rotating it.
      return writeDistillNote(vault, task, input, packId, undefined, undefined, distillWriteOptions);
    }

    if (hasNonDraftNote || additionalTasks.some((m) => vault.findDistillNotes(m.id).some((e) => !e.isAiDraft))) {
      return writeDistillNote(vault, task, input, packId, undefined, undefined, distillWriteOptions);
    }

    // Fresh write: create the publish intent only inside the atomic write's
    // beforeLink hook. A rejected/raced write never leaves or rotates an
    // intent file behind.
    const previousIntent = readVaultPublishIntent(draftsDir, task.id);
    let attemptIntent: VaultPublishIntent | null = null;
    const written = writeDistillNote(
      vault,
      task,
      input,
      packId,
      (proof) => {
        attemptIntent = writeVaultPublishIntent(draftsDir, {
          taskId: task.id,
          packId,
          draftHash,
          generationSeq: 0,
          relPath,
          source: 'mcp',
          vault
        });
        recordExclusiveNoteProof(draftsDir, attemptIntent, proof, vault);
      },
      (proof) => {
        if (attemptIntent) recordExclusiveNoteLinked(draftsDir, attemptIntent, proof);
      },
      distillWriteOptions
    );
    if (!written.ok) {
      if (attemptIntent) {
        const discarded = discardUnlinkedPublishIntent(draftsDir, task.id, vault);
        if (discarded && previousIntent) {
          try {
            restoreVaultPublishIntent(draftsDir, previousIntent);
          } catch {
            // Best effort restore; the rejected write still leaves no new intent.
          }
        }
      }
      return written;
    }
    if (written.reused) return written;
    writeVaultPublishReceipt(vault, draftsDir, written.path ?? relPath, task.id, {
      task,
      livePackId: packId
    });
    return written;
  } catch (error) {
    return {
      ok: false,
      error: `无法保存 Vault 提交凭证：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export function createNotesApi(options: CreateNotesApiOptions): NotesApi {
  const vault = new NotesVault(options.vaultRoot);
  vault.init();
  const resolveDay = (requested: string | null): string =>
    requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : options.defaultDay();

  const lintSummaryOf = (result: NoteLintResult): NoteLintSummary => ({
    ok: result.ok,
    errors: result.errors,
    warnings: result.warnings
  });

  const resolveAvailableAssets = (subject: string, course: string, extra?: string[]): string[] => {
    const discovered = discoverCourseAssets(vault, subject, course);
    const provided = Array.isArray(extra)
      ? extra.filter((asset): asset is string => typeof asset === 'string')
      : [];
    return [...new Set([...discovered, ...provided])].sort();
  };

  return {
    getSession: (requestedDay, scope) => {
      const targetDay = resolveDay(requestedDay);
      const dayCards = options.store.listDay(targetDay);
      if (dayCards.length === 0) return { ok: false, error: `${targetDay} 还没有素材卡片` };
      const courseUrl =
        typeof scope?.courseUrl === 'string' && scope.courseUrl.trim()
          ? scope.courseUrl.trim()
          : undefined;
      const scopedCards =
        courseUrl && scope?.includeAllDay !== true
          ? dayCards.filter((card) => isSameLessonUrl(card.courseUrl, courseUrl))
          : dayCards;
      if (scopedCards.length === 0) {
        return { ok: false, error: `${targetDay} 没有匹配该课程链接的素材卡片` };
      }
      const course = scopedCards[0]?.course ?? '';
      const resolveTaskPackId = (taskId: string): string | null =>
        options.getTask?.(taskId)?.packId ?? null;
      const materialInput = {
        store: options.store,
        vaultRoot: options.vaultRoot,
        day: targetDay,
        subject: '',
        course,
        lesson: course,
        ...(courseUrl ? { courseUrl } : {}),
        ...(typeof scope?.packId === 'string' && scope.packId.trim()
          ? { packId: scope.packId.trim() }
          : {}),
        resolveTaskPackId,
        ...(typeof scope?.includeAllDay === 'boolean' ? { includeAllDay: scope.includeAllDay } : {})
      } as Parameters<typeof buildSessionMaterial>[0];
      return {
        ok: true,
        material: buildSessionMaterial(materialInput)
      };
    },
    writeNote: (input) => {
      const body = input.body ?? input.markdown ?? '';
      const availableAssets = resolveAvailableAssets(input.subject, input.course);
      const lint = lintNoteDraft({
        kind: input.kind ?? 'other',
        body,
        availableAssets,
        openIssueIds: input.openIssueIds,
        allowConceptDiagrams: input.allowConceptDiagrams === true
      });
      const lintSummary = lintSummaryOf(lint);
      if (
        lint.errors.some((finding) => finding.code === 'body.empty') ||
        ((input.taskId || input.strictLint === true) && lint.errors.length > 0)
      ) {
        const codes = [...new Set(lint.errors.map((finding) => finding.code))].join(', ');
        return {
          ok: false,
          code: 'NOTE_LINT_BLOCKED',
          error: `笔记未通过 lint 检查（${lint.errors.length} 个错误：${codes}），未写入 Vault`,
          lint: lintSummary
        };
      }
      const hasAdditionalInput =
        input.additionalSources !== undefined || input.additional_sources !== undefined;
      if (!input.taskId && hasAdditionalInput) {
        return {
          ok: false,
          conflict: true,
          error: '传入 additional_sources 时必须同时提供主任务 taskId',
          lint: lintSummary
        };
      }
      const task = input.taskId ? options.getTask?.(input.taskId) : undefined;
      let additionalTasks: DistillTask[] = [];
      let parsedAdditional: ReturnType<typeof parseAdditionalSourcesFromRecord> = {
        ok: true,
        sources: undefined
      };
      if (hasAdditionalInput) {
        parsedAdditional = parseAdditionalSourcesFromRecord(
          input as unknown as Record<string, unknown>,
          input.taskId,
          input.packId
        );
        if (!parsedAdditional.ok) {
          return { ok: false, conflict: false, error: parsedAdditional.error, lint: lintSummary };
        }
        const normalizedExtras: NormalizedAdditionalSource[] = parsedAdditional.sources ?? [];
        if (input.taskId && task) {
          const seenExtraIds = new Set<string>([task.id]);
          for (const extra of normalizedExtras) {
            const extraTask = options.getTask?.(extra.taskId);
            if (!extraTask) {
              return {
                ok: false,
                error: `附加蒸馏任务不存在：${extra.taskId}`,
                lint: lintSummary
              };
            }
            if (extra.packId !== undefined && (extraTask.packId ?? null) !== extra.packId) {
              return {
                ok: false,
                conflict: true,
                error: `任务 ${extraTask.id} 不属于指定 pack`,
                lint: lintSummary
              };
            }
            if (!seenExtraIds.has(extraTask.id)) {
              seenExtraIds.add(extraTask.id);
              additionalTasks.push(extraTask);
            }
          }
        }
      }
      const allowPartialAsr = input.allowPartialAsr === true || input.allow_partial_asr === true;
      const result = input.taskId
        ? task
          ? writeMcpDistillNote(
              vault,
              defaultDraftsDir(options.store.root),
              task,
              { ...input, allowPartialAsr },
              additionalTasks,
              options.getTaskAudioChunks
            )
          : { ok: false, error: '蒸馏任务不存在' }
        : vault.writeNote({
            ...input,
            overwrite: false,
            mode: 'create',
            expectedHash: undefined,
            preserveDistillBinding: true
          });
      if (result.ok && !result.reused) options.onNoteWritten?.();
      if (result.ok && task && typeof result.path === 'string' && result.path) {
        for (const member of [task, ...additionalTasks]) {
          options.onDistillNotePublished?.(member, result.path);
        }
      }
      return { ...result, lint: lintSummary };
    },
    readNote: (input) => vault.readNote(input),
    writeAsset: (input) => {
      const result = vault.writeNoteAsset(input);
      if (result.ok && (input.cardId || input.artifactId)) {
        options.frameFeedback?.record('note_cited', () => {
          const explicitCardId = input.cardId?.trim();
          const artifactCardId = input.artifactId
            ? options.resolveArtifactCardId?.(input.artifactId.trim())
            : undefined;
          if (input.artifactId && (!artifactCardId || (explicitCardId && artifactCardId !== explicitCardId))) {
            return null;
          }
          const cardId = artifactCardId || explicitCardId;
          const card = cardId ? options.store.readCardWithMeta(cardId) : null;
          if (!card) return null;
          return {
            card,
            task: card.taskId ? options.getTask?.(card.taskId) : undefined,
            imagePath: () => options.store.resolveAsset(card.image)
          };
        });
      }
      return result;
    },
    listNotes: () => vault.listNotes(),
    lintNote: (input) => {
      const availableAssets = resolveAvailableAssets(
        input.subject,
        input.course,
        input.availableAssets
      );
      const result = lintNoteDraft({
        kind: input.kind,
        body: input.body ?? input.markdown ?? '',
        availableAssets,
        openIssueIds: input.openIssueIds,
        allowConceptDiagrams: input.allowConceptDiagrams === true
      });
      return { ...lintSummaryOf(result), availableAssets };
    },
    buildCourseMoc: (input) => {
      const subjectCheck = validateMocSegment(input?.subject, '学科');
      const courseCheck = validateMocSegment(input?.course, '课程');
      const failure = (error: string): NotesCourseMocResult => ({
        ok: false,
        subject: typeof input?.subject === 'string' ? input.subject.trim() : '',
        course: typeof input?.course === 'string' ? input.course.trim() : '',
        relPath: '',
        absPath: '',
        markdown: '',
        written: false,
        noteCount: 0,
        bytes: 0,
        hash: '',
        error
      });
      if (!subjectCheck.ok) return failure(subjectCheck.error);
      if (!courseCheck.ok) return failure(courseCheck.error);
      const subject = subjectCheck.value;
      const course = courseCheck.value;
      const courseDirRel = resolveCourseDirRel(vault, subject, course);
      if (!courseDirRel) return failure('学科或课程不合法');
      try {
        if (input.write === true) {
          assertSafeCourseMocTarget(vault.root, subject, course);
        }
        const notes = vault
          .listNotes()
          .filter(
            (note) =>
              note.relPath.startsWith(`${courseDirRel}/`) &&
              path.posix.basename(note.relPath) !== COURSE_MOC_FILENAME
          );
        const backlinks = buildBacklinkIndex(
          notes.map((note) => ({
            relPath: note.relPath,
            title: note.title,
            body: readVaultNoteBody(vault, note.relPath)
          }))
        );
        const mocInput: CourseMocInput = {
          subject,
          course,
          notes,
          backlinks,
          ...(input.openIssues !== undefined ? { openIssues: input.openIssues } : {}),
          ...(typeof input.generatedAt === 'string' && input.generatedAt.trim()
            ? { generatedAt: input.generatedAt }
            : {})
        };
        const markdown = buildCourseMocMarkdown(mocInput);
        const targetRelPath = path.posix.join('notes', subject, course, COURSE_MOC_FILENAME);
        const targetAbsPath = path.join(vault.root, ...targetRelPath.split('/'));
        if (input.write !== true) {
          const buffer = Buffer.from(markdown, 'utf8');
          return {
            ok: true,
            subject,
            course,
            relPath: targetRelPath,
            absPath: targetAbsPath,
            markdown,
            written: false,
            noteCount: notes.length,
            bytes: buffer.length,
            hash: crypto.createHash('sha256').update(buffer).digest('hex')
          };
        }
        const written = writeCourseMoc(vault.root, mocInput);
        if (!written.ok) {
          return {
            ...failure(written.error ?? '写入课程地图失败'),
            relPath: written.relPath,
            absPath: written.absPath
          };
        }
        options.onNoteWritten?.();
        return {
          ok: true,
          subject,
          course,
          relPath: written.relPath,
          absPath: written.absPath,
          markdown,
          written: true,
          noteCount: notes.length,
          bytes: written.bytes,
          hash: written.hash
        };
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
    exportPack: (input) => {
      const courseUrl =
        typeof input.courseUrl === 'string' && input.courseUrl.trim()
          ? input.courseUrl.trim()
          : undefined;
      const packId =
        typeof input.packId === 'string' && input.packId.trim() ? input.packId.trim() : undefined;
      return exportMaterialPack({
        store: options.store,
        vaultRoot: options.vaultRoot,
        day: resolveDay(input.day),
        subject: input.subject,
        course: input.course,
        lesson: input.lesson,
        ...(courseUrl ? { courseUrl } : {}),
        ...(packId ? { packId } : {}),
        ...(typeof input.includeAllDay === 'boolean' ? { includeAllDay: input.includeAllDay } : {}),
        ...(input.includeForegroundNote === true ? { includeForegroundNote: true } : {}),
        resolveTaskPackId: (taskId: string) => options.getTask?.(taskId)?.packId ?? null,
        exportRoot: options.exportRoot,
        apiBase: options.apiBase()
      });
    }
  };
}
