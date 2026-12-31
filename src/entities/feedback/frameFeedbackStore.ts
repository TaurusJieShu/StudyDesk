import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  FRAME_FEEDBACK_DEFAULT_MAX_MB,
  FRAME_FEEDBACK_DUPLICATE_OF_MAX_LENGTH,
  isFrameFeedbackReason,
  isHumanPriorityFrameFeedbackKind,
  type FrameFeedbackCaptureAction,
  type FrameFeedbackLabelKind,
  type FrameFeedbackMaxMb,
  type FrameFeedbackPlatformKind,
  type FrameFeedbackReadItem,
  type FrameFeedbackReadSummary,
  type FrameFeedbackReason,
  type FrameFeedbackStats
} from '../../shared/frameFeedback';
import { isDistillContentPresetId } from '../../shared/distillPolicy';
import type { DistillTask } from '../../shared/tasks';
import { canonicalizeLessonUrl } from '../../shared/url';
import type { CardRecord } from '../card/model';
import type { CardWithMeta, SaveCardResult } from '../store/studyStore';
import { renderFeedbackJpeg } from '../vpm/nodeImageProcessor';

const LABELS = {
  deleted_frame: { rank: 7, score: 0 },
  note_cited: { rank: 6, score: 1 },
  manual_capture: { rank: 5, score: 1 },
  evidence_used: { rank: 4, score: 1 },
  agent_unnecessary: { rank: 4, score: 0 },
  agent_useful: { rank: 4, score: 1 },
  reviewed_kept: { rank: 3, score: 0.7 },
  unreviewed_kept: { rank: 2, score: null }
} satisfies Record<FrameFeedbackLabelKind, { rank: number; score: number | null }>;

const EMPTY_STATS: FrameFeedbackStats = {
  total: 0,
  strongPositive: 0,
  weakPositive: 0,
  strongNegative: 0,
  unreviewed: 0,
  agentUsefulCount: 0,
  agentUnnecessaryCount: 0,
  videos: 0,
  imageBytes: 0,
  skippedCount: 0
};

