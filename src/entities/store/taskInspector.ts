import type { FrameFeedbackStore } from '../feedback/frameFeedbackStore';
import fs from 'node:fs';
import path from 'node:path';
import type { TaskStore } from '../../core/taskStore';
import type { CardRecord } from '../card/model';
import { formatAnchor } from '../card/time';
import { resolveVaultHostedVideoPath } from '../notes/vaultVideoStorage';
import type { TranscriptSegment } from '../transcript/segment';
import { resolveTranscriptTimeFrame, round3, transcriptSegmentStartSeconds } from '../vpm/pack';
import type {
  DeleteTaskFrameResult,
  TaskForegroundNote,
  TaskFramePreview,
  TaskFrameThumb,
  TaskMaterialSnapshot,
  TaskTranscriptLine
} from '../../shared/taskInspector';
import type { DistillTask, DistillTaskKind, VideoStorageMode } from '../../shared/tasks';
import {
  buildUnifiedTaskSummary,
  formatTaskDurationLabel,
  type UnifiedTaskSummary,
  type UnifiedTaskSummaryStats
} from '../../shared/taskSummary';
import { canonicalizeLessonUrl, isSameLessonUrl } from '../../shared/url';
import { buildWebSourceJumpUrl, redactUrlForLog } from '../../shared/webSourceJump';
import type { CardWithMeta, StudyStore } from './studyStore';

/**
 * `StudyStore` methods the inspector consumes. `findCardReferences` and
 * `readCardWithMeta` are optional so lightweight test doubles still work while
 * a real `StudyStore` can be passed directly.
 */
export type TaskInspectorStudyStore = Pick<
  StudyStore,
  'listDay' | 'deleteCard' | 'getLessonNote' | 'resolveAsset' | 'readUserFrameValues'
> &
  Partial<
    Pick<
      StudyStore,
      'findCardReferences' | 'readCardWithMeta' | 'listAllWithMeta'
    >
  >;

export type TaskInspectorTaskStore = Pick<TaskStore, 'getTask' | 'updateTask' | 'listAudioChunks'> &
  Partial<
    Pick<
      TaskStore,
      'listTasks' | 'deleteAudioChunksByCardId' | 'refreshTaskAudioStats' | 'runInTransaction'
    >
  >;

export interface TaskInspectorDeps {
  store: TaskInspectorStudyStore;
  tasks: TaskInspectorTaskStore;
  frameFeedback?: FrameFeedbackStore;
  /** Converts a store-relative asset path (e.g. `assets/2026-12-25/c1.jpg`) into a display URL. */
  resolveAssetUrl: (imageRelPath: string) => string;
  /** Optional Vault root used to verify hosted local-video availability. */
  vaultRoot?: string;
  /** Defaults to `fs.existsSync`. */
  fileExists?: (absPath: string) => boolean;
}

/** Card fields that exist on some records but are not part of the frozen `CardRecord` type. */
type InspectorCard = CardRecord & {
  captureMode?: string;
  transcriptSegments?: unknown;
  audioDurationSeconds?: number | null;
  audioWindowStart?: number | null;
  durationSeconds?: number | null;
  transcriptSource?: string | null;
};

const FOREGROUND_NOTE_PREVIEW_LIMIT = 20_000;
const DEFAULT_MAX_FRAMES = 2_000;
const DEFAULT_MAX_TRANSCRIPTS = 1_000;
const DEFAULT_MAX_THUMBS_PER_TASK = 6;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normalizedLabel(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function compareCardsChronologically(a: CardRecord, b: CardRecord): number {
  const anchorA = Number.isFinite(a.anchorSeconds) ? a.anchorSeconds : Number.POSITIVE_INFINITY;
  const anchorB = Number.isFinite(b.anchorSeconds) ? b.anchorSeconds : Number.POSITIVE_INFINITY;
  if (anchorA !== anchorB) return anchorA - anchorB;
  const created = String(a.created ?? '').localeCompare(String(b.created ?? ''));
  return created !== 0 ? created : String(a.id ?? '').localeCompare(String(b.id ?? ''));
}

function preferTrackForKind(cards: CardRecord[], kind: DistillTaskKind): CardRecord[] {
  if (cards.length === 0) return [];
  const isExtensionAudioCard = (card: CardRecord): boolean =>
    card.source === 'extension' && typeof card.audio === 'string' && card.audio.trim().length > 0;
  if (kind === 'manual_notes') {
    const manual = cards.filter((card) => card.track !== 'distill');
    const base = manual.length > 0 ? manual : cards;
    const audioCompanions = cards.filter(
      (card) => isExtensionAudioCard(card) && !base.some((entry) => entry.id === card.id)
    );
    return audioCompanions.length > 0 ? [...base, ...audioCompanions] : base;
  }
  const distill = cards.filter((card) => card.track === 'distill');
  const base = distill.length > 0 ? distill : cards;
  // Historical extension sync recordings were stored on the manual track
  // while their visual frames lived on the distill track. Never drop an
  // unowned extension audio card merely because another track won the
  // preference vote (RCA: drawer could no longer see the recording).
  const audioCompanions = cards.filter(
    (card) => isExtensionAudioCard(card) && !base.some((entry) => entry.id === card.id)
  );
  return audioCompanions.length > 0 ? [...base, ...audioCompanions] : base;
}

function cardMatchesTaskText(task: DistillTask, card: CardRecord): boolean {
  // Without a task URL we can only trust cards that also have no course URL;
  // matching a URL-bearing card by course name risks leaking another lesson.
  if (canonicalizeLessonUrl(card.courseUrl)) return false;
  const cardLabel = normalizedLabel(card.course);
  if (!cardLabel) return false;
  // P0-5: URL-less ownership must be an exact (case-insensitive, trimmed)
  // label match — substring matching lets "Calculus / Limits" claim an
  // unowned "Calculus Integrals" card on the same day.
  const taskLabels = [task.lesson, task.title]
    .map((value) => normalizedLabel(value))
    .filter((value) => value.length > 0);
  return taskLabels.some((label) => label === cardLabel);
}

type DistillTaskWithCardIds = DistillTask & { cardIds?: unknown };

function explicitTaskCardIds(task: DistillTask): Set<string> {
  const raw = (task as DistillTaskWithCardIds).cardIds;
  const ids = new Set<string>();
  if (!Array.isArray(raw)) return ids;
  for (const value of raw) {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim());
  }
  return ids;
}

function hasExplicitCardOwnership(task: DistillTask, card: CardRecord): boolean {
  const taskId = typeof task.id === 'string' ? task.id.trim() : '';
  const cardTaskId = typeof card.taskId === 'string' ? card.taskId.trim() : '';
  if (taskId && cardTaskId && cardTaskId === taskId) return true;
  // Astra R1 B1: explicit task.cardIds membership must NEVER override a
  // foreign non-empty card.taskId owned by another task.
  if (cardTaskId && taskId && cardTaskId !== taskId) return false;
  const cardId = typeof card.id === 'string' ? card.id.trim() : '';
  return Boolean(cardId) && explicitTaskCardIds(task).has(cardId);
}

