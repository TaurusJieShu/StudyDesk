import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  formatPrepareBatchSummaryText,
  type PrepareBatchItemRecord,
  type PrepareBatchItemStatus,
  type PrepareBatchStatus,
  type PrepareBatchView
} from '../../../shared/types';
import { MoreIcon, PauseIcon, PlayIcon } from './Icons';

export const PREPARE_ITEM_STATUS_LABEL: Readonly<Record<PrepareBatchItemStatus, string>> = {
  queued: '排队',
  downloading: '下载',
  recording: '录采',
  transcribing: '转写',
  done: '已完成',
  paused: '已暂停',
  needs_action: '需处理',
  failed: '失败',
  skipped: '跳过',
  canceled: '已取消'
};

export interface PrepareItemActionMeta {
  kind: 'open_workbench' | 'retry' | null;
  label: string;
}

export function resolvePrepareItemAction(
  item: Pick<PrepareBatchItemRecord, 'status' | 'reasonCode'>
): PrepareItemActionMeta {
  if (item.status === 'needs_action') {
    return { kind: 'open_workbench', label: '学习台打开' };
  }
  if (item.status === 'failed') {
    return { kind: 'retry', label: '重试' };
  }
  return { kind: null, label: '' };
}

export function isPrepareBatchToggleable(status: PrepareBatchStatus): boolean {
  return status === 'running' || status === 'paused';
}

export function isPrepareBatchDismissible(status: PrepareBatchStatus): boolean {
  return status === 'completed' || status === 'canceled';
}

export function formatPrepareBatchStatusLabel(status: PrepareBatchStatus): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已完成';
    case 'canceled':
      return '已取消';
  }
}

export interface PrepareBatchSummaryProps {
  batches: readonly PrepareBatchView[];
  defaultExpandedIds?: readonly string[];
  busyBatchId?: string | null;
  busyItemId?: string | null;
  onPause: (batchId: string) => void;
  onResume: (batchId: string) => void;
  onCancel: (batchId: string) => void;
  onRetryItem: (itemId: string) => void;
  onDismissBatch: (batchId: string) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenItemSource?: (item: PrepareBatchItemRecord) => void;
}

