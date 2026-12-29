import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type RefObject
} from 'react';
import { registerTopModal } from '../../ui/topModalStack';
import {
  QUESTION_TYPE_LABELS_V3,
  WEAK_DIAGNOSIS_MIN_QUESTIONS,
  WEAK_DIAGNOSIS_MIN_SAMPLES,
  formatShortDate,
  verdictLabel,
  type BlackboardBatchV3,
  type PracticeAnalyticsV3,
  type PracticeV3Page,
  type PracticeV3ToastHandler,
  type QuestionListItemV3,
  type QuestionTypeV3,
  type StudySetV3,
  type TagV3
} from './types';
import { TagChip } from './PracticeV3ArenaView';
import {
  PracticeV3AlertIcon,
  PracticeV3BankIcon,
  PracticeV3CheckIcon,
  PracticeV3CloseIcon,
  PracticeV3PlayIcon,
  PracticeV3PinIcon,
  PracticeV3SearchIcon,
  PracticeV3TargetIcon,
  PracticeV3TrendIcon
} from './icons';

/* -------------------------------------------------------------------------- */
/* Bank filter state & sample-protected diagnosis logic                       */
/* -------------------------------------------------------------------------- */

export interface BankFilterState {
  q: string;
  subject?: string;
  type?: QuestionTypeV3;
  tagId?: string;
  mistakes: boolean;
  studySetId?: string;
  page: number;
  pageSize: number;
}

export const DEFAULT_BANK_FILTER: BankFilterState = {
  q: '',
  mistakes: false,
  page: 1,
  pageSize: 8
};

export interface WeakDiagnosisGate {
  unlocked: boolean;
  sampleCount: number;
  distinctQuestions: number;
  minSamples: number;
  minQuestions: number;
  remainingSamples: number;
  remainingQuestions: number;
}

/**
 * Weak diagnosis is only shown after enough evidence: at least 5 decided
 * attempts across at least 3 distinct questions. Small samples stay behind a
 * guard so a single unlucky attempt never labels a topic as "weak".
 */
export function evaluateWeakDiagnosis(analytics: PracticeAnalyticsV3 | null): WeakDiagnosisGate {
  const minSamples = analytics?.sampleThresholds.minJudgedAttempts ?? WEAK_DIAGNOSIS_MIN_SAMPLES;
  const minQuestions =
    analytics?.sampleThresholds.minDistinctQuestions ?? WEAK_DIAGNOSIS_MIN_QUESTIONS;
  const sampleCount = analytics?.overall.judgedAttempts ?? 0;
  const allGroups = analytics
    ? [
        ...analytics.weakDiagnostics,
        ...analytics.bySubject,
        ...analytics.byTopic,
        ...analytics.byTag
      ]
    : [];
  const subjectDistinct = analytics
    ? analytics.bySubject.reduce((sum, group) => sum + group.distinctQuestions, 0)
    : 0;
  const distinctQuestions =
    subjectDistinct > 0
      ? subjectDistinct
      : allGroups.reduce((max, group) => Math.max(max, group.distinctQuestions), 0);
  const remainingSamples = Math.max(0, minSamples - sampleCount);
  const remainingQuestions = Math.max(0, minQuestions - distinctQuestions);
  const unlocked = analytics !== null && remainingSamples === 0 && remainingQuestions === 0;
  return {
    unlocked,
    sampleCount,
    distinctQuestions,
    minSamples,
    minQuestions,
    remainingSamples,
    remainingQuestions
  };
}

