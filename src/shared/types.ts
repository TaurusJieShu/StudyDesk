/**
 * Shared types and pure counting helpers for the unified background batch
 * prepare queue (Item 310 Phase 1 / A1).
 */

export type PrepareBatchStatus = 'running' | 'paused' | 'completed' | 'canceled';

export type PrepareBatchItemRoute = 'auto' | 'download' | 'web';

export type PrepareBatchItemStatus =
  | 'queued'
  | 'downloading'
  | 'recording'
  | 'transcribing'
  | 'done'
  | 'paused'
  | 'needs_action'
  | 'failed'
  | 'skipped'
  | 'canceled';

export type PrepareBatchReasonCode =
  | 'distilled_skipped'
  | 'duplicate_in_batch'
  | 'app_restarted'
  | 'ytdlp_missing'
  | 'needs_login'
  | 'unsupported_direct_download'
  | 'rate_limited'
  | 'captcha_required'
  | 'download_failed'
  | 'download_timeout'
  | 'asr_failed'
  | 'local_file_missing'
  | 'source_invalid'
  | 'web_runner_unavailable'
  | 'web_runner_failed'
  | 'foreground_same_site_yield'
  | 'no_video_detected'
  | 'autoplay_blocked'
  | 'drm_protected'
  | 'canceled_by_user'
  | 'paused_by_user'
  | 'already_ready'
  | 'todo_not_preparable'
  | 'audio_only_asr'
  | (string & {});

