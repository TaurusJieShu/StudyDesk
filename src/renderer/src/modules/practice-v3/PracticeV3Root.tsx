import './practice-v3.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  ANSWER_IMAGE_MAX_COUNT,
  DEFAULT_PRACTICE_V3_PREFS,
  PRACTICE_V3_TABS,
  type AttemptNoteV3,
  type BlackboardSnapshotV3,
  type IssueWithContextV3,
  type PaperDetailV3,
  type PaperItemV3,
  type PracticeAnalyticsV3,
  type PracticeV3AttemptTag,
  type PracticeV3CreatePaperInput,
  type PracticeV3DraftItemInput,
  type PracticeV3Overview,
  type PracticeV3Prefs,
  type PracticeV3QuestionListResult,
  type PracticeV3SavePreferencesInput,
  type PracticeV3SaveTagInput,
  type PracticeV3Tab,
  type PracticeV3ToastHandler,
  type PracticeV3ToastTone,
  type StudySetV3,
  type TagV3
} from './types';
import { createPracticeV3Client, type PracticeV3Client } from './client';
import {
  PracticeV3ArenaView,
  type ArenaItemPatch,
  type UploadedAnswerImage
} from './PracticeV3ArenaView';
import { PracticeV3ResultsView, type PinToBlackboardInput } from './PracticeV3ResultsView';
import {
  PracticeV3IssuesFlowView,
  type PinIssueToBlackboardInput
} from './PracticeV3IssuesFlowView';
import {
  PracticeV3BlackboardView,
  startBlackboardBatchPaper,
  type CreateBlackboardBatchInput
} from './PracticeV3BlackboardView';
import {
  DEFAULT_BANK_FILTER,
  PracticeV3BankView,
  type BankFilterState,
  type PinSelectedInput
} from './PracticeV3BankView';
import {
  PracticeV3ArenaIcon,
  PracticeV3BankIcon,
  PracticeV3BoardIcon,
  PracticeV3CheckIcon,
  PracticeV3CloseIcon,
  PracticeV3FlowIcon,
  PracticeV3RefreshIcon,
  PracticeV3SwitchIcon
} from './icons';

const TAB_ICONS: Record<PracticeV3Tab, (props: { size?: number }) => ReactElement> = {
  arena: PracticeV3ArenaIcon,
  issues: PracticeV3FlowIcon,
  blackboard: PracticeV3BoardIcon,
  bank: PracticeV3BankIcon
};

export function toDraftItems(
  items: readonly PaperItemV3[],
  flaggedByQuestion: Readonly<Record<string, boolean>> = {}
): PracticeV3DraftItemInput[] {
  return items.map((item) => ({
    questionId: item.questionId,
    flaggedForIssue: flaggedByQuestion[item.questionId] === true,
    userAnswer: item.userAnswer,
    excludedOptions: [...item.excludedOptions],
    tagIds: item.tags.map((tag) => tag.id),
    notes: item.notes
      .filter((note) => !note.archived)
      .map((note) => ({
        ...(note.id && !note.id.startsWith('local_') ? { id: note.id } : {}),
        kind: note.kind,
        quoteText: note.quoteText,
        body: note.body,
        toIssue: note.kind === 'note' && flaggedByQuestion[item.questionId] === true
      })),
    answerImages: [...item.answerImages],
    activeSeconds: item.activeSeconds,
    timingCoverage: item.timingCoverage
  }));
}

export const PRACTICE_V3_DRAFT_CONFLICT_MESSAGE = '该试卷草稿已在另一处更新，请刷新核对后再提交';

/**
 * Save the submitted local state and immediately judge it. A stale draft
 * version is never retried against a refreshed version: doing so would
 * overwrite another window's newer draft with this window's old snapshot.
 */
export async function saveAndSubmitPracticeV3Paper(
  client: Pick<PracticeV3Client, 'saveDraft' | 'submitPaper'>,
  paperId: string,
  expectedDraftVersion: number,
  items: PracticeV3DraftItemInput[],
  submitInput: { expectedDraftVersion: number } | undefined = undefined
): Promise<
  | { ok: true; paper: PaperDetailV3 }
  | { ok: false; code: string; message: string; conflict: boolean }
> {
  const draft = await client.saveDraft(paperId, { expectedDraftVersion, items });
  if (!draft.ok) {
    const conflict = draft.error.code === 'DRAFT_VERSION_CONFLICT';
    return {
      ok: false,
      code: draft.error.code,
      message: conflict ? PRACTICE_V3_DRAFT_CONFLICT_MESSAGE : draft.error.message,
      conflict
    };
  }
  const submitted = await client.submitPaper(paperId, {
    ...(submitInput ?? {}),
    expectedDraftVersion: draft.data.draftVersion
  });
  if (!submitted.ok) {
    const conflict = submitted.error.code === 'DRAFT_VERSION_CONFLICT';
    return {
      ok: false,
      code: submitted.error.code,
      message: conflict ? PRACTICE_V3_DRAFT_CONFLICT_MESSAGE : submitted.error.message,
      conflict
    };
  }
  return { ok: true, paper: submitted.data };
}

