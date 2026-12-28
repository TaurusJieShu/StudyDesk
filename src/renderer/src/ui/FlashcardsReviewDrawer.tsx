import '../styles/overlays-polish.css';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type {
  FlashcardRating,
  FlashcardRecord,
  FlashcardsSummary,
  FsrsIntervalPreview,
  SubmitReviewResult,
  SyncVaultResult
} from '../../../shared/flashcards';
import { CloseIcon, RefreshIcon } from './Icons';
import { StableActionButton } from './StableActionButton';

export interface FlashcardsClientApi {
  sync: () => Promise<SyncVaultResult>;
  summary: () => Promise<FlashcardsSummary>;
  listDue: (opts?: { deck?: string; limit?: number }) => Promise<FlashcardRecord[]>;
  review: (input: {
    cardId: string;
    rating: FlashcardRating;
    elapsedMs?: number;
  }) => Promise<SubmitReviewResult>;
  exportAnkiTsv: (opts?: { deck?: string }) => Promise<string>;
}

interface FlashcardsReviewDrawerProps {
  open: boolean;
  api?: FlashcardsClientApi;
  onClose: () => void;
  onOpenVaultNote?: (relPath: string) => void;
  onCopyText?: (text: string) => Promise<boolean>;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
}

const RATING_BUTTONS: Array<{ rating: FlashcardRating; label: string; keyHint: string }> = [
  { rating: 1, label: '重来', keyHint: '1' },
  { rating: 2, label: '困难', keyHint: '2' },
  { rating: 3, label: '良好', keyHint: '3' },
  { rating: 4, label: '简单', keyHint: '4' }
];

/**
 * Minimal Paper Flashcards Recall Drawer powered by Obsidian Spaced-Repetition
 * native Markdown syntax (`::`, `:::`, `?`, `==cloze==`) + FSRS-4.5 sidecar DB.
 * Zero mutation to Vault Markdown; honest mastery only from real recalls.
 */
