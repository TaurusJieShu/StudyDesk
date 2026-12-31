import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { dayKey } from '../entities/card/time';
import { defaultDraftsDir } from '../plugins/video-distill/aiDraft';
import {
  verifySharedBatchCompletion,
  verifyVaultCompletionForTask
} from '../plugins/video-distill/vaultPublishJournal';
import { NotesVault } from '../entities/notes/notesVault';
import { createNotesApi, parseNoteWriteRequest } from '../entities/notes/notesApi';
import { parseAdditionalSourcesFromRecord } from '../entities/notes/distillNote';
import { exportMaterialPack } from '../entities/store/exportPack';
import { StudyStore } from '../entities/store/studyStore';
import { KbStore } from '../core/kbStore';
import { DEMO_PACK_NOTICE } from '../entities/vpm/demoPack';
import { nodeImageProcessor } from '../entities/vpm/nodeImageProcessor';
import type { PackManifest } from '../entities/vpm/types';
import { VpmService } from '../entities/vpm/vpmService';
import { VpmStore } from '../entities/vpm/vpmStore';
import {
  appendPartialAsrDistilledCoverageNote,
  type DistillTask,
  type DistillTaskStatus
} from '../shared/tasks';

const MAX_BODY = 4 * 1024 * 1024;
const MAX_NOTE_BODY = 2 * 1024 * 1024;
const MAX_ASSET_BODY = 16 * 1024 * 1024;

const TASK_STATUSES: DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];

function readBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

async function readJsonObject(
  req: http.IncomingMessage,
  limit: number
): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req, limit);
  try {
    const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function timingSafeEqualText(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === 'null') return false;
  try {
    const parsed = new URL(origin);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'chrome-extension:') {
      return Boolean(parsed.hostname) && (parsed.pathname === '/' || parsed.pathname === '');
    }
    if (parsed.protocol !== 'http:') return false;
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function tokenFromRequest(req: http.IncomingMessage, url: URL): string {
  const header = req.headers['x-studydesk-token'];
  if (typeof header === 'string' && header) return header;
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)) {
    return authorization.replace(/^Bearer\s+/i, '').trim();
  }
  return url.searchParams.get('token') ?? '';
}

function isoFromUnix(seconds: number): string {
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000).toISOString()
    : new Date().toISOString();
}

function demoTasksFromPacks(packs: PackManifest[]): DistillTask[] {
  return packs.map((manifest) => {
    const coverageNote = [manifest.state_reason, manifest.demo ? manifest.limitations[0] : '']
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .trim();
    return {
      id: `demo-${manifest.pack.slice(0, 16)}`,
      packId: manifest.pack,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      title: manifest.capture.course || manifest.video,
      subject: '',
      course: manifest.capture.course || '',
      lesson: manifest.capture.course || '',
      sourceUrl: manifest.capture.course_url || manifest.video_url,
      localPath: null,
      day: manifest.capture.day,
      progress: 100,
      progressLabel: '演示素材已就绪，等待 Agent 蒸馏',
      frameCount: manifest.counts.previews,
      segmentCount: manifest.counts.segments,
      durationSeconds: manifest.duration_s,
      coverageNote,
      projectId: null,
      archivedAt: null,
      error: null,
      createdAt: isoFromUnix(manifest.created),
      updatedAt: isoFromUnix(manifest.updated)
    } satisfies DistillTask;
  });
}

