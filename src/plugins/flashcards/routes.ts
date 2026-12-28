import type http from 'node:http';
import type { HttpRouteMatch } from '../../core/contracts';
import type {
  ExportAnkiTsvOptions,
  ListDueCardsOptions,
  SubmitReviewInput,
  SyncVaultOptions
} from '../../shared/flashcards';
import type { FlashcardsService } from './service';

const PREFIX = '/api/flashcards/';
const MAX_BODY_BYTES = 1024 * 1024;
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

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(sanitizeRouteResponse(status, payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function sendText(
  res: http.ServerResponse,
  status: number,
  text: string,
  contentType: string,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(text);
}

async function readJsonBody(
  req: http.IncomingMessage
): Promise<
  { ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'request body too large' };
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return { ok: true, body: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'request body must be a JSON object' };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: 'invalid json' };
  }
}

async function parseBodyOrSend(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<Record<string, unknown> | null> {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    sendJson(res, parsed.status, { ok: false, error: parsed.error });
    return null;
  }
  return parsed.body;
}

function parseBooleanParam(url: URL, name: string, fallback: boolean): boolean | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return null;
}

function parseLimitParam(raw: string | null): { ok: true; limit?: number } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true };
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return { ok: false };
  return { ok: true, limit: value };
}

function parseSyncBody(
  body: Record<string, unknown>
): { ok: true; vaultRoot?: string; options: SyncVaultOptions } | { ok: false; error: string } {
  const options: SyncVaultOptions = {};
  if (body.file !== undefined) {
    if (typeof body.file !== 'string') return { ok: false, error: 'file must be a string' };
    if (body.file.trim()) options.file = body.file.trim();
  }
  if (body.deck !== undefined) {
    if (typeof body.deck !== 'string') return { ok: false, error: 'deck must be a string' };
    if (body.deck.trim()) options.deck = body.deck.trim();
  }
  if (body.clozeMode !== undefined) {
    if (typeof body.clozeMode !== 'boolean') {
      return { ok: false, error: 'clozeMode must be a boolean' };
    }
    options.clozeMode = body.clozeMode;
  }
  if (body.vaultRoot !== undefined) {
    if (typeof body.vaultRoot !== 'string') {
      return { ok: false, error: 'vaultRoot must be a string' };
    }
    if (body.vaultRoot.trim()) return { ok: true, vaultRoot: body.vaultRoot.trim(), options };
  }
  return { ok: true, options };
}

function toReviewInput(body: Record<string, unknown>): SubmitReviewInput {
  const input: SubmitReviewInput = {
    cardId: typeof body.cardId === 'string' ? body.cardId : '',
    rating: body.rating as SubmitReviewInput['rating']
  };
  if (typeof body.elapsedMs === 'number') input.elapsedMs = body.elapsedMs;
  if (typeof body.hesitationThresholdSeconds === 'number') {
    input.hesitationThresholdSeconds = body.hesitationThresholdSeconds;
  }
  return input;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Local REST surface for the receiver / external MCP:
 *   GET  /api/flashcards/summary
 *   POST /api/flashcards/sync
 *   GET  /api/flashcards/due
 *   POST /api/flashcards/review
 *   GET  /api/flashcards/export/anki
 */
export function createFlashcardsRoutes(
  service: FlashcardsService,
  getVaultRoot?: () => string
): HttpRouteMatch {
  return async (req, res, url): Promise<boolean> => {
    const pathname = url.pathname;
    if (pathname !== '/api/flashcards' && !pathname.startsWith(PREFIX)) return false;
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return true;
      }

      if (method === 'GET' && pathname === '/api/flashcards/summary') {
        sendJson(res, 200, { ok: true, summary: service.getSummary() });
        return true;
      }

      if (method === 'POST' && pathname === '/api/flashcards/sync') {
        const body = await parseBodyOrSend(req, res);
        if (!body) return true;
        const parsed = parseSyncBody(body);
        if (!parsed.ok) {
          sendJson(res, 400, { ok: false, error: parsed.error });
          return true;
        }
        const vaultRoot = parsed.vaultRoot ?? getVaultRoot?.() ?? '';
        if (!vaultRoot) {
          sendJson(res, 400, { ok: false, error: 'vaultRoot is required' });
          return true;
        }
        try {
          const result = service.syncFromVault(vaultRoot, parsed.options);
          sendJson(res, 200, { ok: true, vaultRoot, result });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorMessage(error) });
        }
        return true;
      }

      if (method === 'GET' && pathname === '/api/flashcards/due') {
        const includeNew = parseBooleanParam(url, 'includeNew', true);
        if (includeNew === null) {
          sendJson(res, 400, { ok: false, error: 'includeNew must be true or false' });
          return true;
        }
        const limitResult = parseLimitParam(url.searchParams.get('limit'));
        if (!limitResult.ok) {
          sendJson(res, 400, { ok: false, error: 'limit must be a positive integer' });
          return true;
        }
        const options: ListDueCardsOptions = { includeNew };
        const deck = (url.searchParams.get('deck') ?? '').trim();
        if (deck) options.deck = deck;
        if (limitResult.limit !== undefined) options.limit = limitResult.limit;
        const cards = service.listDueCards(options);
        sendJson(res, 200, { ok: true, cards, total: cards.length });
        return true;
      }

      if (method === 'POST' && pathname === '/api/flashcards/review') {
        const body = await parseBodyOrSend(req, res);
        if (!body) return true;
        const result = service.submitReview(toReviewInput(body));
        sendJson(res, result.ok ? 200 : 400, result);
        return true;
      }

      if (method === 'GET' && pathname === '/api/flashcards/export/anki') {
        const includeSourceAnchor = parseBooleanParam(url, 'includeSourceAnchor', true);
        if (includeSourceAnchor === null) {
          sendJson(res, 400, {
            ok: false,
            error: 'includeSourceAnchor must be true or false'
          });
          return true;
        }
        const options: ExportAnkiTsvOptions = { includeSourceAnchor };
        const deck = (url.searchParams.get('deck') ?? '').trim();
        if (deck) options.deck = deck;
        const tsv = service.exportAnkiTsv(options);
        sendText(res, 200, tsv, 'text/tab-separated-values; charset=utf-8', {
          'content-disposition': 'attachment; filename="studydesk-flashcards.tsv"'
        });
        return true;
      }

      sendJson(res, 404, {
        ok: false,
        error: `unknown flashcards endpoint: ${method} ${pathname}`
      });
      return true;
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorMessage(error) });
      return true;
    }
  };
}
