import type {
  AttemptRecord,
  AttemptReflectionV2,
  CorrectionRecord,
  DashboardV2,
  EvidenceResolutionV2,
  ExportSheetPreviewModelV2,
  ExportSheetPreviewV2,
  ExportSheetV2Result,
  PaperItemV2,
  PaperProgressItemV2,
  PaperProgressV2,
  PaperReviewV2,
  PracticeV2Page,
  PracticeV2Prefs,
  PracticeV2Result,
  QuestionDetailV2,
  QuestionListItemV2,
  QuestionRecord,
  SubmitAttemptV2Result
} from '../../../../shared/practiceV2';
import {
  PRACTICE_V2_DEFAULT_PREFS,
  PracticeV2ErrorCode,
  PRACTICE_V2_ERROR_RETRYABLE,
  practiceV2Success,
  type PracticeV2Error
} from '../../../../shared/practiceV2';
import type { PracticeV2Client } from './ports';

export const PRACTICE_V2_FIXTURE_NOW = '2026-12-28T02:00:00.000Z';

export const practiceV2FixturePrefs: PracticeV2Prefs = { ...PRACTICE_V2_DEFAULT_PREFS };

export const practiceV2FixtureQuestionPending: QuestionRecord = {
  id: 'q_fixture_pending',
  subject: '概率论',
  module: '随机变量',
  chapter: '条件概率',
  topic: '贝叶斯公式',
  type: 'single',
  stem: '已知先验概率与条件概率，计算后验概率应使用哪个公式？',
  options: ['全概率公式', '贝叶斯公式', '切比雪夫不等式', '大数定律'],
  answer: 'B',
  analysis: '由条件概率定义与全概率分解可得贝叶斯公式。',
  imageRelPath: null,
  imageUrl: null,
  sourceAnchor: {
    kind: 'vault_note',
    refId: 'notes/probability/bayes.md',
    label: '条件概率笔记',
    page: 3
  },
  bucket: 'upcoming',
  box: 1,
  easeFactor: 2.5,
  intervalDays: 3,
  nextReviewAt: '2026-12-30T02:00:00.000Z',
  attemptCount: 2,
  wrongCount: 1,
  lastAttemptAt: '2026-12-27T02:00:00.000Z',
  revision: 2,
  createdAt: '2026-12-20T02:00:00.000Z',
  updatedAt: '2026-12-24T02:00:00.000Z'
};

export const practiceV2FixtureQuestionSkipped: QuestionRecord = {
  id: 'q_fixture_skipped',
  subject: '数据库系统',
  module: '事务',
  chapter: '隔离级别',
  topic: '可重复读',
  type: 'essay',
  stem: '说明可重复读隔离级别如何避免不可重复读，并指出可能的幻读场景。',
  options: [],
  answer: '通过事务内一致性读视图避免不可重复读；范围查询仍可能遇到幻读。',
  analysis: '需要区分当前读与快照读。',
  imageRelPath: null,
  imageUrl: null,
  sourceAnchor: {
    kind: 'pdf_excerpt',
    refId: 'excerpt_tx_01',
    label: '数据库事务讲义',
    page: 18
  },
  bucket: 'due',
  box: 0,
  easeFactor: 2.3,
  intervalDays: 1,
  nextReviewAt: '2026-12-28T01:00:00.000Z',
  attemptCount: 1,
  wrongCount: 1,
  lastAttemptAt: '2026-12-27T01:00:00.000Z',
  revision: 1,
  createdAt: '2026-12-21T02:00:00.000Z',
  updatedAt: '2026-12-27T01:00:00.000Z'
};

export const practiceV2FixtureQuestionAnswered: QuestionRecord = {
  id: 'q_fixture_answered',
  subject: '算法基础',
  module: '图',
  chapter: '最短路',
  topic: '松弛操作',
  type: 'blank',
  stem: 'Dijkstra 算法每次从未确定顶点中选择 ______ 最小的顶点。',
  options: [],
  answer: '当前距离估计',
  analysis: '贪心选择当前距离最小的未确定顶点并松弛相邻边。',
  imageRelPath: null,
  imageUrl: null,
  sourceAnchor: {
    kind: 'video_card',
    refId: 'card_fixture_shortest_path',
    label: '最短路例题',
    url: 'https://example.invalid/lesson/42?t=120',
    seconds: 120
  },
  bucket: 'upcoming',
  box: 2,
  easeFactor: 2.5,
  intervalDays: 3,
  nextReviewAt: '2026-12-30T02:00:00.000Z',
  attemptCount: 3,
  wrongCount: 1,
  lastAttemptAt: '2026-12-28T01:50:00.000Z',
  revision: 1,
  createdAt: '2026-12-18T02:00:00.000Z',
  updatedAt: '2026-12-28T01:50:00.000Z'
};

