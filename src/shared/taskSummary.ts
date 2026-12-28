import type { DistillTask } from './tasks';
import { resolveAuthoritativeDurationSeconds } from './duration';

export type TaskSummaryTone = 'neutral' | 'brand' | 'warning' | 'danger';

export interface TaskSummaryPill {
  label: string;
  tone?: TaskSummaryTone;
}

/**
 * Backward-compatible summary contract. New unified fields are optional here
 * so older callers/tests that build a minimal `TaskHumanSummary` literal keep
 * compiling until Wave 2 migrates them.
 */
export interface TaskHumanSummary {
  /** One crisp sentence in plain human Chinese: what was captured and what to do next. */
  headline: string;
  /** Short scannable tags (e.g. `22 张画面`, `已转写 28 句`). */
  pills: TaskSummaryPill[];
  /** Recorded audio duration in seconds (0 when no audio was recorded). */
  audioRecordedSeconds: number;
  /** True when the task actually has recorded audio, even if duration is unknown. */
  hasAudio?: boolean;
  /** True when recorded audio still needs a (re)transcription action from the user. */
  needsAsrAction: boolean;
  /** Original technical coverage note + packId + asrProvider for a collapsed details drawer. */
  technicalDetail: string;
  statusLabel?: string;
  statusTone?: TaskSummaryTone;
  metaParts?: string[];
  stats?: UnifiedTaskSummaryStats;
}

export interface UnifiedTaskSummaryStats {
  frames: number;
  transcripts: number;
  audioDurationLabel: string;
  videoDurationLabel: string;
  hasForegroundNote: boolean;
  pendingAudioChunks: number;
  failedAudioChunks: number;
}

export interface UnifiedTaskSummary extends TaskHumanSummary {
  statusLabel: string;
  statusTone: TaskSummaryTone;
  metaParts: string[];
  stats: UnifiedTaskSummaryStats;
  hasAudio: boolean;
}

export interface TaskSummaryStatOverrides {
  frames?: number;
  transcripts?: number;
  /** Legacy aliases used by `formatTaskHumanSummary` / inspector callers. */
  frameCount?: number;
  transcriptCount?: number;
  audioRecordedSeconds?: number;
  pendingAudioChunks?: number;
  failedAudioChunks?: number;
  hasForegroundNote?: boolean;
  hasAudio?: boolean;
  audioChunkCount?: number;
}

export type BuildUnifiedTaskSummaryInput =
  | ({ task: DistillTask; stats?: TaskSummaryStatOverrides } & TaskSummaryStatOverrides)
  | DistillTask;

const STAT_OVERRIDE_KEYS: ReadonlyArray<keyof TaskSummaryStatOverrides> = [
  'frames',
  'transcripts',
  'frameCount',
  'transcriptCount',
  'audioRecordedSeconds',
  'pendingAudioChunks',
  'failedAudioChunks',
  'hasForegroundNote',
  'hasAudio',
  'audioChunkCount'
];