function ChevronSvg({ expanded }: { expanded: boolean }): ReactElement {
  return (
    <span className={`pq-batch-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true">
      <svg
        viewBox="0 0 16 16"
        width="13"
        height="13"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M6 3.5 10.5 8 6 12.5" />
      </svg>
    </span>
  );
}

/**
 * Compact collapsible summary region shown in the Distill Pool only when
 * active or undismissed background prepare batches exist.
 *
 * Defaults collapsed to preserve queue density; clicking the full header row
 * expands/collapses without interfering with the right-hand Pause/Resume or
 * overflow menu buttons.
 */
export function PrepareBatchSummary({
  batches,
  defaultExpandedIds,
  busyBatchId = null,
  busyItemId = null,
  onPause,
  onResume,
  onCancel,
  onRetryItem,
  onDismissBatch,
  onOpenTask,
  onOpenItemSource
}: PrepareBatchSummaryProps): ReactElement | null {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(
    () => new Set(defaultExpandedIds ?? [])
  );
  const [menuBatchId, setMenuBatchId] = useState<string | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!menuBatchId || typeof document === 'undefined') return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest('.pq-batch-menu-wrap')) return;
      setMenuBatchId(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuBatchId(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuBatchId]);

  if (batches.length === 0) return null;

  const toggleExpanded = (batchId: string): void => {
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(batchId)) next.delete(batchId);
      else next.add(batchId);
      return next;
    });
  };

  const handleItemTitleClick = (item: PrepareBatchItemRecord): void => {
    if (item.taskId && onOpenTask) {
      onOpenTask(item.taskId);
      return;
    }
    onOpenItemSource?.(item);
  };

  return (
    <section
      ref={containerRef}
      className="pq-batch-region"
      aria-label="后台批量备料队列"
      data-testid="prepare-batch-region"
    >
      {batches.map((batch) => {
        const expanded = expandedIds.has(batch.id);
        const summaryText = formatPrepareBatchSummaryText(batch.counts);
        const toggleable = isPrepareBatchToggleable(batch.status);
        const dismissible = isPrepareBatchDismissible(batch.status);
        const menuOpen = menuBatchId === batch.id;
        const bodyId = `pq-batch-body-${batch.id}`;
        const batchBusy = busyBatchId === batch.id;
        return (
          <div
            key={batch.id}
            className={`pq-batch-card is-${batch.status}${expanded ? ' is-expanded' : ''}`}
            data-testid="prepare-batch-card"
            data-batch-id={batch.id}
            data-batch-status={batch.status}
          >
            <div className="pq-batch-head">
              <button
                type="button"
                className="pq-batch-head-toggle"
                aria-expanded={expanded}
                aria-controls={bodyId}
                onClick={() => toggleExpanded(batch.id)}
                data-testid="prepare-batch-toggle"
              >
                <ChevronSvg expanded={expanded} />
                <span className="pq-batch-title" title={batch.title}>
                  {batch.title}
                </span>
                <span
                  className="pq-batch-summary"
                  title={`${formatPrepareBatchStatusLabel(batch.status)} · 共 ${batch.totalCount} 项`}
                  data-testid="prepare-batch-summary-text"
                >
                  {summaryText}
                </span>
              </button>
              <div className="pq-batch-actions" onClick={(event) => event.stopPropagation()}>
                {toggleable ? (
                  <button
                    type="button"
                    className={`pq-batch-primary-btn${batch.status === 'paused' ? ' is-paused' : ''}`}
                    disabled={batchBusy}
                    aria-label={batch.status === 'running' ? '暂停批次' : '继续批次'}
                    onClick={() => {
                      if (batch.status === 'running') onPause(batch.id);
                      else onResume(batch.id);
                    }}
                    data-testid="prepare-batch-toggle-run"
                  >
                    <span className="pq-batch-btn-inner">
                      {batch.status === 'running' ? (
                        <>
                          <PauseIcon size={12} />
                          <span>暂停</span>
                        </>
                      ) : (
                        <>
                          <PlayIcon size={12} />
                          <span>继续</span>
                        </>
                      )}
                    </span>
                  </button>
                ) : (
                  <span className={`pq-batch-state-pill is-${batch.status}`}>
                    {formatPrepareBatchStatusLabel(batch.status)}
                  </span>
                )}
                <div className="pq-batch-menu-wrap">
                  <button
                    type="button"
                    className="pq-batch-more-btn"
                    aria-label="批次更多操作"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    disabled={batchBusy}
                    onClick={() => setMenuBatchId((current) => (current === batch.id ? null : batch.id))}
                    data-testid="prepare-batch-more"
                  >
                    <MoreIcon size={14} />
                  </button>
                  {menuOpen ? (
                    <div
                      className="pq-batch-menu"
                      role="menu"
                      data-testid="prepare-batch-menu"
                    >
                      {toggleable ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="pq-batch-menu-item is-danger"
                          onClick={() => {
                            setMenuBatchId(null);
                            onCancel(batch.id);
                          }}
                          data-testid="prepare-batch-cancel"
                        >
                          取消批次
                        </button>
                      ) : null}
                      {dismissible ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="pq-batch-menu-item"
                          onClick={() => {
                            setMenuBatchId(null);
                            onDismissBatch(batch.id);
                          }}
                          data-testid="prepare-batch-dismiss"
                        >
                          移除记录
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            {expanded ? (
              <ul className="pq-batch-list" id={bodyId} data-testid="prepare-batch-items">
                {batch.items.map((item) => {
                  const action = resolvePrepareItemAction(item);
                  const itemBusy = busyItemId === item.id;
                  const canClickTitle = Boolean(
                    (item.taskId && onOpenTask) || onOpenItemSource
                  );
                  return (
                    <li
                      key={item.id}
                      className={`pq-batch-item is-${item.status}`}
                      data-testid="prepare-batch-item"
                      data-item-status={item.status}
                    >
                      <span className={`pq-item-status is-${item.status}`}>
                        <span className="pq-item-dot" aria-hidden="true" />
                        <span>{PREPARE_ITEM_STATUS_LABEL[item.status]}</span>
                      </span>
                      {canClickTitle ? (
                        <button
                          type="button"
                          className="pq-item-title-btn"
                          title={item.title}
                          onClick={() => handleItemTitleClick(item)}
                        >
                          {item.title}
                        </button>
                      ) : (
                        <span className="pq-item-title" title={item.title}>
                          {item.title}
                        </span>
                      )}
                      {item.reasonText ? (
                        <span
                          className={`pq-item-reason is-${item.status}`}
                          title={item.reasonText}
                          data-testid="prepare-batch-item-reason"
                        >
                          {item.reasonText}
                        </span>
                      ) : (
                        <span className="pq-item-reason is-empty" />
                      )}
                      <div className="pq-item-action">
                        {action.kind === 'open_workbench' ? (
                          <button
                            type="button"
                            className="pq-item-action-btn"
                            onClick={() => onOpenItemSource?.(item)}
                            data-testid="prepare-item-open-workbench"
                          >
                            {action.label}
                          </button>
                        ) : action.kind === 'retry' ? (
                          <button
                            type="button"
                            className="pq-item-action-btn is-retry"
                            disabled={itemBusy}
                            onClick={() => onRetryItem(item.id)}
                            data-testid="prepare-item-retry"
                          >
                            {itemBusy ? '重试中…' : action.label}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
