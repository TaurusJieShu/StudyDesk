import type http from 'node:http';
import type { HttpRouteMatch, PluginKernelContext } from '../../core/contracts';
import type { PdfPptApi, SaveDocumentExcerptInput } from '../../shared/pdfPpt';
import { normalizeBBox } from './crop';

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

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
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

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function parseExcerptInput(body: Record<string, unknown>): SaveDocumentExcerptInput {
  const docId = body.docId;
  if (typeof docId !== 'string' || !docId.trim()) {
    throw new HttpError(400, 'docId 必须是非空字符串');
  }
  const page = body.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) {
    throw new HttpError(400, 'page 必须是正整数');
  }
  const rawBBox = body.bbox;
  if (!rawBBox || typeof rawBBox !== 'object' || Array.isArray(rawBBox)) {
    throw new HttpError(400, 'bbox 必须是 { x, y, width, height } 对象');
  }
  const bbox = rawBBox as Record<string, unknown>;
  const x = bbox.x;
  const y = bbox.y;
  const width = bbox.width;
  const height = bbox.height;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    ![x, y, width, height].every((value) => Number.isFinite(value))
  ) {
    throw new HttpError(400, 'bbox.x / bbox.y / bbox.width / bbox.height 必须是有限数字');
  }
  const normalized = normalizeBBox({ x, y, width, height });
  if (!normalized.ok) throw new HttpError(400, `bbox 无效：${normalized.error}`);
  const expectedSourceVersion = body.expectedSourceVersion;
  if (
    expectedSourceVersion !== undefined &&
    (typeof expectedSourceVersion !== 'string' || !expectedSourceVersion.trim())
  ) {
    throw new HttpError(400, 'expectedSourceVersion 必须是非空字符串');
  }
  if (body.note !== undefined && typeof body.note !== 'string') {
    throw new HttpError(400, 'note 必须是字符串');
  }
  if (body.quoteText !== undefined && typeof body.quoteText !== 'string') {
    throw new HttpError(400, 'quoteText 必须是字符串');
  }
  let tags: string[] | undefined;
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.some((item) => typeof item !== 'string')) {
      throw new HttpError(400, 'tags 必须是字符串数组');
    }
    tags = body.tags as string[];
  }
  return {
    docId: docId.trim(),
    page,
    bbox: normalized.bbox,
    expectedSourceVersion:
      typeof expectedSourceVersion === 'string' ? expectedSourceVersion.trim() : undefined,
    note: body.note,
    quoteText: body.quoteText,
    tags
  };
}

/**
 * Local HTTP surface for the PDF / PPT reader plugin. The kernel gateway
 * handles origin + token auth and delegates matching paths here:
 *   GET  /api/pdf/documents
 *   POST /api/pdf/import
 *   GET  /api/pdf/documents/:id/page/:page
 *   GET  /api/pdf/excerpts?docId=
 *   POST /api/pdf/excerpts
 *   POST /api/pdf/documents/:id/promote
 */
export function createPdfPptRoutes(service: PdfPptApi, ctx: PluginKernelContext): HttpRouteMatch {
  return async (req, res, url) => {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/pdf')) return false;
    try {
      if (method === 'GET' && pathname === '/api/pdf/documents') {
        sendJson(res, 200, { ok: true, documents: await service.listDocuments() });
        return true;
      }
      if (method === 'POST' && pathname === '/api/pdf/import') {
        const body = await readJsonObject(req);
        const result = await service.importDocument({
          filePath: typeof body.filePath === 'string' ? body.filePath : '',
          subject: typeof body.subject === 'string' ? body.subject : undefined,
          title: typeof body.title === 'string' ? body.title : undefined
        });
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      if (method === 'GET' && pathname === '/api/pdf/excerpts') {
        const docId = url.searchParams.get('docId')?.trim() ?? '';
        sendJson(res, 200, {
          ok: true,
          excerpts: await service.listExcerpts(docId || undefined)
        });
        return true;
      }
      if (method === 'POST' && pathname === '/api/pdf/excerpts') {
        const body = await readJsonObject(req);
        const result = await service.saveExcerpt(parseExcerptInput(body));
        sendJson(res, result.ok ? 200 : 422, result);
        return true;
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(pathname);
      } catch {
        throw new HttpError(400, '路径编码不合法');
      }
      const pageMatch = /^\/api\/pdf\/documents\/([^/]+)\/page\/([^/]+)$/.exec(decodedPath);
      if (method === 'GET' && pageMatch?.[1] !== undefined && pageMatch[2] !== undefined) {
        const docId = pageMatch[1];
        const page = parsePositiveInt(pageMatch[2]);
        if (page === null) {
          sendJson(res, 400, {
            ok: false,
            docId,
            page: 0,
            pageCount: 0,
            width: 0,
            height: 0,
            imageUrl: '',
            pageText: '',
            engine: 'none',
            error: 'page 必须是正整数'
          });
          return true;
        }
        const result = await service.renderPage(docId, page);
        const status = result.ok
          ? 200
          : /文档不存在/.test(result.error ?? '')
            ? 404
            : /页码/.test(result.error ?? '')
              ? 400
              : 422;
        sendJson(res, status, result);
        return true;
      }
      const promoteMatch = /^\/api\/pdf\/documents\/([^/]+)\/promote$/.exec(decodedPath);
      if (method === 'POST' && promoteMatch?.[1] !== undefined) {
        const result = await service.promoteToDistillTask(promoteMatch[1]);
        const status = result.ok ? 200 : /文档不存在/.test(result.error ?? '') ? 404 : 422;
        sendJson(res, status, result);
        return true;
      }
      return false;
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) {
          ctx.log('pdf-ppt-route-error', {
            method,
            pathname: redactRouteSensitiveText(pathname),
            message: redactRouteSensitiveText(error.message)
          });
        }
        sendJson(res, error.status, { ok: false, error: error.message });
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      ctx.log('pdf-ppt-route-error', {
        method,
        pathname: redactRouteSensitiveText(pathname),
        message: redactRouteSensitiveText(message)
      });
      sendJson(res, 500, { ok: false, error: 'internal server error', code: 'internal_error' });
      return true;
    }
  };
}
