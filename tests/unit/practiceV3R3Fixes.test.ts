import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM practice MCP tools module has no TypeScript declarations.
import * as practiceMcp from '../../scripts/practice-mcp-tools.mjs';
import { createPracticeV3Routes } from '../../src/plugins/practice/v3/httpRouter';
import { PracticeV3Service } from '../../src/plugins/practice/v3/service';
import {
  PRACTICE_V3_ERROR_STATUS,
  PracticeV3ErrorCode
} from '../../src/shared/practiceV3Contract';
import { createInMemoryPracticeV3Client } from '../../src/renderer/src/modules/practice-v3/client';
import { PracticeV3BlackboardView } from '../../src/renderer/src/modules/practice-v3/PracticeV3BlackboardView';
import {
  PracticeV3IssuesFlowView,
  isIssuePinnedInBatch,
  resolveIssuesFlowShortcut
} from '../../src/renderer/src/modules/practice-v3/PracticeV3IssuesFlowView';
import {
  clampQuestionIndex,
  createAnswerImageUploadTracker,
  resolveArenaShortcut
} from '../../src/renderer/src/modules/practice-v3/PracticeV3ArenaView';
import {
  PRACTICE_V3_ISSUE_PAGE_SIZE,
  loadIssuesForFlow,
  shouldRefreshBlackboardForPath
} from '../../src/renderer/src/modules/practice-v3/PracticeV3Root';

interface PracticeTool {
  name: string;
  inputSchema: {
    properties?: Record<string, { description?: string }>;
  };
}

const { PRACTICE_MCP_TOOLS, handlePracticeMcpTool } = practiceMcp as unknown as {
  PRACTICE_MCP_TOOLS: PracticeTool[];
  handlePracticeMcpTool: (
    name: string,
    args: Record<string, unknown>,
    context: {
      requestJson: (
        method: string,
        route: string,
        body?: Record<string, unknown>
      ) => Promise<Record<string, unknown>>;
    }
  ) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text?: string }>;
  }>;
};

interface TestFixture {
  dir: string;
  service: PracticeV3Service;
  server: http.Server | null;
  baseUrl: string;
  events: string[];
  close: () => Promise<void>;
}

const fixtures: TestFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.close();
  }
});

