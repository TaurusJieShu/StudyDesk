/**
 * StudyDesk v0.7.5 — 课程覆盖率分析与定向缺口补录引擎。
 *
 * - `analyzeTaskCoverage(taskId, ctx)`：从 TaskStore + StudyStore 读取该任务的
 *   全部卡片与音频时间窗，复用 `timelineAudio.ts` 的 `mergeTimeRanges` /
 *   `computeMissingRanges` 计算覆盖区间、缺口与覆盖率。
 * - `GapBackfillTracker`：跟踪补录会话期间的真实播放位置 / 音频窗口，
 *   只有当播放从缺口起点前连续覆盖到 `gapEndSeconds + 2`（未跳过缺口）
 *   时才允许自动封口。
 * - `startGapBackfill` 的编排（复用原 taskId、临时 preparing、自动停止、
 *   toast 与 coverageNote 重算）由 `VideoDistillServiceImpl` 调用本模块完成。
 */
import type { PluginKernelContext } from '../../core/contracts';
import type { CardWithMeta } from '../../entities/store/studyStore';
import { packIdFor } from '../../entities/vpm/pack';
import { resolveAuthoritativeDurationSeconds } from '../../shared/duration';
import {
  DEFAULT_MIN_GAP_SECONDS,
  GAP_AUTO_STOP_MARGIN_SECONDS,
  GAP_LEAD_IN_SECONDS,
  formatCoverageClock,
  formatCoveragePercent,
  isHttpSourceUrl,
  makeCoverageGapId,
  roundCoverageSeconds,
  type CoverageGap,
  type CoverageRange,
  type GapBackfillPlan,
  type GapBackfillState,
  type GapBackfillStatus,
  type GapBackfillTarget,
  type TaskCoverageReport
} from '../../shared/backfill';
import type { DistillTask } from '../../shared/tasks';
import { canonicalizeLessonUrl, isSameLessonUrl } from '../../shared/url';
import { computeMissingRanges, computeRangeOverlapRatio, mergeTimeRanges } from './timelineAudio';

/** 只依赖读取能力，方便单元测试直接构造最小上下文。 */
export interface CoverageSourceContext {
  tasks: Pick<PluginKernelContext['tasks'], 'getTask'> & {
    listAudioChunks?(taskId: string): Array<{
      startSec?: number | null;
      endSec?: number | null;
    }>;
  };
  store: Pick<PluginKernelContext['store'], 'listAllWithMeta'>;
}

export interface TaskCoverageOptions {
  /** 有意义的缺口最短时长（秒），默认 10。 */
  minGapSeconds?: number;
  /** 当前进行中的补录状态（用于报告展示）。 */
  activeBackfill?: GapBackfillStatus | null;
  /** 由 task_audio_chunks 等外部来源补充的音频覆盖区间。 */
  extraAudioRanges?: CoverageRange[];
}

export interface GapBackfillTrackerOptions {
  gapStartSeconds: number;
  gapEndSeconds: number;
  /** 相邻两次轮询之间允许的最大前进秒数（超过视为快进跳过缺口）。 */
  maxStepSeconds?: number;
  /** 音频窗口连续性容差（秒）。 */
  audioToleranceSeconds?: number;
}

export const BACKFILL_DEFAULT_MAX_STEP_SECONDS = 25;
const BACKFILL_START_TOLERANCE_SECONDS = 1.5;
const BACKFILL_AUDIO_TOLERANCE_SECONDS = 0.75;
const BACKFILL_BACKTRACK_TOLERANCE_SECONDS = 2;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeCourseKey(course: string): string {
  return (course ?? '').replace(/\s+/g, ' ').trim();
}

/** 真实视觉帧：音频伴随卡（audioOnly / hasImage=false）永远不算采样帧。 */
export function isRealVisualCard(card: CardWithMeta): boolean {
  return card.audioOnly !== true && card.hasImage !== false;
}

