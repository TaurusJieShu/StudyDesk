import { PracticeV3Images } from '../../src/renderer/src/modules/practice-v3/PracticeV3Images';
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRACTICE_V3_PREFS,
  PRACTICE_V3_IPC,
  PRACTICE_V3_NO_IDEA_TAG_ID,
  PRACTICE_V3_TABS,
  WEAK_DIAGNOSIS_MIN_QUESTIONS,
  WEAK_DIAGNOSIS_MIN_SAMPLES,
  type BlackboardSnapshotV3,
  type IssueWithContextV3,
  type PaperItemV3,
  type PracticeAnalyticsResult,
  type PracticeV3AnalyticsGroup,
  type PracticeV3Overview,
  type PracticeV3Prefs,
  type PracticeV3QuestionListResult,
  type PracticeV3Result,
  type StudySetV3,
  type TagV3
} from '../../src/renderer/src/modules/practice-v3/types';
import {
  PRACTICE_V3_MEMORY_IDS,
  addLearningDays,
  buildPaperResultSummary,
  collectReviewQuestionIds,
  createInMemoryPracticeV3Client,
  createPracticeV3Client,
  type PracticeV3Bridge,
  type PracticeV3Client
} from '../../src/renderer/src/modules/practice-v3/client';
import {
  PracticeV3ArenaView,
  TagManagerDrawer,
  acceptAnswerImages,
  activeTags,
  addCustomTag,
  applyChoiceSelection,
  applyExcludeToggle,
  archiveCustomTag,
  archivedTags,
  primaryPracticeSource,
  renameCustomTag,
  resolveArenaShortcut,
  restoreCustomTag,
  shouldToggleOptionExclusion,
  summarizeAnswerSheet
} from '../../src/renderer/src/modules/practice-v3/PracticeV3ArenaView';
import {
  PracticeV3ResultsView,
  buildAgentHandoffMarkdown,
  copyTextToClipboard,
  defaultPinBatchChoice,
  formatPercent,
  formatUserAnswer
} from '../../src/renderer/src/modules/practice-v3/PracticeV3ResultsView';
import {
  PracticeV3IssuesFlowView,
  groupIssuesForQueue,
  pinCompareNoteForIssue,
  resolveIssuesFlowShortcut,
  selectIssueAfterResolve,
  stepIssueSelection
} from '../../src/renderer/src/modules/practice-v3/PracticeV3IssuesFlowView';
import {
  PracticeV3BlackboardView,
  allBatchAnswersExpanded,
  cardsForBatch,
  resolvedCardsInBatch,
  sortActiveBatches,
  startBlackboardBatchPaper,
  toggleAllBatchAnswers,
  toggleCardAnswer,
  unresolvedCardIds
} from '../../src/renderer/src/modules/practice-v3/PracticeV3BlackboardView';
import {
  DEFAULT_BANK_FILTER,
  PracticeV3BankView,
  WeakDiagnosisDrawer,
  evaluateWeakDiagnosis,
  formatPercentValue
} from '../../src/renderer/src/modules/practice-v3/PracticeV3BankView';
import {
  PracticeV3Root,
  toDraftItems
} from '../../src/renderer/src/modules/practice-v3/PracticeV3Root';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MODULE_DIR = 'src/renderer/src/modules/practice-v3';
const FIXED_NOW = new Date('2026-12-28T08:00:00.000Z');
const noop = (): void => undefined;

function readModuleFile(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, MODULE_DIR, name), 'utf8');
}

