import { handleDeskReceiverRoute, type ReceiverDeskApi } from './deskReceiverRoutes';
import { redactWindowsPaths } from '../shared/sanitizeError';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { CaptionCue } from '../entities/transcript/segment';
import { parseNoteWriteRequest, type NotesApi } from '../entities/notes/notesApi';
import { parseAdditionalSourcesFromRecord } from '../entities/notes/distillNote';
import { guardTaskMutationWhileLeased } from '../plugins/video-distill/taskOperationLease';
import {
  verifySharedBatchCompletion,
  verifyVaultCompletionForTask
} from '../plugins/video-distill/vaultPublishJournal';
import { resolveTaskTargetId } from '../plugins/video-distill/routes';
import { taskAudioChunkStoreOf } from '../core/taskStore';
import { handleVideoMcpRoute, isOwnedVideoMcpRoute, type VideoMcpContext } from './videoMcpRoutes';
import type { NotesVault } from '../entities/notes/notesVault';
import type { TaskStoreLike } from '../core/contracts';
import {
  appendPartialAsrDistilledCoverageNote,
  type DistillTaskStatus,
  type UpdateDistillTaskInput
} from '../shared/tasks';

export const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** M09: total bytes buffered across all concurrent HTTP bodies + WS sessions. */
export const MAX_CONCURRENT_CAPTURE_BYTES = 96 * 1024 * 1024;
export const MAX_ACTIVE_WS_SESSIONS = 4;
const OPERATION_ID_CACHE_LIMIT = 200;
const OPERATION_ID_TTL_MS = 30 * 60 * 1000;
const SAFE_5XX_ERROR_CODES = new Set([
  'internal_error',
  'service_unavailable',
  'timeout',
  'update_failed',
  'artifact_corrupt',
  'FEATURE_UNAVAILABLE'
]);

export interface ExtensionRect {
  css?: { x?: number; y?: number; width?: number; height?: number };
  device?: { x?: number; y?: number; width?: number; height?: number };
  output?: { width?: number; height?: number };
  screenshot?: { width?: number; height?: number };
  viewport?: { width?: number; height?: number };
  dpr?: number;
  scaleX?: number;
  scaleY?: number;
  scaleMismatch?: boolean;
  clippedByScreenshot?: boolean;
  [key: string]: unknown;
}

export interface ExtensionCapturePayload {
  url?: string;
  title?: string;
  t?: number;
  rect?: ExtensionRect;
  image?: string;
  audio?: string | null;
  captions?: unknown;
  label?: string;
  note?: string;
  action?: string;
  source?: string;
  transport?: string;
  savedAt?: string;
  stats?: Record<string, unknown>;
  operationId?: string;
  track?: 'manual' | 'distill';
  sessionId?: string;
  startedAtSeconds?: number;
  endedAtSeconds?: number;
  captionsTruncated?: boolean;
  captionCoverageSeconds?: number;
  captionIntervals?: Array<[number, number]>;
  capturedAt?: string;
  rateSegments?: Array<{
    videoStart: number;
    videoEnd: number;
    wallStartMs: number;
    wallEndMs: number;
    playbackRate: number;
    paused?: boolean;
  }>;
  segmentIndex?: number;
  segmentTotal?: number;
  [key: string]: unknown;
}

export interface DecodedBuffer {
  buffer: Buffer;
  mime: string;
}

export interface DecodedCapture {
  payload: ExtensionCapturePayload;
  image: DecodedBuffer | null;
  audio: DecodedBuffer | null;
  transport: string;
  rawSource: string;
}

export type CaptureOutcome =
  | { cardId: string; anchor: string; idempotent_replay?: boolean; duplicate?: boolean }
  | { error: string };

export class ReceiverPayloadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 413, code = 'payload_too_large') {
    super(message);
    this.name = 'ReceiverPayloadError';
    this.status = status;
    this.code = code;
  }
}

export interface ReceiverVpmApi {
  rpc(method: string, params: Record<string, unknown>): Promise<unknown>;
  listPacks?(): {
    packs: Array<{
      pack: string;
      counts: { scenes: number; segments: number };
      duration_s?: number | null;
    }>;
  };
  getPackFrameBinary(
    pack: string,
    t: number,
    width: number | null
  ): { buffer: Buffer; mimeType: string; width: number; height: number };
  artifactFile(id: string): { buffer: Buffer; mimeType: string; filename: string };
  createReviewBundle(pack: string): Record<string, unknown> | Promise<Record<string, unknown>>;
  exportZip(id: string): { buffer: Buffer; filename: string };
  transcriptText(pack?: unknown): string;
}

export type ReceiverNotesApi = NotesApi;

export interface ReceiverRouteEntry {
  pluginId: string;
  /** Returns `true` once the route handled the request (response already written). */
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ) => Promise<boolean> | boolean;
}

export interface ReceiverRouteSource {
  list(): ReceiverRouteEntry[];
}

export interface ReceiverOptions {
  token: string;
  port?: number;
  host?: string;
  /** Per-request body ceiling (default 64 MiB; tests may lower it). */
  maxBodyBytes?: number;
  /** Total concurrent in-memory capture budget (default 96 MiB; tests may lower it). */
  maxConcurrentBytes?: number;
  onCapture: (capture: DecodedCapture) => Promise<CaptureOutcome> | CaptureOutcome;
  /** Persistent idempotency lookup (e.g. backed by SQLite operation_id) so retries survive restart. */
  findIdempotentCapture?: (operationId: string) => CaptureOutcome | null;
  notes?: ReceiverNotesApi;
  desk?: ReceiverDeskApi;
  vpm?: ReceiverVpmApi;
  /** Routes registered by plugins through the kernel's `RouteRegistry`. */
  routes?: ReceiverRouteSource;
  /** Task store used for the built-in `/api/tasks` fallback (GET / PATCH / DELETE). */
  tasks?: TaskStoreLike;
  notesVault?: NotesVault;
  /** Issue #23 restricted video-notes MCP routes; handled before plugin routes. */
  videoMcp?: VideoMcpContext;
  logger?: (type: string, data?: object) => void;
}

export const VIDEO_MCP_ROUTE_BODY_LIMIT = 64 * 1024;

/** Cheap pre-check; the adapter re-validates method/path itself. */
export function isVideoMcpRoutePath(pathname: string): boolean {
  return (
    pathname === '/api/app/status' ||
    pathname === '/api/tasks/start-video' ||
    pathname === '/api/tasks/control-video' ||
    pathname === '/api/player/control' ||
    pathname === '/api/notes/read' ||
    pathname === '/api/notes/manage' ||
    /^\/api\/tasks\/[^/]+\/(?:status|retry|cancel|remove)$/.test(pathname)
  );
}

type VideoMcpRouteDispatcher = (
  ctx: VideoMcpContext,
  methodRaw: string,
  pathname: string,
  raw: Buffer | null,
  query?: URLSearchParams
) => Promise<{ status: number; body: Record<string, unknown> } | null>;

const dispatchVideoMcpRoute: VideoMcpRouteDispatcher = handleVideoMcpRoute;

