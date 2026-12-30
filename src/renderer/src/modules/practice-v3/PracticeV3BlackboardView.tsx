import { PracticeV3Images } from './PracticeV3Images';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  QUESTION_TYPE_LABELS_V3,
  excludedOptionCodes,
  isOptionExcluded,
  optionBodyFromText,
  optionCodeAt,
  parseAnswerCodes,
  verdictLabel,
  type BlackboardBatchV3,
  type BlackboardCardV3,
  type BlackboardSnapshotV3,
  type PaperDetailV3,
  type PracticeV3Result,
  type PracticeV3ToastHandler
} from './types';
import type { PracticeV3Client } from './client';
import { TagChip } from './PracticeV3ArenaView';
import {
  PracticeV3BoardIcon,
  PracticeV3CheckIcon,
  PracticeV3CloseIcon,
  PracticeV3CollapseIcon,
  PracticeV3EraserIcon,
  PracticeV3ExcludeIcon,
  PracticeV3ExpandIcon,
  PracticeV3PinIcon,
  PracticeV3PlayIcon,
  PracticeV3PlusIcon
} from './icons';

/* -------------------------------------------------------------------------- */
/* Pure logic                                                                 */
/* -------------------------------------------------------------------------- */

export function sortActiveBatches(batches: readonly BlackboardBatchV3[]): BlackboardBatchV3[] {
  return batches
    .filter((batch) => batch.status === 'active')
    .slice()
    .sort((left, right) => {
      if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
      return left.id.localeCompare(right.id);
    });
}

export function cardsForBatch(
  cards: readonly BlackboardCardV3[],
  batchId: string
): BlackboardCardV3[] {
  return cards
    .filter((card) => card.batchId === batchId)
    .slice()
    .sort((left, right) => {
      if (left.position !== right.position) return left.position - right.position;
      return left.id.localeCompare(right.id);
    });
}

export function allBatchAnswersExpanded(
  cards: readonly BlackboardCardV3[],
  expanded: ReadonlySet<string>
): boolean {
  return cards.length > 0 && cards.every((card) => expanded.has(card.id));
}

export function toggleAllBatchAnswers(
  cards: readonly BlackboardCardV3[],
  expanded: ReadonlySet<string>
): Set<string> {
  const next = new Set(expanded);
  const allExpanded = allBatchAnswersExpanded(cards, expanded);
  for (const card of cards) {
    if (allExpanded) next.delete(card.id);
    else next.add(card.id);
  }
  return next;
}

export function toggleCardAnswer(cardId: string, expanded: ReadonlySet<string>): Set<string> {
  const next = new Set(expanded);
  if (next.has(cardId)) next.delete(cardId);
  else next.add(cardId);
  return next;
}

export function resolvedCardsInBatch(cards: readonly BlackboardCardV3[]): BlackboardCardV3[] {
  return cards.filter((card) => card.resolvedAt !== null);
}

export function unresolvedCardIds(cards: readonly BlackboardCardV3[]): string[] {
  return cards.filter((card) => card.resolvedAt === null).map((card) => card.id);
}

/**
 * 「一起刷这一批」must call `createPaper({ source: 'blackboard_batch',
 * blackboardBatchId })` directly so the batch opens in one click.
 */
export function startBlackboardBatchPaper(
  client: Pick<PracticeV3Client, 'createPaper'>,
  batchId: string
): Promise<PracticeV3Result<PaperDetailV3>> {
  return client.createPaper({ source: 'blackboard_batch', blackboardBatchId: batchId });
}

/* -------------------------------------------------------------------------- */
/* View                                                                       */
/* -------------------------------------------------------------------------- */

export interface CreateBlackboardBatchInput {
  title: string;
  category: string;
  summary: string;
}

export interface PracticeV3BlackboardViewProps {
  snapshot: BlackboardSnapshotV3 | null;
  initialBatchId?: string;
  initialAnswersExpanded?: 'none' | 'all';
  initialExpandedCardIds?: readonly string[];
  busy?: boolean;
  onSelectBatch?: (batchId: string) => void | Promise<void>;
  onPracticeBatch: (batchId: string) => void | Promise<void>;
  onResolveCards: (cardIds: string[]) => void | Promise<void>;
  onClearResolved: (batchId: string, expectedVersion?: number) => void | Promise<void>;
  onCreateBatch: (
    input: CreateBlackboardBatchInput
  ) => Promise<string | null> | string | null | void;
  onToast?: PracticeV3ToastHandler;
}