function upsertQuickNote(
  item: PaperItemV3,
  body: string,
  timestamp: string,
  kind: 'note' | 'summary' = 'note'
): AttemptNoteV3[] {
  const existing = item.notes.find(
    (note) => note.kind === kind && !note.archived && note.actor === 'user'
  );
  if (existing) {
    return item.notes.map((note) =>
      note.id === existing.id ? { ...note, body, updatedAt: timestamp } : note
    );
  }
  if (!body.trim()) return item.notes;
  return [
    ...item.notes,
    {
      id: '',
      paperId: item.paperId,
      questionId: item.questionId,
      kind,
      quoteText: '',
      body,
      issueId: null,
      actor: 'user',
      archived: false,
      createdAt: timestamp,
      updatedAt: timestamp
    }
  ];
}

function adoptServerNoteIds(
  localItems: readonly PaperItemV3[],
  serverItems: readonly PaperItemV3[]
): PaperItemV3[] {
  const serverByQuestion = new Map(serverItems.map((item) => [item.questionId, item]));
  return localItems.map((item) => {
    const server = serverByQuestion.get(item.questionId);
    if (!server) return item;
    const notes = item.notes.map((localNote) => {
      if (localNote.id && !localNote.id.startsWith('local_')) return localNote;
      const candidates = server.notes.filter(
        (serverNote) =>
          serverNote.actor === 'user' && !serverNote.archived && serverNote.kind === localNote.kind
      );
      const match =
        candidates.find((serverNote) => serverNote.body === localNote.body) ??
        (candidates.length === 1 ? candidates[0] : undefined);
      return match ? { ...localNote, id: match.id } : localNote;
    });
    return { ...item, notes };
  });
}

/**
 * Resolving one issue only moves it from pending/answered to resolved; mirror
 * that delta on the cached overview instead of re-fetching all seven shared
 * groups (Astra C08).
 */
export function applyResolvedIssueToOverview(
  overview: PracticeV3Overview | null,
  previousStatus: IssueWithContextV3['status'] | null
): PracticeV3Overview | null {
  if (!overview || previousStatus === null || previousStatus === 'resolved') return overview;
  const { issues } = overview;
  return {
    ...overview,
    issues: {
      ...issues,
      pending: previousStatus === 'pending' ? Math.max(0, issues.pending - 1) : issues.pending,
      answered: previousStatus === 'answered' ? Math.max(0, issues.answered - 1) : issues.answered,
      resolved: Math.min(issues.total, issues.resolved + 1)
    }
  };
}

export interface PracticeV3RootProps {
  client?: PracticeV3Client;
  initialTab?: PracticeV3Tab;
  initialPaperId?: string;
  initialBankFilter?: Partial<BankFilterState>;
  onSwitchLegacy?: () => void;
  onToast?: PracticeV3ToastHandler;
  className?: string;
}

interface ToastState {
  tone: PracticeV3ToastTone;
  text: string;
}

