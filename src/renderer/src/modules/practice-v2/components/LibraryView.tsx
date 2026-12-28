import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement
} from 'react';
import {
  ROOT_CAUSES_V2,
  ROOT_CAUSE_LABELS_V2,
  type EvidenceKindV2,
  type ListQuestionsV2Filter,
  type PracticeV2Page,
  type QuestionArchiveFilterV2,
  type QuestionDetailV2,
  type QuestionListItemV2,
  type QuestionSortV2,
  type ResolveEvidenceV2Input,
  type RootCauseV2
} from '../../../../../shared/practiceV2';
import { CheckIcon, CloseIcon, SearchIcon } from '../../../ui/Icons';
import {
  PRACTICE_V2_TEST_IDS,
  isPracticeV2ShortcutAllowed,
  type PracticeV2Client,
  type PracticeV2ShortcutContext,
  type PracticeV2ShortcutId
} from '../ports';
import {
  QuestionDetailDrawer,
  formatPracticeSourceFootnote,
  type PracticeV2Toast
} from './QuestionDetailDrawer';
import type { ExportSheetScopeOption } from './ExportSheetModal';

type SourceFilter = EvidenceKindV2 | 'all' | 'none';
type RootCauseFilter = RootCauseV2 | 'all';
type FilterMenu = 'source' | 'rootCause' | 'status' | 'sort' | null;

const SOURCE_OPTIONS: readonly { value: SourceFilter; label: string }[] = [
  { value: 'all', label: '全部来源' },
  { value: 'vault_note', label: '笔记' },
  { value: 'pdf_excerpt', label: 'PDF 摘录' },
  { value: 'video_card', label: '视频卡片' },
  { value: 'manual', label: '手动录入' },
  { value: 'none', label: '无来源' }
];

const STATUS_OPTIONS: readonly {
  value: QuestionArchiveFilterV2;
  label: string;
  description: string;
}[] = [
  { value: 'active', label: '活跃', description: '当前新版错题库' },
  { value: 'archived', label: '已归档', description: '可查看并恢复' },
  { value: 'all', label: '全部', description: '包含已归档题' }
];

const SORT_OPTIONS: readonly { value: QuestionSortV2; label: string }[] = [
  { value: 'recent_review', label: '最近复习' },
  { value: 'recent_added', label: '最近录入' },
  { value: 'most_hesitant', label: '最易犹豫' },
  { value: 'most_wrong', label: '错误最多' }
];

const EMPTY_ITEMS: QuestionListItemV2[] = [];

function statusLabel(item: QuestionListItemV2): {
  label: string;
  tone: 'muted' | 'brand' | 'warm' | 'archived';
} {
  if (item.archivedAt) return { label: '已归档', tone: 'archived' };
  if (item.hesitantCount > 0) return { label: `犹豫 ${item.hesitantCount} 次`, tone: 'warm' };
  if (item.question.attemptCount === 0) return { label: '未练习', tone: 'muted' };
  if (item.question.bucket === 'due') return { label: '待复习', tone: 'brand' };
  if (item.question.bucket === 'mastered') return { label: '已掌握', tone: 'muted' };
  return { label: '已排期', tone: 'muted' };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(element.isContentEditable)
  );
}

function isNativeControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return isEditableTarget(target) || tag === 'button' || tag === 'a';
}

export interface PracticeV2LibrarySelectionInfo {
  items: QuestionListItemV2[];
  selectedIds: string[];
}

export interface LibraryViewHandle {
  refresh: () => void;
  focusSearch: () => void;
  openFilterMenu: () => void;
  moveCursor: (delta: number) => void;
  toggleSelected: () => void;
  openDetail: () => void;
  openQuestion: (questionId: string) => void;
  closeDrawer: () => void;
  isDrawerOpen: () => boolean;
  isEditing: () => boolean;
}

