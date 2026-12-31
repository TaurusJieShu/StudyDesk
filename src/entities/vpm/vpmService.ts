import type { FrameFeedbackStore } from '../feedback/frameFeedbackStore';
import {
  FRAME_FEEDBACK_DUPLICATE_OF_MAX_LENGTH,
  isFrameFeedbackReason,
  type FrameFeedbackReason
} from '../../shared/frameFeedback';
import type { DistillTask } from '../../shared/tasks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CardWithMeta, StudyStore } from '../store/studyStore';
import {
  buildTimelineAlignment,
  buildVisualOutline,
  computeFrameSetId,
  selectNearestFrame,
  type AlignmentFrame,
  type AlignmentPack,
  type TimelineAlignment,
  type VisualOutline
} from './alignment';
import {
  createLocalOcrProvider,
  OCR_ADVISORY,
  type LocalOcrProvider,
  type LocalOcrStatus,
  type OcrFrameResult
} from './localOcr';
import { buildPacks, formatClock, formatMmss, isVisualCard, round3 } from './pack';
import type { PackBuild, PackManifest, VpmArtifact, VpmSegment, VpmSegmentRef } from './types';
import { createZip, type ZipEntry } from './zip';
import type { ArtifactRow, VpmRecord, VpmStore } from './vpmStore';

export interface RenderedImage {
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
}

export interface NormalizedRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionRenderResult extends RenderedImage {
  pixelBox: { x: number; y: number; width: number; height: number };
  sourceSize: { width: number; height: number };
  outputSize: { width: number; height: number };
}

export interface ImageProcessor {
  size(buffer: Buffer): { width: number; height: number };
  renderFrame(buffer: Buffer, targetWidth: number): RenderedImage;
  renderRegion(buffer: Buffer, region: NormalizedRegion, maxWidth: number): RegionRenderResult;
}

export class VpmError extends Error {
  constructor(
    message: string,
    readonly status = 422,
    readonly code = 'invalid_params'
  ) {
    super(message);
    this.name = 'VpmError';
  }
}

const ASSESSMENTS = ['visual_supported', 'transcript_only', 'conflict', 'unverified'] as const;
const ISSUE_CATEGORIES = ['visual', 'transcript', 'missing_context', 'tool', 'other'] as const;
const ISSUE_STATUSES = ['open', 'reviewing', 'resolved', 'wont_fix'] as const;
/** Tolerance (seconds) when checking a frame's real sampled_t against a claimed evidence range (M10). */
export const EVIDENCE_SAMPLED_T_TOLERANCE_SECONDS = 0.5;

export type PackSummary = Omit<PackManifest, 'foreground_note'> & {
  has_foreground_note: boolean;
  foreground_note_chars?: number;
  foreground_note_updated_at?: string;
};

/** Runtime OCR capability status exposed in `get_manifest` and review bundles. */
export interface OcrCapabilityStatus {
  available: boolean;
  configured: boolean;
  provider: 'local' | 'none';
  engine: string;
  advisory: string;
  reason?: string;
}

export type VpmManifestView = PackManifest & {
  frame_set_id: string;
  exact_image_groups?: string[][];
  ocr: OcrCapabilityStatus;
};

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * SHA-256 of the extension's audio-only placeholder (`PLACEHOLDER_IMAGE` in
 * extension/offscreen.js). Audio-only cards persist this 48x27 PNG as their
 * `image`, so its bytes are the authoritative "not a real frame" marker.
 */
const EXTENSION_AUDIO_PLACEHOLDER_SHA256 =
  '52495cb13adc5d8d675bbb08e587c317e14f8db1066593ac6572d394e95debce';

/** True when a stored card image is an audio-only placeholder, not a real frame. */
export function isAudioPlaceholderFrame(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  // The extension always writes byte-identical stub PNG bytes for audio-only
  // slices; matching them exactly avoids misclassifying genuine user frames.
  return buffer.length === 199 && sha256Hex(buffer) === EXTENSION_AUDIO_PLACEHOLDER_SHA256;
}