export const practiceV2FixtureQuestionArchived: QuestionRecord = {
  id: 'q_fixture_archived',
  subject: '英语语法',
  module: '从句',
  chapter: '定语从句',
  topic: '关系代词',
  type: 'single',
  stem: '在非限制性定语从句中指代整个主句时，通常使用哪个关系代词？',
  options: ['that', 'which', 'who', 'whom'],
  answer: 'B',
  analysis: '非限制性定语从句指代整句时通常用 which。',
  imageRelPath: null,
  imageUrl: null,
  sourceAnchor: { kind: 'manual', label: '课堂记录' },
  bucket: 'unpracticed',
  box: 0,
  easeFactor: 2.5,
  intervalDays: 0,
  nextReviewAt: null,
  attemptCount: 0,
  wrongCount: 0,
  lastAttemptAt: null,
  revision: 1,
  createdAt: '2026-12-19T02:00:00.000Z',
  updatedAt: '2026-12-19T02:00:00.000Z'
};

export const practiceV2FixtureQuestionDeleted: QuestionRecord = {
  id: 'q_fixture_deleted',
  subject: '概率论',
  module: '数字特征',
  chapter: '方差',
  topic: '独立性',
  type: 'single',
  stem: '独立随机变量之和的方差等于什么？',
  options: ['各方差之和', '各方差之差', '协方差的两倍', '零'],
  answer: 'A',
  analysis: '独立条件下协方差为零，因此方差可加。',
  imageRelPath: 'assets/practice-v2/asset_fixture.png',
  imageUrl: 'studydesk-asset://vault/assets/practice-v2/asset_fixture.png',
  sourceAnchor: {
    kind: 'pdf_excerpt',
    refId: 'excerpt_probability_09',
    label: '概率论摘录',
    page: 9
  },
  bucket: 'mastered',
  box: 4,
  easeFactor: 2.5,
  intervalDays: 15,
  nextReviewAt: '2027-01-10T02:00:00.000Z',
  attemptCount: 1,
  wrongCount: 0,
  lastAttemptAt: '2026-12-26T02:00:00.000Z',
  revision: 1,
  createdAt: '2026-12-17T02:00:00.000Z',
  updatedAt: '2026-12-26T02:00:00.000Z'
};

export const practiceV2FixtureAttempt: AttemptRecord = {
  id: 'att_fixture_1',
  questionId: practiceV2FixtureQuestionAnswered.id,
  paperId: 'paper_fixture_active',
  userAnswer: '当前距离估计',
  isCorrect: true,
  effectiveCorrect: true,
  activeSeconds: 52,
  hesitant: true,
  confidence: 'hesitant',
  userNote: '确认贪心选择条件',
  agentNote: '',
  createdAt: '2026-12-28T01:50:00.000Z'
};

export const practiceV2FixtureReflection: AttemptReflectionV2 = {
  attemptId: practiceV2FixtureAttempt.id,
  questionId: practiceV2FixtureQuestionAnswered.id,
  paperId: 'paper_fixture_active',
  examCutoffIso: '2027-01-08T15:59:59.999Z',
  recallGrade: 3,
  rootCauses: ['concept_confusion'],
  processTags: ['auto_hesitated'],
  autoHesitated: true,
  userDismissedHesitation: false,
  manualHesitant: false,
  scratchpadText: '比较所有未确定顶点的距离',
  reflectionNote: '下次先写出松弛条件再代入数值。',
  createdAt: '2026-12-28T01:50:00.000Z',
  updatedAt: '2026-12-28T01:50:00.000Z',
  effectiveHesitant: true
};

export const practiceV2FixtureCorrection: CorrectionRecord = {
  id: 'cor_fixture_1',
  attemptId: practiceV2FixtureAttempt.id,
  questionId: practiceV2FixtureQuestionAnswered.id,
  previousCorrect: false,
  newCorrect: true,
  reason: '复核确认表达与标准答案等价',
  createdAt: '2026-12-28T01:52:00.000Z'
};

export const practiceV2FixtureActivePaper = {
  id: 'paper_fixture_active',
  title: '今日复练 2026-12-28',
  intensity: 'smart' as const,
  status: 'active' as const,
  questionIds: [
    practiceV2FixtureQuestionAnswered.id,
    practiceV2FixtureQuestionPending.id,
    practiceV2FixtureQuestionSkipped.id,
    practiceV2FixtureQuestionDeleted.id
  ],
  frozenQuestions: [
    practiceV2FixtureQuestionAnswered,
    practiceV2FixtureQuestionPending,
    practiceV2FixtureQuestionSkipped,
    practiceV2FixtureQuestionDeleted
  ],
  hesitateThresholdSeconds: 45,
  createdAt: '2026-12-28T01:40:00.000Z',
  completedAt: null
};