function taskExplicitCardIds(task: DistillTask): Set<string> {
  const raw = (task as DistillTask & { audioCardIds?: unknown }).cardIds;
  const audioRaw = (task as DistillTask & { audioCardIds?: unknown }).audioCardIds;
  const ids = new Set<string>();
  for (const list of [raw, audioRaw]) {
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      if (typeof value === 'string' && value.trim()) ids.add(value.trim());
    }
  }
  return ids;
}

/**
 * 一个任务对应“同一学习日 + 同一课程 + 同一讲次 URL”的全部卡片，
 * 即会自然合并进同一个 VPM 包的那一组。
 */
export function cardsForTask(allCards: readonly CardWithMeta[], task: DistillTask): CardWithMeta[] {
  const taskId = (task.id ?? '').trim();
  const taskCourse = normalizeCourseKey(task.course);
  const taskUrl = canonicalizeUrlSafe(task.sourceUrl);
  const taskPackId =
    (task.packId ?? '').trim() || packIdFor(task.day, task.course, taskUrl, task.mediaKey);
  const explicitIds = taskExplicitCardIds(task);
  const owned: CardWithMeta[] = [];
  const rest: CardWithMeta[] = [];
  for (const card of allCards) {
    if (taskId && card.taskId === taskId) {
      owned.push(card);
      continue;
    }
    if (explicitIds.has(card.id) && (!card.taskId || card.taskId === taskId)) {
      owned.push(card);
      continue;
    }
    if (card.day !== task.day) continue;
    rest.push(card);
  }
  const ownedIds = new Set(owned.map((card) => card.id));
  const matched = rest.filter((card) => {
    if (card.taskId && card.taskId !== taskId) return false;
    if (ownedIds.has(card.id)) return false;
    // Same-URL feed tasks carry a media identity. An unowned card cannot be
    // proven to belong to this video, so never pull it in by URL alone.
    if (task.mediaKey && !card.taskId) return false;
    const cardCourse = normalizeCourseKey(card.course);
    if (taskPackId && packIdFor(card.day, card.course, card.courseUrl) === taskPackId) {
      return true;
    }
    if (!taskUrl) {
      return !card.courseUrl.trim() && (taskCourse ? taskCourse === cardCourse : true);
    }
    if (!card.courseUrl.trim()) return false;
    if (!isSameLessonUrl(card.courseUrl, taskUrl)) return false;
    // Explicitly-owned unowned cards for the same canonical lesson belong here
    // even when the extension sent a slightly different course label.
    return true;
  });
  const result = [...owned, ...matched];
  const seen = new Set<string>();
  return result
    .filter((card) => {
      if (seen.has(card.id)) return false;
      seen.add(card.id);
      return true;
    })
    .sort(
      (a, b) =>
        (a.anchorSeconds ?? 0) - (b.anchorSeconds ?? 0) ||
        String(a.created).localeCompare(String(b.created)) ||
        a.id.localeCompare(b.id)
    );
}

function canonicalizeUrlSafe(url: string | null | undefined): string {
  try {
    return canonicalizeLessonUrl(url ?? '');
  } catch {
    return (url ?? '').trim();
  }
}

/**
 * 从一张卡片提取真实音频覆盖区间：
 * 1) 首选 `audioWindowStart` + `audioDurationSeconds`（真实抓取窗口）；
 * 2) 窗口时长缺失时，仅在分段带可靠时间范围时退化为有效分段范围，
 *    不凭空夸大覆盖。
 */
export function audioRangesForCard(card: CardWithMeta): CoverageRange[] {
  const start = finiteNumber(card.audioWindowStart);
  const duration = finiteNumber(card.audioDurationSeconds);
  if (start !== null && duration !== null && start >= 0 && duration > 0) {
    return [[roundCoverageSeconds(start), roundCoverageSeconds(start + duration)]];
  }
  if (start === null || start < 0) return [];
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const segment of card.transcript ?? []) {
    if (!segment || typeof segment !== 'object') continue;
    const relativeStart = finiteNumber(segment.time);
    if (relativeStart === null || relativeStart < 0) continue;
    const relativeEnd = finiteNumber((segment as { end?: unknown }).end);
    first = Math.min(first, relativeStart);
    last = Math.max(
      last,
      relativeEnd !== null && relativeEnd >= relativeStart ? relativeEnd : relativeStart
    );
  }
  if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return [];
  return [[roundCoverageSeconds(start + first), roundCoverageSeconds(start + last)]];
}

