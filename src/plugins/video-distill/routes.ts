import type http from 'node:http';
import type { HttpRouteMatch, PluginKernelContext } from '../../core/contracts';
import type { VideoDistillServiceApi } from '../../core/contracts';
import { NotesVault } from '../../entities/notes/notesVault';
import { parseAdditionalSourcesFromRecord } from '../../entities/notes/distillNote';
import {
  normalizeGapRange,
  type GapBackfillStartResult,
  type TaskCoverageReport
} from '../../shared/backfill';
import {
  appendPartialAsrDistilledCoverageNote,
  type DistillTask,
  type DistillTaskKind,
  type DistillTaskStatus,
  type PublishAiDraftInput,
  type StartWebDistillInput,
  type SubmitLocalVideoInput,
  type UpdateDistillTaskInput
} from '../../shared/tasks';
import { taskAudioChunkStoreOf } from '../../core/taskStore';
import { defaultDraftsDir } from './aiDraft';
import {
  verifySharedBatchCompletion,
  verifyVaultCompletionForTask
} from './vaultPublishJournal';
import type { PromoteManualSessionInputV07 } from './service';
import { guardTaskMutationWhileLeased } from './taskOperationLease';

const MAX_ROUTE_BODY = 2 * 1024 * 1024;
const SAFE_5XX_ERROR_CODES = new Set([
  'internal_error',
  'service_unavailable',
  'timeout',
  'update_failed',
  'artifact_corrupt'
]);

