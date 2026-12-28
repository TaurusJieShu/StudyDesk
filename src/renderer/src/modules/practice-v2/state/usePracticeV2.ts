import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ModuleSurfaceMode } from '../../../../../shared/modules';
import type {
  ClientProcessTagV2,
  CorrectAttemptV2Result,
  DashboardV2,
  EvidenceResolutionV2,
  PaperItemV2,
  PaperProgressItemV2,
  PaperProgressV2,
  PaperReviewV2,
  PracticeV2Error,
  PracticeV2ErrorCode,
  PracticeV2Prefs,
  PracticeV2Result,
  QuestionRecord,
  RecallGradeV2,
  RootCauseV2,
  StartSessionV2Input,
  SubmitAttemptV2Input,
  SubmitAttemptV2Result
} from '../../../../../shared/practiceV2';
import {
  PRACTICE_V2_DEFAULT_PREFS,
  PracticeV2ErrorCode as ErrorCode
} from '../../../../../shared/practiceV2';
import {
  answerFromSelectedOptions,
  optionCode,
  selectedOptionsFromAnswer
} from '../data/practiceV2Client';
import type { PracticeV2Client, PracticeV2ViewRoute } from '../ports';
import {
  useQuietDwellTimer,
  type QuietDwellPauseReason,
  type QuietDwellTimerHandle
} from './useQuietDwellTimer';

export type PracticeV2FocusPhase = 'prompt' | 'revealed' | 'review';

export interface SubmitPracticeV2Options {
  processTags?: ClientProcessTagV2[];
  rootCauses?: RootCauseV2[];
  reflectionNote?: string;
  manualHesitant?: boolean;
}

export type PracticeV2SaveState = 'idle' | 'saving' | 'error';

export interface PracticeV2OrchestrationState {
  dashboard: DashboardV2 | null;
  dashboardLoading: boolean;
  dashboardError: PracticeV2Error | null;
  route: PracticeV2ViewRoute;
  paper: PaperProgressV2 | null;
  currentQuestionId: string | null;
  phase: PracticeV2FocusPhase;
  paused: boolean;
  draftAnswer: string;
  draftScratchpad: string;
  selectedOptions: string[];
  autoHesitationVisible: boolean;
  userDismissedHesitation: boolean;
  saveState: PracticeV2SaveState;
  saveError: PracticeV2Error | null;
  starting: boolean;
  startError: PracticeV2Error | null;
  focusLoadError: PracticeV2Error | null;
  submitting: boolean;
  pendingSubmitRequestId: string | null;
  submitError: PracticeV2Error | null;
  lastSubmit: SubmitAttemptV2Result | null;
  skipping: boolean;
  skipError: PracticeV2Error | null;
  finishing: boolean;
  finishError: PracticeV2Error | null;
  summary: PaperReviewV2 | null;
  summaryLoading: boolean;
  summaryError: PracticeV2Error | null;
  lastCorrection: CorrectAttemptV2Result | null;
  correctionError: PracticeV2Error | null;
  lastEvidence: EvidenceResolutionV2 | null;
  evidenceError: PracticeV2Error | null;
  overlayActive: boolean;
  evidenceActive: boolean;
  revision: number;
}

export interface PracticeV2ControllerOptions {
  getElapsedMs?: () => number;
  draftDebounceMs?: number;
  createRequestId?: (prefix: string) => string;
}

interface PendingSubmit {
  requestId: string;
  elapsedMs: number;
  payload: SubmitAttemptV2Input;
}

interface PendingCorrection {
  requestId: string;
  attemptId: string;
  newCorrect: boolean;
  reason: string;
}

interface PendingStart {
  input: StartSessionV2Input;
  requestId: string;
}

const DEFAULT_DRAFT_DEBOUNCE_MS = 650;

let requestSequence = 0;

function defaultRequestId(prefix: string): string {
  requestSequence += 1;
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `${prefix}_${uuid}`;
  return `${prefix}_${Date.now().toString(36)}_${requestSequence.toString(36)}`;
}

function errorFromUnknown(error: unknown, fallback: string): PracticeV2Error {
  return {
    code: ErrorCode.CONFLICT,
    message: error instanceof Error && error.message ? error.message : fallback,
    retryable: false
  };
}

function itemForQuestion(
  paper: PaperProgressV2 | null,
  questionId: string | null
): PaperProgressItemV2 | null {
  if (!paper || !questionId) return null;
  return paper.items.find((item) => item.questionId === questionId) ?? null;
}

function refreshPaperCounts(paper: PaperProgressV2): PaperProgressV2 {
  const answeredCount = paper.items.filter((item) => item.status === 'answered').length;
  const skippedCount = paper.items.filter((item) => item.status === 'skipped').length;
  const pendingCount = paper.items.filter((item) => item.status === 'pending').length;
  const unavailableCount = paper.items.filter((item) => item.status === 'unavailable').length;
  const next =
    paper.paper.status === 'completed'
      ? null
      : (paper.items.find((item) => item.status === 'pending' && item.questionAvailable) ??
        paper.items.find((item) => item.status === 'skipped' && item.questionAvailable) ??
        null);
  return {
    ...paper,
    answeredCount,
    skippedCount,
    pendingCount,
    unavailableCount,
    completed: paper.paper.status === 'completed',
    nextQuestionId: next?.questionId ?? null
  };
}

function pickFocusTarget(
  paper: PaperProgressV2,
  preferredQuestionId: string | null = null
): PaperProgressItemV2 | null {
  if (paper.paper.status === 'completed') return null;
  if (preferredQuestionId) {
    const preferred = paper.items.find(
      (item) =>
        item.questionId === preferredQuestionId &&
        item.questionAvailable &&
        (item.status === 'pending' || item.status === 'skipped')
    );
    if (preferred) return preferred;
  }
  return (
    paper.items.find((item) => item.status === 'pending' && item.questionAvailable) ??
    paper.items.find((item) => item.status === 'skipped' && item.questionAvailable) ??
    null
  );
}

