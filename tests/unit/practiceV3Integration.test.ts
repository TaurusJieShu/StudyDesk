import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised through its public exports.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM practice tools module is exercised directly.
import { handlePracticeMcpTool } from '../../scripts/practice-mcp-tools.mjs';
import { createPracticeV3Routes } from '../../src/plugins/practice/v3/httpRouter';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import { createPracticeRoutes } from '../../src/plugins/practice/routes';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import {
  type PracticeV3GradingQueueResult,
  type PracticeV3ImageAsset,
  type PracticeV3IssueListResult,
  type PracticeV3PaperDetail,
  type PracticeV3RecordResultsResult,
  type PracticeV3SaveQuestionsResult,
  type PracticeV3SubmitResult
} from '../../src/shared/practiceV3Contract';

const TEST_TOKEN = 'wqs-v3-integration-token';
const FIXED_NOW = new Date(2026, 11, 28, 10, 0, 0);

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

interface McpTools {
  tools: Array<{ name: string; annotations?: Record<string, boolean> }>;
  instructions: string;
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
}

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

let runningServer: RunningServer | null = null;
let service: PracticeV3Service | null = null;
let tmpRoot: string | null = null;

afterEach(async () => {
  if (runningServer) {
    await runningServer.close();
    runningServer = null;
  }
  service?.close();
  service = null;
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  }
});

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function makePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const image = new PNG({ width, height });
  for (let index = 0; index < width * height; index += 1) {
    image.data[index * 4] = rgb[0];
    image.data[index * 4 + 1] = rgb[1];
    image.data[index * 4 + 2] = rgb[2];
    image.data[index * 4 + 3] = 255;
  }
  return PNG.sync.write(image);
}

async function startIntegrationServer(practiceService: PracticeV3Service): Promise<RunningServer> {
  const route = createPracticeV3Routes(practiceService);
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.headers['x-studydesk-token'] !== TEST_TOKEN) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'missing or invalid token' }));
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let handled = false;
      try {
        handled = await route(req, res, url);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        }
        return;
      }
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'fallback not found' }));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  route: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-studydesk-token': TEST_TOKEN
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = asRecord(await response.json());
  return { status: response.status, json };
}

function parseToolData(result: McpToolResult): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.structuredContent ?? result.content)).not.toBe(true);
  const text = result.content.find((item) => item.type === 'text')?.text ?? '{}';
  return asRecord(JSON.parse(text));
}