/**
 * Resolves the cards that belong to one distill task, strictly isolating
 * lessons captured on the same study day:
 *  - cards explicitly owned by the task (`card.taskId === task.id`, or unowned
 *    cards listed in `task.cardIds`) win; cards with a foreign `card.taskId`
 *    are NEVER claimed even if stale `task.cardIds` listed them (Astra R1 B1);
 *  - when the task has a lesson URL, only task-owned cards or unowned cards
 *    with the same canonical lesson URL match — URL-less cards are never swept;
 *  - when the task has no URL, only task-owned cards or unowned URL-less cards
 *    whose label is an EXACT match to the task's lesson/title match; ambiguous
 *    sibling-lesson cards stay out of thumbnails, the drawer and deletion.
 */
function readCardSidecarSessionId(
  store: Pick<TaskInspectorStudyStore, 'resolveAsset'> | undefined,
  card: CardRecord
): string {
  if (!store || typeof store.resolveAsset !== 'function') return '';
  const audioRel = typeof card.audio === 'string' ? card.audio.trim() : '';
  if (!audioRel) return '';
  const candidates = [audioRel];
  if (audioRel.toLowerCase().endsWith('.wav')) {
    // Astra R4 B1: strip `-asr` before checking original sidecars (matching service.ts).
    const stem = audioRel.slice(0, -4).replace(/-asr$/i, '');
    candidates.push(`${stem}.webm`, `${stem}.ogg`, `${stem}.m4a`, `${stem}.mp3`, `${stem}.mp4`);
  }
  for (const rel of candidates) {
    try {
      const metaPath = `${store.resolveAsset(rel)}.meta.json`;
      if (!fs.existsSync(metaPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { sessionId?: unknown };
      if (typeof parsed?.sessionId === 'string' && parsed.sessionId.trim()) {
        return parsed.sessionId.trim();
      }
    } catch {
      // best-effort sidecar lookup
    }
  }
  return '';
}

function sidecarSessionConflictsWithTask(
  store: Pick<TaskInspectorStudyStore, 'resolveAsset'> | undefined,
  task: DistillTask,
  card: CardRecord
): boolean {
  const sidecarSession = readCardSidecarSessionId(store, card);
  if (!sidecarSession) return false;
  const taskSession = typeof task.sessionId === 'string' ? task.sessionId.trim() : '';
  if (!taskSession) return true;
  return sidecarSession !== taskSession;
}

export function resolveTaskCards(
  task: DistillTask,
  dayCards: CardRecord[],
  store?: Pick<TaskInspectorStudyStore, 'resolveAsset'>
): CardRecord[] {
  if (!task || !Array.isArray(dayCards) || dayCards.length === 0) return [];
  const taskId = typeof task.id === 'string' ? task.id.trim() : '';
  const explicitCardIds = explicitTaskCardIds(task);
  const owned = dayCards.filter((card) => {
    const cardTaskId = typeof card.taskId === 'string' ? card.taskId.trim() : '';
    if (cardTaskId && taskId && cardTaskId !== taskId) return false;
    // Astra R3 B1: never let stale task.cardIds or even a polluted taskId
    // bypass an explicit audio sidecar sessionId conflict.
    if (sidecarSessionConflictsWithTask(store, task, card)) return false;
    if (taskId && cardTaskId && cardTaskId === taskId) return true;
    return explicitCardIds.has(card.id);
  });
  const unowned = dayCards.filter((card) => {
    if (card.taskId || explicitCardIds.has(card.id)) return false;
    // Astra R2 B1: an unowned card whose audio sidecar explicitly belongs to
    // another session (for example, round B before B promotes) must never be
    // claimed into task A.
    if (sidecarSessionConflictsWithTask(store, task, card)) return false;
    return true;
  });
  const taskUrl = canonicalizeLessonUrl(task.sourceUrl);
  const matchedUnowned = taskUrl
    ? unowned.filter(
        (card) =>
          Boolean(card.courseUrl && card.courseUrl.trim()) &&
          isSameLessonUrl(card.courseUrl, task.sourceUrl)
      )
    : unowned.filter((card) => cardMatchesTaskText(task, card));
  // Explicit task ownership always wins (never dropped by track-family
  // preference); unowned matches still honour manual/distill preference.
  const preferred = preferTrackForKind(matchedUnowned, task.kind);
  return [...owned, ...preferred].sort(compareCardsChronologically);
}

function taskMatchesCard(task: DistillTask, card: CardRecord, dayCards: CardRecord[]): boolean {
  if (hasExplicitCardOwnership(task, card)) return true;
  return resolveTaskCards(task, dayCards).some((candidate) => candidate.id === card.id);
}

function listAllTasks(deps: TaskInspectorDeps): { tasks: DistillTask[] | null; error?: string } {
  const taskStore = deps.tasks as TaskInspectorTaskStore & { list?: () => DistillTask[] };
  try {
    if (typeof taskStore.listTasks === 'function') return { tasks: taskStore.listTasks() };
    if (typeof taskStore.list === 'function') return { tasks: taskStore.list() };
    return { tasks: null, error: '任务存储不支持枚举任务，无法确认画面唯一归属' };
  } catch (error) {
    return { tasks: null, error: `读取同一天任务失败：${errorMessage(error)}` };
  }
}

/** Formats seconds for humans: 813.876 → `13:34`, 3661 → `1:01:01`, 0/null → `''`. */
export function formatDurationHuman(seconds: number | null | undefined): string {
  return formatTaskDurationLabel(seconds);
}

function formatTimeLabel(seconds: number | null): string {
  if (seconds === null) return '时间未知';
  return formatDurationHuman(seconds) || '0:00';
}

function anchorSecondsOf(card: CardRecord): number | null {
  if (typeof card.anchorSeconds !== 'number' || !Number.isFinite(card.anchorSeconds)) return null;
  return Math.max(0, Math.floor(card.anchorSeconds));
}

function anchorLabelOf(card: CardRecord, anchorSeconds: number | null): string {
  const label = typeof card.anchor === 'string' ? card.anchor.trim() : '';
  if (label) return label;
  return anchorSeconds === null ? '时间未知' : formatAnchor(anchorSeconds);
}

function compareFramesChronologically(
  a: { anchorSeconds: number | null; createdAt: string; cardId: string },
  b: { anchorSeconds: number | null; createdAt: string; cardId: string }
): number {
  if (a.anchorSeconds === null && b.anchorSeconds !== null) return 1;
  if (a.anchorSeconds !== null && b.anchorSeconds === null) return -1;
  if (a.anchorSeconds !== null && b.anchorSeconds !== null && a.anchorSeconds !== b.anchorSeconds) {
    return a.anchorSeconds - b.anchorSeconds;
  }
  const created = a.createdAt.localeCompare(b.createdAt);
  return created !== 0 ? created : a.cardId.localeCompare(b.cardId);
}

function isVisualCard(card: CardRecord): boolean {
  if (card.audioOnly === true) return false;
  if (card.hasImage === false) return false;
  return typeof card.image === 'string' && card.image.trim().length > 0;
}

export function cardHasAudio(card: CardRecord): boolean {
  return typeof card.audio === 'string' && card.audio.trim().length > 0;
}

export function cardHasTranscript(card: CardRecord): boolean {
  return transcriptEntriesFor(card).length > 0;
}

export function taskHasAnyAudio(task: DistillTask): boolean {
  return (
    task.hasAudio === true ||
    (typeof task.audioRecordedSeconds === 'number' && task.audioRecordedSeconds > 0) ||
    clampCount(task.audioChunkCount) > 0 ||
    clampCount(task.pendingAudioChunks) > 0 ||
    clampCount(task.failedAudioChunks) > 0 ||
    parseAudioSecondsFromText(task.coverageNote ?? '') > 0 ||
    parseAudioSecondsFromText(task.progressLabel ?? '') > 0
  );
}

/** Clean, human-facing capture labels (never raw captureSource tokens). */
function frameSourceLabel(card: InspectorCard): string {
  const captureSource = (card.captureSource ?? '').toLowerCase();
  const captureMode = (card.captureMode ?? '').toLowerCase();
  const note = card.note ?? '';

  if (card.audioOnly === true || captureSource === 'audio-companion') return '录音';
  if (card.source === 'extension') return 'Chrome 扩展';
  if (captureSource.includes('extension') || captureSource.includes('chrome')) return 'Chrome 扩展';
  if (captureSource.includes('local') || note.includes('本地视频')) return '本地拆分';
  if (
    captureSource === 'viewport' ||
    captureSource.includes('viewport') ||
    captureSource.includes('full-page') ||
    note.includes('页面视口') ||
    note.includes('整页')
  ) {
    return '整页截图';
  }
  if (
    captureSource === 'manual-crop' ||
    captureSource.includes('manual') ||
    captureSource.includes('crop')
  ) {
    return '手动框选';
  }
  if (
    captureSource.includes('heartbeat') ||
    captureSource.includes('interval') ||
    captureMode === 'interval' ||
    captureMode === 'hybrid' ||
    note.includes('心跳') ||
    note.includes('定时') ||
    note.includes('采样')
  ) {
    return '定时补帧';
  }
  if (
    captureSource.includes('scene') ||
    captureMode === 'scene' ||
    note.includes('画面跳变') ||
    note.includes('画面变化')
  ) {
    return '画面跳变';
  }
  if (card.track === 'distill') return '画面跳变';
  return '手动框选';
}

const AUDIO_SECONDS_PATTERNS: RegExp[] = [
  /已录制\s*\d+\s*段音频\s*[（(]\s*(\d+(?:\.\d+)?)\s*s/i,
  /已录制\s*(\d+(?:\.\d+)?)\s*s/i,
  /音轨真实时长\s*(\d+(?:\.\d+)?)\s*s/i,
  /(?:音频|录音)[^0-9\n]{0,10}(\d+(?:\.\d+)?)\s*s/i
];

function parseAudioSecondsFromText(text: string): number {
  if (!text) return 0;
  for (const pattern of AUDIO_SECONDS_PATTERNS) {
    const match = pattern.exec(text);
    const raw = match?.[1];
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.round(value * 10) / 10;
  }
  return 0;
}

/**
 * Computes recorded audio duration from the most trustworthy source available:
 * per-card audio metadata (when `readCardWithMeta` enriched the cards), then
 * coverage/progress notes (legacy `已录制 400.0s` tasks), then the video
 * duration as a last resort when audio was clearly recorded.
 */
export function parseRecordedAudioSeconds(
  task: DistillTask,
  audioChunkCount: number,
  cards: CardRecord[]
): number {
  const structured = task.audioRecordedSeconds;
  if (typeof structured === 'number' && Number.isFinite(structured) && structured > 0) {
    return Math.round(structured * 10) / 10;
  }
  let fromCards = 0;
  let hasCardAudio = false;
  for (const card of cards) {
    if (typeof card.audio === 'string' && card.audio.trim().length > 0) hasCardAudio = true;
    const duration = (card as InspectorCard).audioDurationSeconds;
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      fromCards += duration;
    }
  }
  if (fromCards > 0) return Math.round(fromCards * 10) / 10;

  const fromCoverage = parseAudioSecondsFromText(task.coverageNote ?? '');
  if (fromCoverage > 0) return fromCoverage;

  const fromProgress = parseAudioSecondsFromText(task.progressLabel ?? '');
  if (fromProgress > 0) return fromProgress;

  const chunkCount = Math.max(
    clampCount(audioChunkCount),
    clampCount(task.audioChunkCount ?? undefined)
  );
  const hasRecordedAudio = chunkCount > 0 || hasCardAudio;
  // An existing audio reference with no duration metadata is honestly unknown.
  // Only legacy chunk-only tasks retain the old coarse video-duration fallback.
  if (
    !hasCardAudio &&
    hasRecordedAudio &&
    typeof task.durationSeconds === 'number' &&
    Number.isFinite(task.durationSeconds) &&
    task.durationSeconds > 0
  ) {
    return Math.round(task.durationSeconds * 10) / 10;
  }
  return 0;
}

export interface SummaryStats {
  frameCount: number;
  transcriptCount: number;
  audioRecordedSeconds: number;
  pendingAudioChunks: number;
  failedAudioChunks: number;
  hasForegroundNote: boolean;
  /** True when real audio exists even if its recorded duration is unknown. */
  hasAudio?: boolean;
}

/**
 * Turns raw task telemetry into neutral Chinese copy via the shared single
 * source of truth (`src/shared/taskSummary.ts`). The original coverage note /
 * packId / asrProvider are preserved only in `technicalDetail`.
 */
export function formatTaskHumanSummary(task: DistillTask, stats: SummaryStats): UnifiedTaskSummary {
  return buildUnifiedTaskSummary({
    task,
    frameCount: stats.frameCount,
    transcriptCount: stats.transcriptCount,
    audioRecordedSeconds: stats.audioRecordedSeconds,
    pendingAudioChunks: stats.pendingAudioChunks,
    failedAudioChunks: stats.failedAudioChunks,
    hasForegroundNote: stats.hasForegroundNote,
    hasAudio: stats.hasAudio
  });
}

function normalizeVideoStorageMode(value: VideoStorageMode | undefined): VideoStorageMode {
  return value === 'vault-move' || value === 'vault-copy' ? value : 'external';
}

function safeBasenameFromPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const segments = value
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0);
  const base = segments[segments.length - 1] ?? '';
  if (!base || base === '.' || base === '..') return null;
  return base;
}