export function taskDurationSeconds(
  task: DistillTask,
  taskCards: readonly CardWithMeta[]
): number | null {
  // Same authoritative rule as VPM manifests: max valid video duration, never
  // the sum of repeated captures/audio chunks.
  return resolveAuthoritativeDurationSeconds([
    task.durationSeconds,
    ...taskCards.map((card) => card.durationSeconds)
  ]);
}

/** 合并后的覆盖区间与 `[0, durationSeconds]` 的交集秒数。 */
export function coveredSecondsWithin(
  ranges: readonly CoverageRange[],
  durationSeconds: number
): number {
  const merged = mergeTimeRanges(ranges);
  let total = 0;
  for (const [start, end] of merged) {
    if (end <= 0 || start >= durationSeconds) continue;
    total += Math.min(end, durationSeconds) - Math.max(0, start);
  }
  return Math.max(0, total);
}

function normalizeMinGapSeconds(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return DEFAULT_MIN_GAP_SECONDS;
}

/**
 * 纯函数：根据任务与全部卡片构建 `TaskCoverageReport`。
 * - `audioCoveredRanges`：真实音频窗口合并后的区间；
 * - `audioUncoveredRanges`：音频未覆盖区间，保留短于补录阈值的缺口；
 * - `visualFrameTimes`：仅真实视觉帧；
 * - `missingGaps`：时长 ≥ minGapSeconds 的缺口，含 2 秒 lead-in；
 * - `coverageRatio`：0–1 保留 3 位小数，总时长未知时返回 null。
 */
