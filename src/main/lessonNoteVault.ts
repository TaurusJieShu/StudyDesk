import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  rewriteCardImageRefs,
  VAULT_OVERWRITE_CONFLICT_ERROR,
  type CardImageAsset,
  type NotesVault,
  type VaultWrittenAsset
} from '../entities/notes/notesVault';
import type { StudyStore } from '../entities/store/studyStore';
import type { LessonNoteActionResult, SaveLessonNoteToVaultInput } from '../shared/lessonNote';

export interface SaveLessonNoteToVaultDeps {
  store: StudyStore;
  notesVault: NotesVault;
}

export type SaveLessonNoteVaultMode = 'create' | 'new_copy' | 'overwrite';

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function noteAbsPath(vault: NotesVault, relPath: string): string {
  return path.join(vault.root, ...relPath.split('/'));
}

/** Ignores the volatile `organized_at` stamp when comparing notes for idempotent re-save. */
function comparableNote(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/^organized_at: .*$/m, 'organized_at: <volatile>')
    .trimEnd();
}

function resolveMode(raw: Partial<SaveLessonNoteToVaultInput>): SaveLessonNoteVaultMode {
  if (raw.mode === 'new_copy' || raw.mode === 'overwrite') return raw.mode;
  return raw.overwrite === true ? 'overwrite' : 'create';
}

function imageExtensionFor(relativePath: string): 'png' | 'jpg' | null {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.png')) return 'png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpg';
  return null;
}

/** R1: restores the vault to its pre-save asset set after a failed note commit. */
function rollbackWrittenAssets(vault: NotesVault, assets: VaultWrittenAsset[]): void {
  for (const asset of [...assets].reverse()) {
    try {
      const absPath = noteAbsPath(vault, asset.relPath);
      if (asset.created) {
        fs.rmSync(absPath, { force: true });
      } else if (asset.previous) {
        fs.writeFileSync(absPath, asset.previous);
      }
    } catch {
      // Best-effort rollback; never mask the note write error.
    }
  }
}

export function resolveVaultCardImage(store: StudyStore, cardId: string): CardImageAsset | null {
  let card: ReturnType<StudyStore['readCardWithMeta']>;
  try {
    card = store.readCardWithMeta(cardId);
  } catch {
    return null;
  }
  if (!card) return null;
  const candidates: string[] = [];
  if (card.image) candidates.push(card.image);
  if (card.day) {
    candidates.push(`assets/${card.day}/${card.id}.png`, `assets/${card.day}/${card.id}.jpg`);
  }
  for (const relativePath of candidates) {
    const extension = imageExtensionFor(relativePath);
    if (!extension) continue;
    try {
      const absPath = store.resolveAsset(relativePath);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
      const buffer = fs.readFileSync(absPath);
      if (buffer.length === 0) continue;
      return { cardId, buffer, extension };
    } catch {
      // Try the next candidate (e.g. a legacy .png record with a .jpg file on disk).
    }
  }
  return null;
}

/**
 * Shared implementation for `IPC.LessonNoteSaveToVault`. Copies referenced
 * card screenshots into the vault and rewrites their links before writing the
 * note; the private foreground note keeps its original `studydesk-card:` refs.
 */
