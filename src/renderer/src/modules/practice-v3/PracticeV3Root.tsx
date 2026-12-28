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

function upsertQuickNote(item: PaperItemV3, body: string, timestamp: string): AttemptNoteV3[] {
  const existing = item.notes.find(
    (note) => note.kind === 'note' && !note.archived && note.actor === 'user'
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
      kind: 'note',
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
      const match = server.notes.find(
        (serverNote) =>
          serverNote.actor === 'user' &&
          !serverNote.archived &&
          serverNote.kind === localNote.kind &&
          serverNote.body === localNote.body
      );
      return match ? { ...localNote, id: match.id } : localNote;
    });
    return { ...item, notes };
  });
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
  const [flaggedByQuestion, setFlaggedByQuestion] = useState<Record<string, boolean>>({});
  const [bankFilter, setBankFilter] = useState<BankFilterState>(() => ({
    ...DEFAULT_BANK_FILTER,
    ...initialBankFilter
  }));
  const [bankPage, setBankPage] = useState<PracticeV3QuestionListResult | null>(null);
  const [bankLoading, setBankLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    const [overviewRes, tagsRes, setsRes, issuesRes, boardRes, analyticsRes, prefsRes] =
      await Promise.all([
        client.getOverview(),
        client.listTags({ includeArchived: true }),
        client.listStudySets({ includeArchived: true }),
        client.listIssues({ pageSize: 200 }),
        client.getBlackboard(),
        client.getAnalytics(),
        client.getPreferences()
      ]);
    if (!mountedRef.current) return;
    if (overviewRes.ok) {
      setOverview(overviewRes.data);
      setError(null);
    } else {
      setError(overviewRes.error.message);
    }
    if (tagsRes.ok) setTags(tagsRes.data.items);
    if (setsRes.ok) setStudySets(setsRes.data.items);
    if (issuesRes.ok) setIssues(issuesRes.data.items);
    if (boardRes.ok) setBlackboard(boardRes.data);
    if (analyticsRes.ok) setAnalytics(analyticsRes.data);
    if (prefsRes.ok) setPrefs(prefsRes.data);
    setLoading(false);
  }, [client]);

  const openPaper = useCallback(
    async (paperId: string): Promise<void> => {
      setBusy(true);
      const result = await client.getPaper(paperId);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setFlaggedByQuestion({});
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
        if (result.ok) setBankPage(result.data);
        else notify('error', result.error.message);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, bankFilter, client, notify]);

  const saveDraftNow = useCallback(
    async (target?: PaperDetailV3 | null): Promise<boolean> => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const current = target ?? paperRef.current;
      if (!current || current.paper.judged) return true;
      const result = await client.saveDraft(current.paper.id, {
        expectedDraftVersion: current.paper.draftVersion,
        items: toDraftItems(current.items, flaggedRef.current)
      });
      if (!result.ok) {
        notify('error', result.error.message);
        return false;
      }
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

  const scheduleDraftSave = useCallback(() => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      void saveDraftNow();
    }, 700);
  }, [saveDraftNow]);

  const patchItem = useCallback(
    (questionId: string, patch: ArenaItemPatch): void => {
      const timestamp = new Date().toISOString();
      setPaper((previous) => {
        if (!previous || previous.paper.judged) return previous;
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
          if (patch.noteBody !== undefined) {
            next.notes = upsertQuickNote(next, patch.noteBody, timestamp);
          }
          return next;
        });
        return { ...previous, items };
      });
      if (patch.flaggedForIssues !== undefined) {
        setFlaggedByQuestion((previous) => ({
          ...previous,
          [questionId]: patch.flaggedForIssues === true
        }));
      }
      scheduleDraftSave();
    },
    [scheduleDraftSave]
  );

  const startPaper = useCallback(
    async (request: PracticeV3CreatePaperInput): Promise<void> => {
      setBusy(true);
      const result = await client.createPaper(request);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setFlaggedByQuestion({});
      setTab('arena');
    },
    [client, notify]
  );

  const exitPaper = useCallback((): void => {
    setTimeout(() => {
      void saveDraftNow().then(() => {
        if (!mountedRef.current) return;
        setPaper(null);
        setFlaggedByQuestion({});
        void refreshShared();
      });
    }, 0);
  }, [saveDraftNow, refreshShared]);

  const submitPaper = useCallback(
    async (submitted: PaperDetailV3): Promise<void> => {
      setBusy(true);
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const draftItems = toDraftItems(submitted.items, flaggedRef.current);
      let draftResult = await client.saveDraft(submitted.paper.id, {
        expectedDraftVersion: submitted.paper.draftVersion,
        items: draftItems
      });
      if (!draftResult.ok && draftResult.error.code === 'DRAFT_VERSION_CONFLICT') {
        const fresh = await client.getPaper(submitted.paper.id);
        if (fresh.ok) {
          draftResult = await client.saveDraft(submitted.paper.id, {
            expectedDraftVersion: fresh.data.paper.draftVersion,
            items: draftItems
          });
        }
      }
      if (!draftResult.ok) {
        if (mountedRef.current) setBusy(false);
        notify('error', draftResult.error.message);
        return;
      }
      const submitResult = await client.submitPaper(submitted.paper.id, {
        expectedDraftVersion: draftResult.data.draftVersion
      });
      if (!submitResult.ok) {
        if (mountedRef.current) setBusy(false);
        notify('error', submitResult.error.message);
        return;
      }
      if (!mountedRef.current) return;
      setBusy(false);
      setPaper(submitResult.data);
      setFlaggedByQuestion({});
      await refreshShared();
      notify('success', '已交卷，正确率与解析已生成');
    },
    [client, notify, refreshShared]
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
      setBlackboard(result.data.view);
      void refreshShared();
      return true;
    },
    [client, notify, refreshShared, resolveBatchForPin]
  );

  const resolveIssue = useCallback(
    async (issueId: string): Promise<void> => {
      const target = issuesRef.current.find((issue) => issue.id === issueId);
      if (!target) return;
      setBusy(true);
      const result = await client.updateIssue(issueId, {
        expectedVersion: target.version,
        status: 'resolved'
      });
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setIssues((previous) =>
        previous.map((issue) => (issue.id === issueId ? result.data : issue))
      );
      void refreshShared();
    },
    [client, notify, refreshShared]
  );

  const pinIssue = useCallback(
    async (input: PinIssueToBlackboardInput): Promise<boolean> => {
      setBusy(true);
      const resolved = await resolveBatchForPin(input.batchId, input.newBatchTitle ?? '疑问心流');
      if (!resolved.ok) {
        if (mountedRef.current) setBusy(false);
        return false;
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
      if (!mountedRef.current) return false;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return false;
      }
      setBlackboard(result.data.view);
      void refreshShared();
      return true;
    },
    [client, notify, refreshShared, resolveBatchForPin]
  );

  const practiceBatch = useCallback(
    async (batchId: string): Promise<void> => {
      setBusy(true);
      const result = await startBlackboardBatchPaper(client, batchId);
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setPaper(result.data);
      setFlaggedByQuestion({});
      setTab('arena');
    },
    [client, notify]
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
      setBlackboard(result.data.view);
    },
    [client, notify]
  );

  const selectBlackboardBatch = useCallback(
    async (batchId: string): Promise<void> => {
      const result = await client.getBlackboard({ batchId });
      if (!mountedRef.current) return;
      if (result.ok) setBlackboard(result.data);
      else notify('error', result.error.message);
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
      setBlackboard(result.data.view);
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
    async (input: PracticeV3SaveTagInput): Promise<void> => {
      const result = await client.saveTag(input);
      if (!mountedRef.current) return;
      if (!result.ok) {
        notify('error', result.error.message);
        return;
      }
      setTags((previous) => {
        const exists = previous.some((tag) => tag.id === result.data.id);
        return exists
          ? previous.map((tag) => (tag.id === result.data.id ? result.data : tag))
          : [...previous, result.data];
      });
    },
    [client, notify]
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
                onClick={() => setTab(entry.id)}
              >
                <Icon size={15} />
                {entry.label}
              </button>
            );
          })}
        </nav>

        <button type="button" className="pv3-switch-legacy" onClick={() => onSwitchLegacy?.()}>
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

      <main className={`pv3-main pv3-main--${tab}`}>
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
            onStartPaper={(request) => void startPaper(request)}
            onPatchItem={patchItem}
            onSubmitPaper={(submitted) => void submitPaper(submitted)}
            onUploadAnswerImage={uploadAnswerImage}
            onSetPrefs={(patch) => void setPrefsPatch(patch)}
            onSaveTag={(input) => void saveTag(input)}
            onExitPaper={exitPaper}
            onToast={notify}
          />
        ) : null}

        {tab === 'issues' ? (
          <PracticeV3IssuesFlowView
            issues={issues}
            batches={blackboard?.batches ?? []}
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