export const practiceV2FixtureLegacyPaper = {
  id: 'paper_fixture_legacy',
  title: '旧版对照卷',
  intensity: 'light' as const,
  status: 'active' as const,
  questionIds: [practiceV2FixtureQuestionAnswered.id, practiceV2FixtureQuestionPending.id],
  frozenQuestions: [practiceV2FixtureQuestionAnswered, practiceV2FixtureQuestionPending],
  hesitateThresholdSeconds: 45,
  createdAt: '2026-12-22T02:00:00.000Z',
  completedAt: null
};

export const practiceV2FixturePaperMeta = {
  paperId: practiceV2FixtureActivePaper.id,
  sessionMode: 'daily' as const,
  examDate: '2027-01-09',
  examTimezoneOffsetMinutes: 480,
  examCutoffIso: '2027-01-08T15:59:59.999Z',
  thresholdSeconds: 45 as const,
  currentIndex: 1,
  version: 4,
  statusDetail: 'in_progress' as const,
  updatedAt: '2026-12-28T01:50:00.000Z'
};

export const practiceV2FixturePaperItems: PaperItemV2[] = [
  {
    paperId: practiceV2FixtureActivePaper.id,
    questionId: practiceV2FixtureQuestionAnswered.id,
    orderIndex: 0,
    status: 'answered',
    attemptId: practiceV2FixtureAttempt.id,
    draftAnswer: '当前距离估计',
    draftScratchpad: '比较所有未确定顶点的距离',
    draftStage: 'revealed',
    elapsedMs: 52000,
    version: 3,
    updatedAt: '2026-12-28T01:50:00.000Z'
  },
  {
    paperId: practiceV2FixtureActivePaper.id,
    questionId: practiceV2FixtureQuestionPending.id,
    orderIndex: 1,
    status: 'pending',
    attemptId: null,
    draftAnswer: '',
    draftScratchpad: '',
    draftStage: 'prompt',
    elapsedMs: 0,
    version: 1,
    updatedAt: '2026-12-28T01:40:00.000Z'
  },
  {
    paperId: practiceV2FixtureActivePaper.id,
    questionId: practiceV2FixtureQuestionSkipped.id,
    orderIndex: 2,
    status: 'skipped',
    attemptId: null,
    draftAnswer: '',
    draftScratchpad: '',
    draftStage: 'prompt',
    elapsedMs: 17000,
    version: 2,
    updatedAt: '2026-12-28T01:48:00.000Z'
  },
  {
    paperId: practiceV2FixtureActivePaper.id,
    questionId: practiceV2FixtureQuestionDeleted.id,
    orderIndex: 3,
    status: 'unavailable',
    attemptId: null,
    draftAnswer: '',
    draftScratchpad: '',
    draftStage: 'prompt',
    elapsedMs: 0,
    version: 2,
    updatedAt: '2026-12-28T01:49:00.000Z'
  }
];

function buildProgressItem(
  item: PaperItemV2,
  question: QuestionRecord,
  reflection: AttemptReflectionV2 | null,
  questionAvailable: boolean
): PaperProgressItemV2 {
  return {
    ...item,
    question,
    reflection,
    questionAvailable
  };
}

const fixtureProgressItems: PaperProgressItemV2[] = [
  buildProgressItem(
    practiceV2FixturePaperItems[0] as PaperItemV2,
    practiceV2FixtureQuestionAnswered,
    practiceV2FixtureReflection,
    true
  ),
  buildProgressItem(
    practiceV2FixturePaperItems[1] as PaperItemV2,
    practiceV2FixtureQuestionPending,
    null,
    true
  ),
  buildProgressItem(
    practiceV2FixturePaperItems[2] as PaperItemV2,
    practiceV2FixtureQuestionSkipped,
    null,
    true
  ),
  buildProgressItem(
    practiceV2FixturePaperItems[3] as PaperItemV2,
    practiceV2FixtureQuestionDeleted,
    null,
    false
  )
];

export const practiceV2FixturePaperProgress: PaperProgressV2 = {
  paper: practiceV2FixtureActivePaper,
  meta: practiceV2FixturePaperMeta,
  items: fixtureProgressItems,
  answeredCount: 1,
  skippedCount: 1,
  pendingCount: 1,
  unavailableCount: 1,
  nextQuestionId: practiceV2FixtureQuestionPending.id,
  completed: false,
  isLegacy: false
};

