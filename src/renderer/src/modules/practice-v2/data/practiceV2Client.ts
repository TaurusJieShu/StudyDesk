import type {
  AttemptRecord,
  CorrectionRecord,
  CreateQuestionV2Input,
  DashboardV2,
  EvidenceResolutionV2,
  FinishPaperV2Input,
  OpenEvidenceV2Input,
  PaperItemUpdateV2,
  PaperProgressItemV2,
  PaperProgressV2,
  PaperReviewItemV2,
  PaperReviewV2,
  PracticeV2Api,
  PracticeV2Bridge,
  PracticeV2Prefs,
  PracticeV2Result,
  RecallGradeV2,
  RevealExportV2Input,
  SaveItemProgressV2Input,
  SetPrefsV2Input,
  SkipPaperItemV2Input,
  StartSessionV2Input,
  SubmitAttemptV2Input,
  SubmitAttemptV2Result,
  UpdateQuestionV2Input
} from '../../../../../shared/practiceV2';
import {
  PracticeV2ErrorCode,
  practiceV2Failure,
  practiceV2Success
} from '../../../../../shared/practiceV2';
import {
  PRACTICE_V2_FIXTURE_NOW,
  clonePracticeV2Fixture,
  createPracticeV2FixtureClient,
  practiceV2FixtureDashboard,
  practiceV2FixtureExportPreviewBlank,
  practiceV2FixtureExportResult,
  practiceV2FixtureQuestionDetail,
  practiceV2FixturePaperProgress,
  practiceV2FixtureStagedImage,
  practiceV2FixtureAsset,
  practiceV2FixturePrefs
} from '../fixtures';
import type { PracticeV2Client } from '../ports';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Wrap an injected transport (preload bridge today, another trusted adapter in
 * tests or a future host) without reaching for a global `window` declaration.
 */
export function createPracticeV2Client(
  api: PracticeV2Api | PracticeV2Bridge,
  transport: PracticeV2Client['transport'] = 'ipc'
): PracticeV2Client {
  return {
    transport,
    getDashboardV2: () => api.getDashboardV2(),
    startSessionV2: (input) => api.startSessionV2(input),
    getPaperProgressV2: (paperId) => api.getPaperProgressV2(paperId),
    getPaperReviewV2: (paperId) => api.getPaperReviewV2(paperId),
    saveItemProgressV2: (input) => api.saveItemProgressV2(input),
    skipItemV2: (input) => api.skipItemV2(input),
    finishPaperV2: (input) => api.finishPaperV2(input),
    submitAttemptV2: (input) => api.submitAttemptV2(input),
    correctAttemptV2: (input) => api.correctAttemptV2(input),
    listQuestionsV2: (filter) => api.listQuestionsV2(filter),
    getQuestionDetailV2: (questionId) => api.getQuestionDetailV2(questionId),
    createQuestionV2: (input) => api.createQuestionV2(input),
    updateQuestionV2: (input) => api.updateQuestionV2(input),
    appendQuestionNoteV2: (input) => api.appendQuestionNoteV2(input),
    archiveQuestionV2: (input) => api.archiveQuestionV2(input),
    getPrefsV2: () => api.getPrefsV2(),
    setPrefsV2: (input) => api.setPrefsV2(input),
    resolveEvidenceV2: (input) => api.resolveEvidenceV2(input),
    stagePrivateImageV2: (input) => api.stagePrivateImageV2(input),
    commitPrivateImageV2: (input) => api.commitPrivateImageV2(input),
    previewSheetV2: (input) => api.previewSheetV2(input),
    exportSheetV2: (input) => api.exportSheetV2(input),
    ...('openEvidenceV2' in api && typeof api.openEvidenceV2 === 'function'
      ? { openEvidenceV2: (input: OpenEvidenceV2Input) => api.openEvidenceV2!(input) }
      : {}),
    ...('revealExportV2' in api && typeof api.revealExportV2 === 'function'
      ? { revealExportV2: (input: RevealExportV2Input) => api.revealExportV2!(input) }
      : {})
  };
}

export function optionCode(option: string): string {
  const match = option.trim().match(/^([A-Z])\s*[.、:：)\]]/i);
  return match?.[1] ? match[1].toUpperCase() : option.trim();
}