function applyTaskPatch(
  task: DistillTask,
  body: Record<string, unknown>
): { ok: true; task: DistillTask } | { ok: false; error: string } {
  const next: DistillTask = { ...task, updatedAt: new Date().toISOString() };
  if (body.status !== undefined) {
    if (
      typeof body.status !== 'string' ||
      !TASK_STATUSES.includes(body.status as DistillTaskStatus)
    ) {
      return { ok: false, error: `status 必须是 ${TASK_STATUSES.join('/')} 之一` };
    }
    next.status = body.status as DistillTaskStatus;
  }
  for (const key of [
    'title',
    'subject',
    'course',
    'lesson',
    'progressLabel',
    'coverageNote'
  ] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'string') return { ok: false, error: `${key} 必须是字符串` };
      next[key] = body[key];
    }
  }
  if (body.packId !== undefined) {
    if (body.packId !== null && typeof body.packId !== 'string') {
      return { ok: false, error: 'packId 必须是字符串或 null' };
    }
    next.packId = body.packId;
  }
  if (body.error !== undefined) {
    if (body.error !== null && typeof body.error !== 'string') {
      return { ok: false, error: 'error 必须是字符串或 null' };
    }
    next.error = body.error;
  }
  if (body.progress !== undefined) {
    if (typeof body.progress !== 'number' || !Number.isFinite(body.progress)) {
      return { ok: false, error: 'progress 必须是有限数字' };
    }
    next.progress = Math.max(0, Math.min(100, Math.round(body.progress)));
  }
  for (const key of ['frameCount', 'segmentCount'] as const) {
    if (body[key] !== undefined) {
      const value = body[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        return { ok: false, error: `${key} 必须是非负整数` };
      }
      next[key] = value;
    }
  }
  if (body.durationSeconds !== undefined) {
    if (
      body.durationSeconds !== null &&
      (typeof body.durationSeconds !== 'number' || !Number.isFinite(body.durationSeconds))
    ) {
      return { ok: false, error: 'durationSeconds 必须是有限数字或 null' };
    }
    next.durationSeconds = body.durationSeconds;
  }
  return { ok: true, task: next };
}

export interface VpmDemoServerHandle {
  url: string;
  token: string;
  /** Isolated demo vault (`<demoDir>/vault`); never the real vault. */
  vaultRoot: string;
  close: () => Promise<void>;
}

/**
 * Standalone local HTTP server for the isolated demo store, used by
 * `npm run demo:pack` / `node scripts/mcp.mjs --demo`. No Electron/GUI needed.
 *
 * Implements the same `/api/vpm/*` + `/api/notes/*` + `/api/tasks` contract as
 * the real receiver, but everything lives under the demo directory:
 *   <demoDir>/store   StudyStore + VpmStore + exports
 *   <demoDir>/vault   isolated NotesVault (finished notes write-back)
 */
