import '../../../styles/practice-v2-focus.css';
import { useMemo, useState, type ReactElement } from 'react';
import type {
  PaperReviewItemV2,
  PaperReviewV2,
  PracticeV2Error,
  RecallGradeV2
} from '../../../../../shared/practiceV2';
import { ROOT_CAUSE_LABELS_V2 } from '../../../../../shared/practiceV2';
import { PRACTICE_V2_TEST_IDS } from '../ports';
import { formatQuietDwell } from '../state/useQuietDwellTimer';
import { EvidenceFootnote } from './EvidenceFootnote';
import {
  PracticeV2ArrowLeftIcon,
  PracticeV2CheckIcon,
  PracticeV2ExportIcon,
  PracticeV2PlayIcon,
  PracticeV2SummaryIcon
} from './PracticeV2Icons';

export interface SessionSummaryViewProps {
  review: PaperReviewV2;
  loading?: boolean;
  error?: PracticeV2Error | null;
  busy?: boolean;
  onRetryStuck: (questionIds: string[]) => void | Promise<unknown>;
  onExport?: ((paperId: string) => void | Promise<unknown>) | null;
  onBackOverview: () => void | Promise<unknown>;
  onOpenEvidence?: (item: PaperReviewItemV2) => void | Promise<unknown>;
}

const GRADE_LABELS: Readonly<Record<RecallGradeV2, string>> = {
  1: '没想起',
  2: '模糊·卡壳',
  3: '想起了',
  4: '很熟练'
};

const STATUS_LABELS: Readonly<Record<PaperReviewItemV2['status'], string>> = {
  pending: '未作答',
  skipped: '已跳过',
  answered: '已完成',
  unavailable: '不可用'
};

