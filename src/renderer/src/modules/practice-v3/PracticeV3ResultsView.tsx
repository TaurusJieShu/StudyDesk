import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  QUESTION_TYPE_LABELS_V3,
  VERDICT_LABELS_V3,
  answerImageSrc,
  excludedOptionCodes,
  formatElapsedSeconds,
  formatShortDate,
  isOptionExcluded,
  optionBodyFromText,
  optionCodeAt,
  parseAnswerCodes,
  type BlackboardBatchV3,
  type PaperDetailV3,
  type PaperItemV3,
  type PaperV3,
  type PracticeV3Verdict
} from './types';
import { buildPaperResultSummary, collectReviewQuestionIds } from './client';
import { TagChip } from './PracticeV3ArenaView';
import {
  PracticeV3AlertIcon,
  PracticeV3ArrowLeftIcon,
  PracticeV3CheckCircleIcon,
  PracticeV3CheckIcon,
  PracticeV3ClockIcon,
  PracticeV3CopyIcon,
  PracticeV3ExcludeIcon,
  PracticeV3PinIcon,
  PracticeV3RefreshIcon
} from './icons';

export interface PinToBlackboardInput {
  questionIds: string[];
  batchId: string | null;
  newBatchTitle?: string;
  compareNotes?: Record<string, string>;
}

export interface PracticeV3ResultsViewProps {
  paper: PaperDetailV3;
  batches?: readonly BlackboardBatchV3[];
  busy?: boolean;
  initialBatchChoice?: string;
  onBackToOverview: () => void;
  onRetryWrong?: (questionIds: string[]) => void | Promise<void>;
  onPinToBlackboard: (input: PinToBlackboardInput) => void | Promise<boolean | void>;
  onCopyToAgent?: (markdown: string) => void | Promise<void>;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
}