export const practiceV2FixtureLegacyPaperProgress: PaperProgressV2 = {
  paper: practiceV2FixtureLegacyPaper,
  meta: {
    paperId: practiceV2FixtureLegacyPaper.id,
    sessionMode: 'daily',
    examDate: null,
    examCutoffIso: null,
    thresholdSeconds: 45,
    currentIndex: 1,
    version: 1,
    statusDetail: 'in_progress',
    updatedAt: practiceV2FixtureLegacyPaper.createdAt
  },
  items: [
    {
      ...(practiceV2FixturePaperItems[0] as PaperItemV2),
      paperId: practiceV2FixtureLegacyPaper.id,
      question: practiceV2FixtureQuestionAnswered,
      reflection: null,
      questionAvailable: true
    },
    {
      ...(practiceV2FixturePaperItems[1] as PaperItemV2),
      paperId: practiceV2FixtureLegacyPaper.id,
      question: practiceV2FixtureQuestionPending,
      reflection: null,
      questionAvailable: true
    }
  ],
  answeredCount: 1,
  skippedCount: 0,
  pendingCount: 1,
  unavailableCount: 0,
  nextQuestionId: practiceV2FixtureQuestionPending.id,
  completed: false,
  isLegacy: true
};

export const practiceV2FixtureEvidenceReady: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionPending.id,
  paperId: null,
  status: 'ready',
  source: 'v2',
  evidenceRevision: 1,
  target: {
    kind: 'vault_note',
    relPath: 'notes/probability/bayes.md',
    heading: '条件概率',
    label: '条件概率笔记'
  },
  displayLabel: '条件概率笔记',
  displayDetail: '标题：条件概率',
  safeUrl: null,
  reason: null,
  resolveToken: 'ev_fixture_ready_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

export const practiceV2FixtureEvidencePartial: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionAnswered.id,
  paperId: practiceV2FixtureActivePaper.id,
  status: 'partial',
  source: 'v2',
  evidenceRevision: 1,
  target: {
    kind: 'video_card',
    refId: 'card_fixture_shortest_path',
    label: '最短路例题',
    url: 'https://example.invalid/lesson/42?t=120'
  },
  displayLabel: '最短路例题',
  displayDetail: '仅定位到课程',
  safeUrl: 'https://example.invalid/lesson/42?t=120',
  reason: 'missing-time',
  resolveToken: 'ev_fixture_partial_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

export const practiceV2FixtureEvidenceMissing: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionSkipped.id,
  paperId: null,
  status: 'missing',
  source: 'v2',
  evidenceRevision: 2,
  target: null,
  displayLabel: '来源已移除',
  displayDetail: '未关联可用来源',
  safeUrl: null,
  reason: 'removed',
  resolveToken: 'ev_fixture_missing_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

export const practiceV2FixtureEvidenceInvalid: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionArchived.id,
  paperId: null,
  status: 'invalid',
  source: 'legacy',
  evidenceRevision: 0,
  target: null,
  displayLabel: '来源无效',
  displayDetail: '需要重新关联',
  safeUrl: null,
  reason: 'unsafe-locator',
  resolveToken: 'ev_fixture_invalid_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

const answeredEvidence: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionAnswered.id,
  paperId: practiceV2FixtureActivePaper.id,
  status: 'ready',
  source: 'legacy',
  evidenceRevision: 0,
  target: {
    kind: 'video_card',
    refId: 'card_fixture_shortest_path',
    label: '最短路例题',
    url: 'https://example.invalid/lesson/42?t=120',
    seconds: 120
  },
  displayLabel: '最短路例题',
  displayDetail: '02:00',
  safeUrl: 'https://example.invalid/lesson/42?t=120',
  reason: null,
  resolveToken: 'ev_fixture_answered_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

const pendingEvidence: EvidenceResolutionV2 = {
  ...practiceV2FixtureEvidenceReady,
  paperId: practiceV2FixtureActivePaper.id
};

const skippedEvidence: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionSkipped.id,
  paperId: practiceV2FixtureActivePaper.id,
  status: 'ready',
  source: 'legacy',
  evidenceRevision: 0,
  target: {
    kind: 'pdf_excerpt',
    refId: 'excerpt_tx_01',
    label: '数据库事务讲义',
    page: 18
  },
  displayLabel: '数据库事务讲义',
  displayDetail: 'P.18',
  safeUrl: null,
  reason: null,
  resolveToken: 'ev_fixture_skipped_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

const deletedEvidence: EvidenceResolutionV2 = {
  questionId: practiceV2FixtureQuestionDeleted.id,
  paperId: practiceV2FixtureActivePaper.id,
  status: 'partial',
  source: 'legacy',
  evidenceRevision: 0,
  target: {
    kind: 'pdf_excerpt',
    refId: 'excerpt_probability_09',
    label: '概率论摘录',
    page: 9
  },
  displayLabel: '概率论摘录',
  displayDetail: 'P.9',
  safeUrl: null,
  reason: 'question-deleted',
  resolveToken: 'ev_fixture_deleted_0000000000000000000000000001',
  checkedAt: PRACTICE_V2_FIXTURE_NOW
};