function phaseForItem(item: PaperProgressItemV2): PracticeV2FocusPhase {
  if (item.status === 'answered') return 'review';
  return item.draftStage === 'revealed' ? 'revealed' : 'prompt';
}

function initialElapsed(item: PaperProgressItemV2 | null): number {
  return item ? Math.max(0, item.elapsedMs) : 0;
}

function mergeSavedItem(
  paper: PaperProgressV2,
  item: PaperItemV2,
  paperVersion: number,
  currentIndex: number
): PaperProgressV2 {
  const items = paper.items.map((entry) =>
    entry.questionId === item.questionId ? { ...entry, ...item } : entry
  );
  return refreshPaperCounts({
    ...paper,
    items,
    meta: {
      ...paper.meta,
      version: paperVersion,
      currentIndex,
      updatedAt: item.updatedAt
    }
  });
}

function initialControllerState(): PracticeV2OrchestrationState {
  return {
    dashboard: null,
    dashboardLoading: false,
    dashboardError: null,
    route: { name: 'overview' },
    paper: null,
    currentQuestionId: null,
    phase: 'prompt',
    paused: false,
    draftAnswer: '',
    draftScratchpad: '',
    selectedOptions: [],
    autoHesitationVisible: false,
    userDismissedHesitation: false,
    saveState: 'idle',
    saveError: null,
    starting: false,
    startError: null,
    focusLoadError: null,
    submitting: false,
    pendingSubmitRequestId: null,
    submitError: null,
    lastSubmit: null,
    skipping: false,
    skipError: null,
    finishing: false,
    finishError: null,
    summary: null,
    summaryLoading: false,
    summaryError: null,
    lastCorrection: null,
    correctionError: null,
    lastEvidence: null,
    evidenceError: null,
    overlayActive: false,
    evidenceActive: false,
    revision: 0
  };
}

/**
 * The single authoritative Practice V2 controller.
 *
 * Track C hosts and both windows must inject the same `PracticeV2Client` and
 * consume this object; no view keeps a second active paper, request id or
 * timer. The class is deliberately framework-free so its concurrency rules can
 * be unit-tested synchronously in Node.
 */
export class PracticeV2Controller {
  private state: PracticeV2OrchestrationState = initialControllerState();
  private readonly listeners = new Set<() => void>();
  private readonly client: PracticeV2Client;
  private readonly options: PracticeV2ControllerOptions;
  private draftDirty = false;
  private draftSequence = 0;
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  private draftSavePromise: Promise<boolean> | null = null;
  private pendingSubmit: PendingSubmit | null = null;
  private submitInFlight: Promise<SubmitAttemptV2Result | null> | null = null;
  private pendingCorrection: PendingCorrection | null = null;
  private retryIntent: {
    recallGrade: RecallGradeV2;
    options: SubmitPracticeV2Options;
  } | null = null;
  private retryStart: PendingStart | null = null;
  private dashboardLoaded = false;
  private disposed = false;

  constructor(client: PracticeV2Client, options: PracticeV2ControllerOptions = {}) {
    this.client = client;
    this.options = options;
  }

  getState = (): PracticeV2OrchestrationState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose = (): void => {
    this.disposed = true;
    this.clearDraftTimer();
    this.listeners.clear();
  };

  releaseTransientWork = (): void => {
    this.clearDraftTimer();
  };

  currentItem(): PaperProgressItemV2 | null {
    return itemForQuestion(this.state.paper, this.state.currentQuestionId);
  }

  currentQuestion(): QuestionRecord | null {
    return this.currentItem()?.question ?? null;
  }

  currentItemElapsedMs(): number {
    return initialElapsed(this.currentItem());
  }

  currentAttemptId(): string | null {
    return this.currentItem()?.attemptId ?? null;
  }

  async loadDashboard(force = false): Promise<void> {
    if (this.disposed) return;
    if (this.state.dashboardLoading) return;
    if (this.dashboardLoaded && !force) return;
    this.patch({ dashboardLoading: true, dashboardError: null });
    try {
      const result = await this.client.getDashboardV2();
      if (this.disposed) return;
      if (result.ok) {
        this.dashboardLoaded = true;
        this.patch({
          dashboard: result.data,
          dashboardLoading: false,
          dashboardError: null
        });
      } else {
        this.patch({ dashboardLoading: false, dashboardError: result.error });
      }
    } catch (error) {
      this.patch({
        dashboardLoading: false,
        dashboardError: errorFromUnknown(error, '概览载入失败')
      });
    }
  }

  async startSession(
    input: StartSessionV2Input,
    retryRequestId?: string
  ): Promise<PracticeV2Result<PaperProgressV2> | null> {
    if (this.state.starting || this.state.submitting) return null;
    const requestId =
      retryRequestId ??
      input.requestId ??
      (this.options.createRequestId ?? defaultRequestId)('start');
    this.retryStart = { input, requestId };
    this.patch({ starting: true, startError: null });
    try {
      const result = await this.client.startSessionV2({
        ...input,
        requestId
      });
      if (this.disposed) return result;
      if (result.ok) {
        this.retryStart = null;
        this.patch({ starting: false, startError: null });
        this.applyPaper(result.data, result.data.nextQuestionId, false);
        void this.loadDashboard(true);
      } else {
        if (result.error.retryable) {
          this.retryStart = { input, requestId };
        }
        this.patch({ starting: false, startError: result.error });
      }
      return result;
    } catch (error) {
      const failure = errorFromUnknown(error, '练习创建失败');
      this.retryStart = { input, requestId };
      this.patch({ starting: false, startError: failure });
      return { ok: false, error: failure };
    }
  }

  async retryStartSession(): Promise<PracticeV2Result<PaperProgressV2> | null> {
    if (!this.retryStart) return null;
    return this.startSession(this.retryStart.input, this.retryStart.requestId);
  }

