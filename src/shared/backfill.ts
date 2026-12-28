/**
 * StudyDesk v0.7.5 — 课程覆盖缺口识别与定向补录契约（shared）。
 *
 * 这里只放纯类型与无副作用的格式化/校验函数，便于主进程服务、
 * HTTP 路由与渲染进程共用同一套缺口/补录语义。
 */
import type { DistillTask } from './tasks';

/** 视频时间轴上的半开区间 `[startSeconds, endSeconds]`。 */
export type CoverageRange = [number, number];

/** 一段有意义的未覆盖缺口（由音频时间窗推导）。 */
export interface CoverageGap {
  id: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  /** 回跳起点：缺口起点前留 2 秒上下文（不低于 0）。 */
  leadInSeconds: number;
}

export type GapBackfillState =
  'planned' | 'capturing' | 'finalizing' | 'completed' | 'cancelled' | 'failed';

/** 复用原任务时记录的补录目标，不新建分裂的重复任务。 */
export interface GapBackfillTarget {
  gapStartSeconds: number;
  gapEndSeconds: number;
  leadInSeconds: number;
  /** 实际播放连续覆盖到这里（gapEnd + 2s）即自动封口。 */
  autoStopAtSeconds: number;
}

export interface GapBackfillPlan extends GapBackfillTarget {
  taskId: string;
  /** 始终复用原任务 ID（append-to-existing-task）。 */
  reuseTaskId: true;
  day: string;
  course: string;
  sourceUrl: string;
}

export interface GapBackfillStatus {
  state: GapBackfillState;
  plan: GapBackfillPlan;
  target: GapBackfillTarget;
  startedAt: string | null;
  completedAt: string | null;
  /** 已观察到的最远连续覆盖秒数（诊断用）。 */
  reachedSeconds: number | null;
  /** 是否观察到跳过缺口的行为（未从缺口起点连续播放）。 */
  skipped: boolean;
  coverageRatioBefore: number | null;
  coverageRatioAfter: number | null;
  message: string | null;
}

export interface TaskCoverageReport {
  taskId: string;
  day: string;
  course: string;
  sourceUrl: string;
  /** 未知总时长时诚实返回 null，不猜测覆盖率。 */
  durationSeconds: number | null;
  audioCoveredRanges: CoverageRange[];
  /** 未覆盖音频区间，包含小于补录阈值的缺口。未知总时长时只覆盖已观察时间范围。 */
  audioUncoveredRanges?: CoverageRange[];
  /** 仅真实视觉帧（audioOnly !== true && hasImage !== false）。 */
  visualFrameTimes: number[];
  /** 已采视觉帧时刻集合（与 visualFrameTimes 一致，供 UI 在暂无录音时也诚实展示画面分布）。 */
  frameAnchorsSeconds: number[];
  missingGaps: CoverageGap[];
  /** 0–1，保留 3 位小数；总时长未知时为 null。 */
  coverageRatio: number | null;
  canBackfill: boolean;
  minGapSeconds: number;
  coverageNote: string;
  backfillTarget: GapBackfillTarget | null;
  activeBackfill: GapBackfillStatus | null;
}

export interface GapBackfillRequest {
  taskId: string;
  gapStartSeconds: number;
  gapEndSeconds: number;
}

export type GapBackfillRangeValidation =
  | {
      ok: true;
      taskId: string;
      gapStartSeconds: number;
      gapEndSeconds: number;
      leadInSeconds: number;
      autoStopAtSeconds: number;
    }
  | { ok: false; error: string };

export interface GapBackfillStartResult {
  ok: boolean;
  state: GapBackfillState;
  plan?: GapBackfillPlan;
  target?: GapBackfillTarget;
  status?: GapBackfillStatus;
  task?: DistillTask;
  report?: TaskCoverageReport;
  error?: string;
}

/** 只有时长达到该阈值的缺口才被视为“有意义的缺口”。 */
export const DEFAULT_MIN_GAP_SECONDS = 10;
/** 缺口起点前留出的上下文秒数。 */
export const GAP_LEAD_IN_SECONDS = 2;
/** 越过缺口终点后再连续覆盖的秒数，达到后自动封口。 */
export const GAP_AUTO_STOP_MARGIN_SECONDS = 2;

export function roundCoverageSeconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function isHttpSourceUrl(sourceUrl: string | null | undefined): boolean {
  return /^https?:\/\//i.test((sourceUrl ?? '').trim());
}

/** `mm:ss`（超过 1 小时按总分钟数显示，如 `75:03`）。 */
export function formatCoverageClock(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** 0–1 覆盖率 → 整数百分比文本；未知返回「未知」。 */
export function formatCoveragePercent(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '未知';
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${Math.round(clamped * 100)}%`;
}

/** 自动封口完成提示（toast 文案）。 */
export function formatBackfillCompleteToast(
  gapStartSeconds: number,
  gapEndSeconds: number,
  coverageRatio: number | null
): string {
  return `缺口 ${formatCoverageClock(gapStartSeconds)}–${formatCoverageClock(
    gapEndSeconds
  )} 已补录完成，覆盖率提升至 ${formatCoveragePercent(coverageRatio)}`;
}

export function makeCoverageGapId(startSeconds: number, endSeconds: number): string {
  return `gap-${Math.round(startSeconds * 1000)}-${Math.round(endSeconds * 1000)}`;
}

/**
 * 校验并规范化补录区间：要求 `0 <= gapStartSeconds < gapEndSeconds`。
 * `leadInSeconds = max(0, start - 2)`，`autoStopAtSeconds = end + 2`。
 */
export function normalizeGapRange(input: {
  taskId?: unknown;
  gapStartSeconds?: unknown;
  gapEndSeconds?: unknown;
}): GapBackfillRangeValidation {
  const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
  if (!taskId) return { ok: false, error: 'taskId 不能为空' };
  const startRaw = input?.gapStartSeconds;
  if (typeof startRaw !== 'number' || !Number.isFinite(startRaw)) {
    return { ok: false, error: 'gapStartSeconds 必须是有限数字' };
  }
  const endRaw = input?.gapEndSeconds;
  if (typeof endRaw !== 'number' || !Number.isFinite(endRaw)) {
    return { ok: false, error: 'gapEndSeconds 必须是有限数字' };
  }
  if (startRaw < 0) return { ok: false, error: 'gapStartSeconds 必须 ≥ 0' };
  if (endRaw <= startRaw) {
    return { ok: false, error: 'gapEndSeconds 必须大于 gapStartSeconds' };
  }
  const gapStartSeconds = roundCoverageSeconds(startRaw);
  const gapEndSeconds = roundCoverageSeconds(endRaw);
  if (gapEndSeconds <= gapStartSeconds) {
    return { ok: false, error: 'gapEndSeconds 必须大于 gapStartSeconds' };
  }
  return {
    ok: true,
    taskId,
    gapStartSeconds,
    gapEndSeconds,
    leadInSeconds: Math.max(0, roundCoverageSeconds(gapStartSeconds - GAP_LEAD_IN_SECONDS)),
    autoStopAtSeconds: roundCoverageSeconds(gapEndSeconds + GAP_AUTO_STOP_MARGIN_SECONDS)
  };
}
