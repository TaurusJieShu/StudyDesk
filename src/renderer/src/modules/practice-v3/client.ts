import {
  PRACTICE_V3_DEFAULT_PREFERENCES,
  PRACTICE_V3_DEFAULT_TAGS,
  PRACTICE_V3_IMAGE_MAX_BYTES,
  PRACTICE_V3_MAX_ANSWER_IMAGES,
  PRACTICE_V3_MAX_CONTEXT_QUESTIONS,
  PRACTICE_V3_REVIEW_BASE_DAYS,
  PRACTICE_V3_SPRINT_WINDOW_DAYS,
  PRACTICE_V3_WEAK_FAILURE_RATE,
  PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS,
  PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS,
  PRACTICE_V3_NO_IDEA_TAG_ID,
  PRACTICE_V3_NO_IDEA_TAG_KEY,
  joinAnswerCodes,
  optionCodeAt,
  parseAnswerCodes,
  practiceV3Failure,
  practiceV3Success,
  type PracticeV3AnalyticsGroup,
  type PracticeV3AnalyticsResult,
  type PracticeV3AttemptContext,
  type PracticeV3AttemptNote,
  type PracticeV3AttemptTag,
  type PracticeV3BlackboardAttempt,
  type PracticeV3BlackboardBatch,
  type PracticeV3BlackboardCard,
  type PracticeV3BlackboardCardView,
  type PracticeV3BlackboardQuery,
  type PracticeV3BlackboardView,
  type PracticeV3CorrectAttemptInput,
  type PracticeV3Correction,
  type PracticeV3CreateIssueInput,
  type PracticeV3CreatePaperInput,
  type PracticeV3ErrorInfo,
  type PracticeV3GetPaperOptions,
  type PracticeV3GradingQueueFilter,
  type PracticeV3GradingQueueResult,
  type PracticeV3ImageAsset,
  type PracticeV3ImageUploadInput,
  type PracticeV3Issue,
  type PracticeV3IssueFilter,
  type PracticeV3IssueReply,
  type PracticeV3IssueWithContext,
  type PracticeV3ListTagsFilter,
  type PracticeV3ManageBlackboardInput,
  type PracticeV3ManageReviewInput,
  type PracticeV3ManageReviewResult,
  type PracticeV3Overview,
  type PracticeV3Paper,
  type PracticeV3PaperCounts,
  type PracticeV3PaperDetail,
  type PracticeV3PaperItemView,
  type PracticeV3PinItem,
  type PracticeV3Preferences,
  type PracticeV3Question,
  type PracticeV3QuestionContextInput,
  type PracticeV3QuestionContextItem,
  type PracticeV3QuestionFilter,
  type PracticeV3QuestionListItem,
  type PracticeV3QuestionProjection,
  type PracticeV3RecordResultsInput,
  type PracticeV3RecordResultsResult,
  type PracticeV3Result,
  type PracticeV3ReviewAction,
  type PracticeV3ReviewEventType,
  type PracticeV3ReviewScheduleEntry,
  type PracticeV3SaveDraftInput,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SaveQuestionsInput,
  type PracticeV3SaveQuestionItemResult,
  type PracticeV3SaveStudySetInput,
  type PracticeV3SaveTagInput,
  type PracticeV3SourceFilter,
  type PracticeV3StudySetMember,
  type PracticeV3StudySetView,
  type PracticeV3SubmitPaperInput,
  type PracticeV3SubmitSummary,
  type PracticeV3Tag,
  type PracticeV3TimingCoverage,
  type PracticeV3UpdateIssueInput,
  type PracticeV3Verdict
} from './types';
import type { PracticeV3Bridge as SharedPracticeV3Bridge } from '../../../../shared/practiceV3Contract';

/* -------------------------------------------------------------------------- */
/* Bridge contract                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Mirrors the `PracticeV3Service` API shipped by the WQS backend and the
 * `practice-v3:*` IPC channels one-to-one. Methods may resolve to a wrapped
 * `PracticeV3Envelope<T>` or to a raw payload; the bridge adapter normalizes
 * both, and thrown/rejected errors become `{ ok: false, error }`.
 */
export interface PracticeV3Bridge extends SharedPracticeV3Bridge {
  getGradingQueue?(
    filter?: PracticeV3GradingQueueFilter
  ): Promise<PracticeV3Result<PracticeV3GradingQueueResult>>;
}

export interface PracticeV3Client extends PracticeV3Bridge {
  readonly transport: 'ipc' | 'mock';
}

interface PracticeV3WindowHost {
  studyDesk?: { practiceV3?: Partial<PracticeV3Bridge> };
  studydesk?: { practiceV3?: Partial<PracticeV3Bridge> };
}

export function resolvePracticeV3Bridge(): Partial<PracticeV3Bridge> | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = window as unknown as PracticeV3WindowHost;
  return host.studyDesk?.practiceV3 ?? host.studydesk?.practiceV3;
}

async function normalizeBridgeCall<T>(
  fn: ((...args: never[]) => unknown) | undefined,
  args: unknown[],
  label: string
): Promise<PracticeV3Result<T>> {
  if (typeof fn !== 'function') {
    return practiceV3Failure('INTERNAL_ERROR', `练习接口尚未就绪：${label}`);
  }
  try {
    const raw: unknown = await (fn as (...input: unknown[]) => unknown)(...args);
    if (raw && typeof raw === 'object' && 'ok' in raw) {
      const candidate = raw as { ok: unknown; data?: unknown; error?: unknown };
      if (candidate.ok === true) return practiceV3Success(candidate.data as T);
      if (candidate.ok === false && candidate.error && typeof candidate.error === 'object') {
        const error = candidate.error as Partial<PracticeV3ErrorInfo>;
        return practiceV3Failure(
          error.code && typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR',
          error.message ?? '练习请求失败',
          error.details
        );
      }
    }
    return practiceV3Success(raw as T);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      const candidate = error as Partial<PracticeV3ErrorInfo>;
      return practiceV3Failure(
        candidate.code && typeof candidate.code === 'string' ? candidate.code : 'INTERNAL_ERROR',
        candidate.message ?? '练习请求失败',
        candidate.details
      );
    }
    return practiceV3Failure(
      'INTERNAL_ERROR',
      error instanceof Error ? error.message : '本地练习服务调用失败'
    );
  }
}

function bridgedClient(bridge: Partial<PracticeV3Bridge>): PracticeV3Client {
  return {
    transport: 'ipc',
    getOverview: () => normalizeBridgeCall(bridge.getOverview, [], 'getOverview'),
    listQuestions: (filter) => normalizeBridgeCall(bridge.listQuestions, [filter], 'listQuestions'),
    saveQuestions: (input) => normalizeBridgeCall(bridge.saveQuestions, [input], 'saveQuestions'),
    getQuestionContext: (input) =>
      normalizeBridgeCall(bridge.getQuestionContext, [input], 'getQuestionContext'),
    createPaper: (input) => normalizeBridgeCall(bridge.createPaper, [input], 'createPaper'),
    getPaper: (paperId, options) =>
      normalizeBridgeCall(bridge.getPaper, [paperId, options], 'getPaper'),
    saveDraft: (paperId, input) =>
      normalizeBridgeCall(bridge.saveDraft, [paperId, input], 'saveDraft'),
    uploadAnswerImage: (input) =>
      normalizeBridgeCall(bridge.uploadAnswerImage, [input], 'uploadAnswerImage'),
    submitPaper: (paperId, input) =>
      normalizeBridgeCall(bridge.submitPaper, [paperId, input], 'submitPaper'),
    recordResults: (paperId, input) =>
      normalizeBridgeCall(bridge.recordResults, [paperId, input], 'recordResults'),
    correctAttempt: (paperId, input) =>
      normalizeBridgeCall(bridge.correctAttempt, [paperId, input], 'correctAttempt'),
    listIssues: (filter) => normalizeBridgeCall(bridge.listIssues, [filter], 'listIssues'),
    createIssue: (input) => normalizeBridgeCall(bridge.createIssue, [input], 'createIssue'),
    updateIssue: (issueId, input) =>
      normalizeBridgeCall(bridge.updateIssue, [issueId, input], 'updateIssue'),
    getBlackboard: (query) => normalizeBridgeCall(bridge.getBlackboard, [query], 'getBlackboard'),
    manageBlackboard: (input) =>
      normalizeBridgeCall(bridge.manageBlackboard, [input], 'manageBlackboard'),
    listTags: (filter) => normalizeBridgeCall(bridge.listTags, [filter], 'listTags'),
    saveTag: (input) => normalizeBridgeCall(bridge.saveTag, [input], 'saveTag'),
    listStudySets: (filter) => normalizeBridgeCall(bridge.listStudySets, [filter], 'listStudySets'),
    saveStudySet: (input) => normalizeBridgeCall(bridge.saveStudySet, [input], 'saveStudySet'),
    manageReview: (input) => normalizeBridgeCall(bridge.manageReview, [input], 'manageReview'),
    getAnalytics: (filter) => normalizeBridgeCall(bridge.getAnalytics, [filter], 'getAnalytics'),
    getPreferences: () => normalizeBridgeCall(bridge.getPreferences, [], 'getPreferences'),
    savePreferences: (input) =>
      normalizeBridgeCall(bridge.savePreferences, [input], 'savePreferences'),
    ...(typeof bridge.getGradingQueue === 'function'
      ? {
          getGradingQueue: (filter) =>
            normalizeBridgeCall(bridge.getGradingQueue, [filter], 'getGradingQueue')
        }
      : {})
  };
}

export interface CreatePracticeV3ClientOptions {
  /** Explicit bridge or test double. Defaults to `window.studyDesk?.practiceV3`. */
  bridge?: Partial<PracticeV3Bridge>;
  /** In-memory seed data when no bridge is available. */
  mock?: InMemoryPracticeV3Options;
}

/**
 * Prefers the preload bridge (`window.studyDesk.practiceV3`, with the older
 * lowercase `window.studydesk.practiceV3` accepted as an alias) and falls back
 * to the deterministic in-memory client so the module is usable standalone.
 */
export function createPracticeV3Client(
  options: CreatePracticeV3ClientOptions = {}
): PracticeV3Client {
  const bridge = options.bridge ?? resolvePracticeV3Bridge();
  if (bridge && Object.keys(bridge).length > 0) return bridgedClient(bridge);
  return createInMemoryPracticeV3Client(options.mock);
}

/* -------------------------------------------------------------------------- */
/* In-memory mock                                                             */
/* -------------------------------------------------------------------------- */

export const PRACTICE_V3_MEMORY_IDS = {
  question: {
    continuity: 'q_demo_01',
    stack: 'q_demo_02',
    tcpUdp: 'q_demo_03',
    conditionalProbability: 'q_demo_04',
    hashLoadFactor: 'q_demo_05',
    attributiveClause: 'q_demo_06',
    invertibleMatrix: 'q_demo_07',
    threadResources: 'q_demo_08',
    contrapositive: 'q_demo_09',
    presentPerfect: 'q_demo_10',
    sequenceLimit: 'q_demo_11',
    complexity: 'q_demo_12',
    realtimeProtocol: 'q_demo_13',
    slidingWindow: 'q_demo_14',
    processThread: 'q_demo_15',
    queue: 'q_demo_16'
  },
  tag: {
    review: 'tag_builtin_review',
    hesitant: 'tag_builtin_hesitant',
    guessed: 'tag_builtin_guessed',
    noIdea: PRACTICE_V3_NO_IDEA_TAG_ID,
    confused: 'tag_builtin_confused',
    formula: 'tag_demo_formula'
  },
  paper: {
    comprehensive: 'paper_demo_101',
    warmup: 'paper_demo_102'
  },
  issue: {
    tcpUdp: 'issue_demo_1',
    threadResources: 'issue_demo_2',
    hashLoadFactor: 'issue_demo_3',
    contrapositive: 'issue_demo_4',
    stack: 'issue_demo_5'
  },
  batch: {
    network: 'batch_demo_1',
    os: 'batch_demo_2',
    dataStructures: 'batch_demo_3'
  },
  studySet: {
    network: 'set_demo_1',
    concurrency: 'set_demo_2',
    math: 'set_demo_3'
  }
} as const;

interface StoredNote extends PracticeV3AttemptNote {
  toIssue: boolean;
}

interface StoredItem {
  id: string;
  paperId: string;
  questionId: string;
  position: number;
  snapshot: PracticeV3Question;
  userAnswer: string;
  excludedOptions: number[];
  answerImages: string[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  activeSeconds: number;
  timingCoverage: PracticeV3TimingCoverage;
  tagIds: string[];
  notes: StoredNote[];
  corrections: PracticeV3Correction[];
  updatedAt: string;
}

interface MemoryState {
  questions: PracticeV3Question[];
  tags: PracticeV3Tag[];
  papers: PracticeV3Paper[];
  items: StoredItem[];
  issues: PracticeV3Issue[];
  replies: PracticeV3IssueReply[];
  schedule: Map<string, PracticeV3ReviewScheduleEntry>;
  batches: PracticeV3BlackboardBatch[];
  cards: PracticeV3BlackboardCard[];
  studySets: PracticeV3StudySetView[];
  preferences: PracticeV3Preferences;
  assets: Map<string, PracticeV3ImageAsset>;
  sequence: {
    question: number;
    tag: number;
    paper: number;
    item: number;
    note: number;
    issue: number;
    reply: number;
    batch: number;
    card: number;
    studySet: number;
    correction: number;
  };
}

export interface InMemoryPracticeV3Options {
  now?: () => Date;
  seed?: boolean;
}

const DAY_MS = 86_400_000;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const first = (hash >>> 0).toString(16).padStart(8, '0');
  let second = 0x9e3779b9;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    second ^= value.charCodeAt(index);
    second = Math.imul(second, 0x85ebca6b);
  }
  const tail = (second >>> 0).toString(16).padStart(8, '0');
  return `${first}${tail}`.repeat(4).slice(0, 64);
}

async function digestSha256(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const bytes = new TextEncoder().encode(value);
    const buffer = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buffer))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }
  return fnv1aHex(value);
}

export function addLearningDays(start: Date, days: number): Date {
  const cursor = new Date(start.getTime());
  let added = 0;
  while (added < days) {
    cursor.setDate(cursor.getDate() + 1);
    const weekday = cursor.getDay();
    if (weekday !== 0 && weekday !== 6) added += 1;
  }
  return cursor;
}

export function computeDedupeKey(subject: string, stem: string, type: string): string {
  return fnv1aHex(`${normalizeText(subject)}|${normalizeText(stem)}|${normalizeText(type)}`);
}

function projectQuestion(
  question: PracticeV3Question,
  includeAnswers: boolean
): PracticeV3QuestionProjection {
  const projection: PracticeV3QuestionProjection = {
    id: question.id,
    subject: question.subject,
    type: question.type,
    stem: question.stem,
    options: [...question.options],
    module: question.module,
    chapter: question.chapter,
    topic: question.topic,
    source: question.source,
    sourceAnchor: question.sourceAnchor ? clone(question.sourceAnchor) : null,
    images: [...question.images],
    difficulty: question.difficulty,
    status: question.status,
    contentRevision: question.contentRevision,
    dedupeKey: question.dedupeKey,
    createdAt: question.createdAt,
    updatedAt: question.updatedAt
  };
  if (includeAnswers) {
    projection.answer = question.answer;
    projection.analysis = question.analysis;
  }
  return projection;
}