export const practiceV2FixturePaperReview: PaperReviewV2 = {
  paper: practiceV2FixtureActivePaper,
  meta: practiceV2FixturePaperMeta,
  items: [
    {
      ...(fixtureProgressItems[0] as PaperProgressItemV2),
      attempts: [practiceV2FixtureAttempt],
      questionAttempts: [practiceV2FixtureAttempt],
      corrections: [practiceV2FixtureCorrection],
      timeline: [
        {
          attempt: practiceV2FixtureAttempt,
          reflection: practiceV2FixtureReflection,
          corrections: [practiceV2FixtureCorrection]
        }
      ],
      evidence: answeredEvidence
    },
    {
      ...(fixtureProgressItems[1] as PaperProgressItemV2),
      attempts: [],
      questionAttempts: [],
      corrections: [],
      timeline: [],
      evidence: pendingEvidence
    },
    {
      ...(fixtureProgressItems[2] as PaperProgressItemV2),
      attempts: [],
      questionAttempts: [],
      corrections: [],
      timeline: [],
      evidence: skippedEvidence
    },
    {
      ...(fixtureProgressItems[3] as PaperProgressItemV2),
      attempts: [],
      questionAttempts: [],
      corrections: [],
      timeline: [],
      evidence: deletedEvidence
    }
  ],
  answeredCount: 1,
  correctCount: 1,
  wrongCount: 0,
  totalElapsedMs: 52000,
  hesitantCount: 1,
  gradeDistribution: { 1: 0, 2: 0, 3: 1, 4: 0 },
  primaryRootCause: 'concept_confusion',
  retryQuestionIds: [practiceV2FixtureQuestionAnswered.id],
  completed: false,
  isLegacy: false
};

export const practiceV2FixtureDashboard: DashboardV2 = {
  daily: {
    due: 4,
    recentHesitant: 2,
    unpracticed: 3,
    suggestedCount: 2,
    suggestedQuestionIds: [practiceV2FixtureQuestionSkipped.id, practiceV2FixtureQuestionPending.id]
  },
  activePapers: [
    {
      paperId: practiceV2FixtureActivePaper.id,
      title: practiceV2FixtureActivePaper.title,
      mode: 'daily',
      answeredCount: 1,
      totalCount: 4,
      currentIndex: 1,
      nextQuestionId: practiceV2FixtureQuestionPending.id,
      updatedAt: practiceV2FixturePaperMeta.updatedAt,
      statusDetail: 'in_progress'
    }
  ],
  weakPoints: {
    hesitant: 2,
    rootCauses: {
      concept_confusion: 3,
      approach_blocked: 2,
      misread: 1,
      calculation: 1,
      memory_fade: 2
    },
    unpracticed: 3
  },
  recent: {
    attempts: 8,
    judged: 7,
    correct: 5,
    stableRate: 0.7143,
    primaryRootCause: 'concept_confusion'
  },
  prefs: practiceV2FixturePrefs
};

export const practiceV2FixtureNoteOne = {
  id: 'qnote_fixture_1',
  questionId: practiceV2FixtureQuestionPending.id,
  attemptId: null,
  note: '先写全概率公式，再代入条件概率。',
  createdAt: '2026-12-28T01:10:00.000Z'
};

export const practiceV2FixtureNoteTwo = {
  id: 'qnote_fixture_2',
  questionId: practiceV2FixtureQuestionPending.id,
  attemptId: practiceV2FixtureAttempt.id,
  note: '区分事件划分与互斥事件。',
  createdAt: '2026-12-28T01:55:00.000Z'
};

export const practiceV2FixtureQuestionDetail: QuestionDetailV2 = {
  question: practiceV2FixtureQuestionPending,
  meta: {
    questionId: practiceV2FixtureQuestionPending.id,
    archivedAt: null,
    initialRootCause: 'concept_confusion',
    evidence: practiceV2FixtureEvidenceReady.target,
    evidenceRevision: 1,
    updatedAt: practiceV2FixtureQuestionPending.updatedAt
  },
  evidence: practiceV2FixtureEvidenceReady,
  attempts: [],
  corrections: [],
  reflections: [],
  notes: [practiceV2FixtureNoteOne, practiceV2FixtureNoteTwo],
  revisions: [
    {
      id: 'rev_fixture_1',
      questionId: practiceV2FixtureQuestionPending.id,
      revision: 1,
      changedFields: ['created'],
      snapshot: practiceV2FixtureQuestionPending,
      createdAt: practiceV2FixtureQuestionPending.createdAt
    },
    {
      id: 'rev_fixture_2',
      questionId: practiceV2FixtureQuestionPending.id,
      revision: 2,
      changedFields: ['stem', 'answer'],
      snapshot: practiceV2FixtureQuestionPending,
      createdAt: practiceV2FixtureQuestionPending.updatedAt
    }
  ],
  timeline: []
};

