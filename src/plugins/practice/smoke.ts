/**
 * End-to-end smoke runner for the practice plugin.
 *
 * Run after `npm run build:main`:
 *   node dist/plugins/practice/smoke.js
 *
 * Covers: create question -> frozen paper -> attempts (auto-hesitation) ->
 * append-only correction -> bucket/schedule replay -> exam weighting ->
 * Markdown export (outside the vault) -> HTTP routes -> IPC registration.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { PluginKernelContext } from '../../core/contracts';
import type { QuestionRecord, ReviewBucket } from '../../shared/practice';
import { createPracticePlugin } from './index';
import { PRACTICE_IPC_CHANNELS, registerPracticeIpc, type PracticeIpcMain } from './ipc';
import {
  compressIntervalForExam,
  DAY_MS,
  determineReviewBucket,
  emptySchedulingState,
  selectQuestionsForPaper,
  updateScheduleAfterAttempt
} from './scheduler';
import { createPracticeRoutes } from './routes';
import { PracticeService } from './service';
import { PracticeV2Service } from '../practice-v2/serviceV2';
import { updateScheduleAfterAttempt as replayStep } from './scheduler';

interface CheckEntry {
  name: string;
  ok: boolean;
  detail: string;
}

function makeQuestion(
  id: string,
  bucket: ReviewBucket,
  overrides: Partial<QuestionRecord> = {}
): QuestionRecord {
  const nowIso = '2026-12-25T01:00:00.000Z';
  return {
    id,
    subject: '数据结构',
    module: '树',
    chapter: '二叉树',
    topic: '遍历',
    type: 'single',
    stem: `题面 ${id}`,
    options: ['A', 'B', 'C', 'D'],
    answer: 'B',
    analysis: '解析',
    imageRelPath: null,
    imageUrl: null,
    sourceAnchor: null,
    bucket,
    box: 0,
    easeFactor: 2.5,
    intervalDays: 0,
    nextReviewAt: null,
    attemptCount: 0,
    wrongCount: 0,
    lastAttemptAt: null,
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

async function run(): Promise<{ checks: CheckEntry[]; summary: Record<string, unknown> }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-practice-smoke-'));
  const userDataDir = path.join(root, 'userData');
  const storeDir = path.join(userDataDir, 'store');
  const dbPath = path.join(storeDir, 'studydesk.db');
  fs.mkdirSync(storeDir, { recursive: true });

  const clock = { value: new Date('2026-12-25T01:00:00.000Z') };
  const service = new PracticeService({ dbPath, userDataDir, now: () => new Date(clock.value) });
  const checks: CheckEntry[] = [];
  const check = (name: string, condition: boolean, detail = ''): void => {
    checks.push({ name, ok: condition, detail });
    if (!condition) throw new Error(`smoke check failed: ${name}${detail ? ` (${detail})` : ''}`);
  };
  const advance = (days: number): void => {
    clock.value = new Date(clock.value.getTime() + days * DAY_MS);
  };

  try {
    // 1. Pure scheduler checks.
    const now = new Date(clock.value);
    check(
      'bucket unpracticed',
      determineReviewBucket(
        {
          attemptCount: 0,
          box: 0,
          lastCorrect: null,
          lastHesitant: false,
          nextReviewAt: null
        },
        now
      ) === 'unpracticed'
    );
    check(
      'bucket mastered wins over due',
      determineReviewBucket(
        {
          attemptCount: 4,
          box: 4,
          lastCorrect: true,
          lastHesitant: false,
          nextReviewAt: new Date(now.getTime() - DAY_MS).toISOString()
        },
        now
      ) === 'mastered'
    );
    check(
      'bucket due when nextReviewAt <= now',
      determineReviewBucket(
        {
          attemptCount: 1,
          box: 1,
          lastCorrect: true,
          lastHesitant: true,
          nextReviewAt: new Date(now.getTime() - 1000).toISOString()
        },
        now
      ) === 'due'
    );
    const wrongOnce = updateScheduleAfterAttempt(emptySchedulingState(), { isCorrect: false }, now);
    const wrongTwice = updateScheduleAfterAttempt(
      {
        box: wrongOnce.box,
        easeFactor: wrongOnce.easeFactor,
        intervalDays: wrongOnce.intervalDays,
        consecutiveWrong: wrongOnce.consecutiveWrong,
        lastCorrect: wrongOnce.lastCorrect,
        lastHesitant: wrongOnce.lastHesitant
      },
      { isCorrect: false },
      now
    );
    check(
      'wrong schedule drops box/ease and flags second miss',
      wrongOnce.box === 0 &&
        wrongOnce.intervalDays === 1 &&
        wrongOnce.priority === 0 &&
        Math.abs(wrongTwice.easeFactor - 2.1) < 1e-9 &&
        wrongTwice.priority === 1,
      `ef=${wrongTwice.easeFactor} priority=${wrongTwice.priority}`
    );
    const examDate = new Date(now.getTime() + 10 * DAY_MS).toISOString().slice(0, 10);
    const compressed = compressIntervalForExam(30, examDate, now);
    check('exam compression shortens long interval', compressed < 30, `compressed=${compressed}`);

    const ordered = selectQuestionsForPaper(
      [
        { question: makeQuestion('q-mastered', 'mastered'), everHesitant: false },
        { question: makeQuestion('q-upcoming', 'upcoming'), everHesitant: false },
        { question: makeQuestion('q-unpracticed', 'unpracticed'), everHesitant: false },
        { question: makeQuestion('q-hesitant', 'upcoming'), everHesitant: true },
        {
          question: makeQuestion('q-due', 'due', {
            attemptCount: 2,
            wrongCount: 2,
            nextReviewAt: new Date(now.getTime() - 3 * DAY_MS).toISOString()
          }),
          everHesitant: false
        }
      ],
      { intensity: 'light', count: 5, now }
    );
    check(
      'selection order due -> hesitant -> unpracticed -> upcoming -> mastered',
      ordered.map((item) => item.id).join(',') ===
        'q-due,q-hesitant,q-unpracticed,q-upcoming,q-mastered',
      ordered.map((item) => item.id).join(',')
    );

    // 2. Create questions.
    const created1 = await service.createQuestion({
      subject: '数据结构',
      module: '树',
      chapter: '二叉树',
      topic: '遍历',
      type: 'single',
      stem: '二叉树中序遍历的顺序是？',
      options: ['根-左-右', '左-根-右', '左-右-根', '右-左-根'],
      answer: 'B',
      analysis: '中序遍历：左子树 → 根 → 右子树。',
      imageRelPath: 'assets/2026-12-25/q1.png',
      sourceAnchor: {
        kind: 'video_card',
        refId: 'card-001',
        label: '12.2 中序遍历',
        seconds: 205
      }
    });
    const created2 = await service.createQuestion({
      subject: '数据结构',
      module: '树',
      chapter: '二叉树',
      topic: '性质',
      type: 'multi',
      stem: '关于满二叉树，下列说法正确的是？',
      options: [
        '每层结点数都达到最大',
        '叶子结点只出现在最后一层',
        '结点总数一定是奇数',
        '高度为 h 时结点数为 2^h - 1'
      ],
      answer: 'ABD',
      analysis: '满二叉树第 k 层有 2^(k-1) 个结点。'
    });
    const created3 = await service.createQuestion({
      subject: '操作系统',
      module: '进程',
      chapter: '调度',
      topic: '时间片',
      type: 'blank',
      stem: '时间片轮转调度中，若时间片过大，算法退化为 ______ 调度。',
      answer: '先来先服务（FCFS）',
      analysis: '时间片过大时每个进程一次运行完，等价于 FCFS。',
      sourceAnchor: { kind: 'vault_note', label: 'OS 复习笔记', page: 3 }
    });
    const created4 = await service.createQuestion({
      subject: '操作系统',
      module: '内存',
      chapter: '分页',
      topic: 'TLB',
      type: 'essay',
      stem: '简述 TLB 命中与缺失时的地址转换流程。',
      answer: '命中：直接得到物理帧号；缺失：查页表并回填 TLB。',
      analysis: '注意区分 TLB 命中、页表命中与缺页中断。'
    });
    check(
      'createQuestion returns unpracticed records',
      created1.ok &&
        created2.ok &&
        created3.ok &&
        created4.ok &&
        created1.question?.bucket === 'unpracticed' &&
        created1.question?.imageUrl?.startsWith('studydesk-asset://vault/') === true,
      `imageUrl=${created1.question?.imageUrl ?? 'none'}`
    );
    const q1 = created1.question;
    const q2 = created2.question;
    const q3 = created3.question;
    if (!q1 || !q2 || !q3) throw new Error('question creation failed');

    const initialSummary = await service.getSummary();
    check(
      'summary counts four unpracticed questions',
      initialSummary.total === 4 &&
        initialSummary.unpracticed === 4 &&
        initialSummary.due === 0 &&
        initialSummary.subjects.includes('数据结构') &&
        initialSummary.modules.includes('树') &&
        initialSummary.topics.includes('TLB'),
      JSON.stringify(initialSummary)
    );

    // 3. Frozen paper snapshot.
    const paperResult = await service.generatePaper({
      title: '冒烟测试卷',
      intensity: 'light',
      count: 2,
      hesitateThresholdSeconds: 45,
      examDate: '2027-01-05'
    });
    const paper = paperResult.paper;
    if (!paperResult.ok || !paper) {
      throw new Error(`paper generation failed: ${paperResult.error ?? 'unknown'}`);
    }
    check(
      'generatePaper freezes a snapshot',
      paper.questionIds.length === 2 &&
        paper.frozenQuestions.length === 2 &&
        paper.status === 'active' &&
        paper.hesitateThresholdSeconds === 45,
      `paper=${paper.id}`
    );
    const frozenTarget = paper.frozenQuestions[0];
    if (!frozenTarget) throw new Error('paper has no frozen questions');
    const frozenStem = frozenTarget.stem;

    // 4. Editing a question must not mutate the frozen paper, but must add a revision.
    const updateResult = await service.updateQuestion({
      id: frozenTarget.id,
      stem: `${frozenStem}（已修订）`,
      analysis: '修订后的解析'
    });
    const revisions = await service.listQuestionRevisions(frozenTarget.id);
    const reloadedPaper = await service.getPaper(paper.id);
    check(
      'updateQuestion bumps revision and keeps paper snapshot frozen',
      updateResult.ok &&
        updateResult.question?.revision === 2 &&
        revisions.length === 2 &&
        revisions[0]?.revision === 1 &&
        revisions[1]?.revision === 2 &&
        reloadedPaper?.frozenQuestions[0]?.stem === frozenStem &&
        !reloadedPaper?.frozenQuestions.some((item) => item.stem.endsWith('（已修订）')),
      `revisions=${revisions.length}`
    );

    // 5. Attempt with dwell past threshold -> auto hesitation, capped box.
    const hesitantAttemptResult = await service.submitAttempt({
      questionId: q1.id,
      paperId: paper.id,
      userAnswer: 'B',
      isCorrect: true,
      activeSeconds: 60,
      userNote: '犹豫了很久'
    });
    const hesitantQuestion = hesitantAttemptResult.question;
    check(
      'dwell >= threshold auto-marks hesitation and caps box',
      hesitantAttemptResult.ok &&
        hesitantAttemptResult.attempt?.hesitant === true &&
        hesitantAttemptResult.attempt?.confidence === 'hesitant' &&
        hesitantQuestion?.box === 1 &&
        hesitantQuestion?.intervalDays === 1 &&
        hesitantQuestion?.bucket === 'upcoming' &&
        hesitantQuestion?.attemptCount === 1,
      JSON.stringify({
        hesitant: hesitantAttemptResult.attempt?.hesitant,
        box: hesitantQuestion?.box,
        bucket: hesitantQuestion?.bucket
      })
    );

    // 6. Two consecutive wrong attempts -> ease drops, next-day priority, later due.
    const wrong1 = await service.submitAttempt({
      questionId: q2.id,
      paperId: paper.id,
      userAnswer: 'C',
      isCorrect: false,
      activeSeconds: 12
    });
    const wrong2 = await service.submitAttempt({
      questionId: q2.id,
      paperId: paper.id,
      userAnswer: 'A',
      isCorrect: false,
      activeSeconds: 9
    });
    check(
      'wrong attempts reset box, shrink easeFactor and schedule next day',
      wrong1.ok &&
        wrong2.ok &&
        wrong2.question?.box === 0 &&
        wrong2.question?.wrongCount === 2 &&
        wrong2.question?.intervalDays === 1 &&
        Math.abs((wrong2.question?.easeFactor ?? 0) - 2.1) < 1e-9 &&
        wrong2.question?.bucket === 'upcoming',
      `ef=${wrong2.question?.easeFactor} wrong=${wrong2.question?.wrongCount}`
    );

    // 7. Advance two days -> both attempted questions become due.
    advance(2);
    const dueList = await service.listQuestions({ buckets: ['due'] });
    const dueSummary = await service.getSummary();
    check(
      'time advance moves scheduled questions into due bucket',
      dueList.some((item) => item.id === q1.id) &&
        dueList.some((item) => item.id === q2.id) &&
        dueSummary.due >= 2,
      `due=${dueSummary.due}`
    );

    // 8. Append-only correction: original verdict stays, effective flips, bucket replays.
    const attemptsBefore = await service.listAttempts(q2.id);
    const latestWrong = attemptsBefore.attempts[1];
    const earliestWrong = attemptsBefore.attempts[0];
    if (!latestWrong || !earliestWrong) throw new Error('expected two attempts on q2');
    const correction1 = await service.correctAttempt({
      attemptId: latestWrong.id,
      newCorrect: true,
      reason: '答案应为 B，首次判分误判'
    });
    check(
      'correction appends audit record without touching isCorrect',
      correction1.ok &&
        correction1.correction?.previousCorrect === false &&
        correction1.correction?.newCorrect === true &&
        correction1.question?.wrongCount === 1 &&
        correction1.question?.box === 1 &&
        correction1.question?.bucket === 'due',
      `box=${correction1.question?.box} wrong=${correction1.question?.wrongCount} bucket=${correction1.question?.bucket}`
    );
    const correction2 = await service.correctAttempt({
      attemptId: earliestWrong.id,
      newCorrect: true,
      reason: '同题第二次判分也误判'
    });
    const attemptsAfter = await service.listAttempts(q2.id);
    check(
      'second correction replays schedule into upcoming with box 2',
      correction2.ok &&
        attemptsAfter.attempts.length === 2 &&
        attemptsAfter.attempts.every((item) => item.isCorrect === false) &&
        attemptsAfter.attempts.every((item) => item.effectiveCorrect === true) &&
        attemptsAfter.corrections.length === 2 &&
        correction2.question?.wrongCount === 0 &&
        correction2.question?.box === 2 &&
        correction2.question?.intervalDays === 3 &&
        correction2.question?.bucket === 'upcoming' &&
        Math.abs((correction2.question?.easeFactor ?? 0) - 2.5) < 1e-9,
      JSON.stringify({
        attempts: attemptsAfter.attempts.map((item) => [item.isCorrect, item.effectiveCorrect]),
        corrections: attemptsAfter.corrections.length,
        box: correction2.question?.box,
        bucket: correction2.question?.bucket,
        interval: correction2.question?.intervalDays
      })
    );

    // 9. Confident correct progression reaches mastered and stays mastered.
    await service.submitAttempt({
      questionId: q1.id,
      paperId: paper.id,
      userAnswer: 'B',
      isCorrect: true,
      activeSeconds: 5,
      confidence: 'sure'
    });
    advance(3);
    await service.submitAttempt({
      questionId: q1.id,
      userAnswer: 'B',
      isCorrect: true,
      activeSeconds: 4,
      confidence: 'sure'
    });
    advance(7);
    const masteredAttempt = await service.submitAttempt({
      questionId: q1.id,
      userAnswer: 'B',
      isCorrect: true,
      activeSeconds: 3,
      confidence: 'sure'
    });
    check(
      'four confident correct answers reach mastered (box 4, interval 15)',
      masteredAttempt.ok &&
        masteredAttempt.question?.box === 4 &&
        masteredAttempt.question?.intervalDays === 15 &&
        masteredAttempt.question?.bucket === 'mastered',
      `box=${masteredAttempt.question?.box} interval=${masteredAttempt.question?.intervalDays} bucket=${masteredAttempt.question?.bucket}`
    );

    // 10. avoidRecentlyCorrect filters the just-mastered question out.
    const avoidPaper = await service.generatePaper({
      intensity: 'smart',
      count: 4,
      avoidRecentlyCorrect: true
    });
    check(
      'avoidRecentlyCorrect skips recently correct questions',
      avoidPaper.ok &&
        Boolean(avoidPaper.paper) &&
        !avoidPaper.paper?.questionIds.includes(q1.id) &&
        avoidPaper.paper?.questionIds.includes(q2.id) === true,
      `ids=${avoidPaper.paper?.questionIds.join(',') ?? 'none'}`
    );

    advance(30);
    const masteredList = await service.listQuestions({ search: '二叉树中序遍历' });
    check(
      'mastered bucket remains exclusive after nextReviewAt passes',
      masteredList.length === 1 && masteredList[0]?.bucket === 'mastered',
      `bucket=${masteredList[0]?.bucket ?? 'none'}`
    );

    // 11. Markdown export stays under <userData>/exports/papers (never a vault).
    const exportResult = await service.exportPaperMarkdown(paper.id);
    const expectedPath = path.join(userDataDir, 'exports', 'papers', `${paper.id}.md`);
    const exportedFile = fs.existsSync(expectedPath) ? fs.readFileSync(expectedPath, 'utf8') : '';
    check(
      'exportPaperMarkdown writes clean drill sheet with folded answers',
      exportResult.ok &&
        exportResult.path === expectedPath &&
        exportedFile.length > 0 &&
        exportedFile.includes('## 作答区') &&
        exportedFile.includes(frozenStem) &&
        !exportedFile.includes('（已修订）') &&
        exportedFile.includes('<details>') &&
        exportedFile.includes('**答案：**') &&
        exportedFile.includes('**解析：**') &&
        !exportResult.path?.includes(path.join('vault', 'notes')) &&
        !fs.existsSync(path.join(userDataDir, 'notes')),
      `path=${exportResult.path ?? 'none'} bytes=${exportedFile.length}`
    );

    const completed = await service.completePaper(paper.id);
    check(
      'completePaper marks paper completed',
      completed.ok &&
        completed.paper?.status === 'completed' &&
        Boolean(completed.paper?.completedAt),
      `status=${completed.paper?.status ?? 'none'}`
    );

    // 12. HTTP routes.
    const route = createPracticeRoutes(service);
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void Promise.resolve(route(req, res, url)).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unhandled' }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('unexpected server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const summaryRes = await fetch(`${baseUrl}/api/practice/summary`);
      const summaryBody = (await summaryRes.json()) as {
        ok?: boolean;
        summary?: { total?: number };
      };
      check(
        'GET /api/practice/summary',
        summaryRes.status === 200 &&
          summaryBody.ok === true &&
          (summaryBody.summary?.total ?? 0) >= 4,
        `status=${summaryRes.status}`
      );

      const createRes = await fetch(`${baseUrl}/api/practice/questions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subject: '计算机网络',
          type: 'single',
          stem: 'HTTP 默认端口是？',
          options: ['21', '80', '443', '8080'],
          answer: 'B'
        })
      });
      const createBody = (await createRes.json()) as {
        ok?: boolean;
        question?: { id?: string; subject?: string };
      };
      const httpQuestionId = createBody.question?.id ?? '';
      check(
        'POST /api/practice/questions',
        createRes.status === 200 && createBody.ok === true && httpQuestionId.startsWith('q_'),
        `status=${createRes.status}`
      );

      const listRes = await fetch(
        `${baseUrl}/api/practice/questions?subject=${encodeURIComponent('计算机网络')}&buckets=unpracticed`
      );
      const listBody = (await listRes.json()) as {
        ok?: boolean;
        questions?: Array<{ id?: string }>;
      };
      check(
        'GET /api/practice/questions filters by subject/bucket',
        listRes.status === 200 &&
          listBody.ok === true &&
          listBody.questions?.length === 1 &&
          listBody.questions?.[0]?.id === httpQuestionId,
        `status=${listRes.status}`
      );

      const paperRes = await fetch(`${baseUrl}/api/practice/papers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          intensity: 'smart',
          count: 1,
          subject: '计算机网络'
        })
      });
      const paperBody = (await paperRes.json()) as { ok?: boolean; paper?: { id?: string } };
      const httpPaperId = paperBody.paper?.id ?? '';
      check(
        'POST /api/practice/papers',
        paperRes.status === 200 && paperBody.ok === true && httpPaperId.startsWith('paper_'),
        `status=${paperRes.status}`
      );

      const attemptRes = await fetch(`${baseUrl}/api/practice/attempts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          questionId: httpQuestionId,
          paperId: httpPaperId,
          userAnswer: 'C',
          isCorrect: false,
          activeSeconds: 50
        })
      });
      const attemptBody = (await attemptRes.json()) as {
        ok?: boolean;
        attempt?: { id?: string; hesitant?: boolean };
      };
      const httpAttemptId = attemptBody.attempt?.id ?? '';
      check(
        'POST /api/practice/attempts auto-marks hesitation',
        attemptRes.status === 200 &&
          attemptBody.ok === true &&
          attemptBody.attempt?.hesitant === true &&
          httpAttemptId.startsWith('att_'),
        `status=${attemptRes.status}`
      );

      const correctionRes = await fetch(`${baseUrl}/api/practice/corrections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attemptId: httpAttemptId,
          newCorrect: true,
          reason: 'HTTP 默认端口是 80，误判'
        })
      });
      const correctionBody = (await correctionRes.json()) as { ok?: boolean };
      check(
        'POST /api/practice/corrections',
        correctionRes.status === 200 && correctionBody.ok === true,
        `status=${correctionRes.status}`
      );

      const exportRes = await fetch(`${baseUrl}/api/practice/papers/${httpPaperId}/export`, {
        method: 'POST'
      });
      const exportBody = (await exportRes.json()) as { ok?: boolean; path?: string };
      check(
        'POST /api/practice/papers/:id/export',
        exportRes.status === 200 &&
          exportBody.ok === true &&
          Boolean(exportBody.path && fs.existsSync(exportBody.path)),
        `status=${exportRes.status}`
      );

      const unauthUnknown = await fetch(`${baseUrl}/api/practice/nope`);
      check('unknown practice route returns 404', unauthUnknown.status === 404);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }

    // 13. IPC channel registration matches the preload bridge.
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const fakeIpcMain: PracticeIpcMain = {
      handle(channel, listener) {
        handlers.set(
          channel,
          listener as unknown as (event: unknown, ...args: unknown[]) => unknown
        );
      },
      removeHandler(channel) {
        handlers.delete(channel);
      }
    };
    const disposeIpc = registerPracticeIpc(fakeIpcMain, service);
    check(
      'registerPracticeIpc registers every preload channel',
      PRACTICE_IPC_CHANNELS.every((channel) => handlers.has(channel)),
      `registered=${handlers.size}`
    );
    const ipcSummary = (await handlers.get('practice:summary')?.({})) as { total?: number };
    const ipcPapers = (await handlers.get('practice:list-papers')?.({})) as unknown[];
    check(
      'IPC handlers return service results',
      typeof ipcSummary.total === 'number' && Array.isArray(ipcPapers),
      `total=${ipcSummary.total} papers=${ipcPapers.length}`
    );
    disposeIpc();
    check('IPC disposer removes handlers', handlers.size === 0);

    // 14. createPracticePlugin wires the microkernel context.
    const plugin = createPracticePlugin();
    const registeredRoutes: Array<{ pluginId: string; handler: unknown }> = [];
    const pluginLogs: string[] = [];
    const pluginCtx = {
      userDataDir,
      vaultRoot: path.join(root, 'vault'),
      store: { dbPath: path.join(storeDir, 'plugin-smoke.db') },
      routes: {
        registerRoute: (pluginId: string, handler: unknown) => {
          registeredRoutes.push({ pluginId, handler });
        }
      },
      log: (type: string) => pluginLogs.push(type)
    } as unknown as PluginKernelContext;
    await plugin.init(pluginCtx);
    const pluginSummary = await plugin.service.getSummary();
    const pluginV2 = plugin.v2.health();
    check(
      'createPracticePlugin configures service, V2 extension and HTTP routes',
      registeredRoutes.length === 1 &&
        registeredRoutes[0]?.pluginId === 'practice' &&
        typeof registeredRoutes[0]?.handler === 'function' &&
        pluginSummary.total === 0 &&
        pluginV2.ready === true &&
        pluginLogs.includes('practice-plugin-ready'),
      `routes=${registeredRoutes.length} logs=${pluginLogs.join(',')}`
    );
    plugin.dispose?.();

    // 15. Practice V2 remains an internal extension of the practice plugin.
    const replayProbe = (examDate: string | null): number =>
      replayStep(
        {
          box: 2,
          easeFactor: 2.5,
          intervalDays: 3,
          consecutiveWrong: 0,
          lastCorrect: true,
          lastHesitant: false
        },
        { isCorrect: true },
        new Date('2026-12-28T10:00:00+08:00'),
        examDate ? { examDate } : undefined
      ).intervalDays;
    check(
      'ReplayAttempt examDate compresses per-attempt schedules without changing legacy calls',
      replayProbe('2026-12-30') === 1 && replayProbe(null) === 7 && replayProbe('2027-06-30') === 7
    );
    const v2Service = new PracticeV2Service({
      dbPath: path.join(storeDir, 'plugin-smoke-v2.db'),
      userDataDir,
      now: () => new Date(clock.value)
    });
    const v2Health = v2Service.health();
    check(
      'PracticeV2Service initializes its sidecar schema on the shared database path',
      v2Health.ready && v2Health.dbPath.endsWith('plugin-smoke-v2.db')
    );
    v2Service.close();

    const summary = {
      dbPath,
      exportPath: exportResult.path,
      initialPaperId: paper.id,
      finalSummary: await service.getSummary()
    };
    return { checks, summary };
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const isDirectRun = typeof require !== 'undefined' && require.main === module;

if (isDirectRun) {
  void run()
    .then(({ checks, summary }) => {
      for (const entry of checks) {
        console.log(`[ok] ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
      }
      console.log(`PRACTICE_SMOKE_OK ${checks.length} checks`);
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((error: unknown) => {
      console.error('PRACTICE_SMOKE_FAILED', error instanceof Error ? error.stack : String(error));
      process.exitCode = 1;
    });
}

export { run };