export function PracticeV3BlackboardView(props: PracticeV3BlackboardViewProps): ReactElement {
  const {
    snapshot,
    busy = false,
    onSelectBatch,
    onPracticeBatch,
    onResolveCards,
    onClearResolved,
    onCreateBatch
  } = props;
  const batches = useMemo(() => sortActiveBatches(snapshot?.batches ?? []), [snapshot]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(() => {
    if (props.initialBatchId !== undefined) return props.initialBatchId;
    return snapshot?.currentBatchId ?? batches[0]?.id ?? null;
  });
  const [expandedCardIds, setExpandedCardIds] = useState<Set<string>>(() => {
    if (props.initialAnswersExpanded === 'all') {
      const activeId =
        props.initialBatchId ??
        snapshot?.currentBatchId ??
        sortActiveBatches(snapshot?.batches ?? [])[0]?.id;
      if (activeId) {
        return new Set(cardsForBatch(snapshot?.cards ?? [], activeId).map((card) => card.id));
      }
    }
    return new Set(props.initialExpandedCardIds ?? []);
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const lastBatchIdRef = useRef<string | null>(selectedBatchId);

  useEffect(() => {
    if (onSelectBatch && snapshot?.currentBatchId) {
      if (selectedBatchId !== snapshot.currentBatchId) {
        setSelectedBatchId(snapshot.currentBatchId);
      }
      return;
    }
    if (batches.length === 0) {
      if (selectedBatchId !== null) setSelectedBatchId(null);
      return;
    }
    if (selectedBatchId === null || !batches.some((batch) => batch.id === selectedBatchId)) {
      setSelectedBatchId(batches[0]?.id ?? null);
    }
  }, [batches, selectedBatchId, onSelectBatch, snapshot?.currentBatchId]);

  useEffect(() => {
    if (lastBatchIdRef.current === selectedBatchId) return;
    lastBatchIdRef.current = selectedBatchId;
    setExpandedCardIds(new Set());
  }, [selectedBatchId]);

  const activeBatch = useMemo(
    () => batches.find((batch) => batch.id === selectedBatchId) ?? null,
    [batches, selectedBatchId]
  );
  const batchCards = useMemo(
    () => (activeBatch ? cardsForBatch(snapshot?.cards ?? [], activeBatch.id) : []),
    [activeBatch, snapshot]
  );
  const resolvedCount = resolvedCardsInBatch(batchCards).length;
  const unresolvedIds = unresolvedCardIds(batchCards);
  const allExpanded = allBatchAnswersExpanded(batchCards, expandedCardIds);

  const handleToggleAll = (): void => {
    setExpandedCardIds((previous) => toggleAllBatchAnswers(batchCards, previous));
  };

  const handleToggleCard = (cardId: string): void => {
    setExpandedCardIds((previous) => toggleCardAnswer(cardId, previous));
  };

  const submitCreate = (): void => {
    const title = newTitle.trim();
    if (!title) {
      setCreateError('请填写批次名称');
      return;
    }
    setCreateError(null);
    setCreating(true);
    void Promise.resolve(
      onCreateBatch({
        title,
        category: newCategory.trim(),
        summary: newSummary.trim()
      })
    )
      .then((createdId) => {
        if (typeof createdId === 'string' && createdId) setSelectedBatchId(createdId);
        setCreateOpen(false);
        setNewTitle('');
        setNewCategory('');
        setNewSummary('');
      })
      .finally(() => setCreating(false));
  };

  return (
    <div className="pv3-board" data-testid="pv3-blackboard">
      <div className="pv3-board__scroll">
        <header className="pv3-board__header">
          <div className="pv3-board__title-wrap">
            <p className="pv3-kicker">心流黑板 · 并排对照</p>
            <h1 className="pv3-board__title">把易混题放进同一视野</h1>
          </div>
          <div className="pv3-board__batch-bar">
            <div className="pv3-board__batch-tabs" role="tablist" aria-label="黑板批次">
              {batches.map((batch) => {
                const batchCardCount = cardsForBatch(snapshot?.cards ?? [], batch.id).length;
                const countKnown = batch.id === activeBatch?.id || batchCardCount > 0;
                const selected = batch.id === activeBatch?.id;
                return (
                  <button
                    key={batch.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`pv3-batch-pill${selected ? ' is-active' : ''}`}
                    data-batch-id={batch.id}
                    onClick={() => {
                      if (onSelectBatch) void onSelectBatch(batch.id);
                      else setSelectedBatchId(batch.id);
                    }}
                  >
                    <span className="pv3-batch-pill__category">
                      {batch.category || (batch.createdBy === 'user' ? '我自建' : 'Agent 分类')}
                    </span>
                    <span className="pv3-batch-pill__title">{batch.title}</span>
                    {countKnown ? (
                      <span className="pv3-batch-pill__count pv3-num">{batchCardCount}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="pv3-batch-pill pv3-batch-pill--add"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
            >
              <PracticeV3PlusIcon size={14} />
              新建批次
            </button>
          </div>
        </header>

        {!activeBatch ? (
          <div className="pv3-board__empty">
            <div className="pv3-island pv3-board-empty">
              <PracticeV3BoardIcon size={22} />
              <h2>黑板还是空的</h2>
              <p className="pv3-muted">
                让 Agent
                把易混题按批次贴进来，或在交卷结果、疑问心流里一键贴入；也可以先新建一个自己的批次。
              </p>
              <button
                type="button"
                className="pv3-btn pv3-btn--primary"
                onClick={() => {
                  setCreateError(null);
                  setCreateOpen(true);
                }}
              >
                <PracticeV3PlusIcon />
                新建批次
              </button>
            </div>
          </div>
        ) : (
          <>
            <section className="pv3-board-summary" aria-label="本批对照要点">
              <div className="pv3-board-summary__main">
                <div className="pv3-board-summary__meta">
                  <span className="pv3-kicker">
                    {activeBatch.category || '未分类'} ·{' '}
                    {activeBatch.createdBy === 'agent' ? 'Agent 分类排序' : '我自建'}
                  </span>
                  <h2 className="pv3-board-summary__title">{activeBatch.title}</h2>
                  <p className="pv3-board-summary__points">
                    <span className="pv3-field__label">本批易混对照要点</span>
                    {activeBatch.summary || '暂无对照要点，可在新建批次时补充。'}
                  </p>
                </div>
                <div className="pv3-board-summary__actions">
                  <button
                    type="button"
                    className="pv3-btn pv3-btn--expand"
                    aria-pressed={allExpanded}
                    disabled={batchCards.length === 0}
                    onClick={handleToggleAll}
                  >
                    {allExpanded ? <PracticeV3CollapseIcon /> : <PracticeV3ExpandIcon />}
                    {allExpanded ? '折叠本批全部答案对照' : '展开本批全部答案对照'}
                  </button>
                  <button
                    type="button"
                    className="pv3-btn"
                    disabled={busy || unresolvedIds.length === 0}
                    onClick={() => void onResolveCards(unresolvedIds)}
                  >
                    <PracticeV3CheckIcon />
                    整批标为已解决
                  </button>
                  <button
                    type="button"
                    className="pv3-btn"
                    disabled={busy || resolvedCount === 0}
                    onClick={() => void onClearResolved(activeBatch.id, activeBatch.version)}
                  >
                    <PracticeV3EraserIcon />
                    清空已解决（{resolvedCount}）
                  </button>
                  <button
                    type="button"
                    className="pv3-btn pv3-btn--primary pv3-btn--batch-practice"
                    disabled={busy || batchCards.length === 0}
                    onClick={() => void onPracticeBatch(activeBatch.id)}
                  >
                    <PracticeV3PlayIcon />
                    一起刷这一批（{batchCards.length} 题）
                  </button>
                </div>
              </div>
            </section>

            {batchCards.length === 0 ? (
              <div className="pv3-island pv3-board-empty pv3-board-empty--inline">
                <PracticeV3PinIcon size={20} />
                <h2>这个批次还没有题</h2>
                <p className="pv3-muted">
                  从题库多选题目后贴入该批次，或在结果页把错题一键贴进来。
                </p>
              </div>
            ) : (
              <div
                className="pv3-board-grid"
                data-columns="2"
                aria-label={`${activeBatch.title} 并排对照`}
              >
                {batchCards.map((card, index) => {
                  const expanded = expandedCardIds.has(card.id);
                  const resolved = card.resolvedAt !== null;
                  const question = card.question;
                  if (!question) return null;
                  const attempt = card.attempt;
                  const isChoice = question.type === 'single' || question.type === 'multi';
                  const selectedCodes = parseAnswerCodes(attempt?.userAnswer ?? '');
                  const correctCodes = parseAnswerCodes(question.answer ?? '');
                  const excluded = attempt?.excludedOptions ?? [];
                  const cardTags = attempt?.tags ?? [];
                  const noteTexts = (attempt?.notes ?? [])
                    .filter((note) => !note.archived && note.body.trim())
                    .map((note) => note.body);
                  return (
                    <article
                      key={card.id}
                      className={`pv3-island pv3-board-card${resolved ? ' is-resolved' : ''}`}
                      data-card-id={card.id}
                      data-question-id={card.questionId}
                      data-expanded={expanded ? 'true' : 'false'}
                    >
                      <header className="pv3-board-card__head">
                        <span className="pv3-board-index pv3-num">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                        <span className="pv3-type-badge">
                          {QUESTION_TYPE_LABELS_V3[question.type]}
                        </span>
                        <span className="pv3-muted pv3-board-card__topic">
                          {question.subject}
                          {question.topic ? ` · ${question.topic}` : ''}
                        </span>
                        <span className="pv3-board-card__spacer" />
                        <span className="pv3-board-status-slot">
                          {resolved ? (
                            <span className="pv3-status pv3-status--resolved">已解决</span>
                          ) : (
                            <button
                              type="button"
                              className="pv3-btn pv3-btn--small pv3-btn--resolve-card"
                              disabled={busy}
                              onClick={() => void onResolveCards([card.id])}
                            >
                              <PracticeV3CheckIcon size={13} />
                              标为已解决
                            </button>
                          )}
                        </span>
                      </header>

                      <h2 className="pv3-board-card__stem">{question.stem}</h2>
                      {!card.issueId &&
                      attempt &&
                      attempt.snapshot.contentRevision !== question.contentRevision ? (
                        <p className="pv3-muted">
                          作答来自旧版题面（版本 {attempt.snapshot.contentRevision}
                          ），当前题面为版本 {question.contentRevision}
                        </p>
                      ) : null}
                      <PracticeV3Images
                        images={question.images}
                        label="题目配图"
                        resetKey={card.id}
                      />
                      <PracticeV3Images
                        images={attempt?.answerImages ?? []}
                        label="手写图"
                        resetKey={card.id}
                      />

                      {isChoice ? (
                        <ul className="pv3-board-options" aria-label="选项">
                          {question.options.slice(0, 6).map((option, optionIndex) => {
                            const code = optionCodeAt(optionIndex);
                            const isSelected = selectedCodes.includes(code);
                            const isExcluded = isOptionExcluded(excluded, optionIndex);
                            const isCorrect = expanded && correctCodes.includes(code);
                            return (
                              <li
                                key={code}
                                className={[
                                  'pv3-board-option',
                                  isSelected ? 'is-selected' : '',
                                  isExcluded ? 'is-excluded' : '',
                                  isCorrect ? 'is-correct' : ''
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                              >
                                <span className="pv3-option__code">{code}</span>
                                <span className="pv3-option__text">
                                  {optionBodyFromText(option)}
                                </span>
                                <span className="pv3-board-option__tags">
                                  {isSelected ? (
                                    <span className="pv3-mini-badge">我的作答</span>
                                  ) : null}
                                  {isExcluded ? (
                                    <span className="pv3-mini-badge is-excluded">
                                      <PracticeV3ExcludeIcon size={11} />
                                      已排除
                                    </span>
                                  ) : null}
                                  {isCorrect ? (
                                    <span className="pv3-mini-badge is-correct">正确答案</span>
                                  ) : null}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}

                      <div className="pv3-board-mine">
                        <span className="pv3-field__label">我的作答</span>
                        <span className="pv3-board-mine__answer">
                          {isChoice
                            ? selectedCodes.length > 0
                              ? selectedCodes.join('、')
                              : '未作答'
                            : attempt?.userAnswer.trim() || '（空白）'}
                        </span>
                        {excluded.length > 0 ? (
                          <span className="pv3-excluded-summary">
                            <PracticeV3ExcludeIcon size={12} />
                            排除 {excludedOptionCodes(excluded).join('、')}
                          </span>
                        ) : null}
                        {attempt?.effectiveVerdict ? (
                          <span className="pv3-board-mine__verdict">
                            {verdictLabel(attempt.effectiveVerdict)}
                          </span>
                        ) : null}
                      </div>

                      {cardTags.length > 0 || noteTexts.length > 0 ? (
                        <div className="pv3-board-signals">
                          {cardTags.length > 0 ? (
                            <div className="pv3-board-signals__tags">
                              {cardTags.map((tag) => (
                                <TagChip key={tag.id} tag={tag} />
                              ))}
                            </div>
                          ) : null}
                          {noteTexts.length > 0 ? (
                            <p className="pv3-board-note">{noteTexts.join(' / ')}</p>
                          ) : null}
                        </div>
                      ) : null}

                      {card.compareNote.trim() ? (
                        <div className="pv3-board-compare">
                          <span className="pv3-field__label">对比注记</span>
                          <p>{card.compareNote}</p>
                        </div>
                      ) : null}

                      {card.latestReply ? (
                        <div className="pv3-board-reply">
                          <span className="pv3-reply__actor">
                            {card.latestReply.actor === 'agent' ? 'Agent' : '我'}
                          </span>
                          <p>{card.latestReply.body}</p>
                        </div>
                      ) : null}

                      <div className="pv3-board-answer-toggle-row">
                        <button
                          type="button"
                          className="pv3-link-btn"
                          aria-expanded={expanded}
                          onClick={() => handleToggleCard(card.id)}
                        >
                          {expanded ? (
                            <PracticeV3CollapseIcon size={14} />
                          ) : (
                            <PracticeV3ExpandIcon size={14} />
                          )}
                          {expanded ? '收起答案对照' : '展开答案对照'}
                        </button>
                      </div>

                      {expanded ? (
                        <section className="pv3-board-answer" aria-label="参考答案与解析">
                          <div className="pv3-board-answer__row">
                            <span className="pv3-field__label">参考答案</span>
                            <p className="pv3-board-answer__value">
                              {isChoice
                                ? correctCodes.length > 0
                                  ? correctCodes.join('、')
                                  : question.answer || '（暂无）'
                                : question.answer || '（暂无）'}
                            </p>
                          </div>
                          <div className="pv3-board-answer__row">
                            <span className="pv3-field__label">解析</span>
                            <p className="pv3-board-answer__analysis">
                              {question.analysis || '暂无解析。'}
                            </p>
                          </div>
                        </section>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {createOpen ? (
        <div className="pv3-overlay" role="presentation">
          <button
            type="button"
            className="pv3-overlay__veil"
            aria-label="关闭新建批次"
            onClick={() => setCreateOpen(false)}
          />
          <aside
            className="pv3-drawer pv3-batch-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="新建黑板批次"
          >
            <header className="pv3-drawer__head">
              <div>
                <p className="pv3-kicker">自建批次</p>
                <h2 className="pv3-drawer__title">新建黑板批次</h2>
              </div>
              <button
                type="button"
                className="pv3-icon-btn"
                aria-label="关闭新建批次"
                onClick={() => setCreateOpen(false)}
              >
                <PracticeV3CloseIcon />
              </button>
            </header>
            <div className="pv3-drawer__body">
              <div className="pv3-field">
                <label className="pv3-field__label" htmlFor="pv3-batch-title">
                  批次名称
                </label>
                <input
                  id="pv3-batch-title"
                  className="pv3-input"
                  value={newTitle}
                  placeholder="例如：概率公式易混对照"
                  onChange={(event) => setNewTitle(event.target.value)}
                />
              </div>
              <div className="pv3-field">
                <label className="pv3-field__label" htmlFor="pv3-batch-category">
                  分类
                </label>
                <input
                  id="pv3-batch-category"
                  className="pv3-input"
                  value={newCategory}
                  placeholder="例如：概率统计"
                  onChange={(event) => setNewCategory(event.target.value)}
                />
              </div>
              <div className="pv3-field">
                <label className="pv3-field__label" htmlFor="pv3-batch-summary">
                  本批易混对照要点
                </label>
                <textarea
                  id="pv3-batch-summary"
                  className="pv3-textarea"
                  value={newSummary}
                  placeholder="一句话写清这批题最容易混的地方…"
                  onChange={(event) => setNewSummary(event.target.value)}
                />
              </div>
              {createError ? (
                <p className="pv3-inline-error" role="alert">
                  {createError}
                </p>
              ) : null}
            </div>
            <footer className="pv3-drawer__foot">
              <button type="button" className="pv3-btn" onClick={() => setCreateOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="pv3-btn pv3-btn--primary"
                disabled={creating}
                onClick={submitCreate}
              >
                {creating ? '创建中…' : '创建批次'}
              </button>
            </footer>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
