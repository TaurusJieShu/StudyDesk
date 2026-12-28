import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import {
  compressIntervalForExam,
  createPracticeRoutes,
  daysUntilExam,
  DEFAULT_EASE_FACTOR,
  PracticeService,
  updateScheduleAfterAttempt,
  type SchedulingState
} from '../../src/plugins/practice';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface PracticeFixture {
  root: string;
  userDataDir: string;
  vaultDir: string;
  service: PracticeService;
  setNow: (value: Date) => void;
  close: () => void;
}

function setupPractice(name: string, initialNow: Date): PracticeFixture {
  const root = path.join(tmpRoot, name);
  const userDataDir = path.join(root, 'userdata');
  const vaultDir = path.join(root, 'vault');
  const dbPath = path.join(userDataDir, 'store', 'studydesk.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  let clock = new Date(initialNow);
  const service = new PracticeService({
    dbPath,
    userDataDir,
    now: () => new Date(clock)
  });
  return {
    root,
    userDataDir,
    vaultDir,
    service,
    setNow: (value) => {
      clock = new Date(value);
    },
    close: () => service.close()
  };
}

async function createSingleQuestion(
  service: PracticeService,
  overrides: Partial<{
    subject: string;
    module: string;
    chapter: string;
    topic: string;
    stem: string;
    options: string[];
    answer: string;
    analysis: string;
    type: 'single' | 'multi' | 'blank' | 'essay';
  }> = {}
) {
  const result = await service.createQuestion({
    subject: overrides.subject ?? '数据结构',
    module: overrides.module ?? '树',
    chapter: overrides.chapter ?? '第 12 章',
    topic: overrides.topic ?? '中序遍历',
    type: overrides.type ?? 'single',
    stem: overrides.stem ?? '二叉树中序遍历的访问顺序是？',
    options: overrides.options ?? ['A. 左 → 根 → 右', 'B. 根 → 左 → 右'],
    answer: overrides.answer ?? 'A',
    analysis: overrides.analysis ?? '中序遍历先访问左子树，再访问根，最后访问右子树。'
  });
  if (!result.ok || !result.question) {
    throw new Error(result.error ?? 'createQuestion failed');
  }
  return result.question;
}

function vaultEntries(vaultDir: string): string[] {
  if (!fs.existsSync(vaultDir)) return [];
  return fs.readdirSync(vaultDir).sort();
}

async function startRouteServer(registry: EnumerableRouteRegistry): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await registry.match(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe('practice review buckets and scheduling', () => {
  it('keeps due / upcoming / unpracticed / mastered mutually exclusive and summing to total', async () => {
    const fixture = setupPractice('buckets', new Date('2026-12-31T10:00:00+08:00'));
    try {
      const dueQuestion = await createSingleQuestion(fixture.service, {
        subject: '数据结构',
        stem: '到期题：中序遍历'
      });
      const dueAttempt = await fixture.service.submitAttempt({
        questionId: dueQuestion.id,
        userAnswer: 'B',
        isCorrect: false,
        activeSeconds: 10
      });
      expect(dueAttempt.ok).toBe(true);

      fixture.setNow(new Date('2027-01-01T10:00:00+08:00'));
      const masteredQuestion = await createSingleQuestion(fixture.service, {
        subject: '计算机网络',
        type: 'multi',
        options: ['A. TCP', 'B. UDP'],
        answer: 'A,B',
        stem: '已过关题：传输层协议'
      });
      for (let index = 0; index < 4; index += 1) {
        const result = await fixture.service.submitAttempt({
          questionId: masteredQuestion.id,
          userAnswer: 'A,B',
          isCorrect: true,
          activeSeconds: 8
        });
        expect(result.ok).toBe(true);
      }

      fixture.setNow(new Date('2027-01-02T10:00:00+08:00'));
      const upcomingQuestion = await createSingleQuestion(fixture.service, {
        subject: '操作系统',
        type: 'blank',
        options: [],
        answer: '时间片轮转',
        stem: '未到期题：调度算法'
      });
      const upcomingAttempt = await fixture.service.submitAttempt({
        questionId: upcomingQuestion.id,
        userAnswer: '时间片轮转',
        isCorrect: false,
        activeSeconds: 10
      });
      expect(upcomingAttempt.ok).toBe(true);
      const unpracticedQuestion = await createSingleQuestion(fixture.service, {
        subject: '计算机组成原理',
        type: 'essay',
        options: [],
        answer: 'Cache 局部性原理',
        stem: '未练习题：Cache'
      });

      const summary = await fixture.service.getSummary();
      expect(summary).toMatchObject({
        total: 4,
        due: 1,
        upcoming: 1,
        unpracticed: 1,
        mastered: 1
      });
      expect(summary.total).toBe(
        summary.due + summary.upcoming + summary.unpracticed + summary.mastered
      );
      expect((await fixture.service.listQuestions({ buckets: ['due'] })).map((q) => q.id)).toEqual([
        dueQuestion.id
      ]);
      expect(
        (await fixture.service.listQuestions({ buckets: ['upcoming'] })).map((q) => q.id)
      ).toEqual([upcomingQuestion.id]);
      expect(
        (await fixture.service.listQuestions({ buckets: ['unpracticed'] })).map((q) => q.id)
      ).toEqual([unpracticedQuestion.id]);
      expect(
        (await fixture.service.listQuestions({ buckets: ['mastered'] })).map((q) => q.id)
      ).toEqual([masteredQuestion.id]);
    } finally {
      fixture.close();
    }
  });

  it('lowers ease on first wrong, caps hesitant correct at box <= 2, and compresses exam intervals', async () => {
    const fixture = setupPractice('scheduling', new Date('2026-12-24T10:00:00+08:00'));
    try {
      const wrongQuestion = await createSingleQuestion(fixture.service, { stem: '首次答错题' });
      const wrong = await fixture.service.submitAttempt({
        questionId: wrongQuestion.id,
        userAnswer: 'B',
        isCorrect: false,
        activeSeconds: 8
      });
      expect(wrong.ok).toBe(true);
      expect(wrong.question?.easeFactor).toBeCloseTo(2.3, 5);
      expect(wrong.question?.easeFactor ?? 9).toBeLessThan(DEFAULT_EASE_FACTOR);
      expect(wrong.question?.box).toBe(0);
      expect(wrong.question?.intervalDays).toBe(1);
      expect(wrong.question?.nextReviewAt).toBe('2026-12-25T02:00:00.000Z');

      const hesitantQuestion = await createSingleQuestion(fixture.service, { stem: '犹豫题' });
      let hesitantBox = 0;
      for (let index = 0; index < 3; index += 1) {
        const hesitant = await fixture.service.submitAttempt({
          questionId: hesitantQuestion.id,
          userAnswer: 'A',
          isCorrect: true,
          activeSeconds: 45
        });
        expect(hesitant.ok).toBe(true);
        expect(hesitant.attempt?.hesitant).toBe(true);
        expect(hesitant.question?.box ?? 99).toBeLessThanOrEqual(2);
        expect(hesitant.question?.bucket).not.toBe('mastered');
        hesitantBox = hesitant.question?.box ?? 0;
      }
      expect(hesitantBox).toBe(2);

      const now = new Date('2026-01-01T09:00:00+08:00');
      expect(daysUntilExam('2026-01-14', now)).toBe(14);
      const previous: SchedulingState = {
        box: 3,
        easeFactor: DEFAULT_EASE_FACTOR,
        intervalDays: 7,
        consecutiveWrong: 0,
        lastCorrect: true,
        lastHesitant: false
      };
      const normal = updateScheduleAfterAttempt(previous, { isCorrect: true }, now);
      const sprint = updateScheduleAfterAttempt(previous, { isCorrect: true }, now, {
        examDate: '2026-01-14'
      });
      expect(normal.intervalDays).toBe(15);
      expect(sprint.intervalDays).toBeLessThan(normal.intervalDays);
      expect(sprint.intervalDays).toBeLessThanOrEqual(4);
      expect(compressIntervalForExam(30, '2026-01-14', now)).toBeLessThan(30);
    } finally {
      fixture.close();
    }
  });
});

describe('practice papers, attempts and corrections', () => {
  it('freezes paper snapshots so later question edits do not alter generated papers', async () => {
    const fixture = setupPractice('frozen-paper', new Date('2026-12-24T10:00:00+08:00'));
    try {
      const original = await createSingleQuestion(fixture.service);
      const generated = await fixture.service.generatePaper({
        title: '冻结测试卷',
        intensity: 'light',
        count: 1,
        types: ['single']
      });
      expect(generated.ok).toBe(true);
      const paper = generated.paper;
      if (!paper) throw new Error('paper missing');
      expect(paper.frozenQuestions).toHaveLength(1);
      expect(paper.frozenQuestions[0]).toMatchObject({
        id: original.id,
        stem: original.stem,
        options: original.options,
        answer: original.answer,
        analysis: original.analysis
      });

      const updated = await fixture.service.updateQuestion({
        id: original.id,
        stem: '修改后的题干（不应进入旧卷）',
        options: ['A. 新选项一', 'B. 新选项二'],
        answer: 'B',
        analysis: '修改后的解析'
      });
      expect(updated.ok).toBe(true);
      expect(updated.question?.revision).toBe(2);

      const reloaded = await fixture.service.getPaper(paper.id);
      expect(reloaded?.frozenQuestions[0]).toMatchObject({
        stem: original.stem,
        options: original.options,
        answer: original.answer,
        analysis: original.analysis
      });
      expect(reloaded?.frozenQuestions[0]?.stem).not.toBe('修改后的题干（不应进入旧卷）');
      expect((await fixture.service.listQuestions())[0]?.stem).toBe('修改后的题干（不应进入旧卷）');
    } finally {
      fixture.close();
    }
  });

  it('keeps attempt.isCorrect immutable while append-only corrections update effectiveCorrect and replay', async () => {
    const fixture = setupPractice('corrections', new Date('2026-12-24T10:00:00+08:00'));
    try {
      const question = await createSingleQuestion(fixture.service, { stem: '可纠正题' });
      const submitted = await fixture.service.submitAttempt({
        questionId: question.id,
        userAnswer: 'B',
        isCorrect: false,
        activeSeconds: 12
      });
      expect(submitted.ok).toBe(true);
      const attempt = submitted.attempt;
      if (!attempt) throw new Error('attempt missing');
      expect(attempt).toMatchObject({ isCorrect: false, effectiveCorrect: false });
      expect(submitted.question?.easeFactor).toBeCloseTo(2.3, 5);
      expect(submitted.question?.wrongCount).toBe(1);

      const corrected = await fixture.service.correctAttempt({
        attemptId: attempt.id,
        newCorrect: true,
        reason: '复核标准答案后确认作答正确'
      });
      expect(corrected.ok).toBe(true);
      expect(corrected.correction).toMatchObject({
        attemptId: attempt.id,
        questionId: question.id,
        previousCorrect: false,
        newCorrect: true
      });
      expect(corrected.question).toMatchObject({
        box: 1,
        easeFactor: DEFAULT_EASE_FACTOR,
        intervalDays: 1,
        wrongCount: 0,
        attemptCount: 1,
        bucket: 'upcoming'
      });

      const history = await fixture.service.listAttempts(question.id);
      expect(history.attempts).toHaveLength(1);
      expect(history.attempts[0]?.isCorrect).toBe(false);
      expect(history.attempts[0]?.effectiveCorrect).toBe(true);
      expect(history.corrections).toHaveLength(1);
      expect(history.corrections[0]).toMatchObject({
        attemptId: attempt.id,
        previousCorrect: false,
        newCorrect: true,
        reason: '复核标准答案后确认作答正确'
      });
    } finally {
      fixture.close();
    }
  });

  it('exports Markdown papers under userData/exports/papers and never into the Vault', async () => {
    const fixture = setupPractice('markdown-export', new Date('2026-12-24T10:00:00+08:00'));
    try {
      const question = await createSingleQuestion(fixture.service, {
        stem: '导出题干：中序遍历',
        options: ['A. 左根右', 'B. 根左右'],
        answer: 'A',
        analysis: '先左子树，再根，最后右子树。'
      });
      const generated = await fixture.service.generatePaper({
        title: '导出验收卷',
        intensity: 'light',
        count: 1
      });
      const paper = generated.paper;
      if (!paper) throw new Error('paper missing');
      const exported = await fixture.service.exportPaperMarkdown(paper.id);
      expect(exported.ok).toBe(true);
      const exportPath = exported.path;
      if (!exportPath) throw new Error('export path missing');
      const exportRoot = path.resolve(fixture.userDataDir, 'exports', 'papers');
      expect(path.resolve(exportPath).startsWith(`${exportRoot}${path.sep}`)).toBe(true);
      expect(path.resolve(exportPath).startsWith(path.resolve(fixture.vaultDir))).toBe(false);
      expect(fs.existsSync(exportPath)).toBe(true);
      const markdown = fs.readFileSync(exportPath, 'utf8');
      expect(markdown).toContain('# 导出验收卷');
      expect(markdown).toContain('导出题干：中序遍历');
      expect(markdown).toContain('<details>');
      expect(markdown).toContain('答案与解析');
      expect(markdown).toContain(question.answer);
      expect(markdown).toContain(question.analysis);
      expect(vaultEntries(fixture.vaultDir)).toEqual([]);
    } finally {
      fixture.close();
    }
  });
});

describe('practice HTTP routes', () => {
  it('serves /api/practice/* summary, questions, papers, attempts, corrections and export', async () => {
    const fixture = setupPractice('practice-routes', new Date('2026-12-24T10:00:00+08:00'));
    const registry = new PluginRouteRegistry();
    registry.registerRoute('practice', createPracticeRoutes(fixture.service));
    const server = await startRouteServer(registry);
    try {
      const summaryResponse = await fetch(`${server.url}/api/practice/summary`);
      expect(summaryResponse.status).toBe(200);
      expect(((await summaryResponse.json()) as { summary: { total: number } }).summary.total).toBe(
        0
      );

      const createResponse = await fetch(`${server.url}/api/practice/questions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subject: '数据结构',
          module: '树',
          topic: '中序遍历',
          type: 'single',
          stem: 'HTTP 题干：中序遍历顺序？',
          options: ['A. 左根右', 'B. 根左右'],
          answer: 'A',
          analysis: '左子树 → 根 → 右子树'
        })
      });
      expect(createResponse.status).toBe(200);
      const created = (await createResponse.json()) as {
        ok: boolean;
        question: { id: string; stem: string };
      };
      expect(created.ok).toBe(true);

      const questionsResponse = await fetch(
        `${server.url}/api/practice/questions?subject=${encodeURIComponent('数据结构')}`
      );
      expect(questionsResponse.status).toBe(200);
      const questionsBody = (await questionsResponse.json()) as {
        questions: Array<{ id: string }>;
      };
      expect(questionsBody.questions.map((item) => item.id)).toContain(created.question.id);

      const paperResponse = await fetch(`${server.url}/api/practice/papers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'HTTP 练习卷', intensity: 'light', count: 1 })
      });
      expect(paperResponse.status).toBe(200);
      const paperBody = (await paperResponse.json()) as {
        ok: boolean;
        paper: { id: string };
      };
      expect(paperBody.ok).toBe(true);

      const attemptResponse = await fetch(`${server.url}/api/practice/attempts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          questionId: created.question.id,
          paperId: paperBody.paper.id,
          userAnswer: 'B',
          isCorrect: false,
          activeSeconds: 15
        })
      });
      expect(attemptResponse.status).toBe(200);
      const attemptBody = (await attemptResponse.json()) as {
        ok: boolean;
        attempt: { id: string; isCorrect: boolean };
      };
      expect(attemptBody.attempt.isCorrect).toBe(false);

      const correctionResponse = await fetch(`${server.url}/api/practice/corrections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attemptId: attemptBody.attempt.id,
          newCorrect: true,
          reason: 'HTTP 复核纠正'
        })
      });
      expect(correctionResponse.status).toBe(200);
      const correctionBody = (await correctionResponse.json()) as {
        ok: boolean;
        correction: { newCorrect: boolean };
        question: { bucket: string };
      };
      expect(correctionBody.correction.newCorrect).toBe(true);
      expect(correctionBody.question.bucket).toBe('upcoming');

      const attemptsResponse = await fetch(
        `${server.url}/api/practice/attempts?questionId=${created.question.id}`
      );
      expect(attemptsResponse.status).toBe(200);
      const attemptsBody = (await attemptsResponse.json()) as {
        attempts: Array<{ isCorrect: boolean; effectiveCorrect: boolean }>;
        corrections: Array<{ newCorrect: boolean }>;
      };
      expect(attemptsBody.attempts[0]).toMatchObject({
        isCorrect: false,
        effectiveCorrect: true
      });
      expect(attemptsBody.corrections).toHaveLength(1);

      const exportResponse = await fetch(
        `${server.url}/api/practice/papers/${paperBody.paper.id}/export`,
        { method: 'POST' }
      );
      expect(exportResponse.status).toBe(200);
      const exportBody = (await exportResponse.json()) as { ok: boolean; path: string };
      expect(exportBody.ok).toBe(true);
      expect(
        path
          .resolve(exportBody.path)
          .startsWith(`${path.resolve(fixture.userDataDir, 'exports', 'papers')}${path.sep}`)
      ).toBe(true);
      expect(fs.existsSync(exportBody.path)).toBe(true);

      const patchResponse = await fetch(
        `${server.url}/api/practice/questions/${created.question.id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stem: 'HTTP 修改题干' })
        }
      );
      expect(patchResponse.status).toBe(200);
      const deleteResponse = await fetch(
        `${server.url}/api/practice/questions/${created.question.id}`,
        { method: 'DELETE' }
      );
      expect(deleteResponse.status).toBe(200);
      expect(vaultEntries(fixture.vaultDir)).toEqual([]);
    } finally {
      await server.close();
      fixture.close();
    }
  });
});
