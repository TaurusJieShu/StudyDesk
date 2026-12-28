import type http from 'node:http';
import type { HttpRouteMatch } from '../../core/contracts';
import type {
  CorrectAttemptInput,
  CreateQuestionInput,
  GeneratePaperInput,
  QuestionFilter,
  ReviewBucket,
  SubmitAttemptInput,
  UpdateQuestionInput
} from '../../shared/practice';
import {
  redactRouteSensitiveText,
  safeRouteErrorCode,
  sanitizeRouteResponse
} from '../httpRouteSafety';
import { isQuestionType, isReviewBucket, type PracticeService } from './service';

const PREFIX = '/api/practice/';
const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(sanitizeRouteResponse(status, payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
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

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitList(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseQuestionFilter(url: URL): QuestionFilter {
  const params = url.searchParams;
  const filter: QuestionFilter = {};
  const subject = params.get('subject')?.trim();
  if (subject) filter.subject = subject;
  const moduleName = params.get('module')?.trim();
  if (moduleName) filter.module = moduleName;
  const chapter = params.get('chapter')?.trim();
  if (chapter) filter.chapter = chapter;
  const topic = params.get('topic')?.trim();
  if (topic) filter.topic = topic;
  const buckets = splitList(params.get('buckets') ?? params.get('bucket')).filter(isReviewBucket);
  if (buckets.length > 0) filter.buckets = buckets as ReviewBucket[];
  const types = splitList(params.get('types') ?? params.get('type')).filter(isQuestionType);
  if (types.length > 0) filter.types = types;
  const search = (params.get('search') ?? params.get('q'))?.trim();
  if (search) filter.search = search;
  return filter;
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

/**
 * Local HTTP routes consumed by the gateway (external Agent / MCP / scripts):
 *   GET  /api/practice/summary
 *   GET  /api/practice/questions
 *   POST /api/practice/questions
 *   POST /api/practice/papers
 *   POST /api/practice/attempts
 *   POST /api/practice/corrections
 * plus convenience CRUD routes for question/paper management.
 */
export function createPracticeRoutes(
  service: PracticeService,
  log: (type: string, data?: object) => void = () => undefined
): HttpRouteMatch {
  return async (req, res, url): Promise<boolean> => {
    const pathname = url.pathname;
    // V3 owns /api/practice/v3/*. Keeping this route out of that subtree
    // guarantees the legacy 404 fallback can never swallow a V3 request even
    // if registration order changes.
    if (pathname === '/api/practice/v3' || pathname.startsWith('/api/practice/v3/')) return false;
    if (pathname !== '/api/practice' && !pathname.startsWith(PREFIX)) return false;
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return true;
      }

      if (method === 'GET' && pathname === '/api/practice/summary') {
        sendJson(res, 200, { ok: true, summary: await service.getSummary() });
        return true;
      }

      if (pathname === '/api/practice/questions') {
        if (method === 'GET') {
          const questions = await service.listQuestions(parseQuestionFilter(url));
          sendJson(res, 200, { ok: true, questions });
          return true;
        }
        if (method === 'POST') {
          const body = await parseBodyOrSend(req, res);
          if (!body) return true;
          const result = await service.createQuestion(body as unknown as CreateQuestionInput);
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }
      }

      const questionMatch = /^\/api\/practice\/questions\/([^/]+)$/.exec(pathname);
      if (questionMatch?.[1]) {
        const questionId = decodeSegment(questionMatch[1]);
        if (method === 'GET') {
          const questions = await service.listQuestions();
          const question = questions.find((item) => item.id === questionId) ?? null;
          if (!question) {
            sendJson(res, 404, { ok: false, error: 'question not found' });
            return true;
          }
          sendJson(res, 200, { ok: true, question });
          return true;
        }
        if (method === 'PATCH' || method === 'PUT') {
          const body = await parseBodyOrSend(req, res);
          if (!body) return true;
          const result = await service.updateQuestion({
            ...body,
            id: questionId
          } as unknown as UpdateQuestionInput);
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }
        if (method === 'DELETE') {
          const result = await service.deleteQuestion(questionId);
          sendJson(res, result.ok ? 200 : 404, result);
          return true;
        }
      }

      const revisionMatch = /^\/api\/practice\/questions\/([^/]+)\/revisions$/.exec(pathname);
      if (revisionMatch?.[1] && method === 'GET') {
        const revisions = await service.listQuestionRevisions(decodeSegment(revisionMatch[1]));
        sendJson(res, 200, { ok: true, revisions });
        return true;
      }

      if (pathname === '/api/practice/papers') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, papers: await service.listPapers() });
          return true;
        }
        if (method === 'POST') {
          const body = await parseBodyOrSend(req, res);
          if (!body) return true;
          const result = await service.generatePaper(body as unknown as GeneratePaperInput);
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }
      }

      const paperActionMatch = /^\/api\/practice\/papers\/([^/]+)\/(complete|export)$/.exec(
        pathname
      );
      if (paperActionMatch?.[1] && paperActionMatch[2] && method === 'POST') {
        const paperId = decodeSegment(paperActionMatch[1]);
        const result =
          paperActionMatch[2] === 'complete'
            ? await service.completePaper(paperId)
            : await service.exportPaperMarkdown(paperId);
        sendJson(res, result.ok ? 200 : 404, result);
        return true;
      }

      const paperMatch = /^\/api\/practice\/papers\/([^/]+)$/.exec(pathname);
      if (paperMatch?.[1] && method === 'GET') {
        const paper = await service.getPaper(decodeSegment(paperMatch[1]));
        if (!paper) {
          sendJson(res, 404, { ok: false, error: 'paper not found' });
          return true;
        }
        sendJson(res, 200, { ok: true, paper });
        return true;
      }

      if (pathname === '/api/practice/attempts') {
        if (method === 'GET') {
          const questionId = (
            url.searchParams.get('questionId') ??
            url.searchParams.get('question_id') ??
            ''
          ).trim();
          if (!questionId) {
            sendJson(res, 400, { ok: false, error: 'questionId query parameter is required' });
            return true;
          }
          const result = await service.listAttempts(questionId);
          sendJson(res, 200, { ok: true, ...result });
          return true;
        }
        if (method === 'POST') {
          const body = await parseBodyOrSend(req, res);
          if (!body) return true;
          const result = await service.submitAttempt(body as unknown as SubmitAttemptInput);
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }
      }

      if (pathname === '/api/practice/corrections' && method === 'POST') {
        const body = await parseBodyOrSend(req, res);
        if (!body) return true;
        const result = await service.correctAttempt(body as unknown as CorrectAttemptInput);
        sendJson(res, result.ok ? 200 : 400, result);
        return true;
      }

      sendJson(res, 404, { ok: false, error: `unknown practice endpoint: ${method} ${pathname}` });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = safeRouteErrorCode(error);
      log('practice-route-error', {
        method,
        pathname: redactRouteSensitiveText(pathname),
        message: redactRouteSensitiveText(message),
        code
      });
      sendJson(res, 500, {
        ok: false,
        error: 'internal server error',
        code
      });
      return true;
    }
  };
}