export function buildTaskCoverageReport(
  task: DistillTask,
  allCards: readonly CardWithMeta[],
  options: TaskCoverageOptions = {}
): TaskCoverageReport {
  const minGapSeconds = normalizeMinGapSeconds(options.minGapSeconds);
  const taskCards = cardsForTask(allCards, task);
  const rawAudioRanges: CoverageRange[] = [];
  if (Array.isArray(options.extraAudioRanges)) {
    for (const range of options.extraAudioRanges) {
      if (!Array.isArray(range) || range.length < 2) continue;
      const start = finiteNumber(range[0]);
      const end = finiteNumber(range[1]);
      if (start === null || end === null || start < 0 || end <= start) continue;
      rawAudioRanges.push([roundCoverageSeconds(start), roundCoverageSeconds(end)]);
    }
  }
  const frameTimes: number[] = [];
  for (const card of taskCards) {
    for (const range of audioRangesForCard(card)) rawAudioRanges.push(range);
    if (isRealVisualCard(card)) {
      const anchor = finiteNumber(card.anchorSeconds);
      if (anchor !== null && anchor >= 0) frameTimes.push(roundCoverageSeconds(anchor));
    }
  }
  const durationSeconds = taskDurationSeconds(task, taskCards);
  const scopedRanges: CoverageRange[] =
    durationSeconds !== null
      ? rawAudioRanges
          .map(([start, end]): CoverageRange => [
            Math.max(0, start),
            Math.min(durationSeconds, end)
          ])
          .filter(([start, end]) => end > start)
      : rawAudioRanges.map(([start, end]): CoverageRange => [Math.max(0, start), end]);
  const audioCoveredRanges: CoverageRange[] = mergeTimeRanges(scopedRanges).map(
    ([start, end]): CoverageRange => [roundCoverageSeconds(start), roundCoverageSeconds(end)]
  );

  // 总时长未知时不虚构结尾缺口：仅在被真实观测到的时间范围内找缺口。
  let observedEnd = durationSeconds ?? 0;
  if (durationSeconds === null) {
    for (const [, end] of audioCoveredRanges) {
      if (end > observedEnd) observedEnd = end;
    }
    for (const anchor of frameTimes) {
      if (anchor > observedEnd) observedEnd = anchor;
    }
  }
  const rawMissing = observedEnd > 0 ? computeMissingRanges(audioCoveredRanges, observedEnd) : [];
  const missingGaps: CoverageGap[] = rawMissing
    .map(([start, end]): CoverageGap => {
      const startSeconds = roundCoverageSeconds(start);
      const endSeconds = roundCoverageSeconds(end);
      return {
        id: makeCoverageGapId(startSeconds, endSeconds),
        startSeconds,
        endSeconds,
        durationSeconds: roundCoverageSeconds(endSeconds - startSeconds),
        leadInSeconds: Math.max(0, roundCoverageSeconds(startSeconds - GAP_LEAD_IN_SECONDS))
      };
    })
    .filter((gap) => gap.durationSeconds >= minGapSeconds - 1e-9)
    .sort((a, b) => a.startSeconds - b.startSeconds);

  const coverageRatio =
    durationSeconds !== null && durationSeconds > 0
      ? roundCoverageSeconds(
          Math.max(
            0,
            Math.min(1, coveredSecondsWithin(audioCoveredRanges, durationSeconds) / durationSeconds)
          )
        )
      : null;
  const activeBackfill = options.activeBackfill ?? null;
  const sortedFrameTimes = Array.from(new Set(frameTimes)).sort((a, b) => a - b);
  return {
    taskId: task.id,
    day: task.day,
    course: task.course,
    sourceUrl: task.sourceUrl,
    durationSeconds,
    audioCoveredRanges,
    audioUncoveredRanges: rawMissing,
    visualFrameTimes: sortedFrameTimes,
    frameAnchorsSeconds: sortedFrameTimes,
    missingGaps,
    coverageRatio,
    canBackfill: isHttpSourceUrl(task.sourceUrl) && missingGaps.length > 0,
    minGapSeconds,
    coverageNote: task.coverageNote,
    backfillTarget: activeBackfill?.target ?? null,
    activeBackfill
  };
}

/**
 * 读取任务并分析覆盖率；任务不存在返回 null。
 */
export function analyzeTaskCoverage(
  taskId: string,
  ctx: CoverageSourceContext,
  options: TaskCoverageOptions = {}
): TaskCoverageReport | null {
  const id = typeof taskId === 'string' ? taskId.trim() : '';
  if (!id) return null;
  const task = ctx.tasks.getTask(id);
  if (!task) return null;
  const chunkRanges: CoverageRange[] = [];
  try {
    if (typeof ctx.tasks.listAudioChunks === 'function') {
      for (const row of ctx.tasks.listAudioChunks(id)) {
        const start = finiteNumber(row?.startSec);
        const end = finiteNumber(row?.endSec);
        if (start !== null && end !== null && start >= 0 && end > start) {
          chunkRanges.push([roundCoverageSeconds(start), roundCoverageSeconds(end)]);
        }
      }
    }
  } catch {
    // Chunk-derived coverage is an optional supplement.
  }
  return buildTaskCoverageReport(task, ctx.store.listAllWithMeta(), {
    ...options,
    extraAudioRanges: [...(options.extraAudioRanges ?? []), ...chunkRanges]
  });
}

export function targetFromPlan(plan: GapBackfillPlan): GapBackfillTarget {
  return {
    gapStartSeconds: plan.gapStartSeconds,
    gapEndSeconds: plan.gapEndSeconds,
    leadInSeconds: plan.leadInSeconds,
    autoStopAtSeconds: plan.autoStopAtSeconds
  };
}