describe('Practice V3 real end-to-end integration (service + HTTP router + MCP)', () => {
  it('runs upload -> dry-run -> save -> 403 gate -> draft -> submit -> issue reply -> blackboard -> batch paper', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-v3-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userdata');
    const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
    service = new PracticeV3Service({
      dbPath,
      userDataDir,
      now: () => new Date(FIXED_NOW.getTime())
    });
    runningServer = await startIntegrationServer(service);
    const baseUrl = runningServer.baseUrl;
    const mcpTools = createNoteTools({
      apiUrl: baseUrl,
      token: TEST_TOKEN
    }) as McpTools;

    const callMcp = async (
      name: string,
      args: Record<string, unknown> = {}
    ): Promise<McpToolResult> => {
      const response = (await handleRequest(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        mcpTools
      )) as { result: McpToolResult };
      return response.result;
    };
    const mcpData = async (
      name: string,
      args: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> => parseToolData(await callMcp(name, args));

    // MCP registration: 36 core tools (incl. ten single-video/player/management tools)
    // + 14 practice tools + 6 desk tools = 56.
    const toolList = (await handleRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      mcpTools
    )) as { result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> } };
    const toolNames = toolList.result.tools.map((tool) => tool.name);
    expect(toolNames).toHaveLength(56);
    for (const required of [
      'practice_overview',
      'practice_upload_image',
      'practice_save_questions',
      'practice_find_questions',
      'practice_get_question_context',
      'practice_get_paper',
      'practice_get_grading_queue',
      'practice_record_results',
      'practice_correct_attempt',
      'practice_list_issues',
      'practice_manage_issue',
      'practice_get_blackboard',
      'practice_manage_blackboard',
      'practice_manage_organization'
    ]) {
      expect(toolNames).toContain(required);
      const tool = toolList.result.tools.find((entry) => entry.name === required);
      expect(tool?.annotations, required).toMatchObject({
        readOnlyHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        openWorldHint: false
      });
    }
    expect(toolNames).not.toContain('practice_analytics');
    expect(mcpTools.instructions).toContain('错题系统 V1');
    const guide = (await handleRequest(
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'studydesk://guide' } },
      mcpTools
    )) as { result: { contents: Array<{ text?: string }> } };
    expect(guide.result.contents[0]?.text).toContain('practice_manage_blackboard');

    // 1) Upload an image through MCP. The HTTP body must use imageBase64.
    const questionImage = makePng(12, 10, [31, 111, 92]);
    const uploaded = (await mcpData('practice_upload_image', {
      base64_data: questionImage.toString('base64'),
      mime_type: 'image/png'
    })) as unknown as PracticeV3ImageAsset & { ok: boolean };
    expect(uploaded.ok).toBe(true);
    expect(uploaded.relPath).toMatch(/^assets\/practice-v3\/img_[0-9a-f]{64}\.png$/);
    expect(uploaded.mimeType).toBe('image/png');
    expect(uploaded.deduped).toBe(false);
    const deduped = (await mcpData('practice_upload_image', {
      base64_data: questionImage.toString('base64'),
      mime_type: 'image/png'
    })) as unknown as PracticeV3ImageAsset;
    expect(deduped.relPath).toBe(uploaded.relPath);
    expect(deduped.deduped).toBe(true);

    const answerImage = makePng(9, 7, [176, 45, 35]);
    const answerAsset = (await mcpData('practice_upload_image', {
      base64_data: answerImage.toString('base64'),
      mime_type: 'image/png'
    })) as unknown as PracticeV3ImageAsset;
    expect(answerAsset.relPath).toMatch(/^assets\/practice-v3\/img_[0-9a-f]{64}\.png$/);

    // 2) Dry-run validates and normalizes without writing.
    const questionInputs = [
      {
        subject: '数学',
        module: '函数',
        chapter: '单调性',
        topic: '导数判断',
        type: 'single',
        stem: '设 f(x)=x^3-3x，下列区间中 f(x) 单调递增的是？',
        options: ['(-∞,-1)', '(-1,1)', '(1,+∞)', '(0,2)'],
        answer: 'C',
        analysis: "f'(x)=3x^2-3，在 x>1 时为正。",
        images: [uploaded.relPath],
        difficulty: 2,
        status: 'reviewed',
        source: '合成例题'
      },
      {
        subject: '物理',
        module: '力学',
        chapter: '牛顿定律',
        topic: '受力分析',
        type: 'multi',
        stem: '关于物体做匀速圆周运动，下列说法正确的有？',
        options: ['速度大小不变', '加速度为零', '合外力指向圆心', '动能保持不变', '向心力做正功'],
        answer: 'ACD',
        analysis: '速率不变，加速度指向圆心，向心力不做功。',
        difficulty: 3,
        status: 'reviewed'
      },
      {
        subject: '化学',
        module: '反应原理',
        chapter: '化学平衡',
        topic: '平衡常数',
        type: 'fill',
        stem: '合成氨反应 N2+3H2⇌2NH3 的平衡常数分母为 c(N2)·c(H2)^___。',
        options: [],
        answer: '3',
        analysis: '平衡常数分母是反应物浓度幂之积。',
        difficulty: 2
      },
      {
        subject: '生物',
        module: '遗传',
        chapter: '基因表达',
        topic: '转录翻译',
        type: 'essay',
        stem: '简述真核细胞中转录与翻译在场所和时间上的主要区别。',
        options: [],
        answer: '转录主要在细胞核内，翻译在细胞质核糖体上；时间上转录先于翻译。',
        analysis: '注意真核细胞的核膜分隔。',
        difficulty: 4
      }
    ];
    const dryRun = (await mcpData('practice_save_questions', {
      questions: questionInputs,
      dry_run: true
    })) as unknown as PracticeV3SaveQuestionsResult;
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.valid).toBe(true);
    expect(dryRun.items.map((item) => item.action)).toEqual([
      'create',
      'create',
      'create',
      'create'
    ]);
    expect(dryRun.items.every((item) => item.id === null)).toBe(true);
    expect(service.listQuestions().total).toBe(0);

    // 3) Persist the batch, then replay the same operation idempotently.
    const saved = (await mcpData('practice_save_questions', {
      questions: questionInputs,
      operation_id: 'wqs-e2e-save-1'
    })) as unknown as PracticeV3SaveQuestionsResult;
    expect(saved.dryRun).toBe(false);
    expect(saved.valid).toBe(true);
    expect(saved.summary.created).toBe(4);
    const questionIds = saved.items.map((item) => item.id);
    expect(questionIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    const [q1, q2, q3, q4] = questionIds as [string, string, string, string];
    const replay = (await mcpData('practice_save_questions', {
      questions: questionInputs,
      operation_id: 'wqs-e2e-save-1'
    })) as unknown as PracticeV3SaveQuestionsResult;
    expect(replay.replayed).toBe(true);
    expect(replay.items.map((item) => item.id)).toEqual(questionIds);
    expect(service.listQuestions().total).toBe(4);

    // 4) Create a paper before judging: includeAnswers must be blocked with 403.
    const paperCreated = await httpJson(baseUrl, 'POST', '/api/practice/v3/papers', {
      source: 'custom',
      questionIds,
      title: 'WQS V1 端到端组卷'
    });
    expect(paperCreated.status).toBe(200);
    const paperDetail = asRecord(paperCreated.json.data) as unknown as PracticeV3PaperDetail;
    const paperId = paperDetail.paper.id;
    expect(paperDetail.items.map((item) => item.questionId)).toEqual(questionIds);

    const blocked = await callMcp('practice_get_paper', {
      paper_id: paperId,
      include_answers: true
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({
      ok: false,
      code: 'PAPER_NOT_JUDGED',
      status: 403,
      details: { paperId, judged: false }
    });
    const blockedText = JSON.stringify(blocked);
    expect(blockedText).not.toContain("f'(x)=3x^2-3");
    expect(blockedText).not.toContain('速率不变');

    const safePaper = await mcpData('practice_get_paper', { paper_id: paperId });
    expect(safePaper.answersIncluded).toBe(false);
    for (const item of asArray<{ snapshot: Record<string, unknown> }>(safePaper.items)) {
      expect(item.snapshot).not.toHaveProperty('answer');
      expect(item.snapshot).not.toHaveProperty('analysis');
    }

    // 5) Draft: excluded options, flexible tags (built-in + custom), notes, answer image.
    const customTag = await mcpData('practice_manage_organization', {
      action: 'save_tag',
      key: 'wqs_e2e_confuse',
      label: '易混对照',
      color: '#3b82f6',
      shortcut: 'm',
      operation_id: 'wqs-e2e-tag-1'
    });
    expect(customTag).toMatchObject({ ok: true, key: 'wqs_e2e_confuse', label: '易混对照' });
    const customTagId = String(customTag.id);
    const tags = await mcpData('practice_manage_organization', { action: 'list_tags' });
    const tagItems = asArray<{ id: string; key: string }>(tags.items);
    const noIdeaTagId = tagItems.find((tag) => tag.key === 'no_idea')?.id;
    const hesitantTagId = tagItems.find((tag) => tag.key === 'hesitant')?.id;
    expect(noIdeaTagId).toBeTruthy();
    expect(hesitantTagId).toBeTruthy();

    const draftSaved = await httpJson(
      baseUrl,
      'PUT',
      `/api/practice/v3/papers/${encodeURIComponent(paperId)}/draft`,
      {
        expectedDraftVersion: 0,
        items: [
          {
            questionId: q1,
            userAnswer: 'B',
            excludedOptions: [0, 3],
            tagIds: [noIdeaTagId, customTagId],
            notes: [
              {
                kind: 'note',
                quoteText: '单调区间判断',
                body: '先求导再判号，不要直接代端点。',
                toIssue: false
              }
            ],
            activeSeconds: 35,
            timingCoverage: 'full'
          },
          {
            questionId: q2,
            userAnswer: 'CAD',
            excludedOptions: [4],
            tagIds: [hesitantTagId],
            notes: [{ kind: 'summary', body: '匀速圆周：速率不变、加速度指向圆心。' }],
            activeSeconds: 42,
            timingCoverage: 'full'
          },
          {
            questionId: q3,
            userAnswer: '2',
            tagIds: [noIdeaTagId],
            notes: [
              {
                kind: 'selection',
                quoteText: '分母',
                body: '分母是反应物浓度幂之积。'
              }
            ],
            activeSeconds: 28,
            timingCoverage: 'partial'
          },
          {
            questionId: q4,
            userAnswer: '转录在细胞核，翻译在核糖体。',
            answerImages: [answerAsset.relPath],
            tagIds: [customTagId],
            notes: [{ kind: 'note', body: '时间上转录先于翻译。' }],
            activeSeconds: 50,
            timingCoverage: 'full'
          }
        ]
      }
    );
    expect(draftSaved.status).toBe(200);
    const draftData = asRecord(draftSaved.json.data);
    expect(draftData.draftVersion).toBe(1);
    expect(draftData.answersIncluded).toBe(false);
    const draftItems = asArray<{
      questionId: string;
      userAnswer: string;
      excludedOptions: number[];
      tags: Array<{ id: string; label: string }>;
      notes: Array<{ body: string; kind: string }>;
      answerImages: string[];
    }>(draftData.items);
    const draftQ1 = draftItems.find((item) => item.questionId === q1);
    expect(draftQ1).toMatchObject({
      userAnswer: 'B',
      excludedOptions: [0, 3]
    });
    expect(draftQ1?.tags.map((tag) => tag.label)).toEqual(
      expect.arrayContaining(['没思路', '易混对照'])
    );
    expect(draftQ1?.notes[0]).toMatchObject({
      kind: 'note',
      body: '先求导再判号，不要直接代端点。'
    });
    expect(draftItems.find((item) => item.questionId === q4)?.answerImages).toEqual([
      answerAsset.relPath
    ]);

    // 6) Submit: objective items auto-grade and the wrong answer auto-creates an issue.
    const submitted = await httpJson(
      baseUrl,
      'POST',
      `/api/practice/v3/papers/${encodeURIComponent(paperId)}/submit`,
      { expectedDraftVersion: 1, operationId: 'wqs-e2e-submit-1' }
    );
    expect(submitted.status).toBe(200);
    const submitData = asRecord(submitted.json.data) as unknown as PracticeV3SubmitResult;
    expect(submitData.paper.judged).toBe(true);
    const verdicts = new Map(
      submitData.items.map((item) => [item.questionId, item.effectiveVerdict])
    );
    expect(verdicts.get(q1)).toBe('incorrect');
    expect(verdicts.get(q2)).toBe('correct');
    expect(verdicts.get(q3)).toBe('pending');
    expect(verdicts.get(q4)).toBe('pending');
    expect(submitData.summary).toMatchObject({
      total: 4,
      correct: 1,
      incorrect: 1,
      pending: 2,
      issuesCreated: 1
    });

    const pendingIssues = (await mcpData('practice_list_issues', {
      status: 'pending'
    })) as unknown as PracticeV3IssueListResult;
    expect(pendingIssues.total).toBe(1);
    const q1Issue = pendingIssues.items.find((issue) => issue.questionId === q1);
    expect(q1Issue).toBeDefined();
    if (!q1Issue) throw new Error('q1 auto issue missing');
    expect(q1Issue.sourceKind).toBe('auto_wrong');
    expect(q1Issue.version).toBe(1);
    expect(q1Issue.quoteText).toBe('单调区间判断');
    expect(q1Issue.studyContext.question?.answer).toBe('C');
    expect(q1Issue.studyContext.attempt?.excludedOptions).toEqual([0, 3]);
    expect(q1Issue.studyContext.attempt?.tags.map((tag) => tag.label)).toEqual(
      expect.arrayContaining(['没思路', '易混对照'])
    );
    expect(q1Issue.studyContext.attempt?.notes.map((note) => note.body)).toContain(
      '先求导再判号，不要直接代端点。'
    );

    // 7) Agent reads the grading queue, records results, reads issues, and replies.
    const queue = (await mcpData(
      'practice_get_grading_queue'
    )) as unknown as PracticeV3GradingQueueResult & {
      ok: boolean;
    };
    expect(queue.ok).toBe(true);
    expect(queue.total).toBe(2);
    expect(queue.items.map((item) => item.questionId).sort()).toEqual([q3, q4].sort());
    const essayQueueItem = queue.items.find((item) => item.questionId === q4);
    expect(essayQueueItem?.answerImages.length).toBe(1);
    expect(fs.existsSync(essayQueueItem?.answerImages[0]?.absPath ?? '')).toBe(true);

    const recorded = (await mcpData('practice_record_results', {
      paper_id: paperId,
      operation_id: 'wqs-e2e-grade-1',
      results: [
        {
          question_id: q3,
          effective_verdict: 'incorrect',
          grading_comment: '分母漏写 H2 的系数 3。'
        },
        {
          question_id: q4,
          effective_verdict: 'partial',
          grading_comment: '场所正确，时间顺序可再补充。'
        }
      ]
    })) as unknown as PracticeV3RecordResultsResult & { ok: boolean };
    expect(recorded.ok).toBe(true);
    expect(recorded.updated).toHaveLength(2);
    expect(recorded.skipped).toEqual([]);
    const emptyQueue = await mcpData('practice_get_grading_queue');
    expect(emptyQueue.total).toBe(0);

    const allPending = (await mcpData('practice_list_issues', {
      status: 'pending'
    })) as unknown as PracticeV3IssueListResult;
    expect(allPending.total).toBe(3);
    const q3Issue = allPending.items.find((issue) => issue.questionId === q3);
    const q4Issue = allPending.items.find((issue) => issue.questionId === q4);
    expect(q3Issue?.sourceKind).toBe('agent');
    expect(q4Issue?.sourceKind).toBe('agent');
    if (!q3Issue || !q4Issue) throw new Error('graded issues missing');

    const replyEntries: Array<[string, string, typeof q1Issue]> = [
      [q1, "先求导再判号：f'(x)>0 才单调递增，和端点代入无关。", q1Issue],
      [q3, '平衡常数分母是各反应物浓度幂之积，H2 系数 3 要作为指数。', q3Issue],
      [q4, '真核转录在细胞核、翻译在核糖体；转录产物需加工后再出核翻译。', q4Issue]
    ];
    for (const [questionId, replyBody, issue] of replyEntries) {
      const updated = await mcpData('practice_manage_issue', {
        issue_id: issue.id,
        expected_version: issue.version,
        status: 'answered',
        body: replyBody,
        operation_id: `wqs-e2e-reply-${questionId}`
      });
      expect(updated).toMatchObject({ ok: true, status: 'answered', version: 2 });
      const replies = asArray<{ actor: string; body: string }>(
        asRecord(updated.studyContext).replies
      );
      expect(replies.at(-1)).toMatchObject({ actor: 'agent', body: replyBody });
    }
    const answered = (await mcpData('practice_list_issues', {
      status: 'answered'
    })) as unknown as PracticeV3IssueListResult;
    expect(answered.total).toBe(3);

    // 8) Agent classifies/sorts issues and pins batches onto the blackboard.
    const batchA = await mcpData('practice_manage_blackboard', {
      action: 'create_batch',
      title: '理科易混对照',
      category: '理科·易混',
      summary: '先分科目，再对照概念边界。',
      sort_order: 1,
      cards: [
        { issue_id: q1Issue.id, compare_note: '导数符号决定单调区间，不是端点大小。' },
        {
          issue_id: q3Issue.id,
          position: 2,
          compare_note: '平衡常数分母幂指数来自反应物系数。'
        }
      ],
      operation_id: 'wqs-e2e-batch-a'
    });
    expect(batchA).toMatchObject({
      ok: true,
      affected: 2,
      batch: { title: '理科易混对照', category: '理科·易混', sortOrder: 1 }
    });
    const batchAId = String(asRecord(batchA.batch).id);
    const batchACards = asArray<{ questionId: string; compareNote: string }>(
      asRecord(batchA.view).cards
    );
    expect(batchACards.map((card) => card.questionId)).toEqual([q1, q3]);

    const batchAPin = await mcpData('practice_manage_blackboard', {
      action: 'pin',
      batch_id: batchAId,
      cards: [
        {
          issue_id: q4Issue.id,
          position: 3,
          compare_note: '转录/翻译的场所与时间顺序要成对记忆。'
        }
      ],
      operation_id: 'wqs-e2e-batch-a-pin'
    });
    expect(batchAPin).toMatchObject({ ok: true, affected: 1 });
    expect(
      asArray<{ questionId: string }>(asRecord(batchAPin.view).cards).map((card) => card.questionId)
    ).toEqual([q1, q3, q4]);

    const batchB = await mcpData('practice_manage_blackboard', {
      action: 'create_batch',
      title: '语言积累',
      category: '语言',
      summary: '预留的另一类批次。',
      sort_order: 2
    });
    expect(batchB).toMatchObject({ ok: true, batch: { title: '语言积累', sortOrder: 2 } });

    const board = await mcpData('practice_get_blackboard');
    expect(board.ok).toBe(true);
    expect(asArray<{ title: string }>(board.batches).map((batch) => batch.title)).toEqual([
      '理科易混对照',
      '语言积累'
    ]);
    expect(board.currentBatchId).toBe(batchAId);
    const boardCards = asArray<{
      questionId: string;
      compareNote: string;
      latestReply: { actor: string; body: string } | null;
      attempt: { excludedOptions: number[]; effectiveVerdict: string | null } | null;
    }>(board.cards);
    expect(boardCards.map((card) => card.questionId)).toEqual([q1, q3, q4]);
    expect(boardCards[0]?.latestReply?.body).toBe(replyEntries[0]?.[1]);
    expect(boardCards[0]?.attempt).toMatchObject({
      excludedOptions: [0, 3],
      effectiveVerdict: 'incorrect'
    });
    expect(boardCards[2]?.compareNote).toContain('转录/翻译');

    // Organisation tools also work against the real service.
    const studySet = await mcpData('practice_manage_organization', {
      action: 'save_study_set',
      title: '跨学科易混专题',
      members: [
        { question_id: q1, reason: '单调性判断' },
        { question_id: q3, reason: '平衡常数' }
      ],
      operation_id: 'wqs-e2e-set-1'
    });
    expect(studySet).toMatchObject({ ok: true, title: '跨学科易混专题', memberCount: 2 });
    expect(
      asArray<{ questionId: string }>(studySet.members).map((member) => member.questionId)
    ).toEqual([q1, q3]);
    const review = await mcpData('practice_manage_organization', {
      action: 'manage_review',
      review_action: 'reschedule',
      question_id: q1,
      due_at: '2026-12-30',
      reason: '端到端验证',
      operation_id: 'wqs-e2e-review-1'
    });
    expect(review).toMatchObject({ ok: true, action: 'reschedule', affected: 1 });

    // 9) One-click paper from the blackboard batch contains all three cards in order.
    const batchPaper = await httpJson(baseUrl, 'POST', '/api/practice/v3/papers', {
      source: 'blackboard_batch',
      blackboardBatchId: batchAId,
      title: '黑板批次一键共刷'
    });
    expect(batchPaper.status).toBe(200);
    const batchPaperDetail = asRecord(batchPaper.json.data) as unknown as PracticeV3PaperDetail;
    expect(batchPaperDetail.paper.mode).toBe('blackboard_batch');
    expect(batchPaperDetail.paper.blackboardBatchId).toBe(batchAId);
    expect(batchPaperDetail.items.map((item) => item.questionId)).toEqual([q1, q3, q4]);
    expect(batchPaperDetail.answersIncluded).toBe(false);
    for (const item of batchPaperDetail.items) {
      expect(item.snapshot).not.toHaveProperty('answer');
    }

    // Overview + analytics via MCP (days translated to the router's `since` filter).
    const overview = await mcpData('practice_overview', {
      include_analytics: true,
      days: 14
    });
    expect(overview.ok).toBe(true);
    expect(asRecord(overview.blackboard)).toMatchObject({ activeBatchCount: 2 });
    expect(asRecord(overview.issues)).toMatchObject({ answered: 3 });
    expect(asRecord(overview.analytics)).toMatchObject({
      ok: true,
      overall: { judgedAttempts: 4 }
    });
    expect(
      asArray<{ key: string }>(asRecord(overview.analytics).bySubject).map((group) => group.key)
    ).toContain('数学');

    // Direct handlePracticeMcpTool against the same real HTTP router.
    const directOverview = (await handlePracticeMcpTool(
      'practice_overview',
      { include_analytics: true, days: 14 },
      {
        requestJson: async (method: string, route: string, body?: Record<string, unknown>) => {
          const response = await httpJson(baseUrl, method, route, body);
          if (response.status < 200 || response.status >= 300 || response.json.ok === false) {
            const nested = asRecord(response.json.error);
            throw Object.assign(
              new Error(typeof nested.message === 'string' ? nested.message : 'request failed'),
              { status: response.status, payload: response.json }
            );
          }
          return response.json;
        }
      }
    )) as McpToolResult;
    expect(parseToolData(directOverview)).toMatchObject({
      ok: true,
      analytics: { ok: true, overall: { judgedAttempts: 4 } }
    });
  }, 30_000);

  it('dispatches /api/practice/v3/* before legacy /api/practice/* even if legacy registers first', async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-v3-routes-'));
    const userDataDir = path.join(tmpRoot, 'userdata');
    const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
    service = new PracticeV3Service({
      dbPath,
      userDataDir,
      now: () => new Date(FIXED_NOW.getTime())
    });
    const legacyStub = {
      getSummary: async () => ({ unsupported: true })
    };
    const registry = new PluginRouteRegistry();
    // Deliberately register legacy first: its old 404 fallback must not swallow V3.
    registry.registerRoute('practice', createPracticeRoutes(legacyStub as never));
    registry.registerRoute('practice', createPracticeV3Routes(service));
    const server = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await registry.match(req, res, url);
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'fallback not found' }));
        }
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const v3Overview = await fetch(`${baseUrl}/api/practice/v3/overview`);
      expect(v3Overview.status).toBe(200);
      const v3Body = asRecord(await v3Overview.json());
      expect(v3Body.ok).toBe(true);
      expect(asRecord(v3Body.data).questions).toMatchObject({ total: 0 });

      const legacySummary = await fetch(`${baseUrl}/api/practice/summary`);
      expect(legacySummary.status).toBe(200);
      expect(asRecord(await legacySummary.json())).toMatchObject({
        ok: true,
        summary: { unsupported: true }
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