  async resumePaper(paperId: string): Promise<boolean> {
    this.clearDraftTimer();
    this.draftDirty = false;
    this.pendingSubmit = null;
    this.patch({ focusLoadError: null, submitError: null, lastSubmit: null });
    try {
      const result = await this.client.getPaperProgressV2(paperId);
      if (this.disposed) return false;
      if (!result.ok) {
        this.patch({ focusLoadError: result.error });
        return false;
      }
      if (result.data.paper.status === 'completed') {
        await this.loadSummary(paperId);
        return true;
      }
      this.applyPaper(result.data, result.data.nextQuestionId, false);
      return true;
    } catch (error) {
      this.patch({
        focusLoadError: errorFromUnknown(error, '练习卷载入失败')
      });
      return false;
    }
  }

  async refreshAfterMutation(): Promise<void> {
    await this.loadDashboard(true);
    if (this.state.route.name === 'focus') {
      await this.reloadPaperPreservingLocal();
    } else if (this.state.route.name === 'summary') {
      await this.loadSummary(this.state.route.paperId);
    }
  }

  async returnToOverview(): Promise<boolean> {
    const paused = this.state.route.name === 'focus';
    if (paused) this.patch({ paused: true });
    if (paused && !(await this.flushDraftSave())) return false;
    this.clearDraftTimer();
    this.draftDirty = false;
    this.patch({
      route: { name: 'overview' },
      paused: false,
      pendingSubmitRequestId: null
    });
    this.pendingSubmit = null;
    await this.loadDashboard(true);
    return true;
  }

  setPaused(paused: boolean): void {
    this.patch({ paused });
  }

  togglePaused(): boolean {
    const next = !this.state.paused;
    this.patch({ paused: next });
    return next;
  }

  setOverlayActive(active: boolean): void {
    this.patch({ overlayActive: active });
  }

  markAutoHesitation(): void {
    if (this.state.phase !== 'prompt') return;
    if (this.state.userDismissedHesitation) return;
    if (this.state.autoHesitationVisible) return;
    this.patch({ autoHesitationVisible: true });
  }

  dismissAutoHesitation(): void {
    this.patch({
      autoHesitationVisible: false,
      userDismissedHesitation: true
    });
  }

  reveal(): void {
    const item = this.currentItem();
    if (this.state.phase !== 'prompt' || !item) return;
    const threshold = this.state.paper?.meta.thresholdSeconds ?? 0;
    const elapsed = Math.max(item.elapsedMs, this.options.getElapsedMs?.() ?? 0);
    const autoHesitated =
      threshold > 0 && elapsed >= threshold * 1000 && !this.state.userDismissedHesitation;
    this.patch({
      phase: 'revealed',
      autoHesitationVisible: autoHesitated
    });
    this.scheduleDraftSave();
  }

  updateDraftAnswer(value: string): void {
    if (this.state.phase === 'review') return;
    this.patch({
      draftAnswer: value,
      selectedOptions: selectedOptionsFromAnswer(this.currentQuestion()?.options ?? [], value)
    });
    this.scheduleDraftSave();
  }

  updateDraftScratchpad(value: string): void {
    if (this.state.phase === 'review') return;
    this.patch({ draftScratchpad: value });
    this.scheduleDraftSave();
  }

  setSelectedOptions(selectedOptions: string[]): void {
    const question = this.currentQuestion();
    if (!question || this.state.phase === 'review') return;
    this.patch({
      selectedOptions,
      draftAnswer: answerFromSelectedOptions(question.options, selectedOptions)
    });
    this.scheduleDraftSave();
  }

  selectOption(option: string): void {
    const question = this.currentQuestion();
    if (!question || this.state.phase === 'review') return;
    if (question.type === 'multi') {
      const current = new Set(this.state.selectedOptions);
      if (current.has(option)) current.delete(option);
      else current.add(option);
      this.setSelectedOptions(question.options.filter((candidate) => current.has(candidate)));
      return;
    }
    this.setSelectedOptions([option]);
  }

  selectOptionByCode(code: string): boolean {
    const option = this.currentQuestion()?.options.find(
      (candidate) => optionCode(candidate) === code.toUpperCase()
    );
    if (!option) return false;
    this.selectOption(option);
    return true;
  }

  async goToQuestion(questionId: string): Promise<boolean> {
    if (!this.state.paper) return false;
    if (!(await this.flushDraftSave())) return false;
    const item = itemForQuestion(this.state.paper, questionId);
    if (!item || !item.questionAvailable) return false;
    this.applyItem(item, this.state.paper);
    return true;
  }

  async goPreviousQuestion(): Promise<boolean> {
    const paper = this.state.paper;
    const item = this.currentItem();
    if (!paper || !item) return false;
    const previous = [...paper.items]
      .filter((candidate) => candidate.orderIndex < item.orderIndex)
      .sort((left, right) => right.orderIndex - left.orderIndex)
      .find((candidate) => candidate.questionAvailable);
    return previous ? this.goToQuestion(previous.questionId) : false;
  }

  async goNextQuestion(): Promise<boolean> {
    const paper = this.state.paper;
    const item = this.currentItem();
    if (!paper || !item) return false;
    if (!(await this.flushDraftSave())) return false;
    const currentPaper = this.state.paper ?? paper;
    const currentItem = this.currentItem() ?? item;
    const next = [...currentPaper.items]
      .filter(
        (candidate) =>
          candidate.orderIndex > currentItem.orderIndex &&
          candidate.questionAvailable &&
          (candidate.status === 'pending' ||
            candidate.status === 'skipped' ||
            candidate.status === 'answered')
      )
      .sort((left, right) => left.orderIndex - right.orderIndex)[0];
    if (next) return this.goToQuestion(next.questionId);
    await this.loadSummary(paper.paper.id);
    return true;
  }

