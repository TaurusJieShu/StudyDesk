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
  type PracticeV3Result,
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
  acceptAnswerImages,
  clampQuestionIndex,
  createAnswerImageUploadTracker,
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

export const PRACTICE_V3_ISSUE_PAGE_SIZE = 200;
const PAPER_INDICES_STORAGE_KEY = 'practice-v3-paper-indices';

export interface PracticeV3FlushHandle {
  flush: () => Promise<boolean>;
  hasPending: () => boolean;
}

export function shouldRefreshBlackboardForPath(path: string): boolean {
  return (
    path.startsWith('/issues') ||
    path.startsWith('/blackboard') ||
    path.startsWith('/papers') ||
    path.startsWith('/questions')
  );
}

function readPaperIndexMap(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PAPER_INDICES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        map[key] = Math.floor(value);
      }
    }
    return map;
  } catch {
    return {};
  }
}

export function readSavedPaperIndex(paperId: string): number {
  if (typeof window === 'undefined' || !paperId) return 0;
  try {
    const map = readPaperIndexMap();
    if (Object.prototype.hasOwnProperty.call(map, paperId)) {
      return Math.max(0, Math.floor(map[paperId] ?? 0));
    }
    if (window.localStorage.getItem('practice-v3-last-draft') === paperId) {
      const legacy = Number(window.localStorage.getItem('practice-v3-last-index'));
      return Number.isFinite(legacy) && legacy >= 0 ? Math.floor(legacy) : 0;
    }
  } catch {
    return 0;
  }
  return 0;
}

export function writeSavedPaperIndex(paperId: string, index: number): void {
  if (typeof window === 'undefined' || !paperId) return;
  const safe = Math.max(0, Math.floor(Number.isFinite(index) ? index : 0));
  try {
    const map = readPaperIndexMap();
    map[paperId] = safe;
    window.localStorage.setItem(PAPER_INDICES_STORAGE_KEY, JSON.stringify(map));
    if (window.localStorage.getItem('practice-v3-last-draft') === paperId) {
      window.localStorage.setItem('practice-v3-last-index', String(safe));
    }
  } catch {
    /* ignore storage quota failures */
  }
}

export function removeSavedPaperIndex(paperId: string): void {
  if (typeof window === 'undefined' || !paperId) return;
  try {
    const map = readPaperIndexMap();
    if (Object.prototype.hasOwnProperty.call(map, paperId)) {
      delete map[paperId];
      window.localStorage.setItem(PAPER_INDICES_STORAGE_KEY, JSON.stringify(map));
    }
    if (window.localStorage.getItem('practice-v3-last-draft') === paperId) {
      window.localStorage.removeItem('practice-v3-last-index');
    }
  } catch {
    /* ignore storage failures */
  }
}

export function mergeIssuesById(
  base: readonly IssueWithContextV3[],
  incoming: readonly IssueWithContextV3[]
): IssueWithContextV3[] {
  const byId = new Map<string, IssueWithContextV3>();
  const ordered: IssueWithContextV3[] = [];
  for (const item of base) {
    if (byId.has(item.id)) continue;
    byId.set(item.id, item);
    ordered.push(item);
  }
  for (const item of incoming) {
    const existingIndex = ordered.findIndex((entry) => entry.id === item.id);
    if (existingIndex >= 0) {
      ordered[existingIndex] = item;
      byId.set(item.id, item);
    } else {
      byId.set(item.id, item);
      ordered.push(item);
    }
  }
  return ordered;
}

/**
 * Loads issues for the flow view while keeping accurate `total` and making sure
 * `pending` items are never pushed out of reach by 200+ `answered` items.
 */
export async function loadIssuesForFlow(
  client: Pick<PracticeV3Client, 'listIssues'>,
  options: { pageSize?: number; pages?: number } = {}
): Promise<
  PracticeV3Result<{
    items: IssueWithContextV3[];
    total: number;
    page: number;
    hasMore: boolean;
  }>