export function answerFromSelectedOptions(
  options: readonly string[],
  selectedOptions: readonly string[]
): string {
  const selected = new Set(selectedOptions);
  return options
    .filter((option) => selected.has(option))
    .map(optionCode)
    .join(',');
}

export function selectedOptionsFromAnswer(options: readonly string[], answer: string): string[] {
  const codes = new Set(
    answer
      .split(',')
      .map((part) => part.trim().toUpperCase())
      .filter(Boolean)
  );
  if (codes.size === 0) return [];
  return options.filter((option) => codes.has(optionCode(option)));
}

export interface MemoryPracticeV2Seed {
  dashboard?: DashboardV2;
  prefs?: PracticeV2Prefs;
  papers?: readonly PaperProgressV2[];
  evidence?: Readonly<Record<string, EvidenceResolutionV2>>;
}

function nextQuestionId(progress: PaperProgressV2): string | null {
  if (progress.completed) return null;
  return (
    progress.items.find((item) => item.status === 'pending' && item.questionAvailable)
      ?.questionId ??
    progress.items.find((item) => item.status === 'skipped' && item.questionAvailable)
      ?.questionId ??
    null
  );
}

function itemVersion(progress: PaperProgressV2, questionId: string): PaperProgressItemV2 | null {
  return progress.items.find((item) => item.questionId === questionId) ?? null;
}

function refreshCounts(progress: PaperProgressV2): void {
  progress.answeredCount = progress.items.filter((item) => item.status === 'answered').length;
  progress.skippedCount = progress.items.filter((item) => item.status === 'skipped').length;
  progress.pendingCount = progress.items.filter((item) => item.status === 'pending').length;
  progress.unavailableCount = progress.items.filter((item) => item.status === 'unavailable').length;
  progress.nextQuestionId = nextQuestionId(progress);
  progress.completed = progress.paper.status === 'completed';
}

/**
 * Deliberately synchronous in-memory fixture: methods return already-resolved
 * promises, so controller tests are deterministic without fake IPC or a clock.
 *
 * The mock implements the mutating practice loop (progress, skip, finish,
 * submit, correction, dashboard refresh) and delegates fixture-only surfaces
 * (question library, image staging, exports) to the shared read-only fixtures.
 */
