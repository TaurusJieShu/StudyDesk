import { Fragment, useEffect, useRef, useState, type ReactElement } from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type {
  CardDeleteOptions,
  CardDeleteResult,
  CardDto,
  CardSeekInput
} from '../../../shared/ipc';
import { ORGANIZE_DISCLAIMER, type OrganizeResult } from '../../../shared/organize';
import { TrashIcon } from './Icons';
import { StableActionButton } from './StableActionButton';

interface CardItemProps {
  card: CardDto;
  isCurrent: boolean;
  isOtherLesson?: boolean;
  lessonLabel?: string;
  expanded: boolean;
  draft: string | undefined;
  grabbing: boolean;
  focusNonce: number | null;
  onDraft: (cardId: string, value: string) => void;
  onSave: (cardId: string, value: string) => void;
  onDelete: (cardId: string, options?: CardDeleteOptions) => Promise<CardDeleteResult>;
  onOrganize: (cardId: string) => Promise<OrganizeResult>;
  onClearDraft: (cardId: string) => void;
  onSetCurrent: (cardId: string) => void;
  onSeek: (target: CardSeekInput) => void;
  onToggleExpanded: (cardId: string) => void;
  onInsertToMarkdown?: (card: CardDto) => void;
  onRetryTranscribe?: (cardId: string) => Promise<void>;
}

/**
 * Element Hierarchy (Jie's 2-question design law):
 * - PRIMARY: Screenshot thumbnail + User's note text (uncluttered, visually dominant).
 * - SECONDARY: Clickable timestamp footnote in bottom-right muted gray (`1:34 ↗`),
 *   transcript toggle, and hover-only delete / insert-to-Markdown micro-actions.
 * - REMOVED: Redundant "当前" badge (selected state is conveyed purely by border).
 */