export async function startVpmDemoServer(options: {
  storeRoot: string;
  token?: string;
  /** Optional notice override (e.g. synthetic packaged sample vs repo sample). */
  demoNotice?: string;
}): Promise<VpmDemoServerHandle> {
  const storeRoot = path.resolve(options.storeRoot);
  if (!fs.existsSync(path.join(storeRoot, 'studydesk.db'))) {
    throw new Error(
      `演示 store 不存在：${storeRoot}\n请先运行：npm run demo:pack（会创建独立的演示 store，不触碰真实数据）`
    );
  }
  const vaultRoot = path.join(path.dirname(storeRoot), 'vault');
  const store = new StudyStore(storeRoot);
  store.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const kbStore = new KbStore(store.dbPath);
  kbStore.init();
  const demoEmbedding = { enabled: false, baseUrl: '', apiKey: '', model: 'keyword-only' };
  const token = options.token ?? crypto.randomBytes(18).toString('hex');
  let baseUrl = '';
  const service = new VpmService({
    store,
    vpmStore,
    imageProcessor: nodeImageProcessor,
    baseUrl: () => baseUrl,
    exportRoot: path.join(storeRoot, 'exports'),
    demoNotice: options.demoNotice?.trim() || DEMO_PACK_NOTICE
  });
  const notesVault = new NotesVault(vaultRoot);
  function patchDemoTask(
    target: DistillTask,
    body: Record<string, unknown>
  ): { ok: true; task: DistillTask; warnings?: string[] } | { ok: false; error: string; hint?: string } {
    if (body.status !== 'distilled') return applyTaskPatch(target, body);
    const allowPartialAsr =
      body.allow_partial_asr === true || body.allowPartialAsr === true;
    const verification = verifyVaultCompletionForTask({
      vault: notesVault,
      draftsDir: defaultDraftsDir(storeRoot),
      task: target,
      expectedPackId: body.expectedPackId,
      ...(typeof (body.notePath ?? body.note_path) === 'string'
        ? { notePath: String(body.notePath ?? body.note_path) }
        : {}),
      allowPartialAsr
    });
    if (verification.error) {
      return {
        ok: false as const,
        error: verification.error,
        ...(verification.hint ? { hint: verification.hint } : {})
      };
    }
    if (target.status === 'distilled') {
      return {
        ok: true as const,
        task: target,
        ...(verification.warnings.length > 0 ? { warnings: verification.warnings } : {})
      };
    }
    const patched = applyTaskPatch(target, {
      status: 'distilled',
      progress: 100,
      progressLabel: body.progressLabel ?? '已蒸馏并写回成品笔记',
      ...(verification.partialAsrRescued
        ? {
            error: null,
            coverageNote: appendPartialAsrDistilledCoverageNote(target.coverageNote)
          }
        : {})
    });
    if (!patched.ok) return patched;
    return {
      ...patched,
      ...(verification.warnings.length > 0 ? { warnings: verification.warnings } : {})
    };
  }
  const notes = createNotesApi({
    getTask: (id) => listDemoTasks().find((task) => task.id === id) ?? null,
    store,
    vaultRoot,
    defaultDay: () => {
      const days = Array.from(new Set(store.listAllWithMeta().map((card) => card.day))).sort();
      return days.length > 0 ? days[days.length - 1]! : dayKey(new Date());
    },
    exportRoot: path.join(storeRoot, 'exports'),
    apiBase: () => baseUrl,
    onNoteWritten: () => {
      void kbStore
        .reindex({ store, vaultRoot, embeddingConfig: demoEmbedding, vaultOnly: true })
        .catch(() => {
          // The note is already durable. A failed derived index can be rebuilt.
        });
    }
  });
  let demoTasks: DistillTask[] | null = null;
  const listDemoTasks = (): DistillTask[] => {
    if (!demoTasks) demoTasks = demoTasksFromPacks(service.listPacks().packs);
    return demoTasks;
  };

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS'
  };
  const sendJson = (res: http.ServerResponse, status: number, body: object): void => {
    if (res.headersSent) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      ...cors
    });
    res.end(text);
  };
  const sendBinary = (
    res: http.ServerResponse,
    body: Buffer,
    contentType: string,
    extra: Record<string, string> = {}
  ): void => {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      ...cors,
      ...extra
    });
    res.end(body);
  };
  const sendError = (res: http.ServerResponse, error: unknown): void => {
    const status =
      typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : 500;
    const code = (error as { code?: unknown })?.code;
    sendJson(res, status, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(typeof code === 'string' ? { code } : {})
    });
  };
  const authorized = (req: http.IncomingMessage, url: URL): boolean =>
    timingSafeEqualText(tokenFromRequest(req, url), token);

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = url.pathname;
        if (req.method === 'OPTIONS') {
          res.writeHead(204, cors);
          res.end();
          return;
        }
        if (req.method === 'GET' && pathname === '/api/health') {
          sendJson(res, 200, {
            ok: true,
            app: 'studydesk-demo',
            protocol: 'studydesk-receiver-v1',
            demo: true
          });
          return;
        }
        if (!originAllowed(req.headers.origin)) {
          sendJson(res, 403, { ok: false, error: 'origin not allowed' });
          return;
        }
        if (!authorized(req, url)) {
          sendJson(res, 401, { ok: false, error: 'missing or invalid token' });
          return;
        }
        if (req.method === 'POST' && pathname === '/api/vpm/rpc') {
          const raw = await readBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}') as {
            method?: unknown;
            params?: unknown;
          };
          if (typeof body.method !== 'string' || !body.method) {
            sendJson(res, 400, { ok: false, error: 'method is required' });
            return;
          }
          const params =
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : {};
          const result = await service.rpc(body.method, params);
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (pathname === '/api/kb/status' && req.method === 'GET') {
          const status = kbStore.getStatus(demoEmbedding);
          sendJson(res, 200, { ok: true, ...status, status });
          return;
        }
        if (pathname === '/api/kb/reindex' && req.method === 'POST') {
          const result = await kbStore.reindex({
            store,
            vaultRoot,
            embeddingConfig: demoEmbedding
          });
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/kb/search' && req.method === 'POST') {
          const body = await readJsonObject(req, 1024 * 1024);
          if (!body) {
            sendJson(res, 400, { ok: false, error: 'invalid json' });
            return;
          }
          const query = typeof body.query === 'string' ? body.query : '';
          const limit = typeof body.limit === 'number' ? body.limit : 8;
          const result = await kbStore.search(query, limit, demoEmbedding);
          sendJson(res, 200, result);
          return;
        }
        if (pathname.startsWith('/api/notes/')) {
          if (req.method === 'GET' && pathname === '/api/notes/session') {
            const result = notes.getSession(url.searchParams.get('day'));
            sendJson(res, result.ok ? 200 : 422, result);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/notes/list') {
            sendJson(res, 200, { ok: true, notes: notes.listNotes() });
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/write') {
            const body = await readJsonObject(req, MAX_NOTE_BODY);
            if (!body) {
              sendJson(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            const write = parseNoteWriteRequest(body);
            if (!write) {
              sendJson(res, 400, {
                ok: false,
                error:
                  'subject, course, lesson and body are required; taskId identifies a single-note write'
              });
              return;
            }
            const result = notes.writeNote(write);
            const status = result.ok ? 200 : result.conflict ? 409 : 422;
            sendJson(res, status, result);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/asset') {
            const body = await readJsonObject(req, MAX_ASSET_BODY);
            if (!body) {
              sendJson(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            if (
              typeof body.subject !== 'string' ||
              typeof body.course !== 'string' ||
              typeof body.assetPath !== 'string' ||
              typeof body.base64 !== 'string'
            ) {
              sendJson(res, 400, {
                ok: false,
                error: 'subject, course, assetPath and base64 are required'
              });
              return;
            }
            const result = notes.writeAsset({
              subject: body.subject,
              course: body.course,
              assetPath: body.assetPath,
              buffer: Buffer.from(body.base64, 'base64'),
              overwrite: body.overwrite === true
            });
            const status = result.ok ? 200 : result.error?.startsWith('exists') ? 409 : 422;
            sendJson(res, status, result);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/export') {
            const body = await readJsonObject(req, 1024 * 1024);
            if (!body) {
              sendJson(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            if (
              typeof body.subject !== 'string' ||
              typeof body.course !== 'string' ||
              typeof body.lesson !== 'string'
            ) {
              sendJson(res, 400, {
                ok: false,
                error: 'subject, course and lesson are required'
              });
              return;
            }
            const requestedDay =
              typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.day)
                ? body.day
                : null;
            const resolvedDay =
              requestedDay ??
              (() => {
                const days = Array.from(
                  new Set(store.listAllWithMeta().map((card) => card.day))
                ).sort();
                return days.length > 0 ? days[days.length - 1]! : dayKey(new Date());
              })();
            const result = exportMaterialPack({
              store,
              vaultRoot,
              day: resolvedDay,
              subject: body.subject,
              course: body.course,
              lesson: body.lesson,
              ...(typeof body.courseUrl === 'string' && body.courseUrl.trim()
                ? { courseUrl: body.courseUrl.trim() }
                : {}),
              ...(typeof body.packId === 'string' && body.packId.trim()
                ? { packId: body.packId.trim() }
                : {}),
              ...(body.includeAllDay === true ? { includeAllDay: true } : {}),
              exportRoot: path.join(storeRoot, 'exports'),
              apiBase: baseUrl
            });
            sendJson(res, result.ok ? 200 : 422, result);
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not found' });
          return;
        }
        if (pathname === '/api/tasks' || pathname.startsWith('/api/tasks/')) {
          if (req.method === 'GET' && pathname === '/api/tasks') {
            const status = url.searchParams.get('status') ?? '';
            const kind = url.searchParams.get('kind') ?? '';
            const packId = url.searchParams.get('packId') ?? '';
            if (status && !TASK_STATUSES.includes(status as DistillTaskStatus)) {
              sendJson(res, 400, {
                ok: false,
                error: `status 必须是 ${TASK_STATUSES.join('/')} 之一`
              });
              return;
            }
            const tasks = listDemoTasks().filter(
              (task) =>
                (!status || task.status === status) &&
                (!kind || task.kind === kind) &&
                (!packId || task.packId === packId)
            );
            sendJson(res, 200, { ok: true, tasks });
            return;
          }
          // M04: collection-level PATCH selects the UNIQUE ready_for_agent task
          // for a packId instead of blindly picking the newest matching row.
          if (req.method === 'PATCH' && pathname === '/api/tasks') {
            const body = await readJsonObject(req, 1024 * 1024);
            if (!body) {
              sendJson(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            const packId = typeof body.packId === 'string' ? body.packId.trim() : '';
            if (!packId) {
              sendJson(res, 400, { ok: false, error: 'packId is required for collection PATCH' });
              return;
            }
            const tasks = listDemoTasks();
            const matching = tasks.filter((task) => task.packId === packId);
            const ready = matching.filter((task) => task.status === 'ready_for_agent');
            if (ready.length === 0) {
              sendJson(res, 409, {
                ok: false,
                code: 'no_ready_task',
                error: `packId=${packId} 没有 status=ready_for_agent 的任务，不会盲选其他状态`,
                candidates: matching.map((task) => ({ taskId: task.id, status: task.status }))
              });
              return;
            }
            if (ready.length > 1) {
              sendJson(res, 409, {
                ok: false,
                code: 'ambiguous_task',
                error: `packId=${packId} 匹配到多条 ready_for_agent 任务，请显式传 taskId`,
                candidateTaskIds: ready.map((task) => task.id)
              });
              return;
            }
            const target = ready[0]!;
            const patched = patchDemoTask(target, body);
            if (!patched.ok) {
              sendJson(res, body.status === 'distilled' ? 409 : 400, {
                ok: false,
                error: patched.error
              });
              return;
            }
            const index = tasks.findIndex((task) => task.id === target.id);
            tasks[index] = patched.task;
            sendJson(res, 200, {
              ok: true,
              task: patched.task,
              ...(patched.warnings && patched.warnings.length > 0
                ? { warnings: patched.warnings }
                : {})
            });
            return;
          }
          let decodedPath = pathname;
          try {
            decodedPath = decodeURIComponent(pathname);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid path encoding' });
            return;
          }
          const match = /^\/api\/tasks\/([^/]+)$/.exec(decodedPath);
          if (match?.[1] && (req.method === 'PATCH' || req.method === 'DELETE')) {
            const taskId = match[1];
            const tasks = listDemoTasks();
            const index = tasks.findIndex((task) => task.id === taskId);
            if (index < 0) {
              sendJson(res, 404, { ok: false, error: `任务不存在：${taskId}` });
              return;
            }
            if (req.method === 'PATCH') {
              const body = await readJsonObject(req, 1024 * 1024);
              if (!body) {
                sendJson(res, 400, { ok: false, error: 'invalid json' });
                return;
              }
              const parsedAdditional = parseAdditionalSourcesFromRecord(
                body,
                taskId,
                body.expectedPackId as string | null | undefined
              );
              if (!parsedAdditional.ok) {
                sendJson(res, 400, { ok: false, error: parsedAdditional.error });
                return;
              }
              const additionalSources = parsedAdditional.sources ?? [];
              if (body.status === 'distilled' && additionalSources.length > 0) {
                const targets = [
                  { taskId, expectedPackId: body.expectedPackId },
                  ...additionalSources.map((src) => ({
                    taskId: src.taskId,
                    expectedPackId: src.packId
                  }))
                ];
                const batchTargets: Array<{ task: DistillTask; expectedPackId: unknown }> = [];
                const indexById = new Map<string, number>();
                for (const target of targets) {
                  const memberIndex = tasks.findIndex((task) => task.id === target.taskId);
                  if (memberIndex < 0) {
                    sendJson(res, 404, { ok: false, error: `任务不存在：${target.taskId}` });
                    return;
                  }
                  indexById.set(target.taskId, memberIndex);
                  batchTargets.push({ task: tasks[memberIndex]!, expectedPackId: target.expectedPackId });
                }
                const allowPartialAsr =
                  body.allow_partial_asr === true || body.allowPartialAsr === true;
                const verifiedBatch = verifySharedBatchCompletion({
                  vault: notesVault,
                  draftsDir: defaultDraftsDir(storeRoot),
                  targets: batchTargets,
                  ...(typeof (body.notePath ?? body.note_path) === 'string'
                    ? { notePath: String(body.notePath ?? body.note_path) }
                    : {}),
                  allowPartialAsr
                });
                if (!verifiedBatch.ok) {
                  sendJson(res, 409, {
                    ok: false,
                    error: verifiedBatch.error,
                    ...(verifiedBatch.hint ? { hint: verifiedBatch.hint } : {})
                  });
                  return;
                }
                const staged: Array<{ index: number; nextTask: DistillTask; alreadyDistilled: boolean; relPath: string; warnings: string[] }> = [];
                for (const plan of verifiedBatch.plans) {
                  const alreadyDistilled = plan.task.status === 'distilled';
                  let nextTask = plan.task;
                  if (!alreadyDistilled) {
                    const patchedMember = applyTaskPatch(plan.task, {
                      status: 'distilled',
                      progress: 100,
                      progressLabel: body.progressLabel ?? '已蒸馏并写回成品笔记',
                      ...(plan.partialAsrRescued
                        ? {
                            error: null,
                            coverageNote: appendPartialAsrDistilledCoverageNote(
                              plan.task.coverageNote
                            )
                          }
                        : {})
                    });
                    if (!patchedMember.ok) {
                      sendJson(res, 409, { ok: false, error: patchedMember.error });
                      return;
                    }
                    nextTask = patchedMember.task;
                  }
                  staged.push({
                    index: indexById.get(plan.task.id)!,
                    nextTask,
                    alreadyDistilled,
                    relPath: plan.relPath,
                    warnings: plan.warnings
                  });
                }
                // Commit all demo task updates together only after every patch succeeds.
                for (const entry of staged) {
                  tasks[entry.index] = entry.nextTask;
                }
                const updatedTasks = staged.map((entry) => entry.nextTask);
                const allWarnings = staged.flatMap((entry) => entry.warnings);
                const results = staged.map((entry) => ({
                  taskId: entry.nextTask.id,
                  packId: entry.nextTask.packId ?? null,
                  ok: true,
                  status: entry.nextTask.status,
                  alreadyDistilled: entry.alreadyDistilled,
                  notePath: entry.relPath,
                  warnings: entry.warnings
                }));
                sendJson(res, 200, {
                  ok: true,
                  task: updatedTasks[0]!,
                  tasks: updatedTasks,
                  results,
                  ...(allWarnings.length > 0 ? { warnings: allWarnings } : {})
                });
                return;
              }
              const patched = patchDemoTask(tasks[index]!, body);
              if (!patched.ok) {
                sendJson(res, body.status === 'distilled' ? 409 : 400, {
                  ok: false,
                  error: patched.error
                });
                return;
              }
              tasks[index] = patched.task;
              sendJson(res, 200, {
                ok: true,
                task: patched.task,
                ...(patched.warnings && patched.warnings.length > 0
                  ? { warnings: patched.warnings }
                  : {})
              });
              return;
            }
            tasks.splice(index, 1);
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not found' });
          return;
        }
        const decoded = decodeURIComponent(pathname);
        const artifactMatch = /^\/api\/(?:vpm\/)?artifacts\/([^/]+)$/.exec(decoded);
        if (req.method === 'GET' && artifactMatch?.[1]) {
          const file = service.artifactFile(artifactMatch[1]);
          sendBinary(res, file.buffer, file.mimeType, {
            'Content-Disposition': `inline; filename="${file.filename}"`
          });
          return;
        }
        const exportMatch = /^\/api\/(?:vpm\/)?exports\/([^/]+)$/.exec(decoded);
        if (req.method === 'GET' && exportMatch?.[1]) {
          const file = service.exportZip(exportMatch[1]);
          sendBinary(res, file.buffer, 'application/zip', {
            'Content-Disposition': `attachment; filename="${file.filename}"`
          });
          return;
        }
        const packMatch = /^\/api\/(?:vpm\/)?packs\/([^/]+)\/(frame|export|transcript\.txt)$/.exec(
          decoded
        );
        if (packMatch?.[1] && packMatch[2]) {
          const pack = packMatch[1];
          if (req.method === 'GET' && packMatch[2] === 'frame') {
            const t = Number(url.searchParams.get('t'));
            if (!Number.isFinite(t) || t < 0) {
              sendJson(res, 400, { ok: false, error: 't must be a non-negative number' });
              return;
            }
            const widthRaw = url.searchParams.get('width');
            let width: number | null = null;
            if (widthRaw !== null && widthRaw !== '') {
              const numeric = Number(widthRaw);
              if (!Number.isInteger(numeric) || numeric < 160 || numeric > 3840) {
                sendJson(res, 400, { ok: false, error: 'width must be 160–3840 integer' });
                return;
              }
              width = numeric;
            }
            const frame = service.getPackFrameBinary(pack, t, width);
            sendBinary(res, frame.buffer, frame.mimeType, {
              'X-Studydesk-Width': String(frame.width),
              'X-Studydesk-Height': String(frame.height)
            });
            return;
          }
          if (req.method === 'GET' && packMatch[2] === 'transcript.txt') {
            const text = service.transcriptText(pack);
            res.writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': Buffer.byteLength(text),
              'Cache-Control': 'no-store',
              ...cors
            });
            res.end(text);
            return;
          }
          if (req.method === 'POST' && packMatch[2] === 'export') {
            const descriptor = await service.createReviewBundle(pack);
            sendJson(res, 200, { ok: true, ...descriptor });
            return;
          }
        }
        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (error) {
        try {
          sendError(res, error);
        } catch {
          res.destroy();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    url: baseUrl,
    token,
    vaultRoot,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => {
          kbStore.close();
          vpmStore.close();
          store.close();
          done();
        });
      })
  };
}