export interface PrepareBatchRecord {
  id: string;
  title: string;
  status: PrepareBatchStatus;
  totalCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PrepareBatchItemRecord {
  id: string;
  batchId: string;
  sortOrder: number;
  deskItemId: string | null;
  taskId: string | null;
  /** Redacted/sanitized display URL only; internal downloads look up the raw URL in main. */
  sourceUrl: string;
  canonicalKey: string;
  title: string;
  platformKey: string;
  route: PrepareBatchItemRoute;
  status: PrepareBatchItemStatus;
  reasonCode: PrepareBatchReasonCode | null;
  reasonText: string | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
}

export interface PrepareBatchCounts {
  totalCount: number;
  done: number;
  skipped: number;
  downloading: number;
  recording: number;
  transcribing: number;
  queued: number;
  paused: number;
  needsAction: number;
  failed: number;
  canceled: number;
}

export interface PrepareBatchView extends PrepareBatchRecord {
  counts: PrepareBatchCounts;
  items: PrepareBatchItemRecord[];
  webRunnerAvailable?: boolean;
}

export interface PrepareQueueEnqueueInput {
  source: 'desk' | 'tasks';
  itemIds: string[];
  title?: string;
}

export type PrepareQueueEnqueueResult =
  | {
      ok: true;
      batch: PrepareBatchView | null;
      enqueuedCount: number;
      skippedDistilledCount: number;
      skippedDuplicateCount: number;
      skippedOtherCount: number;
      linkedExistingCount: number;
    }
  | { ok: false; error: string };

export type PrepareQueueActionResult =
  | {
      ok: true;
      batch?: PrepareBatchView | null;
      item?: PrepareBatchItemRecord | null;
    }
  | { ok: false; error: string };

export interface PrepareQueueChangedEvent {
  reason:
    | 'enqueue'
    | 'progress'
    | 'pause'
    | 'resume'
    | 'cancel'
    | 'retry'
    | 'dismiss'
    | 'reconcile'
    | 'runner';
  batchId?: string;
}

export interface PrepareQueueBridgeApi {
  list(): Promise<PrepareBatchView[]>;
  enqueue(input: PrepareQueueEnqueueInput): Promise<PrepareQueueEnqueueResult>;
  pause(batchId: string): Promise<PrepareQueueActionResult>;
  resume(batchId: string): Promise<PrepareQueueActionResult>;
  cancel(batchId: string): Promise<PrepareQueueActionResult>;
  retryItem(itemId: string): Promise<PrepareQueueActionResult>;
  dismissBatch(batchId: string): Promise<PrepareQueueActionResult>;
  onChanged(listener: (event: PrepareQueueChangedEvent) => void): () => void;
}

export interface CreatePrepareBatchInput {
  id?: string;
  title: string;
  status?: PrepareBatchStatus;
  totalCount?: number;
}

export interface CreatePrepareBatchItemInput {
  id?: string;
  batchId?: string;
  sortOrder: number;
  deskItemId?: string | null;
  taskId?: string | null;
  sourceUrl?: string;
  canonicalKey?: string;
  title: string;
  platformKey?: string;
  route?: PrepareBatchItemRoute;
  status?: PrepareBatchItemStatus;
  reasonCode?: PrepareBatchReasonCode | null;
  reasonText?: string | null;
  attempt?: number;
}

export interface UpdatePrepareBatchItemInput {
  taskId?: string | null;
  title?: string;
  sourceUrl?: string;
  platformKey?: string;
  route?: PrepareBatchItemRoute;
  status?: PrepareBatchItemStatus;
  reasonCode?: PrepareBatchReasonCode | null;
  reasonText?: string | null;
  attempt?: number;
}

export interface PrepareQueueReconcileResult {
  pausedBatches: number;
  pausedItems: number;
  keptTranscribing: number;
}

export function computePrepareBatchCounts(
  items: readonly Pick<PrepareBatchItemRecord, 'status'>[]
): PrepareBatchCounts {
  const counts: PrepareBatchCounts = {
    totalCount: items.length,
    done: 0,
    skipped: 0,
    downloading: 0,
    recording: 0,
    transcribing: 0,
    queued: 0,
    paused: 0,
    needsAction: 0,
    failed: 0,
    canceled: 0
  };
  for (const item of items) {
    switch (item.status) {
      case 'done':
        counts.done += 1;
        break;
      case 'skipped':
        counts.skipped += 1;
        break;
      case 'downloading':
        counts.downloading += 1;
        break;
      case 'recording':
        counts.recording += 1;
        break;
      case 'transcribing':
        counts.transcribing += 1;
        break;
      case 'queued':
        counts.queued += 1;
        break;
      case 'paused':
        counts.paused += 1;
        break;
      case 'needs_action':
        counts.needsAction += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'canceled':
        counts.canceled += 1;
        break;
    }
  }
  return counts;
}

export function prepareBatchCountsSum(counts: PrepareBatchCounts): number {
  return (
    counts.done +
    counts.skipped +
    counts.downloading +
    counts.recording +
    counts.transcribing +
    counts.queued +
    counts.paused +
    counts.needsAction +
    counts.failed +
    counts.canceled
  );
}

/**
 * Formats a compact, strictly self-consistent status summary where the sum of
 * all rendered buckets equals `counts.totalCount`.
 */
export function formatPrepareBatchSummaryText(counts: PrepareBatchCounts): string {
  const parts: string[] = [];
  if (counts.done > 0) parts.push(`已完成 ${counts.done}`);
  if (counts.downloading > 0) parts.push(`下载 ${counts.downloading}`);
  if (counts.recording > 0) parts.push(`录采 ${counts.recording}`);
  if (counts.transcribing > 0) parts.push(`转写 ${counts.transcribing}`);
  if (counts.queued > 0) parts.push(`排队 ${counts.queued}`);
  if (counts.paused > 0) parts.push(`已暂停 ${counts.paused}`);
  if (counts.needsAction > 0) parts.push(`需处理 ${counts.needsAction}`);
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`);
  if (counts.skipped > 0) parts.push(`跳过 ${counts.skipped}`);
  if (counts.canceled > 0) parts.push(`已取消 ${counts.canceled}`);
  return parts.length > 0 ? parts.join(' · ') : `共 ${counts.totalCount} 项`;
}

export function formatPrepareEnqueueToast(
  result: Extract<PrepareQueueEnqueueResult, { ok: true }>
): string {
  const parts: string[] = [];
  if (result.enqueuedCount > 0) {
    parts.push(`已加入后台备料队列 · ${result.enqueuedCount} 项`);
  } else {
    parts.push('未新增待备料项');
  }
  const notes: string[] = [];
  if (result.skippedDistilledCount > 0) notes.push(`跳过 ${result.skippedDistilledCount} 项已蒸馏`);
  if (result.skippedDuplicateCount > 0) notes.push(`去重 ${result.skippedDuplicateCount} 项`);
  if (result.linkedExistingCount > 0) notes.push(`衔接 ${result.linkedExistingCount} 项已有任务`);
  if (result.skippedOtherCount > 0) notes.push(`排除 ${result.skippedOtherCount} 项`);
  return notes.length > 0 ? `${parts[0]}（${notes.join('，')}）` : parts[0]!;
}