export function createInitialBackfillStatus(
  plan: GapBackfillPlan,
  coverageRatioBefore: number | null,
  state: GapBackfillState = 'planned'
): GapBackfillStatus {
  return {
    state,
    plan,
    target: targetFromPlan(plan),
    startedAt: null,
    completedAt: null,
    reachedSeconds: null,
    skipped: false,
    coverageRatioBefore,
    coverageRatioAfter: coverageRatioBefore,
    message: null
  };
}

export function isRangeFullyCovered(
  gapStartSeconds: number,
  gapEndSeconds: number,
  covered: readonly CoverageRange[]
): boolean {
  if (!Number.isFinite(gapStartSeconds) || !Number.isFinite(gapEndSeconds)) return false;
  if (gapEndSeconds <= gapStartSeconds) return false;
  return computeRangeOverlapRatio(gapStartSeconds, gapEndSeconds, covered) >= 0.999;
}

/** `[after] - [before]`, clipped to non-empty half-open ranges. */
export function subtractCoveredRanges(
  after: readonly CoverageRange[],
  before: readonly CoverageRange[]
): CoverageRange[] {
  const beforeMerged = mergeTimeRanges(before, 0);
  const result: CoverageRange[] = [];
  for (const [rawStart, rawEnd] of mergeTimeRanges(after, 0)) {
    let cursor = rawStart;
    for (const [cutStart, cutEnd] of beforeMerged) {
      if (cutEnd <= cursor) continue;
      if (cutStart >= rawEnd) break;
      if (cutStart > cursor) result.push([cursor, Math.min(cutStart, rawEnd)]);
      cursor = Math.max(cursor, cutEnd);
      if (cursor >= rawEnd) break;
    }
    if (cursor < rawEnd) result.push([cursor, rawEnd]);
  }
  return result.filter(([start, end]) => end > start);
}

/**
 * Astra #02-10: an auto-stop is only a completed backfill when the new
 * recording actually added valid coverage inside the target gap. Merely
 * crossing the gap end (e.g. seeking from 8s to 22s) must stay incomplete.
 */
export function evaluateBackfillOutcome(input: {
  gapStartSeconds: number;
  gapEndSeconds: number;
  coveredBefore: readonly CoverageRange[];
  coveredAfter: readonly CoverageRange[];
  reachedSeconds: number | null;
  skipped: boolean;
  drainDrained: boolean;
}): {
  completed: boolean;
  newlyCoveredSeconds: number;
  targetOverlapRatio: number;
  reason: string;
} {
  const newRanges = subtractCoveredRanges(input.coveredAfter, input.coveredBefore);
  let newlyCoveredSeconds = 0;
  for (const [start, end] of newRanges) {
    const overlapStart = Math.max(start, input.gapStartSeconds);
    const overlapEnd = Math.min(end, input.gapEndSeconds);
    if (overlapEnd > overlapStart) newlyCoveredSeconds += overlapEnd - overlapStart;
  }
  newlyCoveredSeconds = roundCoverageSeconds(Math.max(0, newlyCoveredSeconds));
  const targetOverlapRatio = computeRangeOverlapRatio(
    input.gapStartSeconds,
    input.gapEndSeconds,
    input.coveredAfter
  );
  const reason = !input.drainDrained
    ? '补录音频尚未完成落盘或转写排空，不能判定完成'
    : input.skipped || (input.reachedSeconds ?? 0) < input.gapEndSeconds
      ? '补录播放跳过了缺口，未连续覆盖目标区间'
      : newlyCoveredSeconds <= 0.05
        ? '本次补录没有新增有效覆盖时长（未录到缺口内音频）'
        : targetOverlapRatio < 0.999
          ? '补录新增覆盖仍未填满目标缺口'
          : '';
  return {
    completed: reason === '',
    newlyCoveredSeconds,
    targetOverlapRatio,
    reason
  };
}

export type BackfillCoverageNoteStatus = 'pending' | 'completed' | 'incomplete' | 'stopped';