function safeWebDisplayName(sourceUrl: string): string | null {
  const trimmed = typeof sourceUrl === 'string' ? sourceUrl.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const redacted = redactUrlForLog(trimmed);
  if (!redacted || redacted === '[invalid-url]') return null;
  return redacted.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '') || null;
}

function sourceDisplayNameForTask(task: DistillTask): string | null {
  if (task.kind === 'local_video') {
    return (
      safeBasenameFromPath(task.sourceOriginalPath) ??
      safeBasenameFromPath(task.vaultVideoRelPath) ??
      safeBasenameFromPath(task.localPath)
    );
  }
  return safeWebDisplayName(task.sourceUrl);
}

function deriveVaultRootFromLocalPath(localPath: string): string | null {
  if (typeof localPath !== 'string' || !localPath.trim()) return null;
  const resolved = path.resolve(localPath);
  const parts = resolved.split(path.sep);
  if (parts.length < 4) return null;
  const filename = parts[parts.length - 1] ?? '';
  const videos = parts[parts.length - 2] ?? '';
  const media = parts[parts.length - 3] ?? '';
  if (!filename || media !== 'media' || videos !== 'videos') return null;
  const rootParts = parts.slice(0, parts.length - 3);
  const root = rootParts.join(path.sep) || path.parse(resolved).root;
  return root || null;
}