function cleanStem(stem: string): string {
  return stem
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function SessionSummaryView({
  review,
  loading = false,
  error = null,
  busy = false,
  onRetryStuck,
  onExport,
  onBackOverview,
  onOpenEvidence
}: SessionSummaryViewProps): ReactElement {
  const [pendingAction, setPendingAction] = useState<'retry' | 'export' | 'back' | null>(null);
  const total = review.items.length;
  const retryCount = review.retryQuestionIds.length;
  const elapsed = formatQuietDwell(review.totalElapsedMs);
  const orderedItems = useMemo(
    () => [...review.items].sort((left, right) => left.orderIndex - right.orderIndex),
    [review.items]
  );

  const run = async (
    kind: 'retry' | 'export' | 'back',
    action: () => void | Promise<unknown>
  ): Promise<void> => {
    if (busy || pendingAction) return;
    setPendingAction(kind);
    try {
      await action();
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <section
      className="pv2-summary"
      data-testid={PRACTICE_V2_TEST_IDS.summary}
      aria-busy={loading || busy || pendingAction !== null}
    >
      <div className="pv2-summary__inner">
        <header className="pv2-summary__head">
          <div>
            <p className="pv2-kicker">本卷安静总结</p>
            <h1 className="pv2-summary__title">{review.paper.title}</h1>
            {review.isLegacy ? (
              <p className="pv2-summary__legacy">旧版卷 · 仅作回看，不参与新版排期重算</p>
            ) : null}
          </div>
          <span className="pv2-summary__mark" aria-hidden="true">
            <PracticeV2SummaryIcon size={20} />
          </span>
        </header>

        {error ? (
          <div className="pv2-island pv2-summary__state" role="alert">
            {error.message}
          </div>
        ) : null}

        <div className="pv2-summary__stats" aria-label="本卷数据">
          <div className="pv2-summary-stat">
            <span className="pv2-summary-stat__label">完成数</span>
            <strong className="pv2-summary-stat__value">
              {review.answeredCount} / {total}
            </strong>
            <span className="pv2-summary-stat__detail">已作答</span>
          </div>
          <div className="pv2-summary-stat">
            <span className="pv2-summary-stat__label">总耗时</span>
            <strong className="pv2-summary-stat__value">{elapsed}</strong>
            <span className="pv2-summary-stat__detail">有效停留</span>
          </div>
          <div className="pv2-summary-stat">
            <span className="pv2-summary-stat__label">犹豫数</span>
            <strong className="pv2-summary-stat__value">{review.hesitantCount}</strong>
            <span className="pv2-summary-stat__detail">
              {review.primaryRootCause
                ? `主要卡点：${ROOT_CAUSE_LABELS_V2[review.primaryRootCause]}`
                : '暂无集中错因'}
            </span>
          </div>
          <div className="pv2-summary-stat">
            <span className="pv2-summary-stat__label">已作答</span>
            <strong className="pv2-summary-stat__value">{review.answeredCount} 题</strong>
            <span className="pv2-summary-stat__detail">自评 3/4 视为想起</span>
          </div>
        </div>

        <div className="pv2-summary__distribution" aria-label="四档自评分布">
          {([1, 2, 3, 4] as const).map((grade) => (
            <div key={grade} className={`pv2-summary-grade pv2-summary-grade--${grade}`}>
              <span className="pv2-summary-grade__label">
                {grade} {GRADE_LABELS[grade]}
              </span>
              <span className="pv2-summary-grade__count">{review.gradeDistribution[grade]} 题</span>
            </div>
          ))}
        </div>

        <div className="pv2-summary__actions">
          <button
            type="button"
            className="pv2-button pv2-button--primary"
            disabled={busy || pendingAction !== null || retryCount === 0}
            onClick={() => void run('retry', () => onRetryStuck([...review.retryQuestionIds]))}
          >
            <PracticeV2PlayIcon size={15} />
            <span>{`重练本次卡壳 ${retryCount} 题`}</span>
          </button>
          {onExport ? (
            <button
              type="button"
              className="pv2-button pv2-button--quiet"
              disabled={busy || pendingAction !== null || total === 0}
              onClick={() => void run('export', () => onExport(review.paper.id))}
            >
              <PracticeV2ExportIcon size={15} />
              <span>导出练习纸</span>
            </button>
          ) : null}
          <button
            type="button"
            className="pv2-button pv2-button--quiet"
            disabled={busy || pendingAction !== null}
            onClick={() => void run('back', () => onBackOverview())}
          >
            <PracticeV2ArrowLeftIcon size={15} />
            <span>返回概览</span>
          </button>
        </div>

        <div className="pv2-summary__list-head">
          <h2 className="pv2-summary__list-title">逐题回看</h2>
          <span className="pv2-summary__list-meta">
            {review.items.length} 题 · 展开可看答案与复盘
          </span>
        </div>

        {orderedItems.length === 0 ? (
          <div className="pv2-island pv2-summary__empty">
            <p>这张卷还没有题目。</p>
          </div>
        ) : (
          <ol className="pv2-summary-list">
            {orderedItems.map((item) => {
              const grade = item.reflection?.recallGrade ?? null;
              const correct =
                item.attempts.find((attempt) => attempt.id === item.attemptId)?.effectiveCorrect ??
                (grade === null ? null : grade >= 3);
              const itemElapsed = item.elapsedMs > 0 ? formatQuietDwell(item.elapsedMs) : '—';
              return (
                <li key={item.questionId} className="pv2-summary-item">
                  <details>
                    <summary className="pv2-summary-item__summary">
                      <span className="pv2-summary-item__index">
                        {String(item.orderIndex + 1).padStart(2, '0')}
                      </span>
                      <span className="pv2-summary-item__stem">
                        {cleanStem(item.question.stem) || '（题干为空）'}
                      </span>
                      <span
                        className={`pv2-summary-item__status${
                          item.status === 'answered' ? ' is-answered' : ''
                        }`}
                      >
                        {item.status === 'answered' && grade !== null
                          ? grade >= 3
                            ? '已自评'
                            : '待加强'
                          : STATUS_LABELS[item.status]}
                      </span>
                      <span className="pv2-summary-item__grade">
                        {grade !== null ? `${grade} ${GRADE_LABELS[grade]}` : '未自评'}
                      </span>
                      <span className="pv2-summary-item__time">{itemElapsed}</span>
                    </summary>
                    <div className="pv2-summary-item__body">
                      <div className="pv2-summary-item__section">
                        <p className="pv2-kicker">你的作答</p>
                        <p className="pv2-summary-item__text">
                          {item.draftAnswer.trim()
                            ? item.draftAnswer
                            : item.reflection?.scratchpadText.trim()
                              ? item.reflection.scratchpadText
                              : '未填写作答内容'}
                        </p>
                      </div>
                      <div className="pv2-summary-item__section">
                        <p className="pv2-kicker">参考答案</p>
                        <p className="pv2-summary-item__text">
                          {item.question.answer.trim() || '尚未补充参考答案'}
                        </p>
                      </div>
                      {item.question.analysis.trim() ? (
                        <div className="pv2-summary-item__section">
                          <p className="pv2-kicker">解析</p>
                          <p className="pv2-summary-item__text">{item.question.analysis}</p>
                        </div>
                      ) : null}
                      {item.reflection &&
                      (item.reflection.rootCauses.length > 0 ||
                        item.reflection.reflectionNote.trim()) ? (
                        <div className="pv2-summary-item__section">
                          <p className="pv2-kicker">本次复盘</p>
                          {item.reflection.rootCauses.length > 0 ? (
                            <p className="pv2-summary-item__text">
                              错因：
                              {item.reflection.rootCauses
                                .map((cause) => ROOT_CAUSE_LABELS_V2[cause])
                                .join('、')}
                            </p>
                          ) : null}
                          {item.reflection.reflectionNote.trim() ? (
                            <p className="pv2-summary-item__text">
                              {item.reflection.reflectionNote}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {item.corrections.length > 0 ? (
                        <div className="pv2-summary-item__section">
                          <p className="pv2-kicker">改判记录</p>
                          {item.corrections.map((correction) => (
                            <p key={correction.id} className="pv2-summary-item__text">
                              {correction.newCorrect ? '改判为答对' : '改判为答错'} ·{' '}
                              {correction.reason}
                            </p>
                          ))}
                        </div>
                      ) : null}
                      <div className="pv2-summary-item__foot">
                        <span className="pv2-summary-item__correct">
                          {correct === true ? <PracticeV2CheckIcon size={13} /> : null}
                          {grade === null
                            ? '未记录四档自评'
                            : `自评：${grade >= 3 ? '想起' : '卡壳'} · 四档 ${grade}`}
                        </span>
                        <EvidenceFootnote
                          resolution={item.evidence}
                          onOpenEvidence={() => {
                            if (onOpenEvidence) return onOpenEvidence(item);
                            return Promise.resolve();
                          }}
                        />
                      </div>
                    </div>
                  </details>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