export function createMemoryPracticeV2Client(seed: MemoryPracticeV2Seed = {}): PracticeV2Client {
  const fixtureClient = createPracticeV2FixtureClient();
  const papers = new Map<string, PaperProgressV2>();
  const evidence = new Map<string, EvidenceResolutionV2>();
  const corrections = new Map<string, CorrectionRecord[]>();
  let dashboard = clone(seed.dashboard ?? practiceV2FixtureDashboard);
  let prefs = clone(seed.prefs ?? practiceV2FixturePrefs);
  let paperSequence = 0;

  for (const candidate of seed.papers ?? []) {
    const progress = clone(candidate);
    papers.set(progress.paper.id, progress);
  }
  for (const [questionId, resolution] of Object.entries(seed.evidence ?? {})) {
    evidence.set(questionId, clone(resolution));
  }

  const findProgress = (paperId: string): PracticeProgressLookup => {
    const progress = papers.get(paperId);
    return progress ? { ok: true, progress } : { ok: false, code: 'NOT_FOUND' };
  };

  const progressResult = (paperId: string): PracticeV2Result<PaperProgressV2> => {
    const found = findProgress(paperId);
    if (!found.ok) {
      return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
    }
    return practiceV2Success(clone(found.progress));
  };

  const replaceDashboardActivePaper = (progress: PaperProgressV2): void => {
    const summary = {
      paperId: progress.paper.id,
      title: progress.paper.title,
      mode: progress.meta.sessionMode,
      answeredCount: progress.answeredCount,
      totalCount: progress.items.length,
      currentIndex: progress.meta.currentIndex,
      nextQuestionId: progress.nextQuestionId,
      updatedAt: progress.meta.updatedAt,
      statusDetail: progress.meta.statusDetail
    };
    dashboard.activePapers = dashboard.activePapers
      .filter((paper) => paper.paperId !== summary.paperId)
      .concat(progress.completed ? [] : [summary])
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  };

  const makeReview = (progress: PaperProgressV2): PaperReviewV2 => {
    const items: PaperReviewItemV2[] = progress.items.map((item) => {
      const attempts: AttemptRecord[] =
        item.status === 'answered' && item.attemptId
          ? [
              {
                id: item.attemptId,
                questionId: item.questionId,
                paperId: progress.paper.id,
                userAnswer: item.draftAnswer,
                isCorrect:
                  item.reflection?.recallGrade === undefined
                    ? null
                    : item.reflection.recallGrade >= 3,
                effectiveCorrect:
                  item.reflection?.recallGrade === undefined
                    ? null
                    : item.reflection.recallGrade >= 3,
                activeSeconds: Math.round(item.elapsedMs / 1000),
                hesitant: item.reflection?.effectiveHesitant ?? false,
                confidence: item.reflection?.effectiveHesitant ? 'hesitant' : 'sure',
                userNote: item.reflection?.reflectionNote ?? '',
                agentNote: '',
                createdAt: item.updatedAt
              }
            ]
          : [];
      const resolvedEvidence =
        evidence.get(item.questionId) ??
        ({
          questionId: item.questionId,
          paperId: progress.paper.id,
          status: 'missing',
          source: 'none',
          evidenceRevision: 0,
          target: null,
          displayLabel: '暂无来源',
          displayDetail: '未关联可用来源',
          safeUrl: null,
          reason: 'not-recorded',
          resolveToken: `memory-${item.questionId}`,
          checkedAt: PRACTICE_V2_FIXTURE_NOW
        } satisfies EvidenceResolutionV2);
      return {
        ...item,
        attempts,
        questionAttempts: attempts,
        corrections: corrections.get(item.attemptId ?? '') ?? [],
        timeline: attempts.map((attempt) => ({
          attempt,
          reflection: item.reflection,
          corrections: corrections.get(attempt.id) ?? []
        })),
        evidence: resolvedEvidence
      };
    });
    const gradeDistribution: Record<RecallGradeV2, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
    let hesitantCount = 0;
    let correctCount = 0;
    for (const item of items) {
      if (item.reflection) gradeDistribution[item.reflection.recallGrade] += 1;
      if (item.reflection?.effectiveHesitant) hesitantCount += 1;
      if (item.status === 'answered' && (item.reflection?.recallGrade ?? 0) >= 3) correctCount += 1;
    }
    const answeredCount = items.filter((item) => item.status === 'answered').length;
    return {
      paper: progress.paper,
      meta: progress.meta,
      items,
      answeredCount,
      correctCount,
      wrongCount: answeredCount - correctCount,
      totalElapsedMs: items.reduce((total, item) => total + item.elapsedMs, 0),
      hesitantCount,
      gradeDistribution,
      primaryRootCause: null,
      retryQuestionIds: items
        .filter(
          (item) =>
            item.status === 'answered' &&
            ((item.reflection?.recallGrade ?? 3) < 3 || item.reflection?.effectiveHesitant)
        )
        .map((item) => item.questionId),
      completed: progress.completed,
      isLegacy: progress.isLegacy
    };
  };

  const client: PracticeV2Client = {
    transport: 'mock',
    getDashboardV2: async () => practiceV2Success(clone(dashboard)),
    startSessionV2: async (input: StartSessionV2Input) => {
      const source =
        Array.from(papers.values()).find((entry) => entry.items.length > 0) ??
        (seed.papers?.[0] ? clone(seed.papers[0]) : null) ??
        clonePracticeV2Fixture(practiceV2FixturePaperProgress);
      const selectedIds =
        input.mode === 'custom'
          ? input.questionIds
          : input.mode === 'single'
            ? [input.questionId]
            : source.items.map((item) => item.questionId);
      const selectedItems = selectedIds
        .map((questionId) => source.items.find((item) => item.questionId === questionId))
        .filter((item): item is PaperProgressItemV2 => item !== undefined)
        .slice(0, input.mode === 'daily' && input.batch !== 'allDue' ? (input.batch ?? 10) : 100);
      if (selectedItems.length === 0) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'no questions available');
      }
      paperSequence += 1;
      const createdAt = new Date().toISOString();
      const paperId = `paper_memory_${paperSequence}`;
      const threshold = input.hesitateThresholdSeconds ?? prefs.hesitateThresholdSeconds;
      const items = selectedItems.map((item, orderIndex) => ({
        ...clone(item),
        paperId,
        orderIndex,
        status: 'pending' as const,
        attemptId: null,
        draftAnswer: '',
        draftScratchpad: '',
        draftStage: 'prompt' as const,
        elapsedMs: 0,
        version: 1,
        updatedAt: createdAt,
        reflection: null
      }));
      const progress: PaperProgressV2 = {
        paper: {
          id: paperId,
          title: input.title ?? '内存练习卷',
          intensity: 'smart',
          status: 'active',
          questionIds: items.map((item) => item.questionId),
          frozenQuestions: items.map((item) => item.question),
          hesitateThresholdSeconds: threshold,
          createdAt,
          completedAt: null
        },
        meta: {
          paperId,
          sessionMode: input.mode,
          examDate: input.examDate ?? null,
          examCutoffIso: null,
          thresholdSeconds: threshold,
          currentIndex: 0,
          version: 1,
          statusDetail: 'in_progress',
          updatedAt: createdAt
        },
        items,
        answeredCount: 0,
        skippedCount: 0,
        pendingCount: items.length,
        unavailableCount: 0,
        nextQuestionId: items[0]?.questionId ?? null,
        completed: false,
        isLegacy: false
      };
      papers.set(paperId, progress);
      replaceDashboardActivePaper(progress);
      return practiceV2Success(clone(progress));
    },
    getPaperProgressV2: async (paperId: string) => progressResult(paperId),
    getPaperReviewV2: async (paperId: string) => {
      const found = findProgress(paperId);
      if (!found.ok) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      }
      return practiceV2Success(clone(makeReview(found.progress)));
    },
    saveItemProgressV2: async (input: SaveItemProgressV2Input) => {
      const found = findProgress(input.paperId);
      if (!found.ok) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      }
      if (found.progress.completed) {
        return practiceV2Failure(PracticeV2ErrorCode.PAPER_COMPLETED, 'paper is completed');
      }
      const item = itemVersion(found.progress, input.questionId);
      if (!item) return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
      if (item.version !== input.expectedVersion) {
        return practiceV2Failure(PracticeV2ErrorCode.STALE_VERSION, 'paper item version changed');
      }
      const next: PaperProgressItemV2 = {
        ...item,
        draftAnswer: input.draftAnswer ?? item.draftAnswer,
        draftScratchpad: input.draftScratchpad ?? item.draftScratchpad,
        draftStage: input.draftStage ?? item.draftStage,
        elapsedMs: Math.max(item.elapsedMs, input.elapsedMs ?? item.elapsedMs),
        version: item.version + 1,
        updatedAt: new Date().toISOString()
      };
      found.progress.items = found.progress.items.map((entry) =>
        entry.questionId === next.questionId ? next : entry
      );
      if (input.currentIndex !== undefined) {
        found.progress.meta.currentIndex = Math.min(input.currentIndex, next.orderIndex);
      }
      found.progress.meta.version += 1;
      found.progress.meta.updatedAt = next.updatedAt;
      refreshCounts(found.progress);
      replaceDashboardActivePaper(found.progress);
      const update: PaperItemUpdateV2 = {
        item: clone(next),
        currentIndex: found.progress.meta.currentIndex,
        paperVersion: found.progress.meta.version
      };
      return practiceV2Success(update);
    },
    skipItemV2: async (input: SkipPaperItemV2Input) => {
      const found = findProgress(input.paperId);
      if (!found.ok) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      }
      if (found.progress.completed) {
        return practiceV2Failure(PracticeV2ErrorCode.PAPER_COMPLETED, 'paper is completed');
      }
      const item = itemVersion(found.progress, input.questionId);
      if (!item) return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
      if (item.status === 'answered') {
        return practiceV2Failure(PracticeV2ErrorCode.ALREADY_ANSWERED, 'question was answered');
      }
      if (item.version !== input.expectedVersion) {
        return practiceV2Failure(PracticeV2ErrorCode.STALE_VERSION, 'paper item version changed');
      }
      const next: PaperProgressItemV2 = {
        ...item,
        status: 'skipped',
        version: item.version + 1,
        updatedAt: new Date().toISOString()
      };
      found.progress.items = found.progress.items.map((entry) =>
        entry.questionId === next.questionId ? next : entry
      );
      found.progress.meta.version += 1;
      found.progress.meta.updatedAt = next.updatedAt;
      if (input.currentIndex !== undefined) {
        found.progress.meta.currentIndex = input.currentIndex;
      }
      refreshCounts(found.progress);
      const currentIndex =
        found.progress.items.find((entry) => entry.status === 'pending')?.orderIndex ??
        found.progress.meta.currentIndex;
      found.progress.meta.currentIndex = currentIndex;
      replaceDashboardActivePaper(found.progress);
      return practiceV2Success({
        item: clone(next),
        currentIndex,
        paperVersion: found.progress.meta.version
      });
    },
    finishPaperV2: async (input: FinishPaperV2Input) => {
      const found = findProgress(input.paperId);
      if (!found.ok) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      }
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== found.progress.meta.version
      ) {
        return practiceV2Failure(PracticeV2ErrorCode.STALE_VERSION, 'paper version changed');
      }
      const nowIso = new Date().toISOString();
      found.progress.items = found.progress.items.map((item) =>
        item.status === 'pending'
          ? { ...item, status: 'skipped', version: item.version + 1, updatedAt: nowIso }
          : item
      );
      found.progress.paper = {
        ...found.progress.paper,
        status: 'completed',
        completedAt: nowIso
      };
      found.progress.meta = {
        ...found.progress.meta,
        version: found.progress.meta.version + 1,
        statusDetail: 'finished',
        updatedAt: nowIso
      };
      refreshCounts(found.progress);
      replaceDashboardActivePaper(found.progress);
      return practiceV2Success(clone(found.progress));
    },
    submitAttemptV2: async (input: SubmitAttemptV2Input) => {
      const found = findProgress(input.paperId);
      if (!found.ok) {
        return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper not found');
      }
      if (found.progress.completed) {
        return practiceV2Failure(PracticeV2ErrorCode.PAPER_COMPLETED, 'paper is completed');
      }
      const item = itemVersion(found.progress, input.questionId);
      if (!item) return practiceV2Failure(PracticeV2ErrorCode.NOT_FOUND, 'paper item not found');
      if (item.status === 'answered') {
        return practiceV2Failure(PracticeV2ErrorCode.ALREADY_ANSWERED, 'question was answered');
      }
      if (item.version !== input.expectedVersion) {
        return practiceV2Failure(PracticeV2ErrorCode.STALE_VERSION, 'paper item version changed');
      }
      const threshold = found.progress.meta.thresholdSeconds;
      const autoHesitated = threshold > 0 && input.activeMs / 1000 >= threshold;
      const guessed = input.processTags.includes('guessed');
      const effectiveHesitant =
        (autoHesitated && !input.userDismissedHesitation) ||
        input.manualHesitant ||
        input.recallGrade === 2 ||
        guessed;
      const createdAt = new Date().toISOString();
      const attemptId = `att_memory_${input.requestId}`;
      const reflection = {
        attemptId,
        questionId: input.questionId,
        paperId: input.paperId,
        examCutoffIso: found.progress.meta.examCutoffIso,
        recallGrade: input.recallGrade,
        rootCauses: [...input.rootCauses],
        processTags: [
          ...(autoHesitated ? (['auto_hesitated'] as const) : []),
          ...input.processTags
        ],
        autoHesitated,
        userDismissedHesitation: input.userDismissedHesitation,
        manualHesitant: input.manualHesitant,
        scratchpadText: input.scratchpadText,
        reflectionNote: input.reflectionNote,
        createdAt,
        updatedAt: createdAt,
        effectiveHesitant
      };
      const nextItem: PaperProgressItemV2 = {
        ...item,
        status: 'answered',
        attemptId,
        draftAnswer: input.userAnswer,
        draftScratchpad: input.scratchpadText,
        draftStage: 'review',
        elapsedMs: Math.max(item.elapsedMs, input.activeMs),
        version: item.version + 1,
        updatedAt: createdAt,
        reflection
      };
      found.progress.items = found.progress.items.map((entry) =>
        entry.questionId === nextItem.questionId ? nextItem : entry
      );
      found.progress.meta.version += 1;
      found.progress.meta.updatedAt = createdAt;
      refreshCounts(found.progress);
      if (!found.progress.nextQuestionId) {
        found.progress.paper = {
          ...found.progress.paper,
          status: 'completed',
          completedAt: createdAt
        };
        found.progress.meta.statusDetail = 'completed';
        found.progress.completed = true;
      }
      const result: SubmitAttemptV2Result = {
        attemptId,
        paperId: input.paperId,
        questionId: input.questionId,
        userAnswer: input.userAnswer,
        createdAt,
        originalCorrect: input.recallGrade >= 3,
        effectiveCorrect: input.recallGrade >= 3,
        recallGrade: input.recallGrade,
        effectiveHesitant,
        autoHesitated,
        userDismissedHesitation: input.userDismissedHesitation,
        manualHesitant: input.manualHesitant,
        thresholdSeconds: threshold,
        confidence: guessed ? 'guessed' : effectiveHesitant ? 'hesitant' : 'sure',
        processTags: reflection.processTags,
        rootCauses: [...input.rootCauses],
        itemVersion: nextItem.version,
        paperVersion: found.progress.meta.version,
        nextQuestionId: found.progress.nextQuestionId,
        completed: found.progress.completed,
        reflection
      };
      replaceDashboardActivePaper(found.progress);
      return practiceV2Success(clone(result));
    },
    correctAttemptV2: async (input) => {
      const attemptId = input.attemptId;
      const correction: CorrectionRecord = {
        id: `cor_memory_${attemptId}`,
        attemptId,
        questionId: '',
        previousCorrect: true,
        newCorrect: input.newCorrect,
        reason: input.reason,
        createdAt: new Date().toISOString()
      };
      const list = corrections.get(attemptId) ?? [];
      corrections.set(attemptId, list.concat(correction));
      return practiceV2Success({
        correction,
        question: practiceV2FixtureQuestionDetail.question,
        reflection: null
      });
    },
    listQuestionsV2: (filter) => fixtureClient.listQuestionsV2(filter),
    getQuestionDetailV2: (questionId) => fixtureClient.getQuestionDetailV2(questionId),
    createQuestionV2: (input: CreateQuestionV2Input) => fixtureClient.createQuestionV2(input),
    updateQuestionV2: (input: UpdateQuestionV2Input) => fixtureClient.updateQuestionV2(input),
    appendQuestionNoteV2: (input) => fixtureClient.appendQuestionNoteV2(input),
    archiveQuestionV2: (input) => fixtureClient.archiveQuestionV2(input),
    getPrefsV2: async () => practiceV2Success(clone(prefs)),
    setPrefsV2: async (input: SetPrefsV2Input) => {
      prefs = {
        hesitateThresholdSeconds: input.hesitateThresholdSeconds ?? prefs.hesitateThresholdSeconds,
        defaultBatchSize: input.defaultBatchSize ?? prefs.defaultBatchSize
      };
      dashboard = { ...dashboard, prefs: clone(prefs) };
      return practiceV2Success(clone(prefs));
    },
    resolveEvidenceV2: async (input) => {
      const existing = evidence.get(input.questionId);
      if (existing) return practiceV2Success(clone(existing));
      return fixtureClient.resolveEvidenceV2(input);
    },
    stagePrivateImageV2: async () => practiceV2Success(clone(practiceV2FixtureStagedImage)),
    commitPrivateImageV2: async () => practiceV2Success(clone(practiceV2FixtureAsset)),
    previewSheetV2: async () => practiceV2Success(clone(practiceV2FixtureExportPreviewBlank)),
    exportSheetV2: async () => practiceV2Success(clone(practiceV2FixtureExportResult))
  };

  return client;
}

type PracticeProgressLookup =
  { ok: true; progress: PaperProgressV2 } | { ok: false; code: 'NOT_FOUND' };