function isDecidedVerdict(verdict: PracticeV3Verdict | null): boolean {
  return verdict === 'correct' || verdict === 'incorrect' || verdict === 'partial';
}

function isWrongVerdict(verdict: PracticeV3Verdict | null): boolean {
  return verdict === 'incorrect' || verdict === 'partial';
}

function countVerdicts(
  entries: ReadonlyArray<{ effectiveVerdict: PracticeV3Verdict | null }>
): PracticeV3PaperCounts {
  const counts: PracticeV3PaperCounts = {
    total: entries.length,
    correct: 0,
    incorrect: 0,
    partial: 0,
    pending: 0,
    skipped: 0,
    unanswered: 0
  };
  for (const entry of entries) {
    if (entry.effectiveVerdict === 'correct') counts.correct += 1;
    else if (entry.effectiveVerdict === 'incorrect') counts.incorrect += 1;
    else if (entry.effectiveVerdict === 'partial') counts.partial += 1;
    else if (entry.effectiveVerdict === 'pending') counts.pending += 1;
    else if (entry.effectiveVerdict === 'skipped') counts.skipped += 1;
    else counts.unanswered += 1;
  }
  return counts;
}

function createSeedState(now: Date): MemoryState {
  const nowIso = now.toISOString();
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const oneDayAgo = new Date(now.getTime() - DAY_MS);
  const startedComprehensive = new Date(weekAgo.getTime() - 50 * 60_000);
  const startedWarmup = new Date(oneDayAgo.getTime() - 18 * 60_000);
  const dueAt = new Date(now.getTime() - 60 * 60_000).toISOString();

  const tags: PracticeV3Tag[] = PRACTICE_V3_DEFAULT_TAGS.map((preset) => ({
    id: preset.id,
    key: preset.key,
    label: preset.label,
    color: preset.color,
    shortcut: preset.shortcut,
    builtin: true,
    archived: false,
    createdAt: nowIso
  }));
  tags.push({
    id: PRACTICE_V3_MEMORY_IDS.tag.formula,
    key: 'custom_formula_mix',
    label: '公式记混',
    color: '#c2410c',
    shortcut: '',
    builtin: false,
    archived: false,
    createdAt: nowIso
  });

  const seedQuestions: Array<{
    subject: string;
    module: string;
    chapter: string;
    topic: string;
    type: PracticeV3Question['type'];
    stem: string;
    options: string[];
    answer: string;
    analysis: string;
  }> = [
    {
      subject: '数学基础',
      module: '函数与极限',
      chapter: '连续性',
      topic: '连续的定义',
      type: 'single',
      stem: '函数在某点连续，则以下哪项一定成立？',
      options: [
        '在该点一定可导',
        '该点的极限存在且等于函数值',
        '该点附近一定单调',
        '该点一定存在二阶导数'
      ],
      answer: 'B',
      analysis:
        '连续只要求函数在该点的极限存在、极限值等于函数值；可导、单调、二阶可导都需要更强条件。'
    },
    {
      subject: '计算机基础',
      module: '数据结构',
      chapter: '线性结构',
      topic: '栈与队列',
      type: 'multi',
      stem: '关于栈（Stack）的特性，下列说法正确的有？',
      options: [
        '后进先出',
        '只允许在栈顶插入和删除',
        '可以随机访问任意元素',
        '既可以用数组实现，也可以用链表实现'
      ],
      answer: 'ABD',
      analysis:
        '栈是后进先出（LIFO）的受限线性表，只在一端操作；随机访问是数组的能力，不是栈的抽象特性；数组和链表都能实现栈。'
    },
    {
      subject: '计算机基础',
      module: '计算机网络',
      chapter: '传输层',
      topic: 'TCP 与 UDP',
      type: 'single',
      stem: 'TCP 与 UDP 相比，最主要的区别是？',
      options: [
        'TCP 不需要建立连接',
        'TCP 提供可靠、面向连接的数据传输',
        'UDP 的传输速度一定比 TCP 快',
        'TCP 不支持拥塞控制'
      ],
      answer: 'B',
      analysis:
        'TCP 面向连接并提供可靠传输与拥塞控制；UDP 无连接、不保证可靠，但协议开销小，速度并非绝对更快。'
    },
    {
      subject: '数学基础',
      module: '概率统计',
      chapter: '条件概率',
      topic: '乘法公式',
      type: 'fill',
      stem: '若 P(A) = 0.5，P(B|A) = 0.4，则 P(A∩B) = ____。',
      options: [],
      answer: '0.2',
      analysis: '由乘法公式 P(A∩B) = P(A) × P(B|A) = 0.5 × 0.4 = 0.2。'
    },
    {
      subject: '计算机基础',
      module: '算法基础',
      chapter: '查找',
      topic: '哈希表',
      type: 'essay',
      stem: '简述负载因子（load factor）为什么会显著影响哈希表的查找效率。',
      options: [],
      answer:
        '负载因子越高，冲突概率越大：链地址法的链表更长，开放定址法的探测次数更多，平均查找长度随之上升。因此需要在超过阈值时扩容并重新散列，把负载因子控制在合理区间。',
      analysis:
        '回答需覆盖「冲突概率」「探测或链长」「扩容再散列」三个要点，并结合负载因子的定义说明。'
    },
    {
      subject: '英语语法',
      module: '句子结构',
      chapter: '从句',
      topic: '定语从句',
      type: 'single',
      stem: '在句子 "The book that I bought yesterday is useful." 中，that 引导的是？',
      options: ['状语从句', '定语从句', '宾语从句', '主语从句'],
      answer: 'B',
      analysis: 'that 引导的从句修饰先行词 the book，并在从句中作 bought 的宾语，因此是定语从句。'
    },
    {
      subject: '数学基础',
      module: '线性代数',
      chapter: '矩阵',
      topic: '可逆矩阵',
      type: 'multi',
      stem: '关于可逆矩阵 A，下列说法正确的有？',
      options: [
        '行列式 det(A) ≠ 0',
        'A 的列向量线性无关',
        'A 一定是对称矩阵',
        '存在矩阵 B 使 AB = I'
      ],
      answer: 'ABD',
      analysis: '可逆等价于行列式非零、列向量线性无关、存在逆矩阵；可逆矩阵不一定对称。'
    },
    {
      subject: '计算机基础',
      module: '操作系统',
      chapter: '并发',
      topic: '进程与线程',
      type: 'single',
      stem: '同一进程内的多个线程，通常不共享以下哪项资源？',
      options: ['地址空间', '打开的文件', '寄存器上下文', '全局变量'],
      answer: 'C',
      analysis: '线程共享进程的地址空间、全局变量与打开的文件；每个线程拥有独立的寄存器上下文和栈。'
    },
    {
      subject: '逻辑推理',
      module: '命题逻辑',
      chapter: '条件命题',
      topic: '逆否命题',
      type: 'single',
      stem: '“若 p 则 q”为真时，下列哪项一定为真？',
      options: ['若 q 则 p', '若非 q 则非 p', '若非 p 则 q', 'p 且 q'],
      answer: 'B',
      analysis: '“若 p 则 q”的逆否命题是“若非 q 则非 p”，两者逻辑等价；其余选项不一定成立。'
    },
    {
      subject: '英语语法',
      module: '动词时态',
      chapter: '完成时',
      topic: '现在完成时',
      type: 'fill',
      stem: 'She ____ (finish) her assignment already.',
      options: [],
      answer: 'has finished',
      analysis: 'already 常与现在完成时连用；主语 She 为第三人称单数，因此填 has finished。'
    },
    {
      subject: '数学基础',
      module: '函数与极限',
      chapter: '数列极限',
      topic: '基本极限',
      type: 'single',
      stem: '数列 1/n 当 n 趋于无穷大时的极限是？',
      options: ['0', '1', '无穷大', '不存在'],
      answer: 'A',
      analysis: '当 n 无限增大时，1/n 任意接近 0，因此极限为 0。'
    },
    {
      subject: '计算机基础',
      module: '算法基础',
      chapter: '复杂度',
      topic: '渐进记号',
      type: 'multi',
      stem: '关于时间与空间复杂度，下列说法正确的有？',
      options: [
        'O(n) 的增长不快于 O(n²)',
        'O(log n) 在 n 翻倍时最多增加常数级步骤',
        '所有 O(n) 算法的实际耗时一定相同',
        '空间复杂度衡量额外存储随输入规模的增长'
      ],
      answer: 'ABD',
      analysis:
        '复杂度描述增长趋势而非绝对耗时；O(n) 与 O(n²) 同阶比较成立，对数级算法在规模翻倍时只多常数步，空间复杂度关注额外存储。'
    },
    {
      subject: '计算机基础',
      module: '计算机网络',
      chapter: '传输层',
      topic: 'UDP 适用场景',
      type: 'single',
      stem: '当应用对实时性要求高、能容忍少量丢包时，通常优先选择哪种传输层协议？',
      options: ['TCP', 'UDP', 'HTTP', 'TLS'],
      answer: 'B',
      analysis:
        'UDP 无连接、开销小、不重传，适合实时音视频等能容忍少量丢包的场景；HTTP 与 TLS 是应用层或安全层协议。'
    },
    {
      subject: '计算机基础',
      module: '计算机网络',
      chapter: '传输层',
      topic: '滑动窗口',
      type: 'single',
      stem: '滑动窗口机制主要用于解决什么问题？',
      options: ['数据加密', '流量控制与可靠传输', '域名解析', '路由选择'],
      answer: 'B',
      analysis:
        '滑动窗口允许发送方在未收到确认前连续发送多个报文段，既提升吞吐，又通过窗口大小实现流量控制与可靠传输。'
    },
    {
      subject: '计算机基础',
      module: '操作系统',
      chapter: '并发',
      topic: '进程与线程',
      type: 'single',
      stem: '关于进程与线程，下列说法正确的是？',
      options: [
        '线程是资源分配的基本单位',
        '进程是 CPU 调度的基本单位',
        '同一进程的线程共享地址空间',
        '线程切换的开销通常大于进程切换'
      ],
      answer: 'C',
      analysis:
        '进程是资源分配的基本单位，线程是调度的基本单位；同一进程内的线程共享地址空间，线程切换开销更小。'
    },
    {
      subject: '计算机基础',
      module: '数据结构',
      chapter: '线性结构',
      topic: '栈与队列',
      type: 'single',
      stem: '队列（Queue）的基本特性是？',
      options: ['后进先出', '先进先出', '可以随机访问任意元素', '只能在尾部删除元素'],
      answer: 'B',
      analysis: '队列在队尾插入、队头删除，遵循先进先出（FIFO）。'
    }
  ];

  const questionId = (index: number): string => `q_demo_${String(index + 1).padStart(2, '0')}`;
  const questions: PracticeV3Question[] = seedQuestions.map((entry, index) => ({
    id: questionId(index),
    subject: entry.subject,
    type: entry.type,
    stem: entry.stem,
    options: entry.options,
    answer: entry.answer,
    analysis: entry.analysis,
    module: entry.module,
    chapter: entry.chapter,
    topic: entry.topic,
    source: '示例题库',
    sourceAnchor: null,
    images: [],
    difficulty: entry.type === 'essay' ? 3 : 2,
    status: 'reviewed',
    contentRevision: 1,
    dedupeKey: computeDedupeKey(entry.subject, entry.stem, entry.type),
    createdAt: nowIso,
    updatedAt: nowIso
  }));

  const q = (index: number): PracticeV3Question => questions[index]!;
  const notes: StoredNote[] = [
    {
      id: 'note_demo_1',
      paperId: 'paper_demo_101',
      questionId: questionId(1),
      kind: 'note',
      quoteText: '',
      body: '漏选了 D：数组和链表都能实现栈。',
      issueId: 'issue_demo_5',
      actor: 'user',
      archived: false,
      toIssue: false,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'note_demo_2',
      paperId: 'paper_demo_101',
      questionId: questionId(2),
      kind: 'note',
      quoteText: '',
      body: '把可靠传输和连接管理记混了。',
      issueId: 'issue_demo_1',
      actor: 'user',
      archived: false,
      toIssue: false,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'note_demo_3',
      paperId: 'paper_demo_101',
      questionId: questionId(4),
      kind: 'note',
      quoteText: '',
      body: '只会背结论，没写出冲突链与扩容。',
      issueId: 'issue_demo_3',
      actor: 'user',
      archived: false,
      toIssue: false,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'note_demo_4',
      paperId: 'paper_demo_101',
      questionId: questionId(8),
      kind: 'note',
      quoteText: '',
      body: '充分条件和逆否命题绕晕了。',
      issueId: 'issue_demo_4',
      actor: 'user',
      archived: false,
      toIssue: false,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    }
  ];

  const notesFor = (paperId: string, qid: string): StoredNote[] =>
    notes.filter((note) => note.paperId === paperId && note.questionId === qid);

  const itemView = (
    id: string,
    paperId: string,
    questionIndex: number,
    position: number,
    patch: Partial<StoredItem>
  ): StoredItem => {
    const question = q(questionIndex);
    return {
      id,
      paperId,
      questionId: question.id,
      position,
      snapshot: clone(question),
      userAnswer: '',
      excludedOptions: [],
      answerImages: [],
      autoVerdict: null,
      effectiveVerdict: null,
      gradingComment: '',
      activeSeconds: 30,
      timingCoverage: 'full',
      tagIds: [],
      notes: notesFor(paperId, question.id),
      corrections: [],
      updatedAt: weekAgo.toISOString(),
      ...patch
    };
  };

  const comprehensiveItems: StoredItem[] = [
    itemView('item_demo_10101', 'paper_demo_101', 0, 0, {
      userAnswer: 'B',
      autoVerdict: 'correct',
      effectiveVerdict: 'correct',
      activeSeconds: 42
    }),
    itemView('item_demo_10102', 'paper_demo_101', 1, 1, {
      userAnswer: 'AB',
      excludedOptions: [3],
      tagIds: [PRACTICE_V3_MEMORY_IDS.tag.review],
      autoVerdict: 'partial',
      effectiveVerdict: 'partial',
      activeSeconds: 75
    }),
    itemView('item_demo_10103', 'paper_demo_101', 2, 2, {
      userAnswer: 'A',
      excludedOptions: [3],
      tagIds: [PRACTICE_V3_MEMORY_IDS.tag.hesitant],
      autoVerdict: 'incorrect',
      effectiveVerdict: 'incorrect',
      activeSeconds: 58
    }),
    itemView('item_demo_10104', 'paper_demo_101', 4, 3, {
      userAnswer: '',
      tagIds: [PRACTICE_V3_MEMORY_IDS.tag.noIdea],
      autoVerdict: 'incorrect',
      effectiveVerdict: 'incorrect',
      activeSeconds: 96
    }),
    itemView('item_demo_10105', 'paper_demo_101', 7, 4, {
      userAnswer: 'A',
      tagIds: [PRACTICE_V3_MEMORY_IDS.tag.guessed],
      autoVerdict: 'incorrect',
      effectiveVerdict: 'incorrect',
      activeSeconds: 37
    }),
    itemView('item_demo_10106', 'paper_demo_101', 8, 5, {
      userAnswer: 'A',
      tagIds: [PRACTICE_V3_MEMORY_IDS.tag.confused],
      autoVerdict: 'incorrect',
      effectiveVerdict: 'incorrect',
      activeSeconds: 49
    })
  ];

  const warmupCorrect = (
    id: string,
    questionIndex: number,
    position: number,
    userAnswer: string
  ): StoredItem =>
    itemView(id, 'paper_demo_102', questionIndex, position, {
      userAnswer,
      autoVerdict: 'correct',
      effectiveVerdict: 'correct',
      activeSeconds: 28,
      updatedAt: oneDayAgo.toISOString()
    });

  const warmupItems: StoredItem[] = [
    warmupCorrect('item_demo_10201', 3, 0, '0.2'),
    warmupCorrect('item_demo_10202', 5, 1, 'B'),
    warmupCorrect('item_demo_10203', 6, 2, 'ABD'),
    warmupCorrect('item_demo_10204', 12, 3, 'B'),
    warmupCorrect('item_demo_10205', 13, 4, 'B')
  ];

  const papers: PracticeV3Paper[] = [
    {
      id: 'paper_demo_101',
      title: '综合练习 · 第 1 组',
      mode: 'practice',
      sourceFilter: { source: 'custom' },
      blackboardBatchId: null,
      judged: true,
      draftVersion: 2,
      score: 1,
      totalScore: 6,
      startedAt: startedComprehensive.toISOString(),
      finishedAt: weekAgo.toISOString(),
      createdAt: startedComprehensive.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'paper_demo_102',
      title: '基础热身 · 快速过一遍',
      mode: 'practice',
      sourceFilter: { source: 'fresh' },
      blackboardBatchId: null,
      judged: true,
      draftVersion: 2,
      score: 5,
      totalScore: 5,
      startedAt: startedWarmup.toISOString(),
      finishedAt: oneDayAgo.toISOString(),
      createdAt: startedWarmup.toISOString(),
      updatedAt: oneDayAgo.toISOString()
    }
  ];

  const issues: PracticeV3Issue[] = [
    {
      id: 'issue_demo_1',
      questionId: q(2).id,
      paperId: 'paper_demo_101',
      questionText: q(2).stem,
      quoteText: '把可靠传输和连接管理记混了。',
      sourceKind: 'auto_wrong',
      status: 'answered',
      version: 2,
      createdAt: new Date(weekAgo.getTime() - 20 * 60_000).toISOString(),
      updatedAt: new Date(weekAgo.getTime() + 30 * 60_000).toISOString()
    },
    {
      id: 'issue_demo_2',
      questionId: q(7).id,
      paperId: 'paper_demo_101',
      questionText: q(7).stem,
      quoteText: '',
      sourceKind: 'auto_wrong',
      status: 'pending',
      version: 1,
      createdAt: new Date(weekAgo.getTime() - 15 * 60_000).toISOString(),
      updatedAt: new Date(weekAgo.getTime() - 15 * 60_000).toISOString()
    },
    {
      id: 'issue_demo_3',
      questionId: q(4).id,
      paperId: 'paper_demo_101',
      questionText: q(4).stem,
      quoteText: '只会背结论，没写出冲突链与扩容。',
      sourceKind: 'user_note',
      status: 'answered',
      version: 2,
      createdAt: new Date(weekAgo.getTime() - 12 * 60_000).toISOString(),
      updatedAt: new Date(weekAgo.getTime() + 40 * 60_000).toISOString()
    },
    {
      id: 'issue_demo_4',
      questionId: q(8).id,
      paperId: 'paper_demo_101',
      questionText: q(8).stem,
      quoteText: '充分条件和逆否命题绕晕了。',
      sourceKind: 'user_note',
      status: 'pending',
      version: 1,
      createdAt: new Date(weekAgo.getTime() - 8 * 60_000).toISOString(),
      updatedAt: new Date(weekAgo.getTime() - 8 * 60_000).toISOString()
    },
    {
      id: 'issue_demo_5',
      questionId: q(1).id,
      paperId: 'paper_demo_101',
      questionText: q(1).stem,
      quoteText: '漏选了 D：数组和链表都能实现栈。',
      sourceKind: 'auto_wrong',
      status: 'resolved',
      version: 3,
      createdAt: new Date(weekAgo.getTime() - 25 * 60_000).toISOString(),
      updatedAt: new Date(weekAgo.getTime() + 70 * 60_000).toISOString()
    }
  ];

  const replies: PracticeV3IssueReply[] = [
    {
      id: 'reply_demo_1',
      issueId: 'issue_demo_1',
      actor: 'agent',
      body: '判断传输层差异时先抓「连接 + 可靠 + 拥塞控制」三件事：TCP 三者都具备，UDP 都不提供。题目问最主要区别，B 完整覆盖了连接性与可靠性；A、D 与事实相反，C 的“一定更快”过于绝对。',
      createdAt: new Date(weekAgo.getTime() + 30 * 60_000).toISOString()
    },
    {
      id: 'reply_demo_2',
      issueId: 'issue_demo_3',
      actor: 'agent',
      body: '可以按「负载因子 → 冲突概率 → 链长或探测次数 → 平均查找长度 → 扩容再散列」这条因果链回答，最后补一句阈值控制的工程取舍即可。',
      createdAt: new Date(weekAgo.getTime() + 40 * 60_000).toISOString()
    },
    {
      id: 'reply_demo_3',
      issueId: 'issue_demo_5',
      actor: 'agent',
      body: '部分选对：你选了 A、B，漏掉 D。栈既可以用数组实现，也可以用链表实现，这一项也属于栈的实现方式。',
      createdAt: new Date(weekAgo.getTime() + 50 * 60_000).toISOString()
    },
    {
      id: 'reply_demo_4',
      issueId: 'issue_demo_5',
      actor: 'user',
      body: '明白了：栈是抽象的操作限制，底层实现不限。',
      createdAt: new Date(weekAgo.getTime() + 70 * 60_000).toISOString()
    }
  ];

  const schedule = new Map<string, PracticeV3ReviewScheduleEntry>();
  const scheduleSeed: Array<[string, PracticeV3Verdict, number]> = [
    [q(1).id, 'partial', 1],
    [q(2).id, 'incorrect', 2],
    [q(4).id, 'incorrect', 1],
    [q(7).id, 'incorrect', 2],
    [q(8).id, 'incorrect', 1]
  ];
  for (const [qid, lastResult, wrongCount] of scheduleSeed) {
    schedule.set(qid, {
      questionId: qid,
      dueAt,
      lastResult,
      wrongCount,
      updatedAt: weekAgo.toISOString()
    });
  }

  const batches: PracticeV3BlackboardBatch[] = [
    {
      id: 'batch_demo_1',
      title: '传输层协议对照',
      summary:
        '把 TCP 与 UDP 放在「连接性、可靠性、拥塞控制、适用场景」四个维度并排比较，先记差异再记结论。',
      category: '计算机网络',
      sortOrder: 1,
      status: 'active',
      createdBy: 'agent',
      version: 2,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'batch_demo_2',
      title: '进程与线程核心区别',
      summary:
        '围绕「资源归属、调度单位、共享范围、切换开销」四个维度对照，避免把地址空间和寄存器上下文记反。',
      category: '操作系统',
      sortOrder: 2,
      status: 'active',
      createdBy: 'agent',
      version: 1,
      createdAt: weekAgo.toISOString(),
      updatedAt: weekAgo.toISOString()
    },
    {
      id: 'batch_demo_3',
      title: '栈与队列的边界',
      summary: '用「操作端 + 进出顺序 + 典型场景」三栏对照，注意“受限操作”才是它们的共同点。',
      category: '数据结构',
      sortOrder: 3,
      status: 'active',
      createdBy: 'user',
      version: 1,
      createdAt: oneDayAgo.toISOString(),
      updatedAt: oneDayAgo.toISOString()
    }
  ];

  const cards: PracticeV3BlackboardCard[] = [
    {
      id: 'card_demo_1',
      batchId: 'batch_demo_1',
      issueId: 'issue_demo_1',
      questionId: q(2).id,
      position: 1,
      compareNote:
        'TCP：面向连接、可靠、有序、有拥塞控制；UDP：无连接、不可靠、保留报文边界、无拥塞控制。',
      pinnedBy: 'agent',
      resolvedAt: null,
      createdAt: weekAgo.toISOString()
    },
    {
      id: 'card_demo_2',
      batchId: 'batch_demo_1',
      issueId: null,
      questionId: q(12).id,
      position: 2,
      compareNote:
        '实时音视频宁可丢少量包也不要等待重传 → 选 UDP；文件传输、网页请求要求完整可靠 → 选 TCP。',
      pinnedBy: 'agent',
      resolvedAt: null,
      createdAt: weekAgo.toISOString()
    },
    {
      id: 'card_demo_3',
      batchId: 'batch_demo_1',
      issueId: null,
      questionId: q(13).id,
      position: 3,
      compareNote:
        '滑动窗口同时服务两件事：提升连续发送吞吐（可靠传输）+ 用窗口大小约束在途数据（流量控制）。',
      pinnedBy: 'agent',
      resolvedAt: new Date(now.getTime() - 2 * DAY_MS).toISOString(),
      createdAt: weekAgo.toISOString()
    },
    {
      id: 'card_demo_4',
      batchId: 'batch_demo_2',
      issueId: 'issue_demo_2',
      questionId: q(7).id,
      position: 1,
      compareNote: '共享：地址空间、全局变量、打开文件；不共享：寄存器上下文、栈、程序计数器。',
      pinnedBy: 'agent',
      resolvedAt: null,
      createdAt: weekAgo.toISOString()
    },
    {
      id: 'card_demo_5',
      batchId: 'batch_demo_2',
      issueId: null,
      questionId: q(14).id,
      position: 2,
      compareNote:
        '进程 = 资源分配基本单位；线程 = CPU 调度基本单位。线程切换在同一地址空间内完成，开销小于进程切换。',
      pinnedBy: 'agent',
      resolvedAt: null,
      createdAt: weekAgo.toISOString()
    },
    {
      id: 'card_demo_6',
      batchId: 'batch_demo_3',
      issueId: 'issue_demo_5',
      questionId: q(1).id,
      position: 1,
      compareNote: '栈：同一端进出、后进先出；队列：队尾进队头出、先进先出。两者都不支持随机访问。',
      pinnedBy: 'user',
      resolvedAt: null,
      createdAt: oneDayAgo.toISOString()
    },
    {
      id: 'card_demo_7',
      batchId: 'batch_demo_3',
      issueId: null,
      questionId: q(15).id,
      position: 2,
      compareNote:
        '判断实现方式题时，先区分「抽象操作」和「底层实现」：栈和队列都可用数组或链表实现。',
      pinnedBy: 'agent',
      resolvedAt: null,
      createdAt: oneDayAgo.toISOString()
    }
  ];

  const studySet = (
    id: string,
    slug: string,
    title: string,
    description: string,
    questionIds: string[]
  ): PracticeV3StudySetView => ({
    id,
    slug,
    title,
    description,
    archived: false,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    memberCount: questionIds.length,
    members: questionIds.map((qid, position) => ({
      studySetId: id,
      questionId: qid,
      position: position + 1,
      reason: ''
    }))
  });

  const studySets: PracticeV3StudySetView[] = [
    studySet(
      'set_demo_1',
      'network-essentials',
      '网络核心概念',
      '传输层协议、流量控制与适用场景，适合成组对照复习。',
      [q(2).id, q(12).id, q(13).id]
    ),
    studySet(
      'set_demo_2',
      'os-concurrency',
      '并发与调度',
      '进程、线程与资源归属，把共享和不共享一次理清。',
      [q(7).id, q(14).id]
    ),
    studySet('set_demo_3', 'math-warmup', '数学基础热身', '连续、条件概率与数列极限的轻量组合。', [
      q(0).id,
      q(3).id,
      q(10).id
    ])
  ];

  return {
    questions,
    tags,
    papers,
    items: [...comprehensiveItems, ...warmupItems],
    issues,
    replies,
    schedule,
    batches,
    cards,
    studySets,
    preferences: { ...PRACTICE_V3_DEFAULT_PREFERENCES },
    assets: new Map(),
    sequence: {
      question: 17,
      tag: 7,
      paper: 103,
      item: 10301,
      note: 505,
      issue: 6,
      reply: 5,
      batch: 4,
      card: 8,
      studySet: 4,
      correction: 1
    }
  };
}

