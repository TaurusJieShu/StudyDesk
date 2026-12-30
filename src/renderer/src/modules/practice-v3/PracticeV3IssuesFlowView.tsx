import {
  hasShortcutCommandModifier,
  matchesShortcutEvent
} from '../../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../../features/shortcuts/effectiveShortcuts';
import { PracticeV3Images, isPracticeV3LightboxOpen } from './PracticeV3Images';
import { desktopShortcutLabels } from '../../../../shared/shortcutLabels';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  ISSUE_STATUS_LABELS_V3,
  QUESTION_TYPE_LABELS_V3,
  excludedOptionCodes,
  formatElapsedSeconds,
  formatShortDate,
  optionBodyFromText,
  optionCodeAt,
  parseAnswerCodes,
  verdictLabel,
  type BlackboardBatchV3,
  type BlackboardCardV3,
  type IssueWithContextV3,
  type PracticeV3IssueStatus,
  type PracticeV3ToastHandler
} from './types';
import { TagChip } from './PracticeV3ArenaView';
import {
  PracticeV3CheckIcon,
  PracticeV3ChevronLeftIcon,
  PracticeV3ChevronRightIcon,
  PracticeV3ExcludeIcon,
  PracticeV3NoteIcon,
  PracticeV3PinIcon,
  PracticeV3QueueIcon,
  PracticeV3TargetIcon
} from './icons';

/* -------------------------------------------------------------------------- */
/* Pure queue and shortcut logic                                              */
/* -------------------------------------------------------------------------- */

export type IssueQueueGroupId = 'digest' | 'awaiting' | 'resolved';

export const ISSUE_QUEUE_GROUPS: ReadonlyArray<{ id: IssueQueueGroupId; label: string }> = [
  { id: 'digest', label: '待我消化' },
  { id: 'awaiting', label: '待解答' },
  { id: 'resolved', label: '已解决' }
];

export function issueQueueGroup(status: PracticeV3IssueStatus): IssueQueueGroupId {
  if (status === 'answered') return 'digest';
  if (status === 'resolved') return 'resolved';
  return 'awaiting';
}

export interface IssueQueueGroup {
  id: IssueQueueGroupId;
  label: string;
  issues: IssueWithContextV3[];
}

export interface IssueQueueLayout {
  groups: IssueQueueGroup[];
  ordered: IssueWithContextV3[];
}

/**
 * Queue order is the exact order rendered in the left rail: 待我消化 → 待解答 →
 * 已解决. J/K walks this flattened order so what you see is what you step.
 */
export function groupIssuesForQueue(issues: readonly IssueWithContextV3[]): IssueQueueLayout {
  const buckets: Record<IssueQueueGroupId, IssueWithContextV3[]> = {
    digest: [],
    awaiting: [],
    resolved: []
  };
  for (const issue of issues) {
    buckets[issueQueueGroup(issue.status)].push(issue);
  }
  const groups: IssueQueueGroup[] = ISSUE_QUEUE_GROUPS.map((meta) => ({
    id: meta.id,
    label: meta.label,
    issues: buckets[meta.id]
  }));
  return {
    groups,
    ordered: groups.flatMap((group) => group.issues)
  };
}

export type IssuesFlowShortcutIntent =
  { kind: 'next' } | { kind: 'previous' } | { kind: 'resolve' } | { kind: 'pin' } | null;

export interface IssuesFlowShortcutContext {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  composing?: boolean;
  editableTarget?: boolean;
  overlayOpen?: boolean;
}

export interface IssuesFlowShortcutOverrides {
  resolve?: string | null;
  pin?: string | null;
  previous?: string | null;
  next?: string | null;
}