function listManagedNoteFolders(vaultRoot: string): string[] {
  const folders: string[] = [];
  let realNotesRoot: string;
  try {
    const notesAbs = path.join(vaultRoot, 'notes');
    const st = fs.lstatSync(notesAbs);
    if (st.isSymbolicLink() || !st.isDirectory()) return folders;
    realNotesRoot = fs.realpathSync(notesAbs);
  } catch {
    return folders;
  }
  const walk = (dirAbs: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'assets') continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const abs = path.join(dirAbs, entry.name);
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const real = fs.realpathSync(abs);
        if (!real.startsWith(realNotesRoot + path.sep)) continue;
      } catch {
        continue;
      }
      const rel = `${relPrefix}/${entry.name}`;
      folders.push(rel);
      walk(abs, rel);
    }
  };
  walk(realNotesRoot, 'notes');
  folders.sort((a, b) => a.localeCompare(b));
  return folders;
}

export interface ReceiverHandle {
  host: string;
  port: number;
  url: string;
  /** Current active token (always reads the live value after `setToken`). */
  token: string;
  /** Hot-swap the pairing token in place: old token fails 401 immediately, new token succeeds. */
  setToken: (nextToken: string) => void;
  close: () => Promise<void>;
}

export function decodeDataUrl(value: unknown): DecodedBuffer | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!value.startsWith('data:')) return null;
  const comma = value.indexOf(',');
  if (comma < 0) return null;
  const header = value.slice(5, comma);
  const mime = header.split(';')[0] || 'application/octet-stream';
  const isBase64 = /;base64(?:;|$)/i.test(header);
  try {
    const payload = value.slice(comma + 1);
    const buffer = isBase64
      ? Buffer.from(payload, 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8');
    return buffer.length > 0 ? { buffer, mime } : null;
  } catch {
    return null;
  }
}

export function normalizeCaptionCues(raw: unknown): CaptionCue[] {
  if (!Array.isArray(raw)) return [];
  const cues: CaptionCue[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = item.replace(/\s+/g, ' ').trim();
      if (text) cues.push({ from: 0, text });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as { from?: unknown; text?: unknown };
    if (typeof record.text !== 'string') continue;
    const text = record.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const from = Number(record.from);
    cues.push({ from: Number.isFinite(from) && from >= 0 ? from : 0, text });
  }
  return cues;
}

export function normalizeCaptions(raw: unknown): string[] {
  return normalizeCaptionCues(raw).map((cue) => {
    const total = Math.floor(cue.from);
    const minutes = Math.floor(total / 60);
    const seconds = String(total % 60).padStart(2, '0');
    return `[${minutes}:${seconds}] ${cue.text}`;
  });
}

/** M09: echo segment coordinates on capture responses without altering the payload. */
export function captureSegmentMeta(payload: ExtensionCapturePayload): {
  segmentIndex?: number;
  segmentTotal?: number;
} {
  const meta: { segmentIndex?: number; segmentTotal?: number } = {};
  if (
    typeof payload.segmentIndex === 'number' &&
    Number.isFinite(payload.segmentIndex) &&
    payload.segmentIndex >= 0
  ) {
    meta.segmentIndex = Math.floor(payload.segmentIndex);
  }
  if (
    typeof payload.segmentTotal === 'number' &&
    Number.isFinite(payload.segmentTotal) &&
    payload.segmentTotal > 0
  ) {
    meta.segmentTotal = Math.floor(payload.segmentTotal);
  }
  return meta;
}

export function extensionForMime(mime: string, fallback = 'webm'): string {
  const lower = mime.toLowerCase();
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  return fallback;
}

const TASK_STATUS_VALUES: readonly DistillTaskStatus[] = [
  'queued',
  'preparing',
  'ready_for_agent',
  'distilled',
  'failed',
  'cancelled'
];

function taskUpdateFromBody(taskId: string, body: Record<string, unknown>): UpdateDistillTaskInput {
  const input: UpdateDistillTaskInput = { id: taskId };
  if (
    typeof body.status === 'string' &&
    (TASK_STATUS_VALUES as readonly string[]).includes(body.status)
  ) {
    input.status = body.status as DistillTaskStatus;
  }
  if (typeof body.title === 'string') input.title = body.title;
  if (typeof body.subject === 'string') input.subject = body.subject;
  if (typeof body.course === 'string') input.course = body.course;
  if (typeof body.lesson === 'string') input.lesson = body.lesson;
  if (typeof body.packId === 'string' || body.packId === null) input.packId = body.packId;
  if (typeof body.progress === 'number' && Number.isFinite(body.progress)) {
    input.progress = body.progress;
  }
  if (typeof body.progressLabel === 'string') input.progressLabel = body.progressLabel;
  if (typeof body.frameCount === 'number' && Number.isFinite(body.frameCount)) {
    input.frameCount = body.frameCount;
  }
  if (typeof body.segmentCount === 'number' && Number.isFinite(body.segmentCount)) {
    input.segmentCount = body.segmentCount;
  }
  if (
    body.durationSeconds === null ||
    (typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds))
  ) {
    input.durationSeconds = body.durationSeconds;
  }
  if (typeof body.coverageNote === 'string') input.coverageNote = body.coverageNote;
  if (body.asrMode === 'realtime' || body.asrMode === 'offline') input.asrMode = body.asrMode;
  if (typeof body.pendingAudioChunks === 'number' && Number.isFinite(body.pendingAudioChunks)) {
    input.pendingAudioChunks = Math.max(0, Math.floor(body.pendingAudioChunks));
  }
  if (body.error === null || typeof body.error === 'string') input.error = body.error;
  return input;
}

function timingSafeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

interface BodyBudgetHooks {
  reserve(bytes: number): boolean;
  release(): void;
  limitError(): Error;
  budgetError(): Error;
}