function resolveHostedVideoAvailability(
  deps: Pick<TaskInspectorDeps, 'vaultRoot'>,
  task: DistillTask,
  fileExists: (absPath: string) => boolean
): { available: boolean; relPath: string | null } {
  const relPath =
    typeof task.vaultVideoRelPath === 'string' && task.vaultVideoRelPath.trim()
      ? task.vaultVideoRelPath.trim()
      : null;
  if (!relPath) return { available: false, relPath: null };
  let vaultRoot = typeof deps.vaultRoot === 'string' ? deps.vaultRoot.trim() : '';
  if (!vaultRoot && task.localPath) {
    vaultRoot = deriveVaultRootFromLocalPath(task.localPath) ?? '';
  }
  if (vaultRoot) {
    const resolved = resolveVaultHostedVideoPath(vaultRoot, relPath);
    if (resolved.ok) return { available: resolved.exists, relPath };
    return { available: false, relPath };
  }
  const isVaultStorage = task.videoStorage === 'vault-move' || task.videoStorage === 'vault-copy';
  if (isVaultStorage && task.localPath) {
    const localBase = safeBasenameFromPath(task.localPath);
    const relBase = safeBasenameFromPath(relPath);
    if (localBase && relBase && localBase === relBase) {
      try {
        return { available: fileExists(task.localPath), relPath };
      } catch {
        return { available: false, relPath };
      }
    }
  }
  return { available: false, relPath };
}

function computeSourceVideoMissing(
  task: DistillTask,
  hostedAvailable: boolean,
  fileExists: (absPath: string) => boolean
): boolean {
  if (task.kind !== 'local_video') return false;
  const isVaultStorage = task.videoStorage === 'vault-move' || task.videoStorage === 'vault-copy';
  if (isVaultStorage || task.vaultVideoRelPath) return !hostedAvailable;
  const localPath = typeof task.localPath === 'string' ? task.localPath.trim() : '';
  if (!localPath) return true;
  try {
    return !fileExists(localPath);
  } catch {
    return true;
  }
}

interface SnapshotSourceMetadata {
  videoStorage: VideoStorageMode;
  vaultVideoRelPath: string | null;
  hostedVideoAvailable: boolean;
  sourceVideoMissing: boolean;
  sourceDisplayName: string | null;
  webJumpSupported: boolean;
}

function snapshotSourceMetadata(
  deps: Pick<TaskInspectorDeps, 'vaultRoot'>,
  task: DistillTask,
  fileExists: (absPath: string) => boolean
): SnapshotSourceMetadata {
  const videoStorage = normalizeVideoStorageMode(task.videoStorage);
  const vaultVideoRelPath =
    typeof task.vaultVideoRelPath === 'string' && task.vaultVideoRelPath.trim()
      ? task.vaultVideoRelPath.trim()
      : null;
  const hosted = resolveHostedVideoAvailability(deps, task, fileExists);
  return {
    videoStorage,
    vaultVideoRelPath,
    hostedVideoAvailable: hosted.available,
    sourceVideoMissing: computeSourceVideoMissing(task, hosted.available, fileExists),
    sourceDisplayName: sourceDisplayNameForTask(task),
    webJumpSupported: task.kind === 'web_distill' && buildWebSourceJumpUrl(task.sourceUrl).ok
  };
}

function cardWithMetaFor(deps: TaskInspectorDeps, card: CardRecord): CardWithMeta {
  const reader = deps.store.readCardWithMeta;
  if (typeof reader === 'function') {
    try {
      const meta = reader.call(deps.store, card.id);
      if (meta) return { ...card, ...meta };
    } catch {
      // Fall through to the bare card.
    }
  }
  const candidate = card as InspectorCard;
  return {
    ...card,
    durationSeconds: candidate.durationSeconds ?? null,
    audioWindowStart: candidate.audioWindowStart ?? null,
    audioDurationSeconds: candidate.audioDurationSeconds ?? null,
    transcriptSource: candidate.transcriptSource ?? null
  };
}

function safeAssetUrl(deps: TaskInspectorDeps, imageRelPath: string): string {
  try {
    return deps.resolveAssetUrl(imageRelPath);
  } catch {
    return '';
  }
}

function buildFramePreview(
  deps: TaskInspectorDeps,
  card: CardRecord,
  fileExists: (absPath: string) => boolean
): TaskFramePreview {
  const anchorSeconds = anchorSecondsOf(card);
  let exists = false;
  try {
    exists = fileExists(deps.store.resolveAsset(card.image));
  } catch {
    exists = false;
  }
  return {
    cardId: card.id,
    anchorSeconds,
    anchorLabel: anchorLabelOf(card, anchorSeconds),
    imageUrl: safeAssetUrl(deps, card.image),
    imageRelPath: card.image,
    sourceLabel: frameSourceLabel(card as InspectorCard),
    courseUrl:
      typeof card.courseUrl === 'string' && card.courseUrl.trim() ? card.courseUrl.trim() : null,
    track: card.track === 'distill' ? 'distill' : 'manual',
    note: card.note ?? '',
    createdAt: card.created ?? '',
    fileExists: exists
  };
}

interface TranscriptEntry {
  time: number | null;
  text: string;
  timeEstimated: boolean;
  segmentId?: string;
}

function transcriptEntriesFor(card: CardRecord): TranscriptEntry[] {
  const raw = (card as { transcript?: unknown }).transcript;
  let list: unknown[] = [];
  if (Array.isArray(raw) && raw.length > 0) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    return [{ time: null, text: raw.trim(), timeEstimated: true }];
  } else if (Array.isArray((card as InspectorCard).transcriptSegments)) {
    list = (card as InspectorCard).transcriptSegments as unknown[];
  }

  const entries: TranscriptEntry[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) entries.push({ time: null, text, timeEstimated: true });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    if (!text) continue;
    const timeRaw = record.time;
    const time =
      typeof timeRaw === 'number' && Number.isFinite(timeRaw) && timeRaw >= 0 ? timeRaw : null;
    const segmentId =
      typeof record.segmentId === 'string' && record.segmentId ? record.segmentId : undefined;
    entries.push({
      time,
      text,
      timeEstimated: record.timeEstimated === true || time === null,
      ...(segmentId ? { segmentId } : {})
    });
  }
  return entries;
}

interface PendingTranscriptLine {
  line: TaskTranscriptLine;
  sortKey: number | null;
  order: number;
}

function buildTranscriptLines(cards: CardWithMeta[]): TaskTranscriptLine[] {
  const pending: PendingTranscriptLine[] = [];
  let order = 0;

  for (const card of [...cards].sort(compareCardsChronologically)) {
    const entries = transcriptEntriesFor(card);
    if (entries.length === 0) continue;

    const structuredTranscript: TranscriptSegment[] = entries.map((entry) => ({
      time: entry.time ?? Number.NaN,
      text: entry.text,
      ...(entry.timeEstimated ? { timeEstimated: true } : {})
    }));
    const frameCard: CardWithMeta = { ...card, transcript: structuredTranscript };
    let frame: ReturnType<typeof resolveTranscriptTimeFrame> | null = null;
    try {
      frame = resolveTranscriptTimeFrame(frameCard);
    } catch {
      frame = null;
    }
    const absoluteTime =
      card.transcriptTimeBase === 'course_absolute' ||
      (frame !== null && (frame.absolute || frame.audioWindowStartKnown));
    const windowRelativeUnanchored =
      card.transcriptTimeBase === 'window_relative' &&
      (frame
        ? !frame.absolute && !frame.audioWindowStartKnown
        : !(typeof card.audioWindowStart === 'number' && Number.isFinite(card.audioWindowStart)));
    const anchorBase = Number.isFinite(card.anchorSeconds) ? Math.max(0, card.anchorSeconds) : 0;
    const sourceLabel = frameSourceLabel(card as InspectorCard);

    entries.forEach((entry, index) => {
      let timeSeconds: number | null = null;
      let sortKey: number | null = null;
      let timeEstimated = entry.timeEstimated;
      if (entry.time !== null) {
        const mapped = frame
          ? round3(transcriptSegmentStartSeconds(frame, entry.time))
          : entry.time;
        timeSeconds = mapped;
        timeEstimated = timeEstimated || (frame?.timebaseEstimated ?? false);
        sortKey = absoluteTime ? mapped : anchorBase + mapped;
      }
      pending.push({
        line: {
          id: entry.segmentId ?? `${card.id}#${index}`,
          cardId: card.id,
          timeSeconds,
          timeLabel: formatTimeLabel(timeSeconds),
          text: entry.text,
          sourceLabel,
          ...(timeEstimated ? { timeEstimated: true } : {}),
          ...(windowRelativeUnanchored ? { jumpable: false } : {})
        },
        sortKey,
        order
      });
      order += 1;
    });
  }

  pending.sort((a, b) => {
    if (a.sortKey === null && b.sortKey === null) return a.order - b.order;
    if (a.sortKey === null) return 1;
    if (b.sortKey === null) return -1;
    if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
    return a.order - b.order;
  });
  return pending.map((entry) => entry.line);
}