export interface LibraryViewProps {
  client: PracticeV2Client;
  active?: boolean;
  keyboardDispatch?: 'internal' | 'external';
  overlayOpen?: boolean;
  initialQuestionId?: string | null;
  initialDrawerOpen?: boolean;
  revision?: number;
  onOpenFocus?: (paperId: string) => void;
  onRequestCapture?: () => void;
  onRequestExport?: (questionIds: string[], scopeOptions: ExportSheetScopeOption[]) => void;
  onStateChange?: (info: PracticeV2LibrarySelectionInfo) => void;
  onDrawerOpenChange?: (open: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
  onOpenEvidence?: (input: ResolveEvidenceV2Input) => void | Promise<void>;
  onToast?: PracticeV2Toast;
}

export const LibraryView = forwardRef<LibraryViewHandle, LibraryViewProps>(function LibraryView(
  {
    client,
    active = true,
    keyboardDispatch = 'internal',
    overlayOpen = false,
    initialQuestionId = null,
    initialDrawerOpen = false,
    revision = 0,
    onOpenFocus,
    onRequestCapture,
    onRequestExport,
    onStateChange,
    onDrawerOpenChange,
    onEditingChange,
    onOpenEvidence,
    onToast
  },
  ref
): ReactElement {
  const [searchInput, setSearchInput] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [rootCauseFilter, setRootCauseFilter] = useState<RootCauseFilter>('all');
  const [archiveStatus, setArchiveStatus] = useState<QuestionArchiveFilterV2>('active');
  const [sort, setSort] = useState<QuestionSortV2>('recent_review');
  const [openMenu, setOpenMenu] = useState<FilterMenu>(null);
  const [page, setPage] = useState<PracticeV2Page<QuestionListItemV2> | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [cursorId, setCursorId] = useState<string | null>(initialQuestionId);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerQuestionId, setDrawerQuestionId] = useState<string | null>(null);
  const [detail, setDetail] = useState<QuestionDetailV2 | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [drawerEditing, setDrawerEditing] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [undoBatch, setUndoBatch] = useState<{ ids: string[]; archived: boolean } | null>(null);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingInitialOpenRef = useRef<string | null>(initialQuestionId);
  const initialDrawerOpenRef = useRef(initialDrawerOpen);
  const cursorIdRef = useRef<string | null>(cursorId);
  const drawerOpenRef = useRef(drawerOpen);
  const drawerEditingRef = useRef(drawerEditing);
  const drawerIdRef = useRef<string | null>(drawerQuestionId);
  const overlayOpenRef = useRef(overlayOpen);
  const selectedIdsRef = useRef<string[]>(selectedIds);
  const itemsRef = useRef<QuestionListItemV2[]>([]);
  const openMenuRef = useRef<FilterMenu>(openMenu);
  const onStateChangeRef = useRef(onStateChange);
  const onDrawerOpenChangeRef = useRef(onDrawerOpenChange);
  const onEditingChangeRef = useRef(onEditingChange);

  cursorIdRef.current = cursorId;
  drawerOpenRef.current = drawerOpen;
  drawerEditingRef.current = drawerEditing;
  drawerIdRef.current = drawerQuestionId;
  overlayOpenRef.current = overlayOpen;
  selectedIdsRef.current = selectedIds;
  openMenuRef.current = openMenu;
  onStateChangeRef.current = onStateChange;
  onDrawerOpenChangeRef.current = onDrawerOpenChange;
  onEditingChangeRef.current = onEditingChange;

  const items = page?.items ?? EMPTY_ITEMS;
  itemsRef.current = items;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSeqRef.current += 1;
      detailSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const seq = ++listSeqRef.current;
    setLoading(true);
    setListError(null);
    const filter: ListQuestionsV2Filter = {
      search: searchInput.trim() || undefined,
      sourceKind: sourceFilter === 'all' ? undefined : sourceFilter,
      rootCause: rootCauseFilter === 'all' ? undefined : rootCauseFilter,
      archiveStatus,
      sort,
      limit: 200,
      offset: 0
    };
    void client
      .listQuestionsV2(filter)
      .then((result) => {
        if (!mountedRef.current || seq !== listSeqRef.current) return;
        if (!result.ok) {
          setListError(result.error.message);
          setLoading(false);
          return;
        }
        setPage(result.data);
        const existingSelection = selectedIdsRef.current.filter((id) =>
          result.data.items.some((item) => item.question.id === id)
        );
        if (existingSelection.length !== selectedIdsRef.current.length) {
          setSelectedIds(existingSelection);
        }
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (!mountedRef.current || seq !== listSeqRef.current) return;
        setListError(caught instanceof Error ? caught.message : '错题库载入失败');
        setLoading(false);
      });
  }, [
    client,
    searchInput,
    sourceFilter,
    rootCauseFilter,
    archiveStatus,
    sort,
    revision,
    refreshTick
  ]);

  const openDetailFor = useCallback(
    (questionId: string, keepExisting = false): Promise<void> => {
      if (overlayOpenRef.current) return Promise.resolve();
      const seq = ++detailSeqRef.current;
      setDrawerOpen(true);
      setDrawerQuestionId(questionId);
      if (!keepExisting) setDrawerEditing(false);
      setDetailError(null);
      setDetailLoading(true);
      if (!keepExisting || drawerIdRef.current !== questionId) setDetail(null);
      return client
        .getQuestionDetailV2(questionId)
        .then((result) => {
          if (!mountedRef.current || seq !== detailSeqRef.current) return;
          setDetailLoading(false);
          if (!result.ok) {
            setDetailError(result.error.message);
            setDetail(null);
            return;
          }
          setDetail(result.data);
        })
        .catch((caught: unknown) => {
          if (!mountedRef.current || seq !== detailSeqRef.current) return;
          setDetailLoading(false);
          setDetailError(caught instanceof Error ? caught.message : '题目详情载入失败');
          setDetail(null);
        });
    },
    [client]
  );

  const closeDrawer = useCallback((): void => {
    detailSeqRef.current += 1;
    setDrawerOpen(false);
    setDrawerQuestionId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setDrawerEditing(false);
  }, []);

  useEffect(() => {
    const loadedItems = page?.items ?? [];
    if (loadedItems.length === 0) {
      setCursorId(null);
      return;
    }
    const pendingId = pendingInitialOpenRef.current;
    if (pendingId && loadedItems.some((item) => item.question.id === pendingId)) {
      pendingInitialOpenRef.current = null;
      setCursorId(pendingId);
      cursorIdRef.current = pendingId;
      if (initialDrawerOpenRef.current && !overlayOpenRef.current) {
        initialDrawerOpenRef.current = false;
        void openDetailFor(pendingId);
      }
      return;
    }
    const currentId = cursorIdRef.current;
    if (!currentId || !loadedItems.some((item) => item.question.id === currentId)) {
      const firstId = loadedItems[0]?.question.id ?? null;
      setCursorId(firstId);
      cursorIdRef.current = firstId;
    }
  }, [page, openDetailFor]);

  useEffect(() => {
    onStateChangeRef.current?.({ items, selectedIds });
  }, [items, selectedIds]);

  useEffect(() => {
    onDrawerOpenChangeRef.current?.(drawerOpen);
  }, [drawerOpen]);

  useEffect(() => {
    onEditingChangeRef.current?.(drawerEditing);
  }, [drawerEditing]);

  useEffect(() => {
    if (!openMenu || typeof document === 'undefined') return;
    const handlePointer = (event: Event): void => {
      const target = event.target as { closest?: (selector: string) => Element | null } | null;
      if (target?.closest?.('[data-practice-filter-menu]')) return;
      setOpenMenu(null);
    };
    document.addEventListener('mousedown', handlePointer);
    return () => document.removeEventListener('mousedown', handlePointer);
  }, [openMenu]);

  const moveCursor = useCallback(
    (delta: number): void => {
      if (drawerEditingRef.current || overlayOpenRef.current) return;
      const list = itemsRef.current;
      if (list.length === 0) return;
      const currentIndex = list.findIndex((item) => item.question.id === cursorIdRef.current);
      let nextIndex: number;
      if (currentIndex < 0) {
        nextIndex = delta >= 0 ? 0 : list.length - 1;
      } else {
        nextIndex = Math.max(0, Math.min(list.length - 1, currentIndex + delta));
      }
      const next = list[nextIndex];
      if (!next) return;
      const nextId = next.question.id;
      if (nextId !== cursorIdRef.current) {
        cursorIdRef.current = nextId;
        setCursorId(nextId);
      }
      const row = rowRefs.current.get(nextId);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
      if (drawerOpenRef.current && nextId !== drawerIdRef.current) {
        void openDetailFor(nextId);
      }
    },
    [openDetailFor]
  );

  const openDetail = useCallback((): void => {
    if (overlayOpenRef.current) return;
    const id = cursorIdRef.current;
    if (id) void openDetailFor(id);
  }, [openDetailFor]);

  const openQuestion = useCallback(
    (questionId: string): void => {
      cursorIdRef.current = questionId;
      setCursorId(questionId);
      const row = rowRefs.current.get(questionId);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
      void openDetailFor(questionId);
    },
    [openDetailFor]
  );

  const toggleSelected = useCallback((questionId?: string): void => {
    const id = questionId ?? cursorIdRef.current;
    if (!id) return;
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    );
  }, []);

  const focusSearch = useCallback((): void => {
    searchRef.current?.focus();
    searchRef.current?.select?.();
  }, []);

  const openFilterMenu = useCallback((): void => {
    setOpenMenu('source');
  }, []);

  const refresh = useCallback((): void => {
    setRefreshTick((current) => current + 1);
    const currentDrawerId = drawerIdRef.current;
    if (drawerOpenRef.current && currentDrawerId) {
      void openDetailFor(currentDrawerId, true);
    }
  }, [openDetailFor]);

  useImperativeHandle(
    ref,
    () => ({
      refresh,
      focusSearch,
      openFilterMenu,
      moveCursor,
      toggleSelected: () => toggleSelected(),
      openDetail,
      openQuestion,
      closeDrawer,
      isDrawerOpen: () => drawerOpenRef.current,
      isEditing: () => drawerEditingRef.current
    }),
    [
      refresh,
      focusSearch,
      openFilterMenu,
      moveCursor,
      toggleSelected,
      openDetail,
      openQuestion,
      closeDrawer
    ]
  );

  useEffect(() => {
    if (keyboardDispatch === 'external' || !active || typeof window === 'undefined') return;
    const handler = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || overlayOpenRef.current) return;
      if (event.key === 'Escape') {
        if (openMenuRef.current) {
          event.preventDefault();
          setOpenMenu(null);
          return;
        }
        if (drawerOpenRef.current) {
          event.preventDefault();
          closeDrawer();
        }
        return;
      }
      const editable = isEditableTarget(event.target);
      const context: PracticeV2ShortcutContext = {
        scope: drawerOpenRef.current ? 'drawer' : 'library',
        editableTarget: editable,
        imeComposing: event.isComposing || event.keyCode === 229,
        repeat: event.repeat,
        modifierPressed: event.metaKey || event.ctrlKey || event.altKey,
        nativeControlTarget: isNativeControlTarget(event.target),
        shortcutsSuspended: drawerEditingRef.current
      };
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (key === 'f' && !drawerOpenRef.current) {
        if (
          !context.editableTarget &&
          !context.nativeControlTarget &&
          !context.imeComposing &&
          !context.repeat &&
          !context.modifierPressed &&
          !context.shortcutsSuspended
        ) {
          event.preventDefault();
          setOpenMenu('source');
        }
        return;
      }
      const shortcutByKey: Readonly<Record<string, PracticeV2ShortcutId>> = {
        j: 'move-next',
        k: 'move-prev',
        Enter: 'open-detail',
        x: 'select-toggle',
        '/': 'search'
      };
      const shortcut = shortcutByKey[key];
      if (!shortcut || !isPracticeV2ShortcutAllowed(shortcut, context)) return;
      event.preventDefault();
      if (shortcut === 'move-next') moveCursor(1);
      else if (shortcut === 'move-prev') moveCursor(-1);
      else if (shortcut === 'open-detail') openDetail();
      else if (shortcut === 'select-toggle') toggleSelected();
      else if (shortcut === 'search') focusSearch();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [active, keyboardDispatch, closeDrawer, focusSearch, moveCursor, openDetail, toggleSelected]);

  const selectedItems = useMemo(
    () => items.filter((item) => selectedIds.includes(item.question.id)),
    [items, selectedIds]
  );
  const activeSelectedItems = selectedItems.filter((item) => !item.archivedAt);
  const allSelectedArchived =
    selectedItems.length > 0 && selectedItems.every((item) => Boolean(item.archivedAt));

  const applySearch = (value: string): void => {
    setSearchInput(value);
    setSelectedIds([]);
    setOpenMenu(null);
  };

  const applySourceFilter = (value: SourceFilter): void => {
    setSourceFilter(value);
    setSelectedIds([]);
    setOpenMenu(null);
  };

  const applyRootCauseFilter = (value: RootCauseFilter): void => {
    setRootCauseFilter(value);
    setSelectedIds([]);
    setOpenMenu(null);
  };

  const applyArchiveStatus = (value: QuestionArchiveFilterV2): void => {
    setArchiveStatus(value);
    setSelectedIds([]);
    setOpenMenu(null);
  };

  const applySort = (value: QuestionSortV2): void => {
    setSort(value);
    setOpenMenu(null);
  };

  const resetFilters = (): void => {
    setSearchInput('');
    setSourceFilter('all');
    setRootCauseFilter('all');
    setArchiveStatus('active');
    setSort('recent_review');
    setSelectedIds([]);
    setOpenMenu(null);
  };

  const buildScopeOptions = (selectedOverride?: string[]): ExportSheetScopeOption[] => {
    const chosen = selectedOverride ?? selectedIdsRef.current;
    const options: ExportSheetScopeOption[] = [];
    if (chosen.length > 0) {
      options.push({
        id: 'selected',
        label: `已选 ${chosen.length} 题`,
        source: { kind: 'questions', questionIds: [...chosen] }
      });
    }
    const filteredIds = itemsRef.current.map((item) => item.question.id);
    if (filteredIds.length > 0) {
      options.push({
        id: 'filtered',
        label: `当前筛选 ${filteredIds.length} 题`,
        source: { kind: 'questions', questionIds: filteredIds }
      });
    }
    return options;
  };

  const handleRowClick = (questionId: string): void => {
    if (overlayOpenRef.current) return;
    cursorIdRef.current = questionId;
    setCursorId(questionId);
    listRef.current?.focus?.();
    void openDetailFor(questionId);
  };

  const startSelectedPractice = async (): Promise<void> => {
    if (batchBusy) return;
    const questionIds = activeSelectedItems.map((item) => item.question.id);
    if (questionIds.length === 0) {
      onToast?.('info', '已归档题请先恢复后再开练');
      return;
    }
    setBatchBusy(true);
    try {
      const result = await client.startSessionV2({ mode: 'custom', questionIds });
      if (!mountedRef.current) return;
      if (!result.ok) {
        onToast?.('error', result.error.message);
        return;
      }
      setSelectedIds([]);
      onToast?.('success', `已创建 ${questionIds.length} 题练习`);
      onOpenFocus?.(result.data.paper.id);
    } catch (caught) {
      if (!mountedRef.current) return;
      onToast?.('error', caught instanceof Error ? caught.message : '创建练习失败');
    } finally {
      if (mountedRef.current) setBatchBusy(false);
    }
  };

  const requestExportSelected = (): void => {
    const ids = [...selectedIdsRef.current];
    if (ids.length === 0) return;
    if (onRequestExport) {
      onRequestExport(ids, buildScopeOptions(ids));
      return;
    }
    onToast?.('info', '导出入口尚未接线');
  };

  const archiveSelected = async (): Promise<void> => {
    if (batchBusy || selectedItems.length === 0) return;
    const nextArchived = !allSelectedArchived;
    const targets = selectedItems.filter((item) =>
      nextArchived ? !item.archivedAt : Boolean(item.archivedAt)
    );
    if (targets.length === 0) return;
    setBatchBusy(true);
    try {
      const results = await Promise.all(
        targets.map((item) =>
          client.archiveQuestionV2({
            questionId: item.question.id,
            archived: nextArchived
          })
        )
      );
      if (!mountedRef.current) return;
      const failed = results.find((result) => !result.ok);
      if (failed && !failed.ok) {
        onToast?.('error', failed.error.message);
        return;
      }
      const changedIds = targets.map((item) => item.question.id);
      setUndoBatch({ ids: changedIds, archived: nextArchived });
      setSelectedIds([]);
      onToast?.(
        'success',
        nextArchived
          ? `已归档 ${changedIds.length} 题：从新版移除，原版仍可见`
          : `已恢复 ${changedIds.length} 题`
      );
      setRefreshTick((current) => current + 1);
      if (
        drawerOpenRef.current &&
        drawerIdRef.current &&
        changedIds.includes(drawerIdRef.current)
      ) {
        void openDetailFor(drawerIdRef.current, true);
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      onToast?.('error', caught instanceof Error ? caught.message : '归档操作失败');
    } finally {
      if (mountedRef.current) setBatchBusy(false);
    }
  };

  const undoBatchArchive = async (): Promise<void> => {
    if (!undoBatch || batchBusy) return;
    const { ids, archived } = undoBatch;
    setBatchBusy(true);
    try {
      const results = await Promise.all(
        ids.map((questionId) => client.archiveQuestionV2({ questionId, archived: !archived }))
      );
      if (!mountedRef.current) return;
      const failed = results.find((result) => !result.ok);
      if (failed && !failed.ok) {
        onToast?.('error', failed.error.message);
        return;
      }
      setUndoBatch(null);
      onToast?.('success', archived ? '已撤销归档' : '已撤销恢复');
      setRefreshTick((current) => current + 1);
      if (drawerOpenRef.current && drawerIdRef.current && ids.includes(drawerIdRef.current)) {
        void openDetailFor(drawerIdRef.current, true);
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      onToast?.('error', caught instanceof Error ? caught.message : '撤销操作失败');
    } finally {
      if (mountedRef.current) setBatchBusy(false);
    }
  };

  const handleDrawerArchiveChanged = (questionId: string, archived: boolean): void => {
    const archivedAt = archived ? new Date().toISOString() : null;
    setPage((current) =>
      current
        ? {
            ...current,
            items: current.items.map((item) =>
              item.question.id === questionId ? { ...item, archivedAt } : item
            )
          }
        : current
    );
    setUndoBatch({ ids: [questionId], archived });
    setRefreshTick((current) => current + 1);
  };

  const activeFilterCount =
    (sourceFilter !== 'all' ? 1 : 0) +
    (rootCauseFilter !== 'all' ? 1 : 0) +
    (archiveStatus !== 'active' ? 1 : 0);
  const renderFilterPopover = (menu: FilterMenu): ReactElement | null => {
    if (!menu) return null;
    if (menu === 'source') {
      return (
        <div
          className="practice-v2__popover"
          role="menu"
          data-testid="practice-v2-filter-menu-source"
        >
          {SOURCE_OPTIONS.map((option) => {
            const selected = sourceFilter === option.value;
            return (
              <button
                key={option.value}
                className="practice-v2__popover-item"
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => applySourceFilter(option.value)}
              >
                <span>{option.label}</span>
                {selected ? <CheckIcon size={12} /> : null}
              </button>
            );
          })}
        </div>
      );
    }
    if (menu === 'rootCause') {
      return (
        <div
          className="practice-v2__popover"
          role="menu"
          data-testid="practice-v2-filter-menu-root-cause"
        >
          <button
            className="practice-v2__popover-item"
            type="button"
            role="menuitemradio"
            aria-checked={rootCauseFilter === 'all'}
            onClick={() => applyRootCauseFilter('all')}
          >
            <span>全部错因</span>
            {rootCauseFilter === 'all' ? <CheckIcon size={12} /> : null}
          </button>
          {ROOT_CAUSES_V2.map((cause) => {
            const selected = rootCauseFilter === cause;
            return (
              <button
                key={cause}
                className="practice-v2__popover-item"
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => applyRootCauseFilter(cause)}
              >
                <span>{ROOT_CAUSE_LABELS_V2[cause]}</span>
                {selected ? <CheckIcon size={12} /> : null}
              </button>
            );
          })}
        </div>
      );
    }
    if (menu === 'status') {
      return (
        <div
          className="practice-v2__popover"
          role="menu"
          data-testid="practice-v2-filter-menu-status"
        >
          {STATUS_OPTIONS.map((option) => {
            const selected = archiveStatus === option.value;
            return (
              <button
                key={option.value}
                className="practice-v2__popover-item practice-v2__popover-item--stacked"
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => applyArchiveStatus(option.value)}
              >
                <span className="practice-v2__popover-row">
                  <span>{option.label}</span>
                  {selected ? <CheckIcon size={12} /> : null}
                </span>
                <span className="practice-v2__popover-desc">{option.description}</span>
              </button>
            );
          })}
        </div>
      );
    }
    return (
      <div className="practice-v2__popover" role="menu" data-testid="practice-v2-filter-menu-sort">
        {SORT_OPTIONS.map((option) => {
          const selected = sort === option.value;
          return (
            <button
              key={option.value}
              className="practice-v2__popover-item"
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              onClick={() => applySort(option.value)}
            >
              <span>{option.label}</span>
              {selected ? <CheckIcon size={12} /> : null}
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <section
      className="practice-v2__library"
      data-testid={PRACTICE_V2_TEST_IDS.library}
      aria-label="错题库"
    >
      <div className="practice-v2__library-scroll">
        <div className="practice-v2__library-sheet">
          <div className="practice-v2__library-toolbar" data-testid="practice-v2-library-toolbar">
            {selectedIds.length > 0 ? (
              <div className="practice-v2__batchbar" data-testid="practice-v2-batch-bar">
                <span className="practice-v2__batch-count">已选 {selectedIds.length} 题</span>
                <button
                  className="practice-v2__btn practice-v2__btn--primary practice-v2__btn--small"
                  type="button"
                  onClick={() => void startSelectedPractice()}
                  disabled={activeSelectedItems.length === 0 || batchBusy}
                  data-testid="practice-v2-batch-start"
                >
                  立即开练
                </button>
                <button
                  className="practice-v2__btn practice-v2__btn--small"
                  type="button"
                  onClick={requestExportSelected}
                  disabled={batchBusy}
                  data-testid="practice-v2-batch-export"
                >
                  导出练习纸
                </button>
                <button
                  className="practice-v2__btn practice-v2__btn--small"
                  type="button"
                  onClick={() => void archiveSelected()}
                  disabled={batchBusy}
                  title="从新版移除，原版仍可见"
                  data-testid="practice-v2-batch-archive"
                >
                  {allSelectedArchived ? '恢复' : '归档'}
                </button>
                <span className="practice-v2__batch-hint">（从新版移除，原版仍可见）</span>
                <span className="practice-v2__batch-spacer" />
                <button
                  className="practice-v2__icon-btn"
                  type="button"
                  aria-label="取消选择"
                  onClick={() => setSelectedIds([])}
                  data-testid="practice-v2-batch-clear"
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            ) : (
              <>
                <div className="practice-v2__search">
                  <SearchIcon size={14} />
                  <input
                    ref={searchRef}
                    className="practice-v2__search-input"
                    type="search"
                    value={searchInput}
                    onChange={(event) => applySearch(event.target.value)}
                    placeholder="搜索题干、学科或章节…"
                    aria-label="搜索错题库"
                    data-testid="practice-v2-search"
                  />
                  {searchInput ? (
                    <button
                      className="practice-v2__search-clear"
                      type="button"
                      aria-label="清除搜索"
                      onClick={() => applySearch('')}
                    >
                      <CloseIcon size={12} />
                    </button>
                  ) : (
                    <kbd className="practice-v2__kbd">/</kbd>
                  )}
                </div>

                <div className="practice-v2__filters" data-practice-filter-menu>
                  <div className="practice-v2__filter">
                    <button
                      className="practice-v2__filter-btn"
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'source'}
                      data-active={sourceFilter !== 'all'}
                      onClick={() => setOpenMenu(openMenu === 'source' ? null : 'source')}
                      data-testid="practice-v2-filter-source"
                    >
                      来源
                    </button>
                    {openMenu === 'source' ? renderFilterPopover('source') : null}
                  </div>
                  <div className="practice-v2__filter">
                    <button
                      className="practice-v2__filter-btn"
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'rootCause'}
                      data-active={rootCauseFilter !== 'all'}
                      onClick={() => setOpenMenu(openMenu === 'rootCause' ? null : 'rootCause')}
                      data-testid="practice-v2-filter-root-cause"
                    >
                      错因
                    </button>
                    {openMenu === 'rootCause' ? renderFilterPopover('rootCause') : null}
                  </div>
                  <div className="practice-v2__filter">
                    <button
                      className="practice-v2__filter-btn"
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'status'}
                      data-active={archiveStatus !== 'active'}
                      onClick={() => setOpenMenu(openMenu === 'status' ? null : 'status')}
                      data-testid="practice-v2-filter-status"
                    >
                      状态
                    </button>
                    {openMenu === 'status' ? renderFilterPopover('status') : null}
                  </div>
                  <div className="practice-v2__filter">
                    <button
                      className="practice-v2__filter-btn"
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === 'sort'}
                      onClick={() => setOpenMenu(openMenu === 'sort' ? null : 'sort')}
                      data-testid="practice-v2-filter-sort"
                    >
                      排序
                    </button>
                    {openMenu === 'sort' ? renderFilterPopover('sort') : null}
                  </div>
                </div>

                <span className="practice-v2__toolbar-meta">
                  {loading ? '载入中…' : `共 ${page?.total ?? 0} 题`}
                </span>
              </>
            )}
          </div>

          <div
            ref={listRef}
            className="practice-v2__library-list"
            role="listbox"
            aria-label="错题库列表"
            aria-activedescendant={cursorId ? `practice-v2-row-${cursorId}` : undefined}
            tabIndex={0}
            data-testid="practice-v2-library-list"
          >
            {loading && !page ? <div className="practice-v2__empty">正在载入错题库…</div> : null}
            {listError && !loading && !page ? (
              <div className="practice-v2__empty" role="alert">
                <div>{listError}</div>
                <button
                  className="practice-v2__btn"
                  type="button"
                  onClick={() => setRefreshTick((current) => current + 1)}
                >
                  重新载入
                </button>
              </div>
            ) : null}
            {listError && page && !loading ? (
              <div className="practice-v2__inline-status" role="alert">
                <span>{listError}</span>
                <button
                  className="practice-v2__btn practice-v2__btn--small"
                  type="button"
                  onClick={() => setRefreshTick((current) => current + 1)}
                >
                  重新载入
                </button>
              </div>
            ) : null}
            {!listError && page && items.length === 0 && !loading ? (
              <div className="practice-v2__empty">
                <div>
                  {activeFilterCount > 0 || searchInput
                    ? '没有符合条件的题目'
                    : archiveStatus === 'archived'
                      ? '归档区为空'
                      : '错题库还是空的'}
                </div>
                <div className="practice-v2__empty-actions">
                  {activeFilterCount > 0 || searchInput ? (
                    <button className="practice-v2__btn" type="button" onClick={resetFilters}>
                      重置筛选
                    </button>
                  ) : null}
                  {onRequestCapture ? (
                    <button
                      className="practice-v2__btn practice-v2__btn--primary"
                      type="button"
                      onClick={onRequestCapture}
                    >
                      录入错题
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {items.map((item) => {
              const id = item.question.id;
              const cursor = id === cursorId;
              const selected = selectedIds.includes(id);
              const status = statusLabel(item);
              return (
                <div
                  key={id}
                  id={`practice-v2-row-${id}`}
                  ref={(node) => {
                    if (node) rowRefs.current.set(id, node);
                    else rowRefs.current.delete(id);
                  }}
                  className={`practice-v2__row${cursor ? ' is-cursor' : ''}${selected ? ' is-selected' : ''}`}
                  role="option"
                  aria-selected={cursor}
                  data-question-id={id}
                  data-focus-key={`row:${id}`}
                  onClick={() => handleRowClick(id)}
                >
                  <input
                    className="practice-v2__row-check"
                    type="checkbox"
                    checked={selected}
                    onChange={() => toggleSelected(id)}
                    onClick={(event) => event.stopPropagation()}
                    aria-label={`选择题目：${item.question.stem.slice(0, 28)}`}
                    data-testid={`practice-v2-row-check-${id}`}
                  />
                  <div className="practice-v2__row-main">
                    <div className="practice-v2__row-stem">{item.question.stem}</div>
                    <div className="practice-v2__row-source">
                      {formatPracticeSourceFootnote(item.evidence)}
                    </div>
                  </div>
                  <div className="practice-v2__row-side">
                    <span className="practice-v2__row-status" data-tone={status.tone}>
                      {status.label}
                    </span>
                  </div>
                </div>
              );
            })}
            {loading && page ? (
              <div className="practice-v2__inline-status">正在刷新错题库…</div>
            ) : null}
          </div>
        </div>
      </div>

      {undoBatch ? (
        <div className="practice-v2__undo-pill" role="status">
          <span>
            {undoBatch.archived
              ? `已归档 ${undoBatch.ids.length} 题`
              : `已恢复 ${undoBatch.ids.length} 题`}
          </span>
          <button
            className="practice-v2__btn practice-v2__btn--small"
            type="button"
            onClick={() => void undoBatchArchive()}
            disabled={batchBusy}
            data-testid="practice-v2-undo-batch"
          >
            撤销
          </button>
          <button
            className="practice-v2__icon-btn"
            type="button"
            aria-label="关闭提示"
            onClick={() => setUndoBatch(null)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      ) : null}

      <QuestionDetailDrawer
        client={client}
        open={drawerOpen}
        detail={detail}
        loading={detailLoading}
        error={detailError}
        returnFocusKey={drawerQuestionId ? `row:${drawerQuestionId}` : null}
        onClose={closeDrawer}
        onRefresh={async () => {
          const id = drawerIdRef.current;
          if (id) await openDetailFor(id, true);
        }}
        onEditingChange={setDrawerEditing}
        onArchiveChanged={handleDrawerArchiveChanged}
        onOpenFocus={onOpenFocus}
        onOpenEvidence={onOpenEvidence}
        onToast={onToast}
      />
    </section>
  );
});