const AUDIO_SECONDS_PATTERNS: RegExp[] = [
  /已录制\s*\d+\s*段(?:音频|录音)\s*[（(]\s*(\d+(?:\.\d+)?)\s*s/i,
  /已录制\s*(\d+(?:\.\d+)?)\s*s/i,
  /音轨真实时长\s*(\d+(?:\.\d+)?)\s*s/i,
  /(?:音频|录音)[^0-9\n]{0,10}(\d+(?:\.\d+)?)\s*s/i
];

const HUMAN_JARGON_REPLACEMENTS: Array<[RegExp, string]> = [
  [/sensitivity\s*=\s*[^\s，,；;。]+/gi, ''],
  [/duration_s\s*=\s*[^\s，,；;。]+/gi, ''],
  [/auto_capture/gi, '自动采集'],
  [/轮询\s*\d*\s*ms?/gi, ''],
  [/\bWAV\b/gi, '音频'],
  [/pack\s*[=:：]?\s*[0-9a-f]{4,}/gi, '']
];

function clampCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function clampDurationSeconds(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
}

function parseAudioSecondsFromText(text: string | undefined): number {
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

/** Formats seconds for humans: 813.876 → `13:34`, 3661 → `1:01:01`, 0/null → `''`. */
export function formatTaskDurationLabel(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '';
  const total = Math.round(seconds);
  if (total <= 0) return '';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad2 = (value: number): string => String(value).padStart(2, '0');
  if (hours > 0) return `${hours}:${pad2(minutes)}:${pad2(secs)}`;
  return `${minutes}:${pad2(secs)}`;
}

function sanitizeHumanText(raw: string): string {
  let text = raw;
  for (const [pattern, replacement] of HUMAN_JARGON_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text
    .replace(/\s*[（(]\s*[）)]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanFailureReason(task: DistillTask): string {
  const firstLine = (task.error ?? '').split(/\r?\n/)[0] ?? '';
  let cleaned = sanitizeHumanText(firstLine).replace(/[;；,，]\s*$/, '');
  if (!cleaned) cleaned = '任务处理过程中出现异常';
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
}

function buildTechnicalDetail(task: DistillTask): string {
  const lines: string[] = [];
  const coverageNote = typeof task.coverageNote === 'string' ? task.coverageNote.trim() : '';
  if (coverageNote) lines.push(coverageNote);
  if (task.packId) lines.push(`packId: ${task.packId}`);
  if (task.asrProvider) lines.push(`asrProvider: ${task.asrProvider}`);
  return lines.join('\n');
}

function statusPresentation(task: DistillTask): { label: string; tone: TaskSummaryTone } {
  switch (task.status) {
    case 'queued':
      return { label: '排队等待处理', tone: 'neutral' };
    case 'preparing':
      return { label: '正在整理素材', tone: 'brand' };
    case 'ready_for_agent':
      return { label: '素材已就绪', tone: 'brand' };
    case 'distilled':
      return { label: '整理完成', tone: 'brand' };
    case 'failed':
      return { label: '处理中断', tone: 'danger' };
    case 'cancelled':
      return { label: '已取消', tone: 'neutral' };
    default:
      return { label: '待处理', tone: 'neutral' };
  }
}

function summaryStatusPill(task: DistillTask): TaskSummaryPill | null {
  if (task.status === 'queued') return { label: '排队等待处理', tone: 'neutral' };
  if (task.status === 'preparing') {
    const progress =
      typeof task.progress === 'number' && Number.isFinite(task.progress)
        ? Math.max(0, Math.min(100, Math.round(task.progress)))
        : 0;
    return {
      label: progress > 0 ? `正在整理素材 · ${progress}%` : '正在整理素材',
      tone: 'brand'
    };
  }
  if (task.status === 'failed') return { label: '处理中断', tone: 'danger' };
  if (task.status === 'cancelled') return { label: '已取消', tone: 'neutral' };
  if (task.status === 'distilled') return { label: '整理完成', tone: 'brand' };
  return null;
}

function buildSummaryPills(
  task: DistillTask,
  stats: UnifiedTaskSummaryStats,
  audioRecordedSeconds: number,
  hasAudio: boolean,
  activelyPreparing: boolean
): TaskSummaryPill[] {
  const pills: TaskSummaryPill[] = [];
  const statusPill = summaryStatusPill(task);
  if (statusPill) pills.push(statusPill);

  const { frames, transcripts, audioDurationLabel: audioLabel, videoDurationLabel } = stats;
  if (frames > 0) {
    pills.push({ label: `${frames} 张画面`, tone: 'neutral' });
  }
  if (transcripts > 0) {
    pills.push({ label: `已转写 ${transcripts} 句`, tone: 'brand' });
  }
  if (hasAudio === true && audioLabel === '') {
    pills.push({
      label: '有录音 · 时长未知',
      tone: transcripts === 0 && !activelyPreparing ? 'warning' : 'neutral'
    });
  }
  if (stats.failedAudioChunks > 0) {
    pills.push({
      label: `有 ${stats.failedAudioChunks} 段转写失败可重试`,
      tone: transcripts > 0 ? 'warning' : 'danger'
    });
  } else if (stats.pendingAudioChunks > 0) {
    pills.push({
      label: audioLabel
        ? `录音 ${audioLabel} · 待转写`
        : `有 ${stats.pendingAudioChunks} 段录音待转写`,
      tone: 'warning'
    });
  } else if (audioRecordedSeconds > 0) {
    if (transcripts === 0 && !activelyPreparing) {
      pills.push({ label: `录音 ${audioLabel} · 未转写`, tone: 'warning' });
    } else {
      pills.push({ label: `录音 ${audioLabel}`, tone: 'neutral' });
    }
  }
  if (videoDurationLabel) {
    pills.push({ label: `视频 ${videoDurationLabel}`, tone: 'neutral' });
  }
  if (stats.hasForegroundNote) {
    pills.push({ label: '已附伴看笔记', tone: 'neutral' });
  }
  return pills;
}

function buildSummaryHeadline(
  task: DistillTask,
  stats: UnifiedTaskSummaryStats,
  audioRecordedSeconds: number,
  hasAudio: boolean
): string {
  const {
    frames,
    transcripts,
    audioDurationLabel: audioLabel,
    pendingAudioChunks,
    failedAudioChunks
  } = stats;

  if (task.status === 'queued') {
    return frames > 0
      ? `排队等待处理：已整理 ${frames} 张画面，轮到后会自动开始处理。`
      : '排队等待处理，轮到后会自动开始整理素材。';
  }
  if (task.status === 'preparing') {
    return frames > 0
      ? `正在整理素材… 已捕获 ${frames} 张画面，处理完成后会通知你。`
      : '正在整理素材… 请稍候，处理完成后会通知你。';
  }
  if (task.status === 'failed') {
    return `处理中断：${cleanFailureReason(task)}；可重试或重新创建此任务。`;
  }
  if (task.status === 'cancelled') {
    return frames > 0
      ? `任务已取消，已捕获的 ${frames} 张画面仍保留在本机。`
      : '任务已取消，已捕获的素材仍保留在本机。';
  }

  if (failedAudioChunks > 0) {
    if (transcripts > 0) {
      return `已捕获 ${frames} 张画面，已完成 ${transcripts} 条语音转写；另有 ${failedAudioChunks} 段录音转写失败，点击「立即转写」可重试补全。`;
    }
    if (frames > 0 && audioLabel) {
      return `已捕获 ${frames} 张画面与 ${audioLabel} 录音，其中 ${failedAudioChunks} 段转写失败；点击「立即转写」重试补全，或直接交由 Agent 按画面整理。`;
    }
    return `有 ${failedAudioChunks} 段录音转写失败，点击「立即转写」可重试补全。`;
  }

  if (pendingAudioChunks > 0) {
    if (transcripts > 0 && frames > 0) {
      return `已捕获 ${frames} 张画面与 ${transcripts} 条语音转写，还有 ${pendingAudioChunks} 段录音待转写；点击「立即转写」即可补全。`;
    }
    if (frames > 0) {
      return `已捕获 ${frames} 张画面与${audioLabel ? ` ${audioLabel} ` : ''}录音${
        audioLabel ? '' : '（时长未知）'
      }，还有 ${pendingAudioChunks} 段录音待转写；点击「立即转写」补全，或直接交由 Agent 按画面整理。`;
    }
    return `已录制${audioLabel ? ` ${audioLabel} ` : ''}录音${
      audioLabel ? '' : '（时长未知）'
    }，还有 ${pendingAudioChunks} 段录音待转写；点击「立即转写」即可补全。`;
  }

  if (audioRecordedSeconds > 0 && transcripts === 0) {
    if (frames > 0) {
      return `已捕获 ${frames} 张画面与 ${audioLabel} 录音，文字尚未转写；点击「立即转写」补全语音转写，或直接交由 Agent 按画面整理。`;
    }
    return `已录制 ${audioLabel} 录音，文字尚未转写；点击「立即转写」补全语音转写。`;
  }

  if (hasAudio === true && transcripts === 0 && audioRecordedSeconds <= 0) {
    if (frames > 0) {
      return `已捕获 ${frames} 张画面与录音（时长未知），文字尚未转写；点击「立即转写」补全语音转写，或直接交由 Agent 按画面整理。`;
    }
    return '已录制录音（时长未知），文字尚未转写；点击「立即转写」补全语音转写。';
  }

  if (task.status === 'distilled') {
    if (frames > 0 && transcripts > 0) {
      return `素材已整理完成（${frames} 张画面 · ${transcripts} 条语音转写），可随时回看或继续补充。`;
    }
    if (frames > 0) {
      return `素材已整理完成（${frames} 张画面），可随时回看或继续补充。`;
    }
  }

  if (frames > 0 && transcripts > 0) {
    return `素材已齐备（${frames} 张画面 · ${transcripts} 条语音转写），可直接交由 Agent 或 AI 预整理。`;
  }
  if (frames > 0) {
    return hasAudio === true
      ? `已捕获 ${frames} 张画面与录音（时长未知），可直接交由 Agent 按画面与录音整理。`
      : `已捕获 ${frames} 张画面（无录音），可直接交由 Agent 看图整理。`;
  }
  if (transcripts > 0) {
    return `已完成 ${transcripts} 条语音转写（无画面），可直接交由 Agent 整理或 AI 预整理。`;
  }
  return '还没有捕获到素材，请先打开页面截图或开启录音。';
}

function formatDayMonth(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (dayMatch) return `${dayMatch[2]}-${dayMatch[3]}`;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function kindLabelOf(task: DistillTask): string {
  if (task.kind === 'local_video') return '本地视频';
  if (task.kind === 'web_distill') return '网页视频';
  return '手动摘录';
}

function hasTaskEnvelope(input: BuildUnifiedTaskSummaryInput): input is {
  task: DistillTask;
  stats?: TaskSummaryStatOverrides;
} & TaskSummaryStatOverrides {
  return Boolean(
    input &&
    typeof input === 'object' &&
    'task' in input &&
    (input as { task?: unknown }).task &&
    typeof (input as { task?: unknown }).task === 'object'
  );
}

function resolveOverrides(input: BuildUnifiedTaskSummaryInput): TaskSummaryStatOverrides {
  if (!hasTaskEnvelope(input)) return {};
  const overrides: TaskSummaryStatOverrides = { ...(input.stats ?? {}) };
  for (const key of STAT_OVERRIDE_KEYS) {
    const value = input[key];
    if (value !== undefined) {
      (overrides as Record<string, unknown>)[key] = value;
    }
  }
  return overrides;
}

/**
 * Single source of truth for queue rows and material-detail summaries.
 *
 * Domain-specific lecture wording is intentionally avoided here: use neutral
 * product wording (`语音转写`, `录音`, `伴看笔记`) so local videos, web
 * captures and manual notes all share the exact same copy and structure.
 */
export function buildUnifiedTaskSummary(input: BuildUnifiedTaskSummaryInput): UnifiedTaskSummary {
  const task = hasTaskEnvelope(input) ? input.task : (input as DistillTask);
  const overrides = resolveOverrides(input);

  const frames = clampCount(overrides.frames ?? overrides.frameCount ?? task.frameCount);
  const transcripts = clampCount(
    overrides.transcripts ?? overrides.transcriptCount ?? task.segmentCount
  );
  const pendingAudioChunks = clampCount(overrides.pendingAudioChunks ?? task.pendingAudioChunks);
  const failedAudioChunks = clampCount(overrides.failedAudioChunks ?? task.failedAudioChunks);
  const audioChunkCount = clampCount(overrides.audioChunkCount ?? task.audioChunkCount);

  let audioRecordedSeconds: number;
  if (overrides.audioRecordedSeconds !== undefined) {
    audioRecordedSeconds = clampDurationSeconds(overrides.audioRecordedSeconds);
  } else {
    const structured = clampDurationSeconds(task.audioRecordedSeconds ?? undefined);
    const fromNotes = Math.max(
      parseAudioSecondsFromText(task.coverageNote),
      parseAudioSecondsFromText(task.progressLabel)
    );
    audioRecordedSeconds = structured > 0 ? structured : fromNotes;
  }

  const inferredHasAudio =
    task.hasAudio === true ||
    audioRecordedSeconds > 0 ||
    audioChunkCount > 0 ||
    pendingAudioChunks > 0 ||
    failedAudioChunks > 0;
  const hasAudio = overrides.hasAudio === true || inferredHasAudio;
  const hasForegroundNote = overrides.hasForegroundNote === true;

  const videoDurationLabel = formatTaskDurationLabel(
    resolveAuthoritativeDurationSeconds(task.durationSeconds)
  );
  const audioDurationLabel = formatTaskDurationLabel(audioRecordedSeconds);
  const stats: UnifiedTaskSummaryStats = {
    frames,
    transcripts,
    audioDurationLabel,
    videoDurationLabel,
    hasForegroundNote,
    pendingAudioChunks,
    failedAudioChunks
  };

  const activelyPreparing = task.status === 'preparing' || task.status === 'queued';
  const needsAsrAction =
    !activelyPreparing &&
    (pendingAudioChunks > 0 ||
      failedAudioChunks > 0 ||
      (audioRecordedSeconds > 0 && transcripts === 0) ||
      (hasAudio && transcripts === 0));

  const status = statusPresentation(task);
  const pills = buildSummaryPills(task, stats, audioRecordedSeconds, hasAudio, activelyPreparing);

  const metaParts: string[] = [kindLabelOf(task)];
  if (videoDurationLabel) metaParts.push(videoDurationLabel);
  else if (audioDurationLabel) metaParts.push(`录音 ${audioDurationLabel}`);
  if (frames > 0) metaParts.push(`${frames} 帧`);
  if (transcripts > 0) metaParts.push(`已转写 ${transcripts} 条`);
  if (failedAudioChunks > 0) metaParts.push(`转写失败 ${failedAudioChunks} 段`);
  else if (pendingAudioChunks > 0) metaParts.push(`待转写 ${pendingAudioChunks} 段`);
  const dayLabel = formatDayMonth(task.day || task.createdAt);
  if (dayLabel) metaParts.push(dayLabel);

  return {
    statusLabel: status.label,
    statusTone: status.tone,
    metaParts,
    stats,
    headline: buildSummaryHeadline(task, stats, audioRecordedSeconds, hasAudio),
    pills,
    audioRecordedSeconds,
    hasAudio,
    needsAsrAction,
    technicalDetail: buildTechnicalDetail(task)
  };
}
