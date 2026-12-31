import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { recordDistilledCredentialInDb } from '../entities/desk/service';
import { runImmediate } from '../entities/desk/schema';
import {
  matchVaultDistillNote,
  scanVaultDistillNotes
} from '../entities/desk/sourceIdentity';
import {
  resolveVaultHostedVideoPath,
  verifyVaultHostedVideoSha256,
  withVaultVideoLock
} from '../entities/notes/vaultVideoStorage';
import { isInsideStorePath, isSafeStoreRelativePath } from '../entities/store/studyStore';
import { buildThumbCacheKey, THUMB_CACHE_MAX_WIDTH } from '../entities/store/thumbCache';
import { isTaskOperationActive } from '../plugins/video-distill/taskOperationLease';
import { evaluateAgentRemovalWindow } from './agentOperationPolicy';

type Row = Record<string, unknown>;

export const REMOVED_PACK_IDS_META_KEY = 'removed_pack_ids';

const VIDEO_DISTILL_LEASE_SCOPE = 'video-distill-task';
const AUTO_VISUAL_CAPTURE_SOURCES: ReadonlySet<string> = new Set([
  'web-auto-start',
  'web-auto-sample',
  'web-gap-backfill',
  'local-auto-sample',
  'extension-auto'
]);
const AUTO_AUDIO_CAPTURE_SOURCES: ReadonlySet<string> = new Set([
  'audio-companion',
  'extension-audio'
]);
const MANUAL_CAPTURE_SOURCES: ReadonlySet<string> = new Set([
  'manual-crop',
  'manual-frame',
  'manual-add-frame',
  'inline-image',
  'extension-capture'
]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type TaskRemovalActor = 'agent' | 'desktop';

export type TaskRemovalVideoResult =
  | 'kept'
  | 'trashed'
  | 'retained_external'
  | 'retained_shared'
  | 'retained_missing'
  | 'retained_invalid'
  | 'trash_unavailable'
  | 'trash_failed';

export interface RemoveVideoTaskInput {
  taskId: string;
  actor: TaskRemovalActor;
  deleteVideo?: boolean;
  nowMs?: number;
}

export interface RemoveVideoTaskSuccess {
  ok: true;
  task_id: string;
  removed: true;
  deleted_frames: number;
  deleted_audio_chunks: number;
  video_result: TaskRemovalVideoResult;
  can_restart: true;
  warning?: string;
}

export interface RemoveVideoTaskFailure {
  ok: false;
  status: 400 | 403 | 404 | 409 | 500;
  code:
    | 'INVALID_INPUT'
    | 'TASK_NOT_FOUND'
    | 'AGENT_WINDOW_EXPIRED'
    | 'TASK_DISTILLED'
    | 'TASK_BUSY'
    | 'UNSUPPORTED_TASK_KIND'
    | 'INTERNAL_ERROR';
  error: string;
  mutable_until?: string | null;
}

export type RemoveVideoTaskResult = RemoveVideoTaskSuccess | RemoveVideoTaskFailure;

export interface TaskRemovalDeps {
  /** Shared SQLite connection (cards / distill_tasks / task_audio_chunks / study_desk_items / vpm_meta). */
  db: DatabaseSync;
  /** Optional StudyStore root directory for best-effort cleanup of images/WAV/sidecar/drafts. */
  storeRoot?: string | null;
  /** Optional thumbnail disk-cache directory (`<userData>/cache/thumbs`). */
  thumbCacheDir?: string | null;
  /** Optional Vault root resolver (for note binding checks & managed Vault video cleanup). */
  vaultRoot?: string | null | (() => string | null | undefined);
  /** Configured `settings.agent.mutableWindowHours` (defaults to 1). */
  agentMutableWindowHours?: number | (() => number);
  /** Optional predicate for active capture session / ASR / pipeline state. */
  isTaskBusy?: (taskId: string) => boolean | { busy: boolean; reason?: string };
  /** Optional unsaved lesson-note reference lookup per cardId. */
  getActiveNoteRefs?: (cardId: string) => readonly string[];
  /** Controlled OS trash function (never falls back to unlinkSync). */
  trashItem?: (absPath: string) => Promise<void>;
  /** Optional clock override. */
  now?: () => Date;
  /** Optional callback invoked only after the DB transaction commits. */
  onRemoved?: (result: RemoveVideoTaskSuccess) => void;
}

interface TaskRow {
  id: string;
  kind: string;
  packId: string | null;
  status: string;
  previewPhase: string | null;
  day: string;
  createdAt: string | null;
  videoStorage: string;
  vaultVideoRelPath: string | null;
  vaultVideoSha256: string | null;
  vaultVideoBytes: number | null;
}

interface CardCandidateRow {
  id: string;
  day: string;
  track: string;
  image: string;
  audio: string | null;
  note: string;
  archived: number;
  audioOnly: number;
  hasImage: number;
  captureSource: string | null;
  userFrameValue: string | null;
}

interface DeletedCardCleanupInfo {
  id: string;
  day: string;
  image: string;
  audio: string | null;
}

interface VideoTrashPlan {
  result: TaskRemovalVideoResult;
  eligible: boolean;
  absPath: string | null;
  relPath: string | null;
  sha256: string | null;
  bytes: number | null;
  stat: fs.BigIntStats | null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nullableNonNegativeInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName)
  );
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeDraftTaskId(taskId: string): string {
  return (taskId || 'task').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function realPathOrNull(candidate: string | null | undefined): string | null {
  if (!candidate || typeof candidate !== 'string' || !candidate.trim()) return null;
  if (!path.isAbsolute(candidate.trim())) return null;
  try {
    return fs.realpathSync(candidate.trim());
  } catch {
    return null;
  }
}

function resolveVaultRoot(
  source: TaskRemovalDeps['vaultRoot']
): string | null {
  if (typeof source === 'function') {
    try {
      return nullableString(source());
    } catch {
      return null;
    }
  }
  return nullableString(source);
}

function resolveWindowHours(source: TaskRemovalDeps['agentMutableWindowHours']): number {
  if (typeof source === 'function') return source();
  if (typeof source === 'number') return source;
  return 1;
}

const REMOVABLE_VIDEO_TASK_KINDS: ReadonlySet<string> = new Set([
  'web_distill',
  'local_video'
]);

function parsePreviewPhase(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as { phase?: unknown };
    return typeof parsed?.phase === 'string' && parsed.phase.trim() ? parsed.phase.trim() : null;
  } catch {
    return null;
  }
}