function readForegroundNote(deps: TaskInspectorDeps, task: DistillTask): TaskForegroundNote | null {
  const sourceUrl = typeof task.sourceUrl === 'string' ? task.sourceUrl.trim() : '';
  if (!sourceUrl) return null;
  try {
    const note = deps.store.getLessonNote(sourceUrl);
    if (!note) return null;
    const markdown = typeof note.markdown === 'string' ? note.markdown : '';
    if (!markdown.trim()) return null;
    const preview =
      markdown.length > FOREGROUND_NOTE_PREVIEW_LIMIT
        ? `${markdown.slice(0, FOREGROUND_NOTE_PREVIEW_LIMIT)}\n\n…（笔记较长，已截断预览）`
        : markdown;
    return {
      title: note.courseTitle?.trim() || task.course || task.title || '伴看笔记',
      markdown: preview,
      updatedAt: note.updatedAt || null
    };
  } catch {
    return null;
  }
}

function readAudioChunks(deps: TaskInspectorDeps, taskId: string) {
  try {
    const chunks = deps.tasks.listAudioChunks(taskId);
    return Array.isArray(chunks) ? chunks : [];
  } catch {
    return [];
  }
}

export function dayCardsForTask(
  deps: Pick<TaskInspectorDeps, 'store'>,
  task: DistillTask,
  preloadedDayCards?: CardRecord[]
): CardRecord[] {
  let dayCards: CardRecord[] = [];
  if (preloadedDayCards) {
    dayCards = [...preloadedDayCards];
  } else {
    try {
      dayCards = task.day ? (deps.store.listDay(task.day) ?? []) : [];
    } catch {
      dayCards = [];
    }
  }
  const explicitIds = explicitTaskCardIds(task);
  const taskId = typeof task.id === 'string' ? task.id.trim() : '';
  if (!taskId && explicitIds.size === 0) return dayCards;
  if (typeof deps.store.listAllWithMeta !== 'function') return dayCards;
  try {
    const existing = new Set(dayCards.map((card) => card.id));
    const all = deps.store.listAllWithMeta();
    for (const card of all) {
      if (existing.has(card.id)) continue;
      const cardTaskId = typeof card.taskId === 'string' ? card.taskId.trim() : '';
      // Astra R1 B1: never pull a foreign-owned card into this task's candidate pool.
      if (cardTaskId && taskId && cardTaskId !== taskId) continue;
      if ((taskId && cardTaskId === taskId) || (!cardTaskId && explicitIds.has(card.id))) {
        if (card.archived) continue;
        dayCards.push(card);
        existing.add(card.id);
      }
    }
  } catch {
    // Cross-day ownership enrichment is best-effort.
  }
  return dayCards;
}

function snapshotWithError(
  deps: TaskInspectorDeps,
  task: DistillTask,
  error: string
): TaskMaterialSnapshot {
  const fileExists = deps.fileExists ?? ((absPath: string) => fs.existsSync(absPath));
  const summary = buildUnifiedTaskSummary({
    task,
    frameCount: 0,
    transcriptCount: 0,
    audioRecordedSeconds: 0,
    pendingAudioChunks: task.pendingAudioChunks ?? 0,
    failedAudioChunks: task.failedAudioChunks ?? 0,
    hasForegroundNote: false
  });
  const metadata = snapshotSourceMetadata(deps, task, fileExists);
  return {
    ok: false,
    taskId: task.id,
    title: task.title,
    day: task.day,
    sourceUrl: task.sourceUrl,
    packId: task.packId,
    kind: task.kind,
    status: task.status,
    interruptedAt: task.interruptedAt ?? null,
    summary,
    stats: summary.stats,
    ...metadata,
    frames: [],
    totalFrames: 0,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: task.audioChunkCount ?? 0,
    pendingAudioChunks: task.pendingAudioChunks ?? 0,
    failedAudioChunks: task.failedAudioChunks ?? 0,
    foregroundNote: null,
    error
  };
}

function missingTaskSnapshot(taskId: string): TaskMaterialSnapshot {
  const stats: UnifiedTaskSummaryStats = {
    frames: 0,
    transcripts: 0,
    audioDurationLabel: '',
    videoDurationLabel: '',
    hasForegroundNote: false,
    pendingAudioChunks: 0,
    failedAudioChunks: 0
  };
  return {
    ok: false,
    taskId,
    title: '',
    day: '',
    sourceUrl: '',
    packId: null,
    kind: 'manual_notes',
    status: 'failed',
    summary: {
      headline: '未找到该任务，可能已被删除。',
      pills: [],
      audioRecordedSeconds: 0,
      hasAudio: false,
      needsAsrAction: false,
      technicalDetail: '',
      statusLabel: '处理中断',
      statusTone: 'danger',
      metaParts: [],
      stats
    },
    stats,
    videoStorage: 'external',
    vaultVideoRelPath: null,
    hostedVideoAvailable: false,
    sourceVideoMissing: false,
    sourceDisplayName: null,
    webJumpSupported: false,
    frames: [],
    totalFrames: 0,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: 0,
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    foregroundNote: null,
    error: `任务不存在：${taskId}`
  };
}

export function setTaskFrameValues(
  deps: TaskInspectorDeps & {
    store: TaskInspectorStudyStore & Pick<StudyStore, 'readCardWithMeta' | 'setUserFrameValues'>;
  },
  payload: unknown
): {
  ok: boolean;
  changed: Array<{
    cardId: string;
    before: 'useful' | 'unnecessary' | null;
    after: 'useful' | 'unnecessary' | null;
  }>;
  error?: string;
} {
  if (!payload || typeof payload !== 'object') return { ok: false, changed: [], error: '无效请求' };
  const request = payload as { taskId?: unknown; changes?: unknown };
  if (
    typeof request.taskId !== 'string' ||
    !request.taskId.trim() ||
    !Array.isArray(request.changes)
  )
    return { ok: false, changed: [], error: '无效请求' };
  const snapshot = inspectTaskMaterials(deps, request.taskId, {
    maxFrames: Number.MAX_SAFE_INTEGER
  });
  if (snapshot.error) return { ok: false, changed: [], error: snapshot.error };
  const allowed = new Set(snapshot.frames.map((frame) => frame.cardId));
  const changes = new Map<string, 'useful' | 'unnecessary' | null>();
  for (const raw of request.changes) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.cardId !== 'string' ||
      (raw.value !== null && raw.value !== 'useful' && raw.value !== 'unnecessary')
    )
      return { ok: false, changed: [], error: '无效标记' };
    if (!allowed.has(raw.cardId)) {
      if (!deps.store.readCardWithMeta(raw.cardId)) continue;
      return { ok: false, changed: [], error: '画面不属于该任务' };
    }
    changes.set(raw.cardId, raw.value);
  }
  return {
    ok: true,
    changed: deps.store.setUserFrameValues(
      [...changes].map(([cardId, value]) => ({ cardId, value }))
    )
  };
}