export const practiceV2FixtureQuestionPage: PracticeV2Page<QuestionListItemV2> = {
  items: [
    {
      question: practiceV2FixtureQuestionPending,
      archivedAt: null,
      initialRootCause: 'concept_confusion',
      latestRootCauses: ['concept_confusion'],
      effectiveRootCauses: ['concept_confusion'],
      hesitantCount: 1,
      evidence: practiceV2FixtureEvidenceReady.target,
      evidenceKind: 'vault_note',
      evidenceRevision: 1,
      noteCount: 2
    },
    {
      question: practiceV2FixtureQuestionSkipped,
      archivedAt: null,
      initialRootCause: null,
      latestRootCauses: ['memory_fade'],
      effectiveRootCauses: ['memory_fade'],
      hesitantCount: 0,
      evidence: null,
      evidenceKind: 'pdf_excerpt',
      evidenceRevision: 0,
      noteCount: 0
    }
  ],
  total: 2,
  limit: 100,
  offset: 0
};

export const practiceV2FixtureExportPreviewModelBlank: ExportSheetPreviewModelV2 = {
  title: '空白复练纸',
  template: 'blank',
  whitespace: 'medium',
  includeSourceFootnotes: false,
  includeRootCauses: false,
  includeReflections: false,
  createdAt: PRACTICE_V2_FIXTURE_NOW,
  questions: [
    {
      number: 1,
      type: 'single',
      stem: '已知先验概率与条件概率，计算后验概率应使用哪个公式？',
      options: ['全概率公式', '贝叶斯公式', '切比雪夫不等式', '大数定律'],
      answer: null,
      analysis: null,
      sourceFootnote: null,
      rootCauses: [],
      attemptLines: [],
      reflectionLines: [],
      promptImageCount: 0,
      answerImageCount: 0
    },
    {
      number: 2,
      type: 'blank',
      stem: 'Cache 命中率提升依赖程序的 ______ 原理。',
      options: [],
      answer: null,
      analysis: null,
      sourceFootnote: null,
      rootCauses: [],
      attemptLines: [],
      reflectionLines: [],
      promptImageCount: 0,
      answerImageCount: 0
    }
  ]
};

export const practiceV2FixtureExportPreviewBlank: ExportSheetPreviewV2 = {
  snapshotId: 'fixture-snapshot-blank-001',
  template: 'blank',
  title: '空白复练纸',
  questionCount: 2,
  assetCount: 0,
  totalAssetBytes: 0,
  markdown: '# 空白复练纸\n\n1. 已知先验概率与条件概率，计算后验概率应使用哪个公式？\n',
  printHtml:
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>空白复练纸</title></head><body><h1>空白复练纸</h1></body></html>',
  warnings: [],
  previewModel: practiceV2FixtureExportPreviewModelBlank
};

export const practiceV2FixtureExportPreviewSplit: ExportSheetPreviewV2 = {
  snapshotId: 'fixture-snapshot-split-001',
  template: 'split',
  title: '题干与答案分页练习纸',
  questionCount: 2,
  assetCount: 0,
  totalAssetBytes: 0,
  markdown: '# 题干与答案分页练习纸\n',
  printHtml: '<!doctype html><html><body><h1>题干与答案分页练习纸</h1></body></html>',
  warnings: [],
  previewModel: {
    title: '题干与答案分页练习纸',
    template: 'split',
    whitespace: 'medium',
    includeSourceFootnotes: true,
    includeRootCauses: false,
    includeReflections: false,
    createdAt: PRACTICE_V2_FIXTURE_NOW,
    questions: [
      {
        number: 1,
        type: 'single',
        stem: '已知先验概率与条件概率，计算后验概率应使用哪个公式？',
        options: ['全概率公式', '贝叶斯公式', '切比雪夫不等式', '大数定律'],
        answer: '贝叶斯公式',
        analysis: '由条件概率定义与全概率分解可得贝叶斯公式。',
        sourceFootnote: '预习笔记 · 概率论第 2 节',
        rootCauses: [],
        attemptLines: [],
        reflectionLines: [],
        promptImageCount: 0,
        answerImageCount: 0
      },
      {
        number: 2,
        type: 'blank',
        stem: 'Cache 命中率提升依赖程序的 ______ 原理。',
        options: [],
        answer: '局部性',
        analysis: '时间局部性与空间局部性。',
        sourceFootnote: '预习笔记 · 存储系统',
        rootCauses: [],
        attemptLines: [],
        reflectionLines: [],
        promptImageCount: 0,
        answerImageCount: 0
      }
    ]
  }
};