function redactRouteSensitiveText(value: string): string {
  let output = typeof value === 'string' ? value : String(value);
  output = output.replace(
    /\b(?:authorization|proxy-authorization|x-studydesk-token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;}"']+/gi,
    '[redacted-header]'
  );
  output = output.replace(
    /("(?:token|access_token|api_key|apikey|secret|password|authorization)"\s*:\s*")[^"]*(")/gi,
    '$1[redacted]$2'
  );
  output = output.replace(
    /([?&](?:token|access_token|api_key|apikey|api-key|key|secret|password|passwd)=)[^&#\s]+/gi,
    '$1[redacted]'
  );
  output = output.replace(
    /(?:^|[^A-Za-z0-9_])([A-Za-z]:\\(?:[^\\\s"'<>|]+\\)*[^\\\s"'<>|]*)/g,
    (match, _path: string, offset: number) =>
      `${offset === 0 ? '' : match.slice(0, 1)}[redacted-path]`
  );
  output = output.replace(
    /(?:file:\/\/)?\/(?:Users|home|root|private|tmp|var|etc|opt|Applications|Volumes|Library|mnt|srv)\/[^\s"'`<>|]+/g,
    '[redacted-path]'
  );
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  output = output.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@');
  return output;
}

function sanitizeRouteResponse(status: number, payload: unknown): unknown {
  if (status < 400 || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const body = { ...(payload as Record<string, unknown>) };
  if (status >= 500) {
    const code =
      typeof body.code === 'string' && SAFE_5XX_ERROR_CODES.has(body.code)
        ? body.code
        : 'internal_error';
    return { ok: false, error: 'internal server error', code };
  }
  if (typeof body.error === 'string') body.error = redactRouteSensitiveText(body.error);
  return body;
}

const TASK_STATUSES: DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];

const TASK_KINDS: DistillTaskKind[] = ['manual_notes', 'web_distill', 'local_video'];

/**
 * v0.7.5 coverage/backfill surface is exposed on `VideoDistillServiceImpl`
 * (and wired into IPC during integration); routes accept it structurally so
 * the frozen `VideoDistillServiceApi` contract does not need to change here.
 */
interface GapBackfillRouteApi {
  getTaskCoverage?(taskId: string): TaskCoverageReport | null | Promise<TaskCoverageReport | null>;
  startGapBackfill?(input: {
    taskId: string;
    gapStartSeconds: number;
    gapEndSeconds: number;
  }): Promise<GapBackfillStartResult>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function sendJson(res: http.ServerResponse, status: number, body: object): void {
  if (res.headersSent) return;
  const text = JSON.stringify(sanitizeRouteResponse(status, body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

async function readJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_ROUTE_BODY) throw new HttpError(413, '请求体过大');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function hasField(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  if (!hasField(body, key)) return undefined;
  const value = body[key];
  if (typeof value !== 'string') throw new HttpError(400, `${key} 必须是字符串`);
  return value;
}

function nullableStringField(
  body: Record<string, unknown>,
  key: string
): string | null | undefined {
  if (!hasField(body, key)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, `${key} 必须是字符串或 null`);
  return value;
}

function numberField(body: Record<string, unknown>, key: string): number | undefined {
  if (!hasField(body, key)) return undefined;
  const value = body[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, `${key} 必须是有限数字`);
  }
  return value;
}

function nullableNumberField(
  body: Record<string, unknown>,
  key: string
): number | null | undefined {
  if (!hasField(body, key)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, `${key} 必须是有限数字或 null`);
  }
  return value;
}

function pickTaskPatch(body: Record<string, unknown>): Omit<UpdateDistillTaskInput, 'id'> {
  const patch: Omit<UpdateDistillTaskInput, 'id'> = {};
  const status = stringField(body, 'status');
  if (status !== undefined) {
    if (!TASK_STATUSES.includes(status as DistillTaskStatus)) {
      throw new HttpError(400, `status 必须是 ${TASK_STATUSES.join('/')} 之一`);
    }
    patch.status = status as DistillTaskStatus;
  }
  const title = stringField(body, 'title');
  if (title !== undefined) patch.title = title;
  const subject = stringField(body, 'subject');
  if (subject !== undefined) patch.subject = subject;
  const course = stringField(body, 'course');
  if (course !== undefined) patch.course = course;
  const lesson = stringField(body, 'lesson');
  if (lesson !== undefined) patch.lesson = lesson;
  const progressLabel = stringField(body, 'progressLabel');
  if (progressLabel !== undefined) patch.progressLabel = progressLabel;
  const coverageNote = stringField(body, 'coverageNote');
  if (coverageNote !== undefined) patch.coverageNote = coverageNote;
  const packId = nullableStringField(body, 'packId');
  if (packId !== undefined) patch.packId = packId;
  const errorField = nullableStringField(body, 'error');
  if (errorField !== undefined) patch.error = errorField;
  const progress = numberField(body, 'progress');
  if (progress !== undefined) patch.progress = Math.max(0, Math.min(100, Math.round(progress)));
  const frameCount = numberField(body, 'frameCount');
  if (frameCount !== undefined) {
    if (!Number.isInteger(frameCount) || frameCount < 0) {
      throw new HttpError(400, 'frameCount 必须是非负整数');
    }
    patch.frameCount = frameCount;
  }
  const segmentCount = numberField(body, 'segmentCount');
  if (segmentCount !== undefined) {
    if (!Number.isInteger(segmentCount) || segmentCount < 0) {
      throw new HttpError(400, 'segmentCount 必须是非负整数');
    }
    patch.segmentCount = segmentCount;
  }
  const durationSeconds = nullableNumberField(body, 'durationSeconds');
  if (durationSeconds !== undefined) {
    patch.durationSeconds = durationSeconds === null ? null : Math.max(0, durationSeconds);
  }
  const asrMode = stringField(body, 'asrMode');
  if (asrMode !== undefined) {
    if (asrMode !== 'realtime' && asrMode !== 'offline') {
      throw new HttpError(400, 'asrMode 必须是 realtime/offline 之一');
    }
    patch.asrMode = asrMode;
  }
  const pendingAudioChunks = numberField(body, 'pendingAudioChunks');
  if (pendingAudioChunks !== undefined) {
    if (!Number.isInteger(pendingAudioChunks) || pendingAudioChunks < 0) {
      throw new HttpError(400, 'pendingAudioChunks 必须是非负整数');
    }
    patch.pendingAudioChunks = pendingAudioChunks;
  }
  const failedAudioChunks = numberField(body, 'failedAudioChunks');
  if (failedAudioChunks !== undefined) {
    if (!Number.isInteger(failedAudioChunks) || failedAudioChunks < 0) {
      throw new HttpError(400, 'failedAudioChunks 必须是非负整数');
    }
    patch.failedAudioChunks = failedAudioChunks;
  }
  const audioChunkCount = numberField(body, 'audioChunkCount');
  if (audioChunkCount !== undefined) {
    if (!Number.isInteger(audioChunkCount) || audioChunkCount < 0) {
      throw new HttpError(400, 'audioChunkCount 必须是非负整数');
    }
    patch.audioChunkCount = audioChunkCount;
  }
  if (hasField(body, 'frameLimitReached')) {
    if (typeof body.frameLimitReached !== 'boolean') {
      throw new HttpError(400, 'frameLimitReached 必须是布尔值');
    }
    patch.frameLimitReached = body.frameLimitReached;
  }
  return patch;
}

type ResolveTaskTargetResult =
  | { ok: true; taskId: string }
  | { ok: false; status: number; body: { ok: false; error: string; candidates?: string[] } };

/**
 * Resolves a path id to a task. Direct task IDs always win; a `packId` is only
 * accepted when exactly ONE `ready_for_agent` task matches (M04). Ambiguity
 * returns 409 with the candidate task IDs instead of guessing the newest row.
 */
export function resolveTaskTargetId(
  tasks: {
    getTask(id: string): { id: string; packId?: string | null; status: string } | null;
    listTasks(): Array<{ id: string; packId?: string | null; status: string }>;
  },
  rawId: string
): ResolveTaskTargetResult {
  const id = rawId.trim();
  if (!id) return { ok: false, status: 400, body: { ok: false, error: '任务 ID 不能为空' } };
  if (tasks.getTask(id)) return { ok: true, taskId: id };
  const byPack = tasks.listTasks().filter((task) => task.packId === id);
  const ready = byPack.filter((task) => task.status === 'ready_for_agent');
  if (ready.length === 1) return { ok: true, taskId: ready[0]!.id };
  if (ready.length > 1) {
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        error: `packId ${id} 对应 ${ready.length} 个 ready_for_agent 任务，请显式指定 taskId`,
        candidates: ready.map((task) => task.id)
      }
    };
  }
  if (byPack.length > 0) {
    return {
      ok: false,
      status: 409,
      body: {
        ok: false,
        error: `packId ${id} 没有唯一的 ready_for_agent 任务（现有：${byPack
          .map((task) => `${task.id}:${task.status}`)
          .join(', ')}）；请显式指定 taskId`,
        candidates: byPack.map((task) => task.id)
      }
    };
  }
  return { ok: false, status: 404, body: { ok: false, error: `任务不存在：${id}` } };
}

function resolveTaskTarget(ctx: PluginKernelContext, rawId: string): ResolveTaskTargetResult {
  return resolveTaskTargetId(ctx.tasks, rawId);
}

/**
 * HTTP surface for the unified "待蒸馏任务" queue. The kernel gateway handles
 * origin + token auth and delegates matching paths to this handler.
 */
export function createVideoDistillRoutes(
  service: VideoDistillServiceApi,
  ctx: PluginKernelContext
): HttpRouteMatch {
  const backfillApi = service as VideoDistillServiceApi & GapBackfillRouteApi;
  const patchTask = (
    id: string,
    patch: Omit<UpdateDistillTaskInput, 'id'>,
    expectedPackId: unknown,
    notePath?: unknown,
    allowPartialAsr = false
  ): { task: DistillTask; warnings: string[] } | null => {
    const existing = ctx.tasks.getTask(id);
    if (!existing) return null;
    // All lease checks run AFTER resolving aliases to the canonical taskId.
    const leaseBlock = guardTaskMutationWhileLeased({
      taskId: id,
      action: 'update',
      patch: { ...patch } as Record<string, unknown>
    });
    if (leaseBlock) throw new HttpError(409, leaseBlock);
    if (patch.status !== 'distilled') {
      const updated = ctx.tasks.updateTask({ ...patch, id });
      return updated ? { task: updated, warnings: [] } : null;
    }
    const vault = new NotesVault(ctx.vaultRoot);
    const materialService = service as VideoDistillServiceApi & {
      getDraftMaterialVersion?: (task: DistillTask) => string | null;
    };
    const chunkStore = taskAudioChunkStoreOf(ctx.tasks);
    const verification = verifyVaultCompletionForTask({
      vault,
      draftsDir: defaultDraftsDir(ctx.store.root),
      task: existing,
      expectedPackId,
      ...(typeof notePath === 'string' && notePath.trim() ? { notePath } : {}),
      allowPartialAsr,
      ...(chunkStore ? { getTaskAudioChunks: (tid: string) => chunkStore.listAudioChunks(tid) } : {}),
      getMaterialVersion: (t) =>
        typeof materialService.getDraftMaterialVersion === 'function'
          ? materialService.getDraftMaterialVersion(t)
          : null
    });
    if (verification.error) throw new HttpError(409, verification.error, verification.hint);
    if (existing.status === 'distilled') {
      return { task: existing, warnings: verification.warnings };
    }
    const updated = ctx.tasks.updateTask({
      id,
      status: 'distilled',
      progress: 100,
      progressLabel: patch.progressLabel || '已蒸馏并写回成品笔记',
      ...(verification.partialAsrRescued
        ? {
            error: null,
            coverageNote: appendPartialAsrDistilledCoverageNote(existing.coverageNote)
          }
        : {})
    });
    if (updated && verification.relPath) {
      ctx.tasks.recordPublishedDistillNote?.({
        taskId: id,
        noteRelPath: verification.relPath,
        packId: existing.packId ?? null
      });
    }
    return updated ? { task: updated, warnings: verification.warnings } : null;
  };
  return async (req, res, url) => {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    if (pathname !== '/api/tasks' && !pathname.startsWith('/api/tasks/')) return false;
    try {
      if (method === 'GET' && pathname === '/api/tasks') {
        const rawStatus = url.searchParams.get('status') ?? '';
        const rawKind = url.searchParams.get('kind') ?? '';
        const rawPackId = (url.searchParams.get('packId') ?? '').trim();
        const filter: { status?: DistillTaskStatus; kind?: DistillTaskKind } = {};
        if (rawStatus) {
          if (!TASK_STATUSES.includes(rawStatus as DistillTaskStatus)) {
            throw new HttpError(400, `status 必须是 ${TASK_STATUSES.join('/')} 之一`);
          }
          filter.status = rawStatus as DistillTaskStatus;
        }
        if (rawKind) {
          if (!TASK_KINDS.includes(rawKind as DistillTaskKind)) {
            throw new HttpError(400, `kind 必须是 ${TASK_KINDS.join('/')} 之一`);
          }
          filter.kind = rawKind as DistillTaskKind;
        }
        const tasks =
          typeof service.listDistillTasks === 'function'
            ? service.listDistillTasks(filter)
            : ctx.tasks.listTasks(filter);
        sendJson(res, 200, {
          ok: true,
          tasks: rawPackId ? tasks.filter((task) => task.packId === rawPackId) : tasks
        });
        return true;
      }
      if (method === 'POST' && pathname === '/api/tasks/local-video') {
        const body = await readJsonObject(req);
        const result = await service.submitLocalVideo(body as unknown as SubmitLocalVideoInput);
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      if (method === 'POST' && pathname === '/api/tasks/web-distill') {
        const body = await readJsonObject(req);
        const result = await service.startWebDistill(body as unknown as StartWebDistillInput);
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      if (method === 'POST' && pathname === '/api/tasks/promote') {
        const body = await readJsonObject(req);
        if (hasField(body, 'cardIds') && !Array.isArray(body.cardIds)) {
          throw new HttpError(400, 'cardIds 必须是字符串数组');
        }
        if (hasField(body, 'cardIds') && Array.isArray(body.cardIds)) {
          if (body.cardIds.some((value) => typeof value !== 'string')) {
            throw new HttpError(400, 'cardIds 必须只包含字符串');
          }
        }
        if (hasField(body, 'audioCardIds') && !Array.isArray(body.audioCardIds)) {
          throw new HttpError(400, 'audioCardIds 必须是字符串数组');
        }
        if (hasField(body, 'audioCardIds') && Array.isArray(body.audioCardIds)) {
          if (body.audioCardIds.some((value) => typeof value !== 'string')) {
            throw new HttpError(400, 'audioCardIds 必须只包含字符串');
          }
        }
        if (
          hasField(body, 'audioCardId') &&
          body.audioCardId !== null &&
          body.audioCardId !== undefined &&
          typeof body.audioCardId !== 'string'
        ) {
          throw new HttpError(400, 'audioCardId 必须是字符串');
        }
        for (const key of ['source', 'kind'] as const) {
          if (hasField(body, key) && body[key] !== null && typeof body[key] !== 'string') {
            throw new HttpError(400, `${key} 必须是字符串`);
          }
        }
        const result = service.promoteManualSession(
          body as unknown as PromoteManualSessionInputV07
        );
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(pathname);
      } catch {
        throw new HttpError(400, '路径编码不合法');
      }
      const offlineMatch = /^\/api\/tasks\/([^/]+)\/offline-asr$/.exec(decodedPath);
      if (offlineMatch?.[1] && method === 'POST') {
        const taskId = offlineMatch[1];
        if (typeof service.runOfflineAsr !== 'function') {
          throw new HttpError(501, '离线 ASR 不可用');
        }
        const body = await readJsonObject(req);
        const overrideProvider = body.overrideProvider;
        if (
          overrideProvider !== undefined &&
          overrideProvider !== 'macos-speech' &&
          overrideProvider !== 'local-whisper' &&
          overrideProvider !== 'openai-api'
        ) {
          throw new HttpError(400, '无效的 ASR 引擎');
        }
        const result = await service.runOfflineAsr(taskId, {
          overrideProvider,
          allowRemoteOverride: body.allowRemoteOverride === true
        });
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      const aiDraftMatch = /^\/api\/tasks\/([^/]+)\/ai-draft$/.exec(decodedPath);
      if (aiDraftMatch?.[1] && method === 'GET') {
        const taskId = aiDraftMatch[1];
        if (typeof service.readAiDraft !== 'function') {
          throw new HttpError(501, 'AI 预整理不可用');
        }
        const result = await service.readAiDraft(taskId);
        sendJson(res, result.ok ? 200 : 404, result);
        return true;
      }
      if (aiDraftMatch?.[1] && method === 'POST') {
        const taskId = aiDraftMatch[1];
        if (typeof service.generateAiDraft !== 'function') {
          throw new HttpError(501, 'AI 预整理不可用');
        }
        const result = await service.generateAiDraft(taskId);
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      const aiDraftPublishMatch = /^\/api\/tasks\/([^/]+)\/ai-draft\/publish$/.exec(decodedPath);
      if (aiDraftPublishMatch?.[1] && method === 'POST') {
        const taskId = aiDraftPublishMatch[1];
        if (typeof service.publishAiDraft !== 'function') {
          throw new HttpError(501, 'AI 预整理发布不可用');
        }
        const body = await readJsonObject(req);
        const rawMode = stringField(body, 'mode');
        if (
          rawMode !== undefined &&
          rawMode !== 'create' &&
          rawMode !== 'new_copy' &&
          rawMode !== 'overwrite'
        ) {
          throw new HttpError(400, 'mode 必须是 create / new_copy / overwrite 之一');
        }
        // R5: always forward the preview hash (even when missing) so
        // publishAiDraft rejects an unbound publish with staleDraft + HTTP 409.
        const expectedDraftHash = (stringField(body, 'expectedDraftHash') ?? '').trim();
        const result = await service.publishAiDraft({
          taskId,
          ...(rawMode ? { mode: rawMode as PublishAiDraftInput['mode'] } : {}),
          expectedDraftHash,
          expectedDraftId: stringField(body, 'expectedDraftId'),
          ...(body.recoverPending === true ? { recoverPending: true } : {}),
          ...(Object.prototype.hasOwnProperty.call(body, 'expectedPackId')
            ? { expectedPackId: nullableStringField(body, 'expectedPackId') ?? null }
            : {})
        });
        if (!result.ok && result.staleDraft) {
          sendJson(res, 409, result);
          return true;
        }
        if (!result.ok && result.conflict) {
          sendJson(res, 409, result);
          return true;
        }
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      const coverageMatch = /^\/api\/tasks\/([^/]+)\/coverage$/.exec(decodedPath);
      if (coverageMatch?.[1] && method === 'GET') {
        const taskId = coverageMatch[1];
        if (typeof backfillApi.getTaskCoverage !== 'function') {
          throw new HttpError(501, '覆盖率分析不可用');
        }
        const report = await backfillApi.getTaskCoverage(taskId);
        if (!report) {
          sendJson(res, 404, { ok: false, error: `任务不存在：${taskId}` });
          return true;
        }
        // TaskCoverageReport 字段直接平铺在响应顶层（与 /api/tasks 的 ok 信封一致）。
        sendJson(res, 200, { ok: true, ...report });
        return true;
      }
      const backfillMatch = /^\/api\/tasks\/([^/]+)\/backfill$/.exec(decodedPath);
      if (backfillMatch?.[1] && method === 'POST') {
        const taskId = backfillMatch[1];
        if (typeof backfillApi.startGapBackfill !== 'function') {
          throw new HttpError(501, '定向缺口补录不可用');
        }
        const body = await readJsonObject(req);
        const gapStartSeconds = numberField(body, 'gapStartSeconds');
        const gapEndSeconds = numberField(body, 'gapEndSeconds');
        if (gapStartSeconds === undefined) {
          throw new HttpError(400, 'gapStartSeconds 必填');
        }
        if (gapEndSeconds === undefined) {
          throw new HttpError(400, 'gapEndSeconds 必填');
        }
        const normalized = normalizeGapRange({ taskId, gapStartSeconds, gapEndSeconds });
        if (!normalized.ok) throw new HttpError(400, normalized.error);
        if (!ctx.tasks.getTask(taskId)) {
          sendJson(res, 404, { ok: false, error: `任务不存在：${taskId}` });
          return true;
        }
        const result = await backfillApi.startGapBackfill({
          taskId: normalized.taskId,
          gapStartSeconds: normalized.gapStartSeconds,
          gapEndSeconds: normalized.gapEndSeconds
        });
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      const byPackMatch = /^\/api\/tasks\/by-pack\/([^/]+)$/.exec(decodedPath);
      const match = /^\/api\/tasks\/([^/]+)$/.exec(decodedPath);
      if (method === 'PATCH' && (byPackMatch?.[1] || (match?.[1] && match[1] !== 'by-pack'))) {
        const rawTarget = (byPackMatch?.[1] ?? match?.[1])!.trim();
        const body = await readJsonObject(req);
        const patch = pickTaskPatch(body);
        if (
          !byPackMatch &&
          patch.status === 'distilled' &&
          (body.expectedStatus === 'ready_for_agent' || body.expectedPackId !== undefined) &&
          !ctx.tasks.getTask(rawTarget)
        ) {
          throw new HttpError(404, `任务不存在：${rawTarget}`);
        }
        const resolved = resolveTaskTarget(ctx, rawTarget);
        if (!resolved.ok) {
          sendJson(res, resolved.status, resolved.body);
          return true;
        }
        const id = resolved.taskId;
        const notePathArg = body.notePath ?? body.note_path;
        const allowPartialAsr =
          body.allow_partial_asr === true || body.allowPartialAsr === true;
        const routeChunkStore = taskAudioChunkStoreOf(ctx.tasks);
        const parsedAdditional = parseAdditionalSourcesFromRecord(body, id, body.expectedPackId as string | null | undefined);
        if (!parsedAdditional.ok) {
          throw new HttpError(400, parsedAdditional.error);
        }
        const additionalSources = parsedAdditional.sources ?? [];
        if (patch.status === 'distilled' && additionalSources.length > 0) {
          const targets: Array<{ taskId: string; expectedPackId: unknown }> = [
            { taskId: id, expectedPackId: body.expectedPackId },
            ...additionalSources.map((src) => ({
              taskId: src.taskId,
              expectedPackId: src.packId
            }))
          ];
          const batchTargets: Array<{ task: DistillTask; expectedPackId: unknown }> = [];
          const leasedChecked = new Set<string>();
          for (const target of targets) {
            const existing = ctx.tasks.getTask(target.taskId);
            if (!existing) {
              throw new HttpError(404, `任务不存在：${target.taskId}`);
            }
            if (!leasedChecked.has(target.taskId)) {
              leasedChecked.add(target.taskId);
              const leaseBlock = guardTaskMutationWhileLeased({
                taskId: target.taskId,
                action: 'update',
                patch: { ...patch } as Record<string, unknown>
              });
              if (leaseBlock) throw new HttpError(409, leaseBlock);
            }
            batchTargets.push({ task: existing, expectedPackId: target.expectedPackId });
          }
          const vault = new NotesVault(ctx.vaultRoot);
          const materialService = service as VideoDistillServiceApi & {
            getDraftMaterialVersion?: (task: DistillTask) => string | null;
          };
          const verifiedBatch = verifySharedBatchCompletion({
            vault,
            draftsDir: defaultDraftsDir(ctx.store.root),
            targets: batchTargets,
            ...(typeof notePathArg === 'string' && notePathArg.trim()
              ? { notePath: notePathArg }
              : {}),
            allowPartialAsr,
            ...(routeChunkStore
              ? { getTaskAudioChunks: (tid: string) => routeChunkStore.listAudioChunks(tid) }
              : {}),
            getMaterialVersion: (t) =>
              typeof materialService.getDraftMaterialVersion === 'function'
                ? materialService.getDraftMaterialVersion(t)
                : null
          });
          if (!verifiedBatch.ok) {
            throw new HttpError(409, verifiedBatch.error, verifiedBatch.hint);
          }
          const progressLabel = patch.progressLabel || '已蒸馏并写回成品笔记';
          const planWarningsById = new Map(
            verifiedBatch.plans.map((plan) => [plan.task.id, plan.warnings])
          );
          let updatedTasks: DistillTask[] = [];
          let results: Array<{
            taskId: string;
            packId: string | null;
            ok: true;
            status: DistillTaskStatus;
            alreadyDistilled: boolean;
            notePath: string;
            warnings: string[];
          }> = [];
          if (typeof ctx.tasks.completeDistillTasksBatch === 'function') {
            const committed = ctx.tasks.completeDistillTasksBatch({
              items: verifiedBatch.plans.map((plan) => ({
                taskId: plan.task.id,
                expectedPackId: plan.task.packId ?? null,
                noteRelPath: plan.relPath,
                ...(plan.partialAsrRescued
                  ? {
                      partialAsrRescued: true,
                      coverageNote: appendPartialAsrDistilledCoverageNote(plan.task.coverageNote)
                    }
                  : {})
              })),
              progressLabel
            });
            if (!committed.ok) {
              throw new HttpError(500, `批量结单事务失败，已全部回滚：${committed.error}`);
            }
            updatedTasks = committed.tasks;
            results = committed.results.map((entry) => ({
              taskId: entry.taskId,
              packId: entry.packId,
              ok: true,
              status: entry.status,
              alreadyDistilled: entry.alreadyDistilled,
              notePath: entry.notePath,
              warnings: planWarningsById.get(entry.taskId) ?? []
            }));
          } else {
            if (verifiedBatch.plans.length > 1) {
              throw new HttpError(
                501,
                '当前任务存储不支持原子批量结单事务（completeDistillTasksBatch），已拒绝本次批量操作且未写入任何任务'
              );
            }
            for (const plan of verifiedBatch.plans) {
              const alreadyDistilled = plan.task.status === 'distilled';
              const nextTask = alreadyDistilled
                ? plan.task
                : ctx.tasks.updateTask({
                    id: plan.task.id,
                    status: 'distilled',
                    progress: 100,
                    progressLabel,
                    ...(plan.partialAsrRescued
                      ? {
                          error: null,
                          coverageNote: appendPartialAsrDistilledCoverageNote(plan.task.coverageNote)
                        }
                      : {})
                  });
              if (!nextTask) {
                throw new HttpError(500, `更新任务 ${plan.task.id} 状态失败`);
              }
              if (ctx.tasks.recordPublishedDistillNote) {
                const recorded = ctx.tasks.recordPublishedDistillNote({
                  taskId: plan.task.id,
                  noteRelPath: plan.relPath,
                  packId: plan.task.packId ?? null
                });
                if (!recorded) {
                  throw new HttpError(500, `写入任务 ${plan.task.id} 案头凭据失败`);
                }
              }
              updatedTasks.push(nextTask);
              results.push({
                taskId: plan.task.id,
                packId: plan.task.packId ?? null,
                ok: true,
                status: nextTask.status,
                alreadyDistilled,
                notePath: plan.relPath,
                warnings: plan.warnings
              });
            }
          }
          // Emit change events only after the database transaction commits.
          for (const updated of updatedTasks) {
            ctx.events.emit('tasks:changed', { taskId: updated.id });
          }
          const allWarnings = verifiedBatch.plans.flatMap((plan) => plan.warnings);
          sendJson(res, 200, {
            ok: true,
            task: updatedTasks[0]!,
            tasks: updatedTasks,
            results,
            ...(allWarnings.length > 0 ? { warnings: allWarnings } : {})
          });
          return true;
        }
        const patched = patchTask(id, patch, body.expectedPackId, notePathArg, allowPartialAsr);
        if (!patched) {
          sendJson(res, 404, { ok: false, error: `任务不存在：${id}` });
          return true;
        }
        let task = patched.task;
        if (patch.status === 'cancelled') {
          const cancelled = service.cancelTask(id);
          if (cancelled.task) task = cancelled.task;
        }
        ctx.events.emit('tasks:changed', { taskId: id });
        sendJson(res, 200, {
          ok: true,
          task,
          ...(patched.warnings.length > 0 ? { warnings: patched.warnings } : {})
        });
        return true;
      }
      if (method === 'DELETE' && (byPackMatch?.[1] || (match?.[1] && match[1] !== 'by-pack'))) {
        const rawTarget = (byPackMatch?.[1] ?? match?.[1])!;
        const resolved = resolveTaskTarget(ctx, rawTarget);
        if (!resolved.ok) {
          sendJson(res, resolved.status, resolved.body);
          return true;
        }
        const leaseDeleteBlock = guardTaskMutationWhileLeased({
          taskId: resolved.taskId,
          action: 'delete'
        });
        if (leaseDeleteBlock) throw new HttpError(409, leaseDeleteBlock);
        const removed = ctx.tasks.deleteTask(resolved.taskId);
        if (!removed) {
          sendJson(res, 404, { ok: false, error: `任务不存在：${resolved.taskId}` });
          return true;
        }
        ctx.events.emit('tasks:changed', { taskId: resolved.taskId });
        sendJson(res, 200, { ok: true });
        return true;
      }
      return false;
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) {
          ctx.log('video-distill-route-error', {
            method,
            pathname: redactRouteSensitiveText(pathname),
            message: redactRouteSensitiveText(error.message)
          });
        }
        sendJson(res, error.status, {
          ok: false,
          error: error.message,
          ...(error.hint ? { hint: error.hint } : {})
        });
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      ctx.log('video-distill-route-error', {
        method,
        pathname: redactRouteSensitiveText(pathname),
        message: redactRouteSensitiveText(message)
      });
      sendJson(res, 500, { ok: false, error: 'internal server error', code: 'internal_error' });
      return true;
    }
  };
}