/**
 * Builds the complete inspection snapshot for one task: chronological visual
 * frames, chronological transcripts, audio/ASR status, linked foreground note
 * and a human-friendly summary.
 */
export function inspectTaskMaterials(
  deps: TaskInspectorDeps,
  taskId: string,
  opts: { maxFrames?: number; maxTranscripts?: number } = {}
): TaskMaterialSnapshot {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  if (!id) return missingTaskSnapshot(id);

  let task: DistillTask | null = null;
  try {
    task = deps.tasks.getTask(id);
  } catch {
    return missingTaskSnapshot(id);
  }
  if (!task) return missingTaskSnapshot(id);

  let dayCards: CardRecord[] = [];
  try {
    dayCards = dayCardsForTask(deps, task);
  } catch (error) {
    return snapshotWithError(deps, task, `读取任务素材失败：${errorMessage(error)}`);
  }

  const taskCards = resolveTaskCards(task, dayCards, deps.store).map((card) =>
    cardWithMetaFor(deps, card)
  );
  const fileExists = deps.fileExists ?? ((absPath: string) => fs.existsSync(absPath));

  const allFrames: TaskFramePreview[] = taskCards
    .filter(isVisualCard)
    .map((card) => buildFramePreview(deps, card, fileExists))
    .sort(compareFramesChronologically);

  const frameValues = deps.store.readUserFrameValues?.(allFrames.map((frame) => frame.cardId));
  for (const frame of allFrames) {
    const value = frameValues?.get(frame.cardId);
    if (value) frame.userFrameValue = value;
  }

  if (deps.frameFeedback?.enabled === true && allFrames.length > 0) {
    try {
      const feedback = deps.frameFeedback.getPackFeedback(allFrames.map((frame) => frame.cardId));
      const agentByCardId = new Map<
        string,
        {
          frame_value: 'useful' | 'unnecessary';
          reason: string | null;
          duplicate_of: string | null;
          updated_at: string;
        }
      >();
      for (const item of feedback.items) {
        if (item.label_kind !== 'agent_useful' && item.label_kind !== 'agent_unnecessary') continue;
        agentByCardId.set(item.card_id, {
          frame_value: item.frame_value,
          reason: item.reason ?? null,
          duplicate_of: item.duplicate_of ?? null,
          updated_at: item.updated_at
        });
      }
      for (const frame of allFrames) {
        const mark = agentByCardId.get(frame.cardId);
        if (!mark) continue;
        frame.agentFrameValue = mark.frame_value;
        frame.agentReason = mark.reason;
        frame.agentDuplicateOf = mark.duplicate_of;
        frame.agentUpdatedAt = mark.updated_at;
      }
    } catch {
      // Read-only feedback lookup must never fail task material inspection.
    }
  }

  const allTranscripts = buildTranscriptLines(taskCards);

  const maxFrames =
    typeof opts.maxFrames === 'number' && Number.isFinite(opts.maxFrames)
      ? Math.max(0, Math.floor(opts.maxFrames))
      : DEFAULT_MAX_FRAMES;
  const maxTranscripts =
    typeof opts.maxTranscripts === 'number' && Number.isFinite(opts.maxTranscripts)
      ? Math.max(0, Math.floor(opts.maxTranscripts))
      : DEFAULT_MAX_TRANSCRIPTS;
  const frames = allFrames.slice(0, maxFrames);
  const transcripts = allTranscripts.slice(0, maxTranscripts);

  // Astra R2/R3 B1 + P1-10: filter out historical conflicting chunk rows whose
  // live card belongs to a foreign task, has a conflicting sidecar sessionId,
  // or was hard-deleted (non-local-video-split cardId no longer in StudyStore).
  const audioChunks = readAudioChunks(deps, task.id).filter((chunk) => {
    if (!chunk.cardId || typeof deps.store.readCardWithMeta !== 'function') return true;
    try {
      const live = deps.store.readCardWithMeta(chunk.cardId);
      if (!live) {
        return chunk.source === 'local-video-split';
      }
      if (live.taskId && live.taskId !== task.id) return false;
      if (sidecarSessionConflictsWithTask(deps.store, task, live)) return false;
    } catch {
      // keep on transient read error
    }
    return true;
  });
  const taskCardById = new Map(taskCards.map((card) => [card.id, card]));
  const audioCardCount = taskCards.filter((card) => cardHasAudio(card)).length;
  const audioChunksCount = Math.max(
    audioChunks.length,
    audioCardCount,
    clampCount(task.audioChunkCount)
  );
  const chunkPending = audioChunks.filter((chunk) => chunk.status === 'pending').length;
  const chunkFailed = audioChunks.filter((chunk) => chunk.status === 'failed').length;
  const emptyOkChunkPending = audioChunks.filter((chunk) => {
    if (chunk.status !== 'ok' || chunk.segments.length > 0) return false;
    const card = chunk.cardId ? taskCardById.get(chunk.cardId) : null;
    return !card || card.transcript.length === 0;
  }).length;
  let cardPending = 0;
  let cardFailed = 0;
  for (const card of taskCards) {
    const hasAudio = cardHasAudio(card);
    const cardFailedStatus = card.transcriptStatus === 'failed';
    const emptyAudio = hasAudio && !cardHasTranscript(card);
    const rowsForCard = audioChunks.filter((chunk) => chunk.cardId === card.id);
    if (rowsForCard.length === 0) {
      if (cardFailedStatus) cardFailed += 1;
      else if (emptyAudio) cardPending += 1;
      continue;
    }
    const hasFailedChunk = rowsForCard.some((chunk) => chunk.status === 'failed');
    const hasPendingChunk = rowsForCard.some((chunk) => chunk.status === 'pending');
    const hasEmptyOkChunk = rowsForCard.some(
      (chunk) => chunk.status === 'ok' && chunk.segments.length === 0
    );
    if (cardFailedStatus && !hasFailedChunk) {
      cardFailed += 1;
    } else if (emptyAudio && !hasFailedChunk && !hasPendingChunk && !hasEmptyOkChunk) {
      cardPending += 1;
    }
  }

  let pendingAudioChunks: number;
  let failedAudioChunks: number;
  if (audioChunks.length > 0) {
    pendingAudioChunks = chunkPending + emptyOkChunkPending + cardPending;
    failedAudioChunks = chunkFailed + cardFailed;
  } else {
    pendingAudioChunks = cardPending;
    failedAudioChunks = cardFailed;
  }
  // Task-level explicit counters from capture/ingest are authoritative when
  // larger than what un-enriched cards reveal (e.g. persisted offline counters).
  pendingAudioChunks = Math.max(pendingAudioChunks, clampCount(task.pendingAudioChunks));
  failedAudioChunks = Math.max(failedAudioChunks, clampCount(task.failedAudioChunks));
  const hasAudio =
    audioCardCount > 0 ||
    audioChunks.length > 0 ||
    taskHasAnyAudio(task) ||
    pendingAudioChunks > 0 ||
    failedAudioChunks > 0;

  let audioRecordedSeconds = parseRecordedAudioSeconds(task, audioChunksCount, taskCards);
  if (audioRecordedSeconds <= 0 && audioChunks.length > 0) {
    const chunkSpanSeconds = audioChunks.reduce((sum, chunk) => {
      if (
        typeof chunk.startSec === 'number' &&
        typeof chunk.endSec === 'number' &&
        Number.isFinite(chunk.startSec) &&
        Number.isFinite(chunk.endSec) &&
        chunk.endSec > chunk.startSec
      ) {
        return sum + (chunk.endSec - chunk.startSec);
      }
      return sum;
    }, 0);
    if (chunkSpanSeconds > 0) audioRecordedSeconds = Math.round(chunkSpanSeconds * 10) / 10;
  }

  const foregroundNote = readForegroundNote(deps, task);
  const summary = buildUnifiedTaskSummary({
    task,
    frameCount: allFrames.length,
    transcriptCount: allTranscripts.length,
    audioRecordedSeconds,
    pendingAudioChunks,
    failedAudioChunks,
    hasForegroundNote: foregroundNote !== null,
    hasAudio
  });
  const metadata = snapshotSourceMetadata(deps, task, fileExists);

  return {
    ok: true,
    taskId: task.id,
    title: task.title,
    day: task.day,
    sourceUrl: task.sourceUrl,
    packId: task.packId,
    kind: task.kind,
    status: task.status,
    interruptedAt: task.interruptedAt ?? null,
    summary,
    stats: summary.stats,
    ...metadata,
    frames,
    totalFrames: allFrames.length,
    transcripts,
    totalTranscripts: allTranscripts.length,
    audioChunksCount,
    hasAudio,
    pendingAudioChunks,
    failedAudioChunks,
    foregroundNote
  };
}