export function formatPercentValue(value: number | null): string {
  if (value === null || Number.isNaN(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export interface WeakDiagnosisDrawerProps {
  open: boolean;
  analytics: PracticeAnalyticsV3 | null;
  onClose: () => void;
  /** The 「薄弱诊断」 trigger; focus returns here after Esc / close. */
  triggerRef?: RefObject<HTMLElement | null>;
}

const WEAK_KIND_LABELS: Readonly<Record<'tag' | 'subject' | 'topic', string>> = {
  tag: '标签',
  subject: '科目',
  topic: '考点'
};

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function WeakDiagnosisDrawer({
  open,
  analytics,
  onClose,
  triggerRef
}: WeakDiagnosisDrawerProps): ReactElement | null {
  const overlayRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const triggerRefRef = useRef(triggerRef);
  triggerRefRef.current = triggerRef;

  // Reuses the app-wide top-modal stack: Esc closes, Tab stays inside the
  // drawer, the close button receives focus on open, and focus returns to the
  // 「薄弱诊断」 trigger after close (Astra B08).
  useIsoLayoutEffect(() => {
    if (!open) return undefined;
    return registerTopModal({
      id: 'pv3-weak-diagnosis',
      container: drawerRef.current,
      layer: overlayRef.current,
      initialFocus: closeButtonRef.current,
      trigger: triggerRefRef.current?.current ?? null,
      onClose: () => onCloseRef.current()
    });
  }, [open]);

  if (!open) return null;
  const gate = evaluateWeakDiagnosis(analytics);
  return (
    <div className="pv3-overlay" role="presentation" ref={overlayRef}>
      <button
        type="button"
        className="pv3-overlay__veil"
        aria-label="关闭薄弱诊断"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className="pv3-drawer pv3-diagnosis-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="薄弱诊断"
        data-testid="pv3-weak-diagnosis"
        data-unlocked={gate.unlocked ? 'true' : 'false'}
      >
        <header className="pv3-drawer__head">
          <div>
            <p className="pv3-kicker">样本量保护</p>
            <h2 className="pv3-drawer__title">薄弱诊断</h2>
          </div>
          <button
            type="button"
            ref={closeButtonRef}
            className="pv3-icon-btn"
            aria-label="关闭薄弱诊断"
            data-testid="pv3-weak-diagnosis-close"
            onClick={onClose}
          >
            <PracticeV3CloseIcon />
          </button>
        </header>
        <div className="pv3-drawer__body">
          {!gate.unlocked || !analytics ? (
            <section className="pv3-sample-guard" aria-label="样本保护提示">
              <div className="pv3-sample-guard__icon">
                <PracticeV3AlertIcon size={20} />
              </div>
              <h3>样本还不够，先不急着下结论</h3>
              <p className="pv3-muted">
                薄弱诊断只在至少完成 {gate.minSamples} 次作答、覆盖 {gate.minQuestions}{' '}
                道不同题目后展示，避免被少量样本带偏。
              </p>
              <div className="pv3-sample-progress">
                <div className="pv3-sample-progress__row">
                  <span>已完成作答</span>
                  <strong className="pv3-num">
                    {gate.sampleCount} / {gate.minSamples}
                  </strong>
                </div>
                <div className="pv3-sample-progress__bar" aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.min(100, (gate.sampleCount / gate.minSamples) * 100)}%`
                    }}
                  />
                </div>
                <div className="pv3-sample-progress__row">
                  <span>覆盖不同题目</span>
                  <strong className="pv3-num">
                    {gate.distinctQuestions} / {gate.minQuestions}
                  </strong>
                </div>
                <div className="pv3-sample-progress__bar" aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.min(100, (gate.distinctQuestions / gate.minQuestions) * 100)}%`
                    }}
                  />
                </div>
              </div>
              <p className="pv3-sample-guard__hint">
                {gate.remainingSamples > 0
                  ? `再完成 ${gate.remainingSamples} 次作答`
                  : '作答次数已达标'}
                {gate.remainingQuestions > 0
                  ? `、再覆盖 ${gate.remainingQuestions} 道题`
                  : '、题目覆盖已达标'}{' '}
                后即可查看。
              </p>
            </section>
          ) : (
            <>
              <section className="pv3-diagnosis-overview" aria-label="诊断概览">
                <div className="pv3-diagnosis-metric">
                  <span className="pv3-field__label">准确率</span>
                  <strong className="pv3-num">
                    {formatPercentValue(
                      analytics.overall.judgedAttempts > 0
                        ? analytics.overall.correct / analytics.overall.judgedAttempts
                        : null
                    )}
                  </strong>
                </div>
                <div className="pv3-diagnosis-metric">
                  <span className="pv3-field__label">已判定次数</span>
                  <strong className="pv3-num">{analytics.overall.judgedAttempts}</strong>
                </div>
                <div className="pv3-diagnosis-metric">
                  <span className="pv3-field__label">覆盖题目</span>
                  <strong className="pv3-num">{gate.distinctQuestions}</strong>
                </div>
                <div className="pv3-diagnosis-metric">
                  <span className="pv3-field__label">错题次数</span>
                  <strong className="pv3-num">{analytics.overall.failed}</strong>
                </div>
              </section>

              <section aria-label="薄弱项列表">
                <h3 className="pv3-section-title">
                  <PracticeV3TrendIcon size={15} /> 优先补强
                </h3>
                {analytics.weakDiagnostics.length > 0 ? (
                  <ul className="pv3-weak-list">
                    {analytics.weakDiagnostics.map((row) => (
                      <li
                        key={`${row.dimension}-${row.key}`}
                        className="pv3-weak-row"
                        data-kind={row.dimension}
                      >
                        <div className="pv3-weak-row__head">
                          <span className="pv3-weak-row__kind">
                            {WEAK_KIND_LABELS[row.dimension]}
                          </span>
                          <span className="pv3-weak-row__label">{row.label}</span>
                          <span className="pv3-muted pv3-num">
                            错 {row.failed} / {row.judgedAttempts}
                          </span>
                        </div>
                        <div className="pv3-weak-row__bar" aria-hidden="true">
                          <span
                            style={{
                              width: `${Math.round((1 - (row.failureRate ?? 0)) * 100)}%`
                            }}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="pv3-empty-line">目前还没有明显薄弱项，继续保持。</p>
                )}
              </section>

              <p className="pv3-drawer__hint">
                诊断基于已判定作答（{analytics.overall.judgedAttempts} 次 / {gate.distinctQuestions}{' '}
                题）；样本低于 {gate.minSamples} 次或 {gate.minQuestions} 题时不会展示。
              </p>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Bank view                                                                  */
/* -------------------------------------------------------------------------- */

export interface PinSelectedInput {
  questionIds: string[];
  batchId: string | null;
  newBatchTitle?: string;
}

export interface PracticeV3BankViewProps {
  page: PracticeV3Page<QuestionListItemV3> | null;
  tags: readonly TagV3[];
  studySets: readonly StudySetV3[];
  analytics: PracticeAnalyticsV3 | null;
  batches?: readonly BlackboardBatchV3[];
  filter: BankFilterState;
  subjects?: readonly string[];
  loading?: boolean;
  busy?: boolean;
  initialSelectedIds?: readonly string[];
  initialDiagnosisOpen?: boolean;
  onFilterChange: (patch: Partial<BankFilterState>) => void;
  onStartSelected: (questionIds: string[]) => void | Promise<void>;
  onStartStudySet: (studySetId: string) => void | Promise<void>;
  onPinSelected: (input: PinSelectedInput) => void | Promise<void>;
  /** Called when the diagnosis drawer opens so analytics can refresh on demand. */
  onDiagnosisOpen?: () => void;
  onToast?: PracticeV3ToastHandler;
}

const QUESTION_TYPE_FILTERS: ReadonlyArray<{ value: QuestionTypeV3 | 'all'; label: string }> = [
  { value: 'all', label: '全部题型' },
  { value: 'single', label: '单选' },
  { value: 'multi', label: '多选' },
  { value: 'fill', label: '填空' },
  { value: 'essay', label: '解答' }
];

export const BANK_SEARCH_DEBOUNCE_MS = 180;

/**
 * Debounces bank search commits so typing echoes immediately while IPC
 * `listQuestions` runs once after the user pauses (Astra C08).
 */
export class BankSearchDebouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly delayMs: number,
    private readonly commit: (query: string) => void
  ) {}

  schedule(query: string): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.commit(query);
    }, this.delayMs);
  }

  /** Commits right away (Enter / clear) and drops any pending debounce. */
  flush(query: string): void {
    this.cancel();
    this.commit(query);
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export interface BankSearchKeyEventLike {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

export function resolveBankSearchKeyIntent(
  event: BankSearchKeyEventLike,
  composing = false
): 'immediate' | 'ignore' | 'default' {
  if (event.key !== 'Enter') return 'default';
  const imeComposing =
    composing ||
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229;
  if (imeComposing) return 'ignore';
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return 'default';
  return 'immediate';
}

export function PracticeV3BankView(props: PracticeV3BankViewProps): ReactElement {
  const {
    page,
    tags,
    studySets,
    analytics,
    batches = [],
    filter,
    loading = false,
    busy = false,
    onFilterChange,
    onStartSelected,
    onStartStudySet,
    onPinSelected,
    onDiagnosisOpen
  } = props;
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    Array.from(new Set(props.initialSelectedIds ?? []))
  );
  const [diagnosisOpen, setDiagnosisOpen] = useState(props.initialDiagnosisOpen === true);
  const diagnosisTriggerRef = useRef<HTMLButtonElement>(null);
  const [searchDraft, setSearchDraft] = useState(filter.q);
  const searchDraftRef = useRef(filter.q);
  const lastFilterQRef = useRef(filter.q);
  const searchComposingRef = useRef(false);
  const onFilterChangeRef = useRef(onFilterChange);
  onFilterChangeRef.current = onFilterChange;
  const searchDebouncerRef = useRef<BankSearchDebouncer | null>(null);
  if (searchDebouncerRef.current === null) {
    searchDebouncerRef.current = new BankSearchDebouncer(BANK_SEARCH_DEBOUNCE_MS, (query) => {
      onFilterChangeRef.current({ q: query, page: 1 });
    });
  }
  useEffect(() => {
    return () => searchDebouncerRef.current?.cancel();
  }, []);
  useEffect(() => {
    if (lastFilterQRef.current === filter.q) return;
    lastFilterQRef.current = filter.q;
    if (searchDraftRef.current === filter.q) return;
    searchDebouncerRef.current?.cancel();
    searchDraftRef.current = filter.q;
    setSearchDraft(filter.q);
  }, [filter.q]);
  const activeBatches = useMemo(
    () => batches.filter((batch) => batch.status === 'active'),
    [batches]
  );
  const [batchChoice, setBatchChoice] = useState<string>(() => activeBatches[0]?.id ?? 'new');
  const batchTouchedRef = useRef(false);
  useEffect(() => {
    if (!batchTouchedRef.current && batchChoice === 'new' && activeBatches[0]) {
      setBatchChoice(activeBatches[0].id);
      return;
    }
    if (batchChoice !== 'new' && !activeBatches.some((batch) => batch.id === batchChoice)) {
      setBatchChoice(activeBatches[0]?.id ?? 'new');
    }
  }, [activeBatches, batchChoice]);
  const activeTags = useMemo(() => tags.filter((tag) => !tag.archived), [tags]);
  const items = page?.items ?? [];
  const subjects = useMemo(() => {
    if (props.subjects && props.subjects.length > 0) return [...props.subjects];
    const unique = new Set<string>();
    for (const item of items) unique.add(item.subject);
    if (filter.subject) unique.add(filter.subject);
    return Array.from(unique).sort((left, right) => left.localeCompare(right));
  }, [props.subjects, items, filter.subject]);

  const total = page?.total ?? 0;
  const pageNumber = page?.page ?? filter.page;
  const pageSize = page?.pageSize ?? filter.pageSize;
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  const allPageSelected = items.length > 0 && items.every((item) => selectedIds.includes(item.id));

  const toggleSelection = (questionId: string): void => {
    setSelectedIds((previous) =>
      previous.includes(questionId)
        ? previous.filter((id) => id !== questionId)
        : [...previous, questionId]
    );
  };

  const toggleSelectPage = (): void => {
    if (allPageSelected) {
      setSelectedIds((previous) => previous.filter((id) => !items.some((item) => item.id === id)));
      return;
    }
    setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const item of items) next.add(item.id);
      return Array.from(next);
    });
  };

  const handlePin = (): void => {
    if (selectedIds.length === 0 || busy) return;
    const targetBatchId = batchChoice === 'new' ? null : batchChoice;
    void onPinSelected({
      questionIds: selectedIds,
      batchId: targetBatchId,
      newBatchTitle: targetBatchId === null ? '我的易混对照' : undefined
    });
  };

  const clearFilters = (): void => {
    searchDebouncerRef.current?.cancel();
    searchDraftRef.current = '';
    setSearchDraft('');
    onFilterChange({
      q: '',
      subject: undefined,
      type: undefined,
      tagId: undefined,
      mistakes: false,
      studySetId: undefined,
      page: 1
    });
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const value = event.target.value;
    searchDraftRef.current = value;
    setSearchDraft(value);
    const native = event.nativeEvent as Event & { isComposing?: boolean; keyCode?: number };
    if (searchComposingRef.current || native.isComposing === true) return;
    searchDebouncerRef.current?.schedule(value);
  };

  const handleSearchCompositionStart = (): void => {
    searchComposingRef.current = true;
    searchDebouncerRef.current?.cancel();
  };

  const handleSearchCompositionEnd = (event: CompositionEvent<HTMLInputElement>): void => {
    searchComposingRef.current = false;
    const value = event.currentTarget.value;
    searchDraftRef.current = value;
    setSearchDraft(value);
    searchDebouncerRef.current?.schedule(value);
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    const intent = resolveBankSearchKeyIntent(event, searchComposingRef.current);
    if (intent === 'ignore') {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (intent !== 'immediate') return;
    event.preventDefault();
    const value = event.currentTarget.value;
    searchDraftRef.current = value;
    setSearchDraft(value);
    searchDebouncerRef.current?.flush(value);
  };

  const clearSearch = (): void => {
    searchDebouncerRef.current?.cancel();
    searchDraftRef.current = '';
    setSearchDraft('');
    onFilterChangeRef.current({ q: '', page: 1 });
  };

  const hasActiveFilter =
    Boolean(filter.q.trim()) ||
    Boolean(filter.subject) ||
    Boolean(filter.type) ||
    filter.tagId !== undefined ||
    filter.mistakes ||
    filter.studySetId !== undefined;

  return (
    <div className="pv3-bank" data-testid="pv3-bank">
      <header className="pv3-bank__header">
        <div>
          <p className="pv3-kicker">题库与专题</p>
          <h1 className="pv3-bank__title">按标签与错题视角找题，批量开刷</h1>
        </div>
        <div className="pv3-bank__header-actions">
          <div className="pv3-search">
            <PracticeV3SearchIcon size={15} />
            <input
              className="pv3-search__input"
              value={searchDraft}
              aria-label="搜索题目"
              placeholder="搜索题干、考点或解析…"
              enterKeyHint="search"
              onChange={handleSearchChange}
              onCompositionStart={handleSearchCompositionStart}
              onCompositionEnd={handleSearchCompositionEnd}
              onKeyDown={handleSearchKeyDown}
            />
            {searchDraft ? (
              <button
                type="button"
                className="pv3-icon-btn pv3-icon-btn--small"
                aria-label="清空搜索"
                onClick={clearSearch}
              >
                <PracticeV3CloseIcon size={13} />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            ref={diagnosisTriggerRef}
            className="pv3-btn pv3-btn--diagnosis"
            aria-haspopup="dialog"
            aria-expanded={diagnosisOpen}
            onClick={() => {
              onDiagnosisOpen?.();
              setDiagnosisOpen(true);
            }}
          >
            <PracticeV3TargetIcon />
            薄弱诊断
          </button>
        </div>
      </header>

      <div className="pv3-bank__body">
        <aside className="pv3-bank__filters" aria-label="题库筛选">
          <section className="pv3-filter-section" aria-label="视角">
            <h2 className="pv3-filter-section__title">视角</h2>
            <div className="pv3-filter-stack">
              <button
                type="button"
                className={`pv3-filter-option${!filter.mistakes ? ' is-active' : ''}`}
                aria-pressed={!filter.mistakes}
                onClick={() => onFilterChange({ mistakes: false, page: 1 })}
              >
                全部题目
              </button>
              <button
                type="button"
                className={`pv3-filter-option${filter.mistakes ? ' is-active' : ''}`}
                aria-pressed={filter.mistakes}
                onClick={() => onFilterChange({ mistakes: true, page: 1 })}
              >
                <PracticeV3AlertIcon size={14} />
                错题视角
              </button>
            </div>
          </section>

          <section className="pv3-filter-section" aria-label="灵活标签筛选">
            <h2 className="pv3-filter-section__title">灵活标签</h2>
            <div className="pv3-filter-chips">
              <button
                type="button"
                className={`pv3-filter-chip${filter.tagId === undefined ? ' is-active' : ''}`}
                aria-pressed={filter.tagId === undefined}
                onClick={() => onFilterChange({ tagId: undefined, page: 1 })}
              >
                全部标签
              </button>
              {activeTags.map((tag) => (
                <TagChip
                  key={tag.id}
                  tag={tag}
                  interactive
                  selected={filter.tagId === tag.id}
                  onClick={() =>
                    onFilterChange({
                      tagId: filter.tagId === tag.id ? undefined : tag.id,
                      page: 1
                    })
                  }
                />
              ))}
            </div>
          </section>

          <section className="pv3-filter-section" aria-label="科目筛选">
            <h2 className="pv3-filter-section__title">科目</h2>
            <div className="pv3-filter-chips">
              <button
                type="button"
                className={`pv3-filter-chip${filter.subject === undefined ? ' is-active' : ''}`}
                aria-pressed={filter.subject === undefined}
                onClick={() => onFilterChange({ subject: undefined, page: 1 })}
              >
                全部科目
              </button>
              {subjects.map((subject) => (
                <button
                  key={subject}
                  type="button"
                  className={`pv3-filter-chip${filter.subject === subject ? ' is-active' : ''}`}
                  aria-pressed={filter.subject === subject}
                  onClick={() =>
                    onFilterChange({
                      subject: filter.subject === subject ? undefined : subject,
                      page: 1
                    })
                  }
                >
                  {subject}
                </button>
              ))}
            </div>
          </section>

          <section className="pv3-filter-section" aria-label="题型筛选">
            <h2 className="pv3-filter-section__title">题型</h2>
            <div className="pv3-filter-chips">
              {QUESTION_TYPE_FILTERS.map((option) => {
                const active =
                  option.value === 'all' ? filter.type === undefined : filter.type === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`pv3-filter-chip${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() =>
                      onFilterChange({
                        type: option.value === 'all' ? undefined : option.value,
                        page: 1
                      })
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </section>

          <section className="pv3-filter-section" aria-label="专题">
            <h2 className="pv3-filter-section__title">专题</h2>
            {studySets.length === 0 ? (
              <p className="pv3-empty-line">暂无专题</p>
            ) : (
              <ul className="pv3-set-list">
                {studySets
                  .filter((set) => !set.archived)
                  .map((set) => {
                    const active = filter.studySetId === set.id;
                    return (
                      <li key={set.id} className={`pv3-set-row${active ? ' is-active' : ''}`}>
                        <button
                          type="button"
                          className="pv3-set-row__filter"
                          aria-pressed={active}
                          onClick={() =>
                            onFilterChange({
                              studySetId: active ? undefined : set.id,
                              page: 1
                            })
                          }
                        >
                          <span className="pv3-set-row__title">{set.title}</span>
                          <span className="pv3-muted pv3-set-row__meta">
                            {set.description || `${set.memberCount} 题`}
                          </span>
                          <span className="pv3-count pv3-num">{set.memberCount}</span>
                        </button>
                        <button
                          type="button"
                          className="pv3-btn pv3-btn--small pv3-set-row__start"
                          disabled={busy}
                          onClick={() => void onStartStudySet(set.id)}
                        >
                          <PracticeV3PlayIcon size={12} />
                          开刷
                        </button>
                      </li>
                    );
                  })}
              </ul>
            )}
          </section>

          {hasActiveFilter ? (
            <button type="button" className="pv3-link-btn" onClick={clearFilters}>
              清除全部筛选
            </button>
          ) : null}
        </aside>

        <main className="pv3-bank__main">
          <div className="pv3-bank__selection-bar" aria-label="批量操作">
            <div className="pv3-bank__selection-info">
              <strong className="pv3-num">已选 {selectedIds.length} 题</strong>
              <button
                type="button"
                className="pv3-link-btn"
                disabled={items.length === 0}
                onClick={toggleSelectPage}
              >
                {allPageSelected ? '取消本页' : '全选本页'}
              </button>
              {selectedIds.length > 0 ? (
                <button type="button" className="pv3-link-btn" onClick={() => setSelectedIds([])}>
                  清空
                </button>
              ) : null}
            </div>
            <div className="pv3-bank__selection-actions">
              <select
                className="pv3-select pv3-select--compact"
                aria-label="贴入黑板的目标批次"
                value={batchChoice}
                onChange={(event) => {
                  batchTouchedRef.current = true;
                  setBatchChoice(event.target.value);
                }}
              >
                {activeBatches.map((batch) => (
                  <option key={batch.id} value={batch.id}>
                    {batch.title}
                  </option>
                ))}
                <option value="new">新建批次：我的易混对照</option>
              </select>
              <button
                type="button"
                className="pv3-btn pv3-btn--pin"
                disabled={selectedIds.length === 0 || busy}
                onClick={handlePin}
              >
                <PracticeV3PinIcon />
                贴入黑板批次
              </button>
              <button
                type="button"
                className="pv3-btn pv3-btn--primary pv3-btn--start-selected"
                disabled={selectedIds.length === 0 || busy}
                onClick={() => void onStartSelected(selectedIds)}
              >
                <PracticeV3PlayIcon />
                开始练习（{selectedIds.length} 题）
              </button>
            </div>
          </div>

          {loading && !page ? (
            <p className="pv3-empty-line pv3-bank__loading">正在加载题库…</p>
          ) : items.length === 0 ? (
            <div className="pv3-island pv3-bank-empty">
              <PracticeV3BankIcon size={22} />
              <h2>没有符合条件的题目</h2>
              <p className="pv3-muted">试试切换标签或关闭错题视角，也可以让 Agent 补充新题。</p>
              {hasActiveFilter ? (
                <button type="button" className="pv3-btn" onClick={clearFilters}>
                  清除筛选
                </button>
              ) : null}
            </div>
          ) : (
            <ul className="pv3-bank-list" aria-label="题目列表">
              {items.map((item) => {
                const selected = selectedIds.includes(item.id);
                const itemTags = item.tags;
                const review = item.review;
                const wrongCount = review?.wrongCount ?? 0;
                return (
                  <li
                    key={item.id}
                    className={`pv3-bank-row${selected ? ' is-selected' : ''}`}
                    data-question-id={item.id}
                  >
                    <label className="pv3-bank-row__check">
                      <input
                        type="checkbox"
                        checked={selected}
                        aria-label={`选择题目：${item.stem.slice(0, 24)}`}
                        onChange={() => toggleSelection(item.id)}
                      />
                      <span className="pv3-bank-row__checkbox" aria-hidden="true">
                        {selected ? <PracticeV3CheckIcon size={12} /> : null}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="pv3-bank-row__main"
                      onClick={() =>
                        selectedIds.length
                          ? toggleSelection(item.id)
                          : void onStartSelected([item.id])
                      }
                    >
                      <span className="pv3-bank-row__top">
                        <span className="pv3-type-badge">{QUESTION_TYPE_LABELS_V3[item.type]}</span>
                        <span className="pv3-muted">
                          {item.subject}
                          {item.topic ? ` · ${item.topic}` : ''}
                        </span>
                        {wrongCount > 0 ? (
                          <span className="pv3-wrong-badge pv3-num">错 {wrongCount}</span>
                        ) : null}
                        {review?.lastResult ? (
                          <span className="pv3-muted">
                            最近：
                            {review.lastResult === 'manual'
                              ? '手动'
                              : verdictLabel(review.lastResult)}
                          </span>
                        ) : null}
                      </span>
                      <span className="pv3-bank-row__stem">{item.stem}</span>
                      <span className="pv3-bank-row__bottom">
                        {itemTags.length > 0 ? (
                          <span className="pv3-bank-row__tags">
                            {itemTags.slice(0, 3).map((tag) => (
                              <TagChip key={tag.id} tag={tag} />
                            ))}
                            {itemTags.length > 3 ? (
                              <span className="pv3-count">+{itemTags.length - 3}</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="pv3-muted">未打标签</span>
                        )}
                        <span className="pv3-bank-row__schedule">
                          {review ? `待复习 ${formatShortDate(review.dueAt)}` : '无排期'}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <footer className="pv3-bank__pagination" aria-label="分页">
            <span className="pv3-muted pv3-num">
              共 {total} 题 · 第 {pageNumber} / {totalPages} 页
            </span>
            <div className="pv3-bank__pagination-actions">
              <button
                type="button"
                className="pv3-btn pv3-btn--small"
                disabled={pageNumber <= 1 || loading}
                onClick={() => onFilterChange({ page: Math.max(1, pageNumber - 1) })}
              >
                上一页
              </button>
              <button
                type="button"
                className="pv3-btn pv3-btn--small"
                disabled={pageNumber >= totalPages || loading}
                onClick={() => onFilterChange({ page: Math.min(totalPages, pageNumber + 1) })}
              >
                下一页
              </button>
            </div>
          </footer>
        </main>
      </div>

      <WeakDiagnosisDrawer
        open={diagnosisOpen}
        analytics={analytics}
        onClose={() => setDiagnosisOpen(false)}
        triggerRef={diagnosisTriggerRef}
      />
    </div>
  );
}