function readTaskRow(db: DatabaseSync, taskId: string): TaskRow | null {
  if (!hasTable(db, 'distill_tasks')) return null;
  const cols = new Set(
    (db.prepare('PRAGMA table_info(distill_tasks)').all() as Row[]).map((col) => String(col.name))
  );
  const selectPreview = cols.has('preview_json') ? ', preview_json' : '';
  const row = db
    .prepare(
      `SELECT id, kind, pack_id, status, day, created_at, video_storage,
              vault_video_rel_path, vault_video_sha256, vault_video_bytes${selectPreview}
       FROM distill_tasks WHERE id = ? LIMIT 1`
    )
    .get(taskId) as Row | undefined;
  if (!row) return null;
  return {
    id: String(row.id ?? ''),
    kind: typeof row.kind === 'string' ? row.kind.trim() : '',
    packId: nullableString(row.pack_id),
    status: String(row.status ?? ''),
    previewPhase: cols.has('preview_json') ? parsePreviewPhase(row.preview_json) : null,
    day: String(row.day ?? ''),
    createdAt: nullableString(row.created_at),
    videoStorage: nullableString(row.video_storage) ?? 'external',
    vaultVideoRelPath: nullableString(row.vault_video_rel_path),
    vaultVideoSha256: nullableString(row.vault_video_sha256),
    vaultVideoBytes: nullableNonNegativeInt(row.vault_video_bytes)
  };
}

/** Reads previously removed task pack IDs recorded in `vpm_meta`. */
export function readRemovedPackIds(db: DatabaseSync): string[] {
  if (!hasTable(db, 'vpm_meta')) return [];
  const row = db
    .prepare('SELECT value FROM vpm_meta WHERE key = ? LIMIT 1')
    .get(REMOVED_PACK_IDS_META_KEY) as Row | undefined;
  return parseStringArray(row?.value);
}