/**
 * 补录停止/结束后的 coverageNote 片段。
 * - `pending`: 通用停止阶段只写「等待核验」，绝不提前写完成文案。
 * - `completed`: 仅由最终 outcome 判定成功后写入。
 * - `incomplete`: 最终 outcome 判定未完成（0 覆盖 / 超时 / 部分覆盖等）。
 * - `stopped`: 用户提前停止/切课；仅在已排空时写「已无损排空」。
 */
export function buildBackfillCoverageNote(input: {
  report: TaskCoverageReport;
  gapStartSeconds: number;
  gapEndSeconds: number;
  beforeRatio: number | null;
  completed: boolean;
  status?: BackfillCoverageNoteStatus;
  drained?: boolean;
  reason?: string;
}): string {
  const range = `${formatCoverageClock(input.gapStartSeconds)}–${formatCoverageClock(
    input.gapEndSeconds
  )}`;
  const drained = input.drained !== false;
  const drainText = drained ? '已无损排空并保留已补录分片' : '转写尚未排空，已落盘分片待重试';
  const status = input.status ?? (input.completed ? 'completed' : 'stopped');
  let head: string;
  switch (status) {
    case 'completed':
      head = `缺口 ${range} 补录完成`;
      break;
    case 'incomplete': {
      const reason = (input.reason ?? '').trim();
      head = reason
        ? `缺口 ${range} 补录未完成（${reason}；${drainText}）`
        : `缺口 ${range} 补录未完成（${drainText}）`;
      break;
    }
    case 'pending':
      head = `缺口 ${range} 补录已停止，等待核验最终覆盖率与排空结果`;
      break;
    case 'stopped':
    default:
      head = `缺口 ${range} 补录提前停止（${drainText}）`;
      break;
  }
  const ratio =
    input.report.coverageRatio === null
      ? '覆盖率未知（课程总时长未知）'
      : `覆盖率 ${formatCoveragePercent(input.beforeRatio)} → ${formatCoveragePercent(
          input.report.coverageRatio
        )}`;
  const remaining =
    input.report.missingGaps.length === 0
      ? '已无 ≥10s 缺口'
      : `剩余缺口 ${input.report.missingGaps
          .map(
            (gap) =>
              `${formatCoverageClock(gap.startSeconds)}–${formatCoverageClock(gap.endSeconds)}`
          )
          .join('、')}`;
  return `${head}：${ratio}，${remaining}；补录素材已合并回原任务与同一 VPM 包。`;
}

/**
 * 跟踪一次定向补录是否“实际播放连续覆盖过 gapEndSeconds + 2 且未跳过缺口”。
 *
 * 两个来源任一成立即可：
 * - `observeAnchor`：每次轮询的视频当前时刻，必须从缺口起点（lead-in 之后）连续前进；
 *   相邻两次前进超过 `maxStepSeconds` 视为快进跳过缺口，本次连续轨迹重置。
 * - `observeAudioRange`：录音分片的真实视频时间窗连续拼起来必须覆盖
 *   `[gapStart, gapEnd + 2]`，中间不得断开。
 */
export class GapBackfillTracker {
  readonly target: GapBackfillTarget;
  readonly maxStepSeconds: number;
  readonly audioToleranceSeconds: number;
  completed = false;
  autoStopTriggered = false;
  skipped = false;
  reachedSeconds: number | null = null;
  private runEnd: number | null = null;
  private lastAnchor: number | null = null;
  private readonly audioRanges: CoverageRange[] = [];

  constructor(options: GapBackfillTrackerOptions) {
    const gapStartSeconds = roundCoverageSeconds(Math.max(0, options.gapStartSeconds));
    const gapEndSeconds = roundCoverageSeconds(Math.max(gapStartSeconds, options.gapEndSeconds));
    this.target = {
      gapStartSeconds,
      gapEndSeconds,
      leadInSeconds: Math.max(0, roundCoverageSeconds(gapStartSeconds - GAP_LEAD_IN_SECONDS)),
      autoStopAtSeconds: roundCoverageSeconds(gapEndSeconds + GAP_AUTO_STOP_MARGIN_SECONDS)
    };
    this.maxStepSeconds =
      typeof options.maxStepSeconds === 'number' &&
      Number.isFinite(options.maxStepSeconds) &&
      options.maxStepSeconds > 0
        ? options.maxStepSeconds
        : BACKFILL_DEFAULT_MAX_STEP_SECONDS;
    this.audioToleranceSeconds =
      typeof options.audioToleranceSeconds === 'number' &&
      Number.isFinite(options.audioToleranceSeconds) &&
      options.audioToleranceSeconds >= 0
        ? options.audioToleranceSeconds
        : BACKFILL_AUDIO_TOLERANCE_SECONDS;
  }