function render(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

function unwrap<T>(result: PracticeV3Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

function makeClient(
  options: Parameters<typeof createInMemoryPracticeV3Client>[0] = {}
): PracticeV3Client {
  return createInMemoryPracticeV3Client({ now: () => FIXED_NOW, ...options });
}

interface Fixtures {
  client: PracticeV3Client;
  overview: PracticeV3Overview;
  tags: TagV3[];
  studySets: StudySetV3[];
  issues: IssueWithContextV3[];
  blackboard: BlackboardSnapshotV3;
  analytics: PracticeAnalyticsResult;
  prefs: PracticeV3Prefs;
  bankPage: PracticeV3QuestionListResult;
}

async function loadFixtures(): Promise<Fixtures> {
  const client = makeClient();
  const [overviewRes, tagsRes, setsRes, issuesRes, boardRes, analyticsRes, prefsRes, bankRes] =
    await Promise.all([
      client.getOverview(),
      client.listTags({ includeArchived: true }),
      client.listStudySets({ includeArchived: true }),
      client.listIssues(),
      client.getBlackboard(),
      client.getAnalytics(),
      client.getPreferences(),
      client.listQuestions({ page: 1, pageSize: 8 })
    ]);
  return {
    client,
    overview: unwrap(overviewRes),
    tags: unwrap(tagsRes).items,
    studySets: unwrap(setsRes).items,
    issues: unwrap(issuesRes).items,
    blackboard: unwrap(boardRes),
    analytics: unwrap(analyticsRes),
    prefs: unwrap(prefsRes),
    bankPage: unwrap(bankRes)
  };
}

function paperItemFixture(
  questionId: string,
  userAnswer: string,
  extra: Partial<PaperItemV3> = {}
): PaperItemV3 {
  const timestamp = FIXED_NOW.toISOString();
  return {
    id: `item_${questionId}`,
    paperId: 'paper_test',
    questionId,
    position: 1,
    snapshot: {
      id: questionId,
      subject: '测试科目',
      type: 'single',
      stem: `测试题干 ${questionId}`,
      options: ['甲', '乙', '丙', '丁'],
      module: '',
      chapter: '',
      topic: '',
      source: '',
      sourceAnchor: null,
      images: [],
      difficulty: 0,
      status: 'reviewed',
      contentRevision: 1,
      dedupeKey: `dedupe_${questionId}`,
      createdAt: timestamp,
      updatedAt: timestamp
    },
    userAnswer,
    excludedOptions: [],
    answerImages: [],
    autoVerdict: null,
    effectiveVerdict: null,
    gradingComment: '',
    activeSeconds: 0,
    timingCoverage: 'full',
    tags: [],
    notes: [],
    corrections: [],
    updatedAt: timestamp,
    ...extra
  };
}

function analyticsGroup(
  dimension: PracticeV3AnalyticsGroup['dimension'],
  label: string,
  overrides: Partial<PracticeV3AnalyticsGroup> = {}
): PracticeV3AnalyticsGroup {
  return {
    dimension,
    key: label,
    label,
    judgedAttempts: 4,
    distinctQuestions: 2,
    correct: 2,
    incorrect: 1,
    partial: 1,
    failed: 2,
    failureRate: 0.5,
    sampleSufficient: false,
    weakness: 'insufficient_sample',
    ...overrides
  };
}

function lockedAnalytics(
  overrides: Partial<PracticeAnalyticsResult> = {}
): PracticeAnalyticsResult {
  return {
    generatedAt: FIXED_NOW.toISOString(),
    overall: {
      totalQuestions: 8,
      activeQuestions: 8,
      archivedQuestions: 0,
      judgedAttempts: 4,
      correct: 2,
      incorrect: 1,
      partial: 1,
      failed: 2,
      failureRate: 0.5,
      pending: 0,
      skipped: 0
    },
    bySubject: [analyticsGroup('subject', '数学基础')],
    byTopic: [],
    byTag: [],
    weakDiagnostics: [analyticsGroup('tag', '不该提前泄露的薄弱项', { key: 'confused' })],
    sampleThresholds: {
      minJudgedAttempts: WEAK_DIAGNOSIS_MIN_SAMPLES,
      minDistinctQuestions: WEAK_DIAGNOSIS_MIN_QUESTIONS,
      weakFailureRate: 0.6
    },
    ...overrides
  };
}

function unlockedAnalytics(): PracticeAnalyticsResult {
  return {
    generatedAt: FIXED_NOW.toISOString(),
    overall: {
      totalQuestions: 10,
      activeQuestions: 10,
      archivedQuestions: 0,
      judgedAttempts: 6,
      correct: 3,
      incorrect: 2,
      partial: 1,
      failed: 3,
      failureRate: 0.5,
      pending: 0,
      skipped: 0
    },
    bySubject: [
      analyticsGroup('subject', '计算机基础', {
        judgedAttempts: 6,
        distinctQuestions: 4,
        correct: 3,
        incorrect: 2,
        partial: 1,
        failed: 3,
        failureRate: 0.5,
        sampleSufficient: true,
        weakness: 'stable'
      })
    ],
    byTopic: [],
    byTag: [
      analyticsGroup('tag', '易混淆', {
        key: 'confused',
        id: 'tag_builtin_confused',
        judgedAttempts: 3,
        distinctQuestions: 3,
        correct: 1,
        incorrect: 2,
        partial: 0,
        failed: 2,
        failureRate: 0.67,
        sampleSufficient: true,
        weakness: 'weak'
      })
    ],
    weakDiagnostics: [
      analyticsGroup('tag', '易混淆', {
        key: 'confused',
        id: 'tag_builtin_confused',
        judgedAttempts: 3,
        distinctQuestions: 3,
        correct: 1,
        incorrect: 2,
        partial: 0,
        failed: 2,
        failureRate: 0.67,
        sampleSufficient: true,
        weakness: 'weak'
      })
    ],
    sampleThresholds: {
      minJudgedAttempts: WEAK_DIAGNOSIS_MIN_SAMPLES,
      minDistinctQuestions: WEAK_DIAGNOSIS_MIN_QUESTIONS,
      weakFailureRate: 0.6
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Root shell & client contract                                               */
/* -------------------------------------------------------------------------- */

describe('Practice V3 root shell and client bridges', () => {
  it('renders the four top-level views and the legacy comparison slot', () => {
    const client = makeClient({ seed: false });
    const html = render(
      createElement(PracticeV3Root, {
        client,
        onSwitchLegacy: noop
      })
    );
    expect(html).toContain('data-testid="pv3-root"');
    for (const tab of PRACTICE_V3_TABS) {
      expect(html).toContain(tab.label);
    }
    expect(html).toContain('切换原版对照');
    expect((html.match(/role="tab"/g) ?? []).length).toBe(4);
    expect(html).toContain('data-tab="arena"');
    expect(html).toContain('data-tab="issues"');
    expect(html).toContain('data-tab="blackboard"');
    expect(html).toContain('data-tab="bank"');
    expect(html).toContain('极速闭环 · 刷题与复盘');
    expect(html).not.toContain('Practice V3');
  });

  it('opens on the requested initial tab', () => {
    const html = render(
      createElement(PracticeV3Root, {
        client: makeClient({ seed: false }),
        initialTab: 'issues'
      })
    );
    expect(html).toContain('data-testid="pv3-issues-flow"');
    expect(html).toContain('暂无疑问');
  });

  it('keeps the IPC channel list aligned with the frozen shared contract', () => {
    expect(PRACTICE_V3_IPC).toMatchObject({
      overview: 'practice-v3:overview',
      createPaper: 'practice-v3:create-paper',
      saveDraft: 'practice-v3:save-draft',
      submitPaper: 'practice-v3:submit-paper',
      getBlackboard: 'practice-v3:get-blackboard',
      manageBlackboard: 'practice-v3:manage-blackboard',
      saveTag: 'practice-v3:save-tag',
      analytics: 'practice-v3:analytics',
      savePreferences: 'practice-v3:save-preferences'
    });
    expect(Object.keys(PRACTICE_V3_IPC).length).toBe(24);
    expect(PRACTICE_V3_MEMORY_IDS.tag.noIdea).toBe(PRACTICE_V3_NO_IDEA_TAG_ID);
  });

  it('keeps the bank root free of exam-specific copy', () => {
    const html = render(
      createElement(PracticeV3Root, {
        client: makeClient({ seed: false }),
        initialTab: 'bank'
      })
    );
    expect(html).toContain('错题视角');
    expect(html).not.toContain('408');
    expect(html).not.toContain('考研');
  });

  it('prefers the preload bridge and normalizes raw payloads and errors', async () => {
    const overview = unwrap(await makeClient().getOverview());
    const bridge = {
      getOverview: async () => overview,
      listTags: async () => ({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'offline', retryable: true, status: 500 }
      })
    } as unknown as Partial<PracticeV3Bridge>;
    const client = createPracticeV3Client({ bridge });
    expect(client.transport).toBe('ipc');
    const normalized = await client.getOverview();
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.data.questions.due).toBe(5);
    const error = await client.listTags();
    expect(error.ok).toBe(false);
    if (!error.ok) {
      expect(error.error.code).toBe('INTERNAL_ERROR');
      expect(error.error.message).toBe('offline');
    }
    const missing = await client.getAnalytics();
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('INTERNAL_ERROR');
  });

  it('falls back to the deterministic in-memory client for Node tests', async () => {
    const client = createPracticeV3Client({ mock: { now: () => FIXED_NOW } });
    expect(client.transport).toBe('mock');
    const overview = unwrap(await client.getOverview());
    expect(overview.questions).toEqual({
      total: 16,
      active: 16,
      archived: 0,
      due: 5,
      scheduled: 0,
      fresh: 5,
      mastered: 6
    });
    expect(overview.issues).toEqual({ total: 5, pending: 2, answered: 2, resolved: 1 });
    expect(overview.blackboard.activeBatchCount).toBe(3);
    expect(overview.studies).toEqual({ studySetCount: 3, tagCount: 6 });
  });
});

/* -------------------------------------------------------------------------- */
/* Arena — single-choice auto next                                            */
/* -------------------------------------------------------------------------- */

describe('Arena — single-choice auto-advance', () => {
  it('advances to the next question only when the optional switch is on', () => {
    const items = [
      paperItemFixture('q1', ''),
      paperItemFixture('q2', ''),
      paperItemFixture('q3', '')
    ];
    const auto = applyChoiceSelection({
      type: 'single',
      selected: [],
      excluded: [],
      code: 'b',
      autoAdvanceSingle: true,
      items,
      currentIndex: 0
    });
    expect(auto.selected).toEqual(['B']);
    expect(auto.excluded).toEqual([]);
    expect(auto.shouldAdvance).toBe(true);
    expect(auto.nextIndex).toBe(1);

    const manual = applyChoiceSelection({
      type: 'single',
      selected: [],
      excluded: [],
      code: 'B',
      autoAdvanceSingle: false,
      items,
      currentIndex: 0
    });
    expect(manual.selected).toEqual(['B']);
    expect(manual.shouldAdvance).toBe(false);
    expect(manual.nextIndex).toBe(0);
  });

  it('skips already answered questions and stays put when nothing unanswered remains', () => {
    const items = [
      paperItemFixture('q1', ''),
      paperItemFixture('q2', 'A'),
      paperItemFixture('q3', 'A'),
      paperItemFixture('q4', '')
    ];
    const result = applyChoiceSelection({
      type: 'single',
      selected: [],
      excluded: [],
      code: 'C',
      autoAdvanceSingle: true,
      items,
      currentIndex: 0
    });
    expect(result.nextIndex).toBe(3);

    const tail = applyChoiceSelection({
      type: 'single',
      selected: [],
      excluded: [],
      code: 'C',
      autoAdvanceSingle: true,
      items: [paperItemFixture('q1', ''), paperItemFixture('q2', 'A')],
      currentIndex: 0
    });
    expect(tail.shouldAdvance).toBe(true);
    expect(tail.nextIndex).toBe(0);
  });

  it('keeps multi-select in place while toggling choices', () => {
    const items = [paperItemFixture('q1', '')];
    const added = applyChoiceSelection({
      type: 'multi',
      selected: ['A'],
      excluded: [2],
      code: 'C',
      autoAdvanceSingle: true,
      items,
      currentIndex: 0
    });
    expect(added.selected).toEqual(['A', 'C']);
    expect(added.excluded).toEqual([]);
    expect(added.shouldAdvance).toBe(false);
    expect(added.nextIndex).toBe(0);

    const removed = applyChoiceSelection({
      type: 'multi',
      selected: ['A', 'C'],
      excluded: [],
      code: 'A',
      autoAdvanceSingle: true
    });
    expect(removed.selected).toEqual(['C']);
  });

  it('renders the auto-next switch state and first question in the active arena', async () => {
    const fixtures = await loadFixtures();
    const paper = unwrap(await fixtures.client.createPaper({ source: 'due' }));
    const common = {
      overview: fixtures.overview,
      paper,
      tags: fixtures.tags,
      onStartPaper: noop,
      onPatchItem: noop,
      onSubmitPaper: noop,
      onSetPrefs: noop,
      onSaveTag: noop
    };
    const htmlOn = render(
      createElement(PracticeV3ArenaView, {
        ...common,
        prefs: { ...fixtures.prefs, autoAdvance: true }
      })
    );
    expect(htmlOn).toContain('data-testid="pv3-arena"');
    expect(htmlOn).toContain('role="switch" aria-checked="true"');
    expect(htmlOn).toContain('单选自动下一题');
    expect(htmlOn).toContain(paper.items[0]!.snapshot.stem);
    expect(htmlOn).toContain('1 / 5');

    const htmlOff = render(
      createElement(PracticeV3ArenaView, {
        ...common,
        prefs: { ...fixtures.prefs, autoAdvance: false }
      })
    );
    expect(htmlOff).toContain('role="switch" aria-checked="false"');
  });

  it('resolves A–F, arrow keys, overlays and editable targets safely', () => {
    const base = {
      editableTarget: false,
      overlayOpen: false,
      optionCount: 4,
      type: 'single' as const
    };
    expect(resolveArenaShortcut({ ...base, key: 'b' })).toEqual({ kind: 'select', code: 'B' });
    expect(resolveArenaShortcut({ ...base, key: 'D' })).toEqual({ kind: 'select', code: 'D' });
    expect(resolveArenaShortcut({ ...base, key: 'F' })).toBeNull();
    expect(resolveArenaShortcut({ ...base, key: 'ArrowLeft' })).toEqual({ kind: 'previous' });
    expect(resolveArenaShortcut({ ...base, key: 'ArrowRight' })).toEqual({ kind: 'next' });
    expect(resolveArenaShortcut({ ...base, key: 'b', editableTarget: true })).toBeNull();
    expect(resolveArenaShortcut({ ...base, key: 'b', overlayOpen: true })).toBeNull();
    expect(resolveArenaShortcut({ ...base, key: 'Escape', overlayOpen: true })).toEqual({
      kind: 'close-overlay'
    });
    expect(resolveArenaShortcut({ ...base, key: 'b', metaKey: true })).toBeNull();
    expect(resolveArenaShortcut({ ...base, key: 'b', isComposing: true })).toBeNull();
  });

  it('renders the overview with due count, recent performance and study snapshot', async () => {
    const fixtures = await loadFixtures();
    expect(primaryPracticeSource(fixtures.overview)).toBe('due');
    const html = render(
      createElement(PracticeV3ArenaView, {
        overview: fixtures.overview,
        paper: null,
        tags: fixtures.tags,
        prefs: fixtures.prefs,
        onStartPaper: noop,
        onPatchItem: noop,
        onSubmitPaper: noop,
        onSetPrefs: noop,
        onSaveTag: noop
      })
    );
    expect(html).toContain('开始今日到期（5 题）');
    expect(html).toContain('今日待复习');
    expect(html).toContain('错题回炉');
    expect(html).toContain('今日到期 5 · 待复习 0');
    expect(html).toContain('近期表现');
    expect(html).toContain('学习快照');
    expect(html).toContain('待消化疑问');
    expect(html).toContain('开启后，单选题按下选项即跳到下一道未作答题目');
  });
});

/* -------------------------------------------------------------------------- */
/* Arena — right-click exclusion                                              */
/* -------------------------------------------------------------------------- */

describe('Arena — right-click exclusion', () => {
  it('toggles excluded option indices and removes the option from selection', () => {
    expect(applyExcludeToggle({ selected: ['A', 'B'], excluded: [] }, 0)).toEqual({
      selected: ['B'],
      excluded: [0]
    });
    expect(applyExcludeToggle({ selected: ['B'], excluded: [0] }, 0)).toEqual({
      selected: ['B'],
      excluded: []
    });
    expect(applyExcludeToggle({ selected: ['A'], excluded: [2] }, 3)).toEqual({
      selected: ['A'],
      excluded: [2, 3]
    });
  });

  it('only treats mouse right-click and macOS ctrl+click as exclusion gestures', () => {
    expect(shouldToggleOptionExclusion({ button: 2 })).toBe(true);
    expect(shouldToggleOptionExclusion({ button: 0, ctrlKey: true })).toBe(true);
    expect(shouldToggleOptionExclusion({ button: 0 })).toBe(false);
    expect(shouldToggleOptionExclusion({ button: 0, pointerType: 'touch' })).toBe(false);
    expect(shouldToggleOptionExclusion({ button: 2, pointerType: 'touch' })).toBe(false);
  });

  it('renders selected and excluded option states in the arena', async () => {
    const fixtures = await loadFixtures();
    const paper = unwrap(await fixtures.client.createPaper({ source: 'due' }));
    paper.items[0] = {
      ...paper.items[0]!,
      userAnswer: 'AB',
      excludedOptions: [2]
    };
    const html = render(
      createElement(PracticeV3ArenaView, {
        overview: fixtures.overview,
        paper,
        tags: fixtures.tags,
        prefs: fixtures.prefs,
        onStartPaper: noop,
        onPatchItem: noop,
        onSubmitPaper: noop,
        onSetPrefs: noop,
        onSaveTag: noop
      })
    );
    expect(html).toContain('data-code="A" data-excluded="false"');
    expect(html).toContain('data-code="C" data-excluded="true"');
    const optionCIndex = html.indexOf('data-code="C"');
    const optionC = html.slice(
      html.lastIndexOf('<button', optionCIndex),
      html.indexOf('</button>', optionCIndex) + '</button>'.length
    );
    expect(optionC).toContain('is-excluded');
    expect(optionC).toContain('排除');
    const css = readModuleFile('practice-v3.css');
    expect(css).toContain('user-select: none');
    expect(css).toContain('-webkit-touch-callout: none');
  });

  it('summarizes the answer sheet including exclusions and flags', () => {
    const items = [
      paperItemFixture('q1', 'A'),
      paperItemFixture('q2', '', { excludedOptions: [1, 2] }),
      paperItemFixture('q3', '')
    ];
    const summary = summarizeAnswerSheet(items, 1, { q3: true });
    expect(summary.answered).toBe(1);
    expect(summary.total).toBe(3);
    expect(summary.cells[0]).toMatchObject({ answered: true, current: false });
    expect(summary.cells[1]).toMatchObject({
      answered: false,
      current: true,
      excludedCount: 2
    });
    expect(summary.cells[2]).toMatchObject({ answered: false, flagged: true });
  });

  it('caps handwritten answer images at three', () => {
    expect(acceptAnswerImages(['a'], ['b', 'c', 'd', 'e'])).toEqual({
      images: ['a', 'b', 'c'],
      accepted: 2,
      rejected: 2
    });
    expect(acceptAnswerImages(['a', 'b', 'c'], ['d'])).toEqual({
      images: ['a', 'b', 'c'],
      accepted: 0,
      rejected: 1
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Arena — flexible custom tags                                               */
/* -------------------------------------------------------------------------- */

describe('Arena — flexible custom tags', () => {
  it('adds, renames, archives and restores custom tags', async () => {
    const fixtures = await loadFixtures();
    const added = addCustomTag(fixtures.tags, { label: '审题漏看', color: 'amber' });
    expect(added.error).toBeNull();
    expect(added.tag).toMatchObject({
      id: 'custom_7',
      key: 'custom_7',
      label: '审题漏看',
      color: '#8a5204',
      builtin: false,
      archived: false
    });
    expect(added.tags).toHaveLength(fixtures.tags.length + 1);

    const duplicate = addCustomTag(fixtures.tags, { label: '需要回顾', color: 'pine' });
    expect(duplicate.error).toBe('已有同名标签');
    expect(duplicate.tag).toBeNull();
    expect(duplicate.tags).toHaveLength(fixtures.tags.length);

    const empty = addCustomTag(fixtures.tags, { label: '   ', color: 'pine' });
    expect(empty.error).toBe('标签名称不能为空');

    const renamed = renameCustomTag(fixtures.tags, 'tag_demo_formula', '公式混淆');
    expect(renamed.error).toBeNull();
    expect(renamed.tags.find((tag) => tag.id === 'tag_demo_formula')?.label).toBe('公式混淆');
    expect(renameCustomTag(fixtures.tags, 'tag_demo_formula', '犹豫').error).toBe('已有同名标签');

    const archived = archiveCustomTag(fixtures.tags, 'tag_demo_formula');
    expect(archived.find((tag) => tag.id === 'tag_demo_formula')?.archived).toBe(true);
    expect(activeTags(archived).some((tag) => tag.id === 'tag_demo_formula')).toBe(false);
    expect(archivedTags(archived).map((tag) => tag.id)).toEqual(['tag_demo_formula']);
    const restored = restoreCustomTag(archived, 'tag_demo_formula');
    expect(activeTags(restored).some((tag) => tag.id === 'tag_demo_formula')).toBe(true);
  });

  it('renders the tag manager drawer with builtin, custom, archived and restore affordances', async () => {
    const fixtures = await loadFixtures();
    const archived = archiveCustomTag(fixtures.tags, 'tag_demo_formula');
    const html = render(
      createElement(TagManagerDrawer, {
        open: true,
        tags: archived,
        onClose: noop,
        onSaveTag: noop
      })
    );
    expect(html).toContain('data-testid="pv3-tag-manager"');
    expect(html).toContain('标签管理');
    expect(html).toContain('新标签名称');
    expect(html).toContain('新建标签');
    expect(html).toContain('需要回顾');
    expect(html).toContain('内置');
    expect(html).toContain('公式记混');
    expect(html).toContain('已归档');
    expect(html).toContain('恢复');
  });

  it('shows active tags in the arena tag bar while keeping archived tags out', async () => {
    const fixtures = await loadFixtures();
    const paper = unwrap(await fixtures.client.createPaper({ source: 'due' }));
    const tagsWithArchive = archiveCustomTag(fixtures.tags, 'tag_demo_formula');
    const html = render(
      createElement(PracticeV3ArenaView, {
        overview: fixtures.overview,
        paper,
        tags: tagsWithArchive,
        prefs: fixtures.prefs,
        onStartPaper: noop,
        onPatchItem: noop,
        onSubmitPaper: noop,
        onSetPrefs: noop,
        onSaveTag: noop
      })
    );
    expect(html).toContain('灵活标签');
    expect(html).toContain('标签管理');
    expect(html).toContain('需要回顾');
    expect(html).toContain('没思路');
    expect(html).not.toContain('公式记混');
  });
});

/* -------------------------------------------------------------------------- */
/* Issues flow — full-screen fast read                                        */
/* -------------------------------------------------------------------------- */

describe('Issues flow — full-screen fast read', () => {
  it('groups the queue into 待我消化 / 待解答 / 已解决 in display order', async () => {
    const fixtures = await loadFixtures();
    const layout = groupIssuesForQueue(fixtures.issues);
    expect(layout.groups.map((group) => group.label)).toEqual(['待我消化', '待解答', '已解决']);
    expect(layout.groups.map((group) => group.issues.length)).toEqual([2, 2, 1]);
    expect(layout.ordered.map((issue) => issue.id)).toEqual([
      'issue_demo_1',
      'issue_demo_3',
      'issue_demo_2',
      'issue_demo_4',
      'issue_demo_5'
    ]);
  });

  it('resolves J/K, P and ⌘↵ shortcuts while respecting editable targets', () => {
    expect(resolveIssuesFlowShortcut({ key: 'j' })).toEqual({ kind: 'next' });
    expect(resolveIssuesFlowShortcut({ key: 'k' })).toEqual({ kind: 'previous' });
    expect(resolveIssuesFlowShortcut({ key: 'p' })).toEqual({ kind: 'pin' });
    expect(resolveIssuesFlowShortcut({ key: 'J' })).toEqual({ kind: 'next' });
    expect(resolveIssuesFlowShortcut({ key: 'Enter', metaKey: true })).toEqual({
      kind: 'resolve'
    });
    expect(resolveIssuesFlowShortcut({ key: 'Enter', ctrlKey: true })).toEqual({
      kind: 'resolve'
    });
    expect(resolveIssuesFlowShortcut({ key: 'Enter' })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'j', metaKey: true })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'j', editableTarget: true })).toBeNull();
    expect(
      resolveIssuesFlowShortcut({ key: 'Enter', metaKey: true, editableTarget: true })
    ).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'j', repeat: true })).toBeNull();
    expect(resolveIssuesFlowShortcut({ key: 'p', composing: true })).toBeNull();
  });

  it('steps through the visible queue and advances to the next unresolved issue after resolving', async () => {
    const fixtures = await loadFixtures();
    const ordered = groupIssuesForQueue(fixtures.issues).ordered;
    expect(stepIssueSelection(ordered, 'issue_demo_1', 1)).toBe('issue_demo_3');
    expect(stepIssueSelection(ordered, 'issue_demo_1', -1)).toBe('issue_demo_1');
    expect(stepIssueSelection(ordered, 'issue_demo_5', 1)).toBe('issue_demo_5');
    expect(stepIssueSelection(ordered, null, 1)).toBe('issue_demo_1');
    expect(selectIssueAfterResolve(ordered, 'issue_demo_1')).toBe('issue_demo_3');
    expect(selectIssueAfterResolve(ordered, 'issue_demo_4')).toBe('issue_demo_1');
    const allResolved = ordered.map((issue) => ({ ...issue, status: 'resolved' as const }));
    expect(selectIssueAfterResolve(allResolved, 'issue_demo_5')).toBe('issue_demo_5');

    const updated = unwrap(
      await fixtures.client.updateIssue('issue_demo_1', {
        expectedVersion: 2,
        status: 'resolved'
      })
    );
    expect(updated.status).toBe('resolved');
    expect(updated.version).toBe(3);
    const refreshed = unwrap(await fixtures.client.listIssues()).items;
    const refreshedLayout = groupIssuesForQueue(refreshed);
    expect(refreshedLayout.groups.map((group) => group.issues.length)).toEqual([1, 2, 2]);
  });

  it('builds a fallback compare note from the attempt notes when quoteText is empty', async () => {
    const fixtures = await loadFixtures();
    const issue = fixtures.issues.find((entry) => entry.id === 'issue_demo_2');
    expect(issue).toBeDefined();
    if (issue) {
      const withNote: IssueWithContextV3 = {
        ...issue,
        quoteText: '',
        studyContext: {
          ...issue.studyContext,
          attempt: issue.studyContext.attempt
            ? {
                ...issue.studyContext.attempt,
                notes: [
                  {
                    id: 'note_x',
                    paperId: 'paper_demo_101',
                    questionId: issue.questionId,
                    kind: 'note',
                    quoteText: '',
                    body: '线程共享地址空间',
                    issueId: null,
                    actor: 'user',
                    archived: false,
                    createdAt: FIXED_NOW.toISOString(),
                    updatedAt: FIXED_NOW.toISOString()
                  }
                ]
              }
            : null
        }
      };
      expect(pinCompareNoteForIssue(withNote)).toBe('线程共享地址空间');
    }
  });

  it('expands the question, answer, analysis and Agent reply on the same screen without folding', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3IssuesFlowView, {
        issues: fixtures.issues,
        batches: fixtures.blackboard.batches,
        onResolveIssue: noop,
        onPinIssue: noop
      })
    );
    expect(html).toContain('data-testid="pv3-issues-flow"');
    expect(html).toContain('待我消化');
    expect(html).toContain('待解答');
    expect(html).toContain('已解决');
    expect(html.indexOf('待我消化')).toBeLessThan(html.indexOf('待解答'));
    expect(html.indexOf('待解答')).toBeLessThan(html.indexOf('已解决'));
    expect(html).toContain('TCP 与 UDP 相比，最主要的区别是？');
    expect(html).toContain('提供可靠、面向连接的数据传输');
    expect(html).toContain('正确答案与解析');
    expect(html).toContain('TCP 面向连接并提供可靠传输与拥塞控制');
    expect(html).toContain('把可靠传输和连接管理记混了。');
    expect(html).toContain('判断传输层差异时先抓');
    expect(html).toContain('Agent 回复');
    expect(html).toContain('data-expanded="true"');
    expect(html).toContain('已理解，下一条');
    expect(html).toContain('贴入黑板');
    expect(html).toContain('⌘');
    expect(html).toContain('pv3-flow-card__body');
    expect(html).toMatch(
      /<button[^>]*class="pv3-btn pv3-btn--primary pv3-btn--resolve"[^>]*>.*?已理解，下一条/s
    );
    expect(html).toMatch(/<button[^>]*class="pv3-btn pv3-btn--pin"[^>]*>.*?贴入黑板/s);
    expect(html).not.toContain('<details');
    expect(html).not.toContain('aria-expanded="false"');
  });

  it('keeps the answer expanded even when the Agent has not replied yet', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3IssuesFlowView, {
        issues: fixtures.issues,
        batches: fixtures.blackboard.batches,
        initialSelectedIssueId: 'issue_demo_2',
        onResolveIssue: noop,
        onPinIssue: noop
      })
    );
    expect(html).toContain('data-issue-id="issue_demo_2"');
    expect(html).toContain('同一进程内的多个线程，通常不共享以下哪项资源？');
    expect(html).toContain('线程共享进程的地址空间、全局变量与打开的文件');
    expect(html).toContain('Agent 还没回复');
    expect(html).toContain('正确答案与解析');
    expect(html).toContain('data-expanded="true"');
    expect(html).not.toContain('<details');
  });

  it('collapses the left queue into a slim rail while keeping the focus card full screen', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3IssuesFlowView, {
        issues: fixtures.issues,
        batches: fixtures.blackboard.batches,
        initialQueueCollapsed: true,
        onResolveIssue: noop,
        onPinIssue: noop
      })
    );
    expect(html).toContain('pv3-flow is-queue-collapsed');
    expect(html).toContain('pv3-flow-queue is-collapsed');
    expect(html).toContain('aria-label="展开疑问队列"');
    expect(html).not.toContain('pv3-queue-list');
    expect(html).toContain('data-testid="pv3-issue-focus"');
  });
});

