import type { TaskStore } from '../../core/taskStore';
import type { DeskInternalStartItem } from '../../entities/desk/service';
import { parseWebSource } from '../../entities/desk/sourceIdentity';
import {
  isTaskAwaitingStrategy,
  type DistillTask,
  type DistillTaskActionResult
} from '../../shared/tasks';
import {
  computePrepareBatchCounts,
  type CreatePrepareBatchItemInput,
  type PrepareBatchItemRecord,
  type PrepareBatchItemRoute,
  type PrepareBatchRecord,
  type PrepareBatchView,
  type PrepareQueueActionResult,
  type PrepareQueueChangedEvent,
  type PrepareQueueEnqueueInput,
  type PrepareQueueEnqueueResult,
  type PrepareQueueReconcileResult,
  type PrepareBatchReasonCode
} from '../../shared/types';
import { canonicalizeLessonUrl, sanitizeUrlCredentialsInText } from '../../shared/url';
import { sanitizeUserErrorSummary } from '../../shared/sanitizeError';
import { redactUrlForLog } from '../../shared/webSourceJump';
import { classifyDownloadFailure, type QueuePreparedResult } from './service';

/**
 * Reserved contract for Item 310 Phase 2 (A2): hidden background browser
 * prepare runner plugged into the 1-way `web` slot.
 */
export interface BackgroundWebPrepareRunResult {
  ok: boolean;
  taskId?: string | null;
  needsOfflineAsr?: boolean;
  needsAction?: boolean;
  paused?: boolean;
  yielded?: boolean;
  reasonCode?: PrepareBatchReasonCode | null;
  reasonText?: string | null;
  rateLimited?: boolean;
  error?: string | null;
}

export interface BackgroundWebPrepareRunner {
  isAvailable(): boolean;
  shouldDeferPlatform?(platformKey: string): { defer: boolean; reasonText?: string } | null;
  runItem(
    item: PrepareBatchItemRecord & { rawSourceUrl: string | null },
    signal: AbortSignal,
    hooks?: {
      onTaskBound?: (taskId: string, captureSessionId: string) => void;
      onCancelled?: () => void;
    }
  ): Promise<BackgroundWebPrepareRunResult>;
}

export interface PrepareQueueDeskResolver {
  lookupStartItemInternal(input: {
    itemId?: unknown;
    sourceKey?: unknown;
  }): { ok: true; result: DeskInternalStartItem | null } | { ok: false; error: string };
  resolveStartDistill?(itemId: string): Promise<
    | {
        ok: true;
        target: {
          itemId: string;
          kind: 'web_video' | 'local_video';
          title: string;
          sourceKey: string | null;
          sourceUrl: string | null;
          localPath: string | null;
          vaultRelPath?: string | null;
          relativeDir?: string | null;
          sha256?: string | null;
          bytes?: number | null;
          existingTaskId?: string | null;
          retryable?: boolean;
        };
      }
    | { ok: false; code?: string; error: string }
  >;
}

export interface PrepareQueueDownloadRequest {
  item: PrepareBatchItemRecord;
  rawSourceUrl: string | null;
  localPath: string | null;
  trustedLocal?: {
    relativeDir?: string | null;
    expectedSha256?: string | null;
    expectedBytes?: number | null;
    retryTaskId?: string | null;
  };
  signal: AbortSignal;
  abortMode: 'pause' | 'cancel';
}

export interface PrepareQueueSchedulerDeps {
  taskStore: TaskStore;
  deskService?: PrepareQueueDeskResolver | null;
  downloadAndSplit: (request: PrepareQueueDownloadRequest) => Promise<QueuePreparedResult>;
  runOfflineAsr: (
    taskId: string,
    options?: { signal?: AbortSignal; abortMode?: 'pause' | 'cancel' }
  ) => Promise<DistillTaskActionResult>;
  cancelTask?: (taskId: string) => void;
  webRunner?: BackgroundWebPrepareRunner | null;
  onChanged?: (event: PrepareQueueChangedEvent) => void;
  onNotify?: (tone: 'info' | 'success' | 'error', text: string) => void;
  maxDownloadConcurrency?: number;
  maxDownloadPerPlatform?: number;
  maxAsrConcurrency?: number;
  maxWebConcurrency?: number;
  now?: () => Date;
}

const DISTILLED_DESK_STATUSES = new Set([
  'video_distilled',
  'video_distilled_note_missing',
  'video_distilled_conflict'
]);

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  bilibili: 'B 站',
  youtube: 'YouTube',
  douyin: '抖音',
  coursera: 'Coursera',
  icourse163: '中国大学 MOOC',
  local: '本地视频',
  generic: '该平台'
};

export function platformLabelForKey(platformKey: string): string {
  return PLATFORM_LABELS[platformKey] ?? (platformKey || '该平台');
}

export function platformKeyForSource(
  rawUrl: string | null | undefined,
  kind: 'web_video' | 'local_video' | 'web_distill' | 'manual_notes'
): string {
  if (kind === 'local_video') return 'local';
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return 'generic';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host === 'b23.tv' || host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      return 'bilibili';
    }
    if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) {
      return 'youtube';
    }
    if (host === 'douyin.com' || host.endsWith('.douyin.com')) return 'douyin';
    if (host === 'coursera.org' || host.endsWith('.coursera.org')) return 'coursera';
    if (host === 'icourse163.org' || host.endsWith('.icourse163.org')) return 'icourse163';
    return host.replace(/^www\./, '') || 'generic';
  } catch {
    return 'generic';
  }
}

export function sanitizeQueueText(raw: string | null | undefined, maxLen = 160): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeUrlCredentialsInText(raw);
  return sanitizeUserErrorSummary(cleaned, maxLen) || '';
}

export function sanitizeQueueDisplayUrl(rawUrl: string | null | undefined): string {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const sanitized = redactUrlForLog(raw);
    if (!sanitized || sanitized === '[url]') {
      const parsed = new URL(raw);
      return `${parsed.origin}${parsed.pathname}`;
    }
    return sanitized;
  } catch {
    return '';
  }
}

function isInterruptedWebCaptureTask(task: DistillTask | null | undefined): boolean {
  if (!task || task.kind !== 'web_distill') return false;
  if (isTaskAwaitingStrategy(task)) return false;
  if (task.status !== 'preparing') return false;
  if (!task.interruptedAt) return false;
  return task.source !== 'download_url';
}

function taskNeedsOnlyOfflineAsr(task: DistillTask | null | undefined): boolean {
  if (!task || task.status === 'distilled' || task.status === 'cancelled') return false;
  if (isTaskAwaitingStrategy(task)) return false;
  // #03: Interrupted capture tasks (interruptedAt set and not explicitly ended)
  // MUST resume capture first instead of short-circuiting to offline ASR.
  if (task.interruptedAt) return false;
  if ((task.pendingAudioChunks ?? 0) > 0) return true;
  if ((task.failedAudioChunks ?? 0) > 0 && task.hasAudio === true) return true;
  if (
    task.hasAudio === true &&
    (task.segmentCount ?? 0) === 0 &&
    task.status !== 'queued' &&
    task.status !== 'preparing'
  ) {
    return true;
  }
  return false;
}

function taskAlreadyReadyWithoutPendingAsr(task: DistillTask | null | undefined): boolean {
  if (!task || task.status !== 'ready_for_agent') return false;
  if (isTaskAwaitingStrategy(task)) return false;
  return !taskNeedsOnlyOfflineAsr(task);
}

function canonicalKeyForWebUrl(rawUrl: string | null | undefined): string | null {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return null;
  const parsed = parseWebSource(raw);
  if (parsed.ok) return parsed.sourceKey;
  const canonical = canonicalizeLessonUrl(raw);
  return canonical ? `web:url:${canonical}` : null;
}

function defaultBatchTitle(now: Date, customTitle?: string): string {
  const trimmed = typeof customTitle === 'string' ? sanitizeQueueText(customTitle, 64) : '';
  if (trimmed) return trimmed;
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  const minute = String(now.getMinutes()).padStart(2, '0');
  return `批量备料 · ${month}-${day} ${hour}:${minute}`;
}

interface ActiveSlotEntry {
  itemId: string;
  batchId: string;
  platformKey: string;
  controller: AbortController;
}