> {
  const pageSize = options.pageSize ?? PRACTICE_V3_ISSUE_PAGE_SIZE;
  const maxPages = Math.max(1, options.pages ?? 1);
  const first = await client.listIssues({ page: 1, pageSize });
  if (!first.ok) return first;
  let items: IssueWithContextV3[] = first.data.items;
  const total = first.data.total;
  let loadedPage = 1;
  if (total > items.length) {
    const pendingRes = await client.listIssues({ status: 'pending', page: 1, pageSize });
    if (pendingRes.ok && pendingRes.data.items.length > 0) {
      items = mergeIssuesById(items, pendingRes.data.items);
    }
    for (let nextPage = 2; nextPage <= maxPages; nextPage += 1) {
      if ((nextPage - 1) * pageSize >= total) break;
      const pageRes = await client.listIssues({ page: nextPage, pageSize });
      if (!pageRes.ok) break;
      items = mergeIssuesById(items, pageRes.data.items);
      loadedPage = nextPage;
      if (items.length >= total || pageRes.data.items.length < pageSize) break;
    }
  }
  const hasMore = loadedPage * pageSize < total && items.length < total;
  return {
    ok: true,
    data: { items, total, page: loadedPage, hasMore }
  };
}

export interface PracticeV3RootProps {
  client?: PracticeV3Client;
  initialTab?: PracticeV3Tab;
  initialPaperId?: string;
  initialBankFilter?: Partial<BankFilterState>;
  onSwitchLegacy?: () => void;
  onRegisterFlush?: (handle: PracticeV3FlushHandle | null) => void;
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
    onRegisterFlush,
    onToast,
    className
  } = props;

  const client = useMemo<PracticeV3Client>(
    () => injectedClient ?? createPracticeV3Client(),
    [injectedClient]
  );
  const uploadTracker = useMemo(() => createAnswerImageUploadTracker(), []);

  const [tab, setTab] = useState<PracticeV3Tab>(initialTab ?? 'arena');
  const [overview, setOverview] = useState<PracticeV3Overview | null>(null);
  const [tags, setTags] = useState<TagV3[]>([]);
  const [studySets, setStudySets] = useState<StudySetV3[]>([]);
  const [issues, setIssues] = useState<IssueWithContextV3[]>([]);
  const [issuesTotal, setIssuesTotal] = useState(0);
  const [issuesHasMore, setIssuesHasMore] = useState(false);
  const [issuesLoadingMore, setIssuesLoadingMore] = useState(false);
  const [blackboard, setBlackboard] = useState<BlackboardSnapshotV3 | null>(null);
  const [analytics, setAnalytics] = useState<PracticeAnalyticsV3 | null>(null);
  const [prefs, setPrefs] = useState<PracticeV3Prefs>(DEFAULT_PRACTICE_V3_PREFS);
  const [paper, setPaper] = useState<PaperDetailV3 | null>(null);
  const [resumeId, setResumeId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : window.localStorage.getItem('practice-v3-last-draft')
  );
  const [questionIndex, setQuestionIndex] = useState(() => {
    if (typeof window === 'undefined') return 0;
    const lastDraftId = window.localStorage.getItem('practice-v3-last-draft');
    return lastDraftId ? readSavedPaperIndex(lastDraftId) : 0;
  });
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
  const issuesPageRef = useRef(1);
  const issuesTotalRef = useRef(0);
  issuesTotalRef.current = issuesTotal;
  const issuesHasMoreRef = useRef(false);
  issuesHasMoreRef.current = issuesHasMore;
  const issuesRequestSeqRef = useRef(0);
  const blackboardRef = useRef<BlackboardSnapshotV3 | null>(null);
  blackboardRef.current = blackboard;
  const blackboardRequestSeqRef = useRef(0);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftInFlightRef = useRef<Promise<boolean> | null>(null);
  const dirtyRef = useRef(false);
  const draftMutationSeqRef = useRef(0);
  const flushRef = useRef<() => Promise<boolean>>(async () => true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const notify = useCallback((tone: PracticeV3ToastTone, text: string) => {
    onToastRef.current?.(tone, text);
    if (!mountedRef.current) return;
    setToast({ tone, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setToast(null);
    }, 2600);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      const shouldFlush = Boolean(dirtyRef.current || draftTimerRef.current);
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      mountedRef.current = false;
      if (shouldFlush) {
        void flushRef.current();
      }
    };
  }, []);

  useEffect(() => {
    if (!onRegisterFlush) return;
    onRegisterFlush({
      flush: () => flushRef.current(),
      hasPending: () =>
        Boolean(dirtyRef.current || draftTimerRef.current || draftInFlightRef.current)
    });
    return () => onRegisterFlush(null);
  }, [onRegisterFlush]);

  const refreshBlackboard = useCallback(
    async (targetBatchId?: string | null): Promise<boolean> => {
      const requestedBatchId =
        targetBatchId !== undefined
          ? targetBatchId
          : (blackboardRef.current?.currentBatchId ?? null);
      const seq = ++blackboardRequestSeqRef.current;
      const result = await client.getBlackboard(
        requestedBatchId ? { batchId: requestedBatchId } : undefined
      );
      if (!mountedRef.current || seq !== blackboardRequestSeqRef.current) return false;
      if (!result.ok) {
        setRegionError('blackboard', result.error.message);
        return false;
      }
      setRegionError('blackboard');
      if (
        targetBatchId !== undefined ||
        (blackboardRef.current?.currentBatchId ?? null) === requestedBatchId
      ) {
        blackboardRef.current = result.data;
        setBlackboard(result.data);
        return true;
      }
      return false;
    },
    [client, setRegionError]
  );

  const refreshIssues = useCallback(async (): Promise<void> => {
    const seq = ++issuesRequestSeqRef.current;
    const result = await loadIssuesForFlow(client, {
      pageSize: PRACTICE_V3_ISSUE_PAGE_SIZE,
      pages: issuesPageRef.current
    });
    if (!mountedRef.current || seq !== issuesRequestSeqRef.current) return;
    if (result.ok) {
      issuesRef.current = result.data.items;
      issuesPageRef.current = result.data.page;
      issuesTotalRef.current = result.data.total;
      issuesHasMoreRef.current = result.data.hasMore;
      setIssues(result.data.items);
      setIssuesTotal(result.data.total);
      setIssuesHasMore(result.data.hasMore);
      setRegionError('issues');
    } else {
      setRegionError('issues', result.error.message);
    }
  }, [client, setRegionError]);

  const loadMoreIssues = useCallback(async (): Promise<IssueWithContextV3[]> => {
    if (!issuesHasMoreRef.current || issuesLoadingMore) return [];
    const nextPage = issuesPageRef.current + 1;
    const seq = ++issuesRequestSeqRef.current;
    setIssuesLoadingMore(true);
    const result = await client.listIssues({
      page: nextPage,
      pageSize: PRACTICE_V3_ISSUE_PAGE_SIZE
    });
    if (!mountedRef.current || seq !== issuesRequestSeqRef.current) {
      if (mountedRef.current) setIssuesLoadingMore(false);
      return [];
    }
    setIssuesLoadingMore(false);
    if (!result.ok) {
      notify('error', result.error.message);
      return [];
    }
    const existingIds = new Set(issuesRef.current.map((item) => item.id));
    const appended = result.data.items.filter((item) => !existingIds.has(item.id));
    const merged = mergeIssuesById(issuesRef.current, result.data.items);
    const hasMore =
      nextPage * PRACTICE_V3_ISSUE_PAGE_SIZE < result.data.total &&
      merged.length < result.data.total;
    issuesRef.current = merged;
    issuesPageRef.current = nextPage;
    issuesTotalRef.current = result.data.total;
    issuesHasMoreRef.current = hasMore;
    setIssues(merged);
    setIssuesTotal(result.data.total);
    setIssuesHasMore(hasMore);
    setRegionError('issues');
    return appended;
  }, [client, issuesLoadingMore, notify, setRegionError]);

  const refreshShared = useCallback(async (): Promise<void> => {
    const requestedBatchId = blackboardRef.current?.currentBatchId ?? null;
    const boardSeq = ++blackboardRequestSeqRef.current;
    const issuesSeq = ++issuesRequestSeqRef.current;
    const [overviewRes, tagsRes, setsRes, issuesRes, boardRes, analyticsRes, prefsRes] =
      await Promise.all([
        client.getOverview(),
        client.listTags({ includeArchived: true }),
        client.listStudySets({ includeArchived: true }),
        loadIssuesForFlow(client, {
          pageSize: PRACTICE_V3_ISSUE_PAGE_SIZE,
          pages: issuesPageRef.current
        }),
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
    if (issuesSeq === issuesRequestSeqRef.current) {
      if (issuesRes.ok) {
        issuesRef.current = issuesRes.data.items;
        issuesPageRef.current = issuesRes.data.page;
        issuesTotalRef.current = issuesRes.data.total;
        issuesHasMoreRef.current = issuesRes.data.hasMore;
        setIssues(issuesRes.data.items);
        setIssuesTotal(issuesRes.data.total);
        setIssuesHasMore(issuesRes.data.hasMore);
        setRegionError('issues');
      } else setRegionError('issues', issuesRes.error.message);
    }
    if (boardSeq === blackboardRequestSeqRef.current) {
      if (
        boardRes.ok &&
        (blackboardRef.current?.currentBatchId ?? null) === requestedBatchId
      ) {
        blackboardRef.current = boardRes.data;
        setBlackboard(boardRes.data);
        setRegionError('blackboard');
      } else if (!boardRes.ok) setRegionError('blackboard', boardRes.error.message);
    }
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
      const restoredIndex = result.data.paper.judged
        ? 0
        : clampQuestionIndex(readSavedPaperIndex(paperId), result.data.items.length);
      dirtyRef.current = false;
      setQuestionIndex(restoredIndex);
      setPaper(result.data);
      setDraftConflict(false);
      if (result.data.paper.judged) {
        removeSavedPaperIndex(paperId);
        if (localStorage.getItem('practice-v3-last-draft') === paperId) {
          localStorage.removeItem('practice-v3-last-draft');
          setResumeId(null);
        }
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
        void refreshIssues();
      }
      if (shouldRefreshBlackboardForPath(path)) {
        void refreshBlackboard();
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
  }, [client, refreshBlackboard, refreshIssues, refreshShared, setRegionError]);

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
      if (target === undefined && !dirtyRef.current) {
        return true;
      }
      let forceSave = target !== undefined;
      while (true) {
        const current = target ?? paperRef.current;
        if (!current || current.paper.judged) {
          dirtyRef.current = false;
          return true;
        }
        if (!forceSave && !dirtyRef.current) {
          return true;
        }
        const saveSeq = draftMutationSeqRef.current;
        forceSave = false;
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
        if (draftMutationSeqRef.current === saveSeq) {
          dirtyRef.current = false;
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
        if (target !== undefined || !dirtyRef.current) {
          return true;
        }
      }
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
    dirtyRef.current = true;
    draftMutationSeqRef.current += 1;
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
      if (patch.paperId !== undefined && patch.paperId !== previous.paper.id) return;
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
          if (patch.appendAnswerImages !== undefined && patch.appendAnswerImages.length > 0) {
            next.answerImages = acceptAnswerImages(
              next.answerImages,
              patch.appendAnswerImages,
              ANSWER_IMAGE_MAX_COUNT
            ).images;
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
      dirtyRef.current = false;
      setPaper(result.data);
      setDraftConflict(false);
      setQuestionIndex(0);
      writeSavedPaperIndex(result.data.paper.id, 0);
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
      if (uploadTracker.hasPending(submitted.paper.id)) {
        const uploadOutcome = await uploadTracker.waitForPaper(submitted.paper.id);
        if (!mountedRef.current) return;
        if (!uploadOutcome.ok) {
          setBusy(false);
          notify('error', '有手写图上传失败，已取消交卷，请检查后重试');
          return;
        }
      }
      window.dispatchEvent(new Event('practice-v3:flush-time'));
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      while (draftInFlightRef.current) {
        if (!(await draftInFlightRef.current)) {
          if (mountedRef.current) setBusy(false);
          return;
        }
      }
      const latestPaper =
        paperRef.current?.paper.id === submitted.paper.id ? paperRef.current : submitted;
      const draftItems = toDraftItems(latestPaper.items, flaggedRef.current);
      const currentVersion = latestPaper.paper.draftVersion;
      const result = await saveAndSubmitPracticeV3Paper(
        client,
        latestPaper.paper.id,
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
      dirtyRef.current = false;
      setBusy(false);
      setDraftConflict(false);
      setPaper(result.paper);
      removeSavedPaperIndex(latestPaper.paper.id);
      localStorage.removeItem('practice-v3-last-draft');
      setResumeId(null);
      setFlaggedByQuestion({});
      await refreshShared();
      notify('success', '已交卷，正确率与解析已生成');
    },
    [client, draftConflict, notify, refreshShared, uploadTracker]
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
        items: input.questionIds.map((questionId) => {
          const compareNote = input.compareNotes?.[questionId]?.trim();
          return {
            questionId,
            ...(compareNote ? { compareNote } : {}),
            pinnedBy: 'user' as const
          };
        }),
        pinnedBy: 'user'
      });
      if (!mountedRef.current) return false;
      setBusy(false);
      if (!result.ok) {
        notify('error', result.error.message);
        return false;
      }
      blackboardRequestSeqRef.current += 1;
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
      const compareNote = input.compareNote?.trim();
      const result = await client.manageBlackboard({
        action: 'pin',
        batchId: resolved.batchId,
        items: [
          {
            questionId: input.questionId,
            issueId: input.issueId,
            ...(compareNote ? { compareNote } : {}),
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
      blackboardRequestSeqRef.current += 1;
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
      dirtyRef.current = false;
      setPaper(result.data);
      setDraftConflict(false);
      setQuestionIndex(0);
      writeSavedPaperIndex(result.data.paper.id, 0);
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
      blackboardRequestSeqRef.current += 1;
      blackboardRef.current = result.data.view;
      setBlackboard(result.data.view);
      void refreshShared();
    },
    [client, notify, refreshShared]
  );

  const selectBlackboardBatch = useCallback(
    async (batchId: string): Promise<void> => {
      const ok = await refreshBlackboard(batchId);
      if (!ok && mountedRef.current) {
        /* refreshBlackboard already recorded region error */
      }
    },
    [refreshBlackboard]
  );

  const clearResolved = useCallback(
    async (batchId: string, expectedVersion?: number): Promise<void> => {
      const resolvedExpectedVersion =
        expectedVersion ??
        blackboardRef.current?.batches.find((batch) => batch.id === batchId)?.version;
      setBusy(true);
      const result = await client.manageBlackboard({
        action: 'clear_resolved',
        batchId,
        ...(resolvedExpectedVersion !== undefined ? { expectedVersion: resolvedExpectedVersion } : {})
      });
      if (!mountedRef.current) return;
      setBusy(false);
      if (!result.ok) {
        if (result.error.code === 'VERSION_CONFLICT') {
          await refreshBlackboard(batchId);
          notify('error', '黑板批次已更新，已刷新最新状态，请核对后重新确认清空');
          return;
        }
        notify('error', result.error.message);
        return;
      }
      const seq = ++blackboardRequestSeqRef.current;
      let nextView = result.data.view;
      if (!nextView.cards.length) {
        for (const batch of nextView.batches.filter(
          (entry) => entry.id !== batchId && entry.status === 'active'
        )) {
          const candidate = await client.getBlackboard({ batchId: batch.id });
          if (!mountedRef.current || seq !== blackboardRequestSeqRef.current) return;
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
      if (!mountedRef.current || seq !== blackboardRequestSeqRef.current) return;
      blackboardRef.current = nextView;
      setBlackboard(nextView);
      notify('success', '已清空本批已解决题目');
    },
    [client, notify, refreshBlackboard]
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
      blackboardRequestSeqRef.current += 1;
      blackboardRef.current = result.data.view;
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
      blackboardRequestSeqRef.current += 1;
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
            uploadTracker={uploadTracker}
            initialQuestionIndex={questionIndex}
            onQuestionIndexChange={(index) => {
              const current = paperRef.current;
              if (!current || current.paper.judged || current.items.length === 0) return;
              const clamped = clampQuestionIndex(index, current.items.length);
              setQuestionIndex(clamped);
              writeSavedPaperIndex(current.paper.id, clamped);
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
            totalCount={issuesTotal}
            hasMore={issuesHasMore}
            loadingMore={issuesLoadingMore}
            onLoadMore={loadMoreIssues}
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
            onClearResolved={(batchId, expectedVersion) =>
              void clearResolved(batchId, expectedVersion)
            }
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