type Source = {
  card: CardRecord & Partial<Pick<CardWithMeta, 'durationSeconds'>>;
  imagePath: () => string;
  task?: DistillTask | null;
  mediaKey?: string | null;
  captureAction?: FrameFeedbackCaptureAction;
  agentReason?: FrameFeedbackReason | null;
  duplicateOf?: string | null;
};
type Sample = Record<string, SQLInputValue> & {
  sample_id: string;
  card_id: string | null;
  card_key: string;
  task_key: string | null;
  video_group_id: string;
  group_method: string;
  platform_kind: FrameFeedbackPlatformKind;
  image_rel_path: string;
  image_bytes: number;
  label_kind: FrameFeedbackLabelKind;
  capture_action: FrameFeedbackCaptureAction;
  metrics_json: string | null;
  updated_at: string;
};
type Review = {
  deleted_count: number;
  max_deleted_index: number | null;
  total_frames: number;
  settled_at: string | null;
  deleted_indices_json: string;
};
type Position = {
  frame_index: number;
  total_frames: number;
  task_deleted_count: number;
  max_deleted_index: number | null;
};

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function numerical(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseMetrics(raw: unknown): {
  agentReason: FrameFeedbackReason | null;
  duplicateOf: string | null;
} {
  if (typeof raw !== 'string' || !raw) return { agentReason: null, duplicateOf: null };
  try {
    const parsed = JSON.parse(raw) as { agentReason?: unknown; duplicateOf?: unknown } | null;
    return {
      agentReason: isFrameFeedbackReason(parsed?.agentReason) ? parsed.agentReason : null,
      duplicateOf:
        typeof parsed?.duplicateOf === 'string' &&
        parsed.duplicateOf.trim().length > 0 &&
        parsed.duplicateOf.trim().length <= FRAME_FEEDBACK_DUPLICATE_OF_MAX_LENGTH
          ? parsed.duplicateOf.trim()
          : null
    };
  } catch {
    return { agentReason: null, duplicateOf: null };
  }
}

function frameValueForLabelKind(kind: FrameFeedbackLabelKind): 'useful' | 'unnecessary' {
  return kind === 'deleted_frame' || kind === 'agent_unnecessary' ? 'unnecessary' : 'useful';
}

function platformFor(url: string, task?: DistillTask | null): FrameFeedbackPlatformKind {
  if (task?.kind === 'local_video' || url.startsWith('file:')) return 'local';
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  const matches = (domain: string) => host === domain || host.endsWith('.' + domain);
  if (matches('bilibili.com') || matches('b23.tv')) return 'bilibili';
  if (matches('icourse163.org') || matches('icourse163.com') || matches('imooc.com')) return 'mooc';
  if (matches('douyin.com')) return 'douyin';
  return 'web_other';
}

export function frameFeedbackAction(card: CardRecord): FrameFeedbackCaptureAction {
  if (card.captureSource === 'manual-crop') return 'manual_selection';
  if (card.captureSource === 'manual-add-frame') return 'manual_add_frame';
  if (card.captureSource === 'extension-capture') return 'extension_capture';
  if (card.track === 'distill') return 'automatic';
  return 'unknown';
}

function groupFor({ card, task, mediaKey }: Source) {
  const url = canonicalizeLessonUrl(task?.sourceUrl || card.courseUrl);
  const identities = [
    ['media_key', task?.mediaKey?.trim() || mediaKey?.trim()],
    ['video_sha256', task?.vaultVideoSha256?.trim().toLowerCase()],
    ['url', url],
    ['task_id', task?.id || card.taskId],
    ['card_id', card.id]
  ] as const;
  const [method, identity] = identities.find(([, value]) => Boolean(value)) ?? ['card_id', card.id];
  return {
    video_group_id: sha256(identity!),
    group_method: method,
    platform_kind: platformFor(url, task)
  };
}

function originalIndex(index: number, deletedIndices: number[]): number {
  // Positions refer to the gallery before the first deletion in this review.
  for (const deletedIndex of deletedIndices) {
    if (deletedIndex > index) break;
    index += 1;
  }
  return index;
}

export class FrameFeedbackStore {
  readonly directory: string;
  enabled = false;
  private maxBytes = FRAME_FEEDBACK_DEFAULT_MAX_MB * 1024 ** 2;
  private db: DatabaseSync | null = null;

  constructor(userData: string, override = process.env.STUDYDESK_FRAME_FEEDBACK_DIR) {
    this.directory = path.resolve(override?.trim() || path.join(userData, 'frame-feedback'));
  }

  configure(enabled: boolean, maxMb: FrameFeedbackMaxMb): void {
    const maxBytes = maxMb * 1024 ** 2;
    const lowerLimit = maxBytes < this.maxBytes;
    const enabling = enabled && !this.enabled;
    this.enabled = enabled;
    this.maxBytes = maxBytes;
    if (lowerLimit || enabling) {
      try {
        const db = this.existingDb();
        if (db) this.evict(db);
      } catch {
        console.warn('[frame-feedback] Could not apply storage limit');
      }
    }
  }

  private existingDb(): DatabaseSync | null {
    return (
      this.db ??
      (fs.existsSync(path.join(this.directory, 'feedback.sqlite')) ? this.database() : null)
    );
  }

  private database(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(path.join(this.directory, 'images'), { recursive: true });
    const db = new DatabaseSync(path.join(this.directory, 'feedback.sqlite'));
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS samples (
          sample_id TEXT NOT NULL, card_id TEXT, card_key TEXT PRIMARY KEY, task_key TEXT,
          video_group_id TEXT NOT NULL, group_method TEXT NOT NULL, label REAL,
          label_kind TEXT NOT NULL, capture_action TEXT NOT NULL, had_conflict INTEGER NOT NULL,
          content_profile TEXT, platform_kind TEXT NOT NULL, timestamp_sec REAL, duration_sec REAL,
          orig_width INTEGER NOT NULL, orig_height INTEGER NOT NULL, saved_width INTEGER NOT NULL,
          saved_height INTEGER NOT NULL, frame_index INTEGER, total_frames INTEGER,
          task_deleted_count INTEGER, max_deleted_index INTEGER, metrics_json TEXT,
          image_rel_path TEXT NOT NULL, image_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS task_review_state (
          task_key TEXT PRIMARY KEY, deleted_count INTEGER NOT NULL, max_deleted_index INTEGER,
          total_frames INTEGER NOT NULL, settled_at TEXT, deleted_indices_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
        INSERT OR IGNORE INTO meta VALUES ('schema_version', 1), ('skipped_count', 0);
      `);
      const columns = db.prepare('PRAGMA table_info(samples)').all() as Array<{ name?: unknown }>;
      if (!columns.some((column) => column.name === 'card_id')) {
        db.exec('ALTER TABLE samples ADD COLUMN card_id TEXT');
      }
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private skip(): void {
    console.warn('[frame-feedback] Skipped a sample');
    try {
      this.database().exec("UPDATE meta SET value = value + 1 WHERE key = 'skipped_count'");
    } catch {
      // A feedback I/O failure must never change the business operation.
    }
  }

  private existing(db: DatabaseSync, cardId: string): Sample | undefined {
    return db.prepare('SELECT * FROM samples WHERE card_key = ?').get(sha256(cardId)) as
      Sample | undefined;
  }

  private prepare(
    db: DatabaseSync,
    source: Source,
    kind: FrameFeedbackLabelKind,
    position?: Position
  ) {
    const { card, task } = source;
    const previous = this.existing(db, card.id);
    const labelKind = previous && !this.wouldReplace(previous, kind) ? previous.label_kind : kind;
    const sampleId = previous?.sample_id ?? randomUUID();
    const imageRelPath = `images/${sampleId}.jpg`;
    const imagePath = path.join(this.directory, imageRelPath);
    const image =
      !previous || !fs.existsSync(imagePath)
        ? renderFeedbackJpeg(fs.readFileSync(source.imagePath()))
        : null;
    const metricsJson = (() => {
      if (previous && labelKind !== kind) {
        return previous.metrics_json ?? null;
      }
      if (labelKind === 'agent_unnecessary' || labelKind === 'agent_useful') {
        const metrics: { agentReason?: FrameFeedbackReason; duplicateOf?: string } = {};
        if (source.agentReason) metrics.agentReason = source.agentReason;
        const duplicateOf = source.duplicateOf?.trim();
        if (duplicateOf) metrics.duplicateOf = duplicateOf;
        return Object.keys(metrics).length > 0 ? JSON.stringify(metrics) : null;
      }
      return null;
    })();
    const now = new Date().toISOString();
    const taskId = task?.id || card.taskId;
    const nextGroup = groupFor(source);
    const group =
      previous &&
      ((!taskId && previous.task_key) ||
        (previous.group_method === 'media_key' && nextGroup.group_method !== 'media_key'))
        ? {
            video_group_id: previous.video_group_id,
            group_method: previous.group_method,
            platform_kind: previous.platform_kind
          }
        : nextGroup;
    const action = source.captureAction ?? frameFeedbackAction(card);
    const sample: Sample = {
      sample_id: sampleId,
      card_id: card.id,
      card_key: sha256(card.id),
      task_key: taskId ? sha256(taskId) : (previous?.task_key ?? null),
      ...group,
      label: LABELS[labelKind].score,
      label_kind: labelKind,
      capture_action: action === 'unknown' ? (previous?.capture_action ?? action) : action,
      had_conflict:
        Number(previous?.had_conflict ?? 0) ||
        Number(previous?.label === 1 && kind === 'deleted_frame'),
      content_profile: isDistillContentPresetId(task?.contentProfile)
        ? task.contentProfile
        : (previous?.content_profile ?? null),
      timestamp_sec: numerical(card.anchorSeconds),
      duration_sec: numerical(task?.durationSeconds) ?? numerical(card.durationSeconds),
      orig_width: image?.orig_width ?? previous?.orig_width ?? null,
      orig_height: image?.orig_height ?? previous?.orig_height ?? null,
      saved_width: image?.saved_width ?? previous?.saved_width ?? null,
      saved_height: image?.saved_height ?? previous?.saved_height ?? null,
      frame_index: position?.frame_index ?? previous?.frame_index ?? null,
      total_frames: position?.total_frames ?? previous?.total_frames ?? null,
      task_deleted_count: position?.task_deleted_count ?? previous?.task_deleted_count ?? null,
      max_deleted_index: position
        ? position.max_deleted_index
        : (previous?.max_deleted_index ?? null),
      metrics_json: metricsJson,
      image_rel_path: imageRelPath,
      image_bytes: image?.jpeg.length ?? previous?.image_bytes ?? 0,
      created_at: previous?.created_at ?? now,
      updated_at: now
    };
    if (image) fs.writeFileSync(imagePath, image.jpeg);
    return {
      commit: () => {
        const columns = Object.keys(sample);
        db.prepare(
          `INSERT INTO samples (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})
          ON CONFLICT(card_key) DO UPDATE SET ${columns.map((key) => `${key}=excluded.${key}`).join(',')}`
        ).run(...Object.values(sample));
      },
      discard: () => {
        if (image) fs.rmSync(imagePath, { force: true });
      }
    };
  }

  recordManualCapture(
    saved: SaveCardResult,
    requestedCardId: string,
    metadata: () => Pick<Source, 'task' | 'mediaKey'> & {
      durationSeconds?: number | null;
    } = () => ({})
  ): void {
    if (!this.enabled || saved.card.id !== requestedCardId) return;
    const action = frameFeedbackAction(saved.card);
    if (action === 'automatic' || action === 'unknown') return;
    this.record('manual_capture', () => {
      const { durationSeconds, ...source } = metadata();
      return {
        ...source,
        card: { ...saved.card, durationSeconds },
        imagePath: () => saved.imagePath,
        captureAction: action
      };
    });
  }

  record(kind: FrameFeedbackLabelKind, source: () => Source | null, position?: Position): void {
    if (!this.enabled) return;
    try {
      const input = source();
      if (
        !input ||
        input.card.archived ||
        input.card.audioOnly ||
        input.card.hasImage === false ||
        !input.card.image
      )
        return;
      const db = this.database();
      const prepared = this.prepare(db, input, kind, position);
      try {
        prepared.commit();
      } catch (error) {
        prepared.discard();
        throw error;
      }
      this.evict(db);
    } catch {
      this.skip();
    }
  }

  getLabelKind(cardId: string): FrameFeedbackLabelKind | null {
    if (!this.enabled || !cardId) return null;
    try {
      const db = this.existingDb();
      if (!db) return null;
      const row = db
        .prepare('SELECT label_kind FROM samples WHERE card_key = ?')
        .get(sha256(cardId)) as { label_kind: FrameFeedbackLabelKind } | undefined;
      return row?.label_kind ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Read-only summary and entries for one pack. Never creates feedback.sqlite
   * when the store has no rows yet; returns empty data instead.
   */
  getPackFeedback(
    cardIds: string[],
    taskIds: string[] = []
  ): {
    summary: FrameFeedbackReadSummary;
    items: FrameFeedbackReadItem[];
  } {
    const summary: FrameFeedbackReadSummary = {
      total: 0,
      humanUseful: 0,
      humanDeleted: 0,
      agentUseful: 0,
      agentUnnecessary: 0,
      agentEvidence: 0,
      labelKinds: {}
    };
    if (!cardIds.length) return { summary, items: [] };
    const cardIdByKey = new Map(cardIds.map((cardId) => [sha256(cardId), cardId]));
    const taskKeys = new Set(taskIds.filter((taskId) => taskId.trim()).map(sha256));
    const read = (db: DatabaseSync) => {
      const rows = db.prepare('SELECT * FROM samples ORDER BY updated_at, rowid').all() as Sample[];
      const items: FrameFeedbackReadItem[] = [];
      for (const row of rows) {
        const mappedCardId = cardIdByKey.get(row.card_key);
        const taskOwned =
          typeof row.task_key === 'string' && row.task_key.length > 0 && taskKeys.has(row.task_key);
        if (!mappedCardId && !taskOwned) continue;
        const cardId =
          mappedCardId ??
          (typeof row.card_id === 'string' && row.card_id.trim() ? row.card_id : row.card_key);
        const metrics = parseMetrics(row.metrics_json);
        const markedBy =
          row.label_kind === 'agent_useful' ||
          row.label_kind === 'agent_unnecessary' ||
          row.label_kind === 'evidence_used'
            ? 'agent'
            : 'human';
        const frameValue = frameValueForLabelKind(row.label_kind);
        items.push({
          card_id: cardId,
          frame_value: frameValue,
          label_kind: row.label_kind,
          marked_by: markedBy,
          reason: metrics.agentReason ?? null,
          duplicate_of: metrics.duplicateOf ?? null,
          updated_at: row.updated_at
        });
        summary.total += 1;
        summary.labelKinds[row.label_kind] = (summary.labelKinds[row.label_kind] ?? 0) + 1;
        if (
          row.label_kind === 'note_cited' ||
          row.label_kind === 'manual_capture' ||
          row.label_kind === 'reviewed_kept'
        ) {
          summary.humanUseful += 1;
        } else if (row.label_kind === 'deleted_frame') {
          summary.humanDeleted += 1;
        } else if (row.label_kind === 'evidence_used') {
          summary.agentEvidence = (summary.agentEvidence ?? 0) + 1;
        } else if (row.label_kind === 'agent_useful') {
          summary.agentUseful += 1;
        } else if (row.label_kind === 'agent_unnecessary') {
          summary.agentUnnecessary += 1;
        }
      }
      return { summary, items };
    };
    try {
      if (this.db) return read(this.db);
      const dbPath = path.join(this.directory, 'feedback.sqlite');
      if (!fs.existsSync(dbPath)) return { summary, items: [] };
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return read(db);
      } finally {
        db.close();
      }
    } catch {
      return { summary, items: [] };
    }
  }

  /** Map a pack's card IDs to their recorded labels, opening no DB when disabled. */
  getPackSceneLabels(
    cardIds: string[]
  ): Map<string, { frame_value: 'useful' | 'unnecessary'; label_kind: FrameFeedbackLabelKind }> {
    const labels = new Map<
      string,
      { frame_value: 'useful' | 'unnecessary'; label_kind: FrameFeedbackLabelKind }
    >();
    if (!this.enabled || !cardIds.length) return labels;
    try {
      const read = (db: DatabaseSync) => {
        const cardIdByKey = new Map(cardIds.map((cardId) => [sha256(cardId), cardId]));
        const rows = db.prepare('SELECT card_key, label_kind FROM samples').all() as Array<{
          card_key: string;
          label_kind: FrameFeedbackLabelKind;
        }>;
        for (const row of rows) {
          const cardId = cardIdByKey.get(row.card_key);
          if (!cardId) continue;
          labels.set(cardId, {
            frame_value: frameValueForLabelKind(row.label_kind),
            label_kind: row.label_kind
          });
        }
        return labels;
      };
      if (this.db) return read(this.db);
      const dbPath = path.join(this.directory, 'feedback.sqlite');
      if (!fs.existsSync(dbPath)) return labels;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return read(db);
      } finally {
        db.close();
      }
    } catch {
      return labels;
    }
  }

  private wouldReplace(previous: Sample, kind: FrameFeedbackLabelKind): boolean {
    const previousRank = LABELS[previous.label_kind].rank;
    const nextRank = LABELS[kind].rank;
    if (kind === 'agent_unnecessary' || kind === 'agent_useful') {
      return nextRank >= previousRank;
    }
    return nextRank > previousRank;
  }

  recordAgentLabel(
    kind: 'agent_unnecessary' | 'agent_useful',
    source: () => Source | null
  ): 'recorded' | 'preserved_human_label' | 'skipped' {
    if (!this.enabled) return 'skipped';
    try {
      const input = source();
      if (
        !input ||
        input.card.archived ||
        input.card.audioOnly ||
        input.card.hasImage === false ||
        !input.card.image ||
        (input.agentReason !== undefined &&
          input.agentReason !== null &&
          !isFrameFeedbackReason(input.agentReason))
      )
        return 'skipped';
      const db = this.database();
      const previous = this.existing(db, input.card.id);
      if (previous && !this.wouldReplace(previous, kind)) {
        return isHumanPriorityFrameFeedbackKind(previous.label_kind)
          ? 'preserved_human_label'
          : 'skipped';
      }
      const prepared = this.prepare(db, { ...input, captureAction: 'mcp_agent_label' }, kind);
      try {
        prepared.commit();
      } catch (error) {
        prepared.discard();
        throw error;
      }
      this.evict(db);
      return 'recorded';
    } catch {
      this.skip();
      return 'skipped';
    }
  }

  private review(db: DatabaseSync, taskKey: string): Review {
    return (
      (db.prepare('SELECT * FROM task_review_state WHERE task_key = ?').get(taskKey) as
        Review | undefined) ?? {
        deleted_count: 0,
        max_deleted_index: null,
        total_frames: 0,
        settled_at: null,
        deleted_indices_json: '[]'
      }
    );
  }

  private saveReview(db: DatabaseSync, taskKey: string, state: Review): void {
    db.prepare(
      `INSERT OR REPLACE INTO task_review_state
      (task_key, deleted_count, max_deleted_index, total_frames, settled_at, deleted_indices_json)
      VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      taskKey,
      state.deleted_count,
      state.max_deleted_index,
      state.total_frames,
      state.settled_at,
      state.deleted_indices_json
    );
  }

  prepareDeletion(
    task: DistillTask,
    card: CardRecord,
    imagePath: () => string,
    currentIndex: number,
    remainingBeforeDelete: number
  ): ((deleted: boolean) => void) | undefined {
    if (!this.enabled) return;
    try {
      const db = this.database();
      const taskKey = sha256(task.id);
      const state = this.review(db, taskKey);
      const indices = JSON.parse(state.deleted_indices_json) as number[];
      const index = originalIndex(currentIndex, indices);
      indices.push(index);
      indices.sort((a, b) => a - b);
      const position = {
        frame_index: index,
        total_frames: Math.max(state.total_frames, remainingBeforeDelete + state.deleted_count),
        task_deleted_count: state.deleted_count + 1,
        max_deleted_index: Math.max(index, state.max_deleted_index ?? index)
      };
      let prepared: ReturnType<FrameFeedbackStore['prepare']> | undefined;
      try {
        prepared = this.prepare(db, { card, task, imagePath }, 'deleted_frame', position);
      } catch {
        this.skip();
      }
      return (deleted) => {
        try {
          if (!deleted) {
            prepared?.discard();
            return;
          }
          this.saveReview(db, taskKey, {
            deleted_count: position.task_deleted_count,
            max_deleted_index: position.max_deleted_index,
            total_frames: position.total_frames,
            settled_at: null,
            deleted_indices_json: JSON.stringify(indices)
          });
          prepared?.commit();
          this.evict(db);
        } catch {
          this.skip();
        }
      };
    } catch {
      this.skip();
      return undefined;
    }
  }

  settle(
    task: DistillTask,
    frames: () => CardRecord[],
    resolveAsset: (relative: string) => string
  ): void {
    if (!this.enabled) return;
    try {
      const cards = frames();
      if (!cards.length) return;
      const db = this.database();
      const taskKey = sha256(task.id);
      const review = this.review(db, taskKey);
      if (review.settled_at) return;
      const indices = JSON.parse(review.deleted_indices_json) as number[];
      const totalFrames = Math.max(review.total_frames, cards.length + review.deleted_count);
      const label = review.deleted_count > 0 ? 'reviewed_kept' : 'unreviewed_kept';
      for (const [index, card] of cards.entries()) {
        const existing = this.existing(db, card.id);
        if (frameFeedbackAction(card) !== 'automatic' && !existing) continue;
        this.record(
          existing?.label_kind === 'manual_capture' ? 'manual_capture' : label,
          () => ({ card, task, imagePath: () => resolveAsset(card.image) }),
          {
            frame_index: originalIndex(index, indices),
            total_frames: totalFrames,
            task_deleted_count: review.deleted_count,
            max_deleted_index: review.max_deleted_index
          }
        );
      }
      this.saveReview(db, taskKey, {
        ...review,
        total_frames: totalFrames,
        settled_at: new Date().toISOString()
      });
    } catch {
      this.skip();
    }
  }

  private evict(db: DatabaseSync): void {
    let bytes = Number(
      db.prepare('SELECT COALESCE(SUM(image_bytes), 0) AS bytes FROM samples').get()?.bytes
    );
    if (bytes <= this.maxBytes) return;
    const candidates = db
      .prepare(
        `SELECT * FROM samples
      ORDER BY (label_kind = 'unreviewed_kept') DESC, created_at ASC, rowid ASC`
      )
      .all() as Sample[];
    const remove = db.prepare('DELETE FROM samples WHERE card_key = ?');
    for (const sample of candidates) {
      if (bytes <= this.maxBytes) break;
      fs.rmSync(path.join(this.directory, sample.image_rel_path), { force: true });
      remove.run(sample.card_key);
      bytes -= sample.image_bytes;
    }
  }

  private statsFor(db: DatabaseSync, samples?: Sample[]): FrameFeedbackStats {
    const rows = samples ?? (db.prepare('SELECT * FROM samples').all() as Sample[]);
    const stats = { ...EMPTY_STATS, total: rows.length };
    const groups = new Set<string>();
    for (const row of rows) {
      if (row.label === 1) stats.strongPositive += 1;
      else if (row.label === 0.7) stats.weakPositive += 1;
      else if (row.label === 0) stats.strongNegative += 1;
      else stats.unreviewed += 1;
      if (row.label_kind === 'agent_useful') stats.agentUsefulCount += 1;
      else if (row.label_kind === 'agent_unnecessary') stats.agentUnnecessaryCount += 1;
      groups.add(row.video_group_id);
      stats.imageBytes += row.image_bytes;
    }
    stats.videos = groups.size;
    stats.skippedCount = Number(
      db.prepare("SELECT value FROM meta WHERE key = 'skipped_count'").get()?.value ?? 0
    );
    return stats;
  }

  getStats(): FrameFeedbackStats {
    const db = this.existingDb();
    return db ? this.statsFor(db) : { ...EMPTY_STATS };
  }

  exportDataset(targetDir: string): { count: number; directory: string } {
    const directory = path.resolve(targetDir);
    const db = this.existingDb();
    const rows = db?.prepare('SELECT * FROM samples ORDER BY created_at, rowid').all() as
      Sample[] | undefined;
    const selected: Sample[] = [];
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.mkdirSync(directory);
    try {
      fs.mkdirSync(path.join(directory, 'images'));
      for (const row of rows ?? []) {
        const relative = `images/${row.sample_id}.jpg`;
        if (!/^images\/[0-9a-f-]{36}\.jpg$/.test(relative) || row.image_rel_path !== relative)
          continue;
        const image = path.join(this.directory, relative);
        if (!fs.existsSync(image)) continue;
        fs.copyFileSync(image, path.join(directory, relative));
        selected.push(row);
      }
      const jsonl = selected
        .map((row) => {
          const metrics = parseMetrics(row.metrics_json);
          const agentReason = metrics.agentReason;
          return JSON.stringify({
            ...Object.fromEntries(
              Object.entries(row)
                .filter(([key]) => key !== 'card_id')
                .map(([key, value]) => [
                  key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
                  key === 'metrics_json' && typeof value === 'string' ? JSON.parse(value) : value
                ])
            ),
            agentReason,
            ...(metrics.duplicateOf ? { duplicateOf: metrics.duplicateOf } : {})
          });
        })
        .join('\n');
      fs.writeFileSync(path.join(directory, 'dataset.jsonl'), jsonl ? jsonl + '\n' : '', 'utf8');
      const labelKinds: Partial<Record<FrameFeedbackLabelKind, number>> = {};
      for (const row of selected) {
        labelKinds[row.label_kind] = (labelKinds[row.label_kind] ?? 0) + 1;
      }
      fs.writeFileSync(
        path.join(directory, 'summary.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            ...(db ? this.statsFor(db, selected) : EMPTY_STATS),
            labelKinds
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      return { count: selected.length, directory };
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  clear(): void {
    const db = this.existingDb();
    if (!db) return;
    db.exec(`BEGIN IMMEDIATE;
      DELETE FROM samples;
      DELETE FROM task_review_state;
      UPDATE meta SET value = 0 WHERE key = 'skipped_count';
      COMMIT;`);
    const images = path.join(this.directory, 'images');
    fs.rmSync(images, { recursive: true, force: true });
    fs.mkdirSync(images);
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