function recordRemovedPackId(db: DatabaseSync, packId: string, nowMs: number): void {
  const trimmed = packId.trim();
  if (!trimmed) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS vpm_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated INTEGER NOT NULL
    )
  `);
  const existing = new Set(readRemovedPackIds(db));
  existing.add(trimmed);
  db.prepare(
    `INSERT INTO vpm_meta (key, value, updated) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`
  ).run(REMOVED_PACK_IDS_META_KEY, JSON.stringify([...existing]), Math.floor(nowMs));
}

function hasDistilledBinding(
  db: DatabaseSync,
  task: TaskRow,
  vaultRoot: string | null
): boolean {
  if (task.status === 'distilled') return true;
  if (hasTable(db, 'study_desk_items')) {
    const deskRow = task.packId
      ? db
          .prepare(
            `SELECT 1 FROM study_desk_items
             WHERE (task_id = ? OR pack_id = ?)
               AND (distilled_at IS NOT NULL OR note_rel_path IS NOT NULL)
             LIMIT 1`
          )
          .get(task.id, task.packId)
      : db
          .prepare(
            `SELECT 1 FROM study_desk_items
             WHERE task_id = ?
               AND (distilled_at IS NOT NULL OR note_rel_path IS NOT NULL)
             LIMIT 1`
          )
          .get(task.id);
    if (deskRow) return true;
  }
  if (vaultRoot) {
    const noteIndex = scanVaultDistillNotes(vaultRoot);
    const match = matchVaultDistillNote(noteIndex, {
      taskId: task.id,
      packId: task.packId
    });
    if (match.status === 'verified' || match.status === 'conflict') return true;
  }
  return false;
}

function detectBusyReason(
  db: DatabaseSync,
  task: TaskRow,
  deps: TaskRemovalDeps
): string | null {
  const isIdleAwaitingStrategy =
    task.status === 'preparing' && task.previewPhase === 'awaiting_strategy';
  if (task.status === 'queued' || (task.status === 'preparing' && !isIdleAwaitingStrategy)) {
    return '任务仍在排队或运行中，请先停止或取消后再移除';
  }
  if (isTaskOperationActive(VIDEO_DISTILL_LEASE_SCOPE, task.id)) {
    return '任务仍有活跃的转写或处理流程，请先停止或取消后再移除';
  }
  if (hasTable(db, 'prepare_batch_items')) {
    const activeBatchItem = db
      .prepare(
        `SELECT 1 FROM prepare_batch_items
         WHERE task_id = ? AND status IN ('downloading', 'recording', 'transcribing')
         LIMIT 1`
      )
      .get(task.id);
    if (activeBatchItem) {
      return '任务仍在后台准备队列中运行，请先停止或取消后再移除';
    }
  }
  if (deps.isTaskBusy) {
    const verdict = deps.isTaskBusy(task.id);
    if (verdict === true) {
      return '任务仍有活跃会话或转写流程，请先停止或取消后再移除';
    }
    if (verdict && typeof verdict === 'object' && verdict.busy) {
      return verdict.reason?.trim() || '任务仍有活跃会话或转写流程，请先停止或取消后再移除';
    }
  }
  return null;
}

function isVaultVideoShared(
  db: DatabaseSync,
  taskId: string,
  relPath: string,
  targetReal: string
): boolean {
  const otherTasks = db
    .prepare(
      'SELECT id, vault_video_rel_path, local_path, source_original_path FROM distill_tasks WHERE id <> ?'
    )
    .all(taskId) as Row[];
  for (const row of otherTasks) {
    const otherRel = nullableString(row.vault_video_rel_path);
    if (otherRel === relPath) return true;
    const localReal = realPathOrNull(nullableString(row.local_path));
    if (localReal && localReal === targetReal) return true;
    const originalReal = realPathOrNull(nullableString(row.source_original_path));
    if (originalReal && originalReal === targetReal) return true;
  }

  if (hasTable(db, 'study_desk_items')) {
    const survivingDeskItems = db
      .prepare(
        `SELECT task_id, hidden, claim_id, distilled_at, note_rel_path, vault_rel_path, local_path
         FROM study_desk_items
         WHERE vault_rel_path IS NOT NULL OR local_path IS NOT NULL`
      )
      .all() as Row[];
    for (const row of survivingDeskItems) {
      // Pure system-only placeholders for this exact unfinished task are deleted
      // inside the same transaction, so they do not retain the Vault video.
      const isSystemPlaceholderForThisTask =
        nullableString(row.task_id) === taskId &&
        Number(row.hidden) === 1 &&
        (row.claim_id === 'credential' || row.claim_id === 'needs_source_link') &&
        nullableString(row.distilled_at) === null &&
        nullableString(row.note_rel_path) === null;
      if (isSystemPlaceholderForThisTask) continue;
      if (nullableString(row.vault_rel_path) === relPath) return true;
      const localReal = realPathOrNull(nullableString(row.local_path));
      if (localReal && localReal === targetReal) return true;
    }
  }

  return false;
}

function emptyVideoPlan(result: TaskRemovalVideoResult): VideoTrashPlan {
  return {
    result,
    eligible: false,
    absPath: null,
    relPath: null,
    sha256: null,
    bytes: null,
    stat: null
  };
}

async function prepareVideoTrashPlan(
  db: DatabaseSync,
  task: TaskRow,
  vaultRoot: string | null,
  deleteVideo: boolean
): Promise<VideoTrashPlan> {
  if (!deleteVideo) return emptyVideoPlan('kept');
  if (task.videoStorage !== 'vault-copy' && task.videoStorage !== 'vault-move') {
    return emptyVideoPlan('retained_external');
  }
  if (!vaultRoot || !task.vaultVideoRelPath) return emptyVideoPlan('retained_invalid');
  const resolved = resolveVaultHostedVideoPath(vaultRoot, task.vaultVideoRelPath);
  if (!resolved.ok) return emptyVideoPlan('retained_invalid');
  if (!resolved.exists) return emptyVideoPlan('retained_missing');

  let initialStat: fs.BigIntStats;
  let targetReal: string;
  try {
    initialStat = fs.lstatSync(resolved.absPath, { bigint: true });
    if (initialStat.isSymbolicLink() || !initialStat.isFile() || initialStat.size <= 0n) {
      return emptyVideoPlan('retained_invalid');
    }
    targetReal = fs.realpathSync(resolved.absPath);
  } catch {
    return emptyVideoPlan('retained_invalid');
  }

  if (isVaultVideoShared(db, task.id, resolved.relPath, targetReal)) {
    return emptyVideoPlan('retained_shared');
  }
  if (!task.vaultVideoSha256) return emptyVideoPlan('retained_invalid');

  const verified = await verifyVaultHostedVideoSha256(
    vaultRoot,
    resolved.relPath,
    task.vaultVideoSha256,
    task.vaultVideoBytes
  );
  if (!verified.ok || verified.absPath !== resolved.absPath) {
    return emptyVideoPlan('retained_invalid');
  }

  let finalStat: fs.BigIntStats;
  try {
    finalStat = fs.lstatSync(verified.absPath, { bigint: true });
  } catch {
    return emptyVideoPlan('retained_invalid');
  }
  if (
    finalStat.isSymbolicLink() ||
    !finalStat.isFile() ||
    finalStat.dev !== initialStat.dev ||
    finalStat.ino !== initialStat.ino ||
    finalStat.size !== initialStat.size
  ) {
    return emptyVideoPlan('retained_invalid');
  }

  return {
    result: 'trashed',
    eligible: true,
    absPath: verified.absPath,
    relPath: resolved.relPath,
    sha256: verified.sha256,
    bytes: verified.bytes,
    stat: finalStat
  };
}

function isAutoOwnedCardEligible(card: CardCandidateRow): boolean {
  if (card.track !== 'distill') return false;
  if (card.archived !== 0) return false;
  if (card.userFrameValue !== null) return false;
  if (card.note.trim().length > 0) return false;
  const source = card.captureSource ?? '';
  if (MANUAL_CAPTURE_SOURCES.has(source)) return false;
  const isAutoVisual =
    card.hasImage !== 0 && card.audioOnly === 0 && AUTO_VISUAL_CAPTURE_SOURCES.has(source);
  const isAutoAudioPlaceholder =
    card.audioOnly === 1 || card.hasImage === 0 || AUTO_AUDIO_CAPTURE_SOURCES.has(source);
  return isAutoVisual || isAutoAudioPlaceholder;
}

function collectReferencedCardIds(
  db: DatabaseSync,
  taskId: string,
  candidateIds: readonly string[],
  getActiveNoteRefs?: TaskRemovalDeps['getActiveNoteRefs']
): Set<string> {
  const protectedIds = new Set<string>();
  if (candidateIds.length === 0) return protectedIds;
  const candidateSet = new Set(candidateIds);
  const placeholders = candidateIds.map(() => '?').join(', ');

  if (getActiveNoteRefs) {
    for (const cardId of candidateIds) {
      if ((getActiveNoteRefs(cardId) ?? []).length > 0) {
        protectedIds.add(cardId);
      }
    }
  }

  if (hasTable(db, 'lesson_notes')) {
    const notes = db.prepare('SELECT markdown FROM lesson_notes').all() as Row[];
    for (const cardId of candidateIds) {
      if (protectedIds.has(cardId)) continue;
      const pattern = new RegExp(`studydesk-card:${escapeRegExp(cardId)}(?![A-Za-z0-9._-])`);
      if (notes.some((row) => pattern.test(String(row.markdown ?? '')))) {
        protectedIds.add(cardId);
      }
    }
  }

  if (hasTable(db, 'vpm_artifacts')) {
    const rows = db
      .prepare(`SELECT card_id FROM vpm_artifacts WHERE card_id IN (${placeholders})`)
      .all(...candidateIds) as Row[];
    for (const row of rows) {
      const cardId = nullableString(row.card_id);
      if (cardId) protectedIds.add(cardId);
    }
  }

  for (const table of ['vpm_evidence', 'vpm_issues'] as const) {
    if (!hasTable(db, table)) continue;
    const rows = db.prepare(`SELECT data FROM ${table}`).all() as Row[];
    const texts = rows.map((row) => String(row.data ?? ''));
    if (texts.length === 0) continue;
    for (const cardId of candidateIds) {
      if (protectedIds.has(cardId)) continue;
      const pattern = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(cardId)}(?![A-Za-z0-9._-])`);
      if (texts.some((text) => pattern.test(text))) {
        protectedIds.add(cardId);
      }
    }
  }

  if (hasTable(db, 'task_audio_chunks')) {
    const sharedChunks = db
      .prepare(
        `SELECT DISTINCT card_id FROM task_audio_chunks
         WHERE task_id <> ? AND card_id IN (${placeholders})`
      )
      .all(taskId, ...candidateIds) as Row[];
    for (const row of sharedChunks) {
      const cardId = nullableString(row.card_id);
      if (cardId) protectedIds.add(cardId);
    }
  }

  if (hasTable(db, 'distill_tasks')) {
    const otherTasks = db
      .prepare('SELECT card_ids_json, audio_card_ids_json FROM distill_tasks WHERE id <> ?')
      .all(taskId) as Row[];
    for (const row of otherTasks) {
      for (const referencedId of [
        ...parseStringArray(row.card_ids_json),
        ...parseStringArray(row.audio_card_ids_json)
      ]) {
        if (candidateSet.has(referencedId)) protectedIds.add(referencedId);
      }
    }
  }

  return protectedIds;
}