  async skipCurrent(): Promise<boolean> {
    const initialPaper = this.state.paper;
    const initialItem = this.currentItem();
    if (!initialPaper || !initialItem || this.state.skipping || initialItem.status === 'answered') {
      return false;
    }
    await this.flushDraftSave();
    this.clearDraftTimer();
    this.draftDirty = false;
    const paper = this.state.paper ?? initialPaper;
    const item = this.currentItem() ?? initialItem;
    if (!paper || !item) return false;
    this.patch({ skipping: true, skipError: null });
    try {
      let result = await this.client.skipItemV2({
        paperId: paper.paper.id,
        questionId: item.questionId,
        expectedVersion: item.version
      });
      if (this.disposed) return false;
      if (!result.ok && result.error.code === ErrorCode.STALE_VERSION) {
        const refreshed = await this.client.getPaperProgressV2(paper.paper.id);
        if (refreshed.ok) {
          const refreshedItem = itemForQuestion(refreshed.data, item.questionId);
          if (refreshedItem && refreshedItem.status !== 'answered') {
            this.patch({ paper: refreshPaperCounts(refreshed.data) });
            result = await this.client.skipItemV2({
              paperId: paper.paper.id,
              questionId: item.questionId,
              expectedVersion: refreshedItem.version
            });
          }
        }
      }
      if (!result.ok) {
        this.patch({ skipping: false, skipError: result.error });
        if (result.error.code === ErrorCode.STALE_VERSION) {
          await this.reloadPaperPreservingLocal();
        }
        return false;
      }
      const currentPaper = this.state.paper ?? paper;
      const nextPaper = refreshPaperCounts({
        ...currentPaper,
        items: currentPaper.items.map((entry) =>
          entry.questionId === item.questionId ? { ...entry, ...result.data.item } : entry
        ),
        meta: {
          ...paper.meta,
          version: result.data.paperVersion,
          currentIndex: result.data.currentIndex,
          updatedAt: result.data.item.updatedAt
        }
      });
      this.patch({ skipping: false });
      const next = pickFocusTarget(nextPaper);
      if (next) {
        this.applyPaper(nextPaper, next.questionId, false);
      } else {
        this.patch({ paper: nextPaper, currentQuestionId: null, phase: 'prompt' });
        await this.loadSummary(nextPaper.paper.id);
      }
      void this.loadDashboard(true);
      return true;
    } catch (error) {
      this.patch({
        skipping: false,
        skipError: errorFromUnknown(error, '跳过失败')
      });
      return false;
    }
  }

  async finishEarly(): Promise<boolean> {
    if (!this.state.paper || this.state.finishing) return false;
    await this.flushDraftSave();
    let paper = this.state.paper;
    if (!paper) return false;
    this.patch({ finishing: true, finishError: null });
    try {
      let result = await this.client.finishPaperV2({
        paperId: paper.paper.id,
        expectedVersion: paper.meta.version
      });
      if (this.disposed) return false;
      if (!result.ok && result.error.code === ErrorCode.STALE_VERSION) {
        const refreshed = await this.client.getPaperProgressV2(paper.paper.id);
        if (refreshed.ok) {
          paper = refreshed.data;
          result = await this.client.finishPaperV2({
            paperId: paper.paper.id,
            expectedVersion: paper.meta.version
          });
        }
      }
      if (!result.ok) {
        this.patch({ finishing: false, finishError: result.error });
        if (result.error.code === ErrorCode.STALE_VERSION) {
          await this.reloadPaperPreservingLocal();
        }
        return false;
      }
      this.clearDraftTimer();
      this.draftDirty = false;
      this.patch({
        finishing: false,
        paper: result.data,
        currentQuestionId: null,
        paused: true
      });
      await this.loadSummary(result.data.paper.id);
      void this.loadDashboard(true);
      return true;
    } catch (error) {
      this.patch({
        finishing: false,
        finishError: errorFromUnknown(error, '提前结束失败')
      });
      return false;
    }
  }

  async flushDraftSave(): Promise<boolean> {
    this.clearDraftTimer();
    if (this.draftSavePromise) {
      const existing = await this.draftSavePromise;
      if (this.draftDirty) return this.flushDraftSave();
      return existing;
    }
    if (!this.draftDirty) return true;
    const sequence = this.draftSequence;
    const promise = this.saveDraftSnapshot(sequence);
    this.draftSavePromise = promise;
    const success = await promise;
    if (this.draftSavePromise === promise) this.draftSavePromise = null;
    if (success && this.draftDirty) return this.flushDraftSave();
    return success;
  }