export function saveLessonNoteToVault(
  deps: SaveLessonNoteToVaultDeps,
  raw: Partial<SaveLessonNoteToVaultInput>
): LessonNoteActionResult {
  const courseUrl = typeof raw.courseUrl === 'string' ? raw.courseUrl.trim() : '';
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : '';
  const course = typeof raw.course === 'string' ? raw.course.trim() : '';
  const lesson = typeof raw.lesson === 'string' ? raw.lesson.trim() : '';
  const markdown = typeof raw.markdown === 'string' ? raw.markdown : '';
  if (!courseUrl || !subject || !course || !lesson) {
    return { ok: false, error: 'courseUrl、学科、课程、讲次都不能为空' };
  }
  if (!markdown.trim()) return { ok: false, error: 'Markdown 内容不能为空' };
  try {
    const mode = resolveMode(raw);
    const expectedHash =
      typeof raw.expectedHash === 'string' && raw.expectedHash.trim()
        ? raw.expectedHash.trim().toLowerCase()
        : undefined;
    const targetRelPath = deps.notesVault.noteRelPath(subject, course, lesson, 'other');
    const targetAbsPath = noteAbsPath(deps.notesVault, targetRelPath);

    // Dry rewrite validates referenced card images and predicts the note body
    // without writing any vault assets before the conflict check passes.
    const dryRewritten = rewriteCardImageRefs(deps.notesVault, markdown, {
      subject,
      course,
      resolveCardImage: (cardId) => resolveVaultCardImage(deps.store, cardId),
      dryRun: true
    });
    if (!dryRewritten.ok) {
      return { ok: false, error: dryRewritten.error ?? '卡片图片写入 Vault 失败' };
    }

    const predictedMarkdown = deps.notesVault.composeMarkdown({
      subject,
      course,
      lesson,
      kind: 'other',
      markdown: dryRewritten.markdown,
      organizedBy: 'user'
    });

    let existingRaw: Buffer | null = null;
    let existingHash: string | undefined;
    try {
      if (fs.existsSync(targetAbsPath) && fs.statSync(targetAbsPath).isFile()) {
        existingRaw = fs.readFileSync(targetAbsPath);
        existingHash = sha256Hex(existingRaw);
      }
    } catch (error) {
      return {
        ok: false,
        error: `读取现有 Vault 笔记失败：${error instanceof Error ? error.message : String(error)}`
      };
    }

    let finalVariant = 1;
    let identicalExisting = false;
    let expectedHashMatched = false;
    if (existingRaw && existingHash) {
      expectedHashMatched = expectedHash !== undefined && expectedHash === existingHash;
      if (mode === 'overwrite') {
        // R1: overwrite is bound to the exact revision the user reviewed —
        // a missing or stale expectedHash is always refused.
        if (!expectedHashMatched) {
          return {
            ok: false,
            conflict: true,
            existingRelPath: targetRelPath,
            existingHash,
            error: VAULT_OVERWRITE_CONFLICT_ERROR
          };
        }
      } else if (expectedHash !== undefined && !expectedHashMatched) {
        return {
          ok: false,
          conflict: true,
          existingRelPath: targetRelPath,
          existingHash,
          error: VAULT_OVERWRITE_CONFLICT_ERROR
        };
      }
      identicalExisting =
        comparableNote(existingRaw.toString('utf8')) === comparableNote(predictedMarkdown);
      if (!identicalExisting && !expectedHashMatched) {
        if (mode === 'new_copy') {
          let picked: { relPath: string; variant: number } | null = null;
          for (let variant = 2; variant <= 999; variant += 1) {
            const candidate = deps.notesVault.noteRelPath(
              subject,
              course,
              lesson,
              'other',
              variant
            );
            if (!fs.existsSync(noteAbsPath(deps.notesVault, candidate))) {
              picked = { relPath: candidate, variant };
              break;
            }
          }
          if (!picked) {
            return {
              ok: false,
              error: `无法为 ${targetRelPath} 找到可用的副本序号（已尝试 -2..-999）`
            };
          }
          finalVariant = picked.variant;
        } else if (mode !== 'overwrite') {
          return {
            ok: false,
            conflict: true,
            existingRelPath: targetRelPath,
            existingHash,
            error: `已存在同名 Vault 笔记且内容不同（可能被 Obsidian 或外部工具修改）：${targetRelPath}。请使用 mode:"new_copy" 另存副本，或传 expectedHash / overwrite:true 显式覆盖`
          };
        }
      }
    }

    // R1: attachments are written first but tracked so any conflict or note
    // write failure removes only the files this save created (or restores the
    // previous bytes of assets it overwrote).
    const writtenAssets: VaultWrittenAsset[] = [];
    const rewritten = rewriteCardImageRefs(deps.notesVault, markdown, {
      subject,
      course,
      resolveCardImage: (cardId) => resolveVaultCardImage(deps.store, cardId),
      onAssetWritten: (asset) => writtenAssets.push(asset)
    });
    if (!rewritten.ok) {
      rollbackWrittenAssets(deps.notesVault, writtenAssets);
      return { ok: false, error: rewritten.error ?? '卡片图片写入 Vault 失败' };
    }
    // R1: never re-read the target after writing attachments to mint an
    // overwrite authorization. `overwrite` keeps the user-confirmed H1; the
    // non-overwrite branches may only overwrite a target whose hash was
    // verified before the attachments were written. A same-name file created
    // concurrently is refused by writeNote's atomic exclusive create.
    let writeMode: 'create' | 'overwrite' = 'create';
    let writeExpectedHash: string | undefined;
    if (mode === 'overwrite') {
      writeMode = 'overwrite';
      writeExpectedHash = expectedHash;
    } else if (finalVariant === 1 && existingHash && (identicalExisting || expectedHashMatched)) {
      writeMode = 'overwrite';
      writeExpectedHash = existingHash;
    }
    const written = deps.notesVault.writeNote({
      subject,
      course,
      lesson,
      kind: 'other',
      markdown: rewritten.markdown,
      organizedBy: 'user',
      mode: writeMode,
      overwrite: writeMode === 'overwrite',
      ...(writeExpectedHash !== undefined ? { expectedHash: writeExpectedHash } : {}),
      variant: finalVariant
    });
    if (!written.ok || !written.path) {
      rollbackWrittenAssets(deps.notesVault, writtenAssets);
      if (written.conflict) {
        return {
          ok: false,
          conflict: true,
          existingRelPath: written.existingRelPath ?? written.path ?? targetRelPath,
          ...(written.existingHash ? { existingHash: written.existingHash } : {}),
          error: written.error ?? VAULT_OVERWRITE_CONFLICT_ERROR
        };
      }
      return { ok: false, error: written.error ?? '写入 Vault 失败' };
    }
    // R3: only link the Vault path — the DB `markdown` may already hold a
    // newer draft saved by another window and must never be overwritten here.
    // `markdown` seeds the row only when the lesson has no record yet.
    const note = deps.store.setLessonNoteVaultPath(courseUrl, written.path, markdown);
    if (!note) {
      return { ok: false, error: '关联 Vault 笔记路径失败（无效的 courseUrl）' };
    }
    return {
      ok: true,
      note,
      relPath: written.path,
      absPath: path.join(deps.notesVault.root, ...written.path.split('/')),
      ...(existingHash ? { existingHash } : {})
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