function isAssetReferencedBySurvivingRecord(
  db: DatabaseSync,
  relativePath: string,
  excludedCardId: string | null
): boolean {
  const raw = relativePath.trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const assetRel = normalized.endsWith('.meta.json')
    ? normalized.slice(0, -'.meta.json'.length)
    : normalized;
  if (!assetRel) return false;
  const candidateRels = new Set<string>([assetRel]);
  const dir = path.posix.dirname(assetRel);
  const base = path.posix.basename(assetRel);
  const stem = base.replace(/\.[^.]+$/, '').replace(/-asr$/i, '');
  if (stem && dir && dir !== '.') {
    candidateRels.add(`${dir}/${stem}.wav`);
    candidateRels.add(`${dir}/${stem}-asr.wav`);
    for (const origExt of ['.webm', '.ogg', '.m4a', '.mp3', '.mp4']) {
      candidateRels.add(`${dir}/${stem}${origExt}`);
    }
  }
  const relList = [...candidateRels];
  const placeholders = relList.map(() => '?').join(', ');

  if (hasTable(db, 'cards')) {
    if (stem && stem !== excludedCardId) {
      const stemCard = db.prepare('SELECT 1 FROM cards WHERE id = ? LIMIT 1').get(stem);
      if (stemCard) return true;
    }
    const cardRef = db
      .prepare(
        `SELECT 1 FROM cards WHERE audio IN (${placeholders}) OR image IN (${placeholders}) LIMIT 1`
      )
      .get(...relList, ...relList);
    if (cardRef) return true;
  }
  if (hasTable(db, 'task_audio_chunks')) {
    const chunkRef = db
      .prepare(
        `SELECT 1 FROM task_audio_chunks WHERE audio_rel_path IN (${placeholders}) LIMIT 1`
      )
      .get(...relList);
    if (chunkRef) return true;
  }
  return false;
}