/* -------------------------------------------------------------------------- */
/* Results — instant summary, blackboard pin, Agent copy                      */
/* -------------------------------------------------------------------------- */

describe('Results — instant summary and handoff actions', () => {
  it('computes summary counts, accuracy and review ids', async () => {
    const fixtures = await loadFixtures();
    const paper = unwrap(
      await fixtures.client.getPaper(PRACTICE_V3_MEMORY_IDS.paper.comprehensive, {
        includeAnswers: true
      })
    );
    const summary = buildPaperResultSummary(paper.items);
    expect(summary).toMatchObject({
      total: 6,
      correct: 1,
      incorrect: 4,
      partial: 1,
      pending: 0,
      skipped: 0,
      decided: 6,
      score: 1,
      totalScore: 6
    });
    expect(formatPercent(summary.accuracy)).toBe('17%');
    expect(collectReviewQuestionIds(paper.items)).toEqual([
      'q_demo_02',
      'q_demo_03',
      'q_demo_05',
      'q_demo_08',
      'q_demo_09'
    ]);
    expect(formatUserAnswer(paper.items[1]!)).toBe('A、B');
    const html = render(
      createElement(PracticeV3ResultsView, {
        paper,
        batches: fixtures.blackboard.batches,
        onBackToOverview: noop,
        onRetryWrong: noop,
        onPinToBlackboard: noop,
        onCopyToAgent: noop
      })
    );
    expect(html).toContain('data-testid="pv3-results"');
    expect(html).toContain('17%');
    expect(html).toContain('得分 1 / 6');
    expect(html).toContain('贴入黑板批次（5 题）');
    expect(html).toContain('复制给 Agent');
    expect(html).toContain('再刷这 5 题');
    expect(html).toContain('正确答案');
    expect(html).toContain('TCP 面向连接并提供可靠传输与拥塞控制');
    expect(html).toContain('已排除：D');
    expect(html).toContain('漏选了 D：数组和链表都能实现栈。');
    expect(html).toContain('计算机网络 · 传输层协议对照');
  });

  it('builds a copy-ready Agent handoff markdown with wrong items and notes', async () => {
    const fixtures = await loadFixtures();
    const paper = unwrap(
      await fixtures.client.getPaper(PRACTICE_V3_MEMORY_IDS.paper.comprehensive, {
        includeAnswers: true
      })
    );
    const markdown = buildAgentHandoffMarkdown(paper.paper, paper.items);
    expect(markdown).toContain('# 练习结果：综合练习 · 第 1 组');
    expect(markdown).toContain('- 正确率：17%');
    expect(markdown).toContain('- 得分：1 / 6');
    expect(markdown).toContain('## 错题与疑问题（5 题）');
    expect(markdown).toContain('关于栈（Stack）的特性，下列说法正确的有？');
    expect(markdown).toContain('- 我的作答：A、B');
    expect(markdown).toContain('- 已排除选项：D');
    expect(markdown).toContain('- 正确答案：ABD');
    expect(markdown).toContain('- 判定：半对');
    expect(markdown).toContain('- 标签：需要回顾');
    expect(markdown).toContain('- 我的批注：漏选了 D：数组和链表都能实现栈。');
    expect(markdown).toContain('负载因子越高，冲突概率越大');
    expect(markdown).not.toContain('函数在某点连续，则以下哪项一定成立？');
  });

  it('picks a default blackboard batch and reports clipboard unavailability in Node', async () => {
    const fixtures = await loadFixtures();
    expect(defaultPinBatchChoice(fixtures.blackboard.batches)).toBe('batch_demo_1');
    expect(defaultPinBatchChoice(fixtures.blackboard.batches, 'new')).toBe('new');
    expect(defaultPinBatchChoice([])).toBe('new');
    await expect(copyTextToClipboard('handoff')).resolves.toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Blackboard — side-by-side batches, answer folding, one-click batch drill   */
/* -------------------------------------------------------------------------- */

describe('Blackboard — batch comparison and one-click practice', () => {
  it('sorts active batches and cards, and toggles group answers', async () => {
    const fixtures = await loadFixtures();
    const board = fixtures.blackboard;
    expect(board.currentBatchId).toBe('batch_demo_1');
    expect(board.cards.map((card) => card.id)).toEqual([
      'card_demo_1',
      'card_demo_2',
      'card_demo_3'
    ]);
    const secondBatch = unwrap(await fixtures.client.getBlackboard({ batchId: 'batch_demo_2' }));
    expect(secondBatch.currentBatchId).toBe('batch_demo_2');
    expect(secondBatch.cards.map((card) => card.id)).toEqual(['card_demo_4', 'card_demo_5']);
    expect(sortActiveBatches(board.batches).map((batch) => batch.id)).toEqual([
      'batch_demo_1',
      'batch_demo_2',
      'batch_demo_3'
    ]);
    const batchOne = cardsForBatch(board.cards, 'batch_demo_1');
    expect(batchOne.map((card) => card.id)).toEqual(['card_demo_1', 'card_demo_2', 'card_demo_3']);
    expect(batchOne.map((card) => card.position)).toEqual([1, 2, 3]);
    expect(resolvedCardsInBatch(batchOne).map((card) => card.id)).toEqual(['card_demo_3']);
    expect(unresolvedCardIds(batchOne)).toEqual(['card_demo_1', 'card_demo_2']);

    expect(allBatchAnswersExpanded(batchOne, new Set())).toBe(false);
    const expanded = toggleAllBatchAnswers(batchOne, new Set());
    expect(allBatchAnswersExpanded(batchOne, expanded)).toBe(true);
    expect(Array.from(expanded).sort()).toEqual(['card_demo_1', 'card_demo_2', 'card_demo_3']);
    const collapsed = toggleAllBatchAnswers(batchOne, expanded);
    expect(collapsed.size).toBe(0);
    expect(Array.from(toggleCardAnswer('card_demo_2', new Set(['card_demo_1']))).sort()).toEqual([
      'card_demo_1',
      'card_demo_2'
    ]);
    expect(Array.from(toggleCardAnswer('card_demo_1', new Set(['card_demo_1'])))).toEqual([]);
  });

  it('renders a multi-column batch grid with folded answers by default', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3BlackboardView, {
        snapshot: fixtures.blackboard,
        onPracticeBatch: noop,
        onResolveCards: noop,
        onClearResolved: noop,
        onCreateBatch: noop
      })
    );
    expect(html).toContain('data-testid="pv3-blackboard"');
    expect(html).toContain('传输层协议对照');
    expect(html).toContain('计算机网络');
    expect(html).toContain('本批易混对照要点');
    expect(html).toContain(
      '把 TCP 与 UDP 放在「连接性、可靠性、拥塞控制、适用场景」四个维度并排比较'
    );
    expect(html).toContain('一起刷这一批（3 题）');
    expect(html).toContain('展开本批全部答案对照');
    expect(html).toContain('整批标为已解决');
    expect(html).toContain('清空已解决（1）');
    expect(html).toContain('对比注记');
    expect(html).toContain('TCP 与 UDP 相比，最主要的区别是？');
    expect(html).toContain('当应用对实时性要求高、能容忍少量丢包时，通常优先选择哪种传输层协议？');
    expect(html).toContain('滑动窗口机制主要用于解决什么问题？');
    expect(html).toContain('class="pv3-board-grid"');
    expect((html.match(/data-expanded="false"/g) ?? []).length).toBe(3);
    expect(html).not.toContain('滑动窗口允许发送方在未收到确认前连续发送多个报文段');
    expect(html).not.toContain('TCP 面向连接并提供可靠传输与拥塞控制');
    expect(html).not.toContain('参考答案');
    expect(html).toContain('把可靠传输和连接管理记混了。');
    expect(html).toContain('判断传输层差异时先抓');
  });

  it('expands every answer in the batch with one group toggle', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3BlackboardView, {
        snapshot: fixtures.blackboard,
        initialAnswersExpanded: 'all',
        onPracticeBatch: noop,
        onResolveCards: noop,
        onClearResolved: noop,
        onCreateBatch: noop
      })
    );
    expect(html).toContain('折叠本批全部答案对照');
    expect(html).toContain('滑动窗口允许发送方在未收到确认前连续发送多个报文段');
    expect(html).toContain('TCP 面向连接并提供可靠传输与拥塞控制');
    expect(html).toContain('参考答案');
    expect((html.match(/data-expanded="true"/g) ?? []).length).toBe(3);
  });

  it('switches batches from the top bar and shows the selected batch summary', async () => {
    const fixtures = await loadFixtures();
    const batchTwo = unwrap(await fixtures.client.getBlackboard({ batchId: 'batch_demo_2' }));
    const html = render(
      createElement(PracticeV3BlackboardView, {
        snapshot: batchTwo,
        onPracticeBatch: noop,
        onResolveCards: noop,
        onClearResolved: noop,
        onCreateBatch: noop
      })
    );
    expect(html).toContain('进程与线程核心区别');
    expect(html).toContain('操作系统');
    expect(html).toContain('一起刷这一批（2 题）');
    expect(html).toContain('同一进程内的多个线程，通常不共享以下哪项资源？');
    expect(html).not.toContain('TCP 与 UDP 相比，最主要的区别是？');
  });

  it('calls createPaper with source blackboard_batch and the batch id', async () => {
    const realClient = makeClient();
    const created = unwrap(
      await realClient.createPaper({
        source: 'blackboard_batch',
        blackboardBatchId: 'batch_demo_1'
      })
    );
    const spy = vi.fn(async () => ({ ok: true as const, data: created }));
    const result = await startBlackboardBatchPaper({ createPaper: spy }, 'batch_demo_1');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({
      source: 'blackboard_batch',
      blackboardBatchId: 'batch_demo_1'
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.paper.mode).toBe('blackboard_batch');
      expect(result.data.paper.blackboardBatchId).toBe('batch_demo_1');
      expect(result.data.items.map((item) => item.questionId)).toEqual([
        'q_demo_03',
        'q_demo_13',
        'q_demo_14'
      ]);
      expect(result.data.answersIncluded).toBe(false);
      expect('answer' in result.data.items[0]!.snapshot).toBe(false);
    }
  });

  it('resolves single cards and clears resolved cards from the batch', async () => {
    const client = makeClient();
    const resolved = unwrap(
      await client.manageBlackboard({
        action: 'resolve_cards',
        cardIds: ['card_demo_1']
      })
    );
    expect(
      resolved.view.cards.find((card) => card.id === 'card_demo_1')?.resolvedAt
    ).not.toBeNull();
    const linkedIssue = unwrap(await client.listIssues({ questionId: 'q_demo_03' })).items[0];
    expect(linkedIssue?.status).toBe('resolved');
    const cleared = unwrap(
      await client.manageBlackboard({
        action: 'clear_resolved',
        batchId: 'batch_demo_1'
      })
    );
    expect(cardsForBatch(cleared.view.cards, 'batch_demo_1').map((card) => card.id)).toEqual([
      'card_demo_2'
    ]);
    expect(resolvedCardsInBatch(cardsForBatch(cleared.view.cards, 'batch_demo_1'))).toHaveLength(0);
  });

  it('creates user batches and pins selected questions into them', async () => {
    const client = makeClient();
    const created = unwrap(
      await client.manageBlackboard({
        action: 'create_batch',
        title: '概率公式对照',
        category: '数学基础',
        summary: '条件概率和乘法公式放在一起比较',
        createdBy: 'user'
      })
    );
    expect(created.batch.id).toBe('batch_4');
    expect(created.batch.category).toBe('数学基础');
    const pinned = unwrap(
      await client.manageBlackboard({
        action: 'pin',
        batchId: created.batch.id,
        items: [{ questionId: 'q_demo_04', compareNote: '先分清条件与交集' }]
      })
    );
    expect(pinned.affected).toBe(1);
    const cards = cardsForBatch(pinned.view.cards, created.batch.id);
    expect(cards.map((card) => card.questionId)).toEqual(['q_demo_04']);
    expect(cards[0]?.compareNote).toBe('先分清条件与交集');
  });

  it('declares the wide-screen 2–3 column grid and token-only Paper styling', () => {
    const css = readModuleFile('practice-v3.css');
    expect(css).toContain('.pv3-board-grid {');
    expect(css).toContain('grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(css).toContain('@media (min-width: 1560px)');
    expect(css).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toContain('var(--color-brand)');
    expect(css).toContain('var(--color-accent-warm)');
  });
});

