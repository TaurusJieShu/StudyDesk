import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { CardRecord, CardTrack } from '../card/model';
import { dayKey, dayKeyFromIso, formatAnchor } from '../card/time';
import type { TranscriptSegment } from '../transcript/segment';
import type { LessonNoteRecord, SaveLessonNoteInput } from '../../shared/lessonNote';
import { canonicalizeLessonUrl } from '../../shared/url';
import { isPathInsideRootCaseExact } from '../../shared/winPathCompat';

export interface SaveCardInput {
  id: string;
  day: string;
  created: string;
  source?: CardRecord['source'];
  track?: CardTrack;
  course: string;
  courseUrl: string;
  anchorSeconds: number;
  image?: string;
  imageExtension?: string;
  /** Optional pre-existing store-relative PNG path to reference instead of writing another copy. */
  sharedImageRel?: string;
  audio?: string | null;
  captions?: string[];
  transcript?: TranscriptSegment[];
  note?: string;
  width: number;
  height: number;
  png: Buffer;
  /** 课程播放器给出的总时长（秒）；拿不到就省略。 */
  durationSeconds?: number | null;
  /** 抓取音频窗口在课程时间轴上的起点（秒）。 */
  audioWindowStart?: number | null;
  /** 实际抓取到的音频时长（秒）。 */
  audioDurationSeconds?: number | null;
  /** 真实转写来源，如 `whisper-cli · ggml-large-v3-q5_0.bin`、`captions`。 */
  transcriptSource?: string | null;
  archived?: boolean;
  audioOnly?: boolean;
  hasImage?: boolean;
  captureSource?: string;
  transcriptStatus?: 'ok' | 'pending' | 'failed';
  transcriptError?: string | null;
  /** Owning distill task ID for task-scoped audio retry isolation (N02). */
  taskId?: string | null;
  /** Persistent idempotency key from extension/receiver capture (M08). */
  operationId?: string | null;
  /** Explicit time coordinate frame for `transcript[i].time` (R4/M14). */
  transcriptTimeBase?: 'window_relative' | 'course_absolute';
  /** Private Item 284 pool metadata; never exposed on the generic CardRecord. */
  autoFrameMeta?: string | null;
}

export interface SaveCardResult {
  card: CardRecord;
  imagePath: string;
  writeMs: number;
}

export interface UpdateCardResult {
  card: CardRecord;
  writeMs: number;
}

export interface CardCaptureMeta {
  durationSeconds: number | null;
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
  transcriptSource: string | null;
  /** Exact transcript-success ranges persisted by local-video distillation. */
  transcriptCoverageRanges?: Array<[number, number]>;
  /** Internal read flag: sidecar file existed but was unreadable or malformed. */
  transcriptCoverageCorrupt?: boolean;
  /** Optional audio sidecar metadata parsed from `<card.audio>.meta.json`. */
  audioPlaybackRate?: number;
  audioNormalized?: boolean;
  audioAsrNormalizedTo1x?: boolean;
  audioRawDurationSeconds?: number;
  audioVideoStartSeconds?: number;
  audioVideoEndSeconds?: number;
}

export interface CardWithMeta extends CardRecord, CardCaptureMeta {}

/** Private Item 284 metadata for rebuilding the bounded auto-capture pool. */
export interface AutoVisualCardMeta {
  cardId: string;
  day: string;
  taskId: string | null;
  anchorSeconds: number;
  image: string;
  captureSource: string | null;
  autoFrameMeta: string | null;
  /** True when the user marked this frame; never eligible for pool eviction. */
  hasUserFrameValue: boolean;
  /** True when this real visual card also carries an audio recording. */
  hasAudio: boolean;
  hasTranscript: boolean;
  hasCaptions: boolean;
  hasReferences?: boolean;
}

export interface ReplaceAutoVisualInput {
  newCard: SaveCardInput;
  autoFrameMeta: string;
}

export interface ReplaceAutoVisualResult {
  ok: boolean;
  newCard?: CardRecord;
  victimCardId?: string;
  taskCardIdsUpdated?: boolean;
  /**
   * Structured refusal reason (P1-10): the caller must only remove the victim
   * from the pool when it was CONFIRMED deleted; protected / missing / I/O
   * failures keep the pool intact.
   */
  reason?: 'victim_missing' | 'protected' | 'io_error' | 'conflict' | 'write_failed';
  error?: string;
}

export interface ReplaceAutoVisualGuardInput {
  taskId: string;
  victimCardId: string;
  victimCard: CardRecord;
}

export interface ReplaceAutoVisualOptions {
  /** Same transaction as the visual swap; false must keep everything untouched. */
  guard?: (input: ReplaceAutoVisualGuardInput) => boolean;
  /** Optional extra task-member repair after the card_ids_json swap. */
  repairTaskCardIds?: (taskId: string, cardIds: string[]) => void;
}

export interface TranscriptMetaInput {
  audioWindowStart?: number | null;
  audioDurationSeconds?: number | null;
  transcriptSource?: string | null;
  transcriptTimeBase?: 'window_relative' | 'course_absolute';
}

type Row = Record<string, unknown>;

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function isInsideStorePath(
  parent: string,
  child: string,
  platform: NodeJS.Platform = process.platform,
  allowEqual = false
): boolean {
  const paths = platform === 'win32' ? path.win32 : path;
  const normalize = (value: string): string => {
    if (platform !== 'win32') return paths.resolve(value);
    const unprefixed = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    return paths.resolve(unprefixed).toLowerCase();
  };
  const relative = paths.relative(normalize(parent), normalize(child));
  return (
    (allowEqual || relative !== '') &&
    relative !== '..' &&
    !relative.startsWith(`..${paths.sep}`) &&
    !paths.isAbsolute(relative)
  );
}

/** Reject raw traversal/drive/absolute inputs before any join can collapse them. */
export function isSafeStoreRelativePath(
  relativePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return false;
  if (relativePath.includes('\0')) return false;
  if (relativePath.split(/[\\/]/).some((part) => part === '..')) return false;
  const pathMod = platform === 'win32' ? path.win32 : path;
  if (pathMod.isAbsolute(relativePath)) return false;
  if (platform === 'win32' && (/^[A-Za-z]:/.test(relativePath) || /^\\\\/.test(relativePath))) {
    return false;
  }
  return true;
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const paths = platform === 'win32' ? path.win32 : path;
  const normalize = (value: string): string => {
    if (platform !== 'win32') return paths.resolve(value);
    const unprefixed = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    return paths.resolve(unprefixed).toLowerCase();
  };
  return normalize(left) === normalize(right);
}

function parseList<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToCard(row: Row): CardRecord {
  const transcriptStatus =
    row.transcript_status === 'ok' ||
    row.transcript_status === 'pending' ||
    row.transcript_status === 'failed'
      ? row.transcript_status
      : undefined;
  const rawTimeBase = row.transcript_time_base;
  const transcriptTimeBase =
    rawTimeBase === 'window_relative' || rawTimeBase === 'course_absolute'
      ? rawTimeBase
      : undefined;
  return {
    id: String(row.id ?? ''),
    day: String(row.day ?? ''),
    created: String(row.created ?? ''),
    source: row.source === 'extension' ? 'extension' : 'webview',
    track: row.track === 'distill' ? 'distill' : 'manual',
    course: String(row.course ?? ''),
    courseUrl: String(row.course_url ?? ''),
    anchor: String(row.anchor ?? ''),
    anchorSeconds: Number(row.anchor_seconds) || 0,
    image: String(row.image ?? ''),
    audio: typeof row.audio === 'string' && row.audio ? row.audio : null,
    captions: parseList<string>(row.captions),
    transcript: parseList<TranscriptSegment>(row.transcript),
    width: Number(row.width) || 0,
    height: Number(row.height) || 0,
    note: String(row.note ?? ''),
    archived: Number(row.archived) > 0,
    audioOnly: Number(row.audio_only) > 0,
    hasImage:
      row.has_image === null || row.has_image === undefined ? true : Number(row.has_image) !== 0,
    captureSource: stringOrNull(row.capture_source) ?? undefined,
    transcriptStatus,
    transcriptError: stringOrNull(row.transcript_error),
    taskId: stringOrNull(row.task_id),
    operationId: stringOrNull(row.operation_id),
    ...(transcriptTimeBase ? { transcriptTimeBase } : {})
  };
}

function rowToCardWithMeta(row: Row): CardWithMeta {
  return {
    ...rowToCard(row),
    durationSeconds: numberOrNull(row.duration_seconds),
    audioWindowStart: numberOrNull(row.audio_window_start),
    audioDurationSeconds: numberOrNull(row.audio_duration_seconds),
    transcriptSource: stringOrNull(row.transcript_source)
  };
}