function sampleEvenly<T>(items: T[], limit: number): T[] {
  if (limit <= 0 || items.length === 0) return [];
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items[0] as T];
  const picks: T[] = [];
  for (let index = 0; index < limit; index += 1) {
    const at = Math.round((index * (items.length - 1)) / (limit - 1));
    const item = items[at];
    if (item !== undefined) picks.push(item);
  }
  return picks;
}

/**
 * Batch thumbnail lookup for the Distill Queue cards. Groups tasks by their
 * study day so `store.listDay` runs at most once per distinct day, and samples
 * frames evenly (first / middle / last) for a full-lesson visual overview.
 */
export function listTaskFrameThumbs(
  deps: TaskInspectorDeps,
  taskIds: string[],
  maxPerTask = DEFAULT_MAX_THUMBS_PER_TASK
): Record<string, TaskFrameThumb[]> {
  const result: Record<string, TaskFrameThumb[]> = {};
  const ids = Array.from(
    new Set(
      (Array.isArray(taskIds) ? taskIds : [])
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0)
    )
  );
  const limit =
    typeof maxPerTask === 'number' && Number.isFinite(maxPerTask)
      ? Math.max(0, Math.floor(maxPerTask))
      : DEFAULT_MAX_THUMBS_PER_TASK;

  const dayCache = new Map<string, CardRecord[]>();
  const cardsForDay = (day: string): CardRecord[] => {
    const cached = dayCache.get(day);
    if (cached) return cached;
    let cards: CardRecord[] = [];
    try {
      cards = deps.store.listDay(day) ?? [];
    } catch {
      cards = [];
    }
    dayCache.set(day, cards);
    return cards;
  };

  for (const taskId of ids) {
    let task: DistillTask | null = null;
    try {
      task = deps.tasks.getTask(taskId);
    } catch {
      task = null;
    }
    if (!task) {
      result[taskId] = [];
      continue;
    }
    const baseDayCards = task.day ? cardsForDay(task.day) : [];
    const taskDayCards = dayCardsForTask(deps, task, baseDayCards);
    const visualCards = resolveTaskCards(task, taskDayCards)
      .filter(isVisualCard)
      .map((card) => ({
        card,
        anchorSeconds: anchorSecondsOf(card),
        createdAt: card.created ?? '',
        cardId: card.id
      }))
      .sort(compareFramesChronologically)
      .map((entry) => entry.card);
    const sampled = sampleEvenly(visualCards, limit);
    result[taskId] = sampled.map((card) => {
      const anchorSeconds = anchorSecondsOf(card);
      return {
        cardId: card.id,
        anchorSeconds,
        anchorLabel: anchorLabelOf(card, anchorSeconds),
        imageUrl: safeAssetUrl(deps, card.image),
        sourceLabel: frameSourceLabel(card as InspectorCard)
      };
    });
  }

  return result;
}

/**
 * Deletes one visual frame from a task after proving it belongs to that task.
 * Refuses cross-task deletions, audio-only/audio companions and surfaces
 * foreground-note citation guards (including live unsaved-draft references).
 */
export interface DeleteTaskFrameOptions {
  activeNoteRefs?: Array<{ cardId: string; lessonLabel: string }>;
}

export function settleTaskFrameFeedback(
  feedback: FrameFeedbackStore,
  store: TaskInspectorStudyStore,
  task: DistillTask
): void {
  if (!feedback.enabled) return;
  feedback.settle(
    task,
    () => resolveTaskCards(task, dayCardsForTask({ store }, task), store).filter(isVisualCard),
    (image) => store.resolveAsset(image)
  );
}