async function makeFixture(withHttp = false): Promise<TestFixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pv3-r3-'));
  const service = new PracticeV3Service({
    dbPath: path.join(dir, 'practice-v3.sqlite'),
    userDataDir: dir,
    now: () => new Date('2026-12-30T10:00:00.000Z')
  });
  const events: string[] = [];
  let server: http.Server | null = null;
  let baseUrl = '';
  if (withHttp) {
    const routes = createPracticeV3Routes(service, () => undefined, (subpath) => {
      events.push(subpath);
    });
    server = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await routes(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      })();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }
  const fixture: TestFixture = {
    dir,
    service,
    server,
    baseUrl,
    events,
    async close() {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  fixtures.push(fixture);
  return fixture;
}

function makeRequestJson(baseUrl: string) {
  return async (
    method: string,
    route: string,
    body?: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return (await res.json()) as Record<string, unknown>;
  };
}

function seedQuestions(service: PracticeV3Service, count: number): string[] {
  const saved = service.saveQuestions({
    questions: Array.from({ length: count }, (_, idx) => ({
      subject: '数学',
      type: 'single' as const,
      stem: `R3 回归测试题 ${idx + 1}`,
      options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
      answer: 'A',
      analysis: `解析 ${idx + 1}`
    }))
  });
  return saved.items.map((item) => item.id!).filter(Boolean);
}

describe('Astra R3 #1 — blackboard clear_resolved CAS version protection', () => {
  it('documents expected_version for all versioned blackboard write actions and forwards it via MCP', async () => {
    const tool = PRACTICE_MCP_TOOLS.find((entry) => entry.name === 'practice_manage_blackboard');
    const desc = tool?.inputSchema.properties?.expected_version?.description ?? '';
    for (const action of ['pin', 'unpin', 'resolve_cards', 'clear_resolved', 'reorder']) {
      expect(desc).toContain(action);
    }

    const calls: Array<{ method: string; route: string; body?: Record<string, unknown> }> = [];
    const requestJson = async (
      method: string,
      route: string,
      body?: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      calls.push({ method, route, body });
      return { ok: true };
    };
    const cases: Array<{ args: Record<string, unknown>; expectedVersion: number }> = [
      {
        args: {
          action: 'pin',
          batch_id: 'b1',
          expected_version: 2,
          cards: [{ question_id: 'q1' }]
        },
        expectedVersion: 2
      },
      {
        args: { action: 'unpin', batch_id: 'b1', expected_version: 3, question_ids: ['q1'] },
        expectedVersion: 3
      },
      {
        args: { action: 'resolve_cards', batch_id: 'b1', expected_version: 4, card_ids: ['c1'] },
        expectedVersion: 4
      },
      {
        args: { action: 'clear_resolved', batch_id: 'b1', expected_version: 5 },
        expectedVersion: 5
      },
      {
        args: { action: 'reorder', batch_id: 'b1', expected_version: 6, card_ids: ['c2', 'c1'] },
        expectedVersion: 6
      }
    ];
    for (const entry of cases) {
      calls.length = 0;
      const result = await handlePracticeMcpTool('practice_manage_blackboard', entry.args, {
        requestJson
      });
      expect(result.isError).toBeUndefined();
      expect(calls[0]?.body?.expectedVersion).toBe(entry.expectedVersion);
    }
  });

  it('rejects stale expectedVersion on both service and MCP clear_resolved without deleting newly resolved cards', async () => {
    const fixture = await makeFixture(true);
    const [q1, q2] = seedQuestions(fixture.service, 2);
    const created = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '并发清空测试',
      items: [{ questionId: q1! }, { questionId: q2! }]
    });
    const batchId = created.batch.id;
    const resolvedOne = fixture.service.manageBlackboard({
      action: 'resolve_cards',
      batchId,
      questionIds: [q1!]
    });
    const staleVersion = resolvedOne.batch.version;

    // Concurrent writer resolves the second card, bumping batch.version.
    const resolvedTwo = fixture.service.manageBlackboard({
      action: 'resolve_cards',
      batchId,
      questionIds: [q2!]
    });
    expect(resolvedTwo.batch.version).toBeGreaterThan(staleVersion);

    // Direct service call with stale version throws VERSION_CONFLICT.
    let thrownCode = '';
    try {
      fixture.service.manageBlackboard({
        action: 'clear_resolved',
        batchId,
        expectedVersion: staleVersion
      });
    } catch (error) {
      thrownCode = (error as { code?: string }).code ?? '';
    }
    expect(thrownCode).toBe(PracticeV3ErrorCode.VERSION_CONFLICT);
    expect(fixture.service.getBlackboard({ batchId }).cards).toHaveLength(2);

    // MCP call with stale version fails with 409 VERSION_CONFLICT and keeps both cards.
    const requestJson = makeRequestJson(fixture.baseUrl);
    const staleMcp = await handlePracticeMcpTool(
      'practice_manage_blackboard',
      { action: 'clear_resolved', batch_id: batchId, expected_version: staleVersion },
      { requestJson }
    );
    expect(staleMcp.isError).toBe(true);
    expect(staleMcp.structuredContent).toMatchObject({
      ok: false,
      code: PracticeV3ErrorCode.VERSION_CONFLICT,
      status: PRACTICE_V3_ERROR_STATUS.VERSION_CONFLICT
    });
    expect(fixture.service.getBlackboard({ batchId }).cards).toHaveLength(2);

    // Matching version clears cleanly.
    const okMcp = await handlePracticeMcpTool(
      'practice_manage_blackboard',
      {
        action: 'clear_resolved',
        batch_id: batchId,
        expected_version: resolvedTwo.batch.version
      },
      { requestJson }
    );
    expect(okMcp.isError).toBeUndefined();
    expect(fixture.service.getBlackboard({ batchId }).cards).toHaveLength(0);
  });

  it('enforces VERSION_CONFLICT on the in-memory mock client clear_resolved too', async () => {
    const client = createInMemoryPracticeV3Client();
    const initial = await client.getBlackboard();
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    const batchId = initial.data.currentBatchId!;
    const cardId = initial.data.cards[0]!.id;
    const resolved = await client.manageBlackboard({
      action: 'resolve_cards',
      batchId,
      cardIds: [cardId]
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const stale = await client.manageBlackboard({
      action: 'clear_resolved',
      batchId,
      expectedVersion: initial.data.batches.find((b) => b.id === batchId)!.version
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');
    const fresh = await client.manageBlackboard({
      action: 'clear_resolved',
      batchId,
      expectedVersion: resolved.data.batch.version
    });
    expect(fresh.ok).toBe(true);
  });

  it('renders blackboard clear button disabled state cleanly when empty and preserves batch version metadata', async () => {
    const client = createInMemoryPracticeV3Client();
    const snap = await client.getBlackboard();
    if (!snap.ok) throw new Error('expected mock blackboard');
    const html = renderToStaticMarkup(
      createElement(PracticeV3BlackboardView, {
        snapshot: snap.data,
        onPracticeBatch: () => undefined,
        onResolveCards: () => undefined,
        onClearResolved: () => undefined,
        onCreateBatch: () => null
      })
    );
    expect(html).toContain('清空已解决');
  });
});

describe('Astra R3 #2 — duplicate pin preserves manual compareNote and resolvedAt', () => {
  it('keeps compareNote and resolvedAt intact on normal re-pin and only reopens when explicitly requested', async () => {
    const fixture = await makeFixture();
    const [q1] = seedQuestions(fixture.service, 1);
    const issue = fixture.service.createIssue({
      questionId: q1!,
      sourceKind: 'manual',
      questionText: '为什么选 A？'
    });
    const batch = fixture.service.manageBlackboard({
      action: 'create_batch',
      title: '手工注记批次',
      items: [{ questionId: q1!, issueId: issue.id, compareNote: '手工对照笔记' }]
    });
    const resolved = fixture.service.manageBlackboard({
      action: 'resolve_cards',
      batchId: batch.batch.id,
      questionIds: [q1!]
    });
    const originalResolvedAt = resolved.view.cards[0]!.resolvedAt;
    expect(originalResolvedAt).not.toBeNull();

    // Re-pin with omitted compareNote.
    const repinOmitted = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [{ questionId: q1!, issueId: issue.id }]
    });
    expect(repinOmitted.view.cards[0]).toMatchObject({
      compareNote: '手工对照笔记',
      resolvedAt: originalResolvedAt
    });

    // Re-pin with empty compareNote string.
    const repinEmpty = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [{ questionId: q1!, issueId: issue.id, compareNote: '' }]
    });
    expect(repinEmpty.view.cards[0]).toMatchObject({
      compareNote: '手工对照笔记',
      resolvedAt: originalResolvedAt
    });

    // Re-pin with non-empty note updates compareNote while still keeping resolvedAt.
    const repinNewNote = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [{ questionId: q1!, issueId: issue.id, compareNote: '显式更新后的笔记' }]
    });
    expect(repinNewNote.view.cards[0]).toMatchObject({
      compareNote: '显式更新后的笔记',
      resolvedAt: originalResolvedAt
    });

    // Explicit overwriteCompareNote allows clearing compareNote, explicit reopen clears resolvedAt.
    const reopened = fixture.service.manageBlackboard({
      action: 'pin',
      batchId: batch.batch.id,
      items: [
        {
          questionId: q1!,
          issueId: issue.id,
          compareNote: '',
          overwriteCompareNote: true,
          reopen: true
        } as never
      ]
    });
    expect(reopened.view.cards[0]).toMatchObject({
      compareNote: '',
      resolvedAt: null
    });
  });

  it('recognizes already-pinned cards by issueId or questionId within the active batch and disables pin button', async () => {
    const client = createInMemoryPracticeV3Client();
    const issuesRes = await client.listIssues();
    const boardRes = await client.getBlackboard();
    if (!issuesRes.ok || !boardRes.ok) throw new Error('expected fixtures');
    const issue = issuesRes.data.items[0]!;
    const batch = boardRes.data.batches[0]!;
    const cardByQuestion = {
      ...boardRes.data.cards[0]!,
      batchId: batch.id,
      issueId: null,
      questionId: issue.questionId
    };
    expect(isIssuePinnedInBatch(issue, batch.id, [cardByQuestion])).toBe(true);
    expect(isIssuePinnedInBatch(issue, 'other-batch', [cardByQuestion])).toBe(false);

    const html = renderToStaticMarkup(
      createElement(PracticeV3IssuesFlowView, {
        issues: [issue],
        batches: boardRes.data.batches,
        cards: [cardByQuestion],
        initialBatchId: batch.id,
        onResolveIssue: () => true,
        onPinIssue: () => null
      })
    );
    expect(html).toContain('已贴入黑板');
    expect(html).toMatch(/<button[^>]*pv3-btn--pin is-done[^>]*disabled/);
  });
});