  async submitCurrent(
    recallGrade: RecallGradeV2,
    options: SubmitPracticeV2Options = {}
  ): Promise<SubmitAttemptV2Result | null> {
    if (this.submitInFlight) return this.submitInFlight;
    const promise = this.pendingSubmit
      ? this.runSubmit(this.pendingSubmit)
      : this.beginSubmit(recallGrade, options);
    this.submitInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.submitInFlight === promise) this.submitInFlight = null;
    }
  }

  async retrySubmit(): Promise<SubmitAttemptV2Result | null> {
    if (this.submitInFlight) return this.submitInFlight;
    const promise = this.pendingSubmit
      ? this.runSubmit(this.pendingSubmit)
      : this.retryIntent
        ? this.beginSubmit(this.retryIntent.recallGrade, this.retryIntent.options)
        : Promise.resolve(null);
    this.submitInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.submitInFlight === promise) this.submitInFlight = null;
    }
  }

  async rejudge(
    attemptId: string,
    newCorrect: boolean,
    reason: string
  ): Promise<CorrectAttemptV2Result | null> {
    const normalizedReason = reason.trim() || '复核后改判';
    const existing = this.pendingCorrection;
    const requestId =
      existing &&
      existing.attemptId === attemptId &&
      existing.newCorrect === newCorrect &&
      existing.reason === normalizedReason
        ? existing.requestId
        : (this.options.createRequestId ?? defaultRequestId)('correct');
    this.pendingCorrection = {
      requestId,
      attemptId,
      newCorrect,
      reason: normalizedReason
    };
    this.patch({ correctionError: null, lastCorrection: null });
    try {
      const result = await this.client.correctAttemptV2({
        requestId,
        attemptId,
        newCorrect,
        reason: normalizedReason
      });
      if (this.disposed) return null;
      if (!result.ok) {
        this.patch({ correctionError: result.error });
        return null;
      }
      this.pendingCorrection = null;
      this.patch({ lastCorrection: result.data, correctionError: null });
      await this.reloadPaperPreservingLocal();
      if (this.state.route.name === 'summary') {
        await this.loadSummary(this.state.route.paperId);
      }
      void this.loadDashboard(true);
      return result.data;
    } catch (error) {
      this.patch({
        correctionError: errorFromUnknown(error, '改判失败')
      });
      return null;
    }
  }

  async openEvidence(
    questionId?: string | null
  ): Promise<PracticeV2Result<EvidenceResolutionV2> | null> {
    if (this.state.route.name === 'focus' && this.state.phase === 'prompt') return null;
    const targetId = questionId ?? this.state.currentQuestionId;
    if (!targetId) return null;
    this.patch({ evidenceActive: true, evidenceError: null });
    try {
      const result = await this.client.resolveEvidenceV2({
        questionId: targetId,
        paperId: this.state.paper?.paper.id ?? null
      });
      if (this.disposed) return result;
      if (result.ok) {
        this.patch({ lastEvidence: result.data, evidenceActive: false });
      } else {
        this.patch({ evidenceError: result.error, evidenceActive: false });
      }
      return result;
    } catch (error) {
      this.patch({
        evidenceError: errorFromUnknown(error, '来源核对失败'),
        evidenceActive: false
      });
      return null;
    }
  }

  async loadSummary(paperId: string): Promise<void> {
    this.patch({
      route: { name: 'summary', paperId },
      summaryLoading: true,
      summaryError: null,
      paused: true
    });
    try {
      const result = await this.client.getPaperReviewV2(paperId);
      if (this.disposed) return;
      if (result.ok) {
        this.patch({ summary: result.data, summaryLoading: false });
      } else {
        this.patch({ summaryLoading: false, summaryError: result.error });
      }
    } catch (error) {
      this.patch({
        summaryLoading: false,
        summaryError: errorFromUnknown(error, '本卷总结载入失败')
      });
    }
  }

  private async beginSubmit(
    recallGrade: RecallGradeV2,
    options: SubmitPracticeV2Options
  ): Promise<SubmitAttemptV2Result | null> {
    if (this.state.submitting) return null;
    if (this.state.phase === 'prompt') return null;
    const item = this.currentItem();
    this.ensurePaperReady();
    if (!item || item.status === 'answered') return null;
    if (!(await this.flushDraftSave())) {
      this.retryIntent = { recallGrade, options };
      this.patch({
        submitError: this.state.saveError ?? errorFromUnknown(null, '草稿尚未保存，暂不提交')
      });
      return null;
    }
    const current = this.currentItem();
    if (!current) return null;
    const question = current.question;
    const requestId = (this.options.createRequestId ?? defaultRequestId)('submit');
    this.retryIntent = null;
    this.pendingCorrection = null;
    const activeMs = Math.max(current.elapsedMs, this.options.getElapsedMs?.() ?? 0);
    const userAnswer =
      this.state.draftAnswer.trim() ||
      (question.options.length === 0 || question.type === 'essay' || question.type === 'blank'
        ? this.state.draftScratchpad.trim()
        : '');
    const payload: SubmitAttemptV2Input = {
      requestId,
      paperId: this.state.paper?.paper.id ?? '',
      questionId: current.questionId,
      expectedVersion: current.version,
      userAnswer,
      activeMs: Math.max(0, Math.round(activeMs)),
      recallGrade,
      manualHesitant: options.manualHesitant ?? false,
      userDismissedHesitation: this.state.userDismissedHesitation,
      processTags: [...(options.processTags ?? [])],
      rootCauses: [...(options.rootCauses ?? [])],
      scratchpadText: this.state.draftScratchpad,
      reflectionNote: options.reflectionNote?.trim() ?? ''
    };
    const elapsedMs = payload.activeMs;
    this.pendingSubmit = { requestId, elapsedMs, payload };
    return this.runSubmit(this.pendingSubmit);
  }

  private async runSubmit(pending: PendingSubmit): Promise<SubmitAttemptV2Result | null> {
    this.patch({
      submitting: true,
      submitError: null,
      pendingSubmitRequestId: pending.requestId
    });
    try {
      const result = await this.client.submitAttemptV2(pending.payload);
      if (this.disposed) return null;
      if (!result.ok) {
        if (result.error.code === ErrorCode.STALE_VERSION) {
          const refreshed = await this.refreshSubmitVersion(pending);
          if (refreshed) {
            this.pendingSubmit = refreshed;
            const retry = await this.client.submitAttemptV2(refreshed.payload);
            if (retry.ok) {
              this.pendingSubmit = null;
              this.retryIntent = null;
              this.patch({
                submitting: false,
                submitError: null,
                pendingSubmitRequestId: null,
                lastSubmit: retry.data
              });
              this.applySubmitResult(retry.data, refreshed.elapsedMs);
              void this.loadDashboard(true);
              return retry.data;
            }
            this.patch({
              submitting: false,
              submitError: retry.error,
              pendingSubmitRequestId: refreshed.requestId
            });
            return null;
          }
        }
        this.patch({
          submitting: false,
          submitError: result.error,
          pendingSubmitRequestId: pending.requestId
        });
        return null;
      }
      this.pendingSubmit = null;
      this.retryIntent = null;
      this.pendingCorrection = null;
      this.patch({
        submitting: false,
        submitError: null,
        pendingSubmitRequestId: null,
        lastSubmit: result.data
      });
      this.applySubmitResult(result.data, pending.elapsedMs);
      void this.loadDashboard(true);
      return result.data;
    } catch (error) {
      this.patch({
        submitting: false,
        submitError: errorFromUnknown(error, '提交失败'),
        pendingSubmitRequestId: pending.requestId
      });
      return null;
    }
  }

  /*
   * A draft flush can legitimately advance the item version. Keep the same
   * idempotency key and only refresh expectedVersion after a STALE_VERSION
   * rejection, then retry the identical payload once.
   */
  private async refreshSubmitVersion(pending: PendingSubmit): Promise<PendingSubmit | null> {
    const paperId = pending.payload.paperId;
    const result = await this.client.getPaperProgressV2(paperId);
    if (!result.ok) return null;
    const item = itemForQuestion(result.data, pending.payload.questionId);
    if (
      !item ||
      item.status === 'answered' ||
      !item.questionAvailable ||
      item.version === pending.payload.expectedVersion
    ) {
      return null;
    }
    return {
      ...pending,
      payload: {
        ...pending.payload,
        expectedVersion: item.version
      }
    };
  }

  private applySubmitResult(result: SubmitAttemptV2Result, elapsedMs: number): void {
    const paper = this.state.paper;
    if (!paper) return;
    const items = paper.items.map((item) =>
      item.questionId === result.questionId
        ? {
            ...item,
            status: 'answered' as const,
            attemptId: result.attemptId,
            draftAnswer: result.userAnswer,
            draftScratchpad: result.reflection.scratchpadText,
            draftStage: 'review' as const,
            elapsedMs: Math.max(item.elapsedMs, elapsedMs),
            version: result.itemVersion,
            updatedAt: result.createdAt,
            reflection: result.reflection
          }
        : item
    );
    let nextPaper = refreshPaperCounts({
      ...paper,
      items,
      meta: {
        ...paper.meta,
        version: result.paperVersion,
        updatedAt: result.createdAt
      }
    });
    if (result.completed) {
      nextPaper = {
        ...nextPaper,
        paper: {
          ...nextPaper.paper,
          status: 'completed',
          completedAt: result.createdAt
        },
        meta: {
          ...nextPaper.meta,
          statusDetail: 'completed',
          updatedAt: result.createdAt
        },
        completed: true,
        nextQuestionId: null
      };
      this.patch({
        paper: nextPaper,
        currentQuestionId: null,
        paused: true
      });
      void this.loadSummary(nextPaper.paper.id);
      return;
    }
    const next = pickFocusTarget(nextPaper, result.nextQuestionId);
    if (next) {
      this.applyPaper(nextPaper, next.questionId, false);
      return;
    }
    this.patch({
      paper: nextPaper,
      currentQuestionId: null,
      paused: true
    });
    void this.loadSummary(nextPaper.paper.id);
  }

  private applyPaper(
    rawPaper: PaperProgressV2,
    preferredQuestionId: string | null,
    preserveLocal: boolean
  ): void {
    const paper = refreshPaperCounts(rawPaper);
    const target = pickFocusTarget(paper, preferredQuestionId);
    if (!target) {
      this.patch({
        paper,
        route: { name: 'summary', paperId: paper.paper.id },
        currentQuestionId: null,
        paused: true,
        summaryLoading: true,
        summaryError: null
      });
      void this.loadSummary(paper.paper.id);
      return;
    }
    this.patch({
      paper,
      route: { name: 'focus', paperId: paper.paper.id },
      paused: false
    });
    this.applyItem(target, paper, preserveLocal);
  }

  private applyItem(
    item: PaperProgressItemV2,
    paper: PaperProgressV2,
    preserveLocal = false,
    keepAutoHesitation = false
  ): void {
    const sameItem = preserveLocal && this.state.currentQuestionId === item.questionId;
    const phase = phaseForItem(item);
    const dismissed = sameItem
      ? this.state.userDismissedHesitation
      : (item.reflection?.userDismissedHesitation ?? false);
    const threshold = paper.meta.thresholdSeconds;
    const reachedThreshold = threshold > 0 && item.elapsedMs >= threshold * 1000 && !dismissed;
    this.patch({
      paper,
      currentQuestionId: item.questionId,
      phase,
      paused: sameItem ? this.state.paused : false,
      draftAnswer: sameItem ? this.state.draftAnswer : item.draftAnswer,
      draftScratchpad: sameItem ? this.state.draftScratchpad : item.draftScratchpad,
      selectedOptions: sameItem
        ? this.state.selectedOptions
        : selectedOptionsFromAnswer(item.question.options, item.draftAnswer),
      autoHesitationVisible: keepAutoHesitation
        ? this.state.autoHesitationVisible
        : reachedThreshold,
      userDismissedHesitation: dismissed,
      saveState: 'idle',
      saveError: null,
      submitError: null,
      pendingSubmitRequestId: keepAutoHesitation ? this.state.pendingSubmitRequestId : null,
      lastEvidence: null,
      evidenceError: null
    });
    if (!sameItem) {
      this.pendingSubmit = null;
    }
  }

  private async reloadPaperPreservingLocal(): Promise<void> {
    const paperId = this.state.paper?.paper.id;
    if (!paperId) return;
    try {
      const result = await this.client.getPaperProgressV2(paperId);
      if (this.disposed || !result.ok) {
        if (!result.ok) this.patch({ focusLoadError: result.error });
        return;
      }
      const targetId = this.state.currentQuestionId ?? result.data.nextQuestionId;
      const target = itemForQuestion(result.data, targetId);
      if (!target) {
        this.applyPaper(result.data, result.data.nextQuestionId, false);
        return;
      }
      this.patch({ paper: refreshPaperCounts(result.data), focusLoadError: null });
      this.applyItem(target, refreshPaperCounts(result.data), true, true);
    } catch (error) {
      this.patch({
        focusLoadError: errorFromUnknown(error, '练习卷刷新失败')
      });
    }
  }

  private async saveDraftSnapshot(sequence: number): Promise<boolean> {
    const paper = this.state.paper;
    const item = this.currentItem();
    if (!paper || !item) {
      this.draftDirty = false;
      return true;
    }
    if (this.state.phase === 'review' || item.status === 'answered') {
      this.draftDirty = false;
      return true;
    }
    this.patch({ saveState: 'saving', saveError: null });
    const snapshot = {
      paperId: paper.paper.id,
      questionId: item.questionId,
      expectedVersion: item.version,
      draftAnswer: this.state.draftAnswer,
      draftScratchpad: this.state.draftScratchpad,
      draftStage: this.state.phase === 'revealed' ? ('revealed' as const) : ('prompt' as const),
      elapsedMs: Math.max(item.elapsedMs, this.options.getElapsedMs?.() ?? 0),
      currentIndex: item.orderIndex
    };
    try {
      let result = await this.client.saveItemProgressV2(snapshot);
      let expectedVersion = snapshot.expectedVersion;
      if (!result.ok && result.error.code === ErrorCode.STALE_VERSION) {
        const reloaded = await this.client.getPaperProgressV2(paper.paper.id);
        if (!reloaded.ok) {
          this.patch({ saveState: 'error', saveError: reloaded.error });
          return false;
        }
        const refreshedItem = itemForQuestion(reloaded.data, item.questionId);
        if (!refreshedItem || refreshedItem.status === 'answered') {
          this.patch({
            paper: refreshPaperCounts(reloaded.data),
            saveState: 'idle',
            saveError: null
          });
          await this.reloadPaperPreservingLocal();
          return false;
        }
        this.patch({ paper: refreshPaperCounts(reloaded.data) });
        expectedVersion = refreshedItem.version;
        result = await this.client.saveItemProgressV2({
          ...snapshot,
          expectedVersion
        });
      }
      if (!result.ok) {
        this.patch({ saveState: 'error', saveError: result.error });
        return false;
      }
      const current = this.state.paper;
      if (current) {
        this.patch({
          paper: mergeSavedItem(
            current,
            result.data.item,
            result.data.paperVersion,
            result.data.currentIndex
          ),
          saveState: 'idle',
          saveError: null
        });
      }
      if (this.draftSequence === sequence) this.draftDirty = false;
      return true;
    } catch (error) {
      this.patch({
        saveState: 'error',
        saveError: errorFromUnknown(error, '草稿保存失败')
      });
      return false;
    }
  }

  private scheduleDraftSave(): void {
    this.draftDirty = true;
    this.draftSequence += 1;
    this.clearDraftTimer();
    const delay = this.options.draftDebounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
    if (delay <= 0) return;
    this.draftTimer = setTimeout(() => {
      this.draftTimer = null;
      void this.flushDraftSave();
    }, delay);
  }

  private clearDraftTimer(): void {
    if (this.draftTimer !== null) {
      clearTimeout(this.draftTimer);
      this.draftTimer = null;
    }
  }

  private ensurePaperReady(): void {
    if (!this.state.paper) {
      throw new Error('no active paper');
    }
  }

  private patch(partial: Partial<PracticeV2OrchestrationState>): void {
    if (this.disposed) return;
    this.state = {
      ...this.state,
      ...partial,
      revision: this.state.revision + 1
    };
    for (const listener of this.listeners) listener();
  }
}