function emptyState(now: Date): MemoryState {
  const nowIso = now.toISOString();
  const tags: PracticeV3Tag[] = PRACTICE_V3_DEFAULT_TAGS.map((preset) => ({
    id: preset.id,
    key: preset.key,
    label: preset.label,
    color: preset.color,
    shortcut: preset.shortcut,
    builtin: true,
    archived: false,
    createdAt: nowIso
  }));
  return {
    questions: [],
    tags,
    papers: [],
    items: [],
    issues: [],
    replies: [],
    schedule: new Map(),
    batches: [],
    cards: [],
    studySets: [],
    preferences: { ...PRACTICE_V3_DEFAULT_PREFERENCES },
    assets: new Map(),
    sequence: {
      question: 1,
      tag: tags.length + 1,
      paper: 1,
      item: 1,
      note: 1,
      issue: 1,
      reply: 1,
      batch: 1,
      card: 1,
      studySet: 1,
      correction: 1
    }
  };
}

function normalizeUserAnswerInput(
  raw: string | string[] | undefined,
  type: PracticeV3Question['type'],
  existing: string
): { ok: true; value: string } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: existing };
  if (type === 'fill' || type === 'essay') {
    if (Array.isArray(raw)) return { ok: true, value: raw.join('\n').trim() };
    return { ok: true, value: raw.trim() };
  }
  if (Array.isArray(raw)) {
    const codes: string[] = [];
    for (const entry of raw) {
      const parsed = parseAnswerCodes(entry);
      if (parsed.length > 0) codes.push(...parsed);
      else if (/^\d+$/.test(entry.trim())) codes.push(optionCodeAt(Number(entry.trim())));
    }
    const value = joinAnswerCodes(codes);
    if (type === 'single' && value.length > 1) {
      return { ok: false, message: '单选题只能选择一个选项' };
    }
    return { ok: true, value };
  }
  const value = joinAnswerCodes(parseAnswerCodes(raw));
  if (type === 'single' && value.length > 1) {
    return { ok: false, message: '单选题只能选择一个选项' };
  }
  return { ok: true, value };
}

function normalizeExcludedInput(
  raw: Array<number | string> | undefined,
  optionCount: number,
  existing: number[]
): { ok: true; value: number[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: existing };
  const indices = new Set<number>();
  for (const entry of raw) {
    if (typeof entry === 'number') {
      if (!Number.isInteger(entry) || entry < 0 || entry >= optionCount) {
        return { ok: false, message: '排除选项索引超出范围' };
      }
      indices.add(entry);
      continue;
    }
    const trimmed = entry.trim();
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed);
      if (index < 0 || index >= optionCount) {
        return { ok: false, message: '排除选项索引超出范围' };
      }
      indices.add(index);
      continue;
    }
    const codes = parseAnswerCodes(trimmed);
    if (codes.length === 0) return { ok: false, message: '无法解析排除选项' };
    for (const code of codes) {
      const index = code.charCodeAt(0) - 65;
      if (index < 0 || index >= optionCount) {
        return { ok: false, message: '排除选项索引超出范围' };
      }
      indices.add(index);
    }
  }
  return { ok: true, value: Array.from(indices).sort((left, right) => left - right) };
}