/**
 * Unified background batch prepare scheduler:
 * - Persists batches/items in SQLite (`prepare_batches` / `prepare_batch_items`)
 *   without creating fake `distill_tasks` rows up front.
 * - True concurrency limits held until real async work finishes:
 *     download/split: max 2 global, max 1 per platformKey
 *     offline ASR:    max 1 global (overlaps in pipeline with downloads)
 *     web runner:     max 1 global (reserved for A2 hidden window runner)
 * - Rate-limit breaker pauses remaining queued items of the same platformKey
 *   only, letting other platforms and local videos continue unaffected.
 */
export class PrepareQueueScheduler {
  private readonly taskStore: TaskStore;
  private readonly deskService: PrepareQueueDeskResolver | null;
  private readonly downloadAndSplit: PrepareQueueSchedulerDeps['downloadAndSplit'];
  private readonly runOfflineAsrFn: PrepareQueueSchedulerDeps['runOfflineAsr'];
  private readonly onChanged?: (event: PrepareQueueChangedEvent) => void;
  private readonly onNotify?: (tone: 'info' | 'success' | 'error', text: string) => void;
  private readonly maxDownloadConcurrency: number;
  private readonly maxDownloadPerPlatform: number;
  private readonly maxAsrConcurrency: number;
  private readonly maxWebConcurrency: number;
  private readonly now: () => Date;

  private webRunner: BackgroundWebPrepareRunner | null;
  private readonly activeDownloads = new Map<string, ActiveSlotEntry>();
  private readonly activeWeb = new Map<string, ActiveSlotEntry>();
  private readonly activeAsr = new Map<string, ActiveSlotEntry>();
  private readonly abortModes = new Map<string, 'pause' | 'cancel'>();
  private readonly singleItemRetryIds = new Set<string>();
  private readonly yieldedItemIds = new Set<string>();
  private foregroundPlatformKey: string | null = null;
  private readonly asrQueue: string[] = [];
  private readonly webFallbackQueue: string[] = [];
  private readonly webAttemptedIds = new Set<string>();
  private readonly pausedPlatforms = new Map<
    string,
    { reasonCode: PrepareBatchReasonCode; reasonText: string }
  >();
  private readonly notifiedPlatformBreaks = new Set<string>();
  private pumping = false;
  private repumpRequested = false;
  private shuttingDown = false;

  constructor(deps: PrepareQueueSchedulerDeps) {
    this.taskStore = deps.taskStore;
    this.deskService = deps.deskService ?? null;
    this.downloadAndSplit = deps.downloadAndSplit;
    this.runOfflineAsrFn = deps.runOfflineAsr;
    this.webRunner = deps.webRunner ?? null;
    this.onChanged = deps.onChanged;
    this.onNotify = deps.onNotify;
    this.maxDownloadConcurrency = Math.max(1, deps.maxDownloadConcurrency ?? 2);
    this.maxDownloadPerPlatform = Math.max(1, deps.maxDownloadPerPlatform ?? 1);
    this.maxAsrConcurrency = Math.max(1, deps.maxAsrConcurrency ?? 1);
    this.maxWebConcurrency = Math.max(1, deps.maxWebConcurrency ?? 1);
    this.now = deps.now ?? (() => new Date());
  }

  /** Allows A2 to attach or detach the hidden-window background web runner. */
  setWebRunner(runner: BackgroundWebPrepareRunner | null): void {
    this.webRunner = runner;
    this.emitChanged('runner');
  }

  isWebRunnerAvailable(): boolean {
    try {
      return Boolean(this.webRunner?.isAvailable());
    } catch {
      return false;
    }
  }

  /**
   * Notifies the scheduler which web `platformKey` is currently open/playing
   * in the foreground workbench. Same-site background web tasks yield
   * gracefully (saving Item 301 resumable state); other sites keep running.
   */
  notifyForegroundPlatform(platformKey: string | null): void {
    const normalized =
      typeof platformKey === 'string' && platformKey.trim() && platformKey !== 'local'
        ? platformKey.trim().toLowerCase()
        : null;
    if (normalized === this.foregroundPlatformKey) return;
    const previous = this.foregroundPlatformKey;
    this.foregroundPlatformKey = normalized;

    // 1. Gracefully pause any active background web recording on the same platform.
    if (normalized) {
      for (const entry of this.activeWeb.values()) {
        if (entry.platformKey !== normalized) continue;
        this.yieldedItemIds.add(entry.itemId);
        this.abortModes.set(entry.itemId, 'pause');
        entry.controller.abort();
      }
      // Mark queued deferred items immediately so the UI explains why they wait.
      const runningBatches = this.taskStore
        .listPrepareBatches()
        .filter((batch) => batch.status === 'running');
      for (const batch of runningBatches) {
        let touched = false;
        const items = this.taskStore.listPrepareBatchItems(batch.id);
        for (const item of items) {
          if (
            item.status === 'queued' &&
            item.platformKey === normalized &&
            (item.route === 'web' || this.webFallbackQueue.includes(item.id))
          ) {
            if (item.reasonCode !== 'foreground_same_site_yield') {
              this.taskStore.updatePrepareBatchItem(item.id, {
                reasonCode: 'foreground_same_site_yield',
                reasonText: '前台正在看同站课程，已让行'
              });
              touched = true;
            }
          }
        }
        if (touched) this.emitChanged('progress', batch.id);
      }
    }

    // 2. When leaving the previous platform, clear stale yield notices on queued items and re-pump.
    if (previous && previous !== normalized) {
      const batches = this.taskStore.listPrepareBatches();
      for (const batch of batches) {
        if (batch.status !== 'running') continue;
        let touched = false;
        const items = this.taskStore.listPrepareBatchItems(batch.id);
        for (const item of items) {
          if (
            item.status === 'queued' &&
            item.platformKey === previous &&
            item.reasonCode === 'foreground_same_site_yield'
          ) {
            this.taskStore.updatePrepareBatchItem(item.id, {
              reasonCode: null,
              reasonText: null
            });
            touched = true;
          }
        }
        if (touched) this.emitChanged('progress', batch.id);
      }
      this.pump();
    }
  }

  getForegroundPlatform(): string | null {
    return this.foregroundPlatformKey;
  }

  private isPlatformYieldedToForeground(platformKey: string): boolean {
    if (!platformKey || platformKey === 'local') return false;
    if (this.foregroundPlatformKey && this.foregroundPlatformKey === platformKey.toLowerCase()) {
      return true;
    }
    try {
      return this.webRunner?.shouldDeferPlatform?.(platformKey)?.defer === true;
    } catch {
      return false;
    }
  }

  /** Safe startup reconciliation: never auto-launches network/web work. */
  reconcileOnStartup(): PrepareQueueReconcileResult {
    const result = this.taskStore.reconcilePrepareQueueOnStartup();
    if (result.pausedBatches > 0 || result.pausedItems > 0 || result.keptTranscribing > 0) {
      this.emitChanged('reconcile');
    }
    return result;
  }

  listBatches(): PrepareBatchView[] {
    const batches = this.taskStore.listPrepareBatches();
    const allItems = this.taskStore.listAllPrepareBatchItems();
    const byBatch = new Map<string, PrepareBatchItemRecord[]>();
    for (const item of allItems) {
      const list = byBatch.get(item.batchId);
      if (list) list.push(item);
      else byBatch.set(item.batchId, [item]);
    }
    const webRunnerAvailable = this.isWebRunnerAvailable();
    return batches.map((batch) => this.buildBatchView(batch, byBatch.get(batch.id) ?? [], webRunnerAvailable));
  }