export interface UsePracticeV2Options extends PracticeV2ControllerOptions {
  surfaceMode?: ModuleSurfaceMode;
  autoLoadDashboard?: boolean;
}

export interface PracticeV2HookState extends PracticeV2OrchestrationState {
  currentItem: PaperProgressItemV2 | null;
  currentQuestion: QuestionRecord | null;
  currentAttemptId: string | null;
  elapsedMs: number;
  formattedElapsed: string;
  pauseReasons: QuietDwellPauseReason[];
  thresholdReached: boolean;
  surfaceMode: ModuleSurfaceMode;
  isStandalone: boolean;
}

export interface UsePracticeV2Result extends PracticeV2HookState {
  controller: PracticeV2Controller;
  timer: QuietDwellTimerHandle;
  prefs: PracticeV2Prefs;
  loadDashboard: (force?: boolean) => Promise<void>;
  startSession: (input: StartSessionV2Input) => Promise<PracticeV2Result<PaperProgressV2> | null>;
  retryStartSession: () => Promise<PracticeV2Result<PaperProgressV2> | null>;
  resumePaper: (paperId: string) => Promise<boolean>;
  returnToOverview: () => Promise<boolean>;
  refreshAfterMutation: () => Promise<void>;
  setPaused: (paused: boolean) => void;
  togglePaused: () => boolean;
  setOverlayActive: (active: boolean) => void;
  markAutoHesitation: () => void;
  dismissAutoHesitation: () => void;
  reveal: () => void;
  updateDraftAnswer: (value: string) => void;
  updateDraftScratchpad: (value: string) => void;
  setSelectedOptions: (options: string[]) => void;
  selectOption: (option: string) => void;
  selectOptionByCode: (code: string) => boolean;
  goToQuestion: (questionId: string) => Promise<boolean>;
  goPreviousQuestion: () => Promise<boolean>;
  goNextQuestion: () => Promise<boolean>;
  skipCurrent: () => Promise<boolean>;
  finishEarly: () => Promise<boolean>;
  flushDraftSave: () => Promise<boolean>;
  submitCurrent: (
    recallGrade: RecallGradeV2,
    options?: SubmitPracticeV2Options
  ) => Promise<SubmitAttemptV2Result | null>;
  retrySubmit: () => Promise<SubmitAttemptV2Result | null>;
  rejudge: (
    attemptId: string,
    newCorrect: boolean,
    reason: string
  ) => Promise<CorrectAttemptV2Result | null>;
  openEvidence: (
    questionId?: string | null
  ) => Promise<PracticeV2Result<EvidenceResolutionV2> | null>;
  loadSummary: (paperId: string) => Promise<void>;
}