function rowToLessonNote(row: Row): LessonNoteRecord {
  return {
    lessonKey: String(row.lesson_key ?? ''),
    courseUrl: String(row.course_url ?? ''),
    courseTitle: String(row.course_title ?? ''),
    day: String(row.day ?? ''),
    markdown: String(row.markdown ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    vaultRelPath:
      typeof row.vault_rel_path === 'string' && row.vault_rel_path ? row.vault_rel_path : null,
    revision: Number(row.revision) || 1
  };
}

export interface SaveLessonNoteResult {
  note: LessonNoteRecord;
  staleIgnored: boolean;
  ok?: boolean;
  conflict?: boolean;
  error?: string;
}

export const LESSON_NOTE_CONFLICT_ERROR = '该讲笔记已在另一处更新，已保留你的草稿并拒绝旧版本覆盖';

export interface DeleteCardOptions {
  force?: boolean;
  /** Live `studydesk-card:<id>` references from unsaved renderer drafts (D13/P0-2). */
  activeNoteRefs?: Array<{ cardId: string; lessonLabel: string }>;
  /**
   * Astra R1/R2 B1: when deleting on behalf of a specific task, enforce ownership
   * atomically inside SQLite so a card owned by another task can never be deleted.
   */
  expectedOwnerTaskId?: string;
  /**
   * Astra R2 B1: when true, require `task_id = expectedOwnerTaskId` strictly
   * (disallowing `task_id IS NULL`) so unowned cards from another un-promoted
   * session can never be hard-deleted atomically.
   */
  requireExplicitOwner?: boolean;
  /**
   * Astra R2 P1-12: extra learning day directories (such as `task.day` for a
   * cross-midnight card) to check strictly for legacy `${cardId}-asr.wav` files.
   */
  legacyAudioDays?: string[];
}

/**
 * Private material store (never inside the vault):
 *   <userData>/store/studydesk.db          cards, transcripts, anchors, captions, metadata
 *   <userData>/store/assets/<day>/<id>.png raw screenshots
 *   <userData>/store/audio/<day>/<id>.wav  captured audio
 *
 * The vault only receives finished notes (see NotesVault).
 */
export class StudyStore {
  readonly root: string;
  readonly dbPath: string;
  private readonly readOnly: boolean;
  private readonly platform: NodeJS.Platform;
  private db: DatabaseSync | null = null;

  constructor(root: string, options: { readOnly?: boolean; platform?: NodeJS.Platform } = {}) {
    this.root = path.resolve(root);
    this.dbPath = path.join(this.root, 'studydesk.db');
    this.readOnly = options.readOnly === true;
    this.platform = options.platform ?? process.platform;
  }

  init(): void {
    if (this.db) return;
    if (this.readOnly) {
      const db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
      this.db = db;
      return;
    }
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(path.join(this.root, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(this.root, 'audio'), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        created TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'webview',
        track TEXT NOT NULL DEFAULT 'manual',
        course TEXT NOT NULL DEFAULT '',
        course_url TEXT NOT NULL DEFAULT '',
        anchor TEXT NOT NULL DEFAULT '0:00',
        anchor_seconds REAL NOT NULL DEFAULT 0,
        image TEXT NOT NULL,
        audio TEXT,
        captions TEXT NOT NULL DEFAULT '[]',
        transcript TEXT NOT NULL DEFAULT '[]',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        duration_seconds REAL,
        audio_window_start REAL,
        audio_duration_seconds REAL,
        transcript_source TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        audio_only INTEGER NOT NULL DEFAULT 0,
        has_image INTEGER NOT NULL DEFAULT 1,
        capture_source TEXT,
        transcript_status TEXT,
        transcript_error TEXT,
        transcript_time_base TEXT,
        task_id TEXT,
        operation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cards_day_created ON cards (day, created, id);
      CREATE TABLE IF NOT EXISTS lesson_notes (
        lesson_key TEXT PRIMARY KEY,
        course_url TEXT NOT NULL,
        course_title TEXT NOT NULL,
        day TEXT NOT NULL,
        markdown TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        vault_rel_path TEXT,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_lesson_notes_day_updated
        ON lesson_notes (day, updated_at);
    `);
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(cards)').all() as Row[]).map((row) => String(row.name))
    );
    const extraColumns: Array<[string, string]> = [
      ['duration_seconds', 'REAL'],
      ['audio_window_start', 'REAL'],
      ['audio_duration_seconds', 'REAL'],
      ['transcript_source', 'TEXT'],
      ['track', "TEXT NOT NULL DEFAULT 'manual'"],
      ['archived', 'INTEGER NOT NULL DEFAULT 0'],
      ['audio_only', 'INTEGER NOT NULL DEFAULT 0'],
      ['has_image', 'INTEGER NOT NULL DEFAULT 1'],
      ['capture_source', 'TEXT'],
      ['transcript_status', 'TEXT'],
      ['transcript_error', 'TEXT'],
      ['transcript_time_base', 'TEXT'],
      ['task_id', 'TEXT'],
      ['operation_id', 'TEXT'],
      ['auto_frame_meta', 'TEXT'],
      ['user_frame_value', "TEXT CHECK (user_frame_value IN ('useful', 'unnecessary'))"]
    ];
    for (const [name, type] of extraColumns) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE cards ADD COLUMN ${name} ${type}`);
    }
    this.db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_operation_id ON cards(operation_id) WHERE operation_id IS NOT NULL'
    );
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_cards_task_id ON cards(task_id)');
    const noteColumns = new Set(
      (this.db.prepare('PRAGMA table_info(lesson_notes)').all() as Row[]).map((row) =>
        String(row.name)
      )
    );
    if (!noteColumns.has('revision')) {
      this.db.exec('ALTER TABLE lesson_notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  private database(): DatabaseSync {
    if (!this.db) this.init();
    if (!this.db) throw new Error('study store is not initialized');
    return this.db;
  }

  private assertInside(absPath: string): string {
    const resolved = path.resolve(absPath);
    if (!isInsideStorePath(this.root, resolved, this.platform, true)) {
      throw new Error(`Refusing path outside study store: ${absPath}`);
    }
    return resolved;
  }

  private assertSafeRelative(relativePath: string): string {
    if (!isSafeStoreRelativePath(relativePath, this.platform)) {
      throw new Error(`Refusing unsafe path outside study store: ${relativePath}`);
    }
    return relativePath;
  }

  /**
   * P1-6: validates that any existing path (or its deepest existing ancestor
   * for write targets) resolves inside the real store root. A local symlink
   * replacing a stored asset must never redirect reads/writes outside.
   */
  private assertRealContainment(resolved: string, relativePath: string): void {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(this.root);
    } catch (error) {
      // Only an absent root (before init) may skip real-path checks; any other
      // resolution failure (EACCES/ELOOP/IO) must fail closed.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`Refusing unresolvable study store root: ${relativePath}`);
      }
      return;
    }
    const rootStat = fs.lstatSync(realRoot, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`Refusing invalid study store root: ${relativePath}`);
    }
    let probe = resolved;
    while (true) {
      try {
        fs.lstatSync(probe);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw new Error(`Refusing unresolvable path in study store: ${relativePath}`);
        }
        const parent = path.dirname(probe);
        if (parent === probe) return;
        probe = parent;
      }
    }
    try {
      const realProbe = fs.realpathSync(probe);
      if (!isInsideStorePath(realRoot, realProbe, this.platform, true)) {
        throw new Error(`Refusing path outside study store: ${relativePath}`);
      }
      if (
        this.platform === 'win32' &&
        realProbe !== realRoot &&
        !isPathInsideRootCaseExact(realRoot, realProbe, this.platform)
      ) {
        throw new Error(`Refusing path outside study store: ${relativePath}`);
      }
      const probeStat = fs.lstatSync(realProbe, { bigint: true });
      if (probeStat.isSymbolicLink()) {
        throw new Error(`Refusing symbolic study store path: ${relativePath}`);
      }
      // Each existing ancestor must be a genuine directory; this rejects case-
      // insensitive look-alike siblings on case-sensitive volumes.
      let ancestor = path.dirname(realProbe);
      while (isInsideStorePath(realRoot, ancestor, this.platform, true)) {
        const ancestorStat = fs.lstatSync(ancestor, { bigint: true });
        if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
          throw new Error(`Refusing non-directory study store ancestor: ${relativePath}`);
        }
        if (ancestor === realRoot) break;
        ancestor = path.dirname(ancestor);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Refusing ')) throw error;
      throw new Error(`Refusing unresolvable path in study store: ${relativePath}`);
    }
  }

  resolveAsset(relativePath: string): string {
    if (typeof relativePath !== 'string' || relativePath.trim() === '') {
      throw new Error(`Refusing path equal to study store root: ${relativePath}`);
    }
    const resolved = this.assertInside(path.join(this.root, this.assertSafeRelative(relativePath)));
    if (samePath(resolved, this.root, this.platform)) {
      throw new Error(`Refusing path equal to study store root: ${relativePath}`);
    }
    this.assertRealContainment(resolved, relativePath);
    return resolved;
  }

  /**
   * P1-6: resolves an existing store media file for reading. Returns the
   * lexically-resolved path only when it stays inside the store root after
   * `realpath` (symlinks cannot escape) and is a regular file. Missing files,
   * directories and escaping symlinks all return null.
   */
  resolveSafeExistingAssetPath(relativePath: string): string | null {
    let resolved: string;
    try {
      resolved = this.assertInside(path.join(this.root, this.assertSafeRelative(relativePath)));
    } catch {
      return null;
    }
    try {
      const realRoot = fs.realpathSync(this.root);
      const realTarget = fs.realpathSync(resolved);
      if (!isInsideStorePath(realRoot, realTarget, this.platform)) return null;
      if (
        this.platform === 'win32' &&
        !isPathInsideRootCaseExact(realRoot, realTarget, this.platform)
      ) {
        return null;
      }
      if (!fs.statSync(realTarget).isFile()) return null;
    } catch {
      return null;
    }
    return resolved;
  }

  private shortTempPath(dir: string): string {
    return path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
  }

  private directoryIdentity(dir: string, expected?: fs.BigIntStats): fs.BigIntStats {
    const current = fs.lstatSync(dir, { bigint: true });
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error(`Study store directory is not a directory: ${dir}`);
    }
    if (expected && (current.dev !== expected.dev || current.ino !== expected.ino)) {
      throw new Error('Study store directory changed while writing; refusing to continue');
    }
    return current;
  }

  private assertChainIdentity(
    target: string,
    directory: fs.BigIntStats,
    relativePath: string
  ): void {
    this.directoryIdentity(path.dirname(target), directory);
    let current = this.root;
    const rootReal = fs.realpathSync(this.root);
    const relativeDir = path.relative(this.root, path.dirname(target));
    const parts = relativeDir ? relativeDir.split(path.sep) : [];
    for (const part of parts) {
      current = path.join(current, part);
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(current, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        break;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Study store path chain changed: ${relativePath}`);
      }
    }
    const realTarget = fs.realpathSync(path.dirname(target));
    if (!isInsideStorePath(rootReal, realTarget, this.platform, true)) {
      throw new Error(`Study store directory escaped while writing: ${relativePath}`);
    }
  }

  private retryFileLock<T>(operation: () => T): T {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return operation();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (this.platform !== 'win32' || attempt >= 3 || (code !== 'EBUSY' && code !== 'EPERM'))
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
    }
  }

  private writeExclusive(file: string, data: Buffer | string): void {
    const fd = this.retryFileLock(() =>
      fs.openSync(
        file,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600
      )
    );
    // Ownership is proven only after O_EXCL succeeds; callers must not unlink
    // on EEXIST because the file then belongs to someone else.
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  }

  private atomicWrite(absPath: string, data: Buffer | string): void {
    const target = this.assertInside(absPath);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true });
    const dirIdentity = this.directoryIdentity(dir);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const temp = this.shortTempPath(dir);
      let owned: fs.BigIntStats | null = null;
      try {
        this.writeExclusive(temp, data);
        owned = fs.lstatSync(temp, { bigint: true });
        if (!owned.isFile() || owned.isSymbolicLink()) {
          throw new Error('临时文件身份不合法');
        }
        this.retryFileLock(() => {
          this.assertChainIdentity(target, dirIdentity, absPath);
          fs.renameSync(temp, target);
        });
        const published = fs.lstatSync(target, { bigint: true });
        if (
          published.isSymbolicLink() ||
          !published.isFile() ||
          published.dev !== owned.dev ||
          published.ino !== owned.ino ||
          published.size !== BigInt(Buffer.byteLength(data))
        ) {
          throw new Error('Study store file identity verification after publish failed');
        }
        return;
      } catch (error) {
        if (owned) {
          try {
            const current = fs.lstatSync(temp, { bigint: true });
            if (
              current.isFile() &&
              !current.isSymbolicLink() &&
              current.dev === owned.dev &&
              current.ino === owned.ino
            ) {
              this.removeTempFile(temp);
            }
          } catch {
            // Never delete a temp we can no longer identify.
          }
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' && attempt < 4) continue;
        throw error;
      }
    }
    throw new Error(`无法创建临时文件：${target}`);
  }

  private removeTempFile(tempPath: string): void {
    try {
      this.retryFileLock(() => fs.rmSync(tempPath, { force: true }));
    } catch {
      // best effort
    }
  }

  private publishVerifiedImage(
    tempPath: string,
    identity: fs.BigIntStats,
    target: string,
    expectedBytes: number
  ): void {
    const matches = (): boolean => {
      try {
        const current = fs.lstatSync(tempPath, { bigint: true });
        return (
          current.isFile() &&
          !current.isSymbolicLink() &&
          current.dev === identity.dev &&
          current.ino === identity.ino &&
          current.size === identity.size
        );
      } catch {
        return false;
      }
    };
    if (!matches()) throw new Error('卡片图片临时文件身份在发布前发生变化');
    this.retryFileLock(() => fs.renameSync(tempPath, target));
    const published = fs.lstatSync(target, { bigint: true });
    if (
      published.isSymbolicLink() ||
      !published.isFile() ||
      published.dev !== identity.dev ||
      published.ino !== identity.ino ||
      published.size !== identity.size ||
      published.size !== BigInt(expectedBytes)
    ) {
      throw new Error('卡片图片发布后身份核验失败');
    }
  }

  saveCard(input: SaveCardInput): SaveCardResult {
    const started = performance.now();
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim()
        ? input.operationId.trim().slice(0, 200)
        : null;
    const taskId =
      typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null;
    if (operationId) {
      // M08: a replayed capture (across restarts) returns the original card
      // without touching its image or inserting a duplicate row.
      const replay = this.findCardRowByOperationId(operationId);
      if (replay) {
        const writeMs = Math.round((performance.now() - started) * 10) / 10;
        return {
          card: rowToCard(replay),
          imagePath: this.resolveAsset(String(replay.image ?? '')),
          writeMs
        };
      }
    }
    if (!input.png || input.png.length === 0) {
      throw new Error('卡片图片不能为空');
    }
    const day = /^\d{4}-\d{2}-\d{2}$/.test(input.day) ? input.day : dayKeyFromIso(input.created);
    const imageExt =
      input.imageExtension === 'jpg' || input.imageExtension === 'jpeg'
        ? 'jpg'
        : input.imageExtension === 'webp'
          ? 'webp'
          : 'png';
    const sharedImageAbs = input.sharedImageRel ? this.resolveAsset(input.sharedImageRel) : null;
    const reuseSharedImage = Boolean(
      sharedImageAbs && fs.existsSync(sharedImageAbs) && fs.statSync(sharedImageAbs).isFile()
    );
    const image =
      reuseSharedImage && input.sharedImageRel
        ? input.sharedImageRel
        : `assets/${day}/${input.id}.${imageExt}`;
    const imageAbs = this.resolveAsset(image);
    const imageDir = path.dirname(imageAbs);
    fs.mkdirSync(imageDir, { recursive: true });
    const imageDirIdentity = this.directoryIdentity(imageDir);
    const tempImage = reuseSharedImage ? null : this.shortTempPath(imageDir);
    let tempImageIdentity: fs.BigIntStats | null = null;
    if (tempImage) {
      try {
        this.writeExclusive(tempImage, input.png);
        tempImageIdentity = fs.lstatSync(tempImage, { bigint: true });
        if (!tempImageIdentity.isFile() || tempImageIdentity.isSymbolicLink()) {
          throw new Error('卡片图片临时文件身份不合法');
        }
        const stat = fs.statSync(tempImage);
        if (stat.size <= 0 || stat.size !== input.png.length) {
          throw new Error('卡片图片写入不完整');
        }
      } catch (error) {
        if (tempImageIdentity) {
          const current = fs.lstatSync(tempImage, { bigint: true });
          if (
            current.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === tempImageIdentity.dev &&
            current.ino === tempImageIdentity.ino
          ) {
            this.removeTempFile(tempImage);
          }
        }
        throw error;
      }
    }
    const record: CardRecord = {
      id: input.id,
      day,
      created: input.created,
      source: input.source ?? 'webview',
      track: input.track === 'distill' ? 'distill' : 'manual',
      course: input.course,
      courseUrl: input.courseUrl,
      anchor: formatAnchor(input.anchorSeconds),
      anchorSeconds: Math.max(0, Math.floor(input.anchorSeconds)),
      image,
      audio: input.audio ?? null,
      captions: input.captions ? [...input.captions] : [],
      transcript: input.transcript ? input.transcript.map((segment) => ({ ...segment })) : [],
      width: input.width,
      height: input.height,
      note: input.note ?? '',
      archived: input.archived === true,
      audioOnly:
        input.audioOnly === true ||
        (input.audioOnly !== false && input.hasImage === false && Boolean(input.audio)),
      hasImage: input.hasImage !== undefined ? input.hasImage !== false : input.audioOnly !== true,
      captureSource: input.captureSource,
      transcriptStatus: input.transcriptStatus,
      transcriptError: input.transcriptError ?? null,
      taskId,
      operationId,
      ...(input.transcriptTimeBase ? { transcriptTimeBase: input.transcriptTimeBase } : {})
    };
    try {
      this.database()
        .prepare(
          `INSERT INTO cards (id, day, created, source, track, course, course_url, anchor, anchor_seconds, image, audio, captions, transcript, width, height, note, duration_seconds, audio_window_start, audio_duration_seconds, transcript_source, archived, audio_only, has_image, capture_source, transcript_status, transcript_error, transcript_time_base, task_id, operation_id, auto_frame_meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.day,
          record.created,
          record.source,
          record.track ?? 'manual',
          record.course,
          record.courseUrl,
          record.anchor,
          record.anchorSeconds,
          record.image,
          record.audio,
          JSON.stringify(record.captions),
          JSON.stringify(record.transcript),
          record.width,
          record.height,
          record.note,
          numberOrNull(input.durationSeconds),
          numberOrNull(input.audioWindowStart),
          numberOrNull(input.audioDurationSeconds),
          stringOrNull(input.transcriptSource),
          record.archived ? 1 : 0,
          record.audioOnly ? 1 : 0,
          record.hasImage === false ? 0 : 1,
          record.captureSource ?? null,
          record.transcriptStatus ?? null,
          record.transcriptError ?? null,
          record.transcriptTimeBase ?? null,
          taskId,
          operationId,
          typeof input.autoFrameMeta === 'string' && input.autoFrameMeta.trim()
            ? input.autoFrameMeta.trim()
            : null
        );
    } catch (error) {
      if (
        operationId &&
        /operation_id/i.test(error instanceof Error ? error.message : String(error))
      ) {
        // M08: unique index race — return the card that won the insert.
        if (tempImage) this.removeTempFile(tempImage);
        const replay = this.findCardRowByOperationId(operationId);
        if (replay) {
          const writeMs = Math.round((performance.now() - started) * 10) / 10;
          return {
            card: rowToCard(replay),
            imagePath: this.resolveAsset(String(replay.image ?? '')),
            writeMs
          };
        }
      }
      if (tempImage) this.removeTempFile(tempImage);
      throw error;
    }
    if (tempImage) {
      try {
        this.assertChainIdentity(imageAbs, imageDirIdentity, image);
        this.publishVerifiedImage(tempImage, tempImageIdentity!, imageAbs, input.png.length);
      } catch (error) {
        try {
          const current = fs.lstatSync(tempImage, { bigint: true });
          if (
            tempImageIdentity &&
            current.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === tempImageIdentity.dev &&
            current.ino === tempImageIdentity.ino
          ) {
            this.removeTempFile(tempImage);
          }
        } catch {
          // Already published or otherwise unprovable; never delete blindly.
        }
        try {
          this.database().prepare('DELETE FROM cards WHERE id = ? AND day = ?').run(record.id, day);
        } catch {
          // Rollback is best-effort; the temp image is already gone.
        }
        throw error;
      }
    }
    const writeMs = Math.round((performance.now() - started) * 10) / 10;
    return { card: record, imagePath: imageAbs, writeMs };
  }

  writeAudio(day: string, id: string, audio: Buffer, extension = 'wav'): string {
    const relative = `audio/${day}/${id}.${extension}`;
    this.atomicWrite(this.resolveAsset(relative), audio);
    return relative;
  }

  /**
   * Writes a brand-new audio file for every capture (never overwrites a
   * previously successful recording) and returns its POSIX relative path.
   */
  writeAudioVersioned(day: string, id: string, audio: Buffer, extension = 'wav'): string {
    if (!audio || audio.length === 0) throw new Error('音频不能为空');
    const safeExtension = extension.replace(/[^A-Za-z0-9]/g, '') || 'wav';
    const stamp = Date.now().toString(36);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const random = crypto.randomBytes(4).toString('hex');
      const relative = `audio/${day}/${id}-v${stamp}-${random}.${safeExtension}`;
      const absolute = this.resolveAsset(relative);
      if (fs.existsSync(absolute)) continue;
      this.atomicWrite(absolute, audio);
      return relative;
    }
    throw new Error('无法生成唯一的音频文件名');
  }

  /**
   * Converts an absolute path inside the store (or a relative path) into a
   * POSIX store-relative path; anything outside the store is rejected.
   */
  normalizeAudioRelPath(rawPath: string): string | null {
    if (typeof rawPath !== 'string') return null;
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    const absolute = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(this.root, trimmed);
    const relative = path.relative(this.root, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join('/');
  }

  readUserFrameValues(cardIds: string[]): Map<string, 'useful' | 'unnecessary'> {
    const values = new Map<string, 'useful' | 'unnecessary'>();
    for (let i = 0; i < cardIds.length; i += 500) {
      const ids = cardIds.slice(i, i + 500);
      const rows = this.database()
        .prepare(
          `SELECT id, user_frame_value FROM cards WHERE user_frame_value IS NOT NULL AND id IN (${ids.map(() => '?').join(',')})`
        )
        .all(...ids) as Row[];
      for (const row of rows)
        if (row.user_frame_value === 'useful' || row.user_frame_value === 'unnecessary')
          values.set(String(row.id), row.user_frame_value);
    }
    return values;
  }

  setUserFrameValues(
    changes: Array<{ cardId: string; value: 'useful' | 'unnecessary' | null }>
  ): Array<{
    cardId: string;
    before: 'useful' | 'unnecessary' | null;
    after: 'useful' | 'unnecessary' | null;
  }> {
    const db = this.database();
    const read = db.prepare('SELECT user_frame_value FROM cards WHERE id = ?');
    const update = db.prepare('UPDATE cards SET user_frame_value = ? WHERE id = ?');
    const changed: Array<{
      cardId: string;
      before: 'useful' | 'unnecessary' | null;
      after: 'useful' | 'unnecessary' | null;
    }> = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { cardId, value } of changes) {
        const row = read.get(cardId) as Row | undefined;
        if (!row) continue;
        const before = (row.user_frame_value ?? null) as 'useful' | 'unnecessary' | null;
        if (before === value) continue;
        update.run(value, cardId);
        changed.push({ cardId, before, after: value });
      }
      db.exec('COMMIT');
      return changed;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  readCard(day: string, id: string): CardRecord | null {
    const row = this.database()
      .prepare('SELECT * FROM cards WHERE id = ? AND day = ?')
      .get(id, day) as Row | undefined;
    return row ? rowToCard(row) : null;
  }

  listDay(day: string): CardRecord[] {
    const rows = this.database()
      .prepare(
        'SELECT * FROM cards WHERE day = ? AND COALESCE(archived, 0) = 0 ORDER BY created ASC, id ASC'
      )
      .all(day) as Row[];
    return rows.map(rowToCard);
  }

  /**
   * Every day that has cards, newest first, always including today (the app
   * should be able to switch back to a fresh day even before the first card).
   */
  listDays(): string[] {
    const rows = this.database()
      .prepare('SELECT DISTINCT day FROM cards ORDER BY day DESC')
      .all() as Row[];
    const days = rows.map((row) => String(row.day ?? '')).filter((value) => value.length > 0);
    const today = dayKey(new Date());
    if (!days.includes(today)) days.push(today);
    return days.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  }

  getLessonNote(courseUrl: string): LessonNoteRecord | null {
    const key = canonicalizeLessonUrl(courseUrl);
    if (!key) return null;
    const row = this.database()
      .prepare('SELECT * FROM lesson_notes WHERE lesson_key = ?')
      .get(key) as Row | undefined;
    return row ? rowToLessonNote(row) : null;
  }

  saveLessonNoteWithResult(input: SaveLessonNoteInput): SaveLessonNoteResult {
    const key = canonicalizeLessonUrl(input.courseUrl);
    if (!key) throw new Error('lesson note 需要有效的 courseUrl');
    let existing = this.getLessonNote(input.courseUrl);
    const expectedRevision =
      typeof input.expectedRevision === 'number' && Number.isFinite(input.expectedRevision)
        ? Math.trunc(input.expectedRevision)
        : null;
    const now = new Date().toISOString();
    const explicitDay =
      typeof input.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.day) ? input.day : null;
    if (!existing) {
      const created: LessonNoteRecord = {
        lessonKey: key,
        courseUrl: key,
        courseTitle: input.courseTitle,
        day: explicitDay ?? dayKeyFromIso(now),
        markdown: input.markdown,
        updatedAt: now,
        vaultRelPath: null,
        revision: 1
      };
      // R3: INSERT OR IGNORE keeps the "empty lesson" first-draft race safe:
      // only the first writer creates revision 1; a concurrent writer re-reads
      // the row and is rejected below instead of overwriting it.
      const inserted = this.database()
        .prepare(
          `INSERT OR IGNORE INTO lesson_notes
             (lesson_key, course_url, course_title, day, markdown, updated_at, vault_rel_path, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          created.lessonKey,
          created.courseUrl,
          created.courseTitle,
          created.day,
          created.markdown,
          created.updatedAt,
          created.vaultRelPath,
          created.revision ?? 1
        );
      if (Number(inserted.changes) > 0) {
        return {
          ok: true,
          note: this.getLessonNote(input.courseUrl) ?? created,
          staleIgnored: false
        };
      }
      existing = this.getLessonNote(input.courseUrl);
      if (!existing) {
        return {
          ok: false,
          note: created,
          staleIgnored: true,
          conflict: true,
          error: LESSON_NOTE_CONFLICT_ERROR
        };
      }
    }
    if (expectedRevision === 0) {
      // R3: expectedRevision 0 means the client opened a not-yet-created empty
      // lesson. If another window has already written the first draft, the
      // row exists (revision 1) — never reuse revision 1 as a CAS baseline.
      return {
        ok: false,
        note: existing,
        staleIgnored: true,
        conflict: true,
        error: LESSON_NOTE_CONFLICT_ERROR
      };
    }
    if (expectedRevision !== null) {
      // R3: atomic compare-and-swap so two windows racing from the same
      // revision can never silently overwrite each other.
      const result = this.database()
        .prepare(
          `UPDATE lesson_notes SET
             course_url = ?,
             course_title = ?,
             day = ?,
             markdown = ?,
             updated_at = ?,
             vault_rel_path = COALESCE(vault_rel_path, ?),
             revision = revision + 1
           WHERE lesson_key = ? AND revision = ?`
        )
        .run(
          key,
          input.courseTitle,
          explicitDay ?? existing.day,
          input.markdown,
          now,
          existing.vaultRelPath,
          key,
          expectedRevision
        );
      if (Number(result.changes) === 0) {
        const latest = this.getLessonNote(input.courseUrl) ?? existing;
        return {
          ok: false,
          note: latest,
          staleIgnored: true,
          conflict: true,
          error: LESSON_NOTE_CONFLICT_ERROR
        };
      }
      const updated = this.getLessonNote(input.courseUrl);
      if (updated) return { ok: true, note: updated, staleIgnored: false };
    }
    const record: LessonNoteRecord = {
      lessonKey: key,
      courseUrl: key,
      courseTitle: input.courseTitle,
      day: explicitDay ?? existing.day ?? dayKeyFromIso(now),
      markdown: input.markdown,
      updatedAt: now,
      vaultRelPath: existing.vaultRelPath ?? null,
      revision: (existing.revision ?? 0) + 1
    };
    this.database()
      .prepare(
        `UPDATE lesson_notes SET
           course_url = ?,
           course_title = ?,
           day = ?,
           markdown = ?,
           updated_at = ?,
           vault_rel_path = COALESCE(vault_rel_path, ?),
           revision = revision + 1
         WHERE lesson_key = ?`
      )
      .run(
        record.courseUrl,
        record.courseTitle,
        record.day,
        record.markdown,
        record.updatedAt,
        record.vaultRelPath,
        record.lessonKey
      );
    return { ok: true, note: this.getLessonNote(input.courseUrl) ?? record, staleIgnored: false };
  }

  saveLessonNote(input: SaveLessonNoteInput): LessonNoteRecord {
    return this.saveLessonNoteWithResult(input).note;
  }

  listLessonNotes(day?: string): LessonNoteRecord[] {
    const rows = (
      typeof day === 'string' && day
        ? this.database()
            .prepare(
              'SELECT * FROM lesson_notes WHERE day = ? ORDER BY updated_at DESC, rowid DESC'
            )
            .all(day)
        : this.database()
            .prepare('SELECT * FROM lesson_notes ORDER BY updated_at DESC, rowid DESC')
            .all()
    ) as Row[];
    return rows.map(rowToLessonNote);
  }

  /**
   * R3: associate a lesson note with its exported Vault file. Only
   * `vault_rel_path` / `updated_at` change — `markdown` and `revision` are
   * never touched, so exporting an old draft can never clobber a newer draft
   * that another window saved in the meantime. Inserts a placeholder row only
   * when the lesson has no record yet.
   */
  setLessonNoteVaultPath(
    courseUrl: string,
    vaultRelPath: string,
    initialMarkdown?: string
  ): LessonNoteRecord | null {
    const key = canonicalizeLessonUrl(courseUrl);
    if (!key) return null;
    const now = new Date().toISOString();
    const updated = this.database()
      .prepare('UPDATE lesson_notes SET vault_rel_path = ?, updated_at = ? WHERE lesson_key = ?')
      .run(vaultRelPath, now, key);
    if (Number(updated.changes) === 0) {
      this.database()
        .prepare(
          `INSERT OR IGNORE INTO lesson_notes
             (lesson_key, course_url, course_title, day, markdown, updated_at, vault_rel_path, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          key,
          key,
          key,
          dayKeyFromIso(now),
          typeof initialMarkdown === 'string' ? initialMarkdown : '',
          now,
          vaultRelPath,
          1
        );
      // A concurrent writer may have created a real draft between the UPDATE
      // and INSERT; re-apply only the Vault path so its markdown survives.
      this.database()
        .prepare('UPDATE lesson_notes SET vault_rel_path = ?, updated_at = ? WHERE lesson_key = ?')
        .run(vaultRelPath, now, key);
    }
    return this.getLessonNote(courseUrl);
  }

  private readTranscriptCoverageMeta(audioRelative: string | null): {
    ranges?: Array<[number, number]>;
    corrupt?: boolean;
    audioPlaybackRate?: number;
    audioNormalized?: boolean;
    audioAsrNormalizedTo1x?: boolean;
    audioRawDurationSeconds?: number;
    audioVideoStartSeconds?: number;
    audioVideoEndSeconds?: number;
  } {
    if (!audioRelative) return {};
    try {
      const metaPath = `${this.resolveAsset(audioRelative)}.meta.json`;
      if (!fs.existsSync(metaPath)) return {};
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        transcriptCoverageRanges?: unknown;
        playbackRate?: unknown;
        normalized?: unknown;
        asrNormalizedTo1x?: unknown;
        rawDurationSeconds?: unknown;
        videoStartSeconds?: unknown;
        videoEndSeconds?: unknown;
      };
      if (!parsed || typeof parsed !== 'object') return { corrupt: true };
      const audioMeta: {
        audioPlaybackRate?: number;
        audioNormalized?: boolean;
        audioAsrNormalizedTo1x?: boolean;
        audioRawDurationSeconds?: number;
        audioVideoStartSeconds?: number;
        audioVideoEndSeconds?: number;
      } = {};
      if (
        typeof parsed.playbackRate === 'number' &&
        Number.isFinite(parsed.playbackRate) &&
        parsed.playbackRate > 0
      ) {
        audioMeta.audioPlaybackRate = parsed.playbackRate;
      }
      if (typeof parsed.normalized === 'boolean') {
        audioMeta.audioNormalized = parsed.normalized;
      }
      if (typeof parsed.asrNormalizedTo1x === 'boolean') {
        audioMeta.audioAsrNormalizedTo1x = parsed.asrNormalizedTo1x;
      }
      if (
        typeof parsed.rawDurationSeconds === 'number' &&
        Number.isFinite(parsed.rawDurationSeconds) &&
        parsed.rawDurationSeconds >= 0
      ) {
        audioMeta.audioRawDurationSeconds = parsed.rawDurationSeconds;
      }
      if (
        typeof parsed.videoStartSeconds === 'number' &&
        Number.isFinite(parsed.videoStartSeconds) &&
        parsed.videoStartSeconds >= 0
      ) {
        audioMeta.audioVideoStartSeconds = parsed.videoStartSeconds;
      }
      if (
        typeof parsed.videoEndSeconds === 'number' &&
        Number.isFinite(parsed.videoEndSeconds) &&
        parsed.videoEndSeconds >= 0
      ) {
        audioMeta.audioVideoEndSeconds = parsed.videoEndSeconds;
      }
      // Ordinary recording sidecars (sessionId/playbackRate/rawDurationSeconds)
      // omit transcriptCoverageRanges and are not transcript-coverage sidecars.
      if (!('transcriptCoverageRanges' in parsed)) return audioMeta;
      if (!Array.isArray(parsed.transcriptCoverageRanges)) {
        return { ...audioMeta, corrupt: true };
      }
      const ranges: Array<[number, number]> = [];
      for (const entry of parsed.transcriptCoverageRanges) {
        if (!Array.isArray(entry) || entry.length < 2) return { ...audioMeta, corrupt: true };
        const start = Number(entry[0]);
        const end = Number(entry[1]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
          return { ...audioMeta, corrupt: true };
        }
        ranges.push([start, end]);
      }
      return { ...audioMeta, ranges };
    } catch {
      return { corrupt: true };
    }
  }

  private cardWithMeta(row: Row): CardWithMeta {
    const card = rowToCardWithMeta(row);
    const { ranges, corrupt, ...audioMeta } = this.readTranscriptCoverageMeta(card.audio);
    if (ranges !== undefined) {
      return { ...card, ...audioMeta, transcriptCoverageRanges: ranges };
    }
    return corrupt
      ? { ...card, ...audioMeta, transcriptCoverageCorrupt: true }
      : { ...card, ...audioMeta };
  }

  /** Read-only lookup of chunk coverage and transcript provenance for VPM. */
  listAudioChunksForTask(taskId: string): Array<{
    cardId: string;
    chunkIndex: number;
    startSec: number | null;
    endSec: number | null;
    status: string;
    source: string;
    segments: TranscriptSegment[];
    playbackRate?: number | null;
  }> {
    if (!taskId) return [];
    try {
      const table = this.database()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_audio_chunks'")
        .get();
      if (!table) return [];
      const columns = this.database()
        .prepare('PRAGMA table_info(task_audio_chunks)')
        .all() as Array<{ name?: unknown }>;
      const hasPlaybackRate = columns.some((column) => column.name === 'playback_rate');
      const selectCols = hasPlaybackRate
        ? 'card_id, chunk_index, start_sec, end_sec, status, source, segments_json, playback_rate'
        : 'card_id, chunk_index, start_sec, end_sec, status, source, segments_json';
      const rows = this.database()
        .prepare(`SELECT ${selectCols} FROM task_audio_chunks WHERE task_id = ? ORDER BY chunk_index ASC`)
        .all(taskId) as Row[];
      return rows.map((row) => ({
        cardId: typeof row.card_id === 'string' ? row.card_id : '',
        chunkIndex: Number(row.chunk_index) || 0,
        startSec: numberOrNull(row.start_sec),
        endSec: numberOrNull(row.end_sec),
        status: typeof row.status === 'string' ? row.status : '',
        source: typeof row.source === 'string' ? row.source : '',
        segments: parseList<TranscriptSegment>(row.segments_json),
        ...(hasPlaybackRate ? { playbackRate: numberOrNull(row.playback_rate) } : {})
      }));
    } catch {
      return [];
    }
  }

  listAllWithMeta(): CardWithMeta[] {
    const rows = this.database()
      .prepare('SELECT * FROM cards ORDER BY day ASC, created ASC, id ASC')
      .all() as Row[];
    return rows.map((row) => this.cardWithMeta(row));
  }

  /**
   * Item 284: private auto-frame metadata read. Deliberately kept out of
   * `CardRecord`, `CardWithMeta`, MCP, Vault exports and sample exports.
   */
  readAutoFrameMeta(cardId: string): string | null {
    const trimmed = typeof cardId === 'string' ? cardId.trim() : '';
    if (!trimmed) return null;
    const row = this.database()
      .prepare('SELECT auto_frame_meta FROM cards WHERE id = ? LIMIT 1')
      .get(trimmed) as Row | undefined;
    return typeof row?.auto_frame_meta === 'string' && row.auto_frame_meta.trim()
      ? row.auto_frame_meta
      : null;
  }

  /**
   * Item 284: list task-owned visual cards with the private pool metadata.
   * Missing task ownership is intentionally excluded; callers dealing with
   * legacy unowned cards use the conservative locked path instead.
   */
  listAutoVisualCardsForTask(taskId: string): AutoVisualCardMeta[] {
    const trimmed = typeof taskId === 'string' ? taskId.trim() : '';
    if (!trimmed) return [];
    const rows = this.database()
      .prepare(
        "SELECT id, day, task_id, anchor_seconds, image, auto_frame_meta, capture_source, audio, audio_only, has_image, user_frame_value, transcript, captions FROM cards WHERE task_id = ? ORDER BY anchor_seconds ASC, created ASC, id ASC"
      )
      .all(trimmed) as Row[];
    return rows
      .filter((row) => Number(row.has_image) !== 0 && Number(row.audio_only) === 0)
      .map((row) => ({
        cardId: String(row.id ?? ''),
        day: String(row.day ?? ''),
        taskId: stringOrNull(row.task_id),
        anchorSeconds: Number(row.anchor_seconds) || 0,
        image: String(row.image ?? ''),
        captureSource: stringOrNull(row.capture_source),
        autoFrameMeta:
          typeof row.auto_frame_meta === 'string' && row.auto_frame_meta.trim()
            ? row.auto_frame_meta
            : null,
        hasUserFrameValue: row.user_frame_value !== null && row.user_frame_value !== undefined,
        hasAudio: Boolean(stringOrNull(row.audio)),
        hasTranscript: parseList<unknown>(row.transcript).length > 0,
        hasCaptions: parseList<unknown>(row.captions).length > 0
      }));
  }

  readCardWithMeta(id: string): CardWithMeta | null {
    const row = this.database().prepare('SELECT * FROM cards WHERE id = ?').get(id) as
      Row | undefined;
    return row ? this.cardWithMeta(row) : null;
  }

  getCardById(id: string): CardWithMeta | null {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) return null;
    const row = this.database().prepare('SELECT * FROM cards WHERE id = ? LIMIT 1').get(trimmed) as
      Row | undefined;
    return row ? this.cardWithMeta(row) : null;
  }

  findCardById(id: string): CardWithMeta | null {
    return this.getCardById(id);
  }

  findCardDay(id: string): string | null {
    const row = this.database().prepare('SELECT day FROM cards WHERE id = ?').get(id) as
      Row | undefined;
    return row && typeof row.day === 'string' ? row.day : null;
  }

  private findCardRowByOperationId(operationId: string): Row | null {
    const trimmed = operationId.trim();
    if (!trimmed) return null;
    const row = this.database()
      .prepare('SELECT * FROM cards WHERE operation_id = ? LIMIT 1')
      .get(trimmed) as Row | undefined;
    return row ?? null;
  }

  /** M08: persistent idempotency lookup that survives app restarts. */
  findCardByOperationId(operationId: string): { cardId: string; anchor: string } | null {
    const row = this.findCardRowByOperationId(operationId);
    if (!row) return null;
    return { cardId: String(row.id ?? ''), anchor: String(row.anchor ?? '') };
  }

  /** N02: cards owned by a distill task for task-scoped audio retry isolation. */
  listCardsByTaskId(taskId: string): CardRecord[] {
    const trimmed = taskId.trim();
    if (!trimmed) return [];
    const rows = this.database()
      .prepare('SELECT * FROM cards WHERE task_id = ? ORDER BY created ASC, id ASC')
      .all(trimmed) as Row[];
    return rows.map(rowToCard);
  }

  setCardTaskId(day: string, id: string, taskId: string): void {
    this.database()
      .prepare('UPDATE cards SET task_id = ? WHERE id = ? AND day = ?')
      .run(taskId.trim() || null, id, day);
  }

  claimCardTaskId(cardId: string, taskId: string): boolean;
  claimCardTaskId(day: string, cardId: string, taskId: string): boolean;
  claimCardTaskId(first: string, second: string, third?: string): boolean {
    const dayFilter = typeof third === 'string' ? first.trim() : '';
    const cardId = typeof third === 'string' ? second.trim() : first.trim();
    const taskId = (typeof third === 'string' ? third : second).trim();
    if (!cardId || !taskId) return false;
    const sql = dayFilter
      ? "UPDATE cards SET task_id = ? WHERE id = ? AND day = ? AND (task_id IS NULL OR TRIM(task_id) = '' OR task_id = ?)"
      : "UPDATE cards SET task_id = ? WHERE id = ? AND (task_id IS NULL OR TRIM(task_id) = '' OR task_id = ?)";
    const result = dayFilter
      ? this.database().prepare(sql).run(taskId, cardId, dayFilter, taskId)
      : this.database().prepare(sql).run(taskId, cardId, taskId);
    return Number(result.changes) > 0;
  }

  countAll(): number {
    const row = this.database().prepare('SELECT COUNT(*) AS n FROM cards').get() as Row | undefined;
    return row ? Number(row.n) || 0 : 0;
  }

  updateNote(day: string, id: string, note: string): UpdateCardResult {
    const started = performance.now();
    const existing = this.readCard(day, id);
    if (!existing) throw new Error(`Card not found: ${day}/${id}`);
    this.database()
      .prepare('UPDATE cards SET note = ? WHERE id = ? AND day = ?')
      .run(note, id, day);
    const writeMs = Math.round((performance.now() - started) * 10) / 10;
    return { card: { ...existing, note }, writeMs };
  }

  setTranscript(
    day: string,
    id: string,
    transcript: TranscriptSegment[],
    audioRelativePath: string | null,
    meta: TranscriptMetaInput = {}
  ): UpdateCardResult {
    const started = performance.now();
    const existing = this.readCard(day, id);
    if (!existing) throw new Error(`Card not found: ${day}/${id}`);
    const incoming = (Array.isArray(transcript) ? transcript : [])
      .map((segment) => ({ ...segment }))
      .filter((segment) => typeof segment.text === 'string' && segment.text.trim().length > 0);
    const hadValidTranscript = existing.transcript.some(
      (segment) => typeof segment.text === 'string' && segment.text.trim().length > 0
    );
    const keepPrevious = incoming.length === 0 && hadValidTranscript;
    const segments = keepPrevious
      ? existing.transcript.map((segment) => ({ ...segment }))
      : incoming;
    let audioToStore: string | null = existing.audio;
    if (audioRelativePath === null) {
      audioToStore = null;
    } else if (typeof audioRelativePath === 'string') {
      const normalized = this.normalizeAudioRelPath(audioRelativePath);
      // Reject out-of-store absolute paths instead of persisting machine directories.
      audioToStore = normalized ?? existing.audio;
    }
    const nextStatus = keepPrevious
      ? (existing.transcriptStatus ?? null)
      : segments.length > 0
        ? 'ok'
        : (existing.transcriptStatus ?? null);
    const nextError = keepPrevious
      ? (existing.transcriptError ?? null)
      : segments.length > 0
        ? null
        : (existing.transcriptError ?? null);
    const windowMode =
      meta.audioWindowStart === undefined
        ? 0
        : meta.transcriptTimeBase === 'course_absolute'
          ? 1
          : 2;
    const nextTimeBase = meta.transcriptTimeBase ?? existing.transcriptTimeBase;
    this.database()
      .prepare(
        `UPDATE cards SET transcript = ?, audio = ?,
           audio_window_start = CASE
             WHEN ? = 1 THEN ?
             WHEN ? = 2 THEN COALESCE(?, audio_window_start)
             ELSE audio_window_start
           END,
           audio_duration_seconds = COALESCE(?, audio_duration_seconds),
           transcript_source = COALESCE(?, transcript_source),
           transcript_time_base = COALESCE(?, transcript_time_base),
           transcript_status = ?,
           transcript_error = ?
         WHERE id = ? AND day = ?`
      )
      .run(
        JSON.stringify(segments),
        audioToStore,
        keepPrevious ? 0 : windowMode,
        numberOrNull(meta.audioWindowStart),
        keepPrevious ? 0 : windowMode,
        numberOrNull(meta.audioWindowStart),
        numberOrNull(meta.audioDurationSeconds),
        keepPrevious ? null : stringOrNull(meta.transcriptSource),
        keepPrevious ? null : (nextTimeBase ?? null),
        nextStatus,
        nextError,
        id,
        day
      );
    const writeMs = Math.round((performance.now() - started) * 10) / 10;
    return {
      card: {
        ...existing,
        transcript: segments,
        audio: audioToStore,
        transcriptStatus: nextStatus ?? undefined,
        transcriptError: nextError,
        ...(!keepPrevious && nextTimeBase ? { transcriptTimeBase: nextTimeBase } : {})
      },
      writeMs
    };
  }

  setTranscriptStatus(
    day: string,
    id: string,
    status: 'ok' | 'pending' | 'failed',
    error?: string | null
  ): void {
    const normalizedError = status === 'failed' ? (error ?? null) : null;
    this.database()
      .prepare(
        'UPDATE cards SET transcript_status = ?, transcript_error = ? WHERE id = ? AND day = ?'
      )
      .run(status, normalizedError, id, day);
  }

  setAudioPath(day: string, id: string, audioRelativePath: string | null): void {
    const normalized =
      audioRelativePath === null ? null : this.normalizeAudioRelPath(audioRelativePath);
    this.database()
      .prepare('UPDATE cards SET audio = ? WHERE id = ? AND day = ?')
      .run(normalized, id, day);
  }

  /** Lists course titles whose foreground lesson notes still cite `studydesk-card:<id>`. */
  findCardReferences(cardId: string): string[] {
    const trimmed = (cardId ?? '').trim();
    if (!trimmed) return [];
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`studydesk-card:${escaped}(?![A-Za-z0-9._-])`);
    const rows = this.database()
      .prepare('SELECT course_title, lesson_key, markdown FROM lesson_notes')
      .all() as Row[];
    const titles = new Set<string>();
    for (const row of rows) {
      const markdown = String(row.markdown ?? '');
      if (!markdown || !pattern.test(markdown)) continue;
      const title = String(row.course_title ?? '').trim() || String(row.lesson_key ?? '').trim();
      if (title) titles.add(title);
    }
    return [...titles];
  }

  /** D13/P0-2: persisted note references merged with live unsaved-draft references. */
  private collectCardReferences(
    cardId: string,
    activeNoteRefs?: DeleteCardOptions['activeNoteRefs']
  ): string[] {
    const labels = new Set(this.findCardReferences(cardId));
    for (const ref of activeNoteRefs ?? []) {
      if (!ref || ref.cardId !== cardId) continue;
      const label =
        typeof ref.lessonLabel === 'string' && ref.lessonLabel.trim()
          ? ref.lessonLabel.trim()
          : '未保存草稿';
      labels.add(label);
    }
    return [...labels];
  }

  /** Soft-archives a card so drafts keep their screenshots while the day list hides it. */
  archiveCard(day: string, id: string): boolean {
    const result = this.database()
      .prepare('UPDATE cards SET archived = 1 WHERE id = ? AND day = ?')
      .run(id, day);
    return Number(result.changes) > 0;
  }

  /**
   * Deletes the SQLite row and best-effort removes the card's image + audio
   * asset files. Returns false when the card does not exist. When `options`
   * is passed without `force`, referenced cards are refused.
   */
  deleteCard(day: string, id: string, options?: DeleteCardOptions): boolean {
    const existing = this.readCard(day, id);
    if (!existing) return false;
    const expectedOwner =
      typeof options?.expectedOwnerTaskId === 'string' ? options.expectedOwnerTaskId.trim() : '';
    const requireExplicitOwner = options?.requireExplicitOwner === true;
    if (expectedOwner) {
      if (requireExplicitOwner) {
        if (!existing.taskId || existing.taskId !== expectedOwner) return false;
      } else if (existing.taskId && existing.taskId !== expectedOwner) {
        return false;
      }
    }
    if (
      options &&
      options.force !== true &&
      this.collectCardReferences(id, options.activeNoteRefs).length > 0
    ) {
      return false;
    }
    const db = this.database();
    let changes = 0;
    let inTx = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const result = expectedOwner
        ? requireExplicitOwner
          ? db
              .prepare('DELETE FROM cards WHERE id = ? AND day = ? AND task_id = ?')
              .run(id, day, expectedOwner)
          : db
              .prepare(
                "DELETE FROM cards WHERE id = ? AND day = ? AND (task_id IS NULL OR TRIM(task_id) = '' OR task_id = ?)"
              )
              .run(id, day, expectedOwner)
        : db.prepare('DELETE FROM cards WHERE id = ? AND day = ?').run(id, day);
      changes = Number(result.changes);
      // Astra R2/R3 P1-10: once the card row is confirmed deleted, purge ALL
      // task_audio_chunks rows referencing that deleted card across EVERY task
      // in the same SQLite transaction so no sibling task retains stale pending
      // rows after the card disappears.
      if (changes > 0) {
        const hasChunkTable = db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_audio_chunks'"
          )
          .get();
        if (hasChunkTable) {
          db.prepare('DELETE FROM task_audio_chunks WHERE card_id = ?').run(id);
        }
      }
      db.exec('COMMIT');
      inTx = false;
    } catch (error) {
      if (inTx) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback errors
        }
      }
      throw error;
    }
    if (changes <= 0) return false;
    if (!this.isAssetReferencedByOtherLiveRecord(existing.image, existing.id)) {
      this.removeAssetFile(existing.image);
    }
    this.removeCardAudioFiles(existing.day, existing.id, existing.audio, options?.legacyAudioDays);
    return true;
  }

  /**
   * Astra R3/R4 P1-12: verify no other live card or remaining task_audio_chunks
   * row still references a relative asset path (or depends on it as an original
   * sidecar for a transcoded `.wav` / `-asr.wav` file) before unlinking.
   */
  private isAssetReferencedByOtherLiveRecord(
    relativePath: string | null | undefined,
    deletedCardId: string
  ): boolean {
    const raw = typeof relativePath === 'string' ? relativePath.trim() : '';
    if (!raw) return false;
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const isMeta = normalized.endsWith('.meta.json');
    const assetRel = isMeta ? normalized.slice(0, -'.meta.json'.length) : normalized;
    if (!assetRel) return false;
    // Build candidate dependent paths: literal asset, plus transcoded .wav/-asr.wav
    // siblings that read `<stem>.<origExt>.meta.json` via sidecar fallback.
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
    const relList = Array.from(candidateRels);
    const placeholders = relList.map(() => '?').join(', ');
    try {
      const db = this.database();
      // If another live card's ID equals this file's stem (e.g. `first-v2` vs `first`), protect it!
      if (stem && stem !== deletedCardId) {
        const stemCard = db
          .prepare('SELECT 1 FROM cards WHERE id = ? AND id != ? LIMIT 1')
          .get(stem, deletedCardId);
        if (stemCard) return true;
      }
      const cardRef = db
        .prepare(
          `SELECT 1 FROM cards WHERE id != ? AND (audio IN (${placeholders}) OR image IN (${placeholders})) LIMIT 1`
        )
        .get(deletedCardId, ...relList, ...relList);
      if (cardRef) return true;
      const hasChunkTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_audio_chunks'")
        .get();
      if (hasChunkTable) {
        const chunkRef = db
          .prepare(
            `SELECT 1 FROM task_audio_chunks WHERE card_id != ? AND audio_rel_path IN (${placeholders}) LIMIT 1`
          )
          .get(deletedCardId, ...relList);
        if (chunkRef) return true;
      }
    } catch {
      // Fail safe: if DB verification fails, skip deleting uncertain asset files.
      return true;
    }
    return false;
  }

  private removeCardAudioFiles(
    day: string,
    id: string,
    currentAudio: string | null,
    legacyAudioDays?: string[]
  ): void {
    const safeUnlinkRel = (relPath: string | null | undefined): void => {
      if (!relPath) return;
      if (this.isAssetReferencedByOtherLiveRecord(relPath, id)) return;
      this.removeAssetFile(relPath);
    };
    safeUnlinkRel(currentAudio);
    if (currentAudio) {
      safeUnlinkRel(`${currentAudio}.meta.json`);
    }
    const safeIdStem = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    const matchesLegacyAsrName = (name: string): boolean =>
      name === `${id}-asr.wav` ||
      name === `${id}-asr.wav.meta.json` ||
      (safeIdStem.length > 0 &&
        (name === `${safeIdStem}-asr.wav` || name === `${safeIdStem}-asr.wav.meta.json`));
    const stripMetaSuffix = (name: string): string =>
      name.endsWith('.meta.json') ? name.slice(0, -'.meta.json'.length) : name;

    try {
      const dir = this.resolveAsset(`audio/${day}`);
      for (const name of fs.readdirSync(dir)) {
        const baseName = stripMetaSuffix(name);
        const stem = baseName.replace(/\.[^.]+$/, '');
        if (stem === id || stem.startsWith(`${id}-v`) || matchesLegacyAsrName(name)) {
          safeUnlinkRel(`audio/${day}/${name}`);
        }
      }
    } catch {
      // Audio directory may not exist.
    }

    // Astra R3 P1-12: scan ONLY caller-verified `legacyAudioDays` (e.g. owning
    // task.day on cross-midnight delete), NEVER blindly scan the previous day,
    // and ALWAYS skip any file referenced by another live card or chunk row.
    const extraDays = new Set<string>();
    for (const d of legacyAudioDays ?? []) {
      if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.trim()) && d.trim() !== day) {
        extraDays.add(d.trim());
      }
    }
    for (const extraDay of extraDays) {
      try {
        const extraDir = this.resolveAsset(`audio/${extraDay}`);
        for (const name of fs.readdirSync(extraDir)) {
          if (!matchesLegacyAsrName(name)) continue;
          safeUnlinkRel(`audio/${extraDay}/${name}`);
        }
      } catch {
        // Directory may not exist.
      }
    }
  }

  private removeAssetFile(relativePath: string | null | undefined): void {
    if (!relativePath) return;
    try {
      this.retryFileLock(() => fs.rmSync(this.resolveAsset(relativePath), { force: true }));
    } catch {
      // Best-effort cleanup; the row is already gone.
    }
  }

  /** Write and verify a brand-new card PNG without inserting any DB row yet. */
  private prepareCardImageFile(input: SaveCardInput): {
    day: string;
    relative: string;
    absolute: string;
  } {
    if (!input.png || input.png.length === 0) throw new Error('卡片图片不能为空');
    const day = /^\d{4}-\d{2}-\d{2}$/.test(input.day) ? input.day : dayKeyFromIso(input.created);
    const ext =
      input.imageExtension === 'jpg' || input.imageExtension === 'jpeg'
        ? 'jpg'
        : input.imageExtension === 'webp'
          ? 'webp'
          : 'png';
    const relative = `assets/${day}/${input.id}.${ext}`;
    const absolute = this.resolveAsset(relative);
    if (fs.existsSync(absolute)) throw new Error(`卡片图片已存在：${relative}`);
    const dir = path.dirname(absolute);
    fs.mkdirSync(dir, { recursive: true });
    const dirIdentity = this.directoryIdentity(dir);
    const temp = this.shortTempPath(dir);
    try {
      this.writeExclusive(temp, input.png);
      const identity = fs.lstatSync(temp, { bigint: true });
      if (!identity.isFile() || identity.isSymbolicLink()) {
        throw new Error('卡片图片临时文件身份不合法');
      }
      this.assertChainIdentity(absolute, dirIdentity, relative);
      this.publishVerifiedImage(temp, identity, absolute, input.png.length);
      return { day, relative, absolute };
    } catch (error) {
      try {
        this.removeTempFile(temp);
      } catch {
        // best effort
      }
      this.removeAssetFile(relative);
      throw error;
    }
  }

  /** Insert one already-published image row inside the caller's transaction. */
  private insertPreparedCardRow(
    db: DatabaseSync,
    input: SaveCardInput,
    prepared: { day: string; relative: string }
  ): CardRecord {
    const taskId =
      typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : null;
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim()
        ? input.operationId.trim().slice(0, 200)
        : null;
    const record: CardRecord = {
      id: input.id,
      day: prepared.day,
      created: input.created,
      source: input.source ?? 'webview',
      track: input.track === 'distill' ? 'distill' : 'manual',
      course: input.course,
      courseUrl: input.courseUrl,
      anchor: formatAnchor(input.anchorSeconds),
      anchorSeconds: Math.max(0, Math.floor(input.anchorSeconds)),
      image: prepared.relative,
      audio: input.audio ?? null,
      captions: input.captions ? [...input.captions] : [],
      transcript: input.transcript ? input.transcript.map((segment) => ({ ...segment })) : [],
      width: input.width,
      height: input.height,
      note: input.note ?? '',
      archived: input.archived === true,
      audioOnly:
        input.audioOnly === true ||
        (input.audioOnly !== false && input.hasImage === false && Boolean(input.audio)),
      hasImage: input.hasImage !== undefined ? input.hasImage !== false : input.audioOnly !== true,
      captureSource: input.captureSource,
      transcriptStatus: input.transcriptStatus,
      transcriptError: input.transcriptError ?? null,
      taskId,
      operationId,
      ...(input.transcriptTimeBase ? { transcriptTimeBase: input.transcriptTimeBase } : {})
    };
    db.prepare(
      `INSERT INTO cards (id, day, created, source, track, course, course_url, anchor, anchor_seconds, image, audio, captions, transcript, width, height, note, duration_seconds, audio_window_start, audio_duration_seconds, transcript_source, archived, audio_only, has_image, capture_source, transcript_status, transcript_error, transcript_time_base, task_id, operation_id, auto_frame_meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      record.id,
      record.day,
      record.created,
      record.source,
      record.track ?? 'manual',
      record.course,
      record.courseUrl,
      record.anchor,
      record.anchorSeconds,
      record.image,
      record.audio,
      JSON.stringify(record.captions),
      JSON.stringify(record.transcript),
      record.width,
      record.height,
      record.note,
      numberOrNull(input.durationSeconds),
      numberOrNull(input.audioWindowStart),
      numberOrNull(input.audioDurationSeconds),
      stringOrNull(input.transcriptSource),
      record.archived ? 1 : 0,
      record.audioOnly ? 1 : 0,
      record.hasImage === false ? 0 : 1,
      record.captureSource ?? null,
      record.transcriptStatus ?? null,
      record.transcriptError ?? null,
      record.transcriptTimeBase ?? null,
      taskId,
      operationId,
      input.autoFrameMeta ?? null
    );
    return record;
  }

  /**
   * Item 284 BoundedFramePool swap. The new PNG is written and published
   * before the transaction starts, and is removed on every guard/DB failure.
   * The victim's PNG is deleted only after COMMIT, so rollback and Windows
   * file locks can never leave SQLite pointing at a missing image.
   */
  replaceAutoVisual(
    input: ReplaceAutoVisualInput,
    victimCardId: string,
    options: ReplaceAutoVisualOptions = {}
  ): ReplaceAutoVisualResult {
    const victimId = typeof victimCardId === 'string' ? victimCardId.trim() : '';
    if (!victimId) return { ok: false, reason: 'victim_missing', error: '缺少待替换画面 ID' };
    const newInput = input?.newCard;
    if (!newInput || newInput.id === victimId) {
      return { ok: false, reason: 'conflict', error: '新画面 ID 非法' };
    }
    if (!newInput.taskId || !newInput.taskId.trim()) {
      return { ok: false, reason: 'conflict', error: '新画面必须有明确的任务归属' };
    }
    const autoFrameMeta = typeof input.autoFrameMeta === 'string' ? input.autoFrameMeta.trim() : '';
    if (!autoFrameMeta) return { ok: false, reason: 'conflict', error: '缺少 auto_frame_meta' };
    const taskId = newInput.taskId.trim();
    const victimBefore = this.readCardWithMeta(victimId);
    if (!victimBefore) {
      return { ok: false, reason: 'victim_missing', error: '待替换画面不存在' };
    }
    let preparedImage: { day: string; relative: string; absolute: string };
    try {
      preparedImage = this.prepareCardImageFile(newInput);
    } catch (error) {
      return {
        ok: false,
        reason: 'write_failed',
        error: `写入新画面失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
    const newCardId = newInput.id;
    let victim: CardRecord | null = null;
    let taskCardIdsUpdated = false;
    let committed = false;
    try {
      const db = this.database();
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT * FROM cards WHERE id = ?').get(victimId) as Row | undefined;
        if (!row) throw new Error('待替换画面已不存在');
        victim = rowToCard(row);
        if (
          victim.captureSource !== 'web-auto-sample' ||
          !victim.taskId ||
          victim.taskId !== taskId
        ) {
          throw new Error('待替换画面不是同一任务的 web-auto-sample 自动采样帧');
        }
        if (
          victim.hasImage !== true ||
          victim.audioOnly === true ||
          Boolean(victim.audio) ||
          victim.transcript.length > 0 ||
          victim.captions.length > 0 ||
          victim.archived === true ||
          Boolean(victim.operationId)
        ) {
          throw new Error('待替换画面带有音频、转写、字幕、归档、操作引用或人工标记');
        }
        // P0-3: the DELETE guard must independently re-check the human mark so
        // even a stale in-memory victim snapshot can never evict a locked frame.
        const markRow = db
          .prepare('SELECT user_frame_value FROM cards WHERE id = ?')
          .get(victimId) as Row | undefined;
        if (markRow?.user_frame_value !== null && markRow?.user_frame_value !== undefined) {
          throw new Error('待替换画面已被用户标记为有用/无用，自动替换已锁定');
        }
        const chunkRef = db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_audio_chunks'"
          )
          .get();
        if (chunkRef) {
          const rowChunk = db
            .prepare('SELECT 1 FROM task_audio_chunks WHERE card_id = ? LIMIT 1')
            .get(victimId);
          if (rowChunk) throw new Error('待替换画面仍被音频分片引用');
        }
        const artifactTable = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vpm_artifacts'")
          .get();
        if (artifactTable) {
          const artifact = db
            .prepare('SELECT 1 FROM vpm_artifacts WHERE card_id = ? LIMIT 1')
            .get(victimId);
          if (artifact) throw new Error('待替换画面仍被 VPM 证据引用');
        }
        const noteRows = db.prepare('SELECT markdown FROM lesson_notes').all() as Row[];
        const escaped = victimId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`studydesk-card:${escaped}(?![A-Za-z0-9._-])`);
        if (noteRows.some((entry) => pattern.test(String(entry.markdown ?? '')))) {
          throw new Error('待替换画面仍被伴看笔记引用');
        }
        if (
          options.guard &&
          options.guard({ taskId, victimCardId: victimId, victimCard: victim }) !== true
        ) {
          throw new Error('待替换画面仍被当前草稿或外部业务引用');
        }
        // Only insert the already-published PNG after every guard passed.
        this.insertPreparedCardRow(db, { ...newInput, autoFrameMeta }, preparedImage);
        const deleted = db
          .prepare(
            "DELETE FROM cards WHERE id = ? AND task_id = ? AND capture_source = 'web-auto-sample' AND COALESCE(has_image, 1) = 1 AND COALESCE(audio_only, 0) = 0 AND (audio IS NULL OR TRIM(audio) = '') AND archived = 0 AND (operation_id IS NULL OR TRIM(operation_id) = '') AND user_frame_value IS NULL"
          )
          .run(victimId, taskId);
        if (Number(deleted.changes) !== 1) throw new Error('条件删除待替换画面失败');
        const taskRow = db
          .prepare('SELECT card_ids_json FROM distill_tasks WHERE id = ?')
          .get(taskId) as Row | undefined;
        if (taskRow) {
          const raw = typeof taskRow.card_ids_json === 'string' ? taskRow.card_ids_json : '[]';
          let ids: unknown = [];
          try {
            ids = JSON.parse(raw);
          } catch {
            ids = [];
          }
          if (Array.isArray(ids)) {
            let found = false;
            const next: string[] = [];
            for (const value of ids) {
              if (typeof value !== 'string' || !value.trim()) continue;
              const id = value.trim();
              if (id === victimId) {
                if (!found) {
                  next.push(newCardId);
                  found = true;
                }
                continue;
              }
              if (!next.includes(id)) next.push(id);
            }
            if (!found) {
              // The task never enumerated this victim in card_ids_json; do not
              // silently add a new member the pre-existing task did not own.
            } else {
              if (!next.includes(newCardId)) next.push(newCardId);
              db.prepare('UPDATE distill_tasks SET card_ids_json = ? WHERE id = ?').run(
                JSON.stringify(next),
                taskId
              );
              taskCardIdsUpdated = true;
            }
          }
        }
        db.exec('COMMIT');
        committed = true;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors; the original error is authoritative.
        }
        throw error;
      }
    } catch (error) {
      this.removeAssetFile(preparedImage.relative);
      const message = error instanceof Error ? error.message : String(error);
      const reason: NonNullable<ReplaceAutoVisualResult['reason']> = message.startsWith(
        '待替换画面'
      )
        ? message.includes('已不存在')
          ? 'victim_missing'
          : 'protected'
        : /SQLITE|database|disk|ENOENT|EACCES|EBUSY|I\/O/i.test(message)
          ? 'io_error'
          : 'conflict';
      return { ok: false, reason, error: message };
    }
    if (!committed) {
      this.removeAssetFile(preparedImage.relative);
      return { ok: false, reason: 'io_error', error: '事务未提交' };
    }
    const newCard = this.readCardWithMeta(newCardId);
    if (!newCard) {
      return { ok: false, reason: 'io_error', error: '提交后未找到新画面' };
    }
    if (victim && victim.image && victim.image.startsWith('assets/')) {
      try {
        if (!this.isAssetReferencedByOtherLiveRecord(victim.image, victimId)) {
          const victimImageAbs = this.resolveAsset(victim.image);
          void fs.promises.rm(victimImageAbs, { force: true }).catch(() => {
            // Windows file locks and transient IO errors must never roll back
            // an already committed visual swap.
          });
        }
      } catch {
        // Unprovable paths stay on disk.
      }
    }
    // New row is committed. Caller controls when to run this optional repair to
    // keep task member lists consistent on task-store caches.
    if (taskCardIdsUpdated && options.repairTaskCardIds) {
      try {
        const row = this.database()
          .prepare('SELECT card_ids_json FROM distill_tasks WHERE id = ?')
          .get(taskId) as Row | undefined;
        const ids = row ? parseList<string>(row.card_ids_json) : [];
        options.repairTaskCardIds(taskId, ids);
      } catch {
        // Repair is best-effort; the SQLite transaction is authoritative.
      }
    }
    return {
      ok: true,
      newCard,
      victimCardId: victimId,
      taskCardIdsUpdated
    };
  }
}