export function createInMemoryPracticeV3Client(
  options: InMemoryPracticeV3Options = {}
): PracticeV3Client {
  const now = (): Date => options.now?.() ?? new Date();
  const state = options.seed === false ? emptyState(now()) : createSeedState(now());

  const isoNow = (): string => now().toISOString();

  const findQuestion = (questionId: string): PracticeV3Question | undefined =>
    state.questions.find((entry) => entry.id === questionId);

  const findPaper = (paperId: string): PracticeV3Paper | undefined =>
    state.papers.find((entry) => entry.id === paperId);

  const findTag = (tagId: string): PracticeV3Tag | undefined =>
    state.tags.find((entry) => entry.id === tagId);

  const resolveTagRef = (ref: string): PracticeV3Tag | undefined =>
    state.tags.find((entry) => entry.id === ref || entry.key === ref);

  const paperItems = (paperId: string): StoredItem[] =>
    state.items.filter((entry) => entry.paperId === paperId);

  const currentPaperItem = (paperId: string, questionId: string): StoredItem | undefined =>
    state.items.find((entry) => entry.paperId === paperId && entry.questionId === questionId);

  const judgedPapersSorted = (): PracticeV3Paper[] =>
    state.papers
      .filter((paper) => paper.judged)
      .slice()
      .sort((left, right) => {
        const leftTime = left.finishedAt ? new Date(left.finishedAt).getTime() : 0;
        const rightTime = right.finishedAt ? new Date(right.finishedAt).getTime() : 0;
        if (leftTime !== rightTime) return rightTime - leftTime;
        return right.id.localeCompare(left.id);
      });

  const latestJudgedItemForQuestion = (questionId: string): StoredItem | undefined => {
    for (const paper of judgedPapersSorted()) {
      const item = currentPaperItem(paper.id, questionId);
      if (item) return item;
    }
    return undefined;
  };

  const latestJudgedPaperForQuestion = (questionId: string): PracticeV3Paper | undefined => {
    for (const paper of judgedPapersSorted()) {
      if (currentPaperItem(paper.id, questionId)) return paper;
    }
    return undefined;
  };

  const tagsForItem = (item: StoredItem): PracticeV3AttemptTag[] =>
    item.tagIds
      .map((tagId) => findTag(tagId))
      .filter((tag): tag is PracticeV3Tag => Boolean(tag))
      .map((tag) => ({ ...clone(tag), source: 'user' as const }));

  const publicNotes = (notes: readonly StoredNote[]): PracticeV3AttemptNote[] =>
    notes.map((note) => {
      const { toIssue: _toIssue, ...rest } = note;
      void _toIssue;
      return clone(rest);
    });

  const toPaperItemView = (item: StoredItem, includeAnswers: boolean): PracticeV3PaperItemView => ({
    id: item.id,
    paperId: item.paperId,
    questionId: item.questionId,
    position: item.position,
    snapshot: projectQuestion(item.snapshot, includeAnswers),
    userAnswer: item.userAnswer,
    excludedOptions: [...item.excludedOptions],
    answerImages: [...item.answerImages],
    autoVerdict: item.autoVerdict,
    effectiveVerdict: item.effectiveVerdict,
    gradingComment: item.gradingComment,
    activeSeconds: item.activeSeconds,
    timingCoverage: item.timingCoverage,
    tags: tagsForItem(item),
    notes: publicNotes(item.notes),
    corrections: clone(item.corrections),
    updatedAt: item.updatedAt
  });

  const buildPaperDetail = (
    paper: PracticeV3Paper,
    includeAnswers: boolean
  ): PracticeV3PaperDetail => {
    const views = paperItems(paper.id)
      .slice()
      .sort((left, right) => left.position - right.position)
      .map((item) => toPaperItemView(item, includeAnswers));
    return {
      paper: clone(paper),
      items: views,
      counts: countVerdicts(views),
      answersIncluded: includeAnswers
    };
  };

  const toAttemptContext = (
    item: StoredItem,
    includeAnswers: boolean
  ): PracticeV3AttemptContext => {
    const paper = findPaper(item.paperId);
    return {
      paperId: item.paperId,
      paperTitle: paper?.title ?? '',
      paperMode: paper?.mode ?? 'practice',
      paperFinishedAt: paper?.finishedAt ?? null,
      questionId: item.questionId,
      position: item.position,
      snapshot: projectQuestion(item.snapshot, includeAnswers),
      userAnswer: item.userAnswer,
      excludedOptions: [...item.excludedOptions],
      answerImages: [...item.answerImages],
      autoVerdict: item.autoVerdict,
      effectiveVerdict: item.effectiveVerdict,
      gradingComment: item.gradingComment,
      activeSeconds: item.activeSeconds,
      timingCoverage: item.timingCoverage,
      tags: tagsForItem(item),
      notes: publicNotes(item.notes),
      corrections: clone(item.corrections),
      updatedAt: item.updatedAt
    };
  };

  const reviewIntervalDays = (params: {
    sprintMode?: boolean | null;
    examDate?: string | null;
  }): number => {
    if (!params.sprintMode || !params.examDate) return PRACTICE_V3_REVIEW_BASE_DAYS;
    const exam = new Date(`${params.examDate}T00:00:00`);
    if (Number.isNaN(exam.getTime())) return PRACTICE_V3_REVIEW_BASE_DAYS;
    const remaining = Math.ceil((exam.getTime() - now().getTime()) / DAY_MS);
    if (remaining < 0 || remaining > PRACTICE_V3_SPRINT_WINDOW_DAYS) {
      return PRACTICE_V3_REVIEW_BASE_DAYS;
    }
    return Math.max(
      1,
      Math.round((PRACTICE_V3_REVIEW_BASE_DAYS * remaining) / PRACTICE_V3_SPRINT_WINDOW_DAYS)
    );
  };

  const reviewDueAt = (intervalDays: number): string => {
    const due = addLearningDays(now(), Math.max(1, Math.round(intervalDays)));
    due.setHours(0, 0, 0, 0);
    return due.toISOString();
  };

  const applyReviewOutcome = (
    questionId: string,
    verdict: PracticeV3Verdict,
    params: { sprintMode?: boolean | null; examDate?: string | null } = {}
  ): 'scheduled' | 'graduated' | 'none' => {
    if (verdict === 'pending' || verdict === 'skipped') return 'none';
    if (verdict === 'correct') {
      if (!state.schedule.has(questionId)) return 'none';
      state.schedule.delete(questionId);
      return 'graduated';
    }
    const previous = state.schedule.get(questionId);
    const interval = reviewIntervalDays(params);
    state.schedule.set(questionId, {
      questionId,
      dueAt: reviewDueAt(interval),
      lastResult: verdict,
      wrongCount: (previous?.wrongCount ?? 0) + 1,
      updatedAt: isoNow()
    });
    return 'scheduled';
  };

  const recomputePaperScore = (paperId: string): void => {
    const paper = findPaper(paperId);
    if (!paper) return;
    let score = 0;
    let totalScore = 0;
    for (const item of paperItems(paperId)) {
      if (item.effectiveVerdict === 'correct') {
        score += 1;
        totalScore += 1;
      } else if (
        item.effectiveVerdict === 'incorrect' ||
        item.effectiveVerdict === 'partial' ||
        item.effectiveVerdict === 'pending'
      ) {
        totalScore += 1;
      }
    }
    paper.score = score;
    paper.totalScore = totalScore;
    paper.updatedAt = isoNow();
  };

  const createIssueRecord = (input: {
    questionId: string;
    paperId: string | null;
    questionText: string;
    quoteText?: string;
    sourceKind: PracticeV3Issue['sourceKind'];
  }): PracticeV3Issue => {
    const timestamp = isoNow();
    const issue: PracticeV3Issue = {
      id: `issue_${state.sequence.issue++}`,
      questionId: input.questionId,
      paperId: input.paperId,
      questionText: input.questionText,
      quoteText: (input.quoteText ?? '').trim(),
      sourceKind: input.sourceKind,
      status: 'pending',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    state.issues.push(issue);
    return issue;
  };

  const ensureIssueForPair = (
    paperId: string,
    item: StoredItem,
    sourceKind: PracticeV3Issue['sourceKind'],
    quoteText: string
  ): { issue: PracticeV3Issue; created: boolean } => {
    const reusable = state.issues.find(
      (issue) =>
        issue.paperId === paperId &&
        issue.questionId === item.questionId &&
        issue.status !== 'resolved'
    );
    if (reusable) return { issue: reusable, created: false };
    const issue = createIssueRecord({
      questionId: item.questionId,
      paperId,
      questionText: item.snapshot.stem,
      quoteText,
      sourceKind
    });
    return { issue, created: true };
  };

  const assembleIssue = (issue: PracticeV3Issue): PracticeV3IssueWithContext => {
    const replies = state.replies
      .filter((reply) => reply.issueId === issue.id)
      .slice()
      .sort((left, right) => {
        const byTime = new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      })
      .map((reply) => clone(reply));
    const paper = issue.paperId ? findPaper(issue.paperId) : undefined;
    let item = issue.paperId
      ? currentPaperItem(issue.paperId, issue.questionId)
      : latestJudgedItemForQuestion(issue.questionId);
    if (!item) item = latestJudgedItemForQuestion(issue.questionId);
    const question = findQuestion(issue.questionId);
    const attempt = item ? toAttemptContext(item, true) : null;
    return {
      ...clone(issue),
      studyContext: {
        question: question ? projectQuestion(question, true) : attempt ? attempt.snapshot : null,
        paper: paper ? clone(paper) : null,
        attempt,
        replies
      }
    };
  };

  const listQuestionItem = (question: PracticeV3Question): PracticeV3QuestionListItem => {
    const judgedRelated = state.items.filter((item) => {
      if (item.questionId !== question.id) return false;
      return findPaper(item.paperId)?.judged === true;
    });
    const tagIds = new Set<string>();
    for (const item of judgedRelated) {
      for (const tagId of item.tagIds) tagIds.add(tagId);
    }
    const tags = Array.from(tagIds)
      .map((tagId) => findTag(tagId))
      .filter((tag): tag is PracticeV3Tag => Boolean(tag))
      .map((tag) => clone(tag));
    return {
      ...clone(question),
      review: (() => {
        const entry = state.schedule.get(question.id);
        return entry ? clone(entry) : null;
      })(),
      tags
    };
  };

  const buildBlackboard = (
    currentBatchId: string | null,
    includeArchived = false
  ): PracticeV3BlackboardView => {
    const batches = state.batches
      .filter(
        (batch) => includeArchived || batch.status === 'active' || batch.id === currentBatchId
      )
      .slice()
      .sort((left, right) => {
        if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
        return left.id.localeCompare(right.id);
      })
      .map((batch) => clone(batch));
    const cards: PracticeV3BlackboardCardView[] = state.cards
      .filter((card) => card.batchId === currentBatchId)
      .slice()
      .sort((left, right) => {
        if (left.batchId !== right.batchId) return left.batchId.localeCompare(right.batchId);
        if (left.position !== right.position) return left.position - right.position;
        return left.id.localeCompare(right.id);
      })
      .map((card) => {
        const question = findQuestion(card.questionId);
        const item = latestJudgedItemForQuestion(card.questionId);
        const paper = item ? findPaper(item.paperId) : undefined;
        const issue = card.issueId
          ? state.issues.find((entry) => entry.id === card.issueId)
          : undefined;
        const replyList = issue
          ? state.replies
              .filter((reply) => reply.issueId === issue.id)
              .slice()
              .sort((left, right) => left.id.localeCompare(right.id))
          : [];
        const latestReply = replyList.length > 0 ? replyList[replyList.length - 1] : undefined;
        const attempt: PracticeV3BlackboardAttempt | null =
          item && paper
            ? {
                paperId: item.paperId,
                paperTitle: paper.title,
                paperFinishedAt: paper.finishedAt,
                snapshot: projectQuestion(item.snapshot, false),
                userAnswer: item.userAnswer,
                excludedOptions: [...item.excludedOptions],
                tags: tagsForItem(item),
                notes: publicNotes(item.notes),
                autoVerdict: item.autoVerdict,
                effectiveVerdict: item.effectiveVerdict,
                gradingComment: item.gradingComment,
                updatedAt: item.updatedAt
              }
            : null;
        return {
          ...clone(card),
          question: question ? clone(question) : null,
          attempt,
          issue: issue ? clone(issue) : null,
          latestReply: latestReply ? clone(latestReply) : null,
          replyCount: replyList.length
        };
      });
    return { batches, currentBatchId, cards };
  };

  const buildAnalytics = (): PracticeV3AnalyticsResult => {
    const judgedItems: StoredItem[] = [];
    for (const paper of state.papers) {
      if (!paper.judged) continue;
      for (const item of paperItems(paper.id)) judgedItems.push(item);
    }
    const decided = judgedItems.filter((item) => isDecidedVerdict(item.effectiveVerdict));
    const incorrect = decided.filter((item) => item.effectiveVerdict === 'incorrect').length;
    const partial = decided.filter((item) => item.effectiveVerdict === 'partial').length;
    const correct = decided.filter((item) => item.effectiveVerdict === 'correct').length;
    const failed = incorrect + partial;

    const buildGroup = (
      dimension: PracticeV3AnalyticsGroup['dimension'],
      key: string,
      label: string,
      entries: StoredItem[],
      id?: string
    ): PracticeV3AnalyticsGroup => {
      const judged = entries.filter((item) => isDecidedVerdict(item.effectiveVerdict));
      const groupCorrect = judged.filter((item) => item.effectiveVerdict === 'correct').length;
      const groupIncorrect = judged.filter((item) => item.effectiveVerdict === 'incorrect').length;
      const groupPartial = judged.filter((item) => item.effectiveVerdict === 'partial').length;
      const groupFailed = groupIncorrect + groupPartial;
      const distinct = new Set(judged.map((item) => item.questionId)).size;
      const failureRate = judged.length > 0 ? groupFailed / judged.length : null;
      const sampleSufficient =
        judged.length >= PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS &&
        distinct >= PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS;
      const weakness: PracticeV3AnalyticsGroup['weakness'] = !sampleSufficient
        ? 'insufficient_sample'
        : (failureRate ?? 0) >= PRACTICE_V3_WEAK_FAILURE_RATE
          ? 'weak'
          : 'stable';
      const group: PracticeV3AnalyticsGroup = {
        dimension,
        key,
        label,
        judgedAttempts: judged.length,
        distinctQuestions: distinct,
        correct: groupCorrect,
        incorrect: groupIncorrect,
        partial: groupPartial,
        failed: groupFailed,
        failureRate,
        sampleSufficient,
        weakness
      };
      if (id !== undefined) group.id = id;
      return group;
    };

    const subjects = new Map<string, StoredItem[]>();
    const topics = new Map<string, StoredItem[]>();
    for (const item of judgedItems) {
      const subject = item.snapshot.subject || '未分类';
      subjects.set(subject, [...(subjects.get(subject) ?? []), item]);
      const topic = item.snapshot.topic || '未分类';
      topics.set(topic, [...(topics.get(topic) ?? []), item]);
    }
    const bySubject = Array.from(subjects.entries()).map(([subject, entries]) =>
      buildGroup('subject', subject, subject, entries)
    );
    const byTopic = Array.from(topics.entries()).map(([topic, entries]) =>
      buildGroup('topic', topic, topic, entries)
    );
    const byTag: PracticeV3AnalyticsGroup[] = [];
    for (const tag of state.tags) {
      const entries = judgedItems.filter((item) => item.tagIds.includes(tag.id));
      if (entries.length === 0) continue;
      byTag.push(buildGroup('tag', tag.key, tag.label, entries, tag.id));
    }
    const weakDiagnostics = [...bySubject, ...byTopic, ...byTag]
      .filter((group) => group.sampleSufficient && group.weakness === 'weak')
      .sort((left, right) => {
        const rateDiff = (right.failureRate ?? 0) - (left.failureRate ?? 0);
        if (rateDiff !== 0) return rateDiff;
        if (right.failed !== left.failed) return right.failed - left.failed;
        return left.label.localeCompare(right.label);
      });

    return {
      generatedAt: isoNow(),
      overall: {
        totalQuestions: state.questions.length,
        activeQuestions: state.questions.filter((q) => q.status !== 'archived').length,
        archivedQuestions: state.questions.filter((q) => q.status === 'archived').length,
        judgedAttempts: decided.length,
        correct,
        incorrect,
        partial,
        failed,
        failureRate: decided.length > 0 ? failed / decided.length : null,
        pending: judgedItems.filter((item) => item.effectiveVerdict === 'pending').length,
        skipped: judgedItems.filter((item) => item.effectiveVerdict === 'skipped').length
      },
      bySubject,
      byTopic,
      byTag,
      weakDiagnostics,
      sampleThresholds: {
        minJudgedAttempts: PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS,
        minDistinctQuestions: PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS,
        weakFailureRate: PRACTICE_V3_WEAK_FAILURE_RATE
      }
    };
  };

  const buildOverview = (): PracticeV3Overview => {
    const current = now().getTime();
    const activeQuestions = state.questions.filter((q) => q.status !== 'archived');
    const judgedItems: StoredItem[] = [];
    for (const paper of state.papers) {
      if (paper.judged) judgedItems.push(...paperItems(paper.id));
    }
    const attempted = new Set(judgedItems.map((item) => item.questionId));
    const scheduleEntries = Array.from(state.schedule.values());
    const dueEntries = scheduleEntries.filter(
      (entry) => new Date(entry.dueAt).getTime() <= current
    );
    const scheduledEntries = scheduleEntries.filter(
      (entry) => new Date(entry.dueAt).getTime() > current
    );
    const fresh = activeQuestions.filter(
      (question) => !attempted.has(question.id) && !state.schedule.has(question.id)
    ).length;
    const mastered = activeQuestions.filter((question) => {
      if (state.schedule.has(question.id)) return false;
      return latestJudgedItemForQuestion(question.id)?.effectiveVerdict === 'correct';
    }).length;
    const activeBatches = state.batches
      .filter((batch) => batch.status === 'active')
      .slice()
      .sort((left, right) => left.sortOrder - right.sortOrder);
    const currentBatch = activeBatches[0] ?? null;
    const currentCards = currentBatch
      ? state.cards.filter((card) => card.batchId === currentBatch.id)
      : [];
    const graded = judgedItems.filter((item) => isDecidedVerdict(item.effectiveVerdict));
    const recentCorrect = graded.filter((item) => item.effectiveVerdict === 'correct').length;

    return {
      questions: {
        total: state.questions.length,
        active: activeQuestions.length,
        archived: state.questions.length - activeQuestions.length,
        due: dueEntries.length,
        scheduled: scheduledEntries.length,
        fresh,
        mastered
      },
      gradingQueue: judgedItems.filter((item) => item.effectiveVerdict === 'pending').length,
      issues: {
        total: state.issues.length,
        pending: state.issues.filter((issue) => issue.status === 'pending').length,
        answered: state.issues.filter((issue) => issue.status === 'answered').length,
        resolved: state.issues.filter((issue) => issue.status === 'resolved').length
      },
      blackboard: {
        activeBatchCount: activeBatches.length,
        currentBatch: currentBatch ? clone(currentBatch) : null,
        currentBatchCardCount: currentCards.length,
        currentBatchUnresolvedCount: currentCards.filter((card) => card.resolvedAt === null).length
      },
      studies: {
        studySetCount: state.studySets.filter((set) => !set.archived).length,
        tagCount: state.tags.filter((tag) => !tag.archived).length
      },
      recent: {
        attempts: judgedItems.length,
        graded: graded.length,
        correct: recentCorrect,
        accuracy: graded.length > 0 ? recentCorrect / graded.length : null
      },
      generatedAt: isoNow()
    };
  };

  const selectPaperQuestions = (
    input: PracticeV3CreatePaperInput
  ):
    | {
        ok: true;
        ids: string[];
        title: string;
        mode: PracticeV3Paper['mode'];
        batchId: string | null;
      }
    | { ok: false; code: PracticeV3ErrorInfo['code']; message: string } => {
    const activeQuestions = state.questions.filter((q) => q.status !== 'archived');
    const byId = new Map(activeQuestions.map((question) => [question.id, question]));
    let ids: string[] = [];
    let title = input.title?.trim() ?? '';
    let mode: PracticeV3Paper['mode'] = 'practice';
    let batchId: string | null = null;

    if (input.source === 'blackboard_batch') {
      const batch = state.batches.find(
        (entry) => entry.id === input.blackboardBatchId && entry.status === 'active'
      );
      if (!batch) return { ok: false, code: 'NOT_FOUND', message: '黑板批次不存在' };
      ids = state.cards
        .filter((card) => card.batchId === batch.id)
        .slice()
        .sort((left, right) => left.position - right.position)
        .map((card) => card.questionId)
        .filter((id) => byId.has(id));
      mode = 'blackboard_batch';
      batchId = batch.id;
      if (!title) title = `黑板批次 · ${batch.title}`;
    } else if (input.source === 'study_set') {
      const set = state.studySets.find((entry) => entry.id === input.studySetId && !entry.archived);
      if (!set) return { ok: false, code: 'NOT_FOUND', message: '专题不存在' };
      ids = set.members
        .slice()
        .sort((left, right) => left.position - right.position)
        .map((member) => member.questionId)
        .filter((id) => byId.has(id));
      mode = 'study_set';
      if (!title) title = `专题 · ${set.title}`;
    } else if (input.source === 'custom') {
      ids = Array.from(new Set(input.questionIds ?? [])).filter((id) => byId.has(id));
      if (!title) title = '自选练习';
    } else if (input.source === 'due') {
      const current = now().getTime();
      ids = Array.from(state.schedule.values())
        .filter((entry) => new Date(entry.dueAt).getTime() <= current)
        .sort((left, right) => new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime())
        .map((entry) => entry.questionId)
        .filter((id) => byId.has(id));
      if (!title) title = '今日复习';
    } else if (input.source === 'scheduled') {
      ids = Array.from(state.schedule.values())
        .filter((entry) => new Date(entry.dueAt).getTime() > now().getTime())
        .sort((left, right) => new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime())
        .map((entry) => entry.questionId)
        .filter((id) => byId.has(id));
      if (!title) title = '排期复习';
    } else if (input.source === 'fresh') {
      const attempted = new Set<string>();
      for (const paper of state.papers) {
        if (!paper.judged) continue;
        for (const item of paperItems(paper.id)) attempted.add(item.questionId);
      }
      ids = activeQuestions
        .filter((question) => !attempted.has(question.id) && !state.schedule.has(question.id))
        .map((question) => question.id);
      if (!title) title = '新题练习';
    } else if (input.source === 'mastered') {
      ids = activeQuestions
        .filter((question) => {
          if (state.schedule.has(question.id)) return false;
          return latestJudgedItemForQuestion(question.id)?.effectiveVerdict === 'correct';
        })
        .map((question) => question.id);
      if (!title) title = '巩固练习';
    } else {
      ids = activeQuestions.map((question) => question.id);
      if (!title) title = '全部练习';
    }

    const filtered = ids.filter((id) => {
      const question = byId.get(id);
      if (!question) return false;
      if (input.subject && question.subject !== input.subject) return false;
      if (input.module && question.module !== input.module) return false;
      if (input.chapter && question.chapter !== input.chapter) return false;
      if (input.topic && question.topic !== input.topic) return false;
      if (input.types && input.types.length > 0 && !input.types.includes(question.type)) {
        return false;
      }
      return true;
    });
    const limited =
      input.count !== undefined && input.count > 0 ? filtered.slice(0, input.count) : filtered;
    if (limited.length === 0) {
      return { ok: false, code: 'INVALID_INPUT', message: '当前条件下没有可练习的题目' };
    }
    return { ok: true, ids: limited, title: title || '练习', mode, batchId };
  };

  return {
    transport: 'mock',

    async getOverview() {
      return practiceV3Success(buildOverview());
    },

    async listQuestions(filter: PracticeV3QuestionFilter = {}) {
      const page = Math.max(1, Math.floor(filter.page ?? 1));
      const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 10)));
      let items = state.questions.filter((question) => {
        if (filter.status === 'all') return true;
        if (filter.status === 'active') return question.status !== 'archived';
        if (filter.status) return question.status === filter.status;
        return filter.includeArchived === true || question.status !== 'archived';
      });
      if (filter.subject) items = items.filter((question) => question.subject === filter.subject);
      if (filter.module) items = items.filter((question) => question.module === filter.module);
      if (filter.chapter) items = items.filter((question) => question.chapter === filter.chapter);
      if (filter.topic) items = items.filter((question) => question.topic === filter.topic);
      if (filter.type) items = items.filter((question) => question.type === filter.type);
      if (filter.types && filter.types.length > 0) {
        items = items.filter((question) => filter.types!.includes(question.type));
      }
      if (filter.q && filter.q.trim()) {
        const needle = normalizeText(filter.q);
        items = items.filter((question) =>
          normalizeText(
            [
              question.stem,
              question.topic,
              question.chapter,
              question.subject,
              question.analysis,
              question.options.join(' ')
            ].join(' ')
          ).includes(needle)
        );
      }
      let rows = items.map((question) => listQuestionItem(question));
      if (filter.tag !== undefined) {
        const tag = resolveTagRef(filter.tag);
        if (!tag) return practiceV3Success({ items: [], total: 0, page, pageSize });
        rows = rows.filter((row) => row.tags.some((entry) => entry.id === tag.id));
      }
      if (filter.mistakes) {
        rows = rows.filter((row) => (row.review?.wrongCount ?? 0) > 0);
      }
      if (filter.studySetId !== undefined) {
        const set = state.studySets.find((entry) => entry.id === filter.studySetId);
        const memberIds = new Set(set?.members.map((member) => member.questionId) ?? []);
        rows = rows.filter((row) => memberIds.has(row.id));
      }
      rows.sort((left, right) => {
        const leftWrong = left.review?.wrongCount ?? 0;
        const rightWrong = right.review?.wrongCount ?? 0;
        if (rightWrong !== leftWrong) return rightWrong - leftWrong;
        const leftDue = left.review
          ? new Date(left.review.dueAt).getTime()
          : Number.MAX_SAFE_INTEGER;
        const rightDue = right.review
          ? new Date(right.review.dueAt).getTime()
          : Number.MAX_SAFE_INTEGER;
        if (leftDue !== rightDue) return leftDue - rightDue;
        return left.id.localeCompare(right.id);
      });
      const total = rows.length;
      const start = (page - 1) * pageSize;
      return practiceV3Success({
        items: rows.slice(start, start + pageSize),
        total,
        page,
        pageSize
      });
    },

    async saveQuestions(input: PracticeV3SaveQuestionsInput) {
      const timestamp = isoNow();
      const dryRun = input.dryRun === true;
      const results: PracticeV3SaveQuestionItemResult[] = [];
      let created = 0;
      let updated = 0;
      let duplicates = 0;
      let errors = 0;

      input.questions.forEach((raw, index) => {
        const subject = (raw.subject ?? '').trim();
        const stem = (raw.stem ?? '').trim();
        const type = raw.type;
        const answer = (raw.answer ?? '').trim();
        if (!subject || !stem || !type || !answer) {
          errors += 1;
          results.push({
            index,
            id: raw.id ?? null,
            action: 'error',
            revision: null,
            dedupeKey: null,
            duplicateOf: null,
            duplicateOfIndex: null,
            duplicates: [],
            similar: [],
            issues: ['缺少必填字段'],
            archived: false
          });
          return;
        }
        const dedupeKey = computeDedupeKey(subject, stem, type);
        const existingById = raw.id ? findQuestion(raw.id) : undefined;
        const duplicate = state.questions.find(
          (question) => question.dedupeKey === dedupeKey && question.id !== raw.id
        );
        if (duplicate) {
          duplicates += 1;
          results.push({
            index,
            id: duplicate.id,
            action: 'duplicate',
            revision: duplicate.contentRevision,
            dedupeKey,
            duplicateOf: duplicate.id,
            duplicateOfIndex: null,
            duplicates: [duplicate.id],
            similar: [],
            issues: [],
            archived: duplicate.status === 'archived'
          });
          return;
        }
        if (dryRun) {
          results.push({
            index,
            id: existingById?.id ?? null,
            action: existingById ? 'update' : 'create',
            revision: existingById ? existingById.contentRevision + 1 : 1,
            dedupeKey,
            duplicateOf: null,
            duplicateOfIndex: null,
            duplicates: [],
            similar: [],
            issues: [],
            archived: existingById?.status === 'archived'
          });
          return;
        }
        const options = (raw.options ?? []).map((option) => option.trim()).filter(Boolean);
        if (existingById) {
          existingById.subject = subject;
          existingById.stem = stem;
          existingById.type = type;
          existingById.options = options;
          existingById.answer = answer;
          existingById.analysis = (raw.analysis ?? existingById.analysis).trim();
          existingById.module = (raw.module ?? existingById.module).trim();
          existingById.chapter = (raw.chapter ?? existingById.chapter).trim();
          existingById.topic = (raw.topic ?? existingById.topic).trim();
          existingById.source = (raw.source ?? existingById.source).trim();
          existingById.images = raw.images ?? existingById.images;
          existingById.difficulty = raw.difficulty ?? existingById.difficulty;
          existingById.status = raw.status ?? existingById.status;
          existingById.dedupeKey = dedupeKey;
          existingById.contentRevision += 1;
          existingById.updatedAt = timestamp;
          updated += 1;
          results.push({
            index,
            id: existingById.id,
            action: 'update',
            revision: existingById.contentRevision,
            dedupeKey,
            duplicateOf: null,
            duplicateOfIndex: null,
            duplicates: [],
            similar: [],
            issues: [],
            archived: existingById.status === 'archived'
          });
          return;
        }
        const question: PracticeV3Question = {
          id: `q_${state.sequence.question++}`,
          subject,
          type,
          stem,
          options,
          answer,
          analysis: (raw.analysis ?? '').trim(),
          module: (raw.module ?? '').trim(),
          chapter: (raw.chapter ?? '').trim(),
          topic: (raw.topic ?? '').trim(),
          source: (raw.source ?? '手动录入').trim(),
          sourceAnchor: raw.sourceAnchor ?? null,
          images: raw.images ?? [],
          difficulty: raw.difficulty ?? 0,
          status: raw.status ?? 'reviewed',
          contentRevision: 1,
          dedupeKey,
          createdAt: timestamp,
          updatedAt: timestamp
        };
        state.questions.push(question);
        created += 1;
        results.push({
          index,
          id: question.id,
          action: 'create',
          revision: 1,
          dedupeKey,
          duplicateOf: null,
          duplicateOfIndex: null,
          duplicates: [],
          similar: [],
          issues: [],
          archived: false
        });
      });

      return practiceV3Success({
        dryRun,
        valid: errors === 0,
        operationId: input.operationId ?? null,
        items: results,
        summary: {
          total: input.questions.length,
          created,
          updated,
          archived: 0,
          unchanged: 0,
          duplicates,
          errors,
          similar: 0
        },
        replayed: false
      });
    },

    async getQuestionContext(input: PracticeV3QuestionContextInput) {
      if (input.questionIds.length > PRACTICE_V3_MAX_CONTEXT_QUESTIONS) {
        return practiceV3Failure(
          'LIMIT_EXCEEDED',
          `一次最多查看 ${PRACTICE_V3_MAX_CONTEXT_QUESTIONS} 道题的上下文`
        );
      }
      const attemptLimit = Math.max(0, input.attemptLimit ?? 5);
      const items: PracticeV3QuestionContextItem[] = [];
      for (const rawId of input.questionIds) {
        const question = findQuestion(String(rawId));
        if (!question) continue;
        const attempts = state.items
          .filter(
            (item) => item.questionId === question.id && findPaper(item.paperId)?.judged === true
          )
          .slice()
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, attemptLimit)
          .map((item) => toAttemptContext(item, true));
        const issues = state.issues
          .filter((issue) => issue.questionId === question.id)
          .map((issue) => assembleIssue(issue));
        const schedule = state.schedule.get(question.id);
        items.push({
          question: clone(question),
          review: schedule ? clone(schedule) : null,
          attempts,
          issues
        });
      }
      return practiceV3Success({ items });
    },

    async createPaper(input: PracticeV3CreatePaperInput) {
      const selection = selectPaperQuestions(input);
      if (!selection.ok) return practiceV3Failure(selection.code, selection.message);
      const ids = selection.ids.slice();
      if (input.shuffle) {
        for (let index = ids.length - 1; index > 0; index -= 1) {
          const swapIndex = Math.floor(Math.random() * (index + 1));
          const currentValue = ids[index]!;
          ids[index] = ids[swapIndex]!;
          ids[swapIndex] = currentValue;
        }
      }
      const timestamp = isoNow();
      const paperId = `paper_${state.sequence.paper++}`;
      const sourceFilter: PracticeV3SourceFilter = {
        source: input.source,
        ...(input.count !== undefined ? { count: input.count } : {}),
        ...(input.budgetSeconds !== undefined ? { budgetSeconds: input.budgetSeconds } : {}),
        ...(input.subject ? { subject: input.subject } : {}),
        ...(input.module ? { module: input.module } : {}),
        ...(input.chapter ? { chapter: input.chapter } : {}),
        ...(input.topic ? { topic: input.topic } : {}),
        ...(input.types && input.types.length > 0 ? { types: [...input.types] } : {}),
        ...(input.studySetId ? { studySetId: input.studySetId } : {}),
        ...(input.blackboardBatchId ? { blackboardBatchId: input.blackboardBatchId } : {}),
        ...(input.questionIds ? { questionIds: [...input.questionIds] } : {}),
        ...(input.shuffle ? { shuffle: true } : {}),
        ...(input.title ? { title: input.title } : {})
      };
      const paper: PracticeV3Paper = {
        id: paperId,
        title: selection.title,
        mode: selection.mode,
        sourceFilter,
        blackboardBatchId: selection.batchId,
        judged: false,
        draftVersion: 1,
        score: 0,
        totalScore: 0,
        startedAt: timestamp,
        finishedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      state.papers.push(paper);
      ids.forEach((questionId, index) => {
        const question = findQuestion(questionId);
        if (!question) return;
        state.items.push({
          id: `item_${state.sequence.item++}`,
          paperId,
          questionId,
          position: index + 1,
          snapshot: clone(question),
          userAnswer: '',
          excludedOptions: [],
          answerImages: [],
          autoVerdict: null,
          effectiveVerdict: null,
          gradingComment: '',
          activeSeconds: 0,
          timingCoverage: 'full',
          tagIds: [],
          notes: [],
          corrections: [],
          updatedAt: timestamp
        });
      });
      return practiceV3Success(buildPaperDetail(paper, false));
    },

    async getPaper(paperId: string, options: PracticeV3GetPaperOptions = {}) {
      const paper = findPaper(paperId);
      if (!paper) return practiceV3Failure('NOT_FOUND', '练习卷不存在');
      let includeAnswers = paper.judged;
      if (options.includeAnswers !== undefined) {
        if (options.includeAnswers && !paper.judged) {
          return practiceV3Failure('PAPER_NOT_JUDGED', '练习卷尚未交卷，不能查看答案');
        }
        includeAnswers = options.includeAnswers;
      }
      return practiceV3Success(buildPaperDetail(paper, includeAnswers));
    },

    async saveDraft(paperId: string, input: PracticeV3SaveDraftInput) {
      const paper = findPaper(paperId);
      if (!paper) return practiceV3Failure('NOT_FOUND', '练习卷不存在');
      if (paper.judged) {
        return practiceV3Failure('PAPER_ALREADY_JUDGED', '练习卷已交卷，草稿只读');
      }
      if (
        input.expectedDraftVersion !== undefined &&
        input.expectedDraftVersion !== paper.draftVersion
      ) {
        return practiceV3Failure('DRAFT_VERSION_CONFLICT', '草稿版本已更新，请刷新后重试');
      }
      if (input.items.length > 200) {
        return practiceV3Failure('LIMIT_EXCEEDED', '草稿题目数量超过上限');
      }
      const timestamp = isoNow();
      const seen = new Set<string>();

      for (const draftItem of input.items) {
        if (seen.has(draftItem.questionId)) {
          return practiceV3Failure('INVALID_INPUT', '草稿中存在重复题目');
        }
        seen.add(draftItem.questionId);
        const item = currentPaperItem(paperId, draftItem.questionId);
        if (!item) return practiceV3Failure('NOT_FOUND', '题目不在当前练习卷中');
        const optionCount = item.snapshot.options.length;

        const answerResult = normalizeUserAnswerInput(
          draftItem.userAnswer,
          item.snapshot.type,
          item.userAnswer
        );
        if (!answerResult.ok) return practiceV3Failure('INVALID_INPUT', answerResult.message);
        item.userAnswer = answerResult.value;

        const excludedResult = normalizeExcludedInput(
          draftItem.excludedOptions,
          optionCount,
          item.excludedOptions
        );
        if (!excludedResult.ok) return practiceV3Failure('INVALID_INPUT', excludedResult.message);
        item.excludedOptions = excludedResult.value;

        if (draftItem.answerImages !== undefined) {
          if (draftItem.answerImages.length > PRACTICE_V3_MAX_ANSWER_IMAGES) {
            return practiceV3Failure('LIMIT_EXCEEDED', '每题最多 3 张手写图');
          }
          if (item.snapshot.type === 'single' || item.snapshot.type === 'multi') {
            if (draftItem.answerImages.length > 0) {
              return practiceV3Failure('INVALID_INPUT', '选择题不支持手写图');
            }
          }
          item.answerImages = Array.from(
            new Set(draftItem.answerImages.map((ref) => ref.trim()).filter(Boolean))
          );
        }

        if (draftItem.tagIds !== undefined) {
          const resolved: string[] = [];
          for (const ref of draftItem.tagIds) {
            const tag = resolveTagRef(ref);
            if (!tag) return practiceV3Failure('NOT_FOUND', `标签不存在：${ref}`);
            if (tag.archived) return practiceV3Failure('INVALID_INPUT', '不能使用已归档标签');
            if (!resolved.includes(tag.id)) resolved.push(tag.id);
          }
          item.tagIds = resolved;
        }

        if (draftItem.activeSeconds !== undefined) {
          item.activeSeconds = Math.max(0, Math.round(draftItem.activeSeconds * 1000) / 1000);
        }
        if (draftItem.timingCoverage !== undefined) {
          item.timingCoverage = draftItem.timingCoverage;
        }

        const upsertByKind = (kind: 'note' | 'summary', value: string): void => {
          const existing = [...item.notes]
            .reverse()
            .find((note) => note.kind === kind && note.actor === 'user');
          if (!existing) {
            if (!value.trim()) return;
            item.notes.push({
              id: `note_${state.sequence.note++}`,
              paperId,
              questionId: item.questionId,
              kind,
              quoteText: '',
              body: value,
              issueId: null,
              actor: 'user',
              archived: false,
              toIssue: false,
              createdAt: timestamp,
              updatedAt: timestamp
            });
            return;
          }
          existing.body = value;
          existing.archived = value.trim() === '';
          existing.updatedAt = timestamp;
        };
        if (draftItem.note !== undefined) upsertByKind('note', draftItem.note);
        if (draftItem.summaryNote !== undefined) upsertByKind('summary', draftItem.summaryNote);

        if (draftItem.notes !== undefined) {
          if (draftItem.notes.length > 100) {
            return practiceV3Failure('LIMIT_EXCEEDED', '单题批注数量超过上限');
          }
          for (const noteInput of draftItem.notes) {
            if (noteInput.id) {
              const existing = item.notes.find((note) => note.id === noteInput.id);
              if (!existing) return practiceV3Failure('NOT_FOUND', '批注不存在');
              if (existing.actor !== 'user') {
                return practiceV3Failure('INVALID_INPUT', '不能编辑 Agent 批注');
              }
              if (noteInput.kind !== undefined) existing.kind = noteInput.kind;
              if (noteInput.quoteText !== undefined) existing.quoteText = noteInput.quoteText;
              if (noteInput.body !== undefined) {
                existing.body = noteInput.body;
                existing.archived = noteInput.body.trim() === '';
              }
              if (noteInput.toIssue !== undefined) existing.toIssue = noteInput.toIssue;
              existing.updatedAt = timestamp;
              continue;
            }
            if (!(noteInput.body ?? '').trim()) continue;
            item.notes.push({
              id: `note_${state.sequence.note++}`,
              paperId,
              questionId: item.questionId,
              kind: noteInput.kind ?? 'note',
              quoteText: noteInput.quoteText ?? '',
              body: noteInput.body ?? '',
              issueId: null,
              actor: 'user',
              archived: false,
              toIssue: noteInput.toIssue === true,
              createdAt: timestamp,
              updatedAt: timestamp
            });
          }
        }
        item.updatedAt = timestamp;
      }

      paper.draftVersion += 1;
      paper.updatedAt = timestamp;
      return practiceV3Success({
        paperId,
        draftVersion: paper.draftVersion,
        updatedAt: timestamp,
        answersIncluded: false as const,
        items: paperItems(paperId)
          .slice()
          .sort((left, right) => left.position - right.position)
          .map((item) => toPaperItemView(item, false))
      });
    },

    async uploadAnswerImage(input: PracticeV3ImageUploadInput) {
      let dataUrl = input.dataUrl?.trim() ?? '';
      let mimeType = input.mimeType?.trim() ?? '';
      if (!dataUrl && input.imageBase64) {
        const guessed = mimeType || 'image/png';
        dataUrl = `data:${guessed};base64,${input.imageBase64}`;
      }
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/i);
      if (!match) {
        const looksLikeImage = /^image\/(png|jpeg|webp)$/i.test(mimeType);
        return practiceV3Failure(
          looksLikeImage ? 'INVALID_INPUT' : 'UNSUPPORTED_IMAGE_TYPE',
          '仅支持 PNG、JPEG 或 WEBP 图片'
        );
      }
      mimeType = (match[1] ?? 'image/png').toLowerCase();
      const base64 = match[2] ?? '';
      const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
      const bytes = Math.floor((base64.length * 3) / 4) - padding;
      if (bytes > PRACTICE_V3_IMAGE_MAX_BYTES) {
        return practiceV3Failure('IMAGE_TOO_LARGE', '单张图片不能超过 10 MiB');
      }
      const sha256 = await digestSha256(dataUrl);
      const assetId = `img_${sha256}`;
      const extension =
        mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
      const existing = state.assets.get(assetId);
      if (existing) {
        return practiceV3Success({ ...clone(existing), deduped: true });
      }
      const asset: PracticeV3ImageAsset = {
        assetId,
        relPath: `assets/practice-v3/${assetId}.${extension}`,
        mimeType: mimeType as PracticeV3ImageAsset['mimeType'],
        bytes,
        width: 1,
        height: 1,
        sha256,
        deduped: false,
        createdAt: isoNow()
      };
      state.assets.set(assetId, asset);
      state.assets.set(asset.relPath, asset);
      return practiceV3Success(clone(asset));
    },

    async submitPaper(paperId: string, input?: PracticeV3SubmitPaperInput) {
      const paper = findPaper(paperId);
      if (!paper) return practiceV3Failure('NOT_FOUND', '练习卷不存在');
      if (paper.judged) return practiceV3Failure('PAPER_ALREADY_JUDGED', '练习卷已经交卷');
      if (
        input?.expectedDraftVersion !== undefined &&
        input.expectedDraftVersion !== paper.draftVersion
      ) {
        return practiceV3Failure('DRAFT_VERSION_CONFLICT', '草稿版本已更新，请刷新后重试');
      }
      const items = paperItems(paperId)
        .slice()
        .sort((left, right) => left.position - right.position);
      if (items.length === 0) {
        return practiceV3Failure('INVALID_INPUT', '练习卷没有可提交的题目');
      }
      const timestamp = now();
      const timestampIso = timestamp.toISOString();
      const reviewParams = {
        sprintMode: input?.sprintMode ?? state.preferences.sprintMode,
        examDate:
          input && 'examDate' in input ? (input.examDate ?? null) : state.preferences.examDate
      };
      const summary: PracticeV3SubmitSummary = {
        total: items.length,
        correct: 0,
        incorrect: 0,
        partial: 0,
        pending: 0,
        skipped: 0,
        score: 0,
        totalScore: 0,
        issuesCreated: 0,
        issuesReused: 0,
        scheduled: 0,
        graduated: 0
      };
      for (const item of items) {
        const snapshot = item.snapshot;
        const noIdea = item.tagIds.some((tagId) => {
          const tag = findTag(tagId);
          return (
            tagId === PRACTICE_V3_NO_IDEA_TAG_ID ||
            tag?.key.toLowerCase() === PRACTICE_V3_NO_IDEA_TAG_KEY
          );
        });
        const blank = item.userAnswer.trim() === '' && item.answerImages.length === 0;
        let verdict: PracticeV3Verdict;
        if (snapshot.type === 'single' || snapshot.type === 'multi') {
          const selected = parseAnswerCodes(item.userAnswer);
          const expected = parseAnswerCodes(snapshot.answer);
          if (selected.length === 0) {
            verdict = 'incorrect';
          } else if (
            selected.length === expected.length &&
            selected.every((code) => expected.includes(code))
          ) {
            verdict = 'correct';
          } else if (
            snapshot.type === 'multi' &&
            selected.length < expected.length &&
            selected.every((code) => expected.includes(code))
          ) {
            verdict = 'partial';
          } else {
            verdict = 'incorrect';
          }
        } else {
          verdict = blank ? (noIdea ? 'incorrect' : 'skipped') : 'pending';
        }
        item.autoVerdict = verdict;
        item.effectiveVerdict = verdict;
        item.updatedAt = timestampIso;
        if (verdict === 'correct') {
          summary.correct += 1;
          summary.score += 1;
          summary.totalScore += 1;
        } else if (verdict === 'incorrect') {
          summary.incorrect += 1;
          summary.totalScore += 1;
        } else if (verdict === 'partial') {
          summary.partial += 1;
          summary.totalScore += 1;
        } else if (verdict === 'pending') {
          summary.pending += 1;
          summary.totalScore += 1;
        } else {
          summary.skipped += 1;
        }
        const outcome = applyReviewOutcome(item.questionId, verdict, reviewParams);
        if (outcome === 'scheduled') summary.scheduled += 1;
        if (outcome === 'graduated') summary.graduated += 1;

        const activeNotes = item.notes.filter((note) => !note.archived && note.body.trim());
        let issue: PracticeV3Issue | null = null;
        let issueCreated = false;
        const ensureIssue = (
          sourceKind: PracticeV3Issue['sourceKind'],
          quoteText: string
        ): PracticeV3Issue => {
          if (issue) return issue;
          const ensured = ensureIssueForPair(paperId, item, sourceKind, quoteText);
          issue = ensured.issue;
          if (ensured.created) issueCreated = true;
          return issue;
        };
        if (verdict === 'incorrect' || verdict === 'partial') {
          const quote =
            activeNotes.find((note) => note.toIssue && note.quoteText.trim())?.quoteText ??
            activeNotes.find((note) => note.quoteText.trim())?.quoteText ??
            '';
          ensureIssue('auto_wrong', quote);
        }
        for (const note of activeNotes) {
          if (!note.toIssue) continue;
          const target = ensureIssue('user_note', note.quoteText);
          if (note.issueId !== target.id) {
            note.issueId = target.id;
            note.updatedAt = timestampIso;
          }
        }
        if (issue) {
          if (issueCreated) summary.issuesCreated += 1;
          else summary.issuesReused += 1;
        }
      }
      paper.judged = true;
      paper.finishedAt = timestampIso;
      paper.updatedAt = timestampIso;
      paper.draftVersion += 1;
      paper.score = summary.score;
      paper.totalScore = summary.totalScore;
      return practiceV3Success({
        ...buildPaperDetail(paper, true),
        summary
      });
    },

    async recordResults(paperId: string, input: PracticeV3RecordResultsInput) {
      const paper = findPaper(paperId);
      if (!paper) return practiceV3Failure('NOT_FOUND', '练习卷不存在');
      if (!paper.judged) return practiceV3Failure('PAPER_NOT_JUDGED', '交卷后才能回写批改结果');
      if (input.results.length === 0) {
        return practiceV3Failure('INVALID_INPUT', 'results 不能为空');
      }
      const timestampIso = isoNow();
      const result: PracticeV3RecordResultsResult = {
        paperId,
        updated: [],
        unchanged: [],
        skipped: [],
        errors: [],
        paper: clone(paper),
        items: [],
        replayed: false
      };
      for (const entry of input.results) {
        const requested = entry.result ?? entry.verdict;
        if (!requested) {
          result.errors.push({ questionId: entry.questionId, message: '缺少判定结果' });
          continue;
        }
        const item = currentPaperItem(paperId, entry.questionId);
        if (!item) {
          result.errors.push({ questionId: entry.questionId, message: 'paper item not found' });
          continue;
        }
        const current = item.effectiveVerdict;
        if (isDecidedVerdict(current)) {
          if (current === requested) {
            result.unchanged.push({ questionId: entry.questionId, result: requested });
          } else {
            result.skipped.push({
              questionId: entry.questionId,
              reason: 'already_graded',
              current,
              requested
            });
          }
          continue;
        }
        if (current === 'skipped') {
          result.skipped.push({
            questionId: entry.questionId,
            reason: 'already_skipped',
            current,
            requested
          });
          continue;
        }
        item.effectiveVerdict = requested;
        if (entry.comment !== undefined) item.gradingComment = entry.comment;
        item.updatedAt = timestampIso;
        applyReviewOutcome(item.questionId, requested, {
          sprintMode: state.preferences.sprintMode,
          examDate: state.preferences.examDate
        });
        if (isWrongVerdict(requested)) {
          ensureIssueForPair(
            paperId,
            item,
            'agent',
            item.notes.find((note) => note.quoteText.trim())?.quoteText ?? ''
          );
        }
        result.updated.push({ questionId: entry.questionId, result: requested });
      }
      if (result.updated.length > 0) recomputePaperScore(paperId);
      const detail = buildPaperDetail(paper, true);
      result.paper = detail.paper;
      result.items = detail.items;
      return practiceV3Success(result);
    },

    async correctAttempt(paperId: string, input: PracticeV3CorrectAttemptInput) {
      const paper = findPaper(paperId);
      if (!paper) return practiceV3Failure('NOT_FOUND', '练习卷不存在');
      if (!paper.judged) return practiceV3Failure('PAPER_NOT_JUDGED', '交卷后才能改判');
      const item = currentPaperItem(paperId, input.questionId);
      if (!item) return practiceV3Failure('NOT_FOUND', '题目不在当前练习卷中');
      if (item.effectiveVerdict !== input.expectedResult) {
        return practiceV3Failure('CORRECTION_CONFLICT', '当前判定已变化，请刷新后再改判');
      }
      if (input.correctedResult === input.expectedResult) {
        return practiceV3Failure('INVALID_INPUT', '改判结果必须与原判定不同');
      }
      const timestampIso = isoNow();
      const revision =
        item.corrections.reduce((max, entry) => Math.max(max, entry.revision), 0) + 1;
      const correction: PracticeV3Correction = {
        id: `corr_${state.sequence.correction++}`,
        paperId,
        questionId: item.questionId,
        revision,
        expectedResult: input.expectedResult,
        correctedResult: input.correctedResult,
        reason: input.reason,
        operator: input.operator ?? 'agent',
        createdAt: timestampIso
      };
      item.corrections.push(correction);
      item.effectiveVerdict = input.correctedResult;
      item.updatedAt = timestampIso;
      applyReviewOutcome(item.questionId, input.correctedResult, {
        sprintMode: state.preferences.sprintMode,
        examDate: state.preferences.examDate
      });
      recomputePaperScore(paperId);
      const latestPaper = latestJudgedPaperForQuestion(item.questionId);
      const review = state.schedule.get(item.questionId);
      return practiceV3Success({
        paperId,
        correction: clone(correction),
        item: toPaperItemView(item, true),
        paper: clone(paper),
        scheduleUpdated: latestPaper?.id === paperId,
        review: review ? clone(review) : null
      });
    },

    async listIssues(filter: PracticeV3IssueFilter = {}) {
      const page = Math.max(1, Math.floor(filter.page ?? 1));
      const pageSize = Math.min(
        200,
        Math.max(1, Math.floor(filter.pageSize ?? filter.limit ?? 50))
      );
      const filtered = state.issues
        .filter((issue) => {
          if (filter.status && filter.status !== 'all' && issue.status !== filter.status) {
            return false;
          }
          if (filter.paperId !== undefined && issue.paperId !== filter.paperId) return false;
          if (filter.questionId !== undefined && issue.questionId !== filter.questionId) {
            return false;
          }
          if (filter.subject) {
            const question = findQuestion(issue.questionId);
            if (!question || question.subject !== filter.subject) return false;
          }
          if (filter.tag) {
            const tag = resolveTagRef(filter.tag);
            const item =
              (issue.paperId ? currentPaperItem(issue.paperId, issue.questionId) : undefined) ??
              latestJudgedItemForQuestion(issue.questionId);
            if (!tag || !item?.tagIds.includes(tag.id)) return false;
          }
          if (filter.hasNote === true) {
            const item =
              (issue.paperId ? currentPaperItem(issue.paperId, issue.questionId) : undefined) ??
              latestJudgedItemForQuestion(issue.questionId);
            if (!item?.notes.some((note) => !note.archived && note.body.trim())) return false;
          }
          return true;
        })
        .slice()
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((issue) => assembleIssue(issue));
      const total = filtered.length;
      const start = (page - 1) * pageSize;
      return practiceV3Success({
        items: filtered.slice(start, start + pageSize),
        total,
        page,
        pageSize
      });
    },

    async createIssue(input: PracticeV3CreateIssueInput) {
      const question = findQuestion(input.questionId);
      if (!question) return practiceV3Failure('NOT_FOUND', '题目不存在');
      const issue = createIssueRecord({
        questionId: question.id,
        paperId: input.paperId ?? null,
        questionText: input.questionText?.trim() || question.stem,
        quoteText: input.quoteText ?? '',
        sourceKind: input.sourceKind ?? 'manual'
      });
      if (input.noteId && input.paperId) {
        const item = currentPaperItem(input.paperId, question.id);
        const note = item?.notes.find((entry) => entry.id === input.noteId);
        if (note) note.issueId = issue.id;
      }
      return practiceV3Success(assembleIssue(issue));
    },

    async updateIssue(issueId: string, input: PracticeV3UpdateIssueInput) {
      const issue = state.issues.find((entry) => entry.id === issueId);
      if (!issue) return practiceV3Failure('NOT_FOUND', '疑问不存在');
      if (issue.version !== input.expectedVersion) {
        return practiceV3Failure('VERSION_CONFLICT', '疑问版本已更新，请刷新后重试');
      }
      const timestamp = isoNow();
      if (input.status) issue.status = input.status;
      const replyInput =
        input.reply !== undefined
          ? typeof input.reply === 'string'
            ? { body: input.reply, actor: input.actor ?? 'user' }
            : { body: input.reply.body, actor: input.reply.actor ?? input.actor ?? 'user' }
          : input.body
            ? { body: input.body, actor: input.actor ?? 'user' }
            : null;
      if (replyInput && replyInput.body.trim()) {
        state.replies.push({
          id: `reply_${state.sequence.reply++}`,
          issueId: issue.id,
          body: replyInput.body.trim(),
          actor: replyInput.actor,
          createdAt: timestamp
        });
        if (!input.status && issue.status === 'pending' && replyInput.actor === 'agent') {
          issue.status = 'answered';
        }
      }
      issue.version += 1;
      issue.updatedAt = timestamp;
      return practiceV3Success(assembleIssue(issue));
    },

    async getBlackboard(query: PracticeV3BlackboardQuery = {}) {
      if (query.batchId && !state.batches.some((batch) => batch.id === query.batchId)) {
        return practiceV3Failure('NOT_FOUND', '黑板批次不存在');
      }
      const currentBatchId =
        query.batchId ??
        state.batches
          .filter((batch) => batch.status === 'active')
          .slice()
          .sort((left, right) => {
            if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
            return left.id.localeCompare(right.id);
          })[0]?.id ??
        null;
      return practiceV3Success(buildBlackboard(currentBatchId, query.includeArchived === true));
    },

    async manageBlackboard(input: PracticeV3ManageBlackboardInput) {
      const timestamp = isoNow();
      const batchById = (id: string | undefined): PracticeV3BlackboardBatch | undefined =>
        id ? state.batches.find((entry) => entry.id === id) : undefined;
      const affectedBatchId = (): string | null =>
        input.batchId ?? state.batches.find((batch) => batch.status === 'active')?.id ?? null;
      let batch: PracticeV3BlackboardBatch | undefined = batchById(input.batchId);
      let affected = 0;

      const pinItems = (targetBatchId: string): void => {
        let maxPosition = state.cards
          .filter((card) => card.batchId === targetBatchId)
          .reduce((max, card) => Math.max(max, card.position), 0);
        const items: PracticeV3PinItem[] = [
          ...(input.items ?? []),
          ...(input.questionIds ?? []).map((questionId): PracticeV3PinItem => ({ questionId })),
          ...(input.issueIds ?? []).map((issueId): PracticeV3PinItem => ({ issueId }))
        ];
        for (const pin of items) {
          let questionId = pin.questionId;
          const issueId = pin.issueId ?? null;
          if (!questionId && issueId) {
            const issue = state.issues.find((entry) => entry.id === issueId);
            questionId = issue?.questionId;
          }
          if (!questionId || !findQuestion(questionId)) continue;
          const duplicate = state.cards.some(
            (card) => card.batchId === targetBatchId && card.questionId === questionId
          );
          if (duplicate) continue;
          maxPosition += 1;
          state.cards.push({
            id: `card_${state.sequence.card++}`,
            batchId: targetBatchId,
            issueId,
            questionId,
            position: pin.position ?? maxPosition,
            compareNote: (pin.compareNote ?? pin.summary ?? '').trim(),
            pinnedBy: pin.pinnedBy ?? input.pinnedBy ?? input.createdBy ?? 'user',
            resolvedAt: null,
            createdAt: timestamp
          });
          affected += 1;
        }
      };

      if (
        batch &&
        input.action !== 'create_batch' &&
        input.expectedVersion !== undefined &&
        batch.version !== input.expectedVersion
      ) {
        return practiceV3Failure('VERSION_CONFLICT', '黑板批次版本已更新', {
          batchId: batch.id,
          expected: input.expectedVersion,
          current: batch.version
        });
      }

      switch (input.action) {
        case 'create_batch': {
          const maxSortOrder = state.batches.reduce(
            (max, entry) => Math.max(max, entry.sortOrder),
            0
          );
          const created: PracticeV3BlackboardBatch = {
            id: `batch_${state.sequence.batch++}`,
            title: input.title?.trim() || '未命名批次',
            summary: input.summary?.trim() ?? '',
            category: input.category?.trim() ?? '',
            sortOrder: input.sortOrder ?? maxSortOrder + 1,
            status: 'active',
            createdBy: input.createdBy ?? 'user',
            version: 1,
            createdAt: timestamp,
            updatedAt: timestamp
          };
          state.batches.push(created);
          batch = created;
          if (input.items || input.questionIds || input.issueIds) pinItems(created.id);
          affected += 1;
          break;
        }
        case 'update_batch': {
          if (!batch) return practiceV3Failure('NOT_FOUND', '黑板批次不存在');
          if (input.expectedVersion !== undefined && batch.version !== input.expectedVersion) {
            return practiceV3Failure('VERSION_CONFLICT', '黑板批次版本已更新');
          }
          if (input.title !== undefined) batch.title = input.title.trim() || batch.title;
          if (input.summary !== undefined) batch.summary = input.summary.trim();
          if (input.category !== undefined) batch.category = input.category.trim();
          if (input.sortOrder !== undefined) batch.sortOrder = input.sortOrder;
          if (input.status !== undefined) batch.status = input.status;
          batch.version += 1;
          batch.updatedAt = timestamp;
          affected = 1;
          break;
        }
        case 'archive_batch': {
          if (!batch) return practiceV3Failure('NOT_FOUND', '黑板批次不存在');
          batch.status = 'archived';
          batch.version += 1;
          batch.updatedAt = timestamp;
          affected = 1;
          break;
        }
        case 'pin': {
          if (!batch) {
            if (!input.title?.trim()) {
              return practiceV3Failure('INVALID_INPUT', '请选择目标批次或填写新批次标题');
            }
            const created: PracticeV3BlackboardBatch = {
              id: `batch_${state.sequence.batch++}`,
              title: input.title.trim(),
              summary: input.summary?.trim() ?? '',
              category: input.category?.trim() ?? '',
              sortOrder:
                input.sortOrder ??
                state.batches.reduce((max, entry) => Math.max(max, entry.sortOrder), 0) + 1,
              status: 'active',
              createdBy: input.createdBy ?? 'user',
              version: 1,
              createdAt: timestamp,
              updatedAt: timestamp
            };
            state.batches.push(created);
            batch = created;
          }
          pinItems(batch.id);
          batch.version += 1;
          batch.updatedAt = timestamp;
          break;
        }
        case 'unpin': {
          const cardIds = new Set(input.cardIds ?? []);
          const questionIds = new Set(input.questionIds ?? []);
          const issueIds = new Set(input.issueIds ?? []);
          const before = state.cards.length;
          state.cards = state.cards.filter((card) => {
            if (input.batchId && card.batchId !== input.batchId) return true;
            if (cardIds.has(card.id)) return false;
            if (card.questionId && questionIds.has(card.questionId)) return false;
            if (card.issueId && issueIds.has(card.issueId)) return false;
            return true;
          });
          affected = before - state.cards.length;
          if (batch && affected > 0) {
            batch.version += 1;
            batch.updatedAt = timestamp;
          }
          break;
        }
        case 'resolve_cards': {
          const cardIds = new Set(input.cardIds ?? []);
          for (const card of state.cards) {
            if (input.batchId && card.batchId !== input.batchId) continue;
            const inScope =
              cardIds.size > 0
                ? cardIds.has(card.id)
                : Boolean(input.batchId && card.batchId === input.batchId);
            if (!inScope || card.resolvedAt !== null) continue;
            card.resolvedAt = timestamp;
            affected += 1;
            if (card.issueId) {
              const linkedIssue = state.issues.find((issue) => issue.id === card.issueId);
              if (linkedIssue && linkedIssue.status !== 'resolved') {
                linkedIssue.status = 'resolved';
                linkedIssue.version += 1;
                linkedIssue.updatedAt = timestamp;
              }
            }
          }
          if (batch && affected > 0) {
            batch.version += 1;
            batch.updatedAt = timestamp;
          }
          break;
        }
        case 'clear_resolved': {
          const before = state.cards.length;
          state.cards = state.cards.filter((card) => {
            if (card.resolvedAt === null) return true;
            if (input.batchId && card.batchId !== input.batchId) return true;
            return false;
          });
          affected = before - state.cards.length;
          if (batch && affected > 0) {
            batch.version += 1;
            batch.updatedAt = timestamp;
          }
          break;
        }
        case 'reorder': {
          if (input.orders) {
            for (const order of input.orders) {
              const card = state.cards.find((entry) => entry.id === order.cardId);
              if (card && (!input.batchId || card.batchId === input.batchId)) {
                card.position = order.position;
                affected += 1;
              }
            }
          }
          if (input.batchId && input.sortOrder !== undefined) {
            const target = batchById(input.batchId);
            if (target) {
              target.sortOrder = input.sortOrder;
              affected += 1;
            }
          }
          if (batch && affected > 0) {
            batch.version += 1;
            batch.updatedAt = timestamp;
          }
          break;
        }
        default:
          return practiceV3Failure('INVALID_INPUT', '不支持的黑板操作');
      }

      const effectiveBatch =
        batch ??
        batchById(affectedBatchId() ?? undefined) ??
        state.batches.find((entry) => entry.status === 'active') ??
        state.batches[0];
      if (!effectiveBatch) {
        return practiceV3Failure('NOT_FOUND', '黑板批次不存在');
      }
      return practiceV3Success({
        view: buildBlackboard(effectiveBatch.id, true),
        batch: clone(effectiveBatch),
        affected,
        replayed: false
      });
    },

    async listTags(filter: PracticeV3ListTagsFilter = {}) {
      const builtinOrder = ['review', 'hesitant', 'guessed', 'no_idea', 'confused'];
      const items = state.tags
        .filter((tag) => filter.includeArchived === true || !tag.archived)
        .slice()
        .sort((left, right) => {
          if (left.archived !== right.archived) return left.archived ? 1 : -1;
          if (left.builtin !== right.builtin) return left.builtin ? -1 : 1;
          const leftOrder = builtinOrder.indexOf(left.key);
          const rightOrder = builtinOrder.indexOf(right.key);
          const leftRank = leftOrder === -1 ? builtinOrder.length : leftOrder;
          const rightRank = rightOrder === -1 ? builtinOrder.length : rightOrder;
          if (leftRank !== rightRank) return leftRank - rightRank;
          if (left.createdAt !== right.createdAt) {
            return left.createdAt.localeCompare(right.createdAt);
          }
          return left.id.localeCompare(right.id);
        })
        .map((tag) => clone(tag));
      return practiceV3Success({ items, total: items.length });
    },

    async saveTag(input: PracticeV3SaveTagInput) {
      if (input.id !== undefined) {
        const tag = findTag(input.id);
        if (!tag) return practiceV3Failure('NOT_FOUND', '标签不存在');
        if (input.key !== undefined && input.key.trim() !== tag.key) {
          if (tag.builtin) {
            return practiceV3Failure('INVALID_INPUT', '内置标签的 key 不能修改');
          }
          const conflict = state.tags.find(
            (entry) => entry.id !== tag.id && entry.key === input.key!.trim()
          );
          if (conflict) return practiceV3Failure('CONFLICT', '标签 key 已存在');
          tag.key = input.key.trim();
        }
        if (input.label !== undefined) {
          const label = input.label.trim();
          if (!label) return practiceV3Failure('INVALID_INPUT', '标签名称不能为空');
          const duplicate = state.tags.some(
            (entry) =>
              entry.id !== tag.id &&
              !entry.archived &&
              normalizeText(entry.label) === normalizeText(label)
          );
          if (duplicate && input.archived !== true) {
            return practiceV3Failure('CONFLICT', '已有同名标签');
          }
          tag.label = label;
        }
        if (input.color !== undefined) {
          const color = input.color.trim();
          if (!color) return practiceV3Failure('INVALID_INPUT', '标签颜色不能为空');
          tag.color = color;
        }
        if (input.shortcut !== undefined) tag.shortcut = input.shortcut.trim().slice(0, 2);
        if (input.archived !== undefined) {
          if (input.archived === false) {
            const duplicate = state.tags.some(
              (entry) =>
                entry.id !== tag.id &&
                !entry.archived &&
                normalizeText(entry.label) === normalizeText(tag.label)
            );
            if (duplicate) return practiceV3Failure('CONFLICT', '已有同名标签');
          }
          tag.archived = input.archived;
        }
        return practiceV3Success(clone(tag));
      }

      const label = input.label?.trim() ?? '';
      if (!label) return practiceV3Failure('INVALID_INPUT', '标签名称不能为空');
      const duplicate = state.tags.some(
        (entry) => !entry.archived && normalizeText(entry.label) === normalizeText(label)
      );
      if (duplicate) return practiceV3Failure('CONFLICT', '已有同名标签');
      const id = `tag_${state.sequence.tag++}`;
      const tag: PracticeV3Tag = {
        id,
        key: input.key?.trim() || `custom_${id}`,
        label,
        color: input.color?.trim() || '#1f6f5c',
        shortcut: input.shortcut?.trim().slice(0, 2) ?? '',
        builtin: false,
        archived: input.archived ?? false,
        createdAt: isoNow()
      };
      state.tags.push(tag);
      return practiceV3Success(clone(tag));
    },

    async listStudySets(filter: { includeArchived?: boolean } = {}) {
      const includeArchived = filter.includeArchived === true;
      const items = state.studySets
        .filter((set) => includeArchived || !set.archived)
        .slice()
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((set) => clone(set));
      return practiceV3Success({ items, total: items.length });
    },

    async saveStudySet(input: PracticeV3SaveStudySetInput) {
      const timestamp = isoNow();
      const rawMembers =
        input.members ??
        (input.questionIds
          ? input.questionIds.map((questionId) => ({ questionId, reason: '' }))
          : undefined);
      const buildMembers = (setId: string): PracticeV3StudySetMember[] => {
        if (!rawMembers) return [];
        const seen = new Set<string>();
        const members: PracticeV3StudySetMember[] = [];
        rawMembers.forEach((member) => {
          if (seen.has(member.questionId) || !findQuestion(member.questionId)) return;
          seen.add(member.questionId);
          members.push({
            studySetId: setId,
            questionId: member.questionId,
            position: members.length + 1,
            reason: (member.reason ?? '').trim()
          });
        });
        return members;
      };

      if (input.id !== undefined) {
        const set = state.studySets.find((entry) => entry.id === input.id);
        if (!set) return practiceV3Failure('NOT_FOUND', '专题不存在');
        if (input.expectedVersion !== undefined && set.version !== input.expectedVersion) {
          return practiceV3Failure('VERSION_CONFLICT', '专题版本已更新');
        }
        if (input.title !== undefined) {
          const title = input.title.trim();
          if (!title) return practiceV3Failure('INVALID_INPUT', '专题名称不能为空');
          set.title = title;
        }
        if (input.description !== undefined) set.description = input.description.trim();
        if (input.slug?.trim()) set.slug = input.slug.trim();
        if (input.archived !== undefined) set.archived = input.archived;
        if (rawMembers) {
          set.members = buildMembers(set.id);
          set.memberCount = set.members.length;
        }
        set.version += 1;
        set.updatedAt = timestamp;
        return practiceV3Success(clone(set));
      }

      const title = input.title?.trim() ?? '';
      if (!title) return practiceV3Failure('INVALID_INPUT', '专题名称不能为空');
      const id = `set_${state.sequence.studySet++}`;
      const members = buildMembers(id);
      const set: PracticeV3StudySetView = {
        id,
        slug: input.slug?.trim() || `set-${id}`,
        title,
        description: input.description?.trim() ?? '',
        archived: input.archived ?? false,
        version: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        memberCount: members.length,
        members
      };
      state.studySets.push(set);
      return practiceV3Success(clone(set));
    },

    async manageReview(input: PracticeV3ManageReviewInput) {
      const questionIds = input.questionId
        ? [input.questionId]
        : Array.from(new Set(input.questionIds ?? []));
      if (questionIds.length === 0) {
        return practiceV3Failure('INVALID_INPUT', '请至少指定一道题目');
      }
      const timestamp = isoNow();
      const items: PracticeV3ManageReviewResult['items'] = [];
      const reviewParams = {
        sprintMode: input.sprintMode ?? state.preferences.sprintMode,
        examDate: input.examDate === undefined ? state.preferences.examDate : input.examDate
      };
      for (const questionId of questionIds) {
        if (!findQuestion(questionId)) {
          return practiceV3Failure('NOT_FOUND', '题目不存在');
        }
        const previous = state.schedule.get(questionId);
        if (input.action === 'remove') {
          state.schedule.delete(questionId);
          items.push({ questionId, dueAt: null, review: null, event: 'removed' });
          continue;
        }
        let dueAt: string;
        let event: PracticeV3ReviewEventType;
        if (input.action === 'reschedule') {
          if (!input.dueAt || Number.isNaN(new Date(input.dueAt).getTime())) {
            return practiceV3Failure('INVALID_INPUT', '请提供有效的复习日期');
          }
          dueAt = new Date(input.dueAt).toISOString();
          event = 'rescheduled';
        } else {
          dueAt = reviewDueAt(reviewIntervalDays(reviewParams));
          event = 'reset';
        }
        const entry: PracticeV3ReviewScheduleEntry = {
          questionId,
          dueAt,
          lastResult: previous?.lastResult ?? 'manual',
          wrongCount: previous?.wrongCount ?? 0,
          updatedAt: timestamp
        };
        state.schedule.set(questionId, entry);
        items.push({ questionId, dueAt, review: clone(entry), event });
      }
      return practiceV3Success({
        action: input.action as PracticeV3ReviewAction,
        affected: items.length,
        items,
        replayed: false
      });
    },

    async getAnalytics() {
      return practiceV3Success(buildAnalytics());
    },

    async getPreferences() {
      return practiceV3Success(clone(state.preferences));
    },

    async savePreferences(input: PracticeV3SavePreferencesInput) {
      const next: PracticeV3Preferences = {
        sprintMode: input.sprintMode ?? state.preferences.sprintMode,
        examDate: input.examDate === undefined ? state.preferences.examDate : input.examDate,
        autoAdvance: input.autoAdvance ?? state.preferences.autoAdvance,
        autoAdvanceDelayMs: input.autoAdvanceDelayMs ?? state.preferences.autoAdvanceDelayMs,
        defaultPaperCount:
          input.defaultPaperCount === undefined
            ? state.preferences.defaultPaperCount
            : input.defaultPaperCount,
        defaultBudgetSeconds:
          input.defaultBudgetSeconds === undefined
            ? state.preferences.defaultBudgetSeconds
            : input.defaultBudgetSeconds,
        defaultSource: input.defaultSource ?? state.preferences.defaultSource,
        updatedAt: isoNow()
      };
      state.preferences = next;
      return practiceV3Success(clone(next));
    },

    async getGradingQueue(filter: PracticeV3GradingQueueFilter = {}) {
      const limit = Math.max(1, Math.floor(filter.limit ?? 50));
      const items: PracticeV3GradingQueueResult['items'] = [];
      for (const paper of state.papers) {
        if (!paper.judged) continue;
        for (const item of paperItems(paper.id)) {
          if (item.effectiveVerdict !== 'pending') continue;
          if (filter.subject && item.snapshot.subject !== filter.subject) continue;
          items.push({
            paperId: paper.id,
            paperTitle: paper.title,
            paperFinishedAt: paper.finishedAt,
            questionId: item.questionId,
            position: item.position,
            snapshot: projectQuestion(item.snapshot, false),
            userAnswer: item.userAnswer,
            excludedOptions: [...item.excludedOptions],
            answerImages: item.answerImages.map((relPath) => {
              const asset = state.assets.get(relPath);
              return {
                relPath,
                absPath: `/mock/${relPath}`,
                assetId: asset?.assetId ?? relPath,
                mimeType: asset?.mimeType ?? 'image/png',
                bytes: asset?.bytes ?? 0,
                width: asset?.width ?? 1,
                height: asset?.height ?? 1,
                sha256: asset?.sha256 ?? ''
              };
            }),
            missingImages: [],
            tags: tagsForItem(item),
            notes: publicNotes(item.notes),
            autoVerdict: item.autoVerdict,
            effectiveVerdict: item.effectiveVerdict,
            gradingComment: item.gradingComment,
            activeSeconds: item.activeSeconds,
            timingCoverage: item.timingCoverage,
            updatedAt: item.updatedAt
          });
        }
      }
      items.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      const limited = items.slice(0, limit);
      return practiceV3Success({ items: limited, total: items.length });
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Paper result helpers shared by Results and tests                           */
/* -------------------------------------------------------------------------- */

export interface PaperResultSummaryView {
  total: number;
  correct: number;
  incorrect: number;
  partial: number;
  pending: number;
  skipped: number;
  unanswered: number;
  decided: number;
  accuracy: number | null;
  score: number;
  totalScore: number;
  activeSeconds: number;
}

export function buildPaperResultSummary(
  items: readonly PracticeV3PaperItemView[]
): PaperResultSummaryView {
  let correct = 0;
  let incorrect = 0;
  let partial = 0;
  let pending = 0;
  let skipped = 0;
  let unanswered = 0;
  let activeSeconds = 0;
  let score = 0;
  let totalScore = 0;
  for (const item of items) {
    activeSeconds += item.activeSeconds;
    const verdict = item.effectiveVerdict ?? item.autoVerdict;
    if (verdict === 'correct') {
      correct += 1;
      score += 1;
      totalScore += 1;
    } else if (verdict === 'incorrect') {
      incorrect += 1;
      totalScore += 1;
    } else if (verdict === 'partial') {
      partial += 1;
      totalScore += 1;
    } else if (verdict === 'pending') {
      pending += 1;
      totalScore += 1;
    } else if (verdict === 'skipped') {
      skipped += 1;
    } else {
      unanswered += 1;
    }
  }
  const decided = correct + incorrect + partial;
  return {
    total: items.length,
    correct,
    incorrect,
    partial,
    pending,
    skipped,
    unanswered,
    decided,
    accuracy: decided > 0 ? correct / decided : null,
    score,
    totalScore,
    activeSeconds
  };
}

export function collectReviewQuestionIds(items: readonly PracticeV3PaperItemView[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    const verdict = item.effectiveVerdict ?? item.autoVerdict;
    if (verdict !== 'correct') ids.push(item.questionId);
  }
  return ids;
}