export function FlashcardsReviewDrawer({
  open,
  api,
  onClose,
  onOpenVaultNote,
  onCopyText,
  onToast
}: FlashcardsReviewDrawerProps): ReactElement | null {
  const [syncing, setSyncing] = useState(false);
  const [summary, setSummary] = useState<FlashcardsSummary | null>(null);
  const [dueCards, setDueCards] = useState<FlashcardRecord[]>([]);
  const [selectedDeck, setSelectedDeck] = useState<string>('');
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastApplied, setLastApplied] = useState<string | null>(null);
  const [lastPreview, setLastPreview] = useState<FsrsIntervalPreview[] | null>(null);
  const [ankiCopied, setAnkiCopied] = useState(false);
  const cardShownAtRef = useRef<number>(Date.now());

  const currentCard = dueCards[0] ?? null;

  const refreshAll = useCallback(
    async (runSync: boolean, deckFilter = selectedDeck): Promise<void> => {
      if (!api) return;
      setSyncing(true);
      try {
        if (runSync) await api.sync();
        const [sum, due] = await Promise.all([
          api.summary(),
          api.listDue({ deck: deckFilter || undefined, limit: 50 })
        ]);
        setSummary(sum);
        setDueCards(due);
        setRevealed(false);
        cardShownAtRef.current = Date.now();
      } catch (error) {
        onToast?.(
          'error',
          `闪卡同步失败：${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        setSyncing(false);
      }
    },
    [api, selectedDeck, onToast]
  );

  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;

  // Run initial Vault scan ONLY when opening the drawer (never reset reveal state on parent poll re-renders, V075-F1).
  useEffect(() => {
    if (!open || !api) return;
    setSelectedDeck('');
    setLastApplied(null);
    setLastPreview(null);
    void refreshAllRef.current(true, '');
  }, [open, api]);

  const handleRate = useCallback(
    async (rating: FlashcardRating): Promise<void> => {
      if (!api || !currentCard || submitting) return;
      setSubmitting(true);
      try {
        const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);
        const res = await api.review({ cardId: currentCard.id, rating, elapsedMs });
        if (res.ok) {
          setLastApplied(res.appliedIntervalLabel ?? null);
          setLastPreview(res.preview ?? null);
          setDueCards((prev) => prev.slice(1));
          setRevealed(false);
          cardShownAtRef.current = Date.now();
          const nextSummary = await api.summary();
          setSummary(nextSummary);
        } else if (res.error) {
          onToast?.('error', res.error);
        }
      } finally {
        setSubmitting(false);
      }
    },
    [api, currentCard, submitting, onToast]
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (!currentCard || submitting) return;
      if (!revealed && (event.key === ' ' || event.key === 'Enter')) {
        event.preventDefault();
        setRevealed(true);
        return;
      }
      if (revealed && ['1', '2', '3', '4'].includes(event.key)) {
        event.preventDefault();
        void handleRate(Number(event.key) as FlashcardRating);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, currentCard, revealed, submitting, handleRate, onClose]);

  const handleExportAnki = async (): Promise<void> => {
    if (!api || !onCopyText) return;
    const tsv = await api.exportAnkiTsv({ deck: selectedDeck || undefined });
    if (!tsv.trim()) {
      onToast?.('info', '当前牌组暂无可导出的闪卡');
      return;
    }
    const ok = await onCopyText(tsv);
    if (ok) {
      setAnkiCopied(true);
      window.setTimeout(() => setAnkiCopied(false), 1600);
    }
    onToast?.(ok ? 'success' : 'error', ok ? '已复制 Anki TSV 到剪贴板' : '复制失败');
  };

  if (!open) return null;

  return (
    <div
      className="sa-overlay-veil sa-overlay-veil--drawer"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="flashcards-review-backdrop"
    >
      <section
        className="paper-card has-top-rule flashcards-drawer sa-overlay-card sa-overlay-card--drawer"
        role="dialog"
        aria-modal="true"
        aria-label="笔记回想闪卡"
        data-testid="flashcards-review-drawer"
      >
        <div className="drawer-head">
          <div>
            <h2 className="material-inspector-title">笔记回想自测（Obsidian SR · FSRS）</h2>
            <p className="material-inspector-headline">
              自动读取 Vault 笔记中的 <code>问题::答案</code>、<code>?</code> 问答与{' '}
              <code>==填空==</code>，绝不改动原 Markdown 文件。
            </p>
          </div>
          <div className="material-inspector-head-actions">
            <StableActionButton
              className="ghost-button compact"
              idleLabel="同步 Vault"
              busyLabel="扫描中…"
              phase={syncing ? 'busy' : 'idle'}
              icon={<RefreshIcon size={13} />}
              spinner
              onClick={() => void refreshAll(true, selectedDeck)}
              data-testid="flashcards-sync"
            />
            {onCopyText ? (
              <StableActionButton
                className="ghost-button compact"
                idleLabel="复制 Anki TSV"
                doneLabel="已复制"
                phase={ankiCopied ? 'done' : 'idle'}
                onClick={() => void handleExportAnki()}
                data-testid="flashcards-export-anki"
              />
            ) : null}
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              aria-label="关闭闪卡自测"
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>

        <div className="flashcards-body">
          {summary ? (
            <div className="human-pills-row">
              <span className="human-pill is-brand">今日待复习 {summary.dueToday}</span>
              <span className="human-pill">总卡数 {summary.total}</span>
              <span className="human-pill">新卡 {summary.newCards}</span>
              {summary.mastered > 0 ? (
                <span className="human-pill is-brand">已稳固 {summary.mastered}</span>
              ) : null}
              {summary.decks.length > 1 ? (
                <select
                  className="paper-select compact-deck-select"
                  value={selectedDeck}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSelectedDeck(next);
                    void refreshAll(false, next);
                  }}
                  aria-label="按牌组筛选"
                >
                  <option value="">全部牌组</option>
                  {summary.decks.map((d) => (
                    <option key={d.deck} value={d.deck}>
                      {d.deck} ({d.due}/{d.total})
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          ) : null}

          {currentCard ? (
            <div className="flashcard-stage" data-testid="flashcard-stage">
              <div className="flashcard-meta-bar">
                <span className="kind-badge">{currentCard.deck}</span>
                <span className="mono">
                  {currentCard.sourceRelPath}
                  {currentCard.anchorSeconds !== null
                    ? ` · ${formatAnchor(currentCard.anchorSeconds)}`
                    : ''}
                </span>
                {onOpenVaultNote ? (
                  <StableActionButton
                    className="ghost-button compact"
                    idleLabel="回看原笔记"
                    onClick={() => {
                      onClose();
                      onOpenVaultNote(currentCard.sourceRelPath);
                    }}
                  />
                ) : null}
              </div>

              <div className="flashcard-front">{currentCard.front}</div>

              {revealed ? (
                <>
                  <div className="flashcard-back">{currentCard.back}</div>
                  <div className="flashcard-rating-row">
                    {RATING_BUTTONS.map((btn) => {
                      const previewLabel = lastPreview?.find((p) => p.rating === btn.rating)?.label;
                      return (
                        <StableActionButton
                          key={btn.rating}
                          className={`paper-button compact flashcard-rate-button${btn.rating === 3 ? ' primary' : ''}`}
                          idleLabel={btn.label}
                          reserveLabels={[btn.label, `${btn.label} 10m`, `${btn.label} 1d`]}
                          phase={submitting ? 'busy' : 'idle'}
                          trailing={<kbd className="shortcut-kbd">{btn.keyHint}</kbd>}
                          detail={previewLabel ?? undefined}
                          detailSlot
                          onClick={() => void handleRate(btn.rating)}
                          data-testid={`flashcard-rate-${btn.rating}`}
                        />
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="flashcard-reveal-row">
                  <StableActionButton
                    className="paper-button primary"
                    idleLabel="显示答案（空格）"
                    onClick={() => setRevealed(true)}
                    data-testid="flashcard-reveal"
                  />
                </div>
              )}
              <p className="settings-hint flashcard-applied-slot">
                {lastApplied ? `上一张已排期：${lastApplied} 后再复习` : ''}
              </p>
            </div>
          ) : (
            <div className="material-empty-box">
              {summary && summary.total > 0 ? (
                <span>今日待复习闪卡已全部完成！</span>
              ) : (
                <span>
                  Vault 笔记中尚未发现闪卡语法。在任意成品笔记里写 <code>概念::解释</code>、多行{' '}
                  <code>?</code> 问答或 <code>==挖空==</code>（并加上 <code>#flashcards</code>{' '}
                  标签）即可自动加入回想。
                </span>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
