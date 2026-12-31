import type { DistillTaskKind, DistillTaskStatus, VideoStorageMode } from './tasks';
import type { TaskHumanSummary, UnifiedTaskSummaryStats } from './taskSummary';

export type {
  TaskHumanSummary,
  TaskSummaryPill,
  TaskSummaryTone,
  UnifiedTaskSummaryStats
} from './taskSummary';

export interface TaskFrameThumb {
  cardId: string;
  anchorSeconds: number | null;
  anchorLabel: string;
  imageUrl: string;
  sourceLabel: string;
}

export interface TaskFramePreview {
  userFrameValue?: 'useful' | 'unnecessary';
  agentFrameValue?: 'useful' | 'unnecessary';
  agentReason?: string | null;
  agentDuplicateOf?: string | null;
  agentUpdatedAt?: string | null;
  cardId: string;
  anchorSeconds: number | null;
  anchorLabel: string;
  imageUrl: string;
  imageRelPath: string;
  sourceLabel: string;
  /** Original page URL recorded on the frame (never a Vault absolute path). */
  courseUrl?: string | null;
  track: 'manual' | 'distill';
  note: string;
  createdAt: string;
  fileExists: boolean;
}

export interface TaskTranscriptLine {
  id: string;
  cardId: string;
  timeSeconds: number | null;
  timeLabel: string;
  text: string;
  sourceLabel: string;
  timeEstimated?: boolean;
  /**
   * False for window-relative transcript lines whose audio window start is
   * unknown: the relative seconds stay visible/copyable but cannot be treated
   * as an absolute course position for web jumping.
   */
  jumpable?: boolean;
}

export interface TaskForegroundNote {
  title: string;
  markdown: string;
  updatedAt: string | null;
}

export interface TaskMaterialSnapshot {
  ok: boolean;
  taskId: string;
  title: string;
  day: string;
  sourceUrl: string;
  packId: string | null;
  kind: DistillTaskKind;
  status: DistillTaskStatus;
  /** ISO time when a resumable interruption was recorded (web-auto only). */
  interruptedAt?: string | null;
  summary: TaskHumanSummary;
  /** Unified KPI stats for the detail-page stat strip. */
  stats?: UnifiedTaskSummaryStats;
  videoStorage?: VideoStorageMode;
  vaultVideoRelPath?: string | null;
  hostedVideoAvailable?: boolean;
  sourceVideoMissing?: boolean;
  /** Safe basename (local video) or domain+path (web source); never a full host path. */
  sourceDisplayName?: string | null;
  /** True only for `web_distill` tasks whose source URL passes safe jump validation. */
  webJumpSupported?: boolean;
  frames: TaskFramePreview[];
  totalFrames: number;
  transcripts: TaskTranscriptLine[];
  totalTranscripts: number;
  audioChunksCount: number;
  /** True when any audio chunk/card exists, even if its duration is unknown. */
  hasAudio?: boolean;
  pendingAudioChunks: number;
  failedAudioChunks: number;
  foregroundNote: TaskForegroundNote | null;
  error?: string;
}

export interface DeleteTaskFrameResult {
  ok: boolean;
  taskId: string;
  cardId: string;
  remainingFrames: number;
  error?: string;
}

export interface BatchDeleteTaskFrameItem {
  cardId: string;
  ok: boolean;
  error?: string;
  remainingFrames?: number;
}

export interface BatchDeleteTaskFramesResult {
  ok: boolean;
  taskId: string;
  okCount: number;
  failCount: number;
  deletedCardIds: string[];
  failedCardIds: string[];
  remainingFrames: number;
  results: BatchDeleteTaskFrameItem[];
  lastError?: string;
  error?: string;
}
