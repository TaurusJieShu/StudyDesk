import type http from 'node:http';
import type { HttpRouteMatch } from '../../../core/contracts';
import {
  PRACTICE_V3_HTTP_PREFIX,
  PRACTICE_V3_IMAGE_MAX_BYTES,
  PRACTICE_V3_QUESTION_TYPES,
  PRACTICE_V3_ERROR_RETRYABLE,
  PracticeV3ErrorCode,
  type PracticeV3AnalyticsFilter,
  type PracticeV3BlackboardQuery,
  type PracticeV3CreateIssueInput,
  type PracticeV3CreatePaperInput,
  type PracticeV3GradingQueueFilter,
  type PracticeV3ImageUploadInput,
  type PracticeV3IssueFilter,
  type PracticeV3IssueStatus,
  type PracticeV3ManageBlackboardInput,
  type PracticeV3ManageReviewInput,
  type PracticeV3QuestionContextInput,
  type PracticeV3QuestionFilter,
  type PracticeV3QuestionType,
  type PracticeV3RecordResultsInput,
  type PracticeV3CorrectAttemptInput,
  type PracticeV3SaveDraftInput,
  type PracticeV3SaveQuestionsInput,
  type PracticeV3SaveStudySetInput,
  type PracticeV3SaveTagInput,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SubmitPaperInput,
  type PracticeV3UpdateIssueInput
} from '../../../shared/practiceV3Contract';
import { redactRouteSensitiveText } from '../../httpRouteSafety';
import { errorMessage, isRecord, practiceV3Error } from './domain';
import { PracticeV3DomainError } from './domain';
import type { PracticeV3Service } from './service';

const DEFAULT_JSON_LIMIT_BYTES = 4 * 1024 * 1024;
const QUESTIONS_SAVE_LIMIT_BYTES = 16 * 1024 * 1024;
const IMAGE_JSON_LIMIT_BYTES = 16 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendOk(res: http.ServerResponse, data: unknown): void {
  sendJson(res, 200, { ok: true, data });
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: PracticeV3ErrorCode,
  message: string,
  details?: Record<string, unknown>
): void {
  const safeStatus = status >= 500 ? 500 : status;
  const safeCode = safeStatus >= 500 ? PracticeV3ErrorCode.INTERNAL_ERROR : code;
  const safeMessage =
    safeStatus >= 500 ? 'internal server error' : redactRouteSensitiveText(message);
  const error: Record<string, unknown> = {
    code: safeCode,
    message: safeMessage,
    retryable: safeStatus >= 500 ? false : PRACTICE_V3_ERROR_RETRYABLE[safeCode],
    status: safeStatus
  };
  if (details && safeStatus < 500) error.details = details;
  sendJson(res, safeStatus, { ok: false, error });
}

async function readBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<
  | { ok: true; buffer: Buffer }
  | { ok: false; status: number; code: PracticeV3ErrorCode; message: string }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > maxBytes) {
      overflow = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }
  if (overflow) {
    return {
      ok: false,
      status: 413,
      code: PracticeV3ErrorCode.LIMIT_EXCEEDED,
      message: 'request body too large'
    };
  }
  return { ok: true, buffer: Buffer.concat(chunks, total) };
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown> | null> {
  const body = await readBody(req, maxBytes);
  if (!body.ok) {
    throw practiceV3Error(body.code, body.message);
  }
  const raw = body.buffer.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid JSON body');
  }
  if (!isRecord(parsed)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'request body must be a JSON object');
  }
  return parsed;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, 'invalid path encoding');
  }
}

function queryText(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key);
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function queryBoolean(url: URL, key: string): boolean | undefined {
  const raw = queryText(url, key);
  if (raw === undefined) return undefined;
  const lower = raw.toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
  throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${key} must be a boolean`);
}

function queryInteger(url: URL, key: string, min: number, max: number): number | undefined {
  const raw = queryText(url, key);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${key} must be an integer`);
  }
  const value = Number(raw);
  if (value < min) {
    throw practiceV3Error(PracticeV3ErrorCode.INVALID_INPUT, `${key} must be >= ${min}`);
  }
  if (value > max) {
    throw practiceV3Error(PracticeV3ErrorCode.LIMIT_EXCEEDED, `${key} must be <= ${max}`);
  }
  return value;
}