  getBatchView(batchId: string): PrepareBatchView | null {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch) return null;
    const items = this.taskStore.listPrepareBatchItems(batchId);
    return this.buildBatchView(batch, items, this.isWebRunnerAvailable());
  }

  enqueue(input: PrepareQueueEnqueueInput): PrepareQueueEnqueueResult {
    if (this.shuttingDown) {
      return { ok: false, error: '应用正在退出，暂不接受新备料批次' };
    }
    if (!input || (input.source !== 'desk' && input.source !== 'tasks')) {
      return { ok: false, error: '无效的备料来源' };
    }
    if (!Array.isArray(input.itemIds) || input.itemIds.length === 0) {
      return { ok: false, error: '请先选择至少 1 项待备料内容' };
    }
    const seenIds = new Set<string>();
    const orderedIds: string[] = [];
    let skippedDuplicateCount = 0;
    for (const rawId of input.itemIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      if (seenIds.has(trimmed)) {
        skippedDuplicateCount += 1;
        continue;
      }
      seenIds.add(trimmed);
      orderedIds.push(trimmed);
    }
    if (orderedIds.length === 0) {
      return { ok: false, error: '未包含有效条目 ID' };
    }

    const itemsToCreate: CreatePrepareBatchItemInput[] = [];
    const seenCanonical = new Set<string>();
    let enqueuedCount = 0;
    let skippedDistilledCount = 0;
    let skippedOtherCount = 0;
    let linkedExistingCount = 0;
    let inferredProjectName: string | null = null;
    let mixedProjects = false;

    for (const sourceId of orderedIds) {
      if (input.source === 'desk') {
        const looked = this.deskService?.lookupStartItemInternal({ itemId: sourceId });
        if (!looked || !looked.ok || !looked.result) {
          skippedOtherCount += 1;
          continue;
        }
        const { item, rawSourceUrl, canonicalSourceKey } = looked.result;
        if (item.kind === 'todo') {
          skippedOtherCount += 1;
          continue;
        }
        if (item.projectName) {
          if (inferredProjectName === null) inferredProjectName = item.projectName;
          else if (inferredProjectName !== item.projectName) mixedProjects = true;
        }
        const canonicalKey =
          canonicalSourceKey ??
          (item.kind === 'web_video'
            ? (canonicalKeyForWebUrl(rawSourceUrl ?? item.sourceUrl) ?? `desk:${item.id}`)
            : item.sha256
              ? `local:sha256:${item.sha256}`
              : `desk:${item.id}`);
        if (seenCanonical.has(canonicalKey)) {
          skippedDuplicateCount += 1;
          continue;
        }
        seenCanonical.add(canonicalKey);

        const linkedTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
        const distilled =
          DISTILLED_DESK_STATUSES.has(item.status) ||
          Boolean(item.distilledAt) ||
          linkedTask?.status === 'distilled';
        const displayUrl = sanitizeQueueDisplayUrl(rawSourceUrl ?? item.sourceUrl);
        const safeTitle = sanitizeQueueText(item.title, 120) || '未命名视频';
        const platformKey = platformKeyForSource(rawSourceUrl ?? item.sourceUrl, item.kind);
        const route: PrepareBatchItemRoute = item.kind === 'local_video' ? 'download' : 'auto';

        if (distilled) {
          skippedDistilledCount += 1;
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: item.id,
            taskId: linkedTask?.id ?? item.taskId ?? null,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'skipped',
            reasonCode: 'distilled_skipped',
            reasonText: '已蒸馏跳过'
          });
          continue;
        }

        if (linkedTask && isTaskAwaitingStrategy(linkedTask)) {
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: item.id,
            taskId: linkedTask.id,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'paused',
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略'
          });
          linkedExistingCount += 1;
          continue;
        }

        if (linkedTask && taskAlreadyReadyWithoutPendingAsr(linkedTask)) {
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: item.id,
            taskId: linkedTask.id,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'done',
            reasonCode: 'already_ready',
            reasonText: '素材已备好，待蒸馏'
          });
          linkedExistingCount += 1;
          continue;
        }

        const interruptedWeb = Boolean(linkedTask && isInterruptedWebCaptureTask(linkedTask));
        const audioOnlyAsr = Boolean(linkedTask && taskNeedsOnlyOfflineAsr(linkedTask));
        if (linkedTask && (interruptedWeb || audioOnlyAsr || linkedTask.interruptedAt || linkedTask.status === 'preparing')) {
          linkedExistingCount += 1;
        }
        enqueuedCount += 1;
        itemsToCreate.push({
          sortOrder: itemsToCreate.length,
          deskItemId: item.id,
          taskId: linkedTask?.id ?? item.taskId ?? null,
          sourceUrl: displayUrl,
          canonicalKey,
          title: safeTitle,
          platformKey,
          route: interruptedWeb ? 'web' : route,
          status: 'queued',
          reasonCode: audioOnlyAsr ? 'audio_only_asr' : null,
          reasonText: interruptedWeb
            ? '已中断，排队续录剩余内容'
            : audioOnlyAsr
              ? '已有音频，排队离线转写'
              : null
        });
      } else {
        const task = this.taskStore.getTask(sourceId);
        if (!task || task.archivedAt) {
          skippedOtherCount += 1;
          continue;
        }
        const canonicalKey =
          task.kind === 'local_video'
            ? task.vaultVideoSha256
              ? `local:sha256:${task.vaultVideoSha256}`
              : `local:task:${task.id}`
            : task.kind === 'web_distill'
              ? (canonicalKeyForWebUrl(task.sourceUrl) ?? `task:${task.id}`)
              : `task:${task.id}`;
        if (seenCanonical.has(canonicalKey)) {
          skippedDuplicateCount += 1;
          continue;
        }
        seenCanonical.add(canonicalKey);

        const displayUrl = sanitizeQueueDisplayUrl(task.sourceUrl);
        const safeTitle = sanitizeQueueText(task.title, 120) || '未命名任务';
        const platformKey = platformKeyForSource(task.sourceUrl, task.kind);
        const route: PrepareBatchItemRoute = task.kind === 'local_video' ? 'download' : 'auto';

        if (task.status === 'distilled') {
          skippedDistilledCount += 1;
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: null,
            taskId: task.id,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'skipped',
            reasonCode: 'distilled_skipped',
            reasonText: '已蒸馏跳过'
          });
          continue;
        }

        if (isTaskAwaitingStrategy(task)) {
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: null,
            taskId: task.id,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'paused',
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略'
          });
          linkedExistingCount += 1;
          continue;
        }

        if (taskAlreadyReadyWithoutPendingAsr(task)) {
          itemsToCreate.push({
            sortOrder: itemsToCreate.length,
            deskItemId: null,
            taskId: task.id,
            sourceUrl: displayUrl,
            canonicalKey,
            title: safeTitle,
            platformKey,
            route,
            status: 'done',
            reasonCode: 'already_ready',
            reasonText: '素材已备好，待蒸馏'
          });
          linkedExistingCount += 1;
          continue;
        }

        const interruptedWeb = isInterruptedWebCaptureTask(task);
        const audioOnlyAsr = taskNeedsOnlyOfflineAsr(task);
        if (interruptedWeb || audioOnlyAsr || task.interruptedAt || task.status === 'preparing') {
          linkedExistingCount += 1;
        }
        enqueuedCount += 1;
        itemsToCreate.push({
          sortOrder: itemsToCreate.length,
          deskItemId: null,
          taskId: task.id,
          sourceUrl: displayUrl,
          canonicalKey,
          title: safeTitle,
          platformKey,
          route: interruptedWeb ? 'web' : route,
          status: 'queued',
          reasonCode: audioOnlyAsr ? 'audio_only_asr' : null,
          reasonText: interruptedWeb
            ? '已中断，排队续录剩余内容'
            : audioOnlyAsr
              ? '已有音频，排队离线转写'
              : null
        });
      }
    }

    if (itemsToCreate.length === 0) {
      return {
        ok: true,
        batch: null,
        enqueuedCount: 0,
        skippedDistilledCount,
        skippedDuplicateCount,
        skippedOtherCount,
        linkedExistingCount
      };
    }

    const customTitle =
      input.title ??
      (inferredProjectName && !mixedProjects ? `${inferredProjectName} · 批量备料` : undefined);
    const hasRunnable = enqueuedCount > 0;
    const hasPausedOnly = !hasRunnable && itemsToCreate.some((item) => item.status === 'paused');
    const { batch, items } = this.taskStore.createPrepareBatch(
      {
        title: defaultBatchTitle(this.now(), customTitle),
        status: hasRunnable ? 'running' : hasPausedOnly ? 'paused' : 'completed',
        totalCount: itemsToCreate.length
      },
      itemsToCreate
    );
    const view = this.buildBatchView(batch, items, this.isWebRunnerAvailable());
    this.emitChanged('enqueue', batch.id);
    if (hasRunnable) this.pump();
    return {
      ok: true,
      batch: view,
      enqueuedCount,
      skippedDistilledCount,
      skippedDuplicateCount,
      skippedOtherCount,
      linkedExistingCount
    };
  }

  pause(batchId: string): PrepareQueueActionResult {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch) return { ok: false, error: '备料批次不存在' };
    if (batch.status === 'completed' || batch.status === 'canceled') {
      return { ok: false, error: '该批次已结束，无法暂停' };
    }
    this.taskStore.updatePrepareBatchStatus(batchId, 'paused');
    // Abort any in-flight work for this batch gently with mode='pause'.
    for (const map of [this.activeDownloads, this.activeWeb, this.activeAsr]) {
      for (const entry of map.values()) {
        if (entry.batchId !== batchId) continue;
        this.singleItemRetryIds.delete(entry.itemId);
        this.abortModes.set(entry.itemId, 'pause');
        entry.controller.abort();
      }
    }
    for (const item of this.taskStore.listPrepareBatchItems(batchId)) {
      this.singleItemRetryIds.delete(item.id);
    }
    // Remove queued ASR/web fallback entries belonging to this batch; they stay recoverable.
    this.removeBatchFromInMemoryQueues(batchId);
    const updated = this.getBatchView(batchId);
    this.emitChanged('pause', batchId);
    return { ok: true, batch: updated };
  }

  resume(batchId: string): PrepareQueueActionResult {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch) return { ok: false, error: '备料批次不存在' };
    if (batch.status === 'completed' || batch.status === 'canceled') {
      return { ok: false, error: '该批次已结束，无法继续' };
    }
    const items = this.taskStore.listPrepareBatchItems(batchId);
    const platformsToClear = new Set<string>();
    for (const item of items) {
      if (item.status === 'paused') {
        const linkedTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
        if (linkedTask && isTaskAwaitingStrategy(linkedTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'paused',
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略'
          });
          continue;
        }
        platformsToClear.add(item.platformKey);
        if (linkedTask && isInterruptedWebCaptureTask(linkedTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'queued',
            route: 'web',
            reasonCode: null,
            reasonText: '恢复后台网页续录'
          });
        } else if (linkedTask && taskNeedsOnlyOfflineAsr(linkedTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'transcribing',
            reasonCode: 'audio_only_asr',
            reasonText: '恢复离线转写'
          });
          this.enqueueAsrId(item.id);
        } else {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'queued',
            reasonCode: null,
            reasonText: null
          });
        }
      } else if (item.status === 'transcribing' && !this.activeAsr.has(item.id)) {
        const linkedTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
        if (linkedTask && isTaskAwaitingStrategy(linkedTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'paused',
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略'
          });
        } else if (linkedTask && isInterruptedWebCaptureTask(linkedTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'queued',
            route: 'web',
            reasonCode: null,
            reasonText: '恢复后台网页续录'
          });
        } else {
          this.enqueueAsrId(item.id);
        }
      }
    }
    for (const platformKey of platformsToClear) {
      this.pausedPlatforms.delete(platformKey);
      this.notifiedPlatformBreaks.delete(platformKey);
    }
    this.taskStore.updatePrepareBatchStatus(batchId, 'running');
    this.reconcileBatchStatus(batchId);
    this.emitChanged('resume', batchId);
    this.pump();
    return { ok: true, batch: this.getBatchView(batchId) };
  }

  cancel(batchId: string): PrepareQueueActionResult {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch) return { ok: false, error: '备料批次不存在' };
    this.taskStore.updatePrepareBatchStatus(batchId, 'canceled');
    this.removeBatchFromInMemoryQueues(batchId);

    const activeItemIds = new Set<string>();
    for (const map of [this.activeDownloads, this.activeWeb, this.activeAsr]) {
      for (const entry of map.values()) {
        if (entry.batchId !== batchId) continue;
        activeItemIds.add(entry.itemId);
        this.abortModes.set(entry.itemId, 'cancel');
        entry.controller.abort();
      }
    }
    const items = this.taskStore.listPrepareBatchItems(batchId);
    for (const item of items) {
      this.singleItemRetryIds.delete(item.id);
      if (
        item.status === 'queued' ||
        item.status === 'paused' ||
        item.status === 'transcribing' ||
        item.status === 'downloading' ||
        item.status === 'recording'
      ) {
        if (!activeItemIds.has(item.id)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'canceled',
            reasonCode: 'canceled_by_user',
            reasonText: '已取消'
          });
        }
        // #02: Only abort active slot handles actually owned/launched by this batch
        // (handled via controller.abort() above). Never invoke global cancelTask(item.taskId)
        // on queued or borrowed linked tasks, which could kill an unrelated foreground recording.
      }
    }
    this.emitChanged('cancel', batchId);
    return { ok: true, batch: this.getBatchView(batchId) };
  }

  retryItem(itemId: string): PrepareQueueActionResult {
    const item = this.taskStore.getPrepareBatchItem(itemId);
    if (!item) return { ok: false, error: '备料项不存在' };
    if (
      item.status !== 'failed' &&
      item.status !== 'needs_action' &&
      item.status !== 'paused' &&
      item.status !== 'canceled'
    ) {
      return { ok: false, error: '当前状态无需重试' };
    }
    this.webAttemptedIds.delete(item.id);
    this.yieldedItemIds.delete(item.id);
    const batch = this.taskStore.getPrepareBatch(item.batchId);
    const keepBatchPaused = batch?.status === 'paused';
    if (!keepBatchPaused) {
      this.pausedPlatforms.delete(item.platformKey);
      this.notifiedPlatformBreaks.delete(item.platformKey);
    }

    const linkedTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
    if (linkedTask && isTaskAwaitingStrategy(linkedTask)) {
      return { ok: false, error: '该任务正在等待预采样策略确认，请先继续采集或取消该预采样任务' };
    }
    if (linkedTask?.status === 'distilled') {
      const updated = this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'skipped',
        reasonCode: 'distilled_skipped',
        reasonText: '已蒸馏跳过'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('retry', item.batchId);
      return { ok: true, batch: this.getBatchView(item.batchId), item: updated };
    }

    let updated: PrepareBatchItemRecord | null;
    if (linkedTask && isInterruptedWebCaptureTask(linkedTask)) {
      updated = this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'queued',
        route: 'web',
        reasonCode: null,
        reasonText: '重试后台网页续录'
      });
    } else if (linkedTask && taskNeedsOnlyOfflineAsr(linkedTask)) {
      updated = this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'transcribing',
        reasonCode: 'audio_only_asr',
        reasonText: '重试离线转写'
      });
      this.enqueueAsrId(item.id);
    } else {
      updated = this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'queued',
        reasonCode: null,
        reasonText: null
      });
    }
    if (keepBatchPaused) {
      // #09: Authorize ONLY this retried item without flipping the paused batch
      // to `running` or unleashing sibling queued items.
      this.singleItemRetryIds.add(item.id);
    } else {
      this.taskStore.updatePrepareBatchStatus(item.batchId, 'running');
    }
    this.emitChanged('retry', item.batchId);
    this.pump();
    return { ok: true, batch: this.getBatchView(item.batchId), item: updated };
  }

  dismissBatch(batchId: string): PrepareQueueActionResult {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch) return { ok: false, error: '备料批次不存在' };
    if (batch.status === 'running') {
      return { ok: false, error: '请先暂停或取消运行中的批次再移除记录' };
    }
    for (const map of [this.activeDownloads, this.activeWeb, this.activeAsr]) {
      for (const entry of map.values()) {
        if (entry.batchId === batchId) {
          return { ok: false, error: '该批次仍有收尾中的任务，请稍候再移除' };
        }
      }
    }
    this.removeBatchFromInMemoryQueues(batchId);
    this.taskStore.deletePrepareBatch(batchId);
    this.emitChanged('dismiss', batchId);
    return { ok: true, batch: null };
  }

  pauseAllForShutdown(): void {
    this.shuttingDown = true;
    const batches = this.taskStore.listPrepareBatches();
    for (const batch of batches) {
      if (batch.status !== 'running') continue;
      this.taskStore.updatePrepareBatchStatus(batch.id, 'paused');
    }
    for (const map of [this.activeDownloads, this.activeWeb, this.activeAsr]) {
      for (const entry of map.values()) {
        this.abortModes.set(entry.itemId, 'pause');
        entry.controller.abort();
      }
    }
    this.asrQueue.length = 0;
    this.webFallbackQueue.length = 0;
  }

  /** Test helper / diagnostics: snapshot of currently occupied concurrency slots. */
  getActiveSlotCounts(): { downloads: number; web: number; asr: number } {
    return {
      downloads: this.activeDownloads.size,
      web: this.activeWeb.size,
      asr: this.activeAsr.size
    };
  }

  /** Triggers scheduling cycle without breaking active slot invariants. */
  pump(): void {
    if (this.shuttingDown) return;
    if (this.pumping) {
      this.repumpRequested = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repumpRequested = false;
        this.dispatchAsrSlots();
        this.dispatchWebSlots();
        this.dispatchDownloadSlots();
      } while (this.repumpRequested && !this.shuttingDown);
    } finally {
      this.pumping = false;
    }
  }

  private dispatchAsrSlots(): void {
    while (this.activeAsr.size < this.maxAsrConcurrency && this.asrQueue.length > 0) {
      const itemId = this.asrQueue.shift()!;
      if (this.activeAsr.has(itemId)) continue;
      const item = this.taskStore.getPrepareBatchItem(itemId);
      if (!item) {
        this.singleItemRetryIds.delete(itemId);
        continue;
      }
      const batch = this.taskStore.getPrepareBatch(item.batchId);
      const isSingleAuthorized = this.singleItemRetryIds.has(item.id);
      if (!batch || (batch.status !== 'running' && !isSingleAuthorized)) continue;
      if (item.status !== 'transcribing' && item.status !== 'queued') continue;
      if (!item.taskId) {
        this.singleItemRetryIds.delete(item.id);
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'failed',
          reasonCode: 'asr_failed',
          reasonText: '缺少任务记录，无法转写'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        continue;
      }
      if (this.skipIfDistilledNow(item)) {
        this.singleItemRetryIds.delete(item.id);
        continue;
      }
      const asrTask = this.taskStore.getTask(item.taskId);
      if (asrTask && isTaskAwaitingStrategy(asrTask)) {
        this.singleItemRetryIds.delete(item.id);
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'paused',
          reasonCode: 'awaiting_strategy',
          reasonText: '预采样完成，等待选择蒸馏策略'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        continue;
      }
      const controller = new AbortController();
      this.activeAsr.set(item.id, {
        itemId: item.id,
        batchId: item.batchId,
        platformKey: item.platformKey,
        controller
      });
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'transcribing',
        reasonCode: null,
        reasonText: '离线转写中',
        attempt: item.attempt + 1
      });
      this.emitChanged('progress', item.batchId);
      void this.runAsrItem(item, item.taskId, controller);
    }
  }

  private dispatchWebSlots(): void {
    if (!this.isWebRunnerAvailable()) return;
    const stillDeferred: string[] = [];
    const breakerTouchedBatches = new Set<string>();
    while (this.activeWeb.size < this.maxWebConcurrency && this.webFallbackQueue.length > 0) {
      const nextId = this.webFallbackQueue.shift()!;
      if (this.activeWeb.has(nextId) || this.activeDownloads.has(nextId)) continue;
      const item = this.taskStore.getPrepareBatchItem(nextId);
      if (!item) {
        this.singleItemRetryIds.delete(nextId);
        continue;
      }
      const batch = this.taskStore.getPrepareBatch(item.batchId);
      const isSingleAuthorized = this.singleItemRetryIds.has(item.id);
      if (!batch || (batch.status !== 'running' && !isSingleAuthorized)) continue;
      if (item.status !== 'queued') continue;
      if (this.pausedPlatforms.has(item.platformKey) && !isSingleAuthorized) {
        this.pauseItemForPlatformBreak(item);
        breakerTouchedBatches.add(item.batchId);
        continue;
      }
      if (this.isPlatformYieldedToForeground(item.platformKey)) {
        if (item.reasonCode !== 'foreground_same_site_yield') {
          this.taskStore.updatePrepareBatchItem(item.id, {
            reasonCode: 'foreground_same_site_yield',
            reasonText: '前台正在看同站课程，已让行'
          });
          this.emitChanged('progress', item.batchId);
        }
        stillDeferred.push(nextId);
        continue;
      }
      if (this.skipIfDistilledNow(item)) {
        this.singleItemRetryIds.delete(item.id);
        continue;
      }
      const webTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
      if (webTask && isTaskAwaitingStrategy(webTask)) {
        this.singleItemRetryIds.delete(item.id);
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'paused',
          reasonCode: 'awaiting_strategy',
          reasonText: '预采样完成，等待选择蒸馏策略'
        });
        breakerTouchedBatches.add(item.batchId);
        continue;
      }
      this.startWebItem(item);
    }
    for (const batchId of breakerTouchedBatches) {
      this.reconcileBatchStatus(batchId);
      this.emitChanged('progress', batchId);
    }
    if (stillDeferred.length > 0) {
      for (const deferredId of stillDeferred) {
        if (!this.webFallbackQueue.includes(deferredId)) {
          this.webFallbackQueue.push(deferredId);
        }
      }
    }
  }

  private dispatchDownloadSlots(): void {
    const candidateBatches = this.taskStore
      .listPrepareBatches()
      .filter((batch) => batch.status === 'running' || (batch.status === 'paused' && this.singleItemRetryIds.size > 0))
      .reverse(); // FIFO by batch creation
    if (candidateBatches.length === 0) return;

    const breakerTouchedBatches = new Set<string>();
    for (const batch of candidateBatches) {
      const items = this.taskStore.listPrepareBatchItems(batch.id);
      for (const item of items) {
        if (this.activeDownloads.size >= this.maxDownloadConcurrency && this.activeWeb.size >= this.maxWebConcurrency) {
          break;
        }
        const isSingleAuthorized = this.singleItemRetryIds.has(item.id);
        if (batch.status === 'paused' && !isSingleAuthorized) continue;
        if (item.status !== 'queued') continue;
        if (
          this.activeDownloads.has(item.id) ||
          this.activeWeb.has(item.id) ||
          this.activeAsr.has(item.id)
        ) {
          continue;
        }
        if (this.webFallbackQueue.includes(item.id)) continue;

        // Always re-check distillation red line right before dispatch.
        if (this.skipIfDistilledNow(item)) {
          this.singleItemRetryIds.delete(item.id);
          continue;
        }

        // Existing audio needing only offline ASR skips download completely!
        const existingTask = item.taskId ? this.taskStore.getTask(item.taskId) : null;
        if (existingTask && isTaskAwaitingStrategy(existingTask)) {
          this.singleItemRetryIds.delete(item.id);
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'paused',
            reasonCode: 'awaiting_strategy',
            reasonText: '预采样完成，等待选择蒸馏策略'
          });
          breakerTouchedBatches.add(item.batchId);
          continue;
        }
        if (existingTask && taskAlreadyReadyWithoutPendingAsr(existingTask)) {
          this.singleItemRetryIds.delete(item.id);
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'done',
            reasonCode: 'already_ready',
            reasonText: '素材已备好，待蒸馏'
          });
          this.reconcileBatchStatus(item.batchId);
          this.emitChanged('progress', item.batchId);
          continue;
        }
        if (existingTask && isInterruptedWebCaptureTask(existingTask)) {
          // #03: Interrupted web capture MUST resume via web slot (never ASR-only or direct download).
          if (item.route !== 'web') {
            this.taskStore.updatePrepareBatchItem(item.id, { route: 'web' });
          }
          if (!this.isWebRunnerAvailable()) {
            this.singleItemRetryIds.delete(item.id);
            this.taskStore.updatePrepareBatchItem(item.id, {
              status: 'needs_action',
              reasonCode: 'web_runner_unavailable',
              reasonText: '需后台网页 · 在学习台打开'
            });
            this.reconcileBatchStatus(item.batchId);
            this.emitChanged('progress', item.batchId);
            continue;
          }
          if (this.pausedPlatforms.has(item.platformKey) && !isSingleAuthorized) {
            this.pauseItemForPlatformBreak(item);
            breakerTouchedBatches.add(item.batchId);
            continue;
          }
          if (this.isPlatformYieldedToForeground(item.platformKey)) {
            if (item.reasonCode !== 'foreground_same_site_yield') {
              this.taskStore.updatePrepareBatchItem(item.id, {
                reasonCode: 'foreground_same_site_yield',
                reasonText: '前台正在看同站课程，已让行'
              });
              this.emitChanged('progress', item.batchId);
            }
            continue;
          }
          if (this.activeWeb.size < this.maxWebConcurrency) {
            this.startWebItem({ ...item, route: 'web' });
          }
          continue;
        }
        if (existingTask && taskNeedsOnlyOfflineAsr(existingTask)) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'transcribing',
            reasonCode: 'audio_only_asr',
            reasonText: '已有音频，排队离线转写'
          });
          this.enqueueAsrId(item.id);
          this.emitChanged('progress', item.batchId);
          this.dispatchAsrSlots();
          continue;
        }

        // Respect platform rate-limit breaker (unless user explicitly retried this single item).
        if (this.pausedPlatforms.has(item.platformKey) && !isSingleAuthorized) {
          this.pauseItemForPlatformBreak(item);
          breakerTouchedBatches.add(item.batchId);
          continue;
        }

        // Explicit web route uses the 1-way web slot (or marks needs_action when unavailable).
        if (item.route === 'web') {
          if (!this.isWebRunnerAvailable()) {
            this.singleItemRetryIds.delete(item.id);
            this.taskStore.updatePrepareBatchItem(item.id, {
              status: 'needs_action',
              reasonCode: 'web_runner_unavailable',
              reasonText: '需后台网页 · 在学习台打开'
            });
            this.reconcileBatchStatus(item.batchId);
            this.emitChanged('progress', item.batchId);
            continue;
          }
          if (this.isPlatformYieldedToForeground(item.platformKey)) {
            if (item.reasonCode !== 'foreground_same_site_yield') {
              this.taskStore.updatePrepareBatchItem(item.id, {
                reasonCode: 'foreground_same_site_yield',
                reasonText: '前台正在看同站课程，已让行'
              });
              this.emitChanged('progress', item.batchId);
            }
            continue;
          }
          if (this.activeWeb.size < this.maxWebConcurrency) {
            this.startWebItem(item);
          }
          continue;
        }

        // Standard download/split slot: max 2 global, max 1 per platformKey.
        if (this.activeDownloads.size >= this.maxDownloadConcurrency) continue;
        if (this.countActiveDownloadsForPlatform(item.platformKey) >= this.maxDownloadPerPlatform) {
          continue;
        }
        this.startDownloadItem(item);
      }
    }
    for (const batchId of breakerTouchedBatches) {
      this.reconcileBatchStatus(batchId);
      this.emitChanged('progress', batchId);
    }
  }

  private startDownloadItem(item: PrepareBatchItemRecord): void {
    const controller = new AbortController();
    this.activeDownloads.set(item.id, {
      itemId: item.id,
      batchId: item.batchId,
      platformKey: item.platformKey,
      controller
    });
    this.taskStore.updatePrepareBatchItem(item.id, {
      status: 'downloading',
      reasonCode: null,
      reasonText: item.platformKey === 'local' ? '拆分本地视频中' : '下载与拆分中',
      attempt: item.attempt + 1
    });
    this.emitChanged('progress', item.batchId);
    void this.runDownloadItem(item, controller);
  }

  private async runDownloadItem(
    item: PrepareBatchItemRecord,
    controller: AbortController
  ): Promise<void> {
    try {
      const resolved = await this.resolveInternalDispatchTarget(item);
      if (!resolved.ok) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: resolved.needsAction ? 'needs_action' : 'failed',
          reasonCode: resolved.reasonCode,
          reasonText: resolved.reasonText
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (resolved.skippedDistilled) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'skipped',
          reasonCode: 'distilled_skipped',
          reasonText: '已蒸馏跳过'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      const abortMode = (): 'pause' | 'cancel' => this.abortModes.get(item.id) ?? 'pause';
      const outcome = await this.downloadAndSplit({
        item,
        rawSourceUrl: resolved.rawSourceUrl,
        localPath: resolved.localPath,
        trustedLocal: resolved.trustedLocal,
        signal: controller.signal,
        abortMode: abortMode()
      });
      const currentItem = this.taskStore.getPrepareBatchItem(item.id);
      if (!currentItem) return;
      if (outcome.task?.id && outcome.task.id !== currentItem.taskId) {
        this.taskStore.updatePrepareBatchItem(item.id, { taskId: outcome.task.id });
      }
      if (outcome.aborted || controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      if (!outcome.ok) {
        const classified =
          outcome.reasonCode && outcome.reasonText
            ? {
                code: outcome.reasonCode,
                text: sanitizeQueueText(outcome.reasonText, 120),
                rateLimited: outcome.rateLimited,
                eligibleForWebFallback: outcome.eligibleForWebFallback
              }
            : classifyDownloadFailure(outcome.reasonText ?? outcome.task?.error ?? '下载失败');

        if (classified.rateLimited) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'needs_action',
            reasonCode: classified.code,
            reasonText: classified.text
          });
          this.triggerPlatformBreaker(item.platformKey, classified.code, classified.text);
          this.reconcileBatchStatus(item.batchId);
          this.emitChanged('progress', item.batchId);
          return;
        }

        const canTryWeb =
          item.platformKey !== 'local' &&
          classified.eligibleForWebFallback &&
          !this.webAttemptedIds.has(item.id) &&
          this.isWebRunnerAvailable();
        if (canTryWeb) {
          this.webAttemptedIds.add(item.id);
          this.taskStore.updatePrepareBatchItem(item.id, {
            status: 'queued',
            route: 'web',
            reasonCode: classified.code,
            reasonText: '直下不可用，转入后台网页槽'
          });
          if (!this.webFallbackQueue.includes(item.id)) {
            this.webFallbackQueue.push(item.id);
          }
          this.emitChanged('progress', item.batchId);
          return;
        }

        const needsAction =
          classified.code === 'ytdlp_missing' ||
          classified.code === 'needs_login' ||
          classified.code === 'unsupported_direct_download';
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: needsAction ? 'needs_action' : 'failed',
          reasonCode: classified.code,
          reasonText: classified.text
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }

      // Download/split succeeded — verify task truly reached a ready state (#04).
      const taskId = outcome.task?.id ?? currentItem.taskId;
      if (outcome.task && isTaskAwaitingStrategy(outcome.task)) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          ...(taskId ? { taskId } : {}),
          status: 'paused',
          reasonCode: 'awaiting_strategy',
          reasonText: '预采样完成，等待选择蒸馏策略'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (
        outcome.task &&
        outcome.task.status !== 'ready_for_agent' &&
        outcome.task.status !== 'distilled'
      ) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          ...(taskId ? { taskId } : {}),
          status: 'failed',
          reasonCode: 'download_failed',
          reasonText: '下载任务未进入就绪态，请重试'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (outcome.needsOfflineAsr && taskId) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          taskId,
          status: 'transcribing',
          reasonCode: 'audio_only_asr',
          reasonText: '等待离线转写'
        });
        this.enqueueAsrId(item.id);
        this.emitChanged('progress', item.batchId);
        return;
      }

      this.taskStore.updatePrepareBatchItem(item.id, {
        ...(taskId ? { taskId } : {}),
        status: 'done',
        reasonCode: null,
        reasonText: '素材已备好，待蒸馏'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } catch (error) {
      if (controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      const classified = classifyDownloadFailure(error);
      if (classified.rateLimited) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'needs_action',
          reasonCode: classified.code,
          reasonText: classified.text
        });
        this.triggerPlatformBreaker(item.platformKey, classified.code, classified.text);
      } else {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'failed',
          reasonCode: classified.code,
          reasonText: classified.text
        });
      }
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } finally {
      this.activeDownloads.delete(item.id);
      this.abortModes.delete(item.id);
      if (!this.webFallbackQueue.includes(item.id) && !this.asrQueue.includes(item.id)) {
        this.singleItemRetryIds.delete(item.id);
      }
      this.pump();
    }
  }

  private startWebItem(item: PrepareBatchItemRecord): void {
    const runner = this.webRunner;
    if (!runner || !this.isWebRunnerAvailable()) {
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'needs_action',
        reasonCode: 'web_runner_unavailable',
        reasonText: '需后台网页 · 在学习台打开'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
      return;
    }
    this.webAttemptedIds.add(item.id);
    const controller = new AbortController();
    this.activeWeb.set(item.id, {
      itemId: item.id,
      batchId: item.batchId,
      platformKey: item.platformKey,
      controller
    });
    this.taskStore.updatePrepareBatchItem(item.id, {
      status: 'recording',
      route: 'web',
      reasonCode: null,
      reasonText: '后台网页备料中',
      attempt: item.attempt + 1
    });
    this.emitChanged('progress', item.batchId);
    void this.runWebItem(runner, item, controller);
  }

  private async runWebItem(
    runner: BackgroundWebPrepareRunner,
    item: PrepareBatchItemRecord,
    controller: AbortController
  ): Promise<void> {
    try {
      const resolved = await this.resolveInternalDispatchTarget(item);
      if (resolved.ok && resolved.skippedDistilled) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'skipped',
          reasonCode: 'distilled_skipped',
          reasonText: '已蒸馏跳过'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      const rawSourceUrl = resolved.ok ? resolved.rawSourceUrl : null;
      const result = await runner.runItem(
        {
          ...item,
          rawSourceUrl
        },
        controller.signal,
        {
          onTaskBound: (boundTaskId) => {
            if (!boundTaskId) return;
            this.taskStore.updatePrepareBatchItem(item.id, { taskId: boundTaskId });
          },
          onCancelled: () => {
            this.abortModes.set(item.id, 'cancel');
            controller.abort();
          }
        }
      );
      if (result.taskId) {
        this.taskStore.updatePrepareBatchItem(item.id, { taskId: result.taskId });
      }
      if (controller.signal.aborted || result.yielded === true || result.paused === true) {
        if (this.yieldedItemIds.has(item.id) || result.yielded === true) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            ...(result.taskId ? { taskId: result.taskId } : {}),
            status: 'paused',
            reasonCode: 'foreground_same_site_yield',
            reasonText: sanitizeQueueText(result.reasonText ?? '前台正在看同站课程，已让行', 120)
          });
          this.reconcileBatchStatus(item.batchId);
          this.emitChanged('progress', item.batchId);
          return;
        }
        if (result.paused === true && !controller.signal.aborted && result.reasonText) {
          this.taskStore.updatePrepareBatchItem(item.id, {
            ...(result.taskId ? { taskId: result.taskId } : {}),
            status: 'paused',
            reasonCode: result.reasonCode ?? 'paused_by_user',
            reasonText: sanitizeQueueText(result.reasonText, 120)
          });
          this.reconcileBatchStatus(item.batchId);
          this.emitChanged('progress', item.batchId);
          return;
        }
        this.applyAbortedItemState(item);
        return;
      }
      if (result.rateLimited) {
        const code = result.reasonCode ?? 'rate_limited';
        const text = sanitizeQueueText(result.reasonText ?? '平台限流 · 已暂停同平台', 120);
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'needs_action',
          reasonCode: code,
          reasonText: text
        });
        this.triggerPlatformBreaker(item.platformKey, code, text);
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (!result.ok) {
        const needsAction = result.needsAction === true;
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: needsAction ? 'needs_action' : 'failed',
          reasonCode: result.reasonCode ?? (needsAction ? 'needs_login' : 'web_runner_failed'),
          reasonText:
            sanitizeQueueText(
              result.reasonText ?? result.error ?? (needsAction ? '需手动处理 · 在学习台打开' : '后台网页备料失败'),
              120
            ) || '后台网页备料失败'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      const webTaskId = result.taskId ?? item.taskId;
      const webTask = webTaskId ? this.taskStore.getTask(webTaskId) : null;
      if (webTask && isTaskAwaitingStrategy(webTask)) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          ...(webTaskId ? { taskId: webTaskId } : {}),
          status: 'paused',
          reasonCode: 'awaiting_strategy',
          reasonText: '预采样完成，等待选择蒸馏策略'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return;
      }
      if (result.needsOfflineAsr && (result.taskId ?? item.taskId)) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          taskId: result.taskId ?? item.taskId,
          status: 'transcribing',
          reasonCode: 'audio_only_asr',
          reasonText: '等待离线转写'
        });
        this.enqueueAsrId(item.id);
        this.emitChanged('progress', item.batchId);
        return;
      }
      this.taskStore.updatePrepareBatchItem(item.id, {
        ...(result.taskId ? { taskId: result.taskId } : {}),
        status: 'done',
        reasonCode: null,
        reasonText: '素材已备好，待蒸馏'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } catch (error) {
      if (controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'failed',
        reasonCode: 'web_runner_failed',
        reasonText:
          sanitizeQueueText(error instanceof Error ? error.message : String(error), 120) ||
          '后台网页备料失败'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } finally {
      this.activeWeb.delete(item.id);
      this.abortModes.delete(item.id);
      this.yieldedItemIds.delete(item.id);
      if (!this.asrQueue.includes(item.id)) {
        this.singleItemRetryIds.delete(item.id);
      }
      this.pump();
    }
  }

  private async runAsrItem(
    item: PrepareBatchItemRecord,
    taskId: string,
    controller: AbortController
  ): Promise<void> {
    try {
      const abortMode = this.abortModes.get(item.id) ?? 'pause';
      const result = await this.runOfflineAsrFn(taskId, {
        signal: controller.signal,
        abortMode
      });
      if (controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      // #14: Treat partial ASR failure or leftover pending/failed chunks as failed, never `done`.
      const failedChunks = Number(result.failedChunks ?? 0);
      const latestTask = this.taskStore.getTask(taskId);
      const pendingRemaining = Number(latestTask?.pendingAudioChunks ?? 0);
      const failedRemaining = Number(latestTask?.failedAudioChunks ?? 0);
      if (!result.ok || failedChunks > 0 || pendingRemaining > 0 || failedRemaining > 0) {
        const failureText = !result.ok
          ? (result.error ?? '离线转写失败 · 可重试')
          : failedChunks > 0 || failedRemaining > 0
            ? '转写部分失败，可重试未完成段'
            : '仍有待转写音频段，可重试';
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'failed',
          reasonCode: 'asr_failed',
          reasonText: sanitizeQueueText(failureText, 120) || '离线转写失败 · 可重试'
        });
      } else {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'done',
          reasonCode: null,
          reasonText: '素材已备好，待蒸馏'
        });
      }
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } catch (error) {
      if (controller.signal.aborted) {
        this.applyAbortedItemState(item);
        return;
      }
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'failed',
        reasonCode: 'asr_failed',
        reasonText:
          sanitizeQueueText(error instanceof Error ? error.message : String(error), 120) ||
          '离线转写失败 · 可重试'
      });
      this.reconcileBatchStatus(item.batchId);
      this.emitChanged('progress', item.batchId);
    } finally {
      this.activeAsr.delete(item.id);
      this.abortModes.delete(item.id);
      this.singleItemRetryIds.delete(item.id);
      this.pump();
    }
  }

  private async resolveInternalDispatchTarget(item: PrepareBatchItemRecord): Promise<
    | {
        ok: true;
        skippedDistilled: boolean;
        rawSourceUrl: string | null;
        localPath: string | null;
        trustedLocal?: PrepareQueueDownloadRequest['trustedLocal'];
      }
    | {
        ok: false;
        needsAction: boolean;
        reasonCode: PrepareBatchReasonCode;
        reasonText: string;
      }
  > {
    if (item.deskItemId && this.deskService) {
      const looked = this.deskService.lookupStartItemInternal({ itemId: item.deskItemId });
      if (looked.ok && looked.result) {
        const { item: deskItem, rawSourceUrl } = looked.result;
        if (DISTILLED_DESK_STATUSES.has(deskItem.status) || deskItem.distilledAt) {
          return { ok: true, skippedDistilled: true, rawSourceUrl: null, localPath: null };
        }
        if (deskItem.kind === 'local_video' && this.deskService.resolveStartDistill) {
          const resolved = await this.deskService.resolveStartDistill(item.deskItemId);
          if (!resolved.ok) {
            if (resolved.code === 'ALREADY_DISTILLED') {
              return { ok: true, skippedDistilled: true, rawSourceUrl: null, localPath: null };
            }
            return {
              ok: false,
              needsAction: true,
              reasonCode: 'local_file_missing',
              reasonText: sanitizeQueueText(resolved.error, 120) || '本地视频不可访问'
            };
          }
          return {
            ok: true,
            skippedDistilled: false,
            rawSourceUrl: resolved.target.sourceUrl,
            localPath: resolved.target.localPath,
            trustedLocal: {
              relativeDir: resolved.target.relativeDir,
              expectedSha256: resolved.target.sha256,
              expectedBytes: resolved.target.bytes,
              retryTaskId: resolved.target.retryable ? resolved.target.existingTaskId : null
            }
          };
        }
        return {
          ok: true,
          skippedDistilled: false,
          rawSourceUrl: rawSourceUrl ?? deskItem.sourceUrl,
          localPath: deskItem.localPath
        };
      }
    }
    if (item.taskId) {
      const task = this.taskStore.getTask(item.taskId);
      if (task) {
        if (task.status === 'distilled') {
          return { ok: true, skippedDistilled: true, rawSourceUrl: null, localPath: null };
        }
        return {
          ok: true,
          skippedDistilled: false,
          rawSourceUrl: task.sourceUrl || null,
          localPath: task.localPath || null,
          trustedLocal:
            task.kind === 'local_video'
              ? {
                  expectedSha256: task.vaultVideoSha256 ?? null,
                  expectedBytes: task.vaultVideoBytes ?? null,
                  retryTaskId:
                    task.status === 'failed' || task.status === 'cancelled' ? task.id : null
                }
              : undefined
        };
      }
    }
    if (item.sourceUrl) {
      return {
        ok: true,
        skippedDistilled: false,
        rawSourceUrl: item.sourceUrl,
        localPath: null
      };
    }
    return {
      ok: false,
      needsAction: false,
      reasonCode: 'source_invalid',
      reasonText: '找不到可执行的来源信息'
    };
  }

  private skipIfDistilledNow(item: PrepareBatchItemRecord): boolean {
    if (item.taskId) {
      const task = this.taskStore.getTask(item.taskId);
      if (task?.status === 'distilled') {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'skipped',
          reasonCode: 'distilled_skipped',
          reasonText: '已蒸馏跳过'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return true;
      }
    }
    if (item.deskItemId && this.deskService) {
      const looked = this.deskService.lookupStartItemInternal({ itemId: item.deskItemId });
      if (
        looked.ok &&
        looked.result &&
        (DISTILLED_DESK_STATUSES.has(looked.result.item.status) ||
          Boolean(looked.result.item.distilledAt))
      ) {
        this.taskStore.updatePrepareBatchItem(item.id, {
          status: 'skipped',
          reasonCode: 'distilled_skipped',
          reasonText: '已蒸馏跳过'
        });
        this.reconcileBatchStatus(item.batchId);
        this.emitChanged('progress', item.batchId);
        return true;
      }
    }
    return false;
  }

  private triggerPlatformBreaker(
    platformKey: string,
    reasonCode: PrepareBatchReasonCode,
    reasonText: string
  ): void {
    this.pausedPlatforms.set(platformKey, { reasonCode, reasonText });
    const touchedBatches = new Set<string>();
    const runningBatches = this.taskStore
      .listPrepareBatches()
      .filter((batch) => batch.status === 'running');
    let pausedCount = 0;
    for (const batch of runningBatches) {
      const items = this.taskStore.listPrepareBatchItems(batch.id);
      for (const item of items) {
        if (item.platformKey !== platformKey || item.status !== 'queued') continue;
        this.pauseItemForPlatformBreak(item);
        touchedBatches.add(batch.id);
        pausedCount += 1;
      }
    }
    for (const batchId of touchedBatches) {
      this.reconcileBatchStatus(batchId);
      this.emitChanged('progress', batchId);
    }
    if (!this.notifiedPlatformBreaks.has(platformKey)) {
      this.notifiedPlatformBreaks.add(platformKey);
      const label = platformLabelForKey(platformKey);
      this.onNotify?.(
        'info',
        `${label} 触发限流/验证，已自动暂停同平台后续 ${pausedCount > 0 ? `${pausedCount} 项` : '任务'}（其他平台继续）`
      );
    }
  }

  private pauseItemForPlatformBreak(item: PrepareBatchItemRecord): void {
    const label = platformLabelForKey(item.platformKey);
    const info = this.pausedPlatforms.get(item.platformKey);
    const reasonCode = info?.reasonCode ?? 'rate_limited';
    this.taskStore.updatePrepareBatchItem(item.id, {
      status: 'paused',
      reasonCode,
      reasonText: `${label}触发限流已暂停，点继续恢复`
    });
  }

  private applyAbortedItemState(item: PrepareBatchItemRecord): void {
    const mode = this.abortModes.get(item.id) ?? 'pause';
    const batch = this.taskStore.getPrepareBatch(item.batchId);
    if (mode === 'cancel' || batch?.status === 'canceled') {
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'canceled',
        reasonCode: 'canceled_by_user',
        reasonText: '已取消'
      });
    } else if (this.yieldedItemIds.has(item.id)) {
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'paused',
        reasonCode: 'foreground_same_site_yield',
        reasonText: '前台正在看同站课程，已让行'
      });
    } else {
      this.taskStore.updatePrepareBatchItem(item.id, {
        status: 'paused',
        reasonCode: 'paused_by_user',
        reasonText: '已暂停，点继续恢复'
      });
    }
    this.reconcileBatchStatus(item.batchId);
    this.emitChanged('progress', item.batchId);
  }

  private reconcileBatchStatus(batchId: string): void {
    const batch = this.taskStore.getPrepareBatch(batchId);
    if (!batch || batch.status === 'canceled') return;
    const items = this.taskStore.listPrepareBatchItems(batchId);
    const counts = computePrepareBatchCounts(items);
    const inFlightOrQueued =
      counts.queued + counts.downloading + counts.recording + counts.transcribing;
    if (inFlightOrQueued === 0 && counts.paused === 0) {
      if (batch.status !== 'completed') {
        this.taskStore.updatePrepareBatchStatus(batchId, 'completed');
      }
      return;
    }
    if (inFlightOrQueued === 0 && counts.paused > 0) {
      if (batch.status === 'running') {
        this.taskStore.updatePrepareBatchStatus(batchId, 'paused');
      }
    }
  }

  private enqueueAsrId(itemId: string): void {
    if (!this.asrQueue.includes(itemId)) {
      this.asrQueue.push(itemId);
    }
  }

  private countActiveDownloadsForPlatform(platformKey: string): number {
    let count = 0;
    for (const entry of this.activeDownloads.values()) {
      if (entry.platformKey === platformKey) count += 1;
    }
    return count;
  }

  private removeBatchFromInMemoryQueues(batchId: string): void {
    const belongToBatch = (itemId: string): boolean =>
      this.taskStore.getPrepareBatchItem(itemId)?.batchId === batchId;
    for (let i = this.asrQueue.length - 1; i >= 0; i -= 1) {
      if (belongToBatch(this.asrQueue[i]!)) this.asrQueue.splice(i, 1);
    }
    for (let i = this.webFallbackQueue.length - 1; i >= 0; i -= 1) {
      if (belongToBatch(this.webFallbackQueue[i]!)) this.webFallbackQueue.splice(i, 1);
    }
  }

  private buildBatchView(
    batch: PrepareBatchRecord,
    items: PrepareBatchItemRecord[],
    webRunnerAvailable: boolean
  ): PrepareBatchView {
    const counts = computePrepareBatchCounts(items);
    return {
      ...batch,
      totalCount: counts.totalCount,
      counts,
      items,
      webRunnerAvailable
    };
  }

  private emitChanged(reason: PrepareQueueChangedEvent['reason'], batchId?: string): void {
    try {
      this.onChanged?.(batchId ? { reason, batchId } : { reason });
    } catch {
      // Listener errors must never disrupt queue state transitions.
    }
  }
}