/**
 * React binding for the authoritative controller. The quiet timer is injected
 * here so both docked and detached windows run the same state machine.
 */
export function usePracticeV2(
  client: PracticeV2Client,
  options: UsePracticeV2Options = {}
): UsePracticeV2Result {
  const timerRef = useRef<QuietDwellTimerHandle | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const controller = useMemo(
    () =>
      new PracticeV2Controller(client, {
        getElapsedMs: () => timerRef.current?.snapshot() ?? 0,
        draftDebounceMs: optionsRef.current.draftDebounceMs,
        createRequestId: optionsRef.current.createRequestId
      }),
    [client]
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState
  );
  const timer = useQuietDwellTimer({
    initiallyVisible: true,
    initiallyFocused: true,
    initiallyRevealed: state.phase !== 'prompt',
    enabled: false,
    thresholdSeconds: state.paper?.meta.thresholdSeconds ?? 0
  });
  timerRef.current = timer;
  const resetTimer = timer.reset;
  const setTimerEnabled = timer.setEnabled;
  const setTimerRevealed = timer.setRevealed;
  const setTimerManualPaused = timer.setManualPaused;
  const setTimerOverlay = timer.setOverlayActive;
  const setTimerEvidence = timer.setEvidenceActive;

  useEffect(() => {
    if (options.autoLoadDashboard === false) return;
    void controller.loadDashboard();
  }, [controller, options.autoLoadDashboard]);

  useEffect(() => () => controller.releaseTransientWork(), [controller]);

  const focusKey =
    state.route.name === 'focus' ? `${state.route.paperId}:${state.currentQuestionId ?? ''}` : null;
  useEffect(() => {
    if (!focusKey) return;
    resetTimer(controller.currentItemElapsedMs());
  }, [controller, focusKey, resetTimer]);

  useEffect(() => {
    setTimerEnabled(state.route.name === 'focus' && state.currentQuestionId !== null);
  }, [state.route.name, state.currentQuestionId, setTimerEnabled]);

  useEffect(() => {
    setTimerRevealed(state.phase !== 'prompt');
  }, [state.phase, setTimerRevealed]);

  useEffect(() => {
    setTimerManualPaused(state.paused);
  }, [state.paused, setTimerManualPaused]);

  useEffect(() => {
    setTimerOverlay(state.overlayActive);
  }, [state.overlayActive, setTimerOverlay]);

  useEffect(() => {
    setTimerEvidence(state.evidenceActive);
  }, [state.evidenceActive, setTimerEvidence]);

  useEffect(() => {
    if (
      state.route.name === 'focus' &&
      state.phase === 'prompt' &&
      state.currentQuestionId &&
      !state.userDismissedHesitation &&
      timer.thresholdReached
    ) {
      controller.markAutoHesitation();
    }
  }, [
    controller,
    state.route.name,
    state.phase,
    state.currentQuestionId,
    state.userDismissedHesitation,
    timer.thresholdReached
  ]);

  return {
    ...state,
    controller,
    timer,
    currentItem: controller.currentItem(),
    currentQuestion: controller.currentQuestion(),
    currentAttemptId: controller.currentAttemptId(),
    elapsedMs: timer.elapsedMs,
    formattedElapsed: timer.formatted,
    pauseReasons: timer.pauseReasons,
    thresholdReached: timer.thresholdReached,
    surfaceMode: options.surfaceMode ?? 'docked',
    isStandalone: (options.surfaceMode ?? 'docked') === 'detached',
    prefs: state.dashboard?.prefs ?? PRACTICE_V2_DEFAULT_PREFS,
    loadDashboard: (force?: boolean) => controller.loadDashboard(force),
    startSession: (input) => controller.startSession(input),
    retryStartSession: () => controller.retryStartSession(),
    resumePaper: (paperId) => controller.resumePaper(paperId),
    returnToOverview: () => controller.returnToOverview(),
    refreshAfterMutation: () => controller.refreshAfterMutation(),
    setPaused: (paused) => controller.setPaused(paused),
    togglePaused: () => controller.togglePaused(),
    setOverlayActive: (active) => controller.setOverlayActive(active),
    markAutoHesitation: () => controller.markAutoHesitation(),
    dismissAutoHesitation: () => controller.dismissAutoHesitation(),
    reveal: () => controller.reveal(),
    updateDraftAnswer: (value) => controller.updateDraftAnswer(value),
    updateDraftScratchpad: (value) => controller.updateDraftScratchpad(value),
    setSelectedOptions: (selected) => controller.setSelectedOptions(selected),
    selectOption: (option) => controller.selectOption(option),
    selectOptionByCode: (code) => controller.selectOptionByCode(code),
    goToQuestion: (questionId) => controller.goToQuestion(questionId),
    goPreviousQuestion: () => controller.goPreviousQuestion(),
    goNextQuestion: () => controller.goNextQuestion(),
    skipCurrent: () => controller.skipCurrent(),
    finishEarly: () => controller.finishEarly(),
    flushDraftSave: () => controller.flushDraftSave(),
    submitCurrent: (grade, submitOptions) => controller.submitCurrent(grade, submitOptions),
    retrySubmit: () => controller.retrySubmit(),
    rejudge: (attemptId, newCorrect, reason) => controller.rejudge(attemptId, newCorrect, reason),
    openEvidence: (questionId) => controller.openEvidence(questionId),
    loadSummary: (paperId) => controller.loadSummary(paperId)
  };
}

export type PracticeV2FocusPauseReason = QuietDwellPauseReason;
export type { PracticeV2ErrorCode };