function queryList(url: URL, key: string): string[] {
  const raw = queryText(url, key);
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseQuestionFilter(url: URL): PracticeV3QuestionFilter {
  const filter: PracticeV3QuestionFilter = {};
  const subject = queryText(url, 'subject');
  if (subject) filter.subject = subject;
  const moduleName = queryText(url, 'module');
  if (moduleName) filter.module = moduleName;
  const chapter = queryText(url, 'chapter');
  if (chapter) filter.chapter = chapter;
  const topic = queryText(url, 'topic');
  if (topic) filter.topic = topic;
  const typeList = [...queryList(url, 'types'), ...queryList(url, 'type')];
  if (typeList.length > 0) {
    const valid: PracticeV3QuestionType[] = [];
    for (const entry of typeList) {
      if (!PRACTICE_V3_QUESTION_TYPES.includes(entry as PracticeV3QuestionType)) {
        throw practiceV3Error(
          PracticeV3ErrorCode.INVALID_INPUT,
          'type must be single, multi, fill or essay'
        );
      }
      if (!valid.includes(entry as PracticeV3QuestionType)) {
        valid.push(entry as PracticeV3QuestionType);
      }
    }
    if (valid.length === 1) filter.type = valid[0];
    else filter.types = valid;
  }
  const status = queryText(url, 'status');
  if (status) filter.status = status as PracticeV3QuestionFilter['status'];
  const tag = queryText(url, 'tag');
  if (tag) filter.tag = tag;
  const mistakes = queryBoolean(url, 'mistakes');
  if (mistakes !== undefined) filter.mistakes = mistakes;
  const studySetId = queryText(url, 'studySetId');
  if (studySetId) filter.studySetId = studySetId;
  const q = queryText(url, 'q');
  if (q) filter.q = q;
  const page = queryInteger(url, 'page', 1, 1_000_000);
  if (page !== undefined) filter.page = page;
  const pageSize = queryInteger(url, 'pageSize', 1, 200);
  if (pageSize !== undefined) filter.pageSize = pageSize;
  const includeArchived = queryBoolean(url, 'includeArchived');
  if (includeArchived !== undefined) filter.includeArchived = includeArchived;
  return filter;
}

function parseGradingQueueFilter(url: URL): PracticeV3GradingQueueFilter {
  const filter: PracticeV3GradingQueueFilter = {};
  const subject = queryText(url, 'subject');
  if (subject) filter.subject = subject;
  const limit = queryInteger(url, 'limit', 1, 500);
  if (limit !== undefined) filter.limit = limit;
  return filter;
}

function parseIssueFilter(url: URL): PracticeV3IssueFilter {
  const filter: PracticeV3IssueFilter = {};
  const status = queryText(url, 'status');
  if (status) filter.status = status as PracticeV3IssueStatus | 'all';
  const subject = queryText(url, 'subject');
  if (subject) filter.subject = subject;
  const tag = queryText(url, 'tag');
  if (tag) filter.tag = tag;
  const paperId = queryText(url, 'paperId');
  if (paperId) filter.paperId = paperId;
  const questionId = queryText(url, 'questionId');
  if (questionId) filter.questionId = questionId;
  const hasNote = queryBoolean(url, 'hasNote');
  if (hasNote !== undefined) filter.hasNote = hasNote;
  const page = queryInteger(url, 'page', 1, 1_000_000);
  if (page !== undefined) filter.page = page;
  const pageSize = queryInteger(url, 'pageSize', 1, 200);
  if (pageSize !== undefined) filter.pageSize = pageSize;
  const limit = queryInteger(url, 'limit', 1, 200);
  if (limit !== undefined) filter.limit = limit;
  return filter;
}

function parseBlackboardQuery(url: URL): PracticeV3BlackboardQuery {
  const query: PracticeV3BlackboardQuery = {};
  const batchId = queryText(url, 'batchId');
  if (batchId) query.batchId = batchId;
  const includeArchived = queryBoolean(url, 'includeArchived');
  if (includeArchived !== undefined) query.includeArchived = includeArchived;
  return query;
}

function parseAnalyticsFilter(url: URL): PracticeV3AnalyticsFilter {
  const filter: PracticeV3AnalyticsFilter = {};
  const subject = queryText(url, 'subject');
  if (subject) filter.subject = subject;
  const moduleName = queryText(url, 'module');
  if (moduleName) filter.module = moduleName;
  const chapter = queryText(url, 'chapter');
  if (chapter) filter.chapter = chapter;
  const topic = queryText(url, 'topic');
  if (topic) filter.topic = topic;
  const since = queryText(url, 'since');
  if (since) filter.since = since;
  const until = queryText(url, 'until');
  if (until) filter.until = until;
  return filter;
}

/**
 * Pure route dispatcher for `/api/practice/v3/*`, compatible with the
 * StudyDesk local receiver's `HttpRouteMatch` contract. Authentication is
 * handled by the receiver before plugin routes run.
 */
export function createPracticeV3Routes(
  service: PracticeV3Service,
  log: (type: string, data?: object) => void = () => undefined,
  onChanged: (path: string) => void = () => undefined
): HttpRouteMatch {
  return async (req, res, url): Promise<boolean> => {
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    if (
      pathname !== PRACTICE_V3_HTTP_PREFIX &&
      !pathname.startsWith(`${PRACTICE_V3_HTTP_PREFIX}/`)
    ) {
      return false;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const subpath = pathname.slice(PRACTICE_V3_HTTP_PREFIX.length) || '/';
    const sendSuccess = (response: http.ServerResponse, data: unknown): void => {
      sendOk(response, data);
      if (method !== 'GET' && subpath !== '/questions/context' && subpath !== '/images') {
        try {
          onChanged(subpath);
        } catch {
          /* notification must not affect a committed write */
        }
      }
    };
    try {
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return true;
      }

      if (method === 'GET' && subpath === '/overview') {
        sendSuccess(res, service.getOverview());
        return true;
      }

      if (method === 'POST' && subpath === '/images') {
        const contentType =
          String(req.headers['content-type'] ?? '')
            .split(';')[0]
            ?.trim()
            .toLowerCase() ?? '';
        if (contentType === 'application/json' || contentType.endsWith('+json')) {
          const body = await readJsonBody(req, IMAGE_JSON_LIMIT_BYTES);
          if (!body) return true;
          sendSuccess(res, service.uploadImage(body as unknown as PracticeV3ImageUploadInput));
          return true;
        }
        if (
          contentType.startsWith('image/') ||
          contentType === 'application/octet-stream' ||
          contentType === ''
        ) {
          const body = await readBody(req, PRACTICE_V3_IMAGE_MAX_BYTES);
          if (!body.ok) {
            sendError(
              res,
              413,
              body.code === PracticeV3ErrorCode.LIMIT_EXCEEDED
                ? PracticeV3ErrorCode.IMAGE_TOO_LARGE
                : body.code,
              body.code === PracticeV3ErrorCode.LIMIT_EXCEEDED
                ? 'image exceeds the 10 MiB limit'
                : body.message,
              { maxBytes: PRACTICE_V3_IMAGE_MAX_BYTES }
            );
            return true;
          }
          sendOk(
            res,
            service.uploadImage({
              bytes: body.buffer,
              mimeType: contentType.startsWith('image/') ? contentType : undefined
            })
          );
          return true;
        }
        throw practiceV3Error(
          PracticeV3ErrorCode.UNSUPPORTED_IMAGE_TYPE,
          'send JSON with imageBase64/dataUrl or a binary PNG/JPEG/WEBP body'
        );
      }

      if (method === 'GET' && subpath === '/questions') {
        sendSuccess(res, service.listQuestions(parseQuestionFilter(url)));
        return true;
      }

      if (method === 'POST' && subpath === '/questions/save') {
        const body = await readJsonBody(req, QUESTIONS_SAVE_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.saveQuestions(body as unknown as PracticeV3SaveQuestionsInput));
        return true;
      }

      if (method === 'POST' && subpath === '/questions/context') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.getQuestionContext(body as unknown as PracticeV3QuestionContextInput)
        );
        return true;
      }

      if (method === 'POST' && subpath === '/papers') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.createPaper(body as unknown as PracticeV3CreatePaperInput));
        return true;
      }

      const paperDraftMatch = /^\/papers\/([^/]+)\/draft$/.exec(subpath);
      if (method === 'PUT' && paperDraftMatch?.[1]) {
        const paperId = decodeSegment(paperDraftMatch[1]);
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.saveDraft(paperId, body as unknown as PracticeV3SaveDraftInput));
        return true;
      }

      const paperSubmitMatch = /^\/papers\/([^/]+)\/submit$/.exec(subpath);
      if (method === 'POST' && paperSubmitMatch?.[1]) {
        const paperId = decodeSegment(paperSubmitMatch[1]);
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.submitPaper(paperId, body as unknown as PracticeV3SubmitPaperInput)
        );
        return true;
      }

      const paperResultsMatch = /^\/papers\/([^/]+)\/results$/.exec(subpath);
      if (method === 'POST' && paperResultsMatch?.[1]) {
        const paperId = decodeSegment(paperResultsMatch[1]);
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.recordResults(paperId, body as unknown as PracticeV3RecordResultsInput)
        );
        return true;
      }

      const paperCorrectionsMatch = /^\/papers\/([^/]+)\/corrections$/.exec(subpath);
      if (method === 'POST' && paperCorrectionsMatch?.[1]) {
        const paperId = decodeSegment(paperCorrectionsMatch[1]);
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.correctAttempt(paperId, body as unknown as PracticeV3CorrectAttemptInput)
        );
        return true;
      }

      const paperMatch = /^\/papers\/([^/]+)$/.exec(subpath);
      if (method === 'GET' && paperMatch?.[1]) {
        const paperId = decodeSegment(paperMatch[1]);
        const includeAnswers = queryBoolean(url, 'includeAnswers');
        sendSuccess(
          res,
          service.getPaper(paperId, includeAnswers === undefined ? undefined : { includeAnswers })
        );
        return true;
      }

      if (method === 'GET' && subpath === '/grading-queue') {
        sendSuccess(res, service.getGradingQueue(parseGradingQueueFilter(url)));
        return true;
      }

      if (method === 'GET' && subpath === '/issues') {
        sendSuccess(res, service.listIssues(parseIssueFilter(url)));
        return true;
      }

      if (method === 'POST' && subpath === '/issues') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.createIssue(body as unknown as PracticeV3CreateIssueInput));
        return true;
      }

      const issueMatch = /^\/issues\/([^/]+)$/.exec(subpath);
      if (method === 'POST' && issueMatch?.[1]) {
        const issueId = decodeSegment(issueMatch[1]);
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.updateIssue(issueId, body as unknown as PracticeV3UpdateIssueInput)
        );
        return true;
      }

      if (method === 'GET' && subpath === '/blackboard') {
        sendSuccess(res, service.getBlackboard(parseBlackboardQuery(url)));
        return true;
      }

      if (method === 'POST' && subpath === '/blackboard/manage') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.manageBlackboard(body as unknown as PracticeV3ManageBlackboardInput)
        );
        return true;
      }

      if (method === 'GET' && subpath === '/tags') {
        const includeArchived = queryBoolean(url, 'includeArchived');
        sendSuccess(
          res,
          service.listTags(includeArchived === undefined ? undefined : { includeArchived })
        );
        return true;
      }

      if (method === 'POST' && subpath === '/tags') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.saveTag(body as unknown as PracticeV3SaveTagInput));
        return true;
      }

      if (method === 'GET' && subpath === '/study-sets') {
        const includeArchived = queryBoolean(url, 'includeArchived');
        sendSuccess(
          res,
          service.listStudySets(includeArchived === undefined ? undefined : { includeArchived })
        );
        return true;
      }

      if (method === 'POST' && subpath === '/study-sets') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.saveStudySet(body as unknown as PracticeV3SaveStudySetInput));
        return true;
      }

      if (method === 'POST' && subpath === '/reviews/manage') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(res, service.manageReview(body as unknown as PracticeV3ManageReviewInput));
        return true;
      }

      if (method === 'GET' && subpath === '/analytics') {
        sendSuccess(res, service.getAnalytics(parseAnalyticsFilter(url)));
        return true;
      }

      if (method === 'GET' && subpath === '/preferences') {
        sendSuccess(res, service.getPreferences());
        return true;
      }

      if (method === 'POST' && subpath === '/preferences') {
        const body = await readJsonBody(req, DEFAULT_JSON_LIMIT_BYTES);
        if (!body) return true;
        sendSuccess(
          res,
          service.savePreferences(body as unknown as PracticeV3SavePreferencesInput)
        );
        return true;
      }

      sendError(
        res,
        404,
        PracticeV3ErrorCode.NOT_FOUND,
        `unknown practice v3 endpoint: ${method} ${subpath}`
      );
      return true;
    } catch (error) {
      if (error instanceof PracticeV3DomainError) {
        sendError(res, error.status, error.code, error.message, error.details);
      } else {
        log('practice-v3-route-error', {
          method,
          path: redactRouteSensitiveText(pathname),
          message: redactRouteSensitiveText(errorMessage(error))
        });
        sendError(res, 500, PracticeV3ErrorCode.INTERNAL_ERROR, 'internal server error');
      }
      return true;
    }
  };
}