function readBodyInternal(
  req: http.IncomingMessage,
  limit = MAX_BODY_BYTES,
  hooks?: BodyBudgetHooks
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const failWith = (error: Error): void => {
      if (settled) return;
      settled = true;
      hooks?.release();
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return; // keep draining without buffering after rejection
      if (total + chunk.length > limit) {
        failWith(
          hooks
            ? hooks.limitError()
            : new ReceiverPayloadError(`body exceeds ${limit} bytes`, 413, 'payload_too_large')
        );
        return;
      }
      if (hooks && !hooks.reserve(chunk.length)) {
        failWith(hooks.budgetError());
        return;
      }
      total += chunk.length;
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (error) => {
      failWith(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

/** Redacts receiver tokens / query credentials / URL userinfo before logging (M09). */
export function redactSensitiveText(text: string, token?: string): string {
  let output = typeof text === 'string' ? text : String(text);
  if (token) output = output.split(token).join('[redacted-token]');
  output = output.replace(
    /\b(?:authorization|proxy-authorization|x-studydesk-token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;}"']+/gi,
    '[redacted-header]'
  );
  output = output.replace(
    /("(?:token|access_token|api_key|apikey|secret|password|authorization)"\s*:\s*")[^"]*(")/gi,
    '$1[redacted]$2'
  );
  output = output.replace(
    /([?&](?:token|access[_-]?token|access[_-]?key|api[_-]?key|apikey|auth(?:[_-]?key|[_-]?token|orization)?|key|secret|client_secret|sig|sign|signature|password|passwd|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))=)[^&#\s]+/gi,
    '$1[redacted]'
  );
  output = redactWindowsPaths(output, '[redacted-path]');
  output = output.replace(
    /(?:file:\/\/)?\/(?:Users|home|root|private|tmp|var|etc|opt|Applications|Volumes|Library|mnt|srv)\/[^\s"'`<>|]+/g,
    '[redacted-path]'
  );
  output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  output = output.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@');
  output = output.replace(
    /(?<![A-Za-z0-9_])[^\s/:@"'<>]+:[^\s/@"'<>]+@(?=[A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\[)/gi,
    '[redacted]@'
  );
  return output;
}

function parseMetaHeader(value: unknown): ExtensionCapturePayload {
  if (typeof value !== 'string' || !value) return {};
  try {
    const decoded = value.startsWith('%') ? decodeURIComponent(value) : value;
    const parsed: unknown = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? (parsed as ExtensionCapturePayload) : {};
  } catch {
    return {};
  }
}

export function createReceiver(options: ReceiverOptions): Promise<ReceiverHandle> {
  const host = options.host ?? '127.0.0.1';
  const log = options.logger ?? ((): void => undefined);
  let activeToken = options.token;
  // Every token ever active stays redacted from logs (old tokens must never leak either).
  const redactionTokens = new Set<string>([options.token]);
  const redact = (text: string): string => {
    let output = text;
    for (const token of redactionTokens) {
      if (token) output = redactSensitiveText(output, token);
    }
    return output;
  };
  const sockets = new Set<WebSocket>();
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxConcurrentBytes = options.maxConcurrentBytes ?? MAX_CONCURRENT_CAPTURE_BYTES;
  const responseOrigins = new WeakMap<http.ServerResponse, string | undefined>();
  const requestBudgets = new WeakMap<http.IncomingMessage, { bytes: number }>();
  let inflightBytes = 0;

  const releaseRequestBudget = (budget: { bytes: number }): void => {
    if (budget.bytes > 0) {
      inflightBytes = Math.max(0, inflightBytes - budget.bytes);
      budget.bytes = 0;
    }
  };
  const readBody = (req: http.IncomingMessage, limit = maxBodyBytes): Promise<Buffer> => {
    const budget = requestBudgets.get(req) ?? { bytes: 0 };
    requestBudgets.set(req, budget);
    return readBodyInternal(req, limit, {
      reserve(bytes) {
        if (inflightBytes + bytes > maxConcurrentBytes) return false;
        inflightBytes += bytes;
        budget.bytes += bytes;
        return true;
      },
      release() {
        releaseRequestBudget(budget);
      },
      limitError() {
        return new ReceiverPayloadError(
          `请求体超过单次上限 ${limit} 字节（已拒绝，未落盘）`,
          413,
          'payload_too_large'
        );
      },
      budgetError() {
        return new ReceiverPayloadError(
          `接收端并发内存预算已满（上限 ${maxConcurrentBytes} 字节，当前占用 ${inflightBytes} 字节）。` +
            '请稍后重试；带同一 operationId 的重发是幂等的，不会重复落卡。',
          413,
          'memory_budget_exceeded'
        );
      }
    });
  };

  const originAllowed = (origin: string | undefined): boolean => {
    if (!origin) return true; // non-browser local tools (curl / tests) omit Origin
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
  };
  const corsHeaders = (res: http.ServerResponse): Record<string, string> => {
    const headers: Record<string, string> = {
      'Access-Control-Allow-Headers':
        'Authorization, Content-Type, X-Studydesk-Token, X-Studydesk-Meta',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin'
    };
    const origin = responseOrigins.get(res);
    if (origin && originAllowed(origin)) headers['Access-Control-Allow-Origin'] = origin;
    return headers;
  };
  /**
   * Every JSON error body passes through the same token redaction as logs.
   * Error strings frequently embed the request URL, an echo of the failing
   * Authorization header, or an upstream exception; none of those may reach
   * the caller in plaintext.
   */
  const safeErrorText = (value: unknown): string => {
    const raw = value instanceof Error ? value.message : String(value);
    const redacted = redact(raw);
    return redacted || 'request failed';
  };
  const sanitizeErrorBody = (status: number, body: object): Record<string, unknown> => {
    if (status < 400) return body as Record<string, unknown>;
    const rawBody = body as Record<string, unknown>;
    const next: Record<string, unknown> = { ...rawBody };
    if (status === 503 && next.code === 'DESK_UNAVAILABLE') {
      return { ok: false, code: 'DESK_UNAVAILABLE', error: 'Desk service is unavailable' };
    }
    if (status >= 500) {
      // 5xx bodies are fixed: only the allow-listed code survives plus a small
      // task id. Hints/missing/candidate fields can carry upstream text and
      // must not bypass the redaction applied to 4xx `error`.
      const code =
        typeof next.code === 'string' && SAFE_5XX_ERROR_CODES.has(next.code)
          ? next.code
          : 'internal_error';
      const taskId =
        typeof rawBody.task_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(rawBody.task_id)
          ? rawBody.task_id
          : null;
      return {
        ok: false,
        error: 'internal receiver error',
        code,
        ...(taskId ? { task_id: taskId } : {})
      };
    }
    if (next.error !== undefined) next.error = safeErrorText(next.error);
    return next;
  };
  const json = (res: http.ServerResponse, status: number, body: object): void => {
    const text = JSON.stringify(sanitizeErrorBody(status, body));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      ...corsHeaders(res)
    });
    res.end(text);
  };
  const binary = (
    res: http.ServerResponse,
    status: number,
    body: Buffer,
    contentType: string,
    extra: Record<string, string> = {}
  ): void => {
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      ...corsHeaders(res),
      ...extra
    });
    res.end(body);
  };
  const fail = (res: http.ServerResponse, error: unknown): void => {
    const explicitStatus =
      typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : null;
    const status = explicitStatus ?? 500;
    const safeStatus = Number.isFinite(status) && status >= 400 && status <= 599 ? status : 500;
    // Errors escaping a route/handler are unexpected: the caller only gets a
    // redacted summary, never an unvetted stack trace or echoed credential.
    const rawMessage = error instanceof Error ? error.message : String(error);
    // Unexpected 500s (no explicit status) never echo the raw exception text.
    // Explicit domain errors keep their redacted message, e.g. VpmError 500.
    const message =
      safeStatus >= 500 && explicitStatus === null
        ? 'internal receiver error'
        : safeErrorText(rawMessage);
    const code = (error as { code?: unknown })?.code;
    json(res, safeStatus, {
      ok: false,
      error: message,
      ...(typeof code === 'string' ? { code } : {})
    });
  };
  const tokenFromRequest = (req: http.IncomingMessage, url: URL): string => {
    const header = req.headers['x-studydesk-token'];
    if (typeof header === 'string' && header) return header;
    const authorization = req.headers.authorization;
    if (typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)) {
      return authorization.replace(/^Bearer\s+/i, '').trim();
    }
    return url.searchParams.get('token') ?? '';
  };
  const authorized = (req: http.IncomingMessage, url: URL): boolean =>
    timingSafeEqualText(tokenFromRequest(req, url), activeToken);

  // M08: stable operationId => idempotent capture across WS/HTTP fallback.
  const operationCache = new Map<
    string,
    { outcome: { cardId: string; anchor: string }; at: number }
  >();
  const operationInflight = new Map<string, Promise<CaptureOutcome>>();
  const operationIdOf = (capture: DecodedCapture): string | null => {
    const raw = capture.payload.operationId;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, 200) : null;
  };
  const pruneOperationCache = (): void => {
    const now = Date.now();
    for (const [key, entry] of operationCache) {
      if (now - entry.at > OPERATION_ID_TTL_MS) operationCache.delete(key);
    }
    while (operationCache.size > OPERATION_ID_CACHE_LIMIT) {
      const oldest = operationCache.keys().next().value;
      if (typeof oldest !== 'string') break;
      operationCache.delete(oldest);
    }
  };

  const runCapture = async (capture: DecodedCapture): Promise<CaptureOutcome> => {
    const operationId = operationIdOf(capture);
    if (operationId) {
      const cached = operationCache.get(operationId);
      if (cached && Date.now() - cached.at <= OPERATION_ID_TTL_MS) {
        log('receiver-capture-idempotent-replay', { operationId });
        return { ...cached.outcome, idempotent_replay: true, duplicate: true };
      }
      const pending = operationInflight.get(operationId);
      if (pending) {
        const shared = await pending;
        return 'error' in shared ? shared : { ...shared, idempotent_replay: true, duplicate: true };
      }
    }
    const execute = async (): Promise<CaptureOutcome> => {
      try {
        // M08: after an app restart / LRU eviction the in-memory map is empty.
        // Consult the persistent operation_id -> card lookup before creating
        // another card; a hit is an idempotent success and never calls onCapture.
        if (operationId && options.findIdempotentCapture) {
          const persisted = options.findIdempotentCapture(operationId);
          if (persisted && !('error' in persisted)) {
            const outcome = { cardId: persisted.cardId, anchor: persisted.anchor };
            operationCache.set(operationId, { outcome, at: Date.now() });
            pruneOperationCache();
            log('receiver-capture-idempotent-replay', { operationId, persisted: true });
            return { ...outcome, idempotent_replay: true, duplicate: true };
          }
        }
        return await options.onCapture(capture);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log('receiver-capture-error', { message: redact(message) });
        return { error: message };
      }
    };
    if (!operationId) return await execute();
    const pending = execute();
    operationInflight.set(operationId, pending);
    try {
      const outcome = await pending;
      if (!('error' in outcome)) {
        operationCache.set(operationId, {
          outcome: { cardId: outcome.cardId, anchor: outcome.anchor },
          at: Date.now()
        });
        pruneOperationCache();
      }
      return outcome;
    } finally {
      operationInflight.delete(operationId);
    }
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        responseOrigins.set(res, req.headers.origin);
        const requestBudget = { bytes: 0 };
        requestBudgets.set(req, requestBudget);
        const releaseOnDone = (): void => releaseRequestBudget(requestBudget);
        res.once('finish', releaseOnDone);
        res.once('close', releaseOnDone);
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
        const pathname = url.pathname;
        if (req.method === 'OPTIONS') {
          if (!originAllowed(req.headers.origin)) {
            json(res, 403, { ok: false, error: 'origin not allowed' });
            return;
          }
          res.writeHead(204, corsHeaders(res));
          res.end();
          return;
        }
        if (req.method === 'GET' && pathname === '/api/health') {
          json(res, 200, { ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' });
          return;
        }
        if (!originAllowed(req.headers.origin)) {
          json(res, 403, {
            ok: false,
            ...(pathname.startsWith('/api/desk/') || isVideoMcpRoutePath(pathname)
              ? { code: 'ORIGIN_NOT_ALLOWED' }
              : {}),
            error: 'origin not allowed'
          });
          return;
        }
        if (!authorized(req, url)) {
          json(res, 401, {
            ok: false,
            ...(pathname.startsWith('/api/desk/') || isVideoMcpRoutePath(pathname)
              ? { code: 'UNAUTHORIZED' }
              : {}),
            error: 'missing or invalid token'
          });
          return;
        }
        if (
          options.videoMcp &&
          (isOwnedVideoMcpRoute(pathname) || isVideoMcpRoutePath(pathname))
        ) {
          const needsBody = req.method === 'POST';
          let raw: Buffer | null = null;
          try {
            raw = needsBody ? await readBody(req, VIDEO_MCP_ROUTE_BODY_LIMIT) : null;
          } catch (error) {
            if (error instanceof ReceiverPayloadError && error.status === 413) {
              json(res, 413, {
                ok: false,
                code:
                  error.code === 'memory_budget_exceeded'
                    ? 'MEMORY_BUDGET_EXCEEDED'
                    : 'PAYLOAD_TOO_LARGE',
                error:
                  error.code === 'memory_budget_exceeded'
                    ? '接收端暂时内存预算不足，请稍后重试'
                    : `请求体超过 ${VIDEO_MCP_ROUTE_BODY_LIMIT} 字节上限`
              });
              return;
            }
            throw error;
          }
          const result = await dispatchVideoMcpRoute(
            options.videoMcp,
            req.method ?? 'GET',
            pathname,
            raw,
            url.searchParams
          );
          if (!result) {
            json(res, 404, {
              ok: false,
              code: 'FEATURE_ROUTE_UNAVAILABLE',
              error: 'route not available'
            });
            return;
          }
          json(res, result.status, result.body);
          return;
        }
        if (req.method === 'POST' && pathname.startsWith('/api/desk/')) {
          const raw = await readBody(req, 2 * 1024 * 1024);
          let body: unknown;
          try {
            body = JSON.parse(raw.toString('utf8') || '{}');
          } catch {
            json(res, 400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON' });
            return;
          }
          const result = await handleDeskReceiverRoute(pathname, body, options.desk);
          if (result) {
            json(res, result.status, result.body);
            return;
          }
        }
        if (options.routes) {
          let routeList: ReceiverRouteEntry[] = [];
          try {
            routeList = options.routes.list();
          } catch {
            routeList = [];
          }
          for (const route of routeList) {
            let handled = false;
            try {
              handled = await route.handler(req, res, url);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              log('receiver-route-error', {
                pluginId: route.pluginId,
                path: redact(pathname),
                message: redact(message)
              });
              if (!res.headersSent) fail(res, error);
              else if (!res.writableEnded) res.end();
              return;
            }
            if (handled) {
              if (!res.writableEnded) res.end();
              return;
            }
          }
        }
        const isVpmPath =
          pathname.startsWith('/api/vpm/') ||
          pathname.startsWith('/api/packs/') ||
          pathname.startsWith('/api/artifacts/') ||
          pathname.startsWith('/api/exports/');
        if (isVpmPath) {
          const vpm = options.vpm;
          if (!vpm) {
            json(res, 501, { ok: false, error: 'vpm api not available' });
            return;
          }
          if (req.method === 'POST' && pathname === '/api/vpm/rpc') {
            const raw = await readBody(req, 4 * 1024 * 1024);
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
            } catch {
              json(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            if (typeof body.method !== 'string' || !body.method) {
              json(res, 400, { ok: false, error: 'method is required' });
              return;
            }
            const params =
              body.params && typeof body.params === 'object' && !Array.isArray(body.params)
                ? (body.params as Record<string, unknown>)
                : {};
            const result = await vpm.rpc(body.method, params);
            json(res, 200, { ok: true, result });
            return;
          }
          let decodedPath = pathname;
          try {
            decodedPath = decodeURIComponent(pathname);
          } catch {
            json(res, 400, { ok: false, error: 'invalid path encoding' });
            return;
          }
          const artifactMatch = /^\/api\/(?:vpm\/)?artifacts\/([^/]+)$/.exec(decodedPath);
          if (req.method === 'GET' && artifactMatch?.[1]) {
            const file = vpm.artifactFile(artifactMatch[1]);
            binary(res, 200, file.buffer, file.mimeType, {
              'Content-Disposition': `inline; filename="${file.filename}"`
            });
            return;
          }
          const exportMatch = /^\/api\/(?:vpm\/)?exports\/([^/]+)$/.exec(decodedPath);
          if (req.method === 'GET' && exportMatch?.[1]) {
            const file = vpm.exportZip(exportMatch[1]);
            binary(res, 200, file.buffer, 'application/zip', {
              'Content-Disposition': `attachment; filename="${file.filename}"`
            });
            return;
          }
          const packMatch =
            /^\/api\/(?:vpm\/)?packs\/([^/]+)\/(frame|export|transcript\.txt)$/.exec(decodedPath);
          if (packMatch?.[1] && packMatch[2]) {
            const pack = packMatch[1];
            const action = packMatch[2];
            if (req.method === 'GET' && action === 'frame') {
              const tRaw = url.searchParams.get('t');
              if (tRaw === null || tRaw === '') {
                json(res, 400, {
                  ok: false,
                  error: 't query parameter is required (number seconds)'
                });
                return;
              }
              const t = Number(tRaw);
              if (!Number.isFinite(t) || t < 0) {
                json(res, 400, { ok: false, error: 't must be a non-negative number in seconds' });
                return;
              }
              const widthRaw = url.searchParams.get('width');
              let width: number | null = null;
              if (widthRaw !== null && widthRaw !== '') {
                const numeric = Number(widthRaw);
                if (!Number.isInteger(numeric) || numeric < 160 || numeric > 3840) {
                  json(res, 400, { ok: false, error: 'width must be an integer 160–3840' });
                  return;
                }
                width = numeric;
              }
              const frame = vpm.getPackFrameBinary(pack, t, width);
              binary(res, 200, frame.buffer, frame.mimeType, {
                'X-Studydesk-Width': String(frame.width),
                'X-Studydesk-Height': String(frame.height)
              });
              return;
            }
            if (req.method === 'GET' && action === 'transcript.txt') {
              const text = vpm.transcriptText(pack);
              res.writeHead(200, {
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': Buffer.byteLength(text),
                'Cache-Control': 'no-store',
                ...corsHeaders(res)
              });
              res.end(text);
              return;
            }
            if (req.method === 'POST' && action === 'export') {
              const descriptor = await vpm.createReviewBundle(pack);
              json(res, 200, { ok: true, ...descriptor });
              return;
            }
          }
          json(res, 404, { ok: false, error: 'not found' });
          return;
        }
        if (pathname.startsWith('/api/notes/')) {
          if (!options.notes) {
            json(res, 501, { ok: false, error: 'notes api not available' });
            return;
          }
          const api = options.notes;
          if (req.method === 'GET' && pathname === '/api/notes/session') {
            const result = api.getSession(url.searchParams.get('day'));
            json(res, result.ok ? 200 : 422, result);
            return;
          }
          if (req.method === 'GET' && pathname === '/api/notes/list') {
            const includeFoldersRaw = url.searchParams.get('include_folders');
            if (
              includeFoldersRaw !== null &&
              includeFoldersRaw !== 'true' &&
              includeFoldersRaw !== 'false'
            ) {
              json(res, 400, {
                ok: false,
                code: 'INVALID_ARGUMENT',
                error: 'include_folders 必须是 true 或 false'
              });
              return;
            }
            const notes = api.listNotes();
            if (includeFoldersRaw === 'true') {
              const folders = options.notesVault
                ? listManagedNoteFolders(options.notesVault.root)
                : Array.from(
                    new Set(
                      notes.flatMap((note) => {
                        const parts = note.relPath.split('/');
                        const out: string[] = [];
                        for (let i = 2; i < parts.length; i += 1) {
                          out.push(parts.slice(0, i).join('/'));
                        }
                        return out;
                      })
                    )
                  ).sort((a, b) => a.localeCompare(b));
              json(res, 200, { ok: true, notes, folders });
              return;
            }
            json(res, 200, { ok: true, notes });
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/write') {
            const raw = await readBody(req, 2 * 1024 * 1024);
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
            } catch {
              json(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            const write = parseNoteWriteRequest(body);
            if (!write) {
              json(res, 400, {
                ok: false,
                error:
                  'subject, course, lesson and body are required; taskId identifies a single-note write'
              });
              return;
            }
            const result = api.writeNote(write);
            const status = result.ok ? 200 : result.conflict ? 409 : 422;
            json(res, status, result);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/asset') {
            const raw = await readBody(req, 16 * 1024 * 1024);
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
            } catch {
              json(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            if (
              typeof body.subject !== 'string' ||
              typeof body.course !== 'string' ||
              typeof body.assetPath !== 'string' ||
              typeof body.base64 !== 'string'
            ) {
              json(res, 400, {
                ok: false,
                error: 'subject, course, assetPath and base64 are required'
              });
              return;
            }
            const buffer = Buffer.from(body.base64, 'base64');
            const result = api.writeAsset({
              subject: body.subject,
              course: body.course,
              assetPath: body.assetPath,
              cardId: typeof body.cardId === 'string' ? body.cardId : undefined,
              artifactId: typeof body.artifactId === 'string' ? body.artifactId : undefined,
              buffer,
              overwrite: body.overwrite === true
            });
            const status = result.ok ? 200 : result.error?.startsWith('exists') ? 409 : 422;
            json(res, status, result);
            return;
          }
          if (req.method === 'POST' && pathname === '/api/notes/export') {
            const raw = await readBody(req, 1024 * 1024);
            let body: Record<string, unknown>;
            try {
              body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
            } catch {
              json(res, 400, { ok: false, error: 'invalid json' });
              return;
            }
            if (
              typeof body.subject !== 'string' ||
              typeof body.course !== 'string' ||
              typeof body.lesson !== 'string'
            ) {
              json(res, 400, { ok: false, error: 'subject, course and lesson are required' });
              return;
            }
            const result = api.exportPack({
              day: typeof body.day === 'string' && body.day ? body.day : null,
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
              ...(body.include_foreground_note === true || body.includeForegroundNote === true
                ? { includeForegroundNote: true }
                : {})
            });
            json(res, result.ok ? 200 : 422, result);
            return;
          }
          json(res, 404, { ok: false, error: 'not found' });
          return;
        }
        if (pathname === '/api/tasks' || pathname.startsWith('/api/tasks/')) {
          const tasks = options.tasks;
          if (tasks) {
            if (req.method === 'GET' && pathname === '/api/tasks') {
              let listed = tasks.listTasks();
              try {
                const packs = options.vpm?.listPacks?.().packs ?? [];
                const countsByPack = new Map(
                  packs.map((pack) => [
                    pack.pack,
                    {
                      frameCount: pack.counts.scenes,
                      segmentCount: pack.counts.segments,
                      ...(typeof pack.duration_s === 'number'
                        ? { durationSeconds: pack.duration_s }
                        : {})
                    }
                  ])
                );
                listed = listed.map((task) => {
                  const counts = task.packId ? countsByPack.get(task.packId) : undefined;
                  return counts ? { ...task, ...counts } : task;
                });
              } catch {
                // Counts reconciliation is best-effort; never hide tasks.
              }
              json(res, 200, { ok: true, tasks: listed });
              return;
            }
            let decodedTaskPath = pathname;
            try {
              decodedTaskPath = decodeURIComponent(pathname);
            } catch {
              json(res, 400, { ok: false, error: 'invalid path encoding' });
              return;
            }
            const byPackMatch = /^\/api\/tasks\/by-pack\/([^/]+)$/.exec(decodedTaskPath);
            const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(decodedTaskPath);
            const rawTarget =
              byPackMatch?.[1] ?? (taskMatch?.[1] !== 'by-pack' ? taskMatch?.[1] : '');
            if (rawTarget) {
              const resolved = resolveTaskTargetId(tasks, rawTarget);
              if (!resolved.ok) {
                json(res, resolved.status, resolved.body);
                return;
              }
              const taskId = resolved.taskId;
              if (req.method === 'PATCH') {
                const raw = await readBody(req, 1024 * 1024);
                let body: Record<string, unknown>;
                try {
                  const parsedBody: unknown = JSON.parse(raw.toString('utf8') || '{}');
                  body =
                    parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)
                      ? (parsedBody as Record<string, unknown>)
                      : {};
                } catch {
                  json(res, 400, { ok: false, error: 'invalid json' });
                  return;
                }
                let input = taskUpdateFromBody(taskId, body);
                const leaseGuard = guardTaskMutationWhileLeased({
                  taskId,
                  action: 'update',
                  patch: input as unknown as Record<string, unknown>
                });
                if (leaseGuard) {
                  json(res, 409, { ok: false, error: leaseGuard });
                  return;
                }
                let completionWarnings: string[] = [];
                if (input.status === 'distilled') {
                  const existing = tasks.getTask(taskId);
                  if (!existing) {
                    json(res, 404, { ok: false, error: 'task not found' });
                    return;
                  }
                  if (!options.notesVault) {
                    json(res, 409, {
                      ok: false,
                      error: '请先为这个任务成功写回一篇非空的蒸馏笔记，再标为已完成'
                    });
                    return;
                  }
                  const parsedAdditional = parseAdditionalSourcesFromRecord(
                    body,
                    taskId,
                    body.expectedPackId as string | null | undefined
                  );
                  if (!parsedAdditional.ok) {
                    json(res, 400, { ok: false, error: parsedAdditional.error });
                    return;
                  }
                  const additionalSources = parsedAdditional.sources ?? [];
                  const taskDbPath = (options.tasks as { dbPath?: unknown } | undefined)?.dbPath;
                  const draftsDir =
                    typeof taskDbPath === 'string' && taskDbPath && taskDbPath !== ':memory:'
                      ? path.join(path.dirname(taskDbPath), 'drafts')
                      : undefined;
                  const explicitNotePath =
                    typeof (body.notePath ?? body.note_path) === 'string'
                      ? String(body.notePath ?? body.note_path)
                      : undefined;
                  const allowPartialAsr =
                    body.allow_partial_asr === true || body.allowPartialAsr === true;
                  const chunkStore = taskAudioChunkStoreOf(options.tasks);
                  const getTaskAudioChunks = chunkStore
                    ? (id: string) => chunkStore.listAudioChunks(id)
                    : undefined;
                  if (additionalSources.length > 0) {
                    const targets = [
                      { taskId, expectedPackId: body.expectedPackId },
                      ...additionalSources.map((src) => ({
                        taskId: src.taskId,
                        expectedPackId: src.packId
                      }))
                    ];
                    const batchTargets: Array<{
                      task: NonNullable<ReturnType<typeof tasks.getTask>>;
                      expectedPackId: unknown;
                    }> = [];
                    const leasedChecked = new Set<string>();
                    for (const target of targets) {
                      const member = tasks.getTask(target.taskId);
                      if (!member) {
                        json(res, 404, { ok: false, error: `任务不存在：${target.taskId}` });
                        return;
                      }
                      if (!leasedChecked.has(target.taskId)) {
                        leasedChecked.add(target.taskId);
                        const memberLeaseGuard = guardTaskMutationWhileLeased({
                          taskId: target.taskId,
                          action: 'update',
                          patch: input as unknown as Record<string, unknown>
                        });
                        if (memberLeaseGuard) {
                          json(res, 409, { ok: false, error: memberLeaseGuard });
                          return;
                        }
                      }
                      batchTargets.push({ task: member, expectedPackId: target.expectedPackId });
                    }
                    const verifiedBatch = verifySharedBatchCompletion({
                      vault: options.notesVault,
                      targets: batchTargets,
                      ...(draftsDir ? { draftsDir } : {}),
                      ...(explicitNotePath ? { notePath: explicitNotePath } : {}),
                      allowPartialAsr,
                      ...(getTaskAudioChunks ? { getTaskAudioChunks } : {})
                    });
                    if (!verifiedBatch.ok) {
                      json(res, 409, {
                        ok: false,
                        error: verifiedBatch.error,
                        ...(verifiedBatch.hint ? { hint: verifiedBatch.hint } : {})
                      });
                      return;
                    }
                    const progressLabel = input.progressLabel || '已蒸馏并写回成品笔记';
                    const planWarningsById = new Map(
                      verifiedBatch.plans.map((plan) => [plan.task.id, plan.warnings])
                    );
                    let updatedTasks = [];
                    let results = [];
                    if (typeof tasks.completeDistillTasksBatch === 'function') {
                      const committed = tasks.completeDistillTasksBatch({
                        items: verifiedBatch.plans.map((plan) => ({
                          taskId: plan.task.id,
                          expectedPackId: plan.task.packId ?? null,
                          noteRelPath: plan.relPath,
                          ...(plan.partialAsrRescued
                            ? {
                                partialAsrRescued: true,
                                coverageNote: appendPartialAsrDistilledCoverageNote(
                                  plan.task.coverageNote
                                )
                              }
                            : {})
                        })),
                        progressLabel
                      });
                      if (!committed.ok) {
                        json(res, 500, {
                          ok: false,
                          error: `批量结单事务失败，已全部回滚：${committed.error}`
                        });
                        return;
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
                        json(res, 501, {
                          ok: false,
                          error:
                            '当前任务存储不支持原子批量结单事务（completeDistillTasksBatch），已拒绝本次批量操作且未写入任何任务'
                        });
                        return;
                      }
                      for (const plan of verifiedBatch.plans) {
                        const alreadyDistilled = plan.task.status === 'distilled';
                        const nextTask = alreadyDistilled
                          ? plan.task
                          : tasks.updateTask({
                              id: plan.task.id,
                              status: 'distilled',
                              progress: 100,
                              progressLabel,
                              ...(plan.partialAsrRescued
                                ? {
                                    error: null,
                                    coverageNote: appendPartialAsrDistilledCoverageNote(
                                      plan.task.coverageNote
                                    )
                                  }
                                : {})
                            });
                        if (!nextTask) {
                          json(res, 500, {
                            ok: false,
                            error: `更新任务 ${plan.task.id} 状态失败`
                          });
                          return;
                        }
                        if (tasks.recordPublishedDistillNote) {
                          const recorded = tasks.recordPublishedDistillNote({
                            taskId: plan.task.id,
                            noteRelPath: plan.relPath,
                            packId: plan.task.packId ?? null
                          });
                          if (!recorded) {
                            json(res, 500, {
                              ok: false,
                              error: `写入任务 ${plan.task.id} 案头凭据失败`
                            });
                            return;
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
                    const allWarnings = verifiedBatch.plans.flatMap((plan) => plan.warnings);
                    json(res, 200, {
                      ok: true,
                      task: updatedTasks[0]!,
                      tasks: updatedTasks,
                      results,
                      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {})
                    });
                    return;
                  }
                  const verification = verifyVaultCompletionForTask({
                    vault: options.notesVault,
                    task: existing,
                    expectedPackId: body.expectedPackId,
                    ...(draftsDir ? { draftsDir } : {}),
                    ...(explicitNotePath ? { notePath: explicitNotePath } : {}),
                    allowPartialAsr,
                    ...(getTaskAudioChunks ? { getTaskAudioChunks } : {})
                  });
                  if (verification.error) {
                    json(res, 409, {
                      ok: false,
                      error: verification.error,
                      ...(verification.hint ? { hint: verification.hint } : {})
                    });
                    return;
                  }
                  completionWarnings = verification.warnings;
                  if (existing.status === 'distilled') {
                    if (verification.relPath) {
                      tasks.recordPublishedDistillNote?.({
                        taskId,
                        noteRelPath: verification.relPath,
                        packId: existing.packId ?? null
                      });
                    }
                    json(res, 200, {
                      ok: true,
                      task: existing,
                      ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {})
                    });
                    return;
                  }
                  const updated = tasks.updateTask({
                    id: taskId,
                    status: 'distilled',
                    progress: 100,
                    progressLabel: input.progressLabel || '已蒸馏并写回成品笔记',
                    ...(verification.partialAsrRescued
                      ? {
                          error: null,
                          coverageNote: appendPartialAsrDistilledCoverageNote(existing.coverageNote)
                        }
                      : {})
                  });
                  if (!updated) {
                    json(res, 404, { ok: false, error: 'task not found' });
                    return;
                  }
                  if (verification.relPath) {
                    tasks.recordPublishedDistillNote?.({
                      taskId,
                      noteRelPath: verification.relPath,
                      packId: existing.packId ?? null
                    });
                  }
                  json(res, 200, {
                    ok: true,
                    task: updated,
                    ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {})
                  });
                  return;
                }
                if (input.status === 'cancelled') {
                  // Fallback route (no plugin service handle): still advance
                  // generationSeq so an in-flight draft cannot commit after reopen.
                  const currentSeq = tasks.getTask(taskId)?.draftGenerationSeq ?? 0;
                  input.draftGenerationSeq = currentSeq + 1;
                }
                const updated = tasks.updateTask(input);
                if (!updated) {
                  json(res, 404, { ok: false, error: 'task not found' });
                  return;
                }
                json(res, 200, {
                  ok: true,
                  task: updated,
                  ...(completionWarnings.length > 0 ? { warnings: completionWarnings } : {})
                });
                return;
              }
              if (req.method === 'DELETE') {
                const leaseDelete = guardTaskMutationWhileLeased({
                  taskId,
                  action: 'delete'
                });
                if (leaseDelete) {
                  json(res, 409, { ok: false, error: leaseDelete });
                  return;
                }
                const deleted = tasks.deleteTask(taskId);
                if (!deleted) {
                  json(res, 404, { ok: false, error: 'task not found' });
                  return;
                }
                json(res, 200, { ok: true });
                return;
              }
            }
          }
        }
        if (req.method === 'POST' && pathname === '/api/capture') {
          const raw = await readBody(req);
          let body: ExtensionCapturePayload;
          try {
            const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
            body = parsed && typeof parsed === 'object' ? (parsed as ExtensionCapturePayload) : {};
          } catch {
            json(res, 400, { ok: false, error: 'invalid json' });
            return;
          }
          const image = decodeDataUrl(body.image);
          const audio = decodeDataUrl(body.audio);
          if (!image) {
            json(res, 400, { ok: false, error: 'image data URL required' });
            return;
          }
          const outcome = await runCapture({
            payload: body,
            image,
            audio,
            transport: 'http-json',
            rawSource: typeof body.source === 'string' ? body.source : 'http-json'
          });
          const segmentMeta = captureSegmentMeta(body);
          if ('error' in outcome) {
            json(res, 422, { ok: false, ...outcome, ...segmentMeta });
          } else {
            json(res, 200, { ok: true, ...outcome, ...segmentMeta, transport: 'http-json' });
          }
          return;
        }
        if (req.method === 'POST' && pathname === '/api/capture/binary') {
          const raw = await readBody(req);
          const meta = parseMetaHeader(req.headers['x-studydesk-meta']);
          const image = decodeDataUrl(meta.image);
          if (!image) {
            json(res, 400, { ok: false, error: 'x-studydesk-meta must include image data URL' });
            return;
          }
          const mime = (req.headers['content-type'] ?? 'audio/webm').toString();
          const outcome = await runCapture({
            payload: meta,
            image,
            audio: raw.length > 0 ? { buffer: raw, mime } : null,
            transport: 'http-binary',
            rawSource: typeof meta.source === 'string' ? meta.source : 'http-binary'
          });
          const segmentMeta = captureSegmentMeta(meta);
          if ('error' in outcome) {
            json(res, 422, { ok: false, ...outcome, ...segmentMeta });
          } else {
            json(res, 200, {
              ok: true,
              ...outcome,
              ...segmentMeta,
              transport: 'http-binary',
              audioBytes: raw.length
            });
          }
          return;
        }
        json(res, 404, { ok: false, error: 'not found' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log('receiver-http-error', { message: redact(message) });
        try {
          fail(res, error);
        } catch {
          res.destroy();
        }
      }
    })();
  });
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxBodyBytes });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (url.pathname !== '/api/ws' || !originAllowed(req.headers.origin) || !authorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  /** P1-1: per-socket revokers so `setToken` can close live sockets immediately. */
  const connectionRevokers = new Set<() => void>();

  wss.on('connection', (ws: WebSocket) => {
    sockets.add(ws);
    ws.send(JSON.stringify({ type: 'ready', protocol: 'studydesk-ws-v1' }));
    let activeSessions = 0;
    let revoked = false;
    let terminateTimer: NodeJS.Timeout | null = null;
    /** P1-1: bytes reserved by an `end` capture still being accounted for. */
    let inFlightReserved = 0;
    let session: {
      meta: ExtensionCapturePayload;
      image: string | undefined;
      mimeType: string;
      chunks: Buffer[];
      bytes: number;
      reservedBytes: number;
    } | null = null;
    const releaseSession = (): void => {
      if (!session) return;
      if (session.reservedBytes > 0) {
        inflightBytes = Math.max(0, inflightBytes - session.reservedBytes);
      }
      activeSessions = Math.max(0, activeSessions - 1);
      session = null;
    };
    const releaseInFlightReservation = (): void => {
      if (inFlightReserved > 0) {
        inflightBytes = Math.max(0, inflightBytes - inFlightReserved);
        inFlightReserved = 0;
      }
    };
    const revoke = (): void => {
      if (revoked) return;
      revoked = true;
      releaseSession();
      releaseInFlightReservation();
      try {
        ws.close(4001, 'token_rotated');
      } catch {
        // ignore
      }
      // Fallback: a peer that never answers the close handshake is terminated.
      terminateTimer = setTimeout(() => {
        terminateTimer = null;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }, 250);
      terminateTimer.unref?.();
    };
    connectionRevokers.add(revoke);
    ws.on('close', () => {
      if (terminateTimer) {
        clearTimeout(terminateTimer);
        terminateTimer = null;
      }
      connectionRevokers.delete(revoke);
      sockets.delete(ws);
      releaseSession();
      releaseInFlightReservation();
    });
    ws.on('message', (data, isBinary) => {
      if (revoked) return;
      void (async () => {
        try {
          if (revoked) return;
          if (isBinary) {
            if (!session) {
              ws.send(JSON.stringify({ type: 'error', error: 'binary before start' }));
              return;
            }
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            if (session.bytes + chunk.length > maxBodyBytes) {
              releaseSession();
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'payload_too_large',
                  error: `单次录音超过上限 ${maxBodyBytes} 字节，已拒绝该会话（未落卡）；请缩短录音或分段重试`
                })
              );
              return;
            }
            if (inflightBytes + chunk.length > maxConcurrentBytes) {
              releaseSession();
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'memory_budget_exceeded',
                  error: `接收端并发内存预算已满（上限 ${maxConcurrentBytes} 字节）。已中止本次会话；带同一 operationId 重发是幂等的`
                })
              );
              return;
            }
            inflightBytes += chunk.length;
            session.reservedBytes += chunk.length;
            session.bytes += chunk.length;
            session.chunks.push(chunk);
            return;
          }
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;
          if (msg.type === 'start') {
            if (session) {
              ws.send(JSON.stringify({ type: 'error', error: 'session already started' }));
              return;
            }
            if (activeSessions >= MAX_ACTIVE_WS_SESSIONS) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'too_many_sessions',
                  error: `同时进行的录音会话超过上限 ${MAX_ACTIVE_WS_SESSIONS} 个，请稍后重试`
                })
              );
              return;
            }
            const meta = (
              msg.meta && typeof msg.meta === 'object' ? msg.meta : {}
            ) as ExtensionCapturePayload;
            activeSessions += 1;
            session = {
              meta,
              image: typeof msg.image === 'string' ? msg.image : meta.image,
              mimeType:
                typeof msg.mimeType === 'string'
                  ? msg.mimeType
                  : typeof meta.mimeType === 'string'
                    ? meta.mimeType
                    : 'audio/webm;codecs=opus',
              chunks: [],
              bytes: 0,
              reservedBytes: 0
            };
            ws.send(JSON.stringify({ type: 'started', label: meta.label ?? null }));
            return;
          }
          if (msg.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong', ts: new Date().toISOString() }));
            return;
          }
          if (msg.type === 'abort') {
            releaseSession();
            ws.send(JSON.stringify({ type: 'aborted' }));
            return;
          }
          if (msg.type === 'end') {
            if (!session) {
              ws.send(JSON.stringify({ type: 'error', error: 'no active session' }));
              return;
            }
            const active = session;
            // Keep the byte reservation until capture accounting finishes so
            // concurrent sessions cannot exceed the memory budget mid-capture.
            session = null;
            activeSessions = Math.max(0, activeSessions - 1);
            inFlightReserved = active.reservedBytes;
            try {
              const audioBuffer = Buffer.concat(active.chunks, active.bytes);
              const image = decodeDataUrl(active.image);
              if (!image) {
                ws.send(
                  JSON.stringify({
                    type: 'error',
                    error: 'image data URL required in start.meta.image'
                  })
                );
                return;
              }
              const outcome = await runCapture({
                payload: { ...active.meta, transport: 'websocket' },
                image,
                audio:
                  audioBuffer.length > 0 ? { buffer: audioBuffer, mime: active.mimeType } : null,
                transport: 'websocket',
                rawSource: typeof active.meta.source === 'string' ? active.meta.source : 'websocket'
              });
              if (revoked) return;
              const segmentMeta = captureSegmentMeta(active.meta);
              if ('error' in outcome) {
                ws.send(
                  JSON.stringify({
                    type: 'error',
                    ...outcome,
                    error: safeErrorText(outcome.error),
                    ...segmentMeta
                  })
                );
              } else {
                ws.send(
                  JSON.stringify({
                    type: 'saved',
                    ok: true,
                    ...outcome,
                    ...segmentMeta,
                    audioBytes: audioBuffer.length,
                    imageBytes: image.buffer.length
                  })
                );
              }
            } finally {
              releaseInFlightReservation();
              active.reservedBytes = 0;
            }
            return;
          }
          ws.send(JSON.stringify({ type: 'error', error: 'unknown message type' }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          try {
            ws.send(JSON.stringify({ type: 'error', error: safeErrorText(message) }));
          } catch {
            // socket already gone
          }
        }
      })();
    });
  });

  return new Promise<ReceiverHandle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 47821, host, () => {
      const address = server.address() as AddressInfo | null;
      const port = address && typeof address === 'object' ? address.port : 0;
      resolve({
        host,
        port,
        url: `http://${host}:${port}`,
        get token() {
          return activeToken;
        },
        setToken(nextToken: string): void {
          const next = typeof nextToken === 'string' ? nextToken.trim() : '';
          if (!next) throw new Error('receiver token 不能为空');
          const rotated = next !== activeToken;
          activeToken = next;
          redactionTokens.add(next);
          if (rotated) {
            // P1-1: previously-upgraded sockets must lose access immediately.
            for (const revoke of Array.from(connectionRevokers)) {
              try {
                revoke();
              } catch {
                // ignore
              }
            }
          }
        },
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) {
              try {
                socket.terminate();
              } catch {
                // ignore
              }
            }
            wss.close(() => {
              server.close(() => done());
            });
          })
      });
    });
  });
}