export function resolveIssuesFlowShortcut(
  context: IssuesFlowShortcutContext,
  bindings?: IssuesFlowShortcutOverrides,
  platform?: string
): IssuesFlowShortcutIntent {
  if (context.composing || context.repeat || context.overlayOpen) return null;
  const isEditable = Boolean(context.editableTarget);
  const hit = (binding: string | null | undefined): boolean =>
    Boolean(
      binding &&
        matchesShortcutEvent(
          {
            key: context.key,
            metaKey: context.metaKey,
            ctrlKey: context.ctrlKey,
            altKey: context.altKey,
            shiftKey: context.shiftKey,
            repeat: context.repeat,
            isComposing: context.composing
          },
          binding,
          platform
        )
    );

  if (bindings) {
    if (isEditable) {
      // Command semantics inside inputs: pin / previous / next are explicitly "not in
      // text inputs"; resolve is an explicit command action allowed only when its
      // binding carries Mod/Ctrl/Meta (never a bare Enter or letter that edits text).
      if (hasShortcutCommandModifier(bindings.resolve) && hit(bindings.resolve)) {
        return { kind: 'resolve' };
      }
      return null;
    }
    if (hit(bindings.resolve)) return { kind: 'resolve' };
    if (hit(bindings.next)) return { kind: 'next' };
    if (hit(bindings.previous)) return { kind: 'previous' };
    if (hit(bindings.pin)) return { kind: 'pin' };
    return null;
  }

  if (context.key === 'Enter' && (context.metaKey || context.ctrlKey)) {
    if (isEditable) return null;
    return { kind: 'resolve' };
  }
  if (context.metaKey || context.ctrlKey || context.altKey) return null;
  if (isEditable || context.repeat) return null;
  const key = context.key.length === 1 ? context.key.toLowerCase() : context.key;
  if (key === 'j') return { kind: 'next' };
  if (key === 'k') return { kind: 'previous' };
  if (key === 'p') return { kind: 'pin' };
  return null;
}

export function stepIssueSelection(
  ordered: readonly IssueWithContextV3[],
  currentId: string | null,
  delta: number
): string | null {
  if (ordered.length === 0) return null;
  const currentIndex = ordered.findIndex((issue) => issue.id === currentId);
  if (currentIndex < 0) return ordered[0]?.id ?? null;
  const nextIndex = Math.min(ordered.length - 1, Math.max(0, currentIndex + delta));
  return ordered[nextIndex]?.id ?? null;
}

/**
 * After marking the current issue resolved, move to the next unresolved item
 * in queue order; if none remain, stay on the just-resolved issue.
 */
export function selectIssueAfterResolve(
  ordered: readonly IssueWithContextV3[],
  currentId: string | null
): string | null {
  if (ordered.length === 0) return null;
  const currentIndex = ordered.findIndex((issue) => issue.id === currentId);
  if (currentIndex < 0) return ordered[0]?.id ?? null;
  for (let offset = 1; offset < ordered.length; offset += 1) {
    const candidate = ordered[(currentIndex + offset) % ordered.length];
    if (candidate && candidate.id !== currentId && candidate.status !== 'resolved') {
      return candidate.id;
    }
  }
  return currentId;
}

export function issueSourceLabel(source: IssueWithContextV3['sourceKind']): string {
  if (source === 'auto_wrong') return '错题';
  if (source === 'user_note') return '批注';
  if (source === 'agent') return 'Agent';
  return '手动';
}

export function pinCompareNoteForIssue(issue: IssueWithContextV3): string {
  if (issue.quoteText.trim()) return issue.quoteText.trim();
  const context = issue.studyContext;
  const note = context.attempt?.notes.find((entry) => !entry.archived && entry.body.trim());
  return note?.body.trim() ?? '';
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(element.isContentEditable)
  );
}

/* -------------------------------------------------------------------------- */
/* View                                                                       */
/* -------------------------------------------------------------------------- */

export interface PinIssueToBlackboardInput {
  issueId: string;
  questionId: string;
  batchId: string | null;
  newBatchTitle?: string;
  compareNote?: string;
}

export function isIssuePinnedInBatch(
  issue: Pick<IssueWithContextV3, 'id' | 'questionId'> | null,
  batchId: string | null,
  cards: readonly Pick<BlackboardCardV3, 'batchId' | 'issueId' | 'questionId'>[],
  pinnedIds: Readonly<Record<string, boolean>> = {}
): boolean {
  if (!issue || !batchId) return false;
  if (pinnedIds[`${batchId}:${issue.id}`] === true) return true;
  if (pinnedIds[`${batchId}:q:${issue.questionId}`] === true) return true;
  return cards.some(
    (card) =>
      card.batchId === batchId &&
      (card.issueId === issue.id || card.questionId === issue.questionId)
  );
}