export function formatPercent(value: number | null): string {
  if (value === null || Number.isNaN(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export function verdictTone(verdict: PracticeV3Verdict | null): string {
  if (verdict === 'correct') return 'correct';
  if (verdict === 'partial') return 'partial';
  if (verdict === 'incorrect') return 'incorrect';
  if (verdict === 'pending') return 'pending';
  if (verdict === 'skipped') return 'skipped';
  return 'neutral';
}

export function itemVerdict(item: PaperItemV3): PracticeV3Verdict | null {
  return item.effectiveVerdict ?? item.autoVerdict;
}

export function formatUserAnswer(item: PaperItemV3): string {
  if (item.snapshot.type === 'single' || item.snapshot.type === 'multi') {
    const codes = parseAnswerCodes(item.userAnswer);
    return codes.length > 0 ? codes.join('、') : '（空白）';
  }
  return item.userAnswer.trim() || '（空白）';
}

export function buildAgentHandoffMarkdown(paper: PaperV3, items: readonly PaperItemV3[]): string {
  const summary = buildPaperResultSummary(items);
  const wrongItems = items.filter((item) => itemVerdict(item) !== 'correct');
  const lines: string[] = [];
  lines.push(`# 练习结果：${paper.title}`);
  lines.push('');
  lines.push(`- 题量：${summary.total}`);
  lines.push(`- 正确率：${formatPercent(summary.accuracy)}`);
  lines.push(`- 得分：${summary.score} / ${summary.totalScore}`);
  lines.push(`- 用时：${formatElapsedSeconds(summary.activeSeconds)}`);
  lines.push(
    `- 分布：正确 ${summary.correct} · 错误 ${summary.incorrect} · 半对 ${summary.partial} · 待批改 ${summary.pending} · 空白 ${summary.skipped}`
  );
  lines.push('');
  lines.push(`## 错题与疑问题（${wrongItems.length} 题）`);
  if (wrongItems.length === 0) {
    lines.push('');
    lines.push('本次全部正确，暂无错题。');
    return lines.join('\n');
  }
  wrongItems.forEach((item, index) => {
    const question = item.snapshot;
    const verdict = itemVerdict(item);
    lines.push('');
    lines.push(`### ${index + 1}. [${QUESTION_TYPE_LABELS_V3[question.type]}] ${question.stem}`);
    lines.push(`- 我的作答：${formatUserAnswer(item)}`);
    if (item.excludedOptions.length > 0) {
      lines.push(`- 已排除选项：${excludedOptionCodes(item.excludedOptions).join('、')}`);
    }
    lines.push(`- 正确答案：${question.answer || '（待补充）'}`);
    lines.push(`- 判定：${verdict ? VERDICT_LABELS_V3[verdict] : '未判定'}`);
    if (item.tags.length > 0) {
      lines.push(`- 标签：${item.tags.map((tag) => tag.label).join('、')}`);
    }
    const noteTexts = item.notes
      .filter((note) => !note.archived && note.body.trim())
      .map((note) => note.body.trim());
    if (noteTexts.length > 0) {
      lines.push(`- 我的批注：${noteTexts.join(' / ')}`);
    }
    if (item.answerImages.length > 0) {
      lines.push(`- 手写图：${item.answerImages.length} 张`);
    }
    if ((question.analysis ?? '').trim()) {
      lines.push(`- 解析：${(question.analysis ?? '').trim()}`);
    }
    if (item.gradingComment.trim()) {
      lines.push(`- Agent 评语：${item.gradingComment.trim()}`);
    }
  });
  return lines.join('\n');
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function defaultPinBatchChoice(
  batches: readonly BlackboardBatchV3[],
  initial?: string
): string {
  if (initial) return initial;
  const firstActive = batches.find((batch) => batch.status === 'active');
  return firstActive ? String(firstActive.id) : 'new';
}

function ResultOptions(props: { item: PaperItemV3 }): ReactElement | null {
  const { item } = props;
  const { snapshot } = item;
  if (snapshot.type !== 'single' && snapshot.type !== 'multi') return null;
  const selected = parseAnswerCodes(item.userAnswer);
  const correct = parseAnswerCodes(snapshot.answer ?? '');
  return (
    <ul className="pv3-result-options" aria-label="选项对照">
      {snapshot.options.slice(0, 6).map((option, index) => {
        const code = optionCodeAt(index);
        const isCorrect = correct.includes(code);
        const isSelected = selected.includes(code);
        const isExcluded = isOptionExcluded(item.excludedOptions, index);
        const isWrongSelected = isSelected && !isCorrect;
        return (
          <li
            key={code}
            className={[
              'pv3-result-option',
              isCorrect ? 'is-correct' : '',
              isWrongSelected ? 'is-wrong' : '',
              isSelected ? 'is-selected' : '',
              isExcluded ? 'is-excluded' : ''
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <span className="pv3-option__code">{code}</span>
            <span className="pv3-option__text">{optionBodyFromText(option)}</span>
            <span className="pv3-result-option__tags">
              {isSelected ? <span className="pv3-mini-badge">我的作答</span> : null}
              {isCorrect ? <span className="pv3-mini-badge is-correct">正确答案</span> : null}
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
  );
}

export function PracticeV3ResultsView(props: PracticeV3ResultsViewProps): ReactElement {
  const {
    paper,
    batches = [],
    busy = false,
    onBackToOverview,
    onRetryWrong,
    onPinToBlackboard,
    onCopyToAgent,
    onToast
  } = props;
  const [batchChoice, setBatchChoice] = useState(() =>
    defaultPinBatchChoice(batches, props.initialBatchChoice)
  );
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [pinned, setPinned] = useState(false);
  const batchTouchedRef = useRef(false);

  const summary = useMemo(() => buildPaperResultSummary(paper.items), [paper.items]);
  const reviewIds = useMemo(() => collectReviewQuestionIds(paper.items), [paper.items]);
  const activeBatches = useMemo(
    () => batches.filter((batch) => batch.status === 'active'),
    [batches]
  );
  useEffect(() => {
    if (batchTouchedRef.current) return;
    if (batchChoice === 'new' && activeBatches[0]) {
      setBatchChoice(String(activeBatches[0].id));
    }
  }, [activeBatches, batchChoice]);
  const sortedItems = useMemo(
    () => paper.items.slice().sort((left, right) => left.position - right.position),
    [paper.items]
  );

  const handlePin = (): void => {
    if (reviewIds.length === 0 || busy) return;
    const compareNotes: Record<string, string> = {};
    for (const item of paper.items) {
      const note = item.notes.find((entry) => !entry.archived && entry.body.trim());
      if (note) compareNotes[item.questionId] = note.body.trim();
    }
    const targetBatchId = batchChoice === 'new' ? null : batchChoice;
    void Promise.resolve(
      onPinToBlackboard({
        questionIds: reviewIds,
        batchId: targetBatchId,
        newBatchTitle: `${paper.paper.title} · 错题对照`,
        compareNotes
      })
    ).then((ok) => {
      if (ok === false) return;
      setPinned(true);
      onToast?.('success', `已贴入黑板批次（${reviewIds.length} 题）`);
    });
  };

  const handleCopy = (): void => {
    const markdown = buildAgentHandoffMarkdown(paper.paper, paper.items);
    const finish = (ok: boolean): void => {
      setCopyState(ok ? 'copied' : 'failed');
      onToast?.(
        ok ? 'success' : 'error',
        ok ? '已复制错题清单，可直接粘贴给 Agent' : '复制失败，请检查剪贴板权限'
      );
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopyState('idle'), 2200);
      }
    };
    if (onCopyToAgent) {
      void Promise.resolve(onCopyToAgent(markdown)).then(
        () => finish(true),
        () => finish(false)
      );
      return;
    }
    void copyTextToClipboard(markdown).then(finish);
  };

  const copyLabel =
    copyState === 'copied' ? '已复制清单' : copyState === 'failed' ? '复制失败' : '复制给 Agent';

  return (
    <div className="pv3-results" data-testid="pv3-results">
      <div className="pv3-page">
        <section className="pv3-island pv3-results-hero">
          <div className="pv3-results-hero__main">
            <p className="pv3-kicker">交卷结果 · 秒出</p>
            <h1 className="pv3-results-hero__title">{paper.paper.title}</h1>
            <p className="pv3-muted">
              完成于 {formatShortDate(paper.paper.finishedAt ?? paper.paper.updatedAt) || '刚刚'} ·
              用时 {formatElapsedSeconds(summary.activeSeconds)}
            </p>
            <div className="pv3-results-hero__actions">
              <button type="button" className="pv3-btn" onClick={onBackToOverview}>
                <PracticeV3ArrowLeftIcon />
                返回练习台
              </button>
              {reviewIds.length > 0 && onRetryWrong ? (
                <button
                  type="button"
                  className="pv3-btn"
                  disabled={busy}
                  onClick={() => void onRetryWrong(reviewIds)}
                >
                  <PracticeV3RefreshIcon />
                  再刷这 {reviewIds.length} 题
                </button>
              ) : null}
              <button
                type="button"
                className={`pv3-btn pv3-btn--copy${copyState === 'copied' ? ' is-done' : ''}`}
                onClick={handleCopy}
              >
                {copyState === 'copied' ? <PracticeV3CheckIcon /> : <PracticeV3CopyIcon />}
                {copyLabel}
              </button>
            </div>
          </div>
          <div className="pv3-results-hero__score">
            <span className="pv3-results-hero__score-label">正确率</span>
            <strong className="pv3-results-hero__score-value pv3-num">
              {formatPercent(summary.accuracy)}
            </strong>
            <span className="pv3-muted pv3-num">
              得分 {summary.score} / {summary.totalScore}
            </span>
          </div>
        </section>

        <div className="pv3-result-stats" aria-label="结果分布">
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">正确</span>
            <strong className="pv3-result-stat__value pv3-num">{summary.correct}</strong>
          </div>
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">错误</span>
            <strong className="pv3-result-stat__value pv3-num">{summary.incorrect}</strong>
          </div>
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">半对</span>
            <strong className="pv3-result-stat__value pv3-num">{summary.partial}</strong>
          </div>
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">待批改</span>
            <strong className="pv3-result-stat__value pv3-num">{summary.pending}</strong>
          </div>
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">空白</span>
            <strong className="pv3-result-stat__value pv3-num">{summary.skipped}</strong>
          </div>
          <div className="pv3-island pv3-result-stat">
            <span className="pv3-result-stat__label">用时</span>
            <strong className="pv3-result-stat__value pv3-result-stat__value--time pv3-num">
              {formatElapsedSeconds(summary.activeSeconds)}
            </strong>
          </div>
        </div>

        <section className="pv3-island pv3-pin-bar" aria-label="贴入黑板批次">
          <div className="pv3-pin-bar__copy">
            <PracticeV3PinIcon />
            <div>
              <strong>把错题一键贴进心流黑板</strong>
              <p className="pv3-muted">
                同一批次的题会并排对照；可随时一起刷这一批，或交给 Agent 分类排序。
              </p>
            </div>
          </div>
          <div className="pv3-pin-bar__actions">
            <select
              className="pv3-select"
              aria-label="目标黑板批次"
              value={batchChoice}
              onChange={(event) => {
                batchTouchedRef.current = true;
                setBatchChoice(event.target.value);
                setPinned(false);
              }}
            >
              {activeBatches.map((batch) => (
                <option key={batch.id} value={String(batch.id)}>
                  {batch.category ? `${batch.category} · ` : ''}
                  {batch.title}
                </option>
              ))}
              <option value="new">新建批次：{paper.paper.title} · 错题对照</option>
            </select>
            <button
              type="button"
              className={`pv3-btn pv3-btn--primary pv3-btn--pin${pinned ? ' is-done' : ''}`}
              disabled={reviewIds.length === 0 || busy}
              onClick={handlePin}
            >
              {pinned ? <PracticeV3CheckIcon /> : <PracticeV3PinIcon />}
              {pinned ? '已贴入黑板' : `贴入黑板批次（${reviewIds.length} 题）`}
            </button>
          </div>
        </section>

        <div className="pv3-results-list">
          {sortedItems.map((item, index) => {
            const verdict = itemVerdict(item);
            const tone = verdictTone(verdict);
            const question = item.snapshot;
            const notes = item.notes.filter((note) => !note.archived && note.body.trim());
            const isChoice = question.type === 'single' || question.type === 'multi';
            return (
              <article
                key={item.questionId}
                className={`pv3-island pv3-result-card is-${tone}`}
                data-verdict={verdict ?? 'none'}
              >
                <header className="pv3-result-card__head">
                  <span className="pv3-result-index pv3-num">{index + 1}</span>
                  <span className="pv3-type-badge">{QUESTION_TYPE_LABELS_V3[question.type]}</span>
                  <span className={`pv3-verdict pv3-verdict--${tone}`}>
                    {tone === 'correct' ? (
                      <PracticeV3CheckCircleIcon size={14} />
                    ) : tone === 'pending' ? (
                      <PracticeV3ClockIcon size={14} />
                    ) : (
                      <PracticeV3AlertIcon size={14} />
                    )}
                    {verdict ? VERDICT_LABELS_V3[verdict] : '未判定'}
                  </span>
                  <span className="pv3-result-card__spacer" />
                  <span className="pv3-muted pv3-result-card__meta">
                    {question.subject}
                    {question.topic ? ` · ${question.topic}` : ''}
                  </span>
                </header>

                <h2 className="pv3-result-card__stem">{question.stem}</h2>

                <ResultOptions item={item} />

                {!isChoice ? (
                  <div className="pv3-answer-compare">
                    <div className="pv3-answer-compare__col">
                      <span className="pv3-field__label">我的作答</span>
                      <p className="pv3-answer-compare__text">
                        {item.userAnswer.trim() || '（空白）'}
                      </p>
                    </div>
                    <div className="pv3-answer-compare__col pv3-answer-compare__col--correct">
                      <span className="pv3-field__label">参考答案</span>
                      <p className="pv3-answer-compare__text">{question.answer || '（暂无）'}</p>
                    </div>
                  </div>
                ) : null}

                {item.answerImages.length > 0 ? (
                  <ul className="pv3-image-thumbs" aria-label="手写图">
                    {item.answerImages.map((src, imageIndex) => (
                      <li key={`${src.slice(0, 32)}-${imageIndex}`} className="pv3-image-thumb">
                        <img src={answerImageSrc(src)} alt={`手写图 ${imageIndex + 1}`} />
                      </li>
                    ))}
                  </ul>
                ) : null}

                {item.tags.length > 0 || item.excludedOptions.length > 0 ? (
                  <div className="pv3-result-card__signals">
                    {item.tags.length > 0 ? (
                      <div className="pv3-result-card__tags">
                        {item.tags.map((tag) => (
                          <TagChip key={tag.id} tag={tag} />
                        ))}
                      </div>
                    ) : null}
                    {item.excludedOptions.length > 0 ? (
                      <span className="pv3-excluded-summary">
                        <PracticeV3ExcludeIcon size={13} />
                        已排除：{excludedOptionCodes(item.excludedOptions).join('、')}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {notes.length > 0 ? (
                  <div className="pv3-result-note">
                    <span className="pv3-field__label">我的批注</span>
                    {notes.map((note) => (
                      <p key={note.id} className="pv3-result-note__text">
                        {note.body}
                      </p>
                    ))}
                  </div>
                ) : null}

                {verdict === 'pending' ? (
                  <p className="pv3-pending-note">
                    已进入待批改队列；Agent 回写判定与评语后，这里会同步更新。
                  </p>
                ) : null}

                {item.gradingComment.trim() ? (
                  <p className="pv3-grading-comment">
                    <span className="pv3-field__label">Agent 评语</span>
                    {item.gradingComment}
                  </p>
                ) : null}

                <section className="pv3-analysis" aria-label="解析">
                  <span className="pv3-field__label">解析</span>
                  <p className="pv3-analysis__text">
                    {question.analysis?.trim() || '暂无解析，可复制给 Agent 补充。'}
                  </p>
                </section>
              </article>
            );
          })}
        </div>
      </div>
    </div>
  );
}
