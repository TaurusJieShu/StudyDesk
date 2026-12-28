import '../../../styles/practice-v2-focus.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type {
  ClientProcessTagV2,
  EvidenceResolutionV2,
  QuestionRecord,
  RecallGradeV2,
  RootCauseV2
} from '../../../../../shared/practiceV2';
import {
  PROCESS_TAGS_V2,
  ROOT_CAUSES_V2,
  ROOT_CAUSE_LABELS_V2
} from '../../../../../shared/practiceV2';
import { renderPaperMarkdown } from '../../../ui/MarkdownRenderer';
import { optionCode } from '../data/practiceV2Client';
import {
  PRACTICE_V2_TEST_IDS,
  isPracticeV2ShortcutAllowed,
  type PracticeV2ShortcutContext
} from '../ports';
import type { PracticeV2FocusPhase, UsePracticeV2Result } from '../state/usePracticeV2';
import type { QuietDwellPauseReason } from '../state/useQuietDwellTimer';
import { EvidenceFootnote } from './EvidenceFootnote';
import {
  PracticeV2AlertIcon,
  PracticeV2ArrowLeftIcon,
  PracticeV2CheckIcon,
  PracticeV2ChevronDownIcon,
  PracticeV2ClockIcon,
  PracticeV2CloseIcon,
  PracticeV2PauseIcon,
  PracticeV2PlayIcon,
  PracticeV2SkipIcon,
  PracticeV2TargetIcon
} from './PracticeV2Icons';

export type FocusShortcutIntent =
  | { kind: 'exit' }
  | { kind: 'reveal' }
  | { kind: 'pause' }
  | { kind: 'scratchpad' }
  | { kind: 'note' }
  | { kind: 'evidence' }
  | { kind: 'previous' }
  | { kind: 'next' }
  | { kind: 'grade'; grade: RecallGradeV2 }
  | { kind: 'select-option-index'; index: number }
  | { kind: 'select-option-code'; code: string };

export interface FocusShortcutContext {
  key: string;
  keyCode?: number;
  isComposing: boolean;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  editableTarget: boolean;
  contentEditableTarget: boolean;
  nativeControlTarget: boolean;
  shortcutsSuspended: boolean;
}

const PROCESS_TAG_LABELS: Readonly<Record<ClientProcessTagV2, string>> = {
  guessed: '蒙的',
  no_idea: '没思路',
  revisit: '需再看'
};

const PAUSE_REASON_LABELS: Readonly<Record<QuietDwellPauseReason, string>> = {
  blur: '失焦暂停',
  visibilitychange: '页面隐藏暂停',
  overlay: '面板暂停',
  manual: '手动暂停',
  evidence: '查看来源暂停'
};

const GRADES: ReadonlyArray<{ grade: RecallGradeV2; label: string }> = [
  { grade: 1, label: '没想起' },
  { grade: 2, label: '模糊·卡壳' },
  { grade: 3, label: '想起了' },
  { grade: 4, label: '很熟练' }
];

/**
 * Pure shortcut resolver shared by the focus view and unit tests. Every
 * non-Escape key is suppressed while composing, repeating, using modifiers,
 * or typing inside an input / textarea / contenteditable / native control.
 */
export function resolveFocusShortcut(
  context: FocusShortcutContext,
  phase: PracticeV2FocusPhase
): FocusShortcutIntent | null {
  if (
    context.shortcutsSuspended ||
    context.isComposing ||
    context.keyCode === 229 ||
    context.repeat ||
    context.metaKey ||
    context.ctrlKey ||
    context.altKey ||
    context.shiftKey
  ) {
    return null;
  }
  const scope = phase === 'prompt' ? ('focus-prompt' as const) : ('focus-revealed' as const);
  const base: PracticeV2ShortcutContext = {
    scope,
    editableTarget: false,
    imeComposing: false,
    repeat: false,
    modifierPressed: false,
    nativeControlTarget: context.nativeControlTarget,
    shortcutsSuspended: false
  };
  const key = context.key === 'Spacebar' ? ' ' : context.key;
  const normalized = key.length === 1 ? key.toLowerCase() : key;
  if (normalized === 'Escape') {
    return isPracticeV2ShortcutAllowed('close-layer', base) ? { kind: 'exit' } : null;
  }
  if (context.editableTarget || context.contentEditableTarget) return null;
  if (context.nativeControlTarget) return null;

  if (normalized === 'p') {
    return isPracticeV2ShortcutAllowed('pause', base) ? { kind: 'pause' } : null;
  }
  if (normalized === 'o') {
    if (phase === 'prompt') return null;
    return isPracticeV2ShortcutAllowed('evidence', base) ? { kind: 'evidence' } : null;
  }
  if (phase === 'prompt') {
    if (normalized === ' ') {
      return isPracticeV2ShortcutAllowed('confirm-answer', base) ? { kind: 'reveal' } : null;
    }
    if (normalized === 't') {
      return isPracticeV2ShortcutAllowed('scratchpad', base) ? { kind: 'scratchpad' } : null;
    }
    if (/^[1-9]$/.test(normalized)) {
      return { kind: 'select-option-index', index: Number(normalized) - 1 };
    }
    if (/^[a-d]$/.test(normalized)) {
      return { kind: 'select-option-code', code: normalized.toUpperCase() };
    }
    if (normalized === '[') return { kind: 'previous' };
    if (normalized === ']') return { kind: 'next' };
    return null;
  }

  if (phase === 'revealed') {
    if (/^[1-4]$/.test(normalized)) {
      const grade = Number(normalized) as RecallGradeV2;
      const shortcut = `score-${grade}` as const;
      return isPracticeV2ShortcutAllowed(shortcut, base) ? { kind: 'grade', grade } : null;
    }
    if (normalized === 'n') {
      return isPracticeV2ShortcutAllowed('note', base) ? { kind: 'note' } : null;
    }
    if (normalized === '[') return { kind: 'previous' };
    if (normalized === ']') return { kind: 'next' };
  }
  return null;
}