/* -------------------------------------------------------------------------- */
/* Bank + sample-protected weak diagnosis                                     */
/* -------------------------------------------------------------------------- */

describe('Bank — sample-protected weak diagnosis and batch actions', () => {
  it('gates weak diagnosis behind at least 5 attempts and 3 distinct questions', () => {
    const empty = evaluateWeakDiagnosis(null);
    expect(empty).toMatchObject({
      unlocked: false,
      sampleCount: 0,
      distinctQuestions: 0,
      minSamples: 5,
      minQuestions: 3,
      remainingSamples: 5,
      remainingQuestions: 3
    });
    const protectedGate = evaluateWeakDiagnosis(lockedAnalytics());
    expect(protectedGate.unlocked).toBe(false);
    expect(protectedGate.remainingSamples).toBe(1);
    expect(protectedGate.remainingQuestions).toBe(1);
    const onlyTwoQuestions = evaluateWeakDiagnosis(
      lockedAnalytics({
        overall: { ...lockedAnalytics().overall, judgedAttempts: 5, failed: 2 }
      })
    );
    expect(onlyTwoQuestions.unlocked).toBe(false);
    expect(onlyTwoQuestions.remainingSamples).toBe(0);
    expect(onlyTwoQuestions.remainingQuestions).toBe(1);
    const unlocked = evaluateWeakDiagnosis(unlockedAnalytics());
    expect(unlocked.unlocked).toBe(true);
    expect(unlocked.remainingSamples).toBe(0);
    expect(unlocked.remainingQuestions).toBe(0);
    expect(formatPercentValue(0.5)).toBe('50%');
    expect(formatPercentValue(null)).toBe('—');
  });

  it('renders only the sample guard while protected and hides weak rankings', () => {
    const html = render(
      createElement(WeakDiagnosisDrawer, {
        open: true,
        analytics: lockedAnalytics(),
        onClose: noop
      })
    );
    expect(html).toContain('data-testid="pv3-weak-diagnosis"');
    expect(html).toContain('data-unlocked="false"');
    expect(html).toContain('样本还不够，先不急着下结论');
    expect(html).toContain('至少完成 5 次作答、覆盖 3 道不同题目后展示');
    expect(html).toContain('4 / 5');
    expect(html).toContain('2 / 3');
    expect(html).toContain('再完成 1 次作答');
    expect(html).toContain('再覆盖 1 道题');
    expect(html).not.toContain('不该提前泄露的薄弱项');
    expect(html).not.toContain('优先补强');
    expect(html).not.toContain('50%');
  });

  it('renders weak points once the sample threshold is met', () => {
    const html = render(
      createElement(WeakDiagnosisDrawer, {
        open: true,
        analytics: unlockedAnalytics(),
        onClose: noop
      })
    );
    expect(html).toContain('data-unlocked="true"');
    expect(html).toContain('优先补强');
    expect(html).toContain('易混淆');
    expect(html).toContain('50%');
    expect(html).toContain('已判定次数');
    expect(html).not.toContain('样本还不够');
  });

  it('renders the bank with filters, study sets, multi-select actions and closed diagnosis', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3BankView, {
        page: fixtures.bankPage,
        tags: fixtures.tags,
        studySets: fixtures.studySets,
        analytics: fixtures.analytics,
        batches: fixtures.blackboard.batches,
        filter: DEFAULT_BANK_FILTER,
        initialSelectedIds: ['q_demo_03', 'q_demo_08'],
        onFilterChange: noop,
        onStartSelected: noop,
        onStartStudySet: noop,
        onPinSelected: noop
      })
    );
    expect(html).toContain('data-testid="pv3-bank"');
    for (const label of [
      '题库与专题',
      '错题视角',
      '灵活标签',
      '专题',
      '网络核心概念',
      '开刷',
      '薄弱诊断',
      '已选 2 题',
      '开始练习（2 题）',
      '贴入黑板批次',
      '贴入黑板的目标批次'
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('TCP 与 UDP 相比，最主要的区别是？');
    expect(html).toContain('错 2');
    expect(html).not.toContain('样本还不够');
    expect(html).not.toContain('data-testid="pv3-weak-diagnosis"');
  });

  it('opens the diagnosis drawer over the bank and keeps protected content guarded', async () => {
    const fixtures = await loadFixtures();
    const html = render(
      createElement(PracticeV3BankView, {
        page: fixtures.bankPage,
        tags: fixtures.tags,
        studySets: fixtures.studySets,
        analytics: lockedAnalytics(),
        batches: fixtures.blackboard.batches,
        filter: DEFAULT_BANK_FILTER,
        initialDiagnosisOpen: true,
        onFilterChange: noop,
        onStartSelected: noop,
        onStartStudySet: noop,
        onPinSelected: noop
      })
    );
    expect(html).toContain('data-testid="pv3-weak-diagnosis"');
    expect(html).toContain('样本还不够，先不急着下结论');
    expect(html).toContain('4 / 5');
    expect(html).toContain('2 / 3');
    expect(html).not.toContain('不该提前泄露的薄弱项');
  });

  it('filters by mistakes, flexible tags, study sets, search and pagination', async () => {
    const client = makeClient();
    const mistakes = unwrap(await client.listQuestions({ mistakes: true, pageSize: 20 }));
    expect(mistakes.total).toBe(5);
    expect(mistakes.items.map((item) => item.id)).toEqual([
      'q_demo_03',
      'q_demo_08',
      'q_demo_02',
      'q_demo_05',
      'q_demo_09'
    ]);
    const tagged = unwrap(
      await client.listQuestions({ tag: 'tag_builtin_confused', pageSize: 20 })
    );
    expect(tagged.total).toBe(1);
    expect(tagged.items[0]?.id).toBe('q_demo_09');
    const set = unwrap(await client.listQuestions({ studySetId: 'set_demo_1', pageSize: 20 }));
    expect(set.total).toBe(3);
    expect(set.items.map((item) => item.id).sort()).toEqual([
      'q_demo_03',
      'q_demo_13',
      'q_demo_14'
    ]);
    const searched = unwrap(await client.listQuestions({ q: 'TCP', pageSize: 20 }));
    expect(searched.items.some((item) => item.id === 'q_demo_03')).toBe(true);
    const pageTwo = unwrap(await client.listQuestions({ page: 2, pageSize: 8 }));
    expect(pageTwo.total).toBe(16);
    expect(pageTwo.items).toHaveLength(8);
    expect(pageTwo.page).toBe(2);

    const filteredPage = unwrap(
      await client.listQuestions({
        tag: 'tag_builtin_confused',
        mistakes: true,
        page: 1,
        pageSize: 8
      })
    );
    const html = render(
      createElement(PracticeV3BankView, {
        page: filteredPage,
        tags: unwrap(await client.listTags({ includeArchived: true })).items,
        studySets: unwrap(await client.listStudySets({ includeArchived: true })).items,
        analytics: unwrap(await client.getAnalytics()),
        batches: unwrap(await client.getBlackboard()).batches,
        filter: {
          ...DEFAULT_BANK_FILTER,
          tagId: 'tag_builtin_confused',
          mistakes: true
        },
        onFilterChange: noop,
        onStartSelected: noop,
        onStartStudySet: noop,
        onPinSelected: noop
      })
    );
    expect(html).toContain('逻辑推理 · 逆否命题');
    expect(html).not.toContain('TCP 与 UDP 相比，最主要的区别是？');
    expect(html).toContain('共 1 题 · 第 1 / 1 页');
  });
});