function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function requiredString(value: unknown, name: string, min = 1, max = 4000): string {
  if (typeof value !== 'string') throw new VpmError(`${name} 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new VpmError(`${name} 不能为空`);
  if (trimmed.length > max) throw new VpmError(`${name} 超过 ${max} 字符`);
  return trimmed;
}

function optionalString(value: unknown, name: string, max = 4000): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new VpmError(`${name} 必须是字符串`);
  if (value.length > max) throw new VpmError(`${name} 超过 ${max} 字符`);
  return value;
}

function requiredNumber(value: unknown, name: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new VpmError(`${name} 必须是有限数字秒（不是字符串）`);
  }
  if (value < min) throw new VpmError(`${name} 不能小于 ${min}`);
  return value;
}

function optionalNumber(value: unknown, name: string, fallback: number, min = 0): number {
  if (value === undefined || value === null) return fallback;
  return requiredNumber(value, name, min);
}

function optionalInteger(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new VpmError(`${name} 必须是整数`);
  }
  if (value < min || value > max) throw new VpmError(`${name} 必须在 ${min}–${max} 之间`);
  return value;
}

function stringArray(value: unknown, name: string, maxItems: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new VpmError(`${name} 必须是字符串数组`);
  if (value.length > maxItems) throw new VpmError(`${name} 最多 ${maxItems} 项`);
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw new VpmError(`${name} 含无效项`);
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function integerArray(value: unknown, name: string, maxItems: number): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new VpmError(`${name} 必须是整数数组`);
  if (value.length > maxItems) throw new VpmError(`${name} 最多 ${maxItems} 项`);
  const result: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      throw new VpmError(`${name} 必须是非负整数（全局 0 基 index）`);
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function parseResolution(value: unknown): number {
  if (value === undefined || value === null || value === '') return 1280;
  if (value === 'low') return 640;
  if (value === 'mid') return 1280;
  if (value === 'high') return 1920;
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(numeric) || numeric < 160 || numeric > 3840) {
    throw new VpmError('resolution 必须是 low/mid/high，或 160–3840 的整数宽度（如 "2560"）');
  }
  return numeric;
}

function parseQueryWidth(value: string | null): number | null {
  if (value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 160 || numeric > 3840) {
    throw new VpmError('width 必须是 160–3840 的整数');
  }
  return numeric;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numbersArray(value: unknown): number[] {
  if (!Array.isArray(value)) throw new VpmError('times 必须是 1–8 个数字秒的数组');
  return value;
}

const SAVE_PATH_BLOCKED_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library',
  '/Applications',
  '/private/etc',
  '/private/var/root'
];

/**
 * Validates the optional `save_path` of `export_review_bundle`:
 * absolute (or `~/…`) path, `.zip` suffix, never a directory or system folder.
 * Returns null when the parameter is absent/empty (original behaviour).
 */
function resolveSavePath(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new VpmError('save_path 必须是字符串');
  const raw = value.trim();
  if (!raw) return null;
  if (raw.includes('\u0000')) throw new VpmError('save_path 含非法字符');
  let expanded = raw;
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(os.homedir(), expanded.slice(1).replace(/^[\\/]/, ''));
  }
  if (!path.isAbsolute(expanded)) {
    throw new VpmError(
      'save_path 必须是绝对路径（或 ~/ 开头），例如 /Users/you/Downloads/review.zip'
    );
  }
  const resolved = path.resolve(expanded);
  if (!/\.zip$/i.test(resolved)) {
    throw new VpmError('save_path 必须以 .zip 结尾（审阅包是 ZIP）');
  }
  if (path.parse(resolved).root === resolved) {
    throw new VpmError('save_path 不能是根目录');
  }
  const normalized = resolved.split(path.sep).join('/');
  for (const prefix of SAVE_PATH_BLOCKED_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new VpmError(`save_path 不能写入系统目录：${prefix}`);
    }
  }
  try {
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) throw new VpmError(`save_path 是目录，无法写入 ZIP：${resolved}`);
  } catch (error) {
    if (error instanceof VpmError) throw error;
  }
  return resolved;
}

function writeSavedBundle(
  targetPath: string,
  zipBuffer: Buffer
): { path: string; bytes: number; sha256: string } {
  const temp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(temp, zipBuffer);
    fs.renameSync(temp, targetPath);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw new VpmError(
      `写入 save_path 失败：${error instanceof Error ? error.message : String(error)}`
    );
  }
  return { path: targetPath, bytes: zipBuffer.length, sha256: sha256Hex(zipBuffer) };
}

export interface VpmServiceOptions {
  frameFeedback?: FrameFeedbackStore;
  getTask?: (taskId: string) => DistillTask | null;
  store: StudyStore;
  vpmStore: VpmStore;
  imageProcessor: ImageProcessor;
  baseUrl: () => string;
  exportRoot: string;
  nowSeconds?: () => number;
  /** 演示包说明：设置后所有 manifest 的 limitations 首条会加入它，并标 demo:true。 */
  demoNotice?: string;
  /** 本地 Vision OCR provider；省略时按 resources/ocr-macos / STUDYDESK_OCR_BIN 自动探测。 */
  ocrProvider?: LocalOcrProvider;
  /** Maps a card's owning taskId to the task's authoritative packId (task-level packs). */
  resolveTaskPackId?: (taskId: string) => string | null | undefined;
  /** Called after `mark_frame_feedback` records at least one agent mark. */
  onFrameFeedbackChanged?: (info: {
    taskIds: string[];
    cardIds: string[];
    recorded: number;
  }) => void;
  /** Stable app payload root for OCR helper probing (defaults to provider's captured cwd). */
  ocrAppRoot?: string;
  /** Electron resourcesPath used for packaged OCR helper probing. */
  ocrResourcesPath?: string;
}

export class VpmService {
  private readonly store: StudyStore;
  private readonly vpmStore: VpmStore;
  private readonly imageProcessor: ImageProcessor;
  private readonly baseUrl: () => string;
  private readonly exportRoot: string;
  private readonly nowSeconds: () => number;
  private readonly demoNotice: string | null;
  private readonly frameFeedback?: FrameFeedbackStore;
  private readonly getTask?: VpmServiceOptions['getTask'];
  private readonly ocrProvider: LocalOcrProvider;
  private readonly resolveTaskPackId?: (taskId: string) => string | null | undefined;
  private readonly onFrameFeedbackChanged?: VpmServiceOptions['onFrameFeedbackChanged'];

  constructor(options: VpmServiceOptions) {
    this.store = options.store;
    this.vpmStore = options.vpmStore;
    this.imageProcessor = options.imageProcessor;
    this.baseUrl = options.baseUrl;
    this.exportRoot = options.exportRoot;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.demoNotice = options.demoNotice?.trim() || null;
    this.frameFeedback = this.demoNotice ? undefined : options.frameFeedback;
    this.getTask = options.getTask;
    this.resolveTaskPackId = options.resolveTaskPackId;
    this.onFrameFeedbackChanged = options.onFrameFeedbackChanged;
    this.ocrProvider =
      options.ocrProvider ??
      createLocalOcrProvider({
        ...(options.ocrAppRoot ? { appRoot: options.ocrAppRoot } : {}),
        ...(options.ocrResourcesPath ? { resourcesPath: options.ocrResourcesPath } : {})
      });
  }

  private base(): string {
    return this.baseUrl().replace(/\/+$/, '');
  }

  private buildPacks(): PackBuild[] {
    const resolver = this.resolveTaskPackId;
    const packIdCache = new Map<string, string | null>();
    const resolveTaskPackId = resolver
      ? (taskId: string): string | null => {
          if (!packIdCache.has(taskId)) packIdCache.set(taskId, resolver(taskId) ?? null);
          return packIdCache.get(taskId) ?? null;
        }
      : undefined;
    const builds = buildPacks(this.store.listAllWithMeta(), {
      ...(resolveTaskPackId ? { resolveTaskPackId } : {}),
      resolveTaskAudioChunks: (taskId) =>
        typeof this.store.listAudioChunksForTask === 'function'
          ? this.store.listAudioChunksForTask(taskId)
          : []
    });
    const ocr = this.ocrCapabilityStatus();
    for (const build of builds) {
      try {
        const note =
          typeof this.store.getLessonNote === 'function'
            ? this.store.getLessonNote(build.manifest.capture.course_url)
            : null;
        if (note && note.markdown.trim().length > 0) {
          build.manifest.foreground_note = {
            lesson_key: note.lessonKey,
            markdown: note.markdown,
            updated_at: note.updatedAt,
            chars: note.markdown.length
          };
        }
      } catch {
        // A missing/broken note must never hide the background pack.
      }
      this.trackTranscriptVersion(build);
      build.manifest.capabilities = {
        ...build.manifest.capabilities,
        ocr: ocr.available && ocr.configured
      };
      build.manifest.limitations = this.adjustOcrLimitations(build.manifest.limitations, ocr);
    }
    if (this.demoNotice) {
      for (const build of builds) {
        build.manifest.demo = true;
        build.manifest.limitations = [this.demoNotice, ...build.manifest.limitations];
      }
    }
    return builds;
  }

  /**
   * M03: manifest.updated must move when a card's transcript is later edited
   * or backfilled (card.created does not change). We persist the last seen
   * transcript content hash per pack in vpm_meta and bump `updated` on change.
   */
  private trackTranscriptVersion(build: PackBuild): void {
    const key = `transcript_version:${build.manifest.pack}`;
    let stored: { version?: unknown; updated?: unknown } | null = null;
    try {
      const raw = this.vpmStore.getMeta(key);
      if (raw) stored = JSON.parse(raw) as { version?: unknown; updated?: unknown };
    } catch {
      stored = null;
    }
    if (!stored || typeof stored.version !== 'string') {
      try {
        this.vpmStore.setMeta(
          key,
          JSON.stringify({
            version: build.transcript_version,
            updated: build.manifest.updated
          }),
          build.manifest.updated
        );
      } catch {
        // meta persistence is best-effort; never hide the pack
      }
      return;
    }
    const previousUpdated = Math.floor(Number(stored.updated) || 0);
    if (stored.version !== build.transcript_version) {
      const nextUpdated = Math.max(this.nowSeconds(), build.manifest.updated, previousUpdated + 1);
      build.manifest.updated = nextUpdated;
      try {
        this.vpmStore.setMeta(
          key,
          JSON.stringify({ version: build.transcript_version, updated: nextUpdated }),
          nextUpdated
        );
      } catch {
        // ignore meta write failure
      }
      return;
    }
    if (previousUpdated > build.manifest.updated) build.manifest.updated = previousUpdated;
  }

  private resolvePack(pack?: unknown): PackBuild {
    if (pack !== undefined && pack !== null && typeof pack !== 'string') {
      throw new VpmError('pack 必须是字符串 ID');
    }
    const id = typeof pack === 'string' ? pack.trim() : '';
    const packs = this.buildPacks();
    if (id) {
      const found = packs.find((entry) => entry.manifest.pack === id);
      if (!found) {
        throw new VpmError(
          `pack 不存在或 ID 不合法：${id}。请先调用 list_packs 重新核对（当前 ${packs.length} 个 pack）。`,
          404,
          'pack_not_found'
        );
      }
      return found;
    }
    if (packs.length === 0) {
      throw new VpmError(
        '没有已捕获的 pack：请先在 StudyDesk 里用 S 框选画面、用 A 抓取音频。',
        404,
        'no_packs'
      );
    }
    if (packs.length === 1) return packs[0]!;
    throw new VpmError(
      `当前有 ${packs.length} 个 pack，请显式传 pack（${packs
        .map((entry) => entry.manifest.pack)
        .slice(0, 5)
        .join(', ')}）`,
      400,
      'pack_required'
    );
  }

  private validateFrameTime(manifest: PackManifest, t: number): void {
    if (manifest.duration_s !== null && t >= manifest.duration_s) {
      throw new VpmError(
        `t=${t} 超出课程时长边界：要求 0 <= t < duration_s（${manifest.duration_s}s）；片尾本身不可取帧`
      );
    }
  }

  private validateEvidenceRange(manifest: PackManifest, start: number, end: number | null): void {
    if (manifest.duration_s !== null) {
      if (start >= manifest.duration_s) {
        throw new VpmError(`start=${start} 必须在课程内（duration_s=${manifest.duration_s}）`);
      }
      if (end !== null && end > manifest.duration_s + 1e-6) {
        throw new VpmError(`end=${end} 不能超过 duration_s=${manifest.duration_s}`);
      }
    }
    if (end !== null && end <= start) {
      throw new VpmError('有 end 时必须 start < end；单点证据请省略 end');
    }
  }

  /**
   * M11: frames at the same second (two PDF excerpts on one page, several
   * screenshots at one timestamp) used to always return the first card.
   * Support explicit card_id / scene_index selection and surface all
   * equal-distance candidates so callers can fetch each one.
   */
  private resolveFrameCard(
    packBuild: PackBuild,
    t: number,
    params: Record<string, unknown>
  ): {
    card: CardWithMeta;
    candidateCardIds: string[];
    ties: string[];
    selection: 'time' | 'card_id' | 'scene_index';
  } {
    const cardIdRaw =
      params.card_id === undefined || params.card_id === null
        ? ''
        : requiredString(params.card_id, 'card_id', 1, 200);
    const sceneIndex = optionalInteger(params.scene_index, 'scene_index', -1, -1, 1_000_000);
    if (sceneIndex >= packBuild.scenes.length) {
      throw new VpmError(
        `scene_index=${sceneIndex} 越界（共 ${packBuild.scenes.length} 个采样场景）`
      );
    }
    const visualCards = packBuild.cards.filter(isVisualCard);
    let selectedByScene: CardWithMeta | null = null;
    if (sceneIndex >= 0) {
      const sceneCardId = packBuild.scenes[sceneIndex]!.card_id;
      const sceneCard = packBuild.cards.find((card) => card.id === sceneCardId);
      if (!sceneCard) {
        throw new VpmError(
          `scene_index=${sceneIndex} 指向的卡片不在本 pack 中：${sceneCardId}`,
          404,
          'card_not_found'
        );
      }
      if (!isVisualCard(sceneCard)) {
        throw new VpmError(
          `scene_index=${sceneIndex} 指向的 card_id=${sceneCardId} 是纯音频/无图卡片（audioOnly / hasImage=false），不是视觉采样帧，不能取回（no_frames）。`,
          404,
          'no_frames'
        );
      }
      selectedByScene = sceneCard;
    }
    let selectedByCardId: CardWithMeta | null = null;
    if (cardIdRaw) {
      const requestedCard = packBuild.cards.find((card) => card.id === cardIdRaw);
      if (!requestedCard) {
        throw new VpmError(
          `card_id 不在本 pack 中：${cardIdRaw}（可用 list_scenes 查看 card_id）`,
          404,
          'card_not_found'
        );
      }
      if (!isVisualCard(requestedCard)) {
        throw new VpmError(
          `card_id=${cardIdRaw} 是纯音频/无图卡片（audioOnly / hasImage=false），不是视觉采样帧，不能取回（no_frames）；请使用 list_scenes 中的视觉 card_id。`,
          404,
          'no_frames'
        );
      }
      selectedByCardId = requestedCard;
    }
    if (selectedByCardId && selectedByScene && selectedByCardId.id !== selectedByScene.id) {
      throw new VpmError(
        `card_id=${selectedByCardId.id} 与 scene_index=${sceneIndex}（${selectedByScene.id}）指向不同采样帧，请只传一个`
      );
    }
    if (selectedByCardId) {
      return {
        card: selectedByCardId,
        candidateCardIds: [selectedByCardId.id],
        ties: [],
        selection: 'card_id'
      };
    }
    if (selectedByScene) {
      return {
        card: selectedByScene,
        candidateCardIds: [selectedByScene.id],
        ties: [],
        selection: 'scene_index'
      };
    }
    const selection = selectNearestFrame(
      visualCards.map((entry) => ({
        cardId: entry.id,
        sampledT: entry.anchorSeconds,
        card: entry
      })),
      t
    );
    if (!selection) {
      throw new VpmError(
        'pack 中没有可用的视觉采样帧（no_frames）：audioOnly / hasImage=false 的合成封面不是视觉帧，不能通过 get_frame_at / get_frames 取回。',
        404,
        'no_frames'
      );
    }
    return {
      card: selection.frame.card,
      candidateCardIds: selection.candidateCardIds,
      ties: selection.ties,
      selection: 'time'
    };
  }

  private readCardImage(card: CardWithMeta): Buffer {
    try {
      const safePath = this.store.resolveSafeExistingAssetPath(card.image);
      if (!safePath) {
        throw new Error(`采样帧图片不在素材库内或不是普通文件：${card.image}`);
      }
      return fs.readFileSync(safePath);
    } catch {
      throw new VpmError(
        `采样帧图片缺失：card=${card.id} image=${card.image}`,
        404,
        'image_missing'
      );
    }
  }

  private artifactFromRow(row: ArtifactRow): VpmArtifact {
    const artifact: VpmArtifact = {
      id: row.id,
      pack: row.pack,
      t: row.t,
      kind: row.kind,
      width: row.width,
      height: row.height,
      mime_type: row.mimeType,
      sha256: row.sha256,
      url: `${this.base()}/api/artifacts/${encodeURIComponent(row.id)}`,
      sampled_t: row.sampledT,
      sampled_delta_s: round3(Math.abs(row.sampledT - row.t)),
      card_id: row.cardId,
      source_image: ''
    };
    if (row.region) {
      const region = row.region;
      if (region.region && typeof region.region === 'object') {
        artifact.region = region.region as VpmArtifact['region'];
      }
      if (region.pixel_box && typeof region.pixel_box === 'object') {
        artifact.pixel_box = region.pixel_box as VpmArtifact['pixel_box'];
      }
      if (region.source_size && typeof region.source_size === 'object') {
        artifact.source_size = region.source_size as VpmArtifact['source_size'];
      }
      if (region.output_size && typeof region.output_size === 'object') {
        artifact.output_size = region.output_size as VpmArtifact['output_size'];
      }
      if (typeof region.requested_max_width === 'number') {
        artifact.requested_width = region.requested_max_width;
        artifact.upscaled = false;
      }
      if (row.kind === 'frame' && typeof region.requested_width === 'number') {
        artifact.requested_width = region.requested_width;
        artifact.output_size = { width: row.width, height: row.height };
        if (artifact.source_size) {
          artifact.upscaled = region.requested_width > artifact.source_size.width;
        }
      }
    }
    const card = this.store.readCardWithMeta(row.cardId);
    if (card) artifact.source_image = card.image;
    return artifact;
  }

  private artifactId(
    key: string,
    sha: string,
    sourceSize: { width: number; height: number }
  ): string {
    const legacyId = `art_${sha256Hex(key).slice(0, 24)}`;
    const legacy = this.vpmStore.getArtifact(legacyId);
    const legacySource = asRecord(legacy?.region?.source_size);
    if (
      legacy?.sha256 === sha &&
      legacySource.width === sourceSize.width &&
      legacySource.height === sourceSize.height
    ) {
      return legacyId;
    }
    return `art_${sha256Hex(`${key}|${sha}|${sourceSize.width}x${sourceSize.height}`).slice(0, 24)}`;
  }

  private storeFrameArtifact(
    packId: string,
    card: CardWithMeta,
    t: number,
    requestedWidth: number,
    rendered: RenderedImage,
    sourceSize: { width: number; height: number }
  ): VpmArtifact {
    const sha = sha256Hex(rendered.buffer);
    const id = this.artifactId(
      `frame|${packId}|${card.id}|${t.toFixed(3)}|${requestedWidth}`,
      sha,
      sourceSize
    );
    const row = this.vpmStore.insertArtifact({
      id,
      pack: packId,
      kind: 'frame',
      cardId: card.id,
      t: round3(t),
      sampledT: round3(card.anchorSeconds),
      width: rendered.width,
      height: rendered.height,
      mimeType: rendered.mimeType,
      sha256: sha,
      region: { requested_width: requestedWidth, source_size: sourceSize },
      created: this.nowSeconds()
    });
    return this.artifactFromRow(row);
  }

  listPacks(): { packs: PackManifest[] } {
    return { packs: this.buildPacks().map((entry) => entry.manifest) };
  }

  /**
   * M02: external `list_packs` returns a directory summary only. The private
   * foreground note text is never included; callers must explicitly call
   * get_manifest(pack) for that lesson's note.
   */
  listPackSummaries(): { packs: PackSummary[] } {
    return {
      packs: this.buildPacks().map((entry) => {
        const manifest = entry.manifest;
        const { foreground_note: note, ...rest } = manifest;
        const summary: PackSummary = {
          ...rest,
          has_foreground_note: Boolean(note && note.markdown.trim())
        };
        if (note) {
          summary.foreground_note_chars = note.chars;
          summary.foreground_note_updated_at = note.updated_at;
        }
        return summary;
      })
    };
  }

  private ocrCapabilityStatus(): OcrCapabilityStatus {
    const status = this.ocrProvider.status();
    const capability: OcrCapabilityStatus = {
      available: status.available && status.configured,
      configured: status.available && status.configured,
      provider: status.provider,
      engine: status.engine,
      advisory: OCR_ADVISORY
    };
    if (!capability.available) {
      capability.provider = 'none';
      capability.engine = 'none';
      capability.reason = status.reason ?? '本地 OCR 不可用。';
    }
    return capability;
  }

  /**
   * `pack.ts` always emits the "OCR 未配置" limitation; when a real local OCR
   * helper is available we replace that one line instead of shipping a stale
   * claim in `get_manifest` / review bundles.
   */
  private adjustOcrLimitations(limitations: string[], ocr: OcrCapabilityStatus): string[] {
    if (!ocr.available) return limitations;
    return limitations.map((line) =>
      line.includes('未配置 OCR')
        ? `OCR 可用：本地 ${ocr.provider}（engine=${ocr.engine}）；ocr_frame 会返回 Vision 识别文本，仅作辅助，公式、坐标、字母与图示仍须回原图核对，OCR 为空不代表画面无知识。`
        : line
    );
  }

  /** Ordered real sampled frames (scenes only; audio-only companions never enter). */
  private alignmentFrames(packBuild: PackBuild): AlignmentFrame[] {
    const cardsById = new Map(packBuild.cards.map((card) => [card.id, card]));
    const frames: AlignmentFrame[] = [];
    for (const scene of packBuild.scenes) {
      const card = cardsById.get(scene.card_id);
      let imageSha256 = '';
      if (card && typeof card.image === 'string' && card.image.trim() !== '') {
        try {
          const safePath = this.store.resolveSafeExistingAssetPath(card.image);
          imageSha256 = safePath ? sha256Hex(fs.readFileSync(safePath)) : '';
        } catch {
          imageSha256 = '';
        }
      }
      frames.push({
        cardId: scene.card_id,
        sampledT: round3(scene.sampled_at),
        imageSha256
      });
    }
    return frames.sort((a, b) => a.sampledT - b.sampledT || a.cardId.localeCompare(b.cardId));
  }

  private alignmentInput(packBuild: PackBuild, frames: AlignmentFrame[]): AlignmentPack {
    return {
      pack: packBuild.manifest.pack,
      durationS: packBuild.manifest.duration_s,
      frames,
      segments: packBuild.segments.map((segment) => ({
        index: segment.index,
        segmentId: segment.segment_id,
        start: segment.start,
        end: segment.end,
        text: segment.text
      }))
    };
  }

  private samplingNoteFor(t: number, card: CardWithMeta, ties: string[]): string {
    const delta = round3(Math.abs(card.anchorSeconds - t));
    let samplingNote =
      delta > 0.001
        ? `采样帧：请求 t=${t}s 时最近采样点是 ${card.anchorSeconds}s（相差 ${delta}s）；返回的是该采样点画面，不是 t 秒的原始视频帧。`
        : `请求 t 与采样点一致（${card.anchorSeconds}s）。`;
    if (ties.length > 1) {
      samplingNote += ` 同一时刻有 ${ties.length} 张采样帧平局（card_id: ${ties.join(
        ', '
      )}）；本次按确定性顺序返回 ${card.id}，请用 card_id 或 scene_index 分别取回其余图片。`;
    }
    return samplingNote;
  }

  /**
   * Includes the deterministic `frame_set_id` of the current sampled-frame set
   * plus the live local OCR capability status (`capabilities.ocr` stays a
   * boolean; the richer `ocr` object explains provider/engine/reason).
   */
  getManifest(pack?: unknown): VpmManifestView {
    const build = this.resolvePack(pack);
    const manifest = build.manifest;
    const frames = this.alignmentFrames(build);
    const frameSetId = computeFrameSetId(frames);
    const groups = new Map<string, string[]>();
    for (const frame of frames) {
      if (!frame.imageSha256) continue;
      const ids = groups.get(frame.imageSha256) ?? [];
      ids.push(frame.cardId);
      groups.set(frame.imageSha256, ids);
    }
    const exactImageGroups = [...groups.values()].filter((ids) => ids.length > 1);
    const ocr = this.ocrCapabilityStatus();
    return {
      ...manifest,
      limitations: this.adjustOcrLimitations(manifest.limitations, ocr),
      capabilities: { ...manifest.capabilities, ocr: ocr.available && ocr.configured },
      frame_set_id: frameSetId,
      ...(exactImageGroups.length ? { exact_image_groups: exactImageGroups } : {}),
      ocr
    } as unknown as VpmManifestView;
  }

  /**
   * Bidirectional audio-visual pre-alignment for a pack:
   * `timeline` = speech → nearest sampled frame; `visual_outline` = frame
   * spans → midpoint-attributed speech. Passing a `frame_set_id` that no
   * longer matches the current sampled frames trips the stale guard and
   * withholds the alignment instead of silently returning stale attribution.
   */
  getAlignment(pack?: unknown, options: { frame_set_id?: unknown } = {}): Record<string, unknown> {
    const build = this.resolvePack(pack);
    const frames = this.alignmentFrames(build);
    const frameSetId = computeFrameSetId(frames);
    const ocr = this.ocrCapabilityStatus();
    const expectedRaw = options.frame_set_id;
    const expected = typeof expectedRaw === 'string' ? expectedRaw.trim() : '';
    if (expected && expected !== frameSetId) {
      return {
        pack: build.manifest.pack,
        frame_set_id: frameSetId,
        expected_frame_set_id: expected,
        stale: true,
        timeline: null,
        visual_outline: null,
        ocr,
        note: '采样帧集合已变化：传入的 frame_set_id 与当前帧集合不匹配（stale），旧的音画对齐结果已失效；请用返回的新 frame_set_id 重新读取 get_alignment，不要沿用旧对齐或旧时间归属。'
      };
    }
    const input = this.alignmentInput(build, frames);
    const timeline: TimelineAlignment = buildTimelineAlignment(input);
    const visualOutline: VisualOutline = buildVisualOutline(input);
    return {
      pack: build.manifest.pack,
      frame_set_id: frameSetId,
      expected_frame_set_id: expected || null,
      stale: false,
      timeline,
      visual_outline: visualOutline,
      ocr,
      note: 'timeline = 口述→最近采样帧（按区间中点，delta_s=|中点−sampled_t|）；visual_outline = 采样帧区间 [sampled_t, next_sampled_t) → 中点归属的口述。仅为预对齐参考，不是逐句精确音画同步；帧是采样帧而非连续视频帧。'
    };
  }

  listScenes(
    pack?: unknown,
    pagination?: { offset?: unknown; limit?: unknown }
  ): {
    pack: string;
    scenes: PackBuild['scenes'];
    note: string;
    total?: number;
    offset?: number;
    limit?: number;
    next_offset?: number | null;
  } {
    const build = this.resolvePack(pack);
    const values = this.store.readUserFrameValues(build.scenes.map((scene) => scene.card_id));
    const feedback = this.demoNotice ? undefined : this.frameFeedback;
    const labels =
      feedback?.enabled === true
        ? feedback.getPackSceneLabels(build.scenes.map((scene) => scene.card_id))
        : new Map();
    const scenes = build.scenes.map((scene) => {
      const userFrameValue = values.get(scene.card_id);
      const label = labels.get(scene.card_id);
      return {
        ...scene,
        ...(userFrameValue ? { user_frame_value: userFrameValue } : {}),
        ...(label
          ? { frame_value: label.frame_value, label_kind: label.label_kind }
          : {})
      };
    });
    const note =
      'scenes 是采样帧与最近邻覆盖分区，不是语义章节（track/frame_origin 区分手动框选与自动蒸馏）；预览是包内相对路径，请调用 get_frame_at(t=sampled_at, card_id=...) 获取真实图片。同一时刻有多张采样时请按 card_id 分别取回。';
    const hasPagination =
      pagination !== undefined &&
      (pagination.offset !== undefined || pagination.limit !== undefined);
    if (!hasPagination) {
      return {
        pack: build.manifest.pack,
        scenes,
        note
      };
    }
    const offset = optionalInteger(pagination.offset, 'offset', 0, 0, 10_000_000);
    const limit = optionalInteger(pagination.limit, 'limit', 100, 1, 500);
    const total = scenes.length;
    const slice = scenes.slice(offset, offset + limit);
    const next_offset = offset + slice.length < total ? offset + slice.length : null;
    return {
      pack: build.manifest.pack,
      scenes: slice,
      total,
      offset,
      limit,
      next_offset,
      note
    };
  }

  /**
   * Single absolute-second segment source used by BOTH `get_transcript` and
   * `record_evidence` / `report_issue` validation. Every segment start/end is
   * already mapped onto the lesson video timeline by `buildPack` (captions are
   * absolute, windowed audio adds `audioWindowStart` once, local video chunks
   * are course-absolute).
   */
  private absoluteTranscriptSegments(build: PackBuild): VpmSegment[] {
    return build.segments;
  }

  getTranscript(params: Record<string, unknown>): Record<string, unknown> {
    if ('max_chars' in params && params.max_chars !== undefined) {
      throw new VpmError(
        'max_chars 已废弃，不再支持；请使用 offset/limit 分页并读到 next_offset=null。',
        400,
        'deprecated_param'
      );
    }
    const build = this.resolvePack(params.pack);
    const start = optionalNumber(params.start, 'start', 0, 0);
    const end = optionalNumber(params.end, 'end', 0, 0);
    if (end !== 0 && end <= start) {
      throw new VpmError('非零 end 必须大于 start；end=0 表示片尾');
    }
    const sceneIndex = optionalInteger(params.scene_index, 'scene_index', -1, -1, 1_000_000);
    if (sceneIndex >= build.scenes.length) {
      throw new VpmError(`scene_index=${sceneIndex} 越界（共 ${build.scenes.length} 个采样场景）`);
    }
    const cursorRaw =
      params.cursor === undefined || params.cursor === null
        ? ''
        : requiredString(params.cursor, 'cursor', 1, 300);
    const transcriptVersionRaw =
      params.transcript_version === undefined || params.transcript_version === null
        ? ''
        : requiredString(params.transcript_version, 'transcript_version', 1, 128);
    let cursorVersion = '';
    let cursorOffset: number | null = null;
    if (cursorRaw) {
      const separator = cursorRaw.lastIndexOf(':');
      if (separator > 0) {
        cursorVersion = cursorRaw.slice(0, separator);
        const parsedOffset = Number(cursorRaw.slice(separator + 1));
        if (Number.isInteger(parsedOffset) && parsedOffset >= 0) cursorOffset = parsedOffset;
      } else {
        cursorVersion = cursorRaw;
      }
    }
    if (transcriptVersionRaw && cursorVersion && transcriptVersionRaw !== cursorVersion) {
      throw new VpmError('cursor 与 transcript_version 指向不同版次，请只传其中一个或重新读取');
    }
    const expectedVersion = transcriptVersionRaw || cursorVersion;
    const offset =
      params.offset === undefined || params.offset === null
        ? (cursorOffset ?? 0)
        : optionalInteger(params.offset, 'offset', 0, 0, 1_000_000_000);
    const limit = optionalInteger(params.limit, 'limit', 200, 1, 1000);

    let effectiveStart = start;
    let effectiveEnd = end === 0 ? (build.manifest.duration_s ?? Infinity) : end;
    if (sceneIndex >= 0) {
      const scene = build.scenes[sceneIndex]!;
      effectiveStart = scene.t0;
      effectiveEnd = scene.t1;
    }
    const sourceSegments = this.absoluteTranscriptSegments(build);
    const window = {
      start: effectiveStart,
      end: Number.isFinite(effectiveEnd) ? effectiveEnd : null,
      scene_index: sceneIndex >= 0 ? sceneIndex : null
    };
    // M03: a cursor from an older transcript revision must never silently
    // continue — the caller is told to re-read from offset=0.
    if (expectedVersion && expectedVersion !== build.transcript_version) {
      return {
        pack: build.manifest.pack,
        stale_cursor: true,
        expected_transcript_version: expectedVersion,
        transcript_version: build.transcript_version,
        cursor: null,
        next_offset: null,
        offset: 0,
        limit,
        total: sourceSegments.length,
        segments: [],
        segment_refs: [],
        stale_cursor_note:
          '转录在分页期间已更新（补录/重排），旧游标已失效。请用 offset=0 重新读取，不要沿用旧 offset 或旧 index。',
        transcript_status: build.transcript_status,
        transcript_note: build.transcript_note,
        asr: build.manifest.asr,
        coverage: build.manifest.coverage.transcript,
        window
      };
    }
    const filtered = sourceSegments.filter(
      (segment) => segment.end > effectiveStart && segment.start < effectiveEnd
    );
    const total = filtered.length;
    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length < total ? offset + page.length : null;
    const segments = page.map((segment) => ({
      segment_id: segment.segment_id,
      start: segment.start,
      end: segment.end,
      text: segment.text,
      timing: segment.timing,
      timebase: segment.timebase,
      ...(segment.timebase_estimated ? { timebase_estimated: true } : {}),
      ...(segment.time_estimated ? { time_estimated: true } : {})
    }));
    const segmentRefs: VpmSegmentRef[] = page.map((segment) => ({
      index: segment.index,
      id: segment.id,
      segment_id: segment.segment_id,
      start: segment.start,
      end: segment.end
    }));
    return {
      pack: build.manifest.pack,
      stale_cursor: false,
      transcript_version: build.transcript_version,
      cursor: nextOffset === null ? null : `${build.transcript_version}:${nextOffset}`,
      offset,
      limit,
      total,
      next_offset: nextOffset,
      segments,
      segment_refs: segmentRefs,
      transcript_status: build.transcript_status,
      transcript_note: build.transcript_note,
      asr: build.manifest.asr,
      coverage: build.manifest.coverage.transcript,
      window
    };
  }

  getFrameAt(params: Record<string, unknown>): {
    meta: Record<string, unknown>;
    image: RenderedImage;
  } {
    const pack = this.resolvePack(params.pack);
    const t = requiredNumber(params.t, 't', 0);
    this.validateFrameTime(pack.manifest, t);
    const requestedWidth = parseResolution(params.resolution);
    const selection = this.resolveFrameCard(pack, t, params);
    const card = selection.card;
    const sourceBuffer = this.readCardImage(card);
    const sourceSize = this.imageProcessor.size(sourceBuffer);
    const rendered = this.imageProcessor.renderFrame(sourceBuffer, requestedWidth);
    const artifact = this.storeFrameArtifact(
      pack.manifest.pack,
      card,
      t,
      requestedWidth,
      rendered,
      sourceSize
    );
    const samplingNote = this.samplingNoteFor(t, card, selection.ties);
    return {
      meta: {
        pack: pack.manifest.pack,
        t,
        card_id: card.id,
        candidate_card_ids: selection.candidateCardIds,
        ties: selection.ties,
        selection: selection.selection,
        width: rendered.width,
        height: rendered.height,
        artifact,
        sampled_t: artifact.sampled_t,
        sampled_delta_s: artifact.sampled_delta_s,
        requested_width: requestedWidth,
        upscaled: requestedWidth > sourceSize.width,
        source_size: sourceSize,
        sampling_note: samplingNote,
        duration_s: pack.manifest.duration_s
      },
      image: rendered
    };
  }

  getFrames(params: Record<string, unknown>): {
    meta: Record<string, unknown>;
    images: RenderedImage[];
  } {
    const pack = this.resolvePack(params.pack);
    const rawTimes = numbersArray(params.times);
    if (rawTimes.length < 1 || rawTimes.length > 8) {
      throw new VpmError('times 必须是 1–8 个数字秒的数组');
    }
    const times = rawTimes.map((value, index) => {
      const t = requiredNumber(value, `times[${index}]`, 0);
      this.validateFrameTime(pack.manifest, t);
      return t;
    });
    const requestedWidth = parseResolution(params.resolution);
    const artifacts: VpmArtifact[] = [];
    const images: RenderedImage[] = [];
    const errors: Array<{ index: number; t: number; error: string }> = [];
    const candidates: Array<{ index: number; t: number; card_id: string; ties: string[] }> = [];
    times.forEach((t, index) => {
      try {
        const selection = this.resolveFrameCard(pack, t, params);
        const card = selection.card;
        const sourceBuffer = this.readCardImage(card);
        const sourceSize = this.imageProcessor.size(sourceBuffer);
        const rendered = this.imageProcessor.renderFrame(sourceBuffer, requestedWidth);
        artifacts.push(
          this.storeFrameArtifact(pack.manifest.pack, card, t, requestedWidth, rendered, sourceSize)
        );
        images.push(rendered);
        candidates.push({
          index,
          t,
          card_id: card.id,
          ties: selection.ties
        });
      } catch (error) {
        const code = error instanceof VpmError && error.code === 'no_frames' ? '[no_frames] ' : '';
        errors.push({
          index,
          t,
          error: `${code}${error instanceof Error ? error.message : String(error)}`
        });
      }
    });
    return {
      meta: {
        pack: pack.manifest.pack,
        frames: artifacts,
        errors,
        candidates,
        duration_s: pack.manifest.duration_s,
        sampling_note:
          '采样帧：每个 t 返回最近采样点的画面；请核对 artifact.sampled_t 与 sampled_delta_s，不要当成 t 秒的连续视频帧。同一时刻有多张图平局（candidates[].ties 非空）时，请传 card_id 或 scene_index 分别取回。'
      },
      images
    };
  }

  getFrameRegion(params: Record<string, unknown>): {
    meta: Record<string, unknown>;
    image: RenderedImage;
  } {
    const pack = this.resolvePack(params.pack);
    const t = requiredNumber(params.t, 't', 0);
    this.validateFrameTime(pack.manifest, t);
    const x = requiredNumber(params.x, 'x', 0);
    const y = requiredNumber(params.y, 'y', 0);
    const width = requiredNumber(params.width, 'width', 0);
    const height = requiredNumber(params.height, 'height', 0);
    if (width <= 0 || height <= 0) throw new VpmError('width/height 必须大于 0');
    if (x + width > 1 + 1e-6 || y + height > 1 + 1e-6) {
      throw new VpmError('裁切区域越界：要求 x+width <= 1 且 y+height <= 1（0–1 比例）');
    }
    const maxWidth = optionalInteger(params.max_width, 'max_width', 1920, 160, 3840);
    const selection = this.resolveFrameCard(pack, t, params);
    const card = selection.card;
    const sourceBuffer = this.readCardImage(card);
    const normalized: NormalizedRegion = { x, y, width, height };
    const rendered = this.imageProcessor.renderRegion(sourceBuffer, normalized, maxWidth);
    const sha = sha256Hex(rendered.buffer);
    const id = this.artifactId(
      `region|${pack.manifest.pack}|${card.id}|${t.toFixed(3)}|${x},${y},${width},${height}|${maxWidth}`,
      sha,
      rendered.sourceSize
    );
    const regionRecord = {
      region: normalized,
      pixel_box: rendered.pixelBox,
      source_size: rendered.sourceSize,
      output_size: rendered.outputSize,
      requested_max_width: maxWidth
    };
    const row = this.vpmStore.insertArtifact({
      id,
      pack: pack.manifest.pack,
      kind: 'region',
      cardId: card.id,
      t: round3(t),
      sampledT: round3(card.anchorSeconds),
      width: rendered.width,
      height: rendered.height,
      mimeType: 'image/png',
      sha256: sha,
      region: regionRecord,
      created: this.nowSeconds()
    });
    const artifact = this.artifactFromRow(row);
    return {
      meta: {
        pack: pack.manifest.pack,
        t,
        duration_s: pack.manifest.duration_s,
        card_id: card.id,
        candidate_card_ids: selection.candidateCardIds,
        ties: selection.ties,
        selection: selection.selection,
        artifact,
        sampled_t: artifact.sampled_t,
        sampled_delta_s: artifact.sampled_delta_s,
        sampling_note:
          artifact.sampled_delta_s > 0.001
            ? `请求 t=${t}s 时最近采样点是 ${artifact.sampled_t}s（card_id=${card.id}）；裁切自该采样帧，不恢复源视频中不存在的细节。${
                selection.ties.length > 1
                  ? ` 同一时刻另有平局采样帧：${selection.ties.join(', ')}；请按 card_id 分别裁切。`
                  : ''
              }`
            : `请求 t 与采样点一致（card_id=${card.id}）；裁切自该采样帧，仅缩小不放大。${
                selection.ties.length > 1
                  ? ` 同一时刻另有平局采样帧：${selection.ties.join(', ')}；请按 card_id 分别裁切。`
                  : ''
              }`
      },
      image: rendered
    };
  }

  /**
   * Local macOS Vision OCR when a helper is available (zero-key). The
   * unconfigured fallback stays synchronous so existing callers/tests that read
   * `{configured:false}` directly keep working; the configured path returns a
   * Promise (the async `rpc('ocr_frame')` handler awaits it).
   */
  ocrFrame(
    params: Record<string, unknown>
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    const pack = this.resolvePack(params.pack);
    const t = requiredNumber(params.t, 't', 0);
    this.validateFrameTime(pack.manifest, t);
    const status = this.ocrProvider.status();
    if (!status.available || !status.configured) {
      return {
        pack: pack.manifest.pack,
        t,
        configured: false,
        ok: false,
        provider: 'none',
        engine: 'none',
        model: null,
        text: '',
        lines: [],
        size: null,
        elapsed_ms: 0,
        advisory: OCR_ADVISORY,
        reason: `StudyDesk 未配置 OCR：${
          status.reason ?? '本地 OCR 不可用。'
        } 请直接查看 get_frame_at / get_frames 返回的原生图片，不要假称 OCR 成功。`
      };
    }
    return this.ocrFrameWithProvider(pack, t, params, status);
  }

  private async ocrFrameWithProvider(
    packBuild: PackBuild,
    t: number,
    params: Record<string, unknown>,
    status: LocalOcrStatus
  ): Promise<Record<string, unknown>> {
    const selection = this.resolveFrameCard(packBuild, t, params);
    const card = selection.card;
    const fast = params.fast === true;
    const langs = Array.isArray(params.langs)
      ? params.langs.filter(
          (entry): entry is string => typeof entry === 'string' && entry.trim() !== ''
        )
      : [];
    const timeoutRaw = params.timeout_ms;
    const timeoutMs =
      typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) ? timeoutRaw : undefined;
    let imagePath: string | null = null;
    let imageError = '';
    try {
      imagePath = this.store.resolveSafeExistingAssetPath(card.image);
      if (!imagePath) imageError = `采样帧图片不在素材库内或不是普通文件：${card.image}`;
    } catch (error) {
      imageError = error instanceof Error ? error.message : String(error);
    }
    let result: OcrFrameResult;
    if (!imagePath) {
      result = {
        configured: true,
        ok: false,
        provider: 'local',
        engine: status.engine,
        model: null,
        text: '',
        lines: [],
        size: null,
        elapsed_ms: 0,
        advisory: OCR_ADVISORY,
        reason: `采样帧图片路径无法解析：${imageError || card.image}`
      };
    } else {
      try {
        result = await this.ocrProvider.recognizeFile(imagePath, {
          ...(fast ? { fast: true } : {}),
          ...(langs.length > 0 ? { langs } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        });
      } catch (error) {
        result = {
          configured: true,
          ok: false,
          provider: 'local',
          engine: status.engine,
          model: null,
          text: '',
          lines: [],
          size: null,
          elapsed_ms: 0,
          advisory: OCR_ADVISORY,
          reason: `本地 OCR 执行失败：${error instanceof Error ? error.message : String(error)}`
        };
      }
    }
    const response: Record<string, unknown> = {
      pack: packBuild.manifest.pack,
      t,
      card_id: card.id,
      candidate_card_ids: selection.candidateCardIds,
      ties: selection.ties,
      selection: selection.selection,
      sampled_t: round3(card.anchorSeconds),
      sampled_delta_s: round3(Math.abs(card.anchorSeconds - t)),
      sampling_note: this.samplingNoteFor(t, card, selection.ties),
      configured: result.configured,
      ok: result.ok,
      provider: result.provider,
      engine: result.engine,
      model: result.model,
      text: result.text,
      lines: result.lines,
      size: result.size,
      elapsed_ms: result.elapsed_ms,
      advisory: result.advisory
    };
    if (result.reason) response.reason = result.reason;
    return response;
  }

  private validateReferences(
    pack: PackBuild,
    start: number,
    end: number | null,
    artifactIds: string[],
    transcriptIndices: number[]
  ): { artifacts: ArtifactRow[]; segments: VpmSegment[] } {
    const artifacts: ArtifactRow[] = [];
    for (const id of artifactIds) {
      const row = this.vpmStore.getArtifact(id);
      if (!row) throw new VpmError(`artifact_id 不存在：${id}（请先调用 get_frame_at 获取）`);
      if (row.pack !== pack.manifest.pack) {
        throw new VpmError(`artifact_id 属于其他 pack：${id}`);
      }
      const inRange =
        end === null
          ? Math.abs(row.t - start) <= 1e-6
          : row.t >= start - 1e-6 && row.t <= end + 1e-6;
      if (!inRange) {
        throw new VpmError(
          `artifact ${id} 的请求时刻 t=${row.t} 不在声明范围 [${start}, ${end ?? start}] 内。` +
            '若为记录未捕获缺口（missing_context），请将 start/end 设为可引用证据所在的区间，并在 details 中注明实际缺失区间（单点证据请省略 end）。'
        );
      }
      artifacts.push(row);
    }
    const segments: VpmSegment[] = [];
    const sourceSegments = this.absoluteTranscriptSegments(pack);
    for (const index of transcriptIndices) {
      const segment = sourceSegments.find((entry) => entry.index === index);
      if (!segment) {
        throw new VpmError(
          `transcript_index 不存在：${index}（时间基 video_seconds（视频绝对秒）；全局 index 可用范围 0–${
            sourceSegments.length - 1
          }；请使用 get_transcript 的 segment_refs[].index，不要使用分页页码/页内序号）`
        );
      }
      const overlaps =
        end === null
          ? segment.start <= start + 1e-9 && start < segment.end - 1e-9
          : segment.end > start + 1e-9 && segment.start < end - 1e-9;
      if (!overlaps) {
        throw new VpmError(
          `transcript_index ${index} 与声明范围 [${start}, ${end ?? start}] 不相交：` +
            `该 index 的精确区间为 [${segment.start}, ${segment.end}]s（timebase=${segment.timebase}，` +
            `timebase_estimated=${segment.timebase_estimated}，time_estimated=${
              segment.time_estimated === true
            }，segment_id=${segment.segment_id}）。` +
            'get_transcript 与校验器共用同一份视频绝对秒（video_seconds）segment 映射；' +
            '请按 get_transcript 的 segment_refs[].index 与 start/end 原样引用。' +
            '若为记录未捕获缺口（missing_context），请将 start/end 设为可引用证据所在的区间，并在 details 中注明实际缺失区间。'
        );
      }
      segments.push(segment);
    }
    return { artifacts, segments };
  }

  private artifactSnapshots(rows: ArtifactRow[]): Array<Record<string, unknown>> {
    return rows.map((row) => {
      const artifact = this.artifactFromRow(row);
      return { ...artifact };
    });
  }

  private segmentSnapshots(segments: VpmSegment[]): Array<Record<string, unknown>> {
    return segments.map((segment) => ({
      index: segment.index,
      id: segment.id,
      start: segment.start,
      end: segment.end,
      text: segment.text,
      timing: segment.timing,
      timebase_estimated: segment.timebase_estimated
    }));
  }

  recordEvidence(params: Record<string, unknown>): VpmRecord & { duplicate: boolean } {
    const packId = requiredString(params.pack, 'pack', 1, 200);
    const pack = this.resolvePack(packId);
    const claim = requiredString(params.claim, 'claim', 1, 4000);
    const start = requiredNumber(params.start, 'start', 0);
    const end =
      params.end === undefined || params.end === null ? null : requiredNumber(params.end, 'end', 0);
    this.validateEvidenceRange(pack.manifest, start, end);
    const assessment = params.assessment === undefined ? 'unverified' : String(params.assessment);
    if (!ASSESSMENTS.includes(assessment as (typeof ASSESSMENTS)[number])) {
      throw new VpmError(`assessment 必须是 ${ASSESSMENTS.join('/')} 之一`);
    }
    const reasoning = optionalString(params.reasoning, 'reasoning', 4000);
    const transcriptIndices = integerArray(params.transcript_indices, 'transcript_indices', 50);
    const artifactIds = stringArray(params.artifact_ids, 'artifact_ids', 16);
    const idempotencyKey =
      params.idempotency_key === undefined ||
      params.idempotency_key === null ||
      params.idempotency_key === ''
        ? null
        : requiredString(params.idempotency_key, 'idempotency_key', 1, 200);
    if (transcriptIndices.length === 0 && artifactIds.length === 0) {
      throw new VpmError(
        '至少引用一张真实图片（artifact_ids）或一条原始转录（transcript_indices）'
      );
    }
    if (assessment === 'visual_supported' && artifactIds.length === 0) {
      throw new VpmError('assessment=visual_supported 需要至少一张图片 artifact');
    }
    if (assessment === 'transcript_only' && transcriptIndices.length === 0) {
      throw new VpmError('assessment=transcript_only 需要至少一条 transcript_index');
    }
    const { artifacts, segments } = this.validateReferences(
      pack,
      start,
      end,
      artifactIds,
      transcriptIndices
    );
    if (assessment === 'visual_supported') {
      // M10: a nearest-neighbour lookup keeps working, but claiming visual
      // support requires the frame's REAL sampled_t to fall inside the
      // declared [start, end] range (within tolerance). Otherwise the agent
      // must downgrade or report missing_context.
      for (const row of artifacts) {
        // P0 (Astra #6): an audio-only card's placeholder image proves nothing
        // about the video frame. Reject it even though its sampled_t is valid.
        const card = this.store.readCardWithMeta(row.cardId);
        if (card) {
          let sourceBuffer: Buffer | null = null;
          try {
            sourceBuffer = this.readCardImage(card);
          } catch {
            sourceBuffer = null;
          }
          if (
            card.audioOnly === true ||
            card.hasImage === false ||
            (sourceBuffer !== null && isAudioPlaceholderFrame(sourceBuffer))
          ) {
            throw new VpmError(
              `assessment=visual_supported 引用的 artifact ${row.id}（card_id=${card.id}）是纯音频卡或占位图，不是真实画面帧，不能作为视觉证据。` +
                '请用 get_frame_at 从真实采样帧取证，或将本证据降级为 assessment=unverified / transcript_only（用 transcript_indices 引用原话）。',
              422,
              'placeholder_frame_not_visual_evidence'
            );
          }
        }
        const sampled = row.sampledT;
        const withinRange =
          end === null
            ? Math.abs(sampled - start) <= EVIDENCE_SAMPLED_T_TOLERANCE_SECONDS + 1e-9
            : sampled >= start - EVIDENCE_SAMPLED_T_TOLERANCE_SECONDS - 1e-9 &&
              sampled <= end + EVIDENCE_SAMPLED_T_TOLERANCE_SECONDS + 1e-9;
        if (!withinRange) {
          throw new VpmError(
            `assessment=visual_supported 要求图片实际采样时刻 sampled_t=${sampled}s 落在声明范围 [${start}, ${
              end ?? start
            }]s 内（容差 ±${EVIDENCE_SAMPLED_T_TOLERANCE_SECONDS}s）；artifact 的请求时刻 t=${
              row.t
            }s 只是最近邻查询，不能证明该时刻画面。` +
              '请降级为 assessment=unverified（或 transcript_only），把 start/end 改为真实采样所在区间，或将该缺口用 report_issue(category=missing_context) 留档。',
            422,
            'sampled_time_out_of_range'
          );
        }
      }
    }
    const data: Record<string, unknown> = {
      source: {
        pack: pack.manifest.pack,
        video: pack.manifest.video,
        video_url: pack.manifest.video_url,
        duration_s: pack.manifest.duration_s
      },
      time: { start, end },
      claim,
      assessment,
      assessment_origin: 'agent_reported',
      reasoning,
      transcript_indices: transcriptIndices,
      artifact_ids: artifactIds,
      transcript_snapshot: this.segmentSnapshots(segments),
      artifacts_snapshot: this.artifactSnapshots(artifacts),
      references_verified: true,
      verification: {
        artifact_time_range_ok: true,
        transcript_range_ok: true,
        semantic_content_certified: false
      }
    };
    const contentHash = sha256Hex(
      JSON.stringify({
        pack: pack.manifest.pack,
        claim,
        start,
        end,
        assessment,
        reasoning,
        transcript_indices: [...transcriptIndices].sort((a, b) => a - b),
        artifact_ids: [...artifactIds].sort()
      })
    );
    if (idempotencyKey) {
      const existing = this.vpmStore.findByKey('vpm_evidence', idempotencyKey);
      if (existing) {
        const existingData = existing.data as { content_hash?: string };
        if (existingData.content_hash && existingData.content_hash !== contentHash) {
          throw new VpmError('idempotency_key 已用于不同的证据内容', 409, 'idempotency_conflict');
        }
        if (!existingData.content_hash) {
          const storedHash = this.contentHashForExisting(existing);
          if (storedHash !== contentHash) {
            throw new VpmError('idempotency_key 已用于不同的证据内容', 409, 'idempotency_conflict');
          }
        }
        return { ...existing, duplicate: true };
      }
    }
    const duplicate = this.vpmStore.findByHash('vpm_evidence', pack.manifest.pack, contentHash);
    if (duplicate) return { ...duplicate, duplicate: true };
    const now = this.nowSeconds();
    const record: VpmRecord = {
      id: `ev_${contentHash.slice(0, 24)}`,
      kind: 'evidence',
      pack: pack.manifest.pack,
      status: 'active',
      created: now,
      updated: now,
      data: { ...data, content_hash: contentHash },
      history: []
    };
    this.vpmStore.insertRecord('vpm_evidence', record, contentHash, idempotencyKey);
    if (assessment === 'visual_supported' && this.frameFeedback?.enabled) {
      for (const cardId of new Set(artifacts.map(({ cardId }) => cardId))) {
        this.frameFeedback.record('evidence_used', () => {
          const card = this.store.readCardWithMeta(cardId);
          if (!card) return null;
          return {
            card,
            task: card.taskId ? this.getTask?.(card.taskId) : undefined,
            imagePath: () => this.store.resolveAsset(card.image)
          };
        });
      }
    }
    return { ...record, duplicate: false };
  }

  private contentHashForExisting(record: VpmRecord): string | null {
    const data = record.data as Record<string, unknown>;
    if (typeof data.content_hash === 'string') return data.content_hash;
    const time = asRecord(data.time);
    const start = typeof time.start === 'number' ? time.start : null;
    const end = typeof time.end === 'number' ? time.end : null;
    if (start === null) return null;
    if (record.kind === 'evidence') {
      const claim = typeof data.claim === 'string' ? data.claim : '';
      const assessment = typeof data.assessment === 'string' ? data.assessment : 'unverified';
      const reasoning = typeof data.reasoning === 'string' ? data.reasoning : '';
      const transcript = Array.isArray(data.transcript_indices)
        ? ([...data.transcript_indices] as number[]).sort((a, b) => a - b)
        : [];
      const artifacts = Array.isArray(data.artifact_ids)
        ? ([...data.artifact_ids] as string[]).sort()
        : [];
      return sha256Hex(
        JSON.stringify({
          pack: record.pack,
          claim,
          start,
          end,
          assessment,
          reasoning,
          transcript_indices: transcript,
          artifact_ids: artifacts
        })
      );
    }
    return null;
  }

  listEvidence(params: Record<string, unknown>): Record<string, unknown> {
    const offset = optionalInteger(params.offset, 'offset', 0, 0, 1_000_000_000);
    const limit = optionalInteger(params.limit, 'limit', 50, 1, 200);
    let packId: string | undefined;
    if (typeof params.pack === 'string' && params.pack.trim()) {
      packId = this.resolvePack(params.pack).manifest.pack;
    }
    const result = this.vpmStore.listRecords('vpm_evidence', {
      pack: packId,
      offset,
      limit
    });
    const nextOffset =
      offset + result.items.length < result.total ? offset + result.items.length : null;
    return { items: result.items, total: result.total, next_offset: nextOffset };
  }

  reportIssue(params: Record<string, unknown>): VpmRecord & { duplicate: boolean } {
    const packId = requiredString(params.pack, 'pack', 1, 200);
    const pack = this.resolvePack(packId);
    const start = requiredNumber(params.start, 'start', 0);
    const end =
      params.end === undefined || params.end === null ? null : requiredNumber(params.end, 'end', 0);
    this.validateEvidenceRange(pack.manifest, start, end);
    const summary = requiredString(params.summary, 'summary', 1, 300);
    const category =
      params.category === undefined || params.category === null ? 'other' : String(params.category);
    if (!ISSUE_CATEGORIES.includes(category as (typeof ISSUE_CATEGORIES)[number])) {
      throw new VpmError(`category 必须是 ${ISSUE_CATEGORIES.join('/')} 之一`);
    }
    const details = optionalString(params.details, 'details', 8000);
    const attempted = optionalString(params.attempted, 'attempted', 4000);
    const unresolvedReason = optionalString(params.unresolved_reason, 'unresolved_reason', 4000);
    const evidenceIds = stringArray(params.evidence_ids, 'evidence_ids', 30);
    const artifactIds = stringArray(params.artifact_ids, 'artifact_ids', 16);
    const transcriptIndices = integerArray(params.transcript_indices, 'transcript_indices', 50);
    const idempotencyKey =
      params.idempotency_key === undefined ||
      params.idempotency_key === null ||
      params.idempotency_key === ''
        ? null
        : requiredString(params.idempotency_key, 'idempotency_key', 1, 200);

    const evidenceRecords: VpmRecord[] = [];
    for (const id of evidenceIds) {
      const record = this.vpmStore.getRecord('vpm_evidence', id);
      if (!record) throw new VpmError(`evidence_id 不存在：${id}`);
      if (record.pack !== pack.manifest.pack)
        throw new VpmError(`evidence_id 属于其他 pack：${id}`);
      evidenceRecords.push(record);
    }
    const { artifacts, segments } = this.validateReferences(
      pack,
      start,
      end,
      artifactIds,
      transcriptIndices
    );
    const contentHash = sha256Hex(
      JSON.stringify({
        pack: pack.manifest.pack,
        summary,
        start,
        end,
        category,
        details,
        attempted,
        unresolved_reason: unresolvedReason,
        evidence_ids: [...evidenceIds].sort(),
        artifact_ids: [...artifactIds].sort(),
        transcript_indices: [...transcriptIndices].sort((a, b) => a - b)
      })
    );
    if (idempotencyKey) {
      const existing = this.vpmStore.findByKey('vpm_issues', idempotencyKey);
      if (existing) {
        const existingHash = this.issueHash(existing);
        if (existingHash !== null && existingHash !== contentHash) {
          throw new VpmError('idempotency_key 已用于不同的问题内容', 409, 'idempotency_conflict');
        }
        return { ...existing, duplicate: true };
      }
    }
    const duplicate = this.vpmStore.findByHash('vpm_issues', pack.manifest.pack, contentHash);
    if (duplicate) return { ...duplicate, duplicate: true };
    const now = this.nowSeconds();
    const data: Record<string, unknown> = {
      source: {
        pack: pack.manifest.pack,
        video: pack.manifest.video,
        video_url: pack.manifest.video_url,
        duration_s: pack.manifest.duration_s
      },
      time: { start, end },
      summary,
      category,
      details,
      attempted,
      unresolved_reason: unresolvedReason,
      evidence_ids: evidenceIds,
      artifact_ids: artifactIds,
      transcript_indices: transcriptIndices,
      evidence_snapshot: evidenceRecords.map((record) => ({
        id: record.id,
        status: record.status,
        data: record.data
      })),
      transcript_snapshot: this.segmentSnapshots(segments),
      artifacts_snapshot: this.artifactSnapshots(artifacts),
      references_verified: true,
      content_hash: contentHash
    };
    const record: VpmRecord = {
      id: `iss_${contentHash.slice(0, 24)}`,
      kind: 'issue',
      pack: pack.manifest.pack,
      status: 'open',
      created: now,
      updated: now,
      data,
      history: []
    };
    this.vpmStore.insertRecord('vpm_issues', record, contentHash, idempotencyKey);
    return { ...record, duplicate: false };
  }

  private issueHash(record: VpmRecord): string | null {
    const data = record.data as Record<string, unknown>;
    if (typeof data.content_hash === 'string') return data.content_hash;
    return null;
  }

  listIssues(params: Record<string, unknown>): Record<string, unknown> {
    const offset = optionalInteger(params.offset, 'offset', 0, 0, 1_000_000_000);
    const limit = optionalInteger(params.limit, 'limit', 50, 1, 200);
    const status = typeof params.status === 'string' ? params.status.trim() : '';
    if (status && !ISSUE_STATUSES.includes(status as (typeof ISSUE_STATUSES)[number])) {
      throw new VpmError(`status 必须是 ${ISSUE_STATUSES.join('/')} 或留空`);
    }
    let packId: string | undefined;
    if (typeof params.pack === 'string' && params.pack.trim()) {
      packId = this.resolvePack(params.pack).manifest.pack;
    }
    const result = this.vpmStore.listRecords('vpm_issues', {
      pack: packId,
      status: status || undefined,
      offset,
      limit
    });
    const nextOffset =
      offset + result.items.length < result.total ? offset + result.items.length : null;
    return { items: result.items, total: result.total, next_offset: nextOffset };
  }

  updateIssue(params: Record<string, unknown>): VpmRecord {
    const issueId = requiredString(params.issue_id, 'issue_id', 1, 200);
    const status = requiredString(params.status, 'status', 1, 40);
    if (!ISSUE_STATUSES.includes(status as (typeof ISSUE_STATUSES)[number])) {
      throw new VpmError(`status 必须是 ${ISSUE_STATUSES.join('/')} 之一`);
    }
    const note = requiredString(params.note, 'note', 1, 4000);
    const existing = this.vpmStore.getRecord('vpm_issues', issueId);
    if (!existing) throw new VpmError(`issue 不存在：${issueId}`, 404, 'issue_not_found');
    const now = this.nowSeconds();
    const history = [
      ...existing.history,
      { at: now, status, previous_status: existing.status, note }
    ];
    const updated = this.vpmStore.updateRecord('vpm_issues', issueId, status, history, now);
    if (!updated) throw new VpmError(`issue 更新失败：${issueId}`, 500, 'update_failed');
    return updated;
  }

  private renderTranscriptText(pack: PackBuild, segments: VpmSegment[]): string {
    const lines: string[] = [
      `# StudyDesk pack ${pack.manifest.pack}`,
      `video: ${pack.manifest.video}`,
      `duration_s: ${pack.manifest.duration_s ?? 'unknown'}`,
      `transcript_status: ${pack.transcript_status}`,
      `transcript_note: ${pack.transcript_note}`,
      `asr: source=${pack.manifest.asr.source} ok=${pack.manifest.asr.ok} engine=${pack.manifest.asr.engine ?? 'none'}`,
      `limitations:`,
      ...pack.manifest.limitations.map((item) => `- ${item}`),
      '',
      `# 这是可追溯证据（逐句带全局 index 与数字秒；timing=chunk，区间端点由相邻句/窗口估计，不是逐句精确时刻）`,
      `# 用户前台随堂笔记（foreground_note）默认不写入本文件；只有逐句转写/字幕证据在此。`,
      ''
    ];
    for (const segment of segments) {
      const estimated =
        `${segment.timebase_estimated ? ' [timebase_estimated]' : ''}` +
        `${segment.time_estimated ? ' [time_estimated]' : ''}`;
      lines.push(
        `[#${segment.index}] [${formatClock(segment.start)}–${formatClock(segment.end)}] (${segment.start.toFixed(2)}–${segment.end.toFixed(2)}s, timing=chunk${estimated}, segment_id=${segment.segment_id}) ${segment.text}`
      );
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * M01: strict field whitelist for the exported manifest. `foreground_note`
   * is the user's private in-class Markdown and is excluded by default; only
   * an explicit `include_foreground_note: true` includes it (and is marked).
   */
  private buildExportManifest(
    manifest: PackManifest,
    includeForegroundNote: boolean,
    extras: { frame_set_id: string; ocr: OcrCapabilityStatus }
  ): Record<string, unknown> {
    const exported: Record<string, unknown> = {
      pack: manifest.pack,
      frame_set_id: extras.frame_set_id,
      video: manifest.video,
      video_url: manifest.video_url,
      video_note: manifest.video_note,
      duration_s: manifest.duration_s,
      source_id: manifest.source_id,
      created: manifest.created,
      updated: manifest.updated,
      state: manifest.state,
      state_reason: manifest.state_reason,
      counts: manifest.counts,
      asr: manifest.asr,
      files: manifest.files,
      coverage: manifest.coverage,
      limitations: manifest.limitations,
      capture: manifest.capture,
      capabilities: {
        ...manifest.capabilities,
        ocr: extras.ocr.available && extras.ocr.configured
      },
      ocr: extras.ocr
    };
    if (manifest.demo !== undefined) exported.demo = manifest.demo;
    if (includeForegroundNote && manifest.foreground_note) {
      exported.foreground_note = manifest.foreground_note;
    }
    return exported;
  }

  private buildIndexHtml(
    pack: PackBuild,
    evidence: VpmRecord[],
    issues: VpmRecord[],
    images: Array<{ artifactId: string; file: string }>,
    missing: unknown[],
    limitations: string[]
  ): string {
    const manifest = pack.manifest;
    const transcriptRows = pack.segments
      .map(
        (segment) =>
          `<tr><td>${segment.index}</td><td>${formatClock(segment.start)}–${formatClock(segment.end)}</td><td>${segment.start.toFixed(2)}–${segment.end.toFixed(2)}s</td><td>${escapeHtml(segment.text)}</td></tr>`
      )
      .join('');
    const sceneRows = pack.scenes
      .map(
        (scene) =>
          `<tr><td>${scene.index}</td><td>${scene.mmss}</td><td>${scene.sampled_at}s</td><td>${scene.t0.toFixed(2)}–${scene.t1.toFixed(2)}s</td><td><code>${escapeHtml(scene.preview)}</code></td></tr>`
      )
      .join('');
    const evidenceBlocks = evidence
      .map((record) => {
        const data = record.data as Record<string, unknown>;
        const time = asRecord(data.time);
        return `<article class="card"><h3>${escapeHtml(record.id)} · <span>${escapeHtml(String(data.assessment ?? ''))}</span></h3><p><strong>claim：</strong>${escapeHtml(String(data.claim ?? ''))}</p><p><strong>范围：</strong>${String(time.start ?? '')}–${String(time.end ?? '（单点）')}s · <strong>assessment_origin：</strong>${escapeHtml(String(data.assessment_origin ?? ''))}</p><p><strong>reasoning：</strong>${escapeHtml(String(data.reasoning ?? ''))}</p><p><strong>artifact_ids：</strong>${escapeHtml(JSON.stringify(data.artifact_ids ?? []))} · <strong>transcript_indices：</strong>${escapeHtml(JSON.stringify(data.transcript_indices ?? []))}</p></article>`;
      })
      .join('');
    const issueBlocks = issues
      .map((record) => {
        const data = record.data as Record<string, unknown>;
        const time = asRecord(data.time);
        const history = record.history.length
          ? `<ul>${record.history
              .map(
                (item) =>
                  `<li>${escapeHtml(String(item.at ?? ''))} · ${escapeHtml(String(item.previous_status ?? ''))} → ${escapeHtml(String(item.status ?? ''))} · ${escapeHtml(String(item.note ?? ''))}</li>`
              )
              .join('')}</ul>`
          : '<p class="muted">尚无 review 历史。</p>';
        return `<article class="card"><h3>${escapeHtml(record.id)} · <span class="status">${escapeHtml(record.status)}</span> · ${escapeHtml(String(data.category ?? ''))}</h3><p><strong>summary：</strong>${escapeHtml(String(data.summary ?? ''))}</p><p><strong>范围：</strong>${String(time.start ?? '')}–${String(time.end ?? '（单点）')}s</p><p><strong>details：</strong>${escapeHtml(String(data.details ?? ''))}</p><p><strong>attempted：</strong>${escapeHtml(String(data.attempted ?? ''))}</p><p><strong>unresolved_reason：</strong>${escapeHtml(String(data.unresolved_reason ?? ''))}</p>${history}</article>`;
      })
      .join('');
    const imageBlocks = images
      .map(
        (image) =>
          `<figure><img src="${escapeHtml(image.file)}" alt="${escapeHtml(image.artifactId)}" /><figcaption><code>${escapeHtml(image.artifactId)}</code></figcaption></figure>`
      )
      .join('');
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>StudyDesk review bundle · ${escapeHtml(manifest.pack)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0d10; color: #e6e8eb; font-family: -apple-system, "PingFang SC", "Noto Sans SC", sans-serif; line-height: 1.6; }
  main { max-width: 1040px; margin: 0 auto; padding: 32px 28px 72px; }
  h1 { font-size: 24px; margin: 0 0 8px; } h2 { color: #f0c674; margin-top: 34px; font-size: 19px; } h3 { font-size: 15px; margin: 0 0 8px; }
  .banner { border: 1px solid #2a3038; background: #12161b; padding: 10px 14px; border-radius: 6px; font-size: 13px; color: #b7c0ca; margin: 16px 0; }
  .warn { border-color: #7a5a2a; background: #19140c; }
  .muted { color: #8b97a7; }
  code { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 0.9em; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin: 10px 0 18px; }
  th, td { border: 1px solid #2a3038; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #14181e; }
  .card { border: 1px solid #2a3038; border-radius: 6px; padding: 12px 14px; margin: 10px 0; background: #11151a; }
  .status { color: #f0c674; font-weight: 600; }
  figure { margin: 14px 0; } img { max-width: 100%; border: 1px solid #2a3038; border-radius: 6px; display: block; }
  ul { margin: 6px 0 6px 18px; padding: 0; }
  details { margin: 8px 0; }
</style>
</head>
<body>
<main>
<h1>StudyDesk review bundle</h1>
<p class="muted">pack <code>${escapeHtml(manifest.pack)}</code> · video <code>${escapeHtml(manifest.video)}</code> · duration_s ${manifest.duration_s ?? 'unknown'} · state ${escapeHtml(manifest.state)}</p>
<div class="banner warn"><strong>这不是完整视频备料：</strong>帧是用户框选采样点、音频/转录是最近窗口；导出不等于已阅读或已核实。原视频不包含在此包内。</div>
<h2>Limitations</h2>
<ul>${limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
${missing.length ? `<div class="banner warn"><strong>Missing：</strong><pre>${escapeHtml(JSON.stringify(missing, null, 2))}</pre></div>` : ''}
<h2>ASR / Transcript</h2>
<p>source=${escapeHtml(manifest.asr.source)} · ok=${manifest.asr.ok} · engine=${escapeHtml(manifest.asr.engine ?? 'none')} · transcript_status=${escapeHtml(pack.transcript_status)}</p>
<p>${escapeHtml(pack.transcript_note)}</p>
<p class="muted">${escapeHtml(manifest.asr.reason)}</p>
<details open><summary>逐句转录（全局 index；timing=chunk）</summary>
<table><thead><tr><th>index</th><th>clock</th><th>seconds</th><th>text</th></tr></thead><tbody>${transcriptRows}</tbody></table>
</details>
<h2>Scenes（采样点，非语义章节）</h2>
<table><thead><tr><th>index</th><th>mm:ss</th><th>sampled_at</th><th>partition (t0–t1)</th><th>preview</th></tr></thead><tbody>${sceneRows}</tbody></table>
<h2>Evidence（${evidence.length}）</h2>
${evidenceBlocks || '<p class="muted">暂无证据记录。</p>'}
<h2>Issues（${issues.length}）</h2>
${issueBlocks || '<p class="muted">暂无问题记录。</p>'}
<h2>Referenced images（${images.length}）</h2>
${imageBlocks || '<p class="muted">没有被证据或问题引用的图片。</p>'}
</main>
</body>
</html>
`;
  }

  createReviewBundle(
    pack?: unknown,
    options: { savePath?: unknown; includeForegroundNote?: unknown } = {}
  ): Record<string, unknown> {
    const packId = requiredString(pack, 'pack', 1, 200);
    const build = this.resolvePack(packId);
    const saveTarget = resolveSavePath(options.savePath);
    if (
      options.includeForegroundNote !== undefined &&
      options.includeForegroundNote !== null &&
      typeof options.includeForegroundNote !== 'boolean'
    ) {
      throw new VpmError('include_foreground_note 必须是布尔值');
    }
    const includeForegroundNote = options.includeForegroundNote === true;
    const manifest = build.manifest;
    const evidence = this.vpmStore.listRecords('vpm_evidence', {
      pack: manifest.pack,
      offset: 0,
      limit: 1_000_000
    }).items;
    const issues = this.vpmStore.listRecords('vpm_issues', {
      pack: manifest.pack,
      offset: 0,
      limit: 1_000_000
    }).items;

    const referencedArtifacts = new Set<string>();
    for (const record of [...evidence, ...issues]) {
      const ids = asRecord(record.data).artifact_ids;
      if (Array.isArray(ids)) {
        for (const id of ids) if (typeof id === 'string' && id) referencedArtifacts.add(id);
      }
    }
    const entries: ZipEntry[] = [];
    const imageEntries: Array<{ artifactId: string; file: string }> = [];
    const missing: Array<Record<string, unknown>> = [];
    for (const artifactId of Array.from(referencedArtifacts).sort()) {
      try {
        const file = this.artifactFile(artifactId);
        const ext = file.mimeType === 'image/png' ? 'png' : 'jpg';
        const entryName = `images/${artifactId}.${ext}`;
        entries.push({ name: entryName, data: file.buffer });
        imageEntries.push({ artifactId, file: entryName });
      } catch (error) {
        missing.push({
          artifact_id: artifactId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    const sourceSegments = this.absoluteTranscriptSegments(build);
    const transcriptText = this.renderTranscriptText(build, sourceSegments);
    const segmentRefs: VpmSegmentRef[] = sourceSegments.map((segment) => ({
      index: segment.index,
      id: segment.id,
      segment_id: segment.segment_id,
      start: segment.start,
      end: segment.end
    }));
    const exportedAt = new Date(this.nowSeconds() * 1000).toISOString();
    const frames = this.alignmentFrames(build);
    const frameSetId = computeFrameSetId(frames);
    const alignmentInput = this.alignmentInput(build, frames);
    const timeline = buildTimelineAlignment(alignmentInput);
    const visualOutline = buildVisualOutline(alignmentInput);
    const ocr = this.ocrCapabilityStatus();
    const baseLimitations = this.adjustOcrLimitations(manifest.limitations, ocr);
    const ocrLimitation = ocr.available
      ? `OCR 可用（本地 ${ocr.provider} · ${ocr.engine}）：本审阅包不附带 OCR 文本，需要时请在原 pack 上调用 ocr_frame，并仍以原图为最终依据。`
      : 'OCR 未配置：本包不包含 OCR 结果。';
    const limitations = [
      ...baseLimitations,
      '审阅包不包含原视频（StudyDesk 不持有原视频文件）；导出成功不代表内容已被阅读或核实。',
      ocrLimitation,
      includeForegroundNote && manifest.foreground_note
        ? '本审阅包按调用方显式要求（include_foreground_note=true）包含用户私密随堂笔记 foreground_note 原文，请勿公开分享。'
        : '审阅包默认不包含用户私密随堂笔记（foreground_note）；仅包含转写、采样帧、证据与问题记录。'
    ];
    const manifestEntry = {
      schema: 'studydesk-review-bundle-v1',
      exported_at: exportedAt,
      pack: manifest.pack,
      frame_set_id: frameSetId,
      foreground_note_included: includeForegroundNote && Boolean(manifest.foreground_note),
      manifest: this.buildExportManifest(
        { ...manifest, limitations: baseLimitations },
        includeForegroundNote,
        { frame_set_id: frameSetId, ocr }
      ),
      missing,
      limitations,
      counts: { evidence: evidence.length, issues: issues.length, images: imageEntries.length }
    };
    const files: Record<string, string> = {};
    const push = (name: string, data: Buffer | string): void => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      entries.push({ name, data: buffer });
      files[name] = sha256Hex(buffer);
    };
    push(
      'index.html',
      this.buildIndexHtml(build, evidence, issues, imageEntries, missing, limitations)
    );
    push('manifest.json', `${JSON.stringify(manifestEntry, null, 2)}\n`);
    push(
      'transcript.json',
      `${JSON.stringify(
        {
          pack: manifest.pack,
          transcript_version: build.transcript_version,
          transcript_status: build.transcript_status,
          transcript_note: build.transcript_note,
          total: sourceSegments.length,
          segments: sourceSegments.map((segment) => ({
            segment_id: segment.segment_id,
            start: segment.start,
            end: segment.end,
            text: segment.text,
            timing: segment.timing,
            timebase: segment.timebase,
            ...(segment.timebase_estimated ? { timebase_estimated: true } : {}),
            ...(segment.time_estimated ? { time_estimated: true } : {})
          })),
          segment_refs: segmentRefs
        },
        null,
        2
      )}\n`
    );
    push('transcript.txt', transcriptText);
    push(
      'scenes.json',
      `${JSON.stringify(
        {
          pack: manifest.pack,
          scenes: build.scenes,
          note: '采样帧与最近邻覆盖分区，不是语义章节；track/frame_origin 区分手动框选与自动蒸馏'
        },
        null,
        2
      )}\n`
    );
    push('timeline.json', `${JSON.stringify(timeline, null, 2)}\n`);
    push('visual_outline.json', `${JSON.stringify(visualOutline, null, 2)}\n`);
    push(
      'evidence.json',
      `${JSON.stringify({ items: evidence, total: evidence.length }, null, 2)}\n`
    );
    push('issues.json', `${JSON.stringify({ items: issues, total: issues.length }, null, 2)}\n`);
    push('checksums.json', `${JSON.stringify({ algorithm: 'sha256', files }, null, 2)}\n`);

    const zipBuffer = createZip(entries, new Date(this.nowSeconds() * 1000));
    const id = randomId('exp');
    const filename = `studydesk-review-${manifest.pack.slice(0, 8)}-${id.slice(-6)}.zip`;
    const dir = path.join(this.exportRoot, 'review-bundles');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, zipBuffer);
    const sha = sha256Hex(zipBuffer);
    this.vpmStore.insertExport({
      id,
      pack: manifest.pack,
      filename,
      filePath,
      size: zipBuffer.length,
      sha256: sha,
      created: this.nowSeconds(),
      missing,
      limitations
    });
    const descriptor: Record<string, unknown> = {
      id,
      pack: manifest.pack,
      frame_set_id: frameSetId,
      filename,
      size: zipBuffer.length,
      sha256: sha,
      url: `${this.base()}/api/exports/${id}`,
      missing,
      limitations,
      foreground_note_included: includeForegroundNote && Boolean(manifest.foreground_note)
    };
    if (saveTarget) {
      descriptor.saved = writeSavedBundle(saveTarget, zipBuffer);
    }
    return descriptor;
  }

  exportZip(id: string): { buffer: Buffer; filename: string } {
    const row = this.vpmStore.getExport(id);
    if (!row) throw new VpmError(`export 不存在：${id}`, 404, 'export_not_found');
    try {
      return { buffer: fs.readFileSync(row.filePath), filename: row.filename };
    } catch {
      throw new VpmError(`export 文件缺失：${id}`, 404, 'export_file_missing');
    }
  }

  artifactFile(id: string): { buffer: Buffer; mimeType: string; filename: string } {
    const row = this.vpmStore.getArtifact(id);
    if (!row) throw new VpmError(`artifact 不存在：${id}`, 404, 'artifact_not_found');
    const card = this.store.readCardWithMeta(row.cardId);
    if (!card) throw new VpmError(`artifact 对应的卡片不存在：${row.cardId}`, 404, 'card_missing');
    const sourceBuffer = this.readCardImage(card);
    let rendered: RenderedImage;
    if (row.kind === 'region') {
      const info = row.region ?? {};
      const rawRegion = asRecord(info.region);
      const region: NormalizedRegion = {
        x: Number(rawRegion.x),
        y: Number(rawRegion.y),
        width: Number(rawRegion.width),
        height: Number(rawRegion.height)
      };
      if (
        ![region.x, region.y, region.width, region.height].every((value) => Number.isFinite(value))
      ) {
        throw new VpmError(`artifact 裁切区域损坏：${id}`, 500, 'artifact_corrupt');
      }
      const maxWidth =
        typeof info.requested_max_width === 'number' ? info.requested_max_width : 1920;
      rendered = this.imageProcessor.renderRegion(sourceBuffer, region, maxWidth);
    } else {
      rendered = this.imageProcessor.renderFrame(sourceBuffer, row.width);
    }
    if (sha256Hex(rendered.buffer) !== row.sha256) {
      throw new VpmError(
        `artifact 的原始图片已不可重现：${id}，请重新请求采样帧`,
        409,
        'artifact_changed'
      );
    }
    return {
      buffer: rendered.buffer,
      mimeType: row.mimeType,
      filename: `${row.id}.${row.mimeType === 'image/png' ? 'png' : 'jpg'}`
    };
  }

  getPackFrameBinary(
    pack: string,
    t: number,
    width: number | null,
    cardId?: string | null,
    sceneIndex?: number | null
  ): { buffer: Buffer; mimeType: string; width: number; height: number } {
    const result = this.getFrameAt({
      pack,
      t,
      resolution: width === null ? 1280 : width,
      ...(cardId ? { card_id: cardId } : {}),
      ...(typeof sceneIndex === 'number' ? { scene_index: sceneIndex } : {})
    });
    return {
      buffer: result.image.buffer,
      mimeType: result.image.mimeType,
      width: result.image.width,
      height: result.image.height
    };
  }

  transcriptText(pack?: unknown): string {
    const build = this.resolvePack(pack);
    return this.renderTranscriptText(build, this.absoluteTranscriptSegments(build));
  }

  getFrameFeedback(params: Record<string, unknown>): Record<string, unknown> {
    const feedback = this.demoNotice ? undefined : this.frameFeedback;
    if (!feedback || !feedback.enabled) {
      return {
        ok: true,
        enabled: false,
        total: 0,
        items: [],
        hint: '需在 StudyDesk「设置 → 本机有用帧样本库 → 收集有用帧样本」开启后重试'
      };
    }
    const build = this.resolvePack(requiredString(params.pack, 'pack', 1, 128));
    const taskIds = Array.from(
      new Set(
        build.cards
          .map((card) => card.taskId)
          .filter((taskId): taskId is string => typeof taskId === 'string' && taskId.trim() !== '')
      )
    );
    const result = feedback.getPackFeedback(
      build.cards.map((card) => card.id),
      taskIds
    );
    return {
      ok: true,
      enabled: true,
      pack: build.manifest.pack,
      ...result
    };
  }

  markFrameFeedback(params: Record<string, unknown>): Record<string, unknown> {
    const rawItems = Array.isArray(params.items) ? params.items : [];
    const feedback = this.demoNotice ? undefined : this.frameFeedback;
    if (!feedback || !feedback.enabled) {
      return {
        ok: true,
        enabled: false,
        recorded: 0,
        skippedDisabled: rawItems.length,
        results: []
      };
    }
    if (!Array.isArray(params.items)) {
      throw new VpmError('items 必须是数组', 400, 'invalid_params');
    }
    if (params.items.length > 200) {
      throw new VpmError('单次最多标记 200 帧，请分批调用', 400, 'invalid_params');
    }
    const build = this.resolvePack(requiredString(params.pack, 'pack', 1, 128));
    const packId = build.manifest.pack;
    const visualCards = build.cards.filter(isVisualCard);
    const results: Array<Record<string, unknown>> = [];
    const changedCardIds: string[] = [];
    const changedTaskIds = new Set<string>();
    let recorded = 0;
    let preservedHuman = 0;
    let notFound = 0;
    let skipped = 0;
    const markSkipped = (index: number, cardId: string | null, error: string) => {
      skipped += 1;
      results.push({ index, card_id: cardId, outcome: 'skipped', error });
    };
    for (const [index, rawItem] of params.items.entries()) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        markSkipped(index, null, '条目必须是对象');
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const verdict = item.verdict;
      if (verdict !== 'unnecessary' && verdict !== 'useful') {
        markSkipped(index, null, "verdict 必须是 'unnecessary' 或 'useful'");
        continue;
      }
      let agentReason: FrameFeedbackReason | undefined;
      if (item.reason !== undefined && item.reason !== null) {
        if (!isFrameFeedbackReason(item.reason)) {
          markSkipped(index, null, 'reason 不在允许的枚举白名单内');
          continue;
        }
        agentReason = item.reason;
      }
      const cardIdRaw =
        typeof item.card_id === 'string' && item.card_id.trim() ? item.card_id.trim() : '';
      const hasSceneIndex =
        item.scene_index !== undefined &&
        item.scene_index !== null &&
        Number.isInteger(item.scene_index) &&
        (item.scene_index as number) >= 0;
      const hasTime =
        item.t !== undefined &&
        item.t !== null &&
        typeof item.t === 'number' &&
        Number.isFinite(item.t) &&
        item.t >= 0;
      let duplicateOf: string | null = null;
      if (item.duplicate_of !== undefined && item.duplicate_of !== null) {
        if (typeof item.duplicate_of !== 'string') {
          markSkipped(index, null, 'duplicate_of 必须是同 pack 内的代表帧 card_id');
          continue;
        }
        const candidate = item.duplicate_of.trim();
        if (
          candidate.length === 0 ||
          candidate.length > FRAME_FEEDBACK_DUPLICATE_OF_MAX_LENGTH ||
          !build.cards.some((entry) => entry.id === candidate && isVisualCard(entry))
        ) {
          markSkipped(
            index,
            null,
            'duplicate_of 不在当前 pack 内、长度非法，或不是视觉采样帧'
          );
          continue;
        }
        duplicateOf = candidate;
      }
      let card: CardWithMeta | undefined;
      if (cardIdRaw) {
        card = build.cards.find((entry) => entry.id === cardIdRaw);
      } else if (hasSceneIndex) {
        const scene = build.scenes[item.scene_index as number];
        if (scene) card = build.cards.find((entry) => entry.id === scene.card_id);
      } else if (hasTime) {
        const selection = selectNearestFrame(
          visualCards.map((entry) => ({
            cardId: entry.id,
            sampledT: entry.anchorSeconds,
            card: entry
          })),
          item.t as number
        );
        if (selection && selection.deltaS <= 2 + 1e-6) card = selection.frame.card;
      }
      if (!card) {
        notFound += 1;
        results.push({
          index,
          card_id: cardIdRaw || null,
          outcome: 'not_found',
          error: '未在 pack 内匹配到对应采样帧（t 容差 ≤ 2s）'
        });
        continue;
      }
      if (duplicateOf === card.id) {
        markSkipped(index, card.id, 'duplicate_of 不能指向自身 card_id');
        continue;
      }
      const kind = verdict === 'unnecessary' ? 'agent_unnecessary' : 'agent_useful';
      const outcome = feedback.recordAgentLabel(kind, () => {
        const safePath = this.store.resolveSafeExistingAssetPath(card.image);
        if (!safePath) return null;
        return {
          card: { ...card, image: card.image },
          task: card.taskId ? this.getTask?.(card.taskId) : undefined,
          imagePath: () => safePath,
          agentReason: agentReason ?? null,
          duplicateOf
        };
      });
      if (outcome === 'recorded') {
        recorded += 1;
        changedCardIds.push(card.id);
        if (typeof card.taskId === 'string' && card.taskId.trim()) {
          changedTaskIds.add(card.taskId.trim());
        }
        results.push({
          index,
          card_id: card.id,
          outcome: 'recorded',
          label_kind: kind,
          label: verdict === 'unnecessary' ? 0 : 1,
          ...(agentReason ? { agentReason } : {}),
          ...(duplicateOf ? { duplicate_of: duplicateOf } : {})
        });
      } else if (outcome === 'preserved_human_label') {
        preservedHuman += 1;
        results.push({
          index,
          card_id: card.id,
          outcome: 'preserved_human_label',
          label_kind: feedback.getLabelKind(card.id)
        });
      } else {
        markSkipped(index, card.id, '样本不可采集（归档、纯音频、图片缺失或读取失败）');
      }
    }
    if (recorded > 0) {
      try {
        this.onFrameFeedbackChanged?.({
          taskIds: Array.from(changedTaskIds),
          cardIds: changedCardIds,
          recorded
        });
      } catch {
        // Notification listeners must never break MCP mark_frame_feedback responses.
      }
    }
    return {
      ok: true,
      pack: packId,
      enabled: true,
      recorded,
      preservedHuman,
      notFound,
      skipped,
      results
    };
  }

  async rpc(method: string, rawParams: unknown): Promise<unknown> {
    const params = asRecord(rawParams);
    switch (method) {
      case 'list_packs':
        return this.listPackSummaries();
      case 'get_manifest':
        return this.getManifest(params.pack);
      case 'list_scenes':
        return this.listScenes(
          params.pack,
          params.offset !== undefined || params.limit !== undefined
            ? { offset: params.offset, limit: params.limit }
            : undefined
        );
      case 'get_transcript':
        return this.getTranscript(params);
      case 'get_frame_at': {
        const result = this.getFrameAt(params);
        return {
          meta: result.meta,
          image: {
            mimeType: result.image.mimeType,
            dataBase64: result.image.buffer.toString('base64')
          }
        };
      }
      case 'get_frames': {
        const result = this.getFrames(params);
        return {
          meta: result.meta,
          images: result.images.map((image) => ({
            mimeType: image.mimeType,
            dataBase64: image.buffer.toString('base64')
          }))
        };
      }
      case 'get_frame_region': {
        const result = this.getFrameRegion(params);
        return {
          meta: result.meta,
          image: {
            mimeType: result.image.mimeType,
            dataBase64: result.image.buffer.toString('base64')
          }
        };
      }
      case 'ocr_frame':
        return this.ocrFrame(params);
      case 'get_alignment':
        return this.getAlignment(params.pack, {
          frame_set_id: params.frame_set_id ?? params.expected_frame_set_id
        });
      case 'record_evidence':
        return this.recordEvidence(params);
      case 'list_evidence':
        return this.listEvidence(params);
      case 'report_issue':
        return this.reportIssue(params);
      case 'list_issues':
        return this.listIssues(params);
      case 'update_issue':
        return this.updateIssue(params);
      case 'export_review_bundle':
        return this.createReviewBundle(params.pack, {
          savePath: params.save_path,
          includeForegroundNote: params.include_foreground_note
        });
      case 'mark_frame_feedback':
        return this.markFrameFeedback(params);
      case 'get_frame_feedback':
        return this.getFrameFeedback(params);
      default:
        throw new VpmError(
          `不提供工具 ${method}：本服务不提供 prepare_video / prepare_videos / get_job / get_queue / cancel_job / list_jobs / analyze_pages / list_videos（VPM 备料平面不在 StudyDesk 内）。`,
          404,
          'tool_not_available'
        );
    }
  }
}

export function parseFrameQueryWidth(value: string | null): number | null {
  return parseQueryWidth(value);
}

export { formatMmss };