export interface PracticeV3IssuesFlowViewProps {
  issues: readonly IssueWithContextV3[];
  totalCount?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void | Promise<IssueWithContextV3[] | void>;
  batches?: readonly BlackboardBatchV3[];
  cards?: readonly BlackboardCardV3[];
  initialSelectedIssueId?: string | null;
  initialQueueCollapsed?: boolean;
  initialBatchId?: string | null;
  busy?: boolean;
  onResolveIssue: (issueId: string) => boolean | Promise<boolean>;
  onSelectedIssueChange?: (issueId: string | null) => void;
  onSelectedBatchChange?: (batchId: string | null) => void;
  onPinIssue: (input: PinIssueToBlackboardInput) => string | null | Promise<string | null>;
  onToast?: PracticeV3ToastHandler;
}

export function PracticeV3IssuesFlowView(props: PracticeV3IssuesFlowViewProps): ReactElement {
  const effectiveShortcuts = useEffectiveShortcuts();
  const {
    issues,
    totalCount,
    hasMore = false,
    loadingMore = false,
    onLoadMore,
    batches = [],
    cards = [],
    busy = false,
    onResolveIssue,
    onPinIssue,
    onToast
  } = props;
  const layout = useMemo(() => groupIssuesForQueue(issues), [issues]);
  const activeBatches = useMemo(
    () => batches.filter((batch) => batch.status === 'active'),
    [batches]
  );
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const preferred = props.initialSelectedIssueId;
    if (preferred !== undefined && preferred !== null) {
      if (layout.ordered.some((issue) => issue.id === preferred)) return preferred;
    }
    return layout.ordered[0]?.id ?? null;
  });
  const [queueCollapsed, setQueueCollapsed] = useState(props.initialQueueCollapsed === true);
  const [batchId, setBatchId] = useState<string | null>(() => {
    if (props.initialBatchId !== undefined) return props.initialBatchId;
    return activeBatches[0]?.id ?? null;
  });
  const [pinnedIds, setPinnedIds] = useState<Record<string, boolean>>({});
  const scrollRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (layout.ordered.length === 0) {
      setSelectedId(null);
      return;
    }
    setSelectedId((previous) => {
      if (previous !== null && layout.ordered.some((issue) => issue.id === previous)) {
        return previous;
      }
      return layout.ordered[0]?.id ?? null;
    });
  }, [layout]);

  const selected = useMemo(
    () => layout.ordered.find((issue) => issue.id === selectedId) ?? layout.ordered[0] ?? null,
    [layout, selectedId]
  );

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    props.onSelectedIssueChange?.(selected?.id ?? null);
    const rows = document.querySelectorAll<HTMLElement>('.pv3-flow-queue [data-issue-id]');
    Array.from(rows)
      .find((row) => row.dataset.issueId === selected?.id)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [selected?.id]);

  const selectedRef = useRef<IssueWithContextV3 | null>(selected);
  selectedRef.current = selected;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const batchIdRef = useRef(batchId);
  batchIdRef.current = batchId;
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  const pinnedIdsRef = useRef(pinnedIds);
  pinnedIdsRef.current = pinnedIds;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const loadingMoreRef = useRef(loadingMore);
  loadingMoreRef.current = loadingMore;
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const pinningRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const handleStep = useCallback((delta: number) => {
    const current = selectedRef.current;
    const ordered = layoutRef.current.ordered;
    const currentIndex = ordered.findIndex((issue) => issue.id === current?.id);
    if (
      delta > 0 &&
      currentIndex >= ordered.length - 1 &&
      hasMoreRef.current &&
      !loadingMoreRef.current &&
      onLoadMoreRef.current
    ) {
      void Promise.resolve(onLoadMoreRef.current()).then((appended) => {
        const firstNew = Array.isArray(appended) ? appended[0] : undefined;
        if (firstNew) setSelectedId(firstNew.id);
      });
      return;
    }
    const nextId = stepIssueSelection(ordered, current?.id ?? null, delta);
    if (nextId !== null) setSelectedId(nextId);
  }, []);

  const handlePin = useCallback(() => {
    const current = selectedRef.current;
    if (!current || busyRef.current || pinningRef.current) return;
    const targetBatchId = batchIdRef.current;
    if (isIssuePinnedInBatch(current, targetBatchId, cardsRef.current, pinnedIdsRef.current)) {
      onToast?.('info', '该题已贴入当前黑板批次');
      return;
    }
    pinningRef.current = true;
    const compareNote = pinCompareNoteForIssue(current);
    void Promise.resolve(
      onPinIssue({
        issueId: current.id,
        questionId: current.questionId,
        batchId: targetBatchId,
        newBatchTitle: targetBatchId === null ? '疑问心流 · 待消化' : undefined,
        ...(compareNote ? { compareNote } : {})
      })
    )
      .then((actualBatchId) => {
        if (!actualBatchId) return;
        batchIdRef.current = actualBatchId;
        setBatchId(actualBatchId);
        const nextPinned = {
          ...pinnedIdsRef.current,
          [`${actualBatchId}:${current.id}`]: true,
          [`${actualBatchId}:q:${current.questionId}`]: true
        };
        pinnedIdsRef.current = nextPinned;
        setPinnedIds(nextPinned);
        onToast?.('success', '已贴入心流黑板');
      })
      .catch(() => onToast?.('error', '贴入黑板失败，请重试'))
      .finally(() => {
        pinningRef.current = false;
      });
  }, [onPinIssue, onToast]);

  const handleResolve = useCallback(() => {
    const current = selectedRef.current;
    if (!current || busyRef.current) return;
    if (current.status === 'resolved') {
      handleStep(1);
      return;
    }
    const nextId = selectIssueAfterResolve(layoutRef.current.ordered, current.id);
    void Promise.resolve(onResolveIssue(current.id)).then((ok) => {
      if (ok && nextId !== null) setSelectedId(nextId);
    });
  }, [handleStep, onResolveIssue]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
      ) {
        return;
      }
      const intent = resolveIssuesFlowShortcut(
        {
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          repeat: event.repeat,
          composing: event.isComposing,
          editableTarget: isEditableElement(event.target),
          overlayOpen: isPracticeV3LightboxOpen()
        },
        {
          resolve: effectiveShortcuts['practice.resolveIssue'],
          pin: effectiveShortcuts['practice.pinToBlackboard'],
          previous: effectiveShortcuts['practice.previousItem'],
          next: effectiveShortcuts['practice.nextItem']
        }
      );
      if (!intent) return;
      event.preventDefault();
      if (intent.kind === 'next') handleStep(1);
      else if (intent.kind === 'previous') handleStep(-1);
      else if (intent.kind === 'resolve') handleResolve();
      else if (intent.kind === 'pin') handlePin();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleStep, handleResolve, handlePin, effectiveShortcuts]);

  const context = selected?.studyContext ?? null;
  const attempt = context?.attempt ?? null;
  const question = attempt?.snapshot ?? context?.question ?? null;
  const selectedCodes = parseAnswerCodes(attempt?.userAnswer ?? '');
  const correctCodes = parseAnswerCodes(question?.answer ?? '');
  const excludedCodes = excludedOptionCodes(attempt?.excludedOptions ?? []);
  const selectedTags = attempt?.tags ?? [];
  const notes = (attempt?.notes ?? []).filter((note) => !note.archived && note.body.trim());
  const replies = context?.replies ?? [];
  const answerText = question?.answer ?? attempt?.snapshot.answer ?? '';
  const analysisText = question?.analysis ?? attempt?.snapshot.analysis ?? '';
  const pinned = isIssuePinnedInBatch(selected, batchId, cards, pinnedIds);
  const displayTotal = totalCount !== undefined ? Math.max(totalCount, issues.length) : issues.length;

  return (
    <div
      className={`pv3-flow${queueCollapsed ? ' is-queue-collapsed' : ''}`}
      data-testid="pv3-issues-flow"
    >
      <aside
        className={`pv3-flow-queue${queueCollapsed ? ' is-collapsed' : ''}`}
        aria-label="疑问队列"
      >
        <header className="pv3-flow-queue__head">
          {!queueCollapsed ? (
            <div>
              <p className="pv3-kicker">极速直读</p>
              <h2 className="pv3-flow-queue__title">
                疑问心流{' '}
                {displayTotal > issues.length ? (
                  <span className="pv3-count pv3-num" aria-label={`已加载 ${issues.length} / ${displayTotal} 条`}>
                    {issues.length}/{displayTotal}
                  </span>
                ) : displayTotal > 0 ? (
                  <span className="pv3-count pv3-num" aria-label={`共 ${displayTotal} 条`}>
                    {displayTotal}
                  </span>
                ) : null}
              </h2>
            </div>
          ) : null}
          <button
            type="button"
            className="pv3-icon-btn"
            aria-label={queueCollapsed ? '展开疑问队列' : '折叠疑问队列'}
            aria-expanded={!queueCollapsed}
            title={queueCollapsed ? '展开队列' : '折叠队列'}
            onClick={() => setQueueCollapsed((previous) => !previous)}
          >
            {queueCollapsed ? <PracticeV3ChevronRightIcon /> : <PracticeV3ChevronLeftIcon />}
          </button>
        </header>

        <div className="pv3-flow-queue__body">
          {layout.ordered.length === 0 && !queueCollapsed ? (
            <p className="pv3-empty-line">暂无疑问。</p>
          ) : null}
          {layout.groups.map((group) => (
            <section key={group.id} className="pv3-queue-group" aria-label={group.label}>
              {queueCollapsed ? (
                <button
                  type="button"
                  className="pv3-queue-rail"
                  title={`${group.label}（${group.issues.length}）`}
                  aria-label={`${group.label}，${group.issues.length} 条`}
                  onClick={() => {
                    setQueueCollapsed(false);
                    const first = group.issues[0];
                    if (first) setSelectedId(first.id);
                  }}
                >
                  <span className="pv3-queue-rail__label">{group.label.slice(0, 1)}</span>
                  <span className="pv3-count pv3-num">{group.issues.length}</span>
                </button>
              ) : (
                <>
                  <header className="pv3-queue-group__head">
                    <span>{group.label}</span>
                    <span className="pv3-count pv3-num">{group.issues.length}</span>
                  </header>
                  <ul className="pv3-queue-list">
                    {group.issues.map((issue) => (
                      <li key={issue.id}>
                        <button
                          type="button"
                          className={`pv3-queue-item${
                            selected?.id === issue.id ? ' is-active' : ''
                          }`}
                          aria-current={selected?.id === issue.id ? 'true' : undefined}
                          data-issue-id={issue.id}
                          onClick={() => setSelectedId(issue.id)}
                        >
                          <span
                            className={`pv3-source-dot is-${issue.sourceKind}`}
                            aria-hidden="true"
                          />
                          <span className="pv3-queue-item__main">
                            <span className="pv3-queue-item__text">
                              {issue.questionText || `疑问 #${issue.id}`}
                            </span>
                            <span className="pv3-queue-item__meta">
                              {issueSourceLabel(issue.sourceKind)}
                              {issue.status === 'pending'
                                ? ' · 等待回复'
                                : issue.status === 'answered'
                                  ? ' · Agent 已回复'
                                  : ' · 已解决'}
                            </span>
                          </span>
                          {issue.studyContext.replies.length > 0 ? (
                            <span className="pv3-count pv3-num">
                              {issue.studyContext.replies.length}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                    {group.issues.length === 0 ? <li className="pv3-queue-empty">暂无</li> : null}
                  </ul>
                </>
              )}
            </section>
          ))}
          {hasMore && !queueCollapsed && onLoadMore ? (
            <div className="pv3-queue-more">
              <button
                type="button"
                className="pv3-btn pv3-btn--small"
                disabled={loadingMore || busy}
                onClick={() => void onLoadMore()}
              >
                {loadingMore ? '加载中…' : `加载更多（剩余 ${Math.max(0, displayTotal - issues.length)} 条）`}
              </button>
            </div>
          ) : null}
        </div>
      </aside>

      <section
        ref={scrollRef}
        className="pv3-flow-scroll"
        aria-label="当前疑问题"
        data-testid="pv3-issue-scroll"
      >
        {!selected || !question ? (
          <div className="pv3-island pv3-flow-empty">
            <PracticeV3QueueIcon size={22} />
            <h2>把卡住的题放进心流</h2>
            <p className="pv3-muted">
              做错的题和勾选「提交后进疑问心流」的批注会自动出现在这里，左侧队列按待我消化、待解答、已解决分组。
            </p>
          </div>
        ) : (
          <article
            className="pv3-island pv3-flow-card"
            data-testid="pv3-issue-focus"
            data-issue-id={selected.id}
          >
            <header className="pv3-flow-card__head">
              <div className="pv3-flow-card__badges">
                <span className={`pv3-status pv3-status--${selected.status}`}>
                  {ISSUE_STATUS_LABELS_V3[selected.status]}
                </span>
                <span className="pv3-meta-chip">{issueSourceLabel(selected.sourceKind)}</span>
                <span className="pv3-meta-chip">{QUESTION_TYPE_LABELS_V3[question.type]}</span>
                <span className="pv3-muted">
                  {question.subject}
                  {question.topic ? ` · ${question.topic}` : ''}
                  {selected.createdAt ? ` · ${formatShortDate(selected.createdAt)}` : ''}
                </span>
              </div>
              <div className="pv3-flow-card__actions">
                <select
                  className="pv3-select pv3-select--compact"
                  aria-label="目标黑板批次"
                  value={batchId ?? 'new'}
                  onChange={(event) => {
                    const next = event.target.value === 'new' ? null : event.target.value;
                    setBatchId(next);
                    props.onSelectedBatchChange?.(next);
                  }}
                >
                  {activeBatches.map((batch) => (
                    <option key={batch.id} value={batch.id}>
                      {batch.title}
                    </option>
                  ))}
                  <option value="new">新建批次：疑问心流</option>
                </select>
                <button
                  type="button"
                  className={`pv3-btn pv3-btn--pin${pinned ? ' is-done' : ''}`}
                  disabled={busy || pinned}
                  aria-disabled={busy || pinned}
                  onClick={handlePin}
                >
                  {pinned ? <PracticeV3CheckIcon /> : <PracticeV3PinIcon />}
                  {pinned ? '已贴入黑板' : '贴入黑板'}
                  <span className="pv3-kbd-hint">P</span>
                </button>
                <button
                  type="button"
                  className="pv3-btn pv3-btn--primary pv3-btn--resolve"
                  disabled={busy}
                  onClick={handleResolve}
                >
                  <PracticeV3CheckIcon />
                  已理解，下一条
                  <span className="pv3-kbd-hint">{desktopShortcutLabels().mod}↵</span>
                </button>
              </div>
            </header>

            <div className="pv3-flow-card__body">
              <div className="pv3-flow-card__main">
                <div className="pv3-flow-question">
                  <h1 className="pv3-question-stem">{question.stem}</h1>
                  <PracticeV3Images
                    images={question.images}
                    label="题目配图"
                    resetKey={selected.id}
                  />
                </div>

                {(question.type === 'single' || question.type === 'multi') && (
                  <ul className="pv3-flow-options" aria-label="选项对照">
                    {question.options.slice(0, 6).map((option, index) => {
                      const code = optionCodeAt(index);
                      const isCorrect = correctCodes.includes(code);
                      const isSelected = selectedCodes.includes(code);
                      const isExcluded = attempt?.excludedOptions.includes(index) ?? false;
                      const isWrongSelected = isSelected && !isCorrect;
                      return (
                        <li
                          key={code}
                          className={[
                            'pv3-flow-option',
                            isCorrect ? 'is-correct' : '',
                            isWrongSelected ? 'is-wrong' : '',
                            isSelected ? 'is-selected' : '',
                            isExcluded ? 'is-excluded' : ''
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          data-code={code}
                        >
                          <span className="pv3-option__code">{code}</span>
                          <span className="pv3-option__text">{optionBodyFromText(option)}</span>
                          <span className="pv3-flow-option__tags">
                            {isSelected ? <span className="pv3-mini-badge">我的作答</span> : null}
                            {isCorrect ? (
                              <span className="pv3-mini-badge is-correct">正确答案</span>
                            ) : null}
                            {isExcluded ? (
                              <span className="pv3-mini-badge is-excluded">
                                <PracticeV3ExcludeIcon size={11} />
                                已排除
                              </span>
                            ) : null}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {question.type !== 'single' && question.type !== 'multi' ? (
                  <div className="pv3-answer-compare">
                    <div className="pv3-answer-compare__col">
                      <span className="pv3-field__label">我的作答</span>
                      <p className="pv3-answer-compare__text">
                        {attempt?.userAnswer.trim() || '（空白）'}
                      </p>
                    </div>
                    <div className="pv3-answer-compare__col pv3-answer-compare__col--correct">
                      <span className="pv3-field__label">正确答案</span>
                      <p className="pv3-answer-compare__text">{answerText}</p>
                    </div>
                  </div>
                ) : null}

                <PracticeV3Images
                  images={attempt?.answerImages ?? []}
                  label="手写图"
                  resetKey={selected.id}
                />

                <section className="pv3-flow-signals" aria-label="我的作答信号">
                  <div className="pv3-flow-signal">
                    <span className="pv3-field__label">我的作答</span>
                    <strong>
                      {question.type === 'single' || question.type === 'multi'
                        ? selectedCodes.length > 0
                          ? selectedCodes.join('、')
                          : '（空白）'
                        : attempt?.userAnswer.trim() || '（空白）'}
                    </strong>
                  </div>
                  <div className="pv3-flow-signal">
                    <span className="pv3-field__label">已排除</span>
                    <strong>{excludedCodes.length > 0 ? excludedCodes.join('、') : '无'}</strong>
                  </div>
                  <div className="pv3-flow-signal">
                    <span className="pv3-field__label">前台用时</span>
                    <strong className="pv3-num">
                      {formatElapsedSeconds(attempt?.activeSeconds ?? 0)}
                    </strong>
                  </div>
                  <div className="pv3-flow-signal">
                    <span className="pv3-field__label">判定</span>
                    <strong>{verdictLabel(attempt?.effectiveVerdict ?? null)}</strong>
                  </div>
                </section>
              </div>

              <aside className="pv3-flow-card__side" aria-label="答案与回复">
                {selectedTags.length > 0 || notes.length > 0 || selected.quoteText.trim() ? (
                  <section className="pv3-flow-mine" aria-label="我的标签与批注">
                    {selectedTags.length > 0 ? (
                      <div className="pv3-flow-mine__row">
                        <span className="pv3-field__label">我的标签</span>
                        <div className="pv3-tagbar pv3-tagbar--wrap">
                          {selectedTags.map((tag) => (
                            <TagChip key={tag.id} tag={tag} />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {selected.quoteText.trim() ? (
                      <div className="pv3-flow-quote">
                        <span className="pv3-field__label">引用</span>
                        <p>{selected.quoteText}</p>
                      </div>
                    ) : null}
                    {notes.length > 0 ? (
                      <div className="pv3-flow-mine__row">
                        <span className="pv3-field__label">我的批注</span>
                        <ul className="pv3-flow-notes">
                          {notes.map((note) => (
                            <li key={note.id}>{note.body}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </section>
                ) : null}

                <section
                  className="pv3-flow-answer"
                  aria-label="正确答案与解析"
                  data-expanded="true"
                >
                  <header className="pv3-flow-section-head">
                    <PracticeV3TargetIcon />
                    <h2>正确答案与解析</h2>
                    <span className="pv3-muted">始终展开</span>
                  </header>
                  <div className="pv3-flow-answer__body">
                    <div className="pv3-flow-answer__key">
                      <span className="pv3-field__label">正确答案</span>
                      <strong>
                        {question.type === 'single' || question.type === 'multi'
                          ? correctCodes.length > 0
                            ? correctCodes.join('、')
                            : answerText
                          : answerText}
                      </strong>
                    </div>
                    <div className="pv3-flow-answer__analysis">
                      <span className="pv3-field__label">解析</span>
                      <p>{analysisText || '暂无解析，可把这道题贴入黑板等待 Agent 补充。'}</p>
                    </div>
                  </div>
                </section>

                <section className="pv3-flow-replies" aria-label="Agent 回复">
                  <header className="pv3-flow-section-head">
                    <PracticeV3NoteIcon />
                    <h2>Agent 回复</h2>
                    <span className="pv3-count pv3-num">{replies.length}</span>
                  </header>
                  {replies.length > 0 ? (
                    <ul className="pv3-reply-list">
                      {replies.map((reply) => (
                        <li key={reply.id} className={`pv3-reply is-${reply.actor}`}>
                          <header className="pv3-reply__head">
                            <span className="pv3-reply__actor">
                              {reply.actor === 'agent' ? 'Agent' : '我'}
                            </span>
                            <span className="pv3-muted">{formatShortDate(reply.createdAt)}</span>
                          </header>
                          <p className="pv3-reply__body">{reply.body}</p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="pv3-flow-waiting">
                      Agent
                      还没回复。可以先贴入黑板，与同一批次的题并排对照；答案与解析已在上方直接展开。
                    </p>
                  )}
                </section>
              </aside>
            </div>

            <footer className="pv3-flow-shortcuts" aria-label="快捷键提示">
              <span>
                <kbd className="pv3-kbd">J</kbd>
                <kbd className="pv3-kbd">K</kbd> 切换上下条
              </span>
              <span>
                <kbd className="pv3-kbd">{desktopShortcutLabels().mod}</kbd>
                <kbd className="pv3-kbd">↵</kbd> 已理解，下一条
              </span>
              <span>
                <kbd className="pv3-kbd">P</kbd> 贴入黑板
              </span>
            </footer>
          </article>
        )}
      </section>
    </div>
  );
}