/* -------------------------------------------------------------------------- */
/* Mock client contract flows                                                 */
/* -------------------------------------------------------------------------- */

describe('In-memory client — paper, grading, corrections, tags, sets, images', () => {
  it('keeps answers hidden before submit and returns them right after submit', async () => {
    const client = makeClient();
    const paper = unwrap(await client.createPaper({ source: 'due' }));
    expect(paper.paper.judged).toBe(false);
    expect(paper.answersIncluded).toBe(false);
    expect(paper.items).toHaveLength(5);
    expect(paper.items.every((item) => !('answer' in item.snapshot))).toBe(true);
    expect(paper.items.every((item) => !('analysis' in item.snapshot))).toBe(true);

    const forcedAnswers = await client.getPaper(paper.paper.id, { includeAnswers: true });
    expect(forcedAnswers.ok).toBe(false);
    if (!forcedAnswers.ok) expect(forcedAnswers.error.code).toBe('PAPER_NOT_JUDGED');
    const reloaded = unwrap(await client.getPaper(paper.paper.id));
    expect(reloaded.answersIncluded).toBe(false);
    expect('answer' in reloaded.items[0]!.snapshot).toBe(false);

    const saveResult = unwrap(
      await client.saveDraft(paper.paper.id, {
        expectedDraftVersion: paper.paper.draftVersion,
        items: [
          { questionId: 'q_demo_02', userAnswer: 'ABD', activeSeconds: 30 },
          { questionId: 'q_demo_03', userAnswer: 'B', activeSeconds: 25 },
          {
            questionId: 'q_demo_05',
            userAnswer: '负载因子上升会增加冲突，因此需要扩容再散列。',
            activeSeconds: 60
          },
          { questionId: 'q_demo_08', userAnswer: 'C', activeSeconds: 20 },
          { questionId: 'q_demo_09', userAnswer: 'B', activeSeconds: 20 }
        ]
      })
    );
    expect(saveResult.draftVersion).toBe(paper.paper.draftVersion + 1);
    expect(saveResult.answersIncluded).toBe(false);

    const submitted = unwrap(
      await client.submitPaper(paper.paper.id, {
        expectedDraftVersion: saveResult.draftVersion
      })
    );
    expect(submitted.paper.judged).toBe(true);
    expect(submitted.answersIncluded).toBe(true);
    expect(submitted.items.map((item) => item.effectiveVerdict)).toEqual([
      'correct',
      'correct',
      'pending',
      'correct',
      'correct'
    ]);
    expect(submitted.items[0]?.snapshot.answer).toBe('ABD');
    expect(submitted.paper.score).toBe(4);
    expect(submitted.paper.totalScore).toBe(5);
    expect(submitted.summary).toMatchObject({
      correct: 4,
      pending: 1,
      issuesCreated: 0
    });

    const overview = unwrap(await client.getOverview());
    expect(overview.questions.due).toBe(1);
    expect(overview.questions.scheduled).toBe(0);
  });

  it('creates an issue for notes flagged toIssue when submitting', async () => {
    const client = makeClient();
    const paper = unwrap(
      await client.createPaper({ source: 'custom', questionIds: ['q_demo_01'] })
    );
    unwrap(
      await client.saveDraft(paper.paper.id, {
        expectedDraftVersion: paper.paper.draftVersion,
        items: [
          {
            questionId: 'q_demo_01',
            userAnswer: 'B',
            notes: [
              {
                kind: 'note',
                quoteText: '连续只要求极限等于函数值',
                body: '可导一定连续，连续不一定可导',
                toIssue: true
              }
            ]
          }
        ]
      })
    );
    const submitted = unwrap(await client.submitPaper(paper.paper.id));
    expect(submitted.items[0]?.effectiveVerdict).toBe('correct');
    expect(submitted.summary.issuesCreated).toBe(1);
    const issues = unwrap(await client.listIssues({ questionId: 'q_demo_01' })).items;
    expect(issues).toHaveLength(1);
    expect(issues[0]?.sourceKind).toBe('user_note');
    expect(issues[0]?.quoteText).toBe('连续只要求极限等于函数值');
    expect(issues[0]?.studyContext.attempt?.notes[0]?.body).toBe('可导一定连续，连续不一定可导');
  });

  it('records grading results, appends corrections without overwriting auto verdicts', async () => {
    const client = makeClient();
    const paper = unwrap(await client.createPaper({ source: 'due' }));
    unwrap(
      await client.saveDraft(paper.paper.id, {
        expectedDraftVersion: paper.paper.draftVersion,
        items: paper.items.map((item) => ({
          questionId: item.questionId,
          userAnswer:
            item.questionId === 'q_demo_05'
              ? '冲突概率变大，链变长，因此需要控制负载因子并扩容。'
              : item.questionId === 'q_demo_02'
                ? 'AB'
                : item.questionId === 'q_demo_03'
                  ? 'B'
                  : item.questionId === 'q_demo_08'
                    ? 'C'
                    : 'B',
          excludedOptions: [],
          tagIds: item.questionId === 'q_demo_02' ? ['tag_builtin_review'] : [],
          notes: [],
          answerImages: [],
          activeSeconds: 18,
          timingCoverage: 'full'
        }))
      })
    );
    const submitted = unwrap(await client.submitPaper(paper.paper.id));
    expect(submitted.items.find((item) => item.questionId === 'q_demo_05')?.effectiveVerdict).toBe(
      'pending'
    );
    expect(submitted.paper.score).toBe(3);
    expect(submitted.paper.totalScore).toBe(5);

    const graded = unwrap(
      await client.recordResults(paper.paper.id, {
        results: [{ questionId: 'q_demo_05', result: 'incorrect', comment: '缺少扩容再散列这一步' }]
      })
    );
    expect(graded.updated).toEqual([{ questionId: 'q_demo_05', result: 'incorrect' }]);
    const gradedItem = graded.items.find((item) => item.questionId === 'q_demo_05');
    expect(gradedItem?.effectiveVerdict).toBe('incorrect');
    expect(gradedItem?.gradingComment).toBe('缺少扩容再散列这一步');
    expect(graded.paper.score).toBe(3);
    const issues = unwrap(await client.listIssues({ paperId: paper.paper.id })).items;
    expect(issues.some((issue) => issue.questionId === 'q_demo_05')).toBe(true);

    const correction = unwrap(
      await client.correctAttempt(paper.paper.id, {
        questionId: 'q_demo_05',
        expectedResult: 'incorrect',
        correctedResult: 'correct',
        reason: '复核后认为已覆盖关键要点'
      })
    );
    expect(correction.correction.revision).toBe(1);
    expect(correction.scheduleUpdated).toBe(true);
    expect(correction.paper.score).toBe(4);
    const correctedPaper = unwrap(await client.getPaper(paper.paper.id, { includeAnswers: true }));
    const correctedItem = correctedPaper.items.find((item) => item.questionId === 'q_demo_05');
    expect(correctedItem?.autoVerdict).toBe('pending');
    expect(correctedItem?.effectiveVerdict).toBe('correct');
    expect(correctedItem?.corrections).toHaveLength(1);
    expect(correctedPaper.paper.score).toBe(4);
    const conflict = await client.correctAttempt(paper.paper.id, {
      questionId: 'q_demo_05',
      expectedResult: 'incorrect',
      correctedResult: 'correct',
      reason: 'stale'
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('CORRECTION_CONFLICT');
  });

  it('validates question saves in dry-run mode without writing', async () => {
    const client = makeClient();
    const before = unwrap(await client.listQuestions({ pageSize: 100 })).total;
    const dry = unwrap(
      await client.saveQuestions({
        dryRun: true,
        questions: [
          {
            subject: '数学基础',
            type: 'single',
            stem: '一条全新的测试题目？',
            options: ['甲', '乙'],
            answer: 'A'
          }
        ]
      })
    );
    expect(dry).toMatchObject({
      dryRun: true,
      valid: true,
      replayed: false
    });
    expect(dry.summary).toMatchObject({ total: 1, created: 0, updated: 0, duplicates: 0 });
    expect(dry.items[0]).toMatchObject({ action: 'create', id: null, revision: 1 });
    expect(unwrap(await client.listQuestions({ pageSize: 100 })).total).toBe(before);

    const duplicate = unwrap(
      await client.saveQuestions({
        dryRun: true,
        questions: [
          {
            subject: '计算机基础',
            type: 'single',
            stem: 'TCP 与 UDP 相比，最主要的区别是？',
            options: ['甲', '乙'],
            answer: 'A'
          }
        ]
      })
    );
    expect(duplicate.summary.duplicates).toBe(1);
    expect(duplicate.items[0]?.action).toBe('duplicate');
    expect(duplicate.items[0]?.duplicateOf).toBe('q_demo_03');
  });

  it('manages flexible tags, study sets, review schedules and answer images', async () => {
    const client = makeClient();
    const created = unwrap(
      await client.saveTag({ label: '审题漏看', color: '#8a5204', shortcut: 's' })
    );
    expect(created).toMatchObject({
      id: 'tag_7',
      label: '审题漏看',
      builtin: false,
      archived: false
    });
    const duplicate = await client.saveTag({ label: '审题漏看' });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error.code).toBe('CONFLICT');
    const archived = unwrap(await client.saveTag({ id: created.id, archived: true }));
    expect(archived.archived).toBe(true);
    expect(unwrap(await client.listTags()).items.some((tag) => tag.id === created.id)).toBe(false);
    expect(
      unwrap(await client.listTags({ includeArchived: true })).items.some(
        (tag) => tag.id === created.id
      )
    ).toBe(true);
    const restored = unwrap(await client.saveTag({ id: created.id, archived: false }));
    expect(restored.archived).toBe(false);

    const set = unwrap(
      await client.saveStudySet({
        title: '函数与极限',
        description: '连续与数列极限',
        questionIds: ['q_demo_01', 'q_demo_11']
      })
    );
    expect(set.id).toBe('set_4');
    expect(set.memberCount).toBe(2);
    expect(set.members.map((member) => member.questionId)).toEqual(['q_demo_01', 'q_demo_11']);
    const setPaper = unwrap(await client.createPaper({ source: 'study_set', studySetId: set.id }));
    expect(setPaper.items.map((item) => item.questionId)).toEqual(['q_demo_01', 'q_demo_11']);

    const rescheduled = unwrap(
      await client.manageReview({
        questionId: 'q_demo_01',
        action: 'reschedule',
        dueAt: '2027-01-02T00:00:00.000Z'
      })
    );
    expect(rescheduled.items[0]?.dueAt).toBe('2027-01-02T00:00:00.000Z');
    expect(rescheduled.items[0]?.review?.dueAt).toBe('2027-01-02T00:00:00.000Z');
    const removed = unwrap(
      await client.manageReview({ questionId: 'q_demo_01', action: 'remove' })
    );
    expect(removed.items[0]?.review).toBeNull();

    const badImage = await client.uploadAnswerImage({
      dataUrl: 'data:text/plain;base64,aGVsbG8='
    });
    expect(badImage.ok).toBe(false);
    if (!badImage.ok) expect(badImage.error.code).toBe('UNSUPPORTED_IMAGE_TYPE');
    const goodImage = unwrap(
      await client.uploadAnswerImage({
        dataUrl:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      })
    );
    expect(goodImage.relPath).toMatch(/^assets\/practice-v3\/img_[0-9a-f]{64}\.png$/);
    expect(goodImage.sha256).toHaveLength(64);
    expect(goodImage.mimeType).toBe('image/png');
  });

  it('schedules wrong answers three learning days out and clears correct ones', () => {
    const friday = new Date(2026, 11, 25, 12, 0, 0);
    expect(friday.getDay()).toBe(5);
    const due = addLearningDays(friday, 3);
    expect(due.getFullYear()).toBe(2026);
    expect(due.getMonth()).toBe(11);
    expect(due.getDate()).toBe(30);
    expect(due.getDay()).toBe(3);
  });

  it('returns study sets, custom papers and blackboard batch papers in order', async () => {
    const client = makeClient();
    const custom = unwrap(
      await client.createPaper({ source: 'custom', questionIds: ['q_demo_08', 'q_demo_03'] })
    );
    expect(custom.items.map((item) => item.questionId)).toEqual(['q_demo_08', 'q_demo_03']);
    const blackboard = unwrap(
      await client.createPaper({
        source: 'blackboard_batch',
        blackboardBatchId: 'batch_demo_2'
      })
    );
    expect(blackboard.items.map((item) => item.questionId)).toEqual(['q_demo_08', 'q_demo_15']);
    expect(blackboard.paper.mode).toBe('blackboard_batch');
    const context = unwrap(
      await client.getQuestionContext({ questionIds: ['q_demo_03', 'q_demo_05'] })
    );
    expect(context.items.map((item) => item.question.id)).toEqual(['q_demo_03', 'q_demo_05']);
    expect(context.items[0]?.attempts.length).toBeGreaterThan(0);
    expect(context.items[0]?.issues.length).toBeGreaterThan(0);
  });

  it('projects draft notes with the toIssue flag for the backend submit pipeline', async () => {
    const client = makeClient();
    const paper = unwrap(
      await client.createPaper({ source: 'custom', questionIds: ['q_demo_02'] })
    );
    const item = paper.items[0]!;
    const localItem: PaperItemV3 = {
      ...item,
      tags: [
        {
          id: 'tag_builtin_review',
          key: 'review',
          label: '需要回顾',
          color: '#f59e0b',
          shortcut: 'r',
          builtin: true,
          archived: false,
          createdAt: FIXED_NOW.toISOString(),
          source: 'user'
        }
      ],
      notes: [
        {
          id: '',
          paperId: item.paperId,
          questionId: 'q_demo_02',
          kind: 'note',
          quoteText: '',
          body: '栈和队列都是受限线性表',
          issueId: null,
          actor: 'user',
          archived: false,
          createdAt: FIXED_NOW.toISOString(),
          updatedAt: FIXED_NOW.toISOString()
        }
      ]
    };
    const drafts = toDraftItems([localItem], { q_demo_02: true });
    expect(drafts[0]).toMatchObject({
      questionId: 'q_demo_02',
      tagIds: ['tag_builtin_review'],
      excludedOptions: []
    });
    expect(drafts[0]?.notes?.[0]).toMatchObject({
      kind: 'note',
      body: '栈和队列都是受限线性表',
      toIssue: true
    });
    expect(drafts[0]?.notes?.[0]?.id).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Product-copy and icon guardrails                                           */
/* -------------------------------------------------------------------------- */

describe('Practice V3 guardrails', () => {
  const moduleFiles = [
    'types.ts',
    'client.ts',
    'icons.tsx',
    'PracticeV3Root.tsx',
    'PracticeV3ArenaView.tsx',
    'PracticeV3ResultsView.tsx',
    'PracticeV3IssuesFlowView.tsx',
    'PracticeV3BlackboardView.tsx',
    'PracticeV3BankView.tsx',
    'practice-v3.css'
  ];

  it('keeps product-neutral copy free of exam-specific labels and emoji icons', () => {
    for (const file of moduleFiles) {
      const source = readModuleFile(file);
      expect(source).not.toContain('408');
      expect(source).not.toContain('考研');
      expect(source).not.toContain('高考');
      expect(source).not.toMatch(/[\u{1f300}-\u{1faff}]/u);
      expect(source).not.toMatch(/[\u{2600}-\u{27bf}]/u);
    }
  });

  it('uses uniform 1.6px monochrome SVG icons', () => {
    const icons = readModuleFile('icons.tsx');
    expect(icons).toContain('strokeWidth = 1.6');
    expect(icons).toContain("stroke: 'currentColor'");
    expect(icons).toContain("fill: 'none'");
    expect(icons).toContain("strokeLinecap: 'round'");
    expect((icons.match(/<svg \{\.\.\.iconBase\(props\)\}>/g) ?? []).length).toBeGreaterThan(20);
  });

  it('keeps all styles in the pv3 namespace and uses Paper tokens only', () => {
    const css = readModuleFile('practice-v3.css');
    const tokens = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/src/styles/tokens.css'),
      'utf8'
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/rgba?\(/);
    expect(css).toContain('--color-bg');
    expect(css).toContain('--color-surface');
    expect(css).toContain('--radius-island');
    expect(tokens).toContain('--on-solid: var(--p-paper-surface);');
    expect(tokens).toContain('--color-brand-disabled: var(--p-pine-600);');
    expect(css).toMatch(/\.pv3-root \.pv3-btn--primary\s*\{[^}]*color:\s*var\(--on-solid\)/);
    expect(css).toMatch(
      /\.pv3-root \.pv3-btn--primary:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--on-solid\)/
    );
    expect(css).toMatch(
      /\.pv3-root \.pv3-btn--primary:disabled\s*\{[^}]*color:\s*var\(--on-solid\)/
    );
    expect(css).toMatch(/\.pv3-flow-card__body\s*\{[^}]*grid-template-columns:/);
    expect(css).toMatch(/\.pv3-board__scroll\s*\{[^}]*padding:\s*18px 24px 40px/);
    const selectors = css.match(/(^|\n)\.([a-zA-Z0-9_-]+)/g) ?? [];
    expect(selectors.length).toBeGreaterThan(50);
    for (const selector of selectors) {
      expect(selector).toContain('.pv3-');
    }
  });

  it('keeps the in-memory client seed tags aligned with the frozen contract', async () => {
    const client = makeClient({ seed: false });
    const tags = unwrap(await client.listTags()).items;
    expect(tags.map((tag) => tag.key)).toEqual([
      'review',
      'hesitant',
      'guessed',
      'no_idea',
      'confused'
    ]);
    expect(tags.every((tag) => tag.builtin)).toBe(true);
    expect(DEFAULT_PRACTICE_V3_PREFS.autoAdvance).toBe(true);
    expect(WEAK_DIAGNOSIS_MIN_SAMPLES).toBe(5);
    expect(WEAK_DIAGNOSIS_MIN_QUESTIONS).toBe(3);
  });
});

describe('practice shortcuts and draft flag regression', () => {
  it('toggles only unique non-conflicting tag shortcuts and respects inputs', () => {
    const base = {
      editableTarget: false,
      overlayOpen: false,
      optionCount: 4,
      type: 'single' as const,
      tags: [{ id: 'tag-r', shortcut: 'r' }]
    };
    expect(resolveArenaShortcut({ ...base, key: 'r' })).toEqual({ kind: 'tag', tagId: 'tag-r' });
    expect(resolveArenaShortcut({ ...base, key: 'r', editableTarget: true })).toBeNull();
    expect(
      resolveArenaShortcut({
        ...base,
        key: 'r',
        tags: [...base.tags, { id: 'other', shortcut: 'r' }]
      })
    ).toBeNull();
    expect(
      resolveArenaShortcut({ ...base, key: 'a', tags: [{ id: 'tag-a', shortcut: 'a' }] })
    ).toEqual({ kind: 'select', code: 'A' });
    expect(resolveIssuesFlowShortcut({ key: 'Enter', metaKey: true, repeat: true })).toBeNull();
  });
});

describe('practice image previews', () => {
  it('renders each managed image as an accessible zoom control with an individual removal action', () => {
    const html = render(
      createElement(PracticeV3Images, {
        images: ['assets/practice-v3/first.png', 'assets/practice-v3/second.png'],
        label: '手写图',
        onRemove: noop
      })
    );
    expect(html).toContain('放大手写图 1');
    expect(html).toContain('放大手写图 2');
    expect(html).toContain('移除手写图 1');
    expect(html).toContain('移除手写图 2');
    expect(html).toContain('studydesk-asset://');
  });
});

it('marks a pinned issue only in its actual blackboard batch', async () => {
  const fixtures = await loadFixtures();
  const issue = fixtures.issues[0]!;
  const batch = fixtures.blackboard.batches[0]!;
  const card = { ...fixtures.blackboard.cards[0]!, issueId: issue.id, batchId: batch.id };
  const props = {
    issues: [issue],
    batches: fixtures.blackboard.batches,
    cards: [card],
    onResolveIssue: () => true,
    onPinIssue: () => null
  };
  expect(
    render(createElement(PracticeV3IssuesFlowView, { ...props, initialBatchId: batch.id }))
  ).toContain('已贴入黑板');
  expect(
    render(createElement(PracticeV3IssuesFlowView, { ...props, initialBatchId: 'different-batch' }))
  ).not.toContain('已贴入黑板');
});