export const practiceV2FixtureExportPreviewReview: ExportSheetPreviewV2 = {
  snapshotId: 'fixture-snapshot-review-001',
  template: 'review',
  title: '完整错题复盘册',
  questionCount: 1,
  assetCount: 0,
  totalAssetBytes: 0,
  markdown: '# 完整错题复盘册\n',
  printHtml: '<!doctype html><html><body><h1>完整错题复盘册</h1></body></html>',
  warnings: [],
  previewModel: {
    title: '完整错题复盘册',
    template: 'review',
    whitespace: 'medium',
    includeSourceFootnotes: true,
    includeRootCauses: true,
    includeReflections: true,
    createdAt: PRACTICE_V2_FIXTURE_NOW,
    questions: [
      {
        number: 1,
        type: 'single',
        stem: '已知先验概率与条件概率，计算后验概率应使用哪个公式？',
        options: ['全概率公式', '贝叶斯公式', '切比雪夫不等式', '大数定律'],
        answer: '贝叶斯公式',
        analysis: '由条件概率定义与全概率分解可得贝叶斯公式。',
        sourceFootnote: '预习笔记 · 概率论第 2 节',
        rootCauses: ['concept_confusion'],
        attemptLines: ['2026-12-28 10:00 · 原判错误 · 当前正确 · 自评 2/4 · 00:45'],
        reflectionLines: ['错因：概念混淆', '复盘：先写出条件概率定义再套公式。'],
        promptImageCount: 0,
        answerImageCount: 0
      }
    ]
  }
};

export const practiceV2FixtureSubmitResult: SubmitAttemptV2Result = {
  attemptId: practiceV2FixtureAttempt.id,
  paperId: practiceV2FixtureActivePaper.id,
  questionId: practiceV2FixtureQuestionAnswered.id,
  userAnswer: practiceV2FixtureAttempt.userAnswer,
  createdAt: practiceV2FixtureAttempt.createdAt,
  originalCorrect: true,
  effectiveCorrect: true,
  recallGrade: 3,
  effectiveHesitant: true,
  autoHesitated: true,
  userDismissedHesitation: false,
  manualHesitant: false,
  thresholdSeconds: 45,
  confidence: 'hesitant',
  processTags: ['auto_hesitated'],
  rootCauses: ['concept_confusion'],
  itemVersion: 3,
  paperVersion: 4,
  nextQuestionId: practiceV2FixtureQuestionPending.id,
  completed: false,
  reflection: practiceV2FixtureReflection
};

export const practiceV2FixtureSubmitFailure: PracticeV2Result<never> = {
  ok: false,
  error: {
    code: 'STALE_VERSION',
    message: '本页进度已更新，请重新载入后继续。',
    retryable: true
  }
};

export const practiceV2FixtureNote = practiceV2FixtureNoteTwo;

export const practiceV2FixtureStagedImage = {
  uploadId: 'upload_fixture_00000000000000000000000000000000',
  mimeType: 'image/png' as const,
  sourceMimeType: 'image/png' as const,
  width: 320,
  height: 180,
  bytes: 1234,
  sha256: 'a'.repeat(64),
  expiresAt: '2026-12-28T02:30:00.000Z'
};

export const practiceV2FixtureAsset = {
  assetId: 'asset_fixture_00000000000000000000000000000000',
  questionId: practiceV2FixtureQuestionPending.id,
  slot: 'stem' as const,
  relPath: 'assets/practice-v2/asset_fixture_00000000000000000000000000000000.png',
  mimeType: 'image/png' as const,
  width: 320,
  height: 180,
  bytes: 1234,
  sha256: 'a'.repeat(64),
  createdAt: PRACTICE_V2_FIXTURE_NOW
};

export const practiceV2FixtureExportResult: ExportSheetV2Result = {
  ...practiceV2FixtureExportPreviewBlank,
  exportId: 'exp_fixture_001',
  format: 'markdown',
  directoryPath: '/tmp/studydesk-fixture-exports/exp_fixture_001',
  markdownPath: '/tmp/studydesk-fixture-exports/exp_fixture_001/sheet.md',
  htmlPath: null,
  pdfPath: null,
  files: ['sheet.md']
};