/**
 * Structural subset of `UsePracticeV2Result`, so both windows can pass the
 * hook result through unchanged.
 */
export type PracticeV2FocusBinding = Pick<
  UsePracticeV2Result,
  | 'paper'
  | 'currentItem'
  | 'currentQuestion'
  | 'currentQuestionId'
  | 'currentAttemptId'
  | 'phase'
  | 'paused'
  | 'pauseReasons'
  | 'elapsedMs'
  | 'formattedElapsed'
  | 'thresholdReached'
  | 'saveState'
  | 'saveError'
  | 'submitting'
  | 'pendingSubmitRequestId'
  | 'submitError'
  | 'skipping'
  | 'skipError'
  | 'finishError'
  | 'lastSubmit'
  | 'lastCorrection'
  | 'correctionError'
  | 'lastEvidence'
  | 'evidenceError'
  | 'evidenceActive'
  | 'autoHesitationVisible'
  | 'userDismissedHesitation'
  | 'draftAnswer'
  | 'draftScratchpad'
  | 'selectedOptions'
  | 'returnToOverview'
  | 'togglePaused'
  | 'reveal'
  | 'selectOption'
  | 'selectOptionByCode'
  | 'updateDraftAnswer'
  | 'updateDraftScratchpad'
  | 'submitCurrent'
  | 'retrySubmit'
  | 'dismissAutoHesitation'
  | 'skipCurrent'
  | 'finishEarly'
  | 'goPreviousQuestion'
  | 'goNextQuestion'
  | 'goToQuestion'
  | 'rejudge'
  | 'openEvidence'
>;

export interface FocusPracticeViewProps {
  practice: PracticeV2FocusBinding;
  onNavigateEvidence?: (resolution: EvidenceResolutionV2) => void | Promise<unknown>;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.closest('[contenteditable="true"]') !== null;
}

function isContentEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.closest('[contenteditable="true"]') !== null;
}

function isNativeControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (
    tag === 'BUTTON' ||
    tag === 'A' ||
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT'
  ) {
    return true;
  }
  return target.closest('button, a, input, textarea, select') !== null;
}

function safeQuestionImageUrl(question: QuestionRecord): string | null {
  const raw = question.imageUrl?.trim();
  if (!raw) return null;
  if (
    raw.startsWith('studydesk-asset://') ||
    raw.startsWith('https://') ||
    raw.startsWith('http://') ||
    /^data:image\/(?:png|jpeg);base64,/i.test(raw)
  ) {
    return raw;
  }
  return null;
}

function gradeLabel(grade: RecallGradeV2): string {
  return GRADES.find((entry) => entry.grade === grade)?.label ?? String(grade);
}