export function CardItem({
  card,
  isCurrent,
  isOtherLesson = false,
  lessonLabel,
  expanded,
  draft,
  grabbing,
  focusNonce,
  onDraft,
  onSave,
  onDelete,
  onOrganize,
  onClearDraft,
  onSetCurrent,
  onSeek,
  onToggleExpanded,
  onInsertToMarkdown,
  onRetryTranscribe
}: CardItemProps): ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const lastSubmittedRef = useRef<string | null>(null);
  const [organize, setOrganize] = useState<OrganizeResult | null>(null);
  const [deleteRefs, setDeleteRefs] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [retryingAsr, setRetryingAsr] = useState(false);
  const [inserted, setInserted] = useState(false);
  const value = draft ?? card.note;
  const hasTranscript = card.transcript.length > 0;

  useEffect(() => {
    if (focusNonce === null) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusNonce]);

  useEffect(() => {
    setOrganize(null);
  }, [card.transcript]);

  useEffect(() => {
    if (!expanded || !hasTranscript || organize) return;
    let alive = true;
    void onOrganize(card.id).then((result) => {
      if (alive) setOrganize(result);
    });
    return () => {
      alive = false;
    };
  }, [expanded, hasTranscript, organize, card.id, onOrganize]);

  useEffect(() => {
    if (!deleteRefs) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setDeleteRefs(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deleteRefs]);

  const commit = (): void => {
    const next = value.trim();
    if (next === card.note) {
      if (draft !== undefined) onClearDraft(card.id);
      return;
    }
    if (lastSubmittedRef.current === next) return;
    lastSubmittedRef.current = next;
    onSave(card.id, next);
  };

  const jumpToAnchor = (): void => {
    onSetCurrent(card.id);
    onSeek({
      seconds: card.anchorSeconds,
      courseUrl: card.courseUrl || undefined,
      cardId: card.id
    });
  };

  const requestDelete = async (options?: CardDeleteOptions): Promise<void> => {
    setDeleting(true);
    try {
      const res = await onDelete(card.id, options);
      if (res.requiresConfirm && res.referencedByNotes && res.referencedByNotes.length > 0) {
        setDeleteRefs(res.referencedByNotes);
      } else if (res.ok) {
        setDeleteRefs(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <article
      className={`card${isOtherLesson ? ' is-other-lesson' : ''}`}
      data-testid="card"
      data-card-id={card.id}
      data-current={isCurrent ? 'true' : 'false'}
      data-other-lesson={isOtherLesson ? 'true' : 'false'}
      aria-current={isCurrent ? 'true' : undefined}
      onClick={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest('button, input')) return;
        onSetCurrent(card.id);
      }}
    >
      <button
        className="thumb-button"
        type="button"
        onClick={jumpToAnchor}
        aria-label={
          isOtherLesson
            ? `切回「${lessonLabel || card.course}」并跳至 ${card.anchor}`
            : `跳回媒体页 ${card.anchor} 并查看截图`
        }
        title={
          isOtherLesson
            ? `点击将切回「${lessonLabel || card.course}」并跳至 ${card.anchor}`
            : `点击跳回 ${card.anchor}`
        }
      >
        <img src={card.imageUrl} alt={`${card.anchor} 媒体截图`} draggable={false} />
        {card.source === 'extension' ? <span className="source-pill">Chrome</span> : null}
      </button>

      <div className="card-body">
        <div className="card-primary-zone">
          <input
            ref={inputRef}
            className="note-input"
            type="text"
            data-testid="note-input"
            aria-label={`${card.anchor} 的一句话笔记`}
            placeholder="写下要点，Enter 保存（可留空）"
            value={value}
            spellCheck={false}
            onFocus={() => onSetCurrent(card.id)}
            onChange={(event) => onDraft(card.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commit();
                inputRef.current?.blur();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                onClearDraft(card.id);
                inputRef.current?.blur();
              }
            }}
            onBlur={() => {
              commit();
              lastSubmittedRef.current = null;
            }}
          />

          {hasTranscript ? (
            <div
              className="evidence"
              data-testid="transcript"
              data-expanded={expanded ? 'true' : 'false'}
            >
              <span className="evidence-label">语音转写</span>
              <p className="evidence-text" data-testid="transcript-text">
                {card.transcript.map((segment, index) => (
                  <Fragment key={`${segment.time}-${index}`}>
                    <span className="evidence-time">[{formatAnchor(segment.time)}]</span>{' '}
                    <span className="evidence-sentence">{segment.text}</span>
                    {index < card.transcript.length - 1 ? <br /> : null}
                  </Fragment>
                ))}
              </p>
              {expanded ? (
                <div className="organize-slot" data-testid="organize-panel">
                  <div className="organize-head">
                    <span className="organize-tag">整理（机器）· 本地词表</span>
                    {organize?.status === 'ready' && organize.corrections.length > 0 ? (
                      <span className="organize-corrections" data-testid="organize-corrections">
                        {organize.corrections.map((correction) => (
                          <span
                            key={`${correction.from}-${correction.to}`}
                            className="correction-chip"
                          >
                            [待证] {correction.from}→{correction.to} ×{correction.count}
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </div>
                  {organize?.status === 'ready' && organize.text ? (
                    <p className="organize-text" data-testid="organize-text">
                      {organize.text.split('\n').map((line, index, all) => (
                        <Fragment key={`${index}-${line.slice(0, 6)}`}>
                          {line}
                          {index < all.length - 1 ? <br /> : null}
                        </Fragment>
                      ))}
                    </p>
                  ) : null}
                  <span className="organize-copy">
                    {organize?.disclaimer ?? ORGANIZE_DISCLAIMER}
                  </span>
                  <span className="organize-back">
                    原文见上方「语音转写」· 按 <kbd>E</kbd> 或「收起」回到原文
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}

          {grabbing ? (
            <p className="transcript pending" data-testid="transcript-pending">
              <span className="spinner" aria-hidden="true" />
              正在转写最近 30 秒…
            </p>
          ) : null}

          {card.transcriptStatus === 'failed' ? (
            <div className="card-transcript-error-row" role="status">
              <p className="task-error card-transcript-error">
                转写失败：{card.transcriptError || '原音频已保留，可稍后重试'}
              </p>
              {onRetryTranscribe ? (
                <StableActionButton
                  className="paper-button compact"
                  idleLabel="重试转写"
                  busyLabel="转写中…"
                  phase={retryingAsr ? 'busy' : 'idle'}
                  disabled={retryingAsr}
                  spinner
                  onClick={() => {
                    setRetryingAsr(true);
                    void onRetryTranscribe(card.id).finally(() => setRetryingAsr(false));
                  }}
                  data-testid="card-retry-transcribe"
                />
              ) : null}
            </div>
          ) : null}

          {deleteRefs ? (
            <div
              className="sa-overlay-veil"
              role="presentation"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) setDeleteRefs(null);
              }}
            >
              <div
                className="sa-confirm-popover"
                role="alertdialog"
                aria-modal="true"
                aria-label="确认删除摘录"
                data-testid="card-delete-confirm"
              >
                <span>
                  此截图正被伴看草稿引用（{deleteRefs.slice(0, 2).join('、')}
                  {deleteRefs.length > 2 ? ` 等 ${deleteRefs.length} 篇` : ''}）：
                </span>
                <div className="sa-confirm-actions">
                  <StableActionButton
                    className="paper-button primary compact"
                    idleLabel="仅隐藏摘录（保留草稿图）"
                    busyLabel="处理中…"
                    phase={deleting ? 'busy' : 'idle'}
                    spinner
                    onClick={() => void requestDelete({ archive: true })}
                    data-testid="card-delete-archive"
                  />
                  <StableActionButton
                    className="ghost-button compact danger"
                    idleLabel="彻底删除"
                    busyLabel="删除中…"
                    phase={deleting ? 'busy' : 'idle'}
                    spinner
                    onClick={() => void requestDelete({ force: true })}
                    data-testid="card-delete-force"
                  />
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="取消"
                    onClick={() => setDeleteRefs(null)}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* Secondary metadata footer: quiet muted footnote at bottom-right */}
        <div className="card-footnote">
          <div className="card-footnote-left">
            {isOtherLesson && lessonLabel ? (
              <span
                className="card-lesson-footnote"
                title={card.course || card.courseUrl}
                data-testid="card-lesson-pill"
              >
                {lessonLabel}
              </span>
            ) : null}
            {hasTranscript ? (
              <StableActionButton
                className="footnote-link"
                idleLabel={expanded ? '收起转写' : `转写 ${card.transcript.length} 句`}
                busyLabel="整理中…"
                reserveLabels={['收起转写', '转写 9 句', '转写 99 句', '转写 999 句', '整理中…']}
                phase={expanded && !organize ? 'busy' : 'idle'}
                onClick={() => onToggleExpanded(card.id)}
                aria-expanded={expanded}
                aria-label={expanded ? '收起语音转写' : '展开语音转写'}
                data-testid="transcript-toggle"
              />
            ) : null}
            {onInsertToMarkdown ? (
              <StableActionButton
                className="footnote-link card-hover-action"
                idleLabel="引用进笔记"
                doneLabel="已引用"
                phase={inserted ? 'done' : 'idle'}
                onClick={() => {
                  onInsertToMarkdown(card);
                  setInserted(true);
                  window.setTimeout(() => setInserted(false), 1600);
                }}
                title="把这条截图与时间锚点引用进 Markdown 笔记"
                data-testid="card-insert-md"
              />
            ) : null}
          </div>

          <div className="card-footnote-right">
            <button
              className="footnote-icon-btn card-hover-action"
              type="button"
              disabled={deleting}
              onClick={() => void requestDelete()}
              aria-label={`删除 ${card.anchor} 摘录`}
              title="删除"
              data-testid="card-delete"
            >
              <TrashIcon size={11} />
            </button>
            <button
              className={`anchor-button footnote-time${isOtherLesson ? ' is-cross-lesson' : ''}`}
              type="button"
              onClick={jumpToAnchor}
              aria-label={
                isOtherLesson
                  ? `切回「${lessonLabel || card.course}」并跳至 ${card.anchor}`
                  : `跳回媒体页 ${card.anchor}`
              }
              title={
                isOtherLesson
                  ? `点击将切回「${lessonLabel || card.course}」并跳至 ${card.anchor}`
                  : `点击跳回 ${card.anchor}`
              }
            >
              {isOtherLesson ? `切回 ${card.anchor} ↗` : `${card.anchor} ↗`}
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}