export function PracticeV3Root(props: PracticeV3RootProps): ReactElement {
  const {
    client: injectedClient,
    initialTab,
    initialPaperId,
    initialBankFilter,
    onSwitchLegacy,
    onToast,
    className
  } = props;

  const client = useMemo<PracticeV3Client>(
    () => injectedClient ?? createPracticeV3Client(),
    [injectedClient]
  );

  const [tab, setTab] = useState<PracticeV3Tab>(initialTab ?? 'arena');
  const [overview, setOverview] = useState<PracticeV3Overview | null>(null);
  const [tags, setTags] = useState<TagV3[]>([]);
  const [studySets, setStudySets] = useState<StudySetV3[]>([]);
  const [issues, setIssues] = useState<IssueWithContextV3[]>([]);
  const [blackboard, setBlackboard] = useState<BlackboardSnapshotV3 | null>(null);
  const [analytics, setAnalytics] = useState<PracticeAnalyticsV3 | null>(null);
  const [prefs, setPrefs] = useState<PracticeV3Prefs>(DEFAULT_PRACTICE_V3_PREFS);
  const [paper, setPaper] = useState<PaperDetailV3 | null>(null);
  const [resumeId, setResumeId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : window.localStorage.getItem('practice-v3-last-draft')
  );
  const [questionIndex, setQuestionIndex] = useState(() =>
    typeof window === 'undefined'
      ? 0
      : Number(window.localStorage.getItem('practice-v3-last-index')) || 0
  );
  const [issueId, setIssueId] = useState<string | null>(null);
  const [flaggedByQuestion, setFlaggedByQuestion] = useState<Record<string, boolean>>({});
  const [bankFilter, setBankFilter] = useState<BankFilterState>(() => ({
    ...DEFAULT_BANK_FILTER,
    ...initialBankFilter
  }));
  const [bankPage, setBankPage] = useState<PracticeV3QuestionListResult | null>(null);
  const [bankLoading, setBankLoading] = useState(false);
  const [bankRevision, setBankRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [regionErrors, setRegionErrors] = useState<Partial<Record<PracticeV3Tab, string>>>({});
  const [draftConflict, setDraftConflict] = useState(false);
  const setRegionError = useCallback((region: PracticeV3Tab, message?: string) => {
    setRegionErrors((previous) => {
      const next = { ...previous };
      if (message) next[region] = message;
      else delete next[region];
      return next;
    });
  }, []);
  const [toast, setToast] = useState<ToastState | null>(null);

  const mountedRef = useRef(true);
  const paperRef = useRef<PaperDetailV3 | null>(null);
  paperRef.current = paper;
  const flaggedRef = useRef<Record<string, boolean>>({});
  flaggedRef.current = flaggedByQuestion;
  const tagsRef = useRef<TagV3[]>([]);
  tagsRef.current = tags;
  const issuesRef = useRef<IssueWithContextV3[]>([]);
  issuesRef.current = issues;
  const blackboardRef = useRef<BlackboardSnapshotV3 | null>(null);
  blackboardRef.current = blackboard;
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftInFlightRef = useRef<Promise<boolean> | null>(null);
  const flushRef = useRef<() => Promise<boolean>>(async () => true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback(
    (tone: PracticeV3ToastTone, text: string) => {
      onToast?.(tone, text);
      setToast({ tone, text });
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setToast(null);
      }, 2600);
    },
    [onToast]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const refreshShared = useCallback(async (): Promise<void> => {
    const requestedBatchId = blackboardRef.current?.currentBatchId;
    const [overviewRes, tagsRes, setsRes, issuesRes, boardRes, analyticsRes, prefsRes] =
      await Promise.all([
        client.getOverview(),
        client.listTags({ includeArchived: true }),
        client.listStudySets({ includeArchived: true }),
        client.listIssues({ pageSize: 200 }),
        client.getBlackboard(requestedBatchId ? { batchId: requestedBatchId } : undefined),
        client.getAnalytics(),
        client.getPreferences()
      ]);
    if (!mountedRef.current) return;
    if (overviewRes.ok) setOverview(overviewRes.data);
    const failed = [
      overviewRes,
      tagsRes,
      setsRes,
      issuesRes,
      boardRes,
      analyticsRes,
      prefsRes
    ].find((result) => !result.ok);
    setError(failed && !failed.ok ? failed.error.message : null);
    if (tagsRes.ok) setTags(tagsRes.data.items);
    if (setsRes.ok) setStudySets(setsRes.data.items);
    if (issuesRes.ok) {
      setIssues(issuesRes.data.items);
      setRegionError('issues');
    } else setRegionError('issues', issuesRes.error.message);
    if (
      boardRes.ok &&
      (blackboardRef.current?.currentBatchId ?? null) === (requestedBatchId ?? null)
    ) {
      blackboardRef.current = boardRes.data;
      setBlackboard(boardRes.data);
      setRegionError('blackboard');
    } else if (!boardRes.ok) setRegionError('blackboard', boardRes.error.message);
    if (analyticsRes.ok) setAnalytics(analyticsRes.data);
    if (prefsRes.ok) setPrefs(prefsRes.data);
    setLoading(false);
  }, [client, setRegionError]);

  const openPaper = useCallback(
    async (paperId: string): Promise<void> => {
      if (paperRef.current && paperRef.current.paper.id !== paperId && !(await flushRef.current()))
        return;
      setBusy(true);
      const result = await client.getPaper(paperId);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setDraftConflict(false);
      if (result.data.paper.judged && localStorage.getItem('practice-v3-last-draft') === paperId) {
        localStorage.removeItem('practice-v3-last-draft');
        setResumeId(null);
      }
      setFlaggedByQuestion(
        Object.fromEntries(
          result.data.items.map((item) => [item.questionId, item.flaggedForIssue === true])
        )
      );
      setTab('arena');
    },
    [client, notify]
  );

  useEffect(() => {
    void refreshShared();
    if (initialPaperId !== undefined) void openPaper(initialPaperId);
  }, [refreshShared, openPaper, initialPaperId]);

  useEffect(() => {
    if (tab !== 'bank') return;
    let cancelled = false;
    setBankLoading(true);
    void client
      .listQuestions({
        q: bankFilter.q.trim() || undefined,
        subject: bankFilter.subject,
        type: bankFilter.type,
        tag: bankFilter.tagId,
        mistakes: bankFilter.mistakes || undefined,
        studySetId: bankFilter.studySetId,
        page: bankFilter.page,
        pageSize: bankFilter.pageSize
      })
      .then((result) => {
        if (cancelled || !mountedRef.current) return;
        setBankLoading(false);
        if (result.ok) {
          setBankPage(result.data);
          setRegionError('bank');
        } else setRegionError('bank', result.error.message);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, bankFilter, client, setRegionError, bankRevision]);

  useEffect(() => {
    const bridge = window.studyDesk?.practiceV3 ?? window.studydesk?.practiceV3;
    return bridge?.onChanged?.(({ path }) => {
      if (
        path.startsWith('/tags') ||
        path.startsWith('/study-sets') ||
        path.startsWith('/reviews') ||
        path.startsWith('/preferences')
      ) {
        void refreshShared();
        setBankRevision((value) => value + 1);
        return;
      }
      if (path.startsWith('/questions')) setBankRevision((value) => value + 1);
      void client.getOverview().then((result) => {
        if (result.ok) setOverview(result.data);
        else setError(result.error.message);
      });
      if (
        path.startsWith('/issues') ||
        path.startsWith('/blackboard') ||
        path.startsWith('/papers')
      ) {
        void client.listIssues({ pageSize: 200 }).then((result) => {
          if (result.ok) {
            setIssues(result.data.items);
            setRegionError('issues');
          } else setRegionError('issues', result.error.message);
        });
      }
      if (
        path.startsWith('/blackboard') ||
        path.startsWith('/papers') ||
        path.startsWith('/questions')
      ) {
        const batchId = blackboardRef.current?.currentBatchId;
        void client.getBlackboard(batchId ? { batchId } : undefined).then((result) => {
          if (!result.ok) {
            setRegionError('blackboard', result.error.message);
            return;
          }
          setRegionError('blackboard');
          if ((blackboardRef.current?.currentBatchId ?? null) === (batchId ?? null)) {
            blackboardRef.current = result.data;
            setBlackboard(result.data);
          }
        });
      }
      const current = paperRef.current;
      if (path.startsWith('/papers') && current?.paper.judged) {
        void client.getPaper(current.paper.id).then((result) => {
          if (
            result.ok &&
            paperRef.current?.paper.id === current.paper.id &&
            paperRef.current.paper.judged
          )
            setPaper(result.data);
          else if (!result.ok) setError(result.error.message);
        });
      }
    });
  }, [client, refreshShared, setRegionError]);

  const saveDraftNow = useCallback(
    async (target?: PaperDetailV3 | null): Promise<boolean> => {
      window.dispatchEvent(new Event('practice-v3:flush-time'));
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      while (draftInFlightRef.current) {
        const saved = await draftInFlightRef.current;
        if (!saved) return false;
      }
      const current = target ?? paperRef.current;
      if (!current || current.paper.judged) return true;
      const operation = client.saveDraft(current.paper.id, {
        expectedDraftVersion: current.paper.draftVersion,
        items: toDraftItems(current.items, flaggedRef.current)
      });
      let finish!: (saved: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        finish = resolve;
      });
      draftInFlightRef.current = pending;
      const result = await operation;
      if (!result.ok) {
        notify('error', result.error.message);
        draftInFlightRef.current = null;
        finish(false);
        return false;
      }
      if (paperRef.current?.paper.id === result.data.paperId) {
        paperRef.current = {
          ...paperRef.current,
          paper: { ...paperRef.current.paper, draftVersion: result.data.draftVersion },
          items: adoptServerNoteIds(paperRef.current.items, result.data.items)
        };
      }
      draftInFlightRef.current = null;
      finish(true);
      if (mountedRef.current) {
        setPaper((previous) =>
          previous && previous.paper.id === result.data.paperId
            ? {
                ...previous,
                paper: { ...previous.paper, draftVersion: result.data.draftVersion },
                items: adoptServerNoteIds(previous.items, result.data.items)
              }
            : previous
        );
      }
      return true;
    },
    [client, notify]
  );

  flushRef.current = saveDraftNow;

  useEffect(() => {
    if (!paper || paper.paper.judged) return;
    localStorage.setItem('practice-v3-last-draft', paper.paper.id);
    setResumeId(paper.paper.id);
  }, [paper?.paper.id, paper?.paper.judged]);

  const scheduleDraftSave = useCallback(() => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      void saveDraftNow();
    }, 700);
  }, [saveDraftNow]);

  useEffect(() => {
    const current = paperRef.current;
    if (!current || current.paper.judged) return;
    const archived = new Set(tags.filter((tag) => tag.archived).map((tag) => tag.id));
    if (!current.items.some((item) => item.tags.some((tag) => archived.has(tag.id)))) return;
    const updated = {
      ...current,
      items: current.items.map((item) => ({
        ...item,
        tags: item.tags.filter((tag) => !archived.has(tag.id))
      }))
    };
    paperRef.current = updated;
    setPaper(updated);
    scheduleDraftSave();
  }, [tags, scheduleDraftSave, paper?.paper.id]);

  const patchItem = useCallback(
    (questionId: string, patch: ArenaItemPatch): void => {
      const timestamp = new Date().toISOString();
      const previous = paperRef.current;
      if (!previous || previous.paper.judged) return;
      {
        const items = previous.items.map((item) => {
          if (item.questionId !== questionId) return item;
          const next: PaperItemV3 = { ...item, updatedAt: timestamp };
          if (patch.userAnswer !== undefined) next.userAnswer = patch.userAnswer;
          if (patch.excludedOptions !== undefined) {
            next.excludedOptions = patch.excludedOptions;
          }
          if (patch.tagIds !== undefined) {
            next.tags = patch.tagIds
              .map((tagId) => tagsRef.current.find((tag) => tag.id === tagId))
              .filter((tag): tag is TagV3 => Boolean(tag))
              .map((tag): PracticeV3AttemptTag => ({ ...tag, source: 'user' }));
          }
          if (patch.answerImages !== undefined) {
            next.answerImages = patch.answerImages.slice(0, ANSWER_IMAGE_MAX_COUNT);
          }
          if (patch.activeSeconds !== undefined) next.activeSeconds = patch.activeSeconds;
          if (patch.timingCoverage !== undefined) next.timingCoverage = patch.timingCoverage;
          if (patch.noteBody !== undefined)
            next.notes = upsertQuickNote(next, patch.noteBody, timestamp);
          if (patch.summaryBody !== undefined)
            next.notes = upsertQuickNote(next, patch.summaryBody, timestamp, 'summary');
          return next;
        });
        const updated = { ...previous, items };
        paperRef.current = updated;
        setPaper(updated);
      }
      if (patch.flaggedForIssues !== undefined) {
        const flags = { ...flaggedRef.current, [questionId]: patch.flaggedForIssues === true };
        flaggedRef.current = flags;
        setFlaggedByQuestion(flags);
      }
      scheduleDraftSave();
    },
    [scheduleDraftSave]
  );

  const startPaper = useCallback(
    async (request: PracticeV3CreatePaperInput): Promise<void> => {
      if (!(await saveDraftNow())) return;
      setBusy(true);
      const result = await client.createPaper(request);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setDraftConflict(false);
      setQuestionIndex(0);
      setFlaggedByQuestion({});
      setTab('arena');
    },
    [client, notify, saveDraftNow]
  );

  useEffect(() => {
    const switchToBankForNewPaper = (): void => {
      void saveDraftNow().then((saved) => {
        if (!mountedRef.current || !saved) return;
        setTab('bank');
        notify('info', '已切换到题库：勾选题目后点击「开始练习」即可生成新错题卷');
      });
    };
    const onCommand = (event: Event): void => {
      const commandId = (event as CustomEvent<{ commandId?: string }>).detail?.commandId;
      if (commandId === 'practice.newPaper') switchToBankForNewPaper();
    };
    window.addEventListener('studydesk:shortcut-command', onCommand);
    window.addEventListener('studydesk:practice-new-paper-intent', switchToBankForNewPaper);
    return () => {
      window.removeEventListener('studydesk:shortcut-command', onCommand);
      window.removeEventListener('studydesk:practice-new-paper-intent', switchToBankForNewPaper);
    };
  }, [saveDraftNow, notify]);

  const exitPaper = useCallback((): void => {
    setTimeout(() => {
      void saveDraftNow().then((saved) => {
        if (!mountedRef.current || !saved) return;
        setPaper(null);
        setFlaggedByQuestion({});
        void refreshShared();
      });
    }, 0);
  }, [saveDraftNow, refreshShared]);

  const submitPaper = useCallback(
    async (submitted: PaperDetailV3): Promise<void> => {
      if (draftConflict) {
        notify('error', PRACTICE_V3_DRAFT_CONFLICT_MESSAGE);
        return;
      }
      setBusy(true);
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      while (draftInFlightRef.current) {
        if (!(await draftInFlightRef.current)) {
          setBusy(false);
          return;
        }
      }
      const draftItems = toDraftItems(submitted.items, flaggedRef.current);
      const currentVersion =
        paperRef.current?.paper.id === submitted.paper.id
          ? paperRef.current.paper.draftVersion
          : submitted.paper.draftVersion;
      const result = await saveAndSubmitPracticeV3Paper(
        client,
        submitted.paper.id,
        currentVersion,
        draftItems
      );
      if (!result.ok) {
        if (mountedRef.current) setBusy(false);
        if (result.conflict && mountedRef.current) setDraftConflict(true);
        notify('error', result.message);
        return;
      }
      if (!mountedRef.current) return;
      setBusy(false);
      setDraftConflict(false);
      setPaper(result.paper);
      localStorage.removeItem('practice-v3-last-draft');
      setResumeId(null);
      setFlaggedByQuestion({});
      await refreshShared();
      notify('success', '已交卷，正确率与解析已生成');
    },
    [client, draftConflict, notify, refreshShared]
  );

  const retryWrong = useCallback(
    async (questionIds: string[]): Promise<void> => {
      await startPaper({ source: 'custom', questionIds, title: '错题再刷' });
    },
    [startPaper]
  );

  const resolveBatchForPin = useCallback(
    async (
      batchId: string | null,
      titleFallback: string
    ): Promise<{ ok: true; batchId: string } | { ok: false }> => {
      if (batchId !== null) return { ok: true, batchId };
      const created = await client.manageBlackboard({
        action: 'create_batch',
        title: titleFallback,
        summary: '',
        category: '',
        createdBy: 'user'
      });
      if (!created.ok) {
        notify('error', created.error.message);
        return { ok: false };
      }
      return { ok: true, batchId: created.data.batch.id };
    },
    [client, notify]
  );

  const pinToBlackboard = useCallback(
    async (input: PinToBlackboardInput): Promise<boolean> => {
      setBusy(true);
      const resolved = await resolveBatchForPin(input.batchId, input.newBatchTitle ?? '错题对照');
      if (!resolved.ok) {
        if (mountedRef.current) setBusy(false);
        return false;
      }
      const result = await client.manageBlackboard({
        action: 'pin',
        batchId: resolved.batchId,
        items: input.questionIds.map((questionId) => ({
          questionId,
          compareNote: input.compareNotes?.[questionId] ?? '',
          pinnedBy: 'user'
        })),
        pinnedBy: 'user'
      });
      if (!mountedRef.current) return false;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return false;
      }
      blackboardRef.current = result.data.view;
      setBlackboard(result.data.view);
      void refreshShared();
      return true;
    },
    [client, notify, refreshShared, resolveBatchForPin]
  );

  const refreshAnalytics = useCallback(async (): Promise<void> => {
    const result = await client.getAnalytics();
    if (!mountedRef.current) return;
    if (result.ok) setAnalytics(result.data);
  }, [client]);

  const resolveIssue = useCallback(
    async (issueId: string): Promise<boolean> => {
      const target = issuesRef.current.find((issue) => issue.id === issueId);
      if (!target) return false;
      setBusy(true);
      const result = await client.updateIssue(issueId, {
        expectedVersion: target.version,
        status: 'resolved'
      });
      if (!mountedRef.current) return false;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        void refreshShared();
        return false;
      }
      const nextIssues = issuesRef.current.map((issue) =>
        issue.id === issueId ? result.data : issue
      );
      issuesRef.current = nextIssues;
      setIssues(nextIssues);
      setOverview((previous) => applyResolvedIssueToOverview(previous, target.status));
      return true;
    },
    [client, notify, refreshShared]
  );

  const pinIssue = useCallback(
    async (input: PinIssueToBlackboardInput): Promise<string | null> => {
      setBusy(true);
      const resolved = await resolveBatchForPin(input.batchId, input.newBatchTitle ?? '疑问心流');
      if (!resolved.ok) {
        if (mountedRef.current) setBusy(false);
        return null;
      }
      const result = await client.manageBlackboard({
        action: 'pin',
        batchId: resolved.batchId,
        items: [
          {
            questionId: input.questionId,
            issueId: input.issueId,
            compareNote: input.compareNote ?? '',
            pinnedBy: 'user'
          }
        ],
        pinnedBy: 'user'
      });
      if (!mountedRef.current) return null;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return null;
      }
      blackboardRef.current = result.data.view;
      setBlackboard(result.data.view);
      void refreshShared();
      return resolved.batchId;
    },
    [client, notify, refreshShared, resolveBatchForPin]
  );

  const practiceBatch = useCallback(
    async (batchId: string): Promise<void> => {
      if (!(await saveDraftNow())) return;
      setBusy(true);
      const result = await startBlackboardBatchPaper(client, batchId);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setDraftConflict(false);
      setQuestionIndex(0);
      setFlaggedByQuestion({});
      setTab('arena');
    },
    [client, notify, saveDraftNow]
  );

  const resolveCards = useCallback(
    async (cardIds: string[], explicitBatchId?: string): Promise<void> => {
      const batchId =
        explicitBatchId ??
        blackboardRef.current?.cards.find((card) => cardIds.includes(card.id))?.batchId;
      if (!batchId) return;
      setBusy(true);
      const result = await client.manageBlackboard({
        action: 'resolve_cards',
        batchId,
        cardIds
      });
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      blackboardRef.current = result.data.view;
      setBlackboard(result.data.view);
      void refreshShared();
    },
    [client, notify, refreshShared]
  );

  const selectBlackboardBatch = useCallback(
    async (batchId: string): Promise<void> => {
      const result = await client.getBlackboard({ batchId });
      if (!mountedRef.current) return;
      if (result.ok) {
        blackboardRef.current = result.data;
        setBlackboard(result.data);
      } else notify('error', result.error.message);
    },
    [client, notify]
  );

  const clearResolved = useCallback(
    async (batchId: string): Promise<void> => {
      setBusy(true);
      const result = await client.manageBlackboard({
        action: 'clear_resolved',
        batchId
      });
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      let nextView = result.data.view;
      if (!nextView.cards.length) {
        for (const batch of nextView.batches.filter(
          (entry) => entry.id !== batchId && entry.status === 'active'
        )) {
          const candidate = await client.getBlackboard({ batchId: batch.id });
          if (!candidate.ok) {
            setError(candidate.error.message);
            break;
          }
          if (candidate.data.cards.length) {
            nextView = candidate.data;
            break;
          }
        }
      }
      blackboardRef.current = nextView;
      setBlackboard(nextView);
      notify('success', '已清空本批已解决题目');
    },
    [client, notify]
  );

  const createBatch = useCallback(
    async (input: CreateBlackboardBatchInput): Promise<string | null> => {
      setBusy(true);
      const result = await client.manageBlackboard({
        action: 'create_batch',
        title: input.title,
        category: input.category,
        summary: input.summary,
        createdBy: 'user'
      });
      if (!mountedRef.current) return null;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return null;
      }
      setBlackboard(result.data.view);
      notify('success', '已新建黑板批次');
      return result.data.batch.id;
    },
    [client, notify]
  );

  const saveTag = useCallback(
    async (input: PracticeV3SaveTagInput): Promise<boolean> => {
      const result = await client.saveTag(input);
      if (!mountedRef.current) return false;
      if (!result.ok) {
        notify('error', result.error.message);
        return false;
      }
      setTags((previous) => {
        const exists = previous.some((tag) => tag.id === result.data.id);
        return exists
          ? previous.map((tag) => (tag.id === result.data.id ? result.data : tag))
          : [...previous, result.data];
      });
      if (result.data.archived && paperRef.current && !paperRef.current.paper.judged) {
        const current = paperRef.current;
        const updated = {
          ...current,
          items: current.items.map((item) => ({
            ...item,
            tags: item.tags.filter((tag) => tag.id !== result.data.id)
          }))
        };
        paperRef.current = updated;
        setPaper(updated);
        scheduleDraftSave();
      }
      return true;
    },
    [client, notify, scheduleDraftSave]
  );

  const setPrefsPatch = useCallback(
    async (patch: PracticeV3SavePreferencesInput): Promise<void> => {
      const result = await client.savePreferences(patch);
      if (!mountedRef.current) return;
      if (result.ok) setPrefs(result.data);
      else notify('error', result.error.message);
    },
    [client, notify]
  );

  const uploadAnswerImage = useCallback(
    async (dataUrl: string): Promise<UploadedAnswerImage | null> => {
      const result = await client.uploadAnswerImage({ dataUrl });
      if (!mountedRef.current) return null;
      if (!result.ok) {
        notify('error', result.error.message);
        return null;
      }
      return { ref: result.data.relPath, previewUrl: dataUrl };
    },
    [client, notify]
  );

  const startSelected = useCallback(
    async (questionIds: string[]): Promise<void> => {
      await startPaper({ source: 'custom', questionIds, title: '自选练习' });
    },
    [startPaper]
  );

  const startStudySet = useCallback(
    async (studySetId: string): Promise<void> => {
      await startPaper({ source: 'study_set', studySetId });
    },
    [startPaper]
  );

  const pinSelected = useCallback(
    async (input: PinSelectedInput): Promise<void> => {
      setBusy(true);
      const resolved = await resolveBatchForPin(
        input.batchId,
        input.newBatchTitle ?? '我的易混对照'
      );
      if (!resolved.ok) {
        if (mountedRef.current) setBusy(false);
        return;
      }
      const result = await client.manageBlackboard({
        action: 'pin',
        batchId: resolved.batchId,
        items: input.questionIds.map((questionId) => ({
          questionId,
          pinnedBy: 'user'
        })),
        pinnedBy: 'user'
      });
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      blackboardRef.current = result.data.view;
      setBlackboard(result.data.view);
      void refreshShared();
      notify('success', `已贴入黑板（${input.questionIds.length} 题）`);
    },
    [client, notify, refreshShared, resolveBatchForPin]
  );

  const handleBankFilterChange = useCallback((patch: Partial<BankFilterState>): void => {
    setBankFilter((previous) => ({ ...previous, ...patch }));
  }, []);

  const hasPaper = paper !== null;
  const paperJudged = paper?.paper.judged === true;

  return (
    <div className={`pv3-root${className ? ` ${className}` : ''}`} data-testid="pv3-root">
      <header className="pv3-topbar">
        <div className="pv3-topbar__brand">
          <span className="pv3-topbar__mark" aria-hidden="true">
            <PracticeV3ArenaIcon size={18} />
          </span>
          <div>
            <p className="pv3-kicker">极速闭环 · 刷题与复盘</p>
            <h1 className="pv3-topbar__title">错题系统</h1>
          </div>
        </div>

        <nav className="pv3-tabs" role="tablist" aria-label="错题系统视图">
          {PRACTICE_V3_TABS.map((entry) => {
            const Icon = TAB_ICONS[entry.id];
            const active = tab === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`pv3-tab${active ? ' is-active' : ''}`}
                data-tab={entry.id}
                onClick={() => {
                  void (async () => {
                    if (entry.id === tab || (await saveDraftNow())) setTab(entry.id);
                  })();
                }}
              >
                <Icon size={15} />
                {entry.label}
              </button>
            );
          })}
        </nav>

        <button
          type="button"
          className="pv3-switch-legacy"
          onClick={() => {
            void saveDraftNow().then((saved) => {
              if (saved) onSwitchLegacy?.();
            });
          }}
        >
          <PracticeV3SwitchIcon size={14} />
          切换原版对照
        </button>
      </header>

      {error ? (
        <div className="pv3-error-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="pv3-btn pv3-btn--small"
            onClick={() => void refreshShared()}
          >
            <PracticeV3RefreshIcon size={13} />
            重试
          </button>
          <button
            type="button"
            className="pv3-icon-btn pv3-icon-btn--small"
            aria-label="关闭错误提示"
            onClick={() => setError(null)}
          >
            <PracticeV3CloseIcon size={13} />
          </button>
        </div>
      ) : null}

      {draftConflict ? (
        <div className="pv3-error-banner" role="alert" data-testid="pv3-draft-conflict">
          <span>{PRACTICE_V3_DRAFT_CONFLICT_MESSAGE}</span>
          <button
            type="button"
            className="pv3-btn pv3-btn--small"
            onClick={() => {
              if (paper) void openPaper(paper.paper.id);
            }}
          >
            <PracticeV3RefreshIcon size={13} />
            刷新试卷
          </button>
        </div>
      ) : null}

      <main className={`pv3-main pv3-main--${tab}`}>
        {regionErrors[tab] ? (
          <div className="pv3-error-banner" role="alert">
            <span>{regionErrors[tab]}</span>
            <button
              type="button"
              className="pv3-btn pv3-btn--small"
              onClick={() => {
                void refreshShared();
                setBankRevision((value) => value + 1);
              }}
            >
              重试
            </button>
          </div>
        ) : null}
        {tab === 'arena' && paperJudged && paper ? (
          <PracticeV3ResultsView
            paper={paper}
            batches={blackboard?.batches ?? []}
            busy={busy}
            onBackToOverview={() => {
              setPaper(null);
              setFlaggedByQuestion({});
              void refreshShared();
            }}
            onRetryWrong={(questionIds) => void retryWrong(questionIds)}
            onPinToBlackboard={(input) => pinToBlackboard(input)}
            onToast={notify}
          />
        ) : null}

        {tab === 'arena' && !paperJudged ? (
          <PracticeV3ArenaView
            overview={overview}
            paper={hasPaper ? paper : null}
            tags={tags}
            prefs={prefs}
            loading={loading}
            busy={busy}
            flaggedByQuestion={flaggedByQuestion}
            initialQuestionIndex={questionIndex}
            onQuestionIndexChange={(index) => {
              setQuestionIndex(index);
              localStorage.setItem('practice-v3-last-index', String(index));
            }}
            resumeAvailable={Boolean(resumeId)}
            onResume={() => {
              if (resumeId) void openPaper(resumeId);
            }}
            onStartPaper={(request) => void startPaper(request)}
            onPatchItem={patchItem}
            onSubmitPaper={(submitted) => void submitPaper(submitted)}
            onUploadAnswerImage={uploadAnswerImage}
            onSetPrefs={(patch) => void setPrefsPatch(patch)}
            onSaveTag={(input) => saveTag(input)}
            onExitPaper={exitPaper}
            onToast={notify}
          />
        ) : null}

        {tab === 'issues' ? (
          <PracticeV3IssuesFlowView
            issues={issues}
            initialSelectedIssueId={issueId}
            initialBatchId={blackboard?.currentBatchId ?? null}
            onSelectedIssueChange={setIssueId}
            onSelectedBatchChange={(batchId) => {
              if (batchId) void selectBlackboardBatch(batchId);
            }}
            batches={blackboard?.batches ?? []}
            cards={blackboard?.cards ?? []}
            busy={busy}
            onResolveIssue={(issueId) => resolveIssue(issueId)}
            onPinIssue={(input) => pinIssue(input)}
            onToast={notify}
          />
        ) : null}

        {tab === 'blackboard' ? (
          <PracticeV3BlackboardView
            snapshot={blackboard}
            busy={busy}
            onSelectBatch={selectBlackboardBatch}
            onPracticeBatch={(batchId) => void practiceBatch(batchId)}
            onResolveCards={(cardIds) => void resolveCards(cardIds)}
            onClearResolved={(batchId) => void clearResolved(batchId)}
            onCreateBatch={(input) => createBatch(input)}
            onToast={notify}
          />
        ) : null}

        {tab === 'bank' ? (
          <PracticeV3BankView
            page={bankPage}
            tags={tags}
            studySets={studySets}
            analytics={analytics}
            batches={blackboard?.batches ?? []}
            filter={bankFilter}
            loading={bankLoading}
            busy={busy}
            onFilterChange={handleBankFilterChange}
            onStartSelected={(questionIds) => void startSelected(questionIds)}
            onStartStudySet={(studySetId) => void startStudySet(studySetId)}
            onPinSelected={(input) => void pinSelected(input)}
            onDiagnosisOpen={() => void refreshAnalytics()}
            onToast={notify}
          />
        ) : null}
      </main>

      {toast ? (
        <div className={`pv3-toast is-${toast.tone}`} role="status">
          {toast.tone === 'success' ? <PracticeV3CheckIcon size={14} /> : null}
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  );
}