export function deleteTaskFrame(
  deps: TaskInspectorDeps,
  taskId: string,
  cardId: string,
  opts: DeleteTaskFrameOptions = {}
): DeleteTaskFrameResult {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  const targetId = typeof cardId === 'string' ? cardId.trim() : '';
  if (!id) {
    return { ok: false, taskId: id, cardId: targetId, remainingFrames: 0, error: '缺少任务 ID' };
  }
  if (!targetId) {
    return { ok: false, taskId: id, cardId: targetId, remainingFrames: 0, error: '缺少画面 ID' };
  }

  let task: DistillTask | null = null;
  try {
    task = deps.tasks.getTask(id);
  } catch (error) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: 0,
      error: `读取任务失败：${errorMessage(error)}`
    };
  }
  if (!task) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: 0,
      error: `任务不存在：${id}`
    };
  }

  let dayCards: CardRecord[] = [];
  try {
    // Astra R1 P1-10: resolve verified cross-day members identically to inspectTaskMaterials
    // so next-day frames of a cross-midnight recording can also be deleted cleanly.
    const baseDayCards = task.day ? (deps.store.listDay(task.day) ?? []) : [];
    dayCards = dayCardsForTask(deps, task, baseDayCards);
  } catch (error) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: 0,
      error: `读取任务素材失败：${errorMessage(error)}`
    };
  }

  const taskCards = resolveTaskCards(task, dayCards, deps.store);
  const visualFrames = taskCards.filter(isVisualCard);
  const target = taskCards.find((card) => card.id === targetId);
  if (!target) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '该画面不属于此任务或存在会话冲突，已拒绝删除'
    };
  }
  // Astra R1/R3 B1: double-check live DB ownership and sidecar session conflict
  // BEFORE any explicit-membership shortcut!
  const freshMeta =
    typeof deps.store.readCardWithMeta === 'function'
      ? (() => {
          try {
            return deps.store.readCardWithMeta!(targetId);
          } catch {
            return null;
          }
        })()
      : null;
  const liveOwner =
    (typeof freshMeta?.taskId === 'string' ? freshMeta.taskId.trim() : '') ||
    (typeof target.taskId === 'string' ? target.taskId.trim() : '');
  if (liveOwner && liveOwner !== id) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '该画面归属于其他任务，已拒绝删除'
    };
  }
  if (sidecarSessionConflictsWithTask(deps.store, task, freshMeta ?? target)) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '该画面的音频会话标识与当前任务冲突，已拒绝硬删除'
    };
  }
  if (target.audioOnly === true) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '只能删除视觉截图帧，不能从此入口删除纯音频记录'
    };
  }
  if (!isVisualCard(target)) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '只能删除视觉截图帧，不能从此入口删除无画面记录'
    };
  }

  // Astra R3 B1: extension cards MUST hold an exact live `task_id === id`
  // before hard deletion — stale `task.cardIds` membership with `task_id IS NULL`
  // is NEVER enough to authorize deleting an extension card.
  if (target.source === 'extension' && liveOwner !== id) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: '该扩展画面尚未在数据库中明确归属当前任务，已拒绝硬删除'
    };
  }

  const isExplicitMember = hasExplicitCardOwnership(task, target);
  if (!isExplicitMember) {
    const scanned = listAllTasks(deps);
    if (!scanned.tasks) {
      return {
        ok: false,
        taskId: id,
        cardId: targetId,
        remainingFrames: visualFrames.length,
        error: `${scanned.error ?? '无法确认画面唯一归属'}，已拒绝删除`
      };
    }
    const taskDay = typeof task.day === 'string' ? task.day.trim() : '';
    const otherMatches = scanned.tasks.filter((other) => {
      if (!other || typeof other !== 'object') return false;
      const otherId = typeof other.id === 'string' ? other.id.trim() : '';
      if (!otherId || otherId === id) return false;
      const otherDay = typeof other.day === 'string' ? other.day.trim() : '';
      if (otherDay !== taskDay) return false;
      return taskMatchesCard(other, target, dayCards);
    });
    if (otherMatches.length > 0) {
      return {
        ok: false,
        taskId: id,
        cardId: targetId,
        remainingFrames: visualFrames.length,
        error: '该画面同时匹配多个同名任务，存在归属歧义，已拒绝删除；请先为画面绑定明确任务归属'
      };
    }
  }

  const deleteDay =
    (typeof freshMeta?.day === 'string' && freshMeta.day.trim()) ||
    (typeof target.day === 'string' && target.day.trim()) ||
    task.day;
  const legacyAudioDays =
    typeof task.day === 'string' && task.day.trim() && task.day.trim() !== deleteDay
      ? [task.day.trim()]
      : undefined;
  const requireExplicitOwner = Boolean(liveOwner) || target.source === 'extension';
  // Astra R3 P1-10: record any sibling tasks that had stale chunk rows pointing
  // at this card so we can recompute their stats once the card is hard-deleted.
  const affectedOtherTaskIds = new Set<string>();
  try {
    const extTaskStore = deps.tasks as TaskInspectorTaskStore & {
      listAudioChunksByCardId?: (cardId: string) => Array<{ taskId: string }>;
    };
    for (const row of extTaskStore.listAudioChunksByCardId?.(targetId) ?? []) {
      if (row.taskId && row.taskId !== id) affectedOtherTaskIds.add(row.taskId);
    }
  } catch {
    // best-effort discovery
  }

  const finishFeedback = deps.frameFeedback?.enabled
    ? deps.frameFeedback.prepareDeletion(
        task,
        freshMeta ?? target,
        () => deps.store.resolveAsset(target.image),
        visualFrames.findIndex((card) => card.id === targetId),
        visualFrames.length
      )
    : undefined;
  let deleted = false;
  try {
    deleted = deps.store.deleteCard(deleteDay, targetId, {
      force: false,
      expectedOwnerTaskId: id,
      ...(requireExplicitOwner ? { requireExplicitOwner: true } : {}),
      ...(legacyAudioDays ? { legacyAudioDays } : {}),
      ...(opts?.activeNoteRefs ? { activeNoteRefs: opts.activeNoteRefs } : {})
    });
  } catch (error) {
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error: `删除画面失败：${errorMessage(error)}`
    };
  } finally {
    finishFeedback?.(deleted);
  }
  if (!deleted) {
    let storedReferences: string[] = [];
    try {
      storedReferences = deps.store.findCardReferences?.(targetId) ?? [];
    } catch {
      storedReferences = [];
    }
    const references = new Set(storedReferences);
    for (const ref of opts?.activeNoteRefs ?? []) {
      if (!ref || ref.cardId !== targetId) continue;
      const label =
        typeof ref.lessonLabel === 'string' && ref.lessonLabel.trim()
          ? ref.lessonLabel.trim()
          : '未保存草稿';
      references.add(label);
    }
    const error =
      references.size > 0
        ? `该画面已被伴看笔记引用（${[...references].join('、')}），请先在笔记中移除引用后再删除`
        : '删除画面失败，画面可能已不存在';
    return {
      ok: false,
      taskId: id,
      cardId: targetId,
      remainingFrames: visualFrames.length,
      error
    };
  }

  const remainingFrames = visualFrames.filter((card) => card.id !== targetId).length;
  const syncTaskAfterDelete = (): void => {
    // Astra R2 P1-10: idempotently remove task_audio_chunks (also deleted in
    // StudyStore.deleteCard's SQLite transaction), prune member arrays, and
    // recompute audio stats on TaskStore's own SQLite connection.
    if (typeof deps.tasks.deleteAudioChunksByCardId === 'function') {
      deps.tasks.deleteAudioChunksByCardId(id, targetId);
    }
    const nextCardIds = Array.isArray(task.cardIds)
      ? task.cardIds.filter((cardId) => cardId !== targetId)
      : undefined;
    const nextAudioCardIds = Array.isArray(task.audioCardIds)
      ? task.audioCardIds.filter((cardId) => cardId !== targetId)
      : undefined;
    deps.tasks.updateTask({
      id,
      frameCount: remainingFrames,
      ...(nextCardIds !== undefined ? { cardIds: nextCardIds } : {}),
      ...(nextAudioCardIds !== undefined ? { audioCardIds: nextAudioCardIds } : {})
    });
    if (typeof deps.tasks.refreshTaskAudioStats === 'function') {
      deps.tasks.refreshTaskAudioStats(id, { clearWhenEmpty: true });
      for (const otherTaskId of affectedOtherTaskIds) {
        if (typeof deps.tasks.deleteAudioChunksByCardId === 'function') {
          deps.tasks.deleteAudioChunksByCardId(otherTaskId, targetId);
        }
        deps.tasks.refreshTaskAudioStats(otherTaskId, { clearWhenEmpty: true });
      }
    }
  };
  try {
    if (typeof deps.tasks.runInTransaction === 'function') {
      deps.tasks.runInTransaction(syncTaskAfterDelete);
    } else {
      syncTaskAfterDelete();
    }
  } catch {
    // card deletion succeeded; task metadata refresh is best-effort
  }
  return { ok: true, taskId: id, cardId: targetId, remainingFrames };
}