export function FocusPracticeView({
  practice,
  onNavigateEvidence
}: FocusPracticeViewProps): ReactElement {
  const {
    paper,
    currentItem,
    currentQuestion,
    phase,
    formattedElapsed,
    thresholdReached,
    paused,
    pauseReasons,
    saveState,
    saveError,
    submitting,
    pendingSubmitRequestId,
    submitError,
    lastSubmit,
    correctionError,
    lastEvidence,
    evidenceError,
    evidenceActive,
    autoHesitationVisible,
    userDismissedHesitation,
    draftScratchpad,
    selectedOptions
  } = practice;

  const [scratchpadOpen, setScratchpadOpen] = useState(Boolean(draftScratchpad));
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editingOptions, setEditingOptions] = useState(false);
  const [rootCauses, setRootCauses] = useState<RootCauseV2[]>([]);
  const [processTags, setProcessTags] = useState<ClientProcessTagV2[]>([]);
  const [reflectionNote, setReflectionNote] = useState('');
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [correctionSaved, setCorrectionSaved] = useState(false);
  const [pendingFocus, setPendingFocus] = useState<'scratchpad' | 'note' | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [confirmFinishOpen, setConfirmFinishOpen] = useState(false);
  const [rejudging, setRejudging] = useState(false);
  const [autoEvidence, setAutoEvidence] = useState<EvidenceResolutionV2 | null>(null);
  const scratchpadRef = useRef<HTMLTextAreaElement | null>(null);
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingCorrectionQuestionRef = useRef<string | null>(null);
  const latestRef = useRef({
    practice,
    scratchpadOpen,
    detailsOpen,
    lightboxOpen,
    confirmFinishOpen
  });
  latestRef.current = {
    practice,
    scratchpadOpen,
    detailsOpen,
    lightboxOpen,
    confirmFinishOpen
  };

  const questionId = currentQuestion?.id ?? currentItem?.questionId ?? null;
  useEffect(() => {
    const latest = latestRef.current.practice;
    setScratchpadOpen(Boolean(latest.draftScratchpad));
    setDetailsOpen(false);
    setEditingOptions(false);
    setRootCauses([]);
    setProcessTags([]);
    setReflectionNote('');
    setCorrectionOpen(false);
    setCorrectionSaved(false);
    setLightboxOpen(false);
    setConfirmFinishOpen(false);
    setPendingFocus(null);
    if (
      questionId &&
      pendingCorrectionQuestionRef.current === questionId &&
      latest.currentItem?.status === 'answered'
    ) {
      pendingCorrectionQuestionRef.current = null;
      setCorrectionOpen(true);
    }
  }, [questionId]);

  const resolveEvidenceRef = useRef(practice.openEvidence);
  resolveEvidenceRef.current = practice.openEvidence;
  const evidenceResolvedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!questionId || phase === 'prompt') {
      setAutoEvidence(null);
      return;
    }
    if (evidenceResolvedForRef.current === questionId) return;
    evidenceResolvedForRef.current = questionId;
    void resolveEvidenceRef.current(questionId).then((result) => {
      if (result?.ok) setAutoEvidence(result.data);
    });
  }, [phase, questionId]);

  useEffect(() => {
    if (pendingFocus === 'scratchpad' && scratchpadRef.current) {
      scratchpadRef.current.focus();
      setPendingFocus(null);
    } else if (pendingFocus === 'note' && noteRef.current) {
      noteRef.current.focus();
      setPendingFocus(null);
    }
  }, [pendingFocus, scratchpadOpen, detailsOpen]);

  const options = currentQuestion?.options ?? [];
  const questionType = currentQuestion?.type ?? 'essay';
  const imageUrl = currentQuestion ? safeQuestionImageUrl(currentQuestion) : null;
  const pausedNow = paused || pauseReasons.length > 0;
  const pausedLabel =
    pauseReasons.length > 0
      ? pauseReasons.map((reason) => PAUSE_REASON_LABELS[reason]).join(' · ')
      : '手动暂停';
  const index = currentItem ? currentItem.orderIndex + 1 : 0;
  const total = paper?.items.length ?? 0;
  const progressPercent = total > 0 ? Math.min(100, Math.max(0, (index / total) * 100)) : 0;
  const thresholdSeconds = paper?.meta.thresholdSeconds ?? 0;
  const canGoPrevious = Boolean(
    paper && currentItem && paper.items.some((item) => item.orderIndex < currentItem.orderIndex)
  );
  const canGoNext = Boolean(
    paper && currentItem && currentItem.orderIndex + 1 < paper.items.length
  );
  const hasEmptyAnswer = (currentQuestion?.answer ?? '').trim().length === 0;

  const handleEvidence = useCallback(async (): Promise<void> => {
    if (!questionId) return;
    const result = await practice.openEvidence(questionId);
    if (
      result?.ok &&
      onNavigateEvidence &&
      (result.data.status === 'ready' || result.data.status === 'partial') &&
      result.data.target
    ) {
      await onNavigateEvidence(result.data);
    }
  }, [onNavigateEvidence, practice, questionId]);

  const handleGrade = useCallback(
    async (grade: RecallGradeV2): Promise<void> => {
      if (submitting || pendingSubmitRequestId) return;
      await practice.submitCurrent(grade, {
        processTags,
        rootCauses,
        reflectionNote
      });
    },
    [pendingSubmitRequestId, practice, processTags, reflectionNote, rootCauses, submitting]
  );
  const handleGradeRef = useRef(handleGrade);
  handleGradeRef.current = handleGrade;
  const handleEvidenceRef = useRef(handleEvidence);
  handleEvidenceRef.current = handleEvidence;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const toggleRootCause = (cause: RootCauseV2): void => {
    setRootCauses((current) =>
      current.includes(cause) ? current.filter((item) => item !== cause) : [...current, cause]
    );
  };

  const toggleProcessTag = (tag: ClientProcessTagV2): void => {
    setProcessTags((current) =>
      current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag]
    );
  };

  const handleRejudge = async (attemptId: string, newCorrect: boolean): Promise<void> => {
    if (rejudging) return;
    setRejudging(true);
    setCorrectionSaved(false);
    try {
      const result = await practice.rejudge(
        attemptId,
        newCorrect,
        reflectionNote.trim() || '复核后改判'
      );
      if (result) {
        setCorrectionSaved(true);
        setCorrectionOpen(false);
      }
    } finally {
      setRejudging(false);
    }
  };

  const openPreviousCorrection = async (): Promise<void> => {
    if (!lastSubmit) return;
    pendingCorrectionQuestionRef.current = lastSubmit.questionId;
    const moved = await practice.goToQuestion(lastSubmit.questionId);
    if (!moved) pendingCorrectionQuestionRef.current = null;
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const latest = latestRef.current;
      if (latest.confirmFinishOpen) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setConfirmFinishOpen(false);
        }
        return;
      }
      if (latest.lightboxOpen) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setLightboxOpen(false);
        }
        return;
      }
      const context: FocusShortcutContext = {
        key: event.key,
        keyCode: event.keyCode,
        isComposing: event.isComposing,
        repeat: event.repeat,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        editableTarget: isEditableTarget(event.target),
        contentEditableTarget: isContentEditableTarget(event.target),
        nativeControlTarget: isNativeControlTarget(event.target),
        shortcutsSuspended: event.defaultPrevented || latest.practice.submitting
      };
      const active = latest.practice;
      const intent = resolveFocusShortcut(context, active.phase);
      if (!intent) return;
      if (active.paused && intent.kind !== 'pause' && intent.kind !== 'exit') return;
      switch (intent.kind) {
        case 'exit':
          event.preventDefault();
          void active.returnToOverview();
          return;
        case 'pause':
          event.preventDefault();
          active.togglePaused();
          return;
        case 'evidence':
          if (active.phase === 'prompt') return;
          event.preventDefault();
          void handleEvidenceRef.current();
          return;
        case 'reveal':
          event.preventDefault();
          if (active.phase === 'prompt') active.reveal();
          return;
        case 'scratchpad':
          event.preventDefault();
          setScratchpadOpen(true);
          setPendingFocus('scratchpad');
          return;
        case 'note':
          event.preventDefault();
          setDetailsOpen(true);
          setPendingFocus('note');
          return;
        case 'grade':
          if (active.phase !== 'revealed') return;
          event.preventDefault();
          void handleGradeRef.current(intent.grade);
          return;
        case 'select-option-index': {
          if (active.phase !== 'prompt') return;
          const option = optionsRef.current[intent.index];
          if (!option) return;
          event.preventDefault();
          active.selectOption(option);
          return;
        }
        case 'select-option-code': {
          if (active.phase !== 'prompt') return;
          const option = optionsRef.current.find(
            (candidate) => optionCode(candidate).toUpperCase() === intent.code
          );
          if (!option) return;
          event.preventDefault();
          active.selectOption(option);
          return;
        }
        case 'previous':
          event.preventDefault();
          void active.goPreviousQuestion();
          return;
        case 'next':
          event.preventDefault();
          void active.goNextQuestion();
          return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const rootCausesSummary = useMemo(
    () => rootCauses.map((cause) => ROOT_CAUSE_LABELS_V2[cause]).join('、'),
    [rootCauses]
  );

  if (!paper || !currentItem || !currentQuestion) {
    return (
      <section className="pv2-focus" data-testid={PRACTICE_V2_TEST_IDS.focus} aria-busy="true">
        <div className="pv2-focus__empty">正在载入专注练习…</div>
      </section>
    );
  }

  const isReview = phase === 'review';
  const currentAttemptId = isReview
    ? practice.currentAttemptId
    : lastSubmit?.questionId === currentQuestion.id
      ? lastSubmit.attemptId
      : null;
  const reflection = currentItem.reflection;

  return (
    <section
      className={`pv2-focus${pausedNow ? ' is-paused' : ''}`}
      data-testid={PRACTICE_V2_TEST_IDS.focus}
      data-phase={phase}
    >
      <header className="pv2-focus-topbar">
        <button
          type="button"
          className="pv2-focus-topbar__back"
          onClick={() => void practice.returnToOverview()}
          aria-label="返回并暂停 (Esc)"
        >
          <PracticeV2ArrowLeftIcon size={15} />
          <span>返回并暂停</span>
          <span className="pv2-focus-topbar__key">(Esc)</span>
        </button>
        <div className="pv2-focus-progress" aria-label={`第 ${index} 题，共 ${total} 题`}>
          <span className="pv2-focus-progress__count">
            {index} / {total}
          </span>
          <div className="pv2-focus-progress__track" aria-hidden="true">
            <div className="pv2-focus-progress__fill" style={{ width: `${progressPercent}%` }} />
          </div>
        </div>
        <div
          className={`pv2-focus-timer${thresholdReached ? ' is-warm' : ''}`}
          title={
            thresholdSeconds > 0
              ? `静默计时 · ${thresholdSeconds} 秒阈值`
              : '静默计时 · 自动犹豫已关闭'
          }
          aria-label={`静默计时 ${formattedElapsed}`}
          aria-live="off"
        >
          <PracticeV2ClockIcon size={14} />
          <span className="pv2-focus-timer__value">{formattedElapsed}</span>
        </div>
      </header>

      <div className="pv2-focus__scroll">
        <article className={`pv2-focus-paper${pausedNow ? ' is-paused' : ''}`}>
          {pausedNow ? (
            <div className="pv2-pause-banner" role="status" aria-live="polite">
              <span>{pausedLabel}</span>
              {paused ? (
                <button
                  type="button"
                  className="pv2-link-button"
                  onClick={() => practice.togglePaused()}
                >
                  继续 (P)
                </button>
              ) : (
                <span className="pv2-muted">回到页面后自动继续</span>
              )}
            </div>
          ) : null}

          <div className="pv2-question-meta">
            <span className="pv2-question-meta__topic">
              {[currentQuestion.subject, currentQuestion.topic].filter(Boolean).join(' · ') ||
                '未分类'}
            </span>
            <span className="pv2-question-meta__type">
              {questionType === 'single'
                ? '单选'
                : questionType === 'multi'
                  ? '多选'
                  : questionType === 'blank'
                    ? '填空'
                    : '解答'}
            </span>
          </div>

          <div className="pv2-question-stem">
            {currentQuestion.stem.trim()
              ? renderPaperMarkdown(currentQuestion.stem)
              : '（题干为空）'}
          </div>

          {imageUrl ? (
            <button
              type="button"
              className="pv2-question-image"
              onClick={() => setLightboxOpen(true)}
              aria-label="放大题目图片"
            >
              <img src={imageUrl} alt="题目配图" />
            </button>
          ) : null}

          {phase === 'prompt' ? (
            <>
              {options.length > 0 ? (
                <>
                  <div
                    className="pv2-options"
                    role={questionType === 'multi' ? 'group' : 'radiogroup'}
                    aria-label="选项"
                  >
                    {options.map((option, optionIndex) => {
                      const selected = selectedOptions.includes(option);
                      return (
                        <button
                          key={`${option}-${optionIndex}`}
                          type="button"
                          className={`pv2-option${selected ? ' is-selected' : ''}`}
                          aria-pressed={selected}
                          disabled={pausedNow || submitting}
                          onClick={() => {
                            setEditingOptions(false);
                            practice.selectOption(option);
                          }}
                        >
                          <span className="pv2-option__key" aria-hidden="true">
                            {optionIndex < 9 ? optionIndex + 1 : optionCode(option)}
                          </span>
                          <span className="pv2-option__marker" aria-hidden="true">
                            {selected ? <PracticeV2CheckIcon size={13} /> : null}
                          </span>
                          <span className="pv2-option__text">{option}</span>
                        </button>
                      );
                    })}
                  </div>
                  {editingOptions ? (
                    <textarea
                      autoFocus
                      className="pv2-textarea pv2-options__answer"
                      data-practice-v2-editable="true"
                      rows={2}
                      value={practice.draftAnswer}
                      aria-label="补写作答"
                      placeholder="可以补写文字作答，例如推导、步骤或多选项组合…"
                      disabled={pausedNow}
                      onChange={(event) => practice.updateDraftAnswer(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.currentTarget.blur();
                          setEditingOptions(false);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="pv2-link-button pv2-options__edit"
                      onClick={() => setEditingOptions(true)}
                    >
                      补写作答
                    </button>
                  )}
                </>
              ) : null}

              <div className="pv2-scratchpad">
                <button
                  type="button"
                  className="pv2-link-button pv2-scratchpad__toggle"
                  onClick={() => {
                    setScratchpadOpen((open) => !open);
                    if (!scratchpadOpen) setPendingFocus('scratchpad');
                  }}
                  aria-expanded={scratchpadOpen}
                >
                  <PracticeV2TargetIcon size={14} />
                  <span>{scratchpadOpen ? '收起思路草稿' : '写下关键思路或答案'}</span>
                  <kbd className="pv2-kbd">T</kbd>
                </button>
                {scratchpadOpen ? (
                  <textarea
                    ref={scratchpadRef}
                    className="pv2-textarea pv2-scratchpad__input"
                    data-practice-v2-editable="true"
                    value={draftScratchpad}
                    placeholder="先写下关键思路、公式或答案要点，揭晓后仍会保留…"
                    rows={3}
                    disabled={pausedNow}
                    onChange={(event) => practice.updateDraftScratchpad(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.currentTarget.blur();
                      }
                    }}
                  />
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div className="pv2-answer" data-testid="practice-v2-answer-panel">
                <div className="pv2-answer__block">
                  <p className="pv2-kicker">参考答案</p>
                  {hasEmptyAnswer ? (
                    <p className="pv2-answer__empty">
                      这道题还没有补充参考答案，可按自己的回忆自评，或先跳过。
                    </p>
                  ) : (
                    <div className="pv2-answer__content">
                      {renderPaperMarkdown(currentQuestion.answer)}
                    </div>
                  )}
                </div>
                {currentQuestion.analysis.trim() ? (
                  <div className="pv2-answer__block pv2-answer__block--analysis">
                    <p className="pv2-kicker">解析</p>
                    <div className="pv2-answer__content">
                      {renderPaperMarkdown(currentQuestion.analysis)}
                    </div>
                  </div>
                ) : null}
              </div>

              {!isReview ? (
                <>
                  {autoHesitationVisible && !userDismissedHesitation ? (
                    <div className="pv2-auto-hesitation">
                      <span className="pv2-auto-hesitation__pill">
                        自动·犹豫 · {thresholdSeconds}s
                      </span>
                      <button
                        type="button"
                        className="pv2-link-button"
                        onClick={() => practice.dismissAutoHesitation()}
                      >
                        取消标记
                      </button>
                    </div>
                  ) : null}

                  <div className="pv2-grade-row" role="group" aria-label="四档自评">
                    {GRADES.map((entry) => (
                      <button
                        key={entry.grade}
                        type="button"
                        className="pv2-grade"
                        aria-label={`${entry.grade} ${entry.label}`}
                        aria-keyshortcuts={String(entry.grade)}
                        disabled={submitting || Boolean(pendingSubmitRequestId)}
                        onClick={() => void handleGrade(entry.grade)}
                        data-testid={`practice-v2-grade-${entry.grade}`}
                      >
                        {entry.grade} {entry.label}
                      </button>
                    ))}
                  </div>
                  <p className="pv2-grade-hint">
                    3/4 视为想起；2 或标「蒙的」会记为犹豫，并影响下次排期。
                  </p>

                  {submitting ? <p className="pv2-inline-status">正在记录本次自评…</p> : null}
                  {submitError ? (
                    <div className="pv2-error-row" role="alert">
                      <PracticeV2AlertIcon size={15} />
                      <span>{submitError.message}</span>
                      <button
                        type="button"
                        className="pv2-link-button"
                        disabled={submitting}
                        onClick={() => void practice.retrySubmit()}
                      >
                        重试提交
                      </button>
                    </div>
                  ) : null}

                  <div className="pv2-reflection">
                    <button
                      type="button"
                      className="pv2-disclosure-button"
                      aria-expanded={detailsOpen}
                      onClick={() => setDetailsOpen((open) => !open)}
                    >
                      <PracticeV2ChevronDownIcon size={14} />
                      <span>补一句／标错因</span>
                      <kbd className="pv2-kbd">N</kbd>
                    </button>
                    {detailsOpen ? (
                      <div className="pv2-reflection__body">
                        {draftScratchpad.trim() ? (
                          <div className="pv2-reflection__group">
                            <span className="pv2-reflection__label">揭晓前写下的思路</span>
                            <p className="pv2-reflection__scratchpad">{draftScratchpad}</p>
                          </div>
                        ) : null}
                        <div className="pv2-reflection__group">
                          <span className="pv2-reflection__label">错因（可多选）</span>
                          <div className="pv2-chip-row">
                            {ROOT_CAUSES_V2.map((cause) => {
                              const active = rootCauses.includes(cause);
                              return (
                                <button
                                  key={cause}
                                  type="button"
                                  className={`pv2-chip${active ? ' is-selected' : ''}`}
                                  aria-pressed={active}
                                  onClick={() => toggleRootCause(cause)}
                                >
                                  {ROOT_CAUSE_LABELS_V2[cause]}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <div className="pv2-reflection__group">
                          <span className="pv2-reflection__label">过程</span>
                          <div className="pv2-chip-row">
                            {PROCESS_TAGS_V2.filter(
                              (tag): tag is ClientProcessTagV2 => tag !== 'auto_hesitated'
                            ).map((tag) => {
                              const active = processTags.includes(tag);
                              return (
                                <button
                                  key={tag}
                                  type="button"
                                  className={`pv2-chip${active ? ' is-selected' : ''}`}
                                  aria-pressed={active}
                                  onClick={() => toggleProcessTag(tag)}
                                >
                                  {PROCESS_TAG_LABELS[tag]}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <label className="pv2-reflection__note-label" htmlFor="pv2-reflection-note">
                          补一句复盘
                        </label>
                        <textarea
                          id="pv2-reflection-note"
                          ref={noteRef}
                          className="pv2-textarea pv2-reflection__note"
                          data-practice-v2-editable="true"
                          rows={2}
                          value={reflectionNote}
                          placeholder="例如：下次先写出条件概率再代入…"
                          onChange={(event) => setReflectionNote(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              event.currentTarget.blur();
                            }
                          }}
                        />
                        {rootCausesSummary ? (
                          <p className="pv2-muted pv2-reflection__summary">
                            已标记：{rootCausesSummary}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="pv2-review-panel">
                  <div className="pv2-review-panel__summary">
                    {reflection ? (
                      <>
                        <span className="pv2-review-panel__grade">
                          自评 {reflection.recallGrade} {gradeLabel(reflection.recallGrade)}
                        </span>
                        {reflection.effectiveHesitant ? (
                          <span className="pv2-auto-hesitation__pill">犹豫</span>
                        ) : null}
                      </>
                    ) : (
                      <span>本题已作答</span>
                    )}
                    {reflection?.rootCauses.length ? (
                      <span className="pv2-muted">
                        错因：
                        {reflection.rootCauses
                          .map((cause) => ROOT_CAUSE_LABELS_V2[cause])
                          .join('、')}
                      </span>
                    ) : null}
                  </div>
                  {reflection?.reflectionNote ? (
                    <p className="pv2-review-panel__note">{reflection.reflectionNote}</p>
                  ) : null}
                  <div className="pv2-review-panel__actions">
                    {currentAttemptId ? (
                      <button
                        type="button"
                        className="pv2-button pv2-button--quiet"
                        aria-expanded={correctionOpen}
                        onClick={() => setCorrectionOpen((open) => !open)}
                        data-testid="practice-v2-open-correction"
                      >
                        本题改判
                      </button>
                    ) : null}
                    {canGoNext ? (
                      <button
                        type="button"
                        className="pv2-button pv2-button--quiet"
                        onClick={() => void practice.goNextQuestion()}
                      >
                        下一题
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="pv2-button pv2-button--quiet"
                        onClick={() => void practice.finishEarly()}
                      >
                        查看本卷总结
                      </button>
                    )}
                  </div>
                  {correctionOpen && currentAttemptId ? (
                    <div className="pv2-correction">
                      <p className="pv2-correction__title">追加改判（保留原始判分）</p>
                      <textarea
                        className="pv2-textarea pv2-correction__reason"
                        data-practice-v2-editable="true"
                        rows={2}
                        value={reflectionNote}
                        placeholder="写一句改判原因（必填）"
                        onChange={(event) => setReflectionNote(event.target.value)}
                        data-testid="practice-v2-correction-reason"
                      />
                      {correctionError ? (
                        <p className="pv2-error-text" role="alert">
                          {correctionError.message}
                        </p>
                      ) : null}
                      <div className="pv2-correction__actions">
                        <button
                          type="button"
                          className="pv2-button pv2-button--quiet"
                          disabled={rejudging || reflectionNote.trim().length === 0}
                          onClick={() => void handleRejudge(currentAttemptId, true)}
                          data-testid="practice-v2-rejudge-correct"
                        >
                          改判为答对
                        </button>
                        <button
                          type="button"
                          className="pv2-button pv2-button--quiet"
                          disabled={rejudging || reflectionNote.trim().length === 0}
                          onClick={() => void handleRejudge(currentAttemptId, false)}
                        >
                          改判为答错
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {correctionSaved ? (
                    <p className="pv2-inline-status" role="status">
                      已追加改判记录并重算排期。
                    </p>
                  ) : null}
                </div>
              )}

              <div className="pv2-focus-paper__foot">
                <div className="pv2-focus-paper__foot-actions">
                  {canGoPrevious ? (
                    <button
                      type="button"
                      className="pv2-link-button"
                      onClick={() => void practice.goPreviousQuestion()}
                    >
                      上一题
                    </button>
                  ) : null}
                  {lastSubmit && lastSubmit.questionId !== currentQuestion.id ? (
                    <button
                      type="button"
                      className="pv2-link-button"
                      onClick={() => void openPreviousCorrection()}
                    >
                      上一题改判
                    </button>
                  ) : null}
                </div>
                <EvidenceFootnote
                  resolution={lastEvidence ?? autoEvidence}
                  loading={evidenceActive}
                  onOpenEvidence={handleEvidence}
                  shortcut="O"
                />
              </div>
              {evidenceError ? (
                <p className="pv2-error-text pv2-evidence-error" role="alert">
                  {evidenceError.message}
                </p>
              ) : null}
            </>
          )}

          {phase === 'prompt' ? (
            <div className="pv2-focus-paper__foot">
              <div className="pv2-focus-paper__foot-actions">
                {canGoPrevious ? (
                  <button
                    type="button"
                    className="pv2-link-button"
                    disabled={pausedNow}
                    onClick={() => void practice.goPreviousQuestion()}
                  >
                    上一题
                  </button>
                ) : null}
                {lastSubmit ? (
                  <button
                    type="button"
                    className="pv2-link-button"
                    disabled={pausedNow}
                    onClick={() => void openPreviousCorrection()}
                  >
                    上一题改判
                  </button>
                ) : null}
                <button
                  type="button"
                  className="pv2-link-button"
                  disabled={pausedNow}
                  onClick={() => setConfirmFinishOpen(true)}
                >
                  提前结束本卷
                </button>
              </div>
              <div className="pv2-focus-paper__foot-status">
                {saveState === 'saving'
                  ? '草稿保存中…'
                  : saveState === 'error'
                    ? (saveError?.message ?? '草稿暂未保存')
                    : ''}
              </div>
            </div>
          ) : null}

          {phase === 'revealed' ? (
            <div className="pv2-focus-paper__foot pv2-focus-paper__foot--end">
              <div className="pv2-focus-paper__foot-actions">
                <button
                  type="button"
                  className="pv2-link-button"
                  disabled={submitting}
                  onClick={() => {
                    setConfirmFinishOpen(true);
                  }}
                >
                  提前结束本卷
                </button>
              </div>
              <div className="pv2-focus-paper__foot-status">
                {saveState === 'saving'
                  ? '草稿保存中…'
                  : saveState === 'error'
                    ? (saveError?.message ?? '草稿暂未保存')
                    : submitError
                      ? ''
                      : '按 1–4 自评并记录'}
              </div>
            </div>
          ) : null}

          {phase === 'prompt' ? (
            <div className="pv2-focus-actions">
              <div className="pv2-focus-actions__secondary">
                <button
                  type="button"
                  className="pv2-button pv2-button--quiet"
                  aria-pressed={paused}
                  onClick={() => practice.togglePaused()}
                >
                  {paused ? <PracticeV2PlayIcon size={14} /> : <PracticeV2PauseIcon size={14} />}
                  <span>{paused ? '继续' : '暂停'}</span>
                  <kbd className="pv2-kbd">P</kbd>
                </button>
                <button
                  type="button"
                  className="pv2-button pv2-button--quiet"
                  disabled={pausedNow || practice.skipping || submitting}
                  onClick={() => void practice.skipCurrent()}
                  data-testid="practice-v2-skip"
                >
                  <PracticeV2SkipIcon size={14} />
                  <span>跳过</span>
                </button>
              </div>
              <button
                type="button"
                className="pv2-button pv2-button--primary pv2-focus-reveal"
                disabled={pausedNow || submitting}
                onClick={() => practice.reveal()}
                data-testid="practice-v2-reveal"
              >
                <span>核对答案</span>
                <kbd className="pv2-kbd">Space</kbd>
              </button>
            </div>
          ) : null}

          {phase === 'review' ? (
            <div className="pv2-focus-paper__foot">
              <div className="pv2-focus-paper__foot-actions">
                <button
                  type="button"
                  className="pv2-link-button"
                  onClick={() => void practice.finishEarly()}
                >
                  提前结束本卷
                </button>
              </div>
              <span className="pv2-focus-paper__foot-status">本题已记录</span>
            </div>
          ) : null}

          {practice.skipError ? (
            <p className="pv2-error-text" role="alert">
              {practice.skipError.message}
            </p>
          ) : null}
          {practice.finishError ? (
            <p className="pv2-error-text" role="alert">
              {practice.finishError.message}
            </p>
          ) : null}
        </article>
      </div>

      {lightboxOpen && imageUrl ? (
        <div
          className="pv2-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="题目图片"
          onClick={(event) => {
            if (event.target === event.currentTarget) setLightboxOpen(false);
          }}
        >
          <button
            type="button"
            className="pv2-lightbox__close"
            aria-label="关闭图片"
            onClick={() => setLightboxOpen(false)}
          >
            <PracticeV2CloseIcon size={18} />
          </button>
          <img className="pv2-lightbox__image" src={imageUrl} alt="题目配图放大" />
        </div>
      ) : null}

      {confirmFinishOpen ? (
        <div className="pv2-confirm-layer" role="presentation">
          <div
            className="pv2-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="pv2-confirm-finish-title"
          >
            <p id="pv2-confirm-finish-title" className="pv2-confirm__title">
              结束本卷？
            </p>
            <p className="pv2-confirm__copy">尚未作答的题目会保留为跳过，已记录的自评不会丢失。</p>
            <div className="pv2-confirm__actions">
              <button
                type="button"
                className="pv2-button pv2-button--quiet"
                onClick={() => setConfirmFinishOpen(false)}
              >
                继续练习
              </button>
              <button
                type="button"
                className="pv2-button pv2-button--primary"
                onClick={() => {
                  setConfirmFinishOpen(false);
                  void practice.finishEarly();
                }}
              >
                提前结束
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