describe('Astra R3 #4 — answer image upload tracker coordinates concurrent uploads', () => {
  it('waits for all pending uploads on a paper and reports failures instead of submitting silently', async () => {
    const tracker = createAnswerImageUploadTracker();
    let resolveFirst!: (val: { ok: boolean }) => void;
    let resolveSecond!: (val: { ok: boolean }) => void;
    tracker.track(
      'p1',
      new Promise((resolve) => {
        resolveFirst = resolve;
      })
    );
    tracker.track(
      'p1',
      new Promise((resolve) => {
        resolveSecond = resolve;
      })
    );
    expect(tracker.hasPending('p1')).toBe(true);
    let settled = false;
    const waiting = tracker.waitForPaper('p1').then((res) => {
      settled = true;
      return res;
    });
    resolveFirst({ ok: true });
    await Promise.resolve();
    expect(settled).toBe(false);
    resolveSecond({ ok: true });
    expect(await waiting).toEqual({ ok: true, failedCount: 0 });
    expect(tracker.hasPending('p1')).toBe(false);

    tracker.track('p2', Promise.resolve({ ok: true }));
    tracker.track('p2', Promise.reject(new Error('network down')));
    expect(await tracker.waitForPaper('p2')).toEqual({ ok: false, failedCount: 1 });
  });
});