function safeResolveStoreAsset(storeRoot: string, relativePath: string): string | null {
  if (!relativePath || !isSafeStoreRelativePath(relativePath)) return null;
  const resolved = path.resolve(storeRoot, relativePath);
  if (!isInsideStorePath(storeRoot, resolved)) return null;
  try {
    const realRoot = fs.realpathSync(storeRoot);
    const lstat = fs.lstatSync(resolved, { bigint: true });
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const realTarget = fs.realpathSync(resolved);
    if (!isInsideStorePath(realRoot, realTarget)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function removeThumbEntries(
  thumbCacheDir: string | null | undefined,
  absImagePaths: readonly string[]
): void {
  if (!thumbCacheDir) return;
  const uniquePaths = new Set(absImagePaths.filter(Boolean));
  const widths = [THUMB_CACHE_MAX_WIDTH, 320, 240, 160];
  for (const absImagePath of uniquePaths) {
    try {
      const stat = fs.lstatSync(absImagePath);
      if (!stat.isFile()) continue;
      for (const width of widths) {
        const key = buildThumbCacheKey(absImagePath, stat.mtimeMs, stat.size, width);
        const thumbPath = path.join(thumbCacheDir, `${key}.jpg`);
        fs.rmSync(thumbPath, { force: true });
      }
    } catch {
      // Best-effort thumbnail cleanup.
    }
  }
}

function collectExtraCardAudioRels(
  storeRoot: string,
  card: DeletedCardCleanupInfo,
  taskDay: string
): string[] {
  const rels = new Set<string>();
  const safeIdStem = card.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  const matchesLegacyAsr = (name: string): boolean =>
    name === `${card.id}-asr.wav` ||
    name === `${card.id}-asr.wav.meta.json` ||
    (safeIdStem.length > 0 &&
      (name === `${safeIdStem}-asr.wav` || name === `${safeIdStem}-asr.wav.meta.json`));
  const stripMeta = (name: string): string =>
    name.endsWith('.meta.json') ? name.slice(0, -'.meta.json'.length) : name;

  if (DAY_RE.test(card.day)) {
    try {
      const dir = path.resolve(storeRoot, 'audio', card.day);
      if (isInsideStorePath(storeRoot, dir)) {
        for (const name of fs.readdirSync(dir)) {
          const stem = stripMeta(name).replace(/\.[^.]+$/, '');
          if (stem === card.id || stem.startsWith(`${card.id}-v`) || matchesLegacyAsr(name)) {
            rels.add(`audio/${card.day}/${name}`);
          }
        }
      }
    } catch {
      // Directory may not exist.
    }
  }
  if (DAY_RE.test(taskDay) && taskDay !== card.day) {
    try {
      const dir = path.resolve(storeRoot, 'audio', taskDay);
      if (isInsideStorePath(storeRoot, dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (matchesLegacyAsr(name)) rels.add(`audio/${taskDay}/${name}`);
        }
      }
    } catch {
      // Directory may not exist.
    }
  }
  return [...rels];
}

function cleanupDraftSidecars(storeRoot: string, taskId: string, safeToRemoveDrafts: boolean): void {
  if (!safeToRemoveDrafts) return;
  const draftsDir = path.resolve(storeRoot, 'drafts');
  if (!isInsideStorePath(storeRoot, draftsDir)) return;
  const safeId = sanitizeDraftTaskId(taskId);
  const versionPattern = new RegExp(`^${escapeRegExp(safeId)}-[a-fA-F0-9]{12}\\.md$`);
  try {
    for (const name of fs.readdirSync(draftsDir)) {
      if (
        name === `${safeId}.md` ||
        name === `${safeId}.latest.json` ||
        versionPattern.test(name)
      ) {
        const abs = safeResolveStoreAsset(storeRoot, `drafts/${name}`);
        if (abs) fs.rmSync(abs, { force: true });
      }
    }
  } catch {
    // Drafts directory may not exist.
  }
}

function fail(
  status: RemoveVideoTaskFailure['status'],
  code: RemoveVideoTaskFailure['code'],
  error: string,
  mutableUntil?: string | null
): RemoveVideoTaskFailure {
  return {
    ok: false,
    status,
    code,
    error,
    ...(mutableUntil !== undefined ? { mutable_until: mutableUntil } : {})
  };
}

/**
 * Lightweight, atomic removal for unfinished video distill tasks.
 *
 * - Enforces the configured Agent time window (`evaluateAgentRemovalWindow`).
 * - Refuses distilled tasks and queued/preparing/active tasks.
 * - Atomically deletes strictly owned auto-frames / audio placeholder cards,
 *   target `task_audio_chunks`, unbinds unfinished `study_desk_items` without
 *   creating completion credentials, records the removed `packId` in
 *   `vpm_meta`, and deletes the `distill_tasks` row.
 * - Best-effort cleans task-exclusive store files after commit.
 * - When `deleteVideo === true`, only trashes a verified, managed, exclusive
 *   Vault video (`vault-copy` / `vault-move`); external originals are never
 *   deleted (`retained_external`).
 */
export async function removeVideoTask(
  deps: TaskRemovalDeps,
  input: RemoveVideoTaskInput
): Promise<RemoveVideoTaskResult> {
  const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
  if (!taskId) return fail(400, 'INVALID_INPUT', '缺少任务 ID');
  if (input.actor !== 'agent' && input.actor !== 'desktop') {
    return fail(400, 'INVALID_INPUT', '无效的操作来源');
  }
  const db = deps.db;
  const nowDate = () => (deps.now ? deps.now() : new Date());
  const nowMs = input.nowMs ?? nowDate().getTime();
  const vaultRoot = resolveVaultRoot(deps.vaultRoot);
  const deleteVideo = input.deleteVideo === true;

  const execute = async (): Promise<RemoveVideoTaskResult> => {
    const initialTask = readTaskRow(db, taskId);
    if (!initialTask) return fail(404, 'TASK_NOT_FOUND', `任务不存在：${taskId}`);
    if (!REMOVABLE_VIDEO_TASK_KINDS.has(initialTask.kind)) {
      return fail(
        409,
        'UNSUPPORTED_TASK_KIND',
        '仅支持移除网页视频或本地视频任务，手动速记等任务不能通过此接口删除'
      );
    }

    if (input.actor === 'agent') {
      const windowDecision = evaluateAgentRemovalWindow({
        createdAt: initialTask.createdAt,
        windowHours: resolveWindowHours(deps.agentMutableWindowHours),
        nowMs
      });
      if (!windowDecision.ok) {
        return fail(403, 'AGENT_WINDOW_EXPIRED', windowDecision.error, windowDecision.mutableUntil);
      }
    }

    if (hasDistilledBinding(db, initialTask, vaultRoot)) {
      return fail(409, 'TASK_DISTILLED', '已成稿任务请从桌面端移除');
    }

    const busyReason = detectBusyReason(db, initialTask, deps);
    if (busyReason) return fail(409, 'TASK_BUSY', busyReason);

    const videoPlan = await prepareVideoTrashPlan(db, initialTask, vaultRoot, deleteVideo);

    let txOutcome:
      | { ok: false; failure: RemoveVideoTaskFailure }
      | {
          ok: true;
          task: TaskRow;
          deletedFrames: number;
          deletedAudioChunks: number;
          unlinkRels: string[];
          deletedImageRels: string[];
          safeToRemoveDrafts: boolean;
          videoPlan: VideoTrashPlan;
        };

    try {
      txOutcome = runImmediate(db, () => {
        const task = readTaskRow(db, taskId);
        if (!task) return { ok: false as const, failure: fail(404, 'TASK_NOT_FOUND', `任务不存在：${taskId}`) };
        if (!REMOVABLE_VIDEO_TASK_KINDS.has(task.kind)) {
          return {
            ok: false as const,
            failure: fail(
              409,
              'UNSUPPORTED_TASK_KIND',
              '仅支持移除网页视频或本地视频任务，手动速记等任务不能通过此接口删除'
            )
          };
        }

        if (input.actor === 'agent') {
          const decision = evaluateAgentRemovalWindow({
            createdAt: task.createdAt,
            windowHours: resolveWindowHours(deps.agentMutableWindowHours),
            nowMs
          });
          if (!decision.ok) {
            return {
              ok: false as const,
              failure: fail(403, 'AGENT_WINDOW_EXPIRED', decision.error, decision.mutableUntil)
            };
          }
        }
        if (hasDistilledBinding(db, task, vaultRoot)) {
          return {
            ok: false as const,
            failure: fail(409, 'TASK_DISTILLED', '已成稿任务请从桌面端移除')
          };
        }
        const latestBusy = detectBusyReason(db, task, deps);
        if (latestBusy) {
          return { ok: false as const, failure: fail(409, 'TASK_BUSY', latestBusy) };
        }

        let effectiveVideoPlan = videoPlan;
        if (effectiveVideoPlan.eligible) {
          if (
            task.videoStorage !== initialTask.videoStorage ||
            task.vaultVideoRelPath !== initialTask.vaultVideoRelPath ||
            task.vaultVideoSha256 !== initialTask.vaultVideoSha256 ||
            task.vaultVideoBytes !== initialTask.vaultVideoBytes
          ) {
            effectiveVideoPlan = emptyVideoPlan('retained_invalid');
          } else if (effectiveVideoPlan.absPath && effectiveVideoPlan.relPath) {
            try {
              const targetReal = fs.realpathSync(effectiveVideoPlan.absPath);
              if (isVaultVideoShared(db, task.id, effectiveVideoPlan.relPath, targetReal)) {
                effectiveVideoPlan = emptyVideoPlan('retained_shared');
              }
            } catch {
              effectiveVideoPlan = emptyVideoPlan('retained_invalid');
            }
          }
        }

        // 1. Delete strictly owned auto-frames and audio placeholder cards.
        const deletedCards: DeletedCardCleanupInfo[] = [];
        let deletedFrames = 0;
        if (hasTable(db, 'cards')) {
          const cardColumns = new Set(
            (db.prepare('PRAGMA table_info(cards)').all() as Row[]).map((col) => String(col.name))
          );
          const hasUserMarkCol = cardColumns.has('user_frame_value');
          const rows = db
            .prepare(
              `SELECT id, day, track, image, audio, note, archived, audio_only, has_image,
                      capture_source${hasUserMarkCol ? ', user_frame_value' : ''}
               FROM cards WHERE task_id = ?`
            )
            .all(taskId) as Row[];
          const candidates: CardCandidateRow[] = rows
            .map((row) => ({
              id: String(row.id ?? ''),
              day: String(row.day ?? ''),
              track: String(row.track ?? 'manual'),
              image: String(row.image ?? ''),
              audio: nullableString(row.audio),
              note: String(row.note ?? ''),
              archived: Number(row.archived) || 0,
              audioOnly: Number(row.audio_only) || 0,
              hasImage:
                row.has_image === null || row.has_image === undefined ? 1 : Number(row.has_image),
              captureSource: nullableString(row.capture_source),
              userFrameValue: hasUserMarkCol ? nullableString(row.user_frame_value) : null
            }))
            .filter((card) => isAutoOwnedCardEligible(card));
          const protectedIds = collectReferencedCardIds(
            db,
            taskId,
            candidates.map((card) => card.id),
            deps.getActiveNoteRefs
          );
          const deleteCardStmt = db.prepare(
            "DELETE FROM cards WHERE id = ? AND task_id = ? AND track = 'distill'"
          );
          for (const card of candidates) {
            if (protectedIds.has(card.id)) continue;
            const res = deleteCardStmt.run(card.id, taskId);
            if (Number(res.changes) === 1) {
              deletedCards.push({
                id: card.id,
                day: card.day,
                image: card.image,
                audio: card.audio
              });
              if (card.hasImage !== 0 && card.audioOnly === 0) deletedFrames += 1;
            }
          }
        }

        // 2. Delete target task_audio_chunks strictly scoped to this taskId.
        const deletedChunkAudioRels: string[] = [];
        let deletedAudioChunks = 0;
        if (hasTable(db, 'task_audio_chunks')) {
          const chunkRows = db
            .prepare('SELECT audio_rel_path FROM task_audio_chunks WHERE task_id = ?')
            .all(taskId) as Row[];
          for (const row of chunkRows) {
            const rel = nullableString(row.audio_rel_path);
            if (rel) deletedChunkAudioRels.push(rel);
          }
          const chunkRes = db
            .prepare('DELETE FROM task_audio_chunks WHERE task_id = ?')
            .run(taskId);
          deletedAudioChunks = Number(chunkRes.changes) || 0;
        }

        // 3. Unbind unfinished desk items (no fake credential written).
        if (hasTable(db, 'study_desk_items')) {
          const deskRes = recordDistilledCredentialInDb(
            db,
            {
              taskId,
              distilled: false,
              packId: null,
              noteRelPath: null,
              distilledAt: null
            },
            nowDate
          );
          if (!deskRes.ok) {
            throw new Error(deskRes.error);
          }
        }

        // 4. Record removed packId so future tasks never reuse it.
        if (task.packId) {
          recordRemovedPackId(db, task.packId, nowMs);
        }

        // 5. Delete the distill_tasks row last.
        const taskRes = db.prepare('DELETE FROM distill_tasks WHERE id = ?').run(taskId);
        if (Number(taskRes.changes) !== 1) {
          throw new Error(`删除任务记录失败：${taskId}`);
        }

        // 6. Compute store-relative asset paths that are unreferenced by surviving rows.
        const safeId = sanitizeDraftTaskId(taskId);
        const survivingTaskIds = (
          db.prepare('SELECT id FROM distill_tasks').all() as Row[]
        ).map((row) => String(row.id ?? ''));
        const safeToRemoveDrafts = !survivingTaskIds.some(
          (otherId) => sanitizeDraftTaskId(otherId) === safeId
        );

        const unlinkRelSet = new Set<string>();
        const deletedImageRels: string[] = [];
        const storeRoot = nullableString(deps.storeRoot);
        const addIfUnreferenced = (relPath: string | null, excludedCardId: string | null): void => {
          if (!relPath) return;
          if (!isAssetReferencedBySurvivingRecord(db, relPath, excludedCardId)) {
            unlinkRelSet.add(relPath);
          }
        };
        for (const card of deletedCards) {
          if (card.image) {
            const unreferenced = !isAssetReferencedBySurvivingRecord(db, card.image, card.id);
            if (unreferenced) {
              unlinkRelSet.add(card.image);
              deletedImageRels.push(card.image);
            }
          }
          addIfUnreferenced(card.audio, card.id);
          if (card.audio) addIfUnreferenced(`${card.audio}.meta.json`, card.id);
          if (storeRoot) {
            for (const extraRel of collectExtraCardAudioRels(storeRoot, card, task.day)) {
              addIfUnreferenced(extraRel, card.id);
            }
          }
        }
        for (const rel of deletedChunkAudioRels) {
          addIfUnreferenced(rel, null);
          addIfUnreferenced(`${rel}.meta.json`, null);
        }

        return {
          ok: true as const,
          task,
          deletedFrames,
          deletedAudioChunks,
          unlinkRels: [...unlinkRelSet],
          deletedImageRels,
          safeToRemoveDrafts,
          videoPlan: effectiveVideoPlan
        };
      });
    } catch (error) {
      return fail(500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }

    if (!txOutcome.ok) return txOutcome.failure;

    // Post-commit best-effort store file cleanup.
    const storeRoot = nullableString(deps.storeRoot);
    if (storeRoot) {
      for (const relPath of txOutcome.deletedImageRels) {
        const absImagePath = safeResolveStoreAsset(storeRoot, relPath);
        if (absImagePath) {
          removeThumbEntries(deps.thumbCacheDir, [path.resolve(storeRoot, relPath), absImagePath]);
        }
      }
      for (const relPath of txOutcome.unlinkRels) {
        try {
          const abs = safeResolveStoreAsset(storeRoot, relPath);
          if (abs) fs.rmSync(abs, { force: true });
        } catch {
          // Best-effort cleanup after commit.
        }
      }
      cleanupDraftSidecars(storeRoot, taskId, txOutcome.safeToRemoveDrafts);
    }

    // Post-commit controlled Vault video trash.
    let videoResult: TaskRemovalVideoResult = txOutcome.videoPlan.result;
    let warning: string | undefined;
    if (txOutcome.videoPlan.eligible && txOutcome.videoPlan.absPath && txOutcome.videoPlan.stat) {
      try {
        const currentStat = fs.lstatSync(txOutcome.videoPlan.absPath, { bigint: true });
        if (
          currentStat.isSymbolicLink() ||
          !currentStat.isFile() ||
          currentStat.dev !== txOutcome.videoPlan.stat.dev ||
          currentStat.ino !== txOutcome.videoPlan.stat.ino ||
          currentStat.size !== txOutcome.videoPlan.stat.size
        ) {
          videoResult = 'retained_invalid';
        } else if (typeof deps.trashItem !== 'function') {
          videoResult = 'trash_unavailable';
          warning = '未提供系统回收站能力，托管视频已保留';
        } else {
          await deps.trashItem(txOutcome.videoPlan.absPath);
          videoResult = 'trashed';
        }
      } catch (error) {
        videoResult = 'trash_failed';
        warning = `任务已移除，但托管视频移入回收站失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }

    const success: RemoveVideoTaskSuccess = {
      ok: true,
      task_id: taskId,
      removed: true,
      deleted_frames: txOutcome.deletedFrames,
      deleted_audio_chunks: txOutcome.deletedAudioChunks,
      video_result: videoResult,
      can_restart: true,
      ...(warning ? { warning } : {})
    };
    deps.onRemoved?.(success);
    return success;
  };

  return deleteVideo && vaultRoot ? withVaultVideoLock(vaultRoot, execute) : execute();
}