  observeAnchor(anchorSeconds: number, options: { seeking?: boolean } = {}): boolean {
    if (this.completed) return true;
    if (typeof anchorSeconds !== 'number' || !Number.isFinite(anchorSeconds)) return false;
    if (options.seeking === true) return false;
    const anchor = Math.max(0, anchorSeconds);
    if (
      this.lastAnchor !== null &&
      anchor < this.lastAnchor - BACKFILL_BACKTRACK_TOLERANCE_SECONDS
    ) {
      // 用户回拖：之前的连续轨迹不能与后续位置相连，避免“回拖后直接跳到终点”误判完成。
      this.runEnd = null;
    }
    this.lastAnchor = anchor;
    const startWindowEnd = this.target.gapStartSeconds + BACKFILL_START_TOLERANCE_SECONDS;
    if (anchor < this.target.leadInSeconds - BACKFILL_START_TOLERANCE_SECONDS) return false;
    if (anchor > this.target.autoStopAtSeconds + this.maxStepSeconds) {
      if (this.runEnd === null || anchor - this.runEnd > this.maxStepSeconds) {
        this.skipped = true;
        this.runEnd = null;
      }
      return false;
    }
    if (this.runEnd === null) {
      if (anchor <= startWindowEnd) {
        this.runEnd = anchor;
      } else {
        // 直接落在缺口中间：没有从缺口起点连续覆盖，不能据此判定补录完成。
        this.skipped = true;
        return false;
      }
    } else {
      if (anchor - this.runEnd > this.maxStepSeconds) {
        this.skipped = true;
        this.runEnd = anchor <= startWindowEnd ? anchor : null;
        return false;
      }
      if (anchor > this.runEnd) this.runEnd = anchor;
    }
    this.markReached(anchor);
    if (this.runEnd !== null && this.runEnd >= this.target.autoStopAtSeconds - 1e-6) {
      this.completed = true;
      this.markReached(this.runEnd);
    }
    return this.completed;
  }

  observeAudioRange(startSeconds: number, endSeconds: number): boolean {
    if (this.completed) return true;
    if (
      typeof startSeconds !== 'number' ||
      !Number.isFinite(startSeconds) ||
      typeof endSeconds !== 'number' ||
      !Number.isFinite(endSeconds) ||
      endSeconds <= startSeconds
    ) {
      return false;
    }
    const start = Math.max(0, startSeconds);
    const end = Math.max(start, endSeconds);
    this.audioRanges.push([start, end]);
    const merged = mergeTimeRanges(this.audioRanges, this.audioToleranceSeconds);
    let runEnd: number | null = null;
    for (const [rangeStart, rangeEnd] of merged) {
      if (runEnd === null) {
        if (rangeStart <= this.target.gapStartSeconds + this.audioToleranceSeconds) {
          runEnd = rangeEnd;
        } else {
          break;
        }
      } else if (rangeStart <= runEnd + this.audioToleranceSeconds) {
        runEnd = Math.max(runEnd, rangeEnd);
      } else {
        break;
      }
    }
    if (runEnd !== null) {
      this.markReached(runEnd);
      if (runEnd >= this.target.autoStopAtSeconds - 1e-6) this.completed = true;
    }
    return this.completed;
  }

  private markReached(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.reachedSeconds =
      this.reachedSeconds === null ? seconds : Math.max(this.reachedSeconds, seconds);
  }
}