export const practiceV2FixtureErrors: Readonly<Record<PracticeV2ErrorCode, PracticeV2Error>> = {
  STALE_VERSION: {
    code: 'STALE_VERSION',
    message: '进度版本已更新',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.STALE_VERSION
  },
  ALREADY_ANSWERED: {
    code: 'ALREADY_ANSWERED',
    message: '本题已提交',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.ALREADY_ANSWERED
  },
  PAPER_COMPLETED: {
    code: 'PAPER_COMPLETED',
    message: '本卷已完成',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.PAPER_COMPLETED
  },
  QUESTION_UNAVAILABLE: {
    code: 'QUESTION_UNAVAILABLE',
    message: '题目不可用',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.QUESTION_UNAVAILABLE
  },
  EVIDENCE_CHANGED: {
    code: 'EVIDENCE_CHANGED',
    message: '来源已变化',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.EVIDENCE_CHANGED
  },
  UNSAFE_ASSET: {
    code: 'UNSAFE_ASSET',
    message: '图片不安全',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.UNSAFE_ASSET
  },
  LIMIT_EXCEEDED: {
    code: 'LIMIT_EXCEEDED',
    message: '超过限制',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.LIMIT_EXCEEDED
  },
  NOT_READY: {
    code: 'NOT_READY',
    message: '尚未就绪',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.NOT_READY
  },
  INVALID_INPUT: {
    code: 'INVALID_INPUT',
    message: '输入无效',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.INVALID_INPUT
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    message: '未找到',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.NOT_FOUND
  },
  CONFLICT: {
    code: 'CONFLICT',
    message: '请求冲突',
    retryable: PRACTICE_V2_ERROR_RETRYABLE.CONFLICT
  }
};

export function createPracticeV2FixtureClient(
  overrides: Partial<PracticeV2Client> = {}
): PracticeV2Client {
  const firstItem = practiceV2FixturePaperItems[0] as PaperItemV2;
  const secondItem = practiceV2FixturePaperItems[1] as PaperItemV2;
  const baseItemUpdate = (item: PaperItemV2) => ({
    item,
    currentIndex: 1,
    paperVersion: practiceV2FixturePaperMeta.version + 1
  });
  const defaults: PracticeV2Client = {
    transport: 'mock',
    getDashboardV2: async () => practiceV2Success(practiceV2FixtureDashboard),
    startSessionV2: async () => practiceV2Success(practiceV2FixturePaperProgress),
    getPaperProgressV2: async () => practiceV2Success(practiceV2FixturePaperProgress),
    getPaperReviewV2: async () => practiceV2Success(practiceV2FixturePaperReview),
    saveItemProgressV2: async () => practiceV2Success(baseItemUpdate(firstItem)),
    skipItemV2: async () => practiceV2Success(baseItemUpdate(secondItem)),
    finishPaperV2: async () =>
      practiceV2Success({
        ...practiceV2FixturePaperProgress,
        completed: true,
        meta: { ...practiceV2FixturePaperMeta, statusDetail: 'completed' },
        paper: {
          ...practiceV2FixtureActivePaper,
          status: 'completed',
          completedAt: PRACTICE_V2_FIXTURE_NOW
        }
      }),
    submitAttemptV2: async () => practiceV2Success(practiceV2FixtureSubmitResult),
    correctAttemptV2: async () =>
      practiceV2Success({
        correction: practiceV2FixtureCorrection,
        question: practiceV2FixtureQuestionAnswered,
        reflection: practiceV2FixtureReflection
      }),
    listQuestionsV2: async () => practiceV2Success(practiceV2FixtureQuestionPage),
    getQuestionDetailV2: async () => practiceV2Success(practiceV2FixtureQuestionDetail),
    createQuestionV2: async () =>
      practiceV2Success({
        question: practiceV2FixtureQuestionPending,
        meta: practiceV2FixtureQuestionDetail.meta
      }),
    updateQuestionV2: async () =>
      practiceV2Success({
        question: practiceV2FixtureQuestionPending,
        meta: practiceV2FixtureQuestionDetail.meta
      }),
    appendQuestionNoteV2: async () => practiceV2Success(practiceV2FixtureNote),
    archiveQuestionV2: async (input) =>
      practiceV2Success({
        questionId: input.questionId,
        archived: input.archived,
        archivedAt: input.archived ? PRACTICE_V2_FIXTURE_NOW : null,
        updatedPaperItems: 0
      }),
    getPrefsV2: async () => practiceV2Success(practiceV2FixturePrefs),
    setPrefsV2: async (input) => practiceV2Success({ ...practiceV2FixturePrefs, ...input }),
    resolveEvidenceV2: async () => practiceV2Success(practiceV2FixtureEvidenceReady),
    stagePrivateImageV2: async () => practiceV2Success(practiceV2FixtureStagedImage),
    commitPrivateImageV2: async () => practiceV2Success(practiceV2FixtureAsset),
    previewSheetV2: async () => practiceV2Success(practiceV2FixtureExportPreviewBlank),
    exportSheetV2: async () => practiceV2Success(practiceV2FixtureExportResult)
  };
  return { ...defaults, ...overrides };
}

export function clonePracticeV2Fixture<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export const practiceV2FixtureErrorCodeList = Object.values(PracticeV2ErrorCode);