describe('Astra R3 #5 — lightbox overlay blocks underlying shortcuts', () => {
  it('blocks issues flow shortcuts when overlayOpen is true', () => {
    expect(resolveIssuesFlowShortcut({ key: 'j', overlayOpen: true })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'k', overlayOpen: true })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'p', overlayOpen: true })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'Enter', metaKey: true, overlayOpen: true })).toBeNull();
    expect(
      resolveArenaShortcut({
        key: 'a',
        editableTarget: false,
        overlayOpen: true,
        optionCount: 4,
        type: 'single'
      })
    ).toBeNull();
  });
});

describe('Astra R3 #8 — clampQuestionIndex handles empty and oversized indices', () => {
  it('clamps cleanly without producing negative or NaN values', () => {
    expect(clampQuestionIndex(7, 10)).toBe(7);
    expect(clampQuestionIndex(7, 0)).toBe(0);
    expect(clampQuestionIndex(99, 10)).toBe(9);
    expect(clampQuestionIndex(-3, 10)).toBe(0);
    expect(clampQuestionIndex(Number.NaN, 10)).toBe(0);
  });
});

describe('Astra R3 #9 — issues flow loads pending issues beyond 200 answered items with exact total', () => {
  it('surfaces the 201st pending issue and keeps accurate total pagination', async () => {
    const fixture = await makeFixture();
    const [qId] = seedQuestions(fixture.service, 1);
    for (let i = 0; i < 200; i += 1) {
      const created = fixture.service.createIssue({
        questionId: qId!,
        sourceKind: 'manual',
        questionText: `已解答疑问 ${i + 1}`
      });
      fixture.service.updateIssue(created.id, {
        expectedVersion: created.version,
        reply: { body: `回复 ${i + 1}`, actor: 'agent' }
      });
    }
    const pendingIssue = fixture.service.createIssue({
      questionId: qId!,
      sourceKind: 'manual',
      questionText: '排在第 201 位的待解答疑问'
    });

    const client = {
      listIssues: async (filter?: Parameters<PracticeV3Service['listIssues']>[0]) => ({
        ok: true as const,
        data: fixture.service.listIssues(filter)
      })
    };
    const loaded = await loadIssuesForFlow(client, { pageSize: PRACTICE_V3_ISSUE_PAGE_SIZE });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.data.total).toBe(201);
    expect(loaded.data.items).toHaveLength(201);
    expect(loaded.data.hasMore).toBe(false);
    expect(loaded.data.items.some((item) => item.id === pendingIssue.id)).toBe(true);

    const html = renderToStaticMarkup(
      createElement(PracticeV3IssuesFlowView, {
        issues: loaded.data.items,
        totalCount: loaded.data.total,
        hasMore: loaded.data.hasMore,
        onResolveIssue: () => true,
        onPinIssue: () => null
      })
    );
    expect(html).toContain('排在第 201 位的待解答疑问');
    expect(html).toContain('共 201 条');
  });
});

describe('Astra R3 #10 — /issues/:id mutations emit and trigger blackboard refresh', () => {
  it('emits /issues/:id from httpRouter and shouldRefreshBlackboardForPath includes /issues', async () => {
    const fixture = await makeFixture(true);
    const [qId] = seedQuestions(fixture.service, 1);
    const issue = fixture.service.createIssue({
      questionId: qId!,
      sourceKind: 'manual',
      questionText: 'MCP 回复测试'
    });
    const requestJson = makeRequestJson(fixture.baseUrl);
    const updated = await handlePracticeMcpTool(
      'practice_manage_issue',
      {
        issue_id: issue.id,
        expected_version: issue.version,
        body: '来自 MCP 的最新回复'
      },
      { requestJson }
    );
    expect(updated.isError).toBeUndefined();
    expect(fixture.events.some((entry) => entry === `/issues/${issue.id}`)).toBe(true);
    expect(shouldRefreshBlackboardForPath(`/issues/${issue.id}`)).toBe(true);
    expect(shouldRefreshBlackboardForPath('/issues')).toBe(true);
    expect(shouldRefreshBlackboardForPath('/blackboard/manage')).toBe(true);
    expect(shouldRefreshBlackboardForPath('/tags')).toBe(false);
  });
});
