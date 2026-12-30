import '../styles/overlays-polish.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type {
  FlashcardRating,
  FlashcardRecord,
  FlashcardsSummary,
  FsrsIntervalPreview,
  SubmitReviewResult,
  SyncVaultResult
} from '../../../shared/flashcards';
import { previewIntervals } from '../../../plugins/flashcards/fsrs';
import { CloseIcon, RefreshIcon } from './Icons';
import { StableActionButton } from './StableActionButton';

export interface FlashcardsClientApi {
  sync: (input?: { file?: string }) => Promise<SyncVaultResult>;
  listDecks?: () => Promise<{ deck: string }[]>;
  summary: () => Promise<FlashcardsSummary>;
  listDue: (opts?: { deck?: string; limit?: number }) => Promise<FlashcardRecord[]>;
  review: (input: {
    cardId: string;
    rating: FlashcardRating;
    elapsedMs?: number;
  }) => Promise<SubmitReviewResult>;
  exportAnkiTsv: (opts?: { deck?: string }) => Promise<string>;
}

export interface FlashcardPendingChange {
  path: string;
  revision: number;
}

export interface FlashcardPendingSyncSnapshot {
  changes: readonly FlashcardPendingChange[];
  needsFullSync: boolean;
  externalEpoch: number;
}

export interface FlashcardQueueState {
  loadedDeck: string | null;
  cards: FlashcardRecord[];
}

export interface FlashcardLoadError {
  deck: string;
  message: string;
  runSync: boolean;
  forceFullScan: boolean;
}

/**
 * V08: after the last card in a batch, keep only files the last successful
 * incremental sync has not already covered, so N failures do not cause N scans.
 */
export function planFlashcardDirtySync(input: {
  dirtyFiles: readonly string[];
  alreadySynced: ReadonlySet<string>;
}): { filesToSync: string[]; fullScan: boolean } {
  const pending = [...new Set(input.dirtyFiles)].filter(
    (relPath) => relPath && !input.alreadySynced.has(relPath)
  );
  return { filesToSync: pending, fullScan: input.dirtyFiles.length === 0 };
}

/**
 * Plans incremental sync from `{ path, revision }` saved changes so edits are
 * synced individually even after flushAll clears tab `dirty` flags, and repeat
 * edits to the same path trigger a fresh sync whenever revision increases.
 */
export function planFlashcardPendingSync(input: {
  changes: readonly FlashcardPendingChange[];
  syncedRevisions: ReadonlyMap<string, number>;
  forceFullScan?: boolean;
}): { changesToSync: FlashcardPendingChange[]; fullScan: boolean } {
  if (input.forceFullScan) {
    return { changesToSync: [], fullScan: true };
  }
  const latestByPath = new Map<string, number>();
  for (const item of input.changes) {
    if (!item.path) continue;
    const prev = latestByPath.get(item.path);
    if (prev === undefined || item.revision > prev) {
      latestByPath.set(item.path, item.revision);
    }
  }
  if (latestByPath.size === 0) {
    return { changesToSync: [], fullScan: true };
  }
  const changesToSync: FlashcardPendingChange[] = [];
  for (const [filePath, revision] of latestByPath) {
    const syncedRevision = input.syncedRevisions.get(filePath);
    if (syncedRevision === undefined || revision > syncedRevision) {
      changesToSync.push({ path: filePath, revision });
    }
  }
  return { changesToSync, fullScan: false };
}

export async function runFlashcardSyncStep(input: {
  sync: (args?: { file?: string }) => Promise<SyncVaultResult>;
  pendingSnapshot?: FlashcardPendingSyncSnapshot;
  dirtyFiles?: readonly string[];
  syncedFiles: Set<string>;
  syncedRevisions: Map<string, number>;
  forceFullScan?: boolean;
  onConsumePendingChanges?: (synced: readonly FlashcardPendingChange[]) => void;
  onConsumeFullSync?: (snapshot: {
    changes: readonly FlashcardPendingChange[];
    externalEpoch: number;
  }) => void;
}): Promise<{ fullScan: boolean; syncedChanges: FlashcardPendingChange[] }> {
  if (input.pendingSnapshot) {
    const forceFullScan = Boolean(input.forceFullScan || input.pendingSnapshot.needsFullSync);
    const plan = planFlashcardPendingSync({
      changes: input.pendingSnapshot.changes,
      syncedRevisions: input.syncedRevisions,
      forceFullScan
    });
    if (!plan.fullScan) {
      const succeeded: FlashcardPendingChange[] = [];
      for (const item of plan.changesToSync) {
        try {
          await input.sync({ file: item.path });
          succeeded.push(item);
        } catch {
          // Leave this path/revision pending so a later sync retries without forcing a full scan.
        }
      }
      for (const item of succeeded) {
        const prev = input.syncedRevisions.get(item.path);
        if (prev === undefined || item.revision > prev) {
          input.syncedRevisions.set(item.path, item.revision);
        }
      }
      if (succeeded.length > 0) {
        input.onConsumePendingChanges?.(succeeded);
      }
      return { fullScan: false, syncedChanges: succeeded };
    }
    await input.sync();
    input.syncedFiles.clear();
    input.syncedRevisions.clear();
    input.onConsumeFullSync?.({
      changes: input.pendingSnapshot.changes,
      externalEpoch: input.pendingSnapshot.externalEpoch
    });
    return { fullScan: true, syncedChanges: [] };
  }

  const plan = input.forceFullScan
    ? { filesToSync: [], fullScan: true }
    : planFlashcardDirtySync({
        dirtyFiles: input.dirtyFiles ?? [],
        alreadySynced: input.syncedFiles
      });
  if (!plan.fullScan) {
    const succeeded = new Set<string>();
    for (const file of plan.filesToSync) {
      try {
        await input.sync({ file });
        succeeded.add(file);
      } catch {
        // Keep the path for the next sync; one bad file must not replay a full scan.
      }
    }
    for (const file of succeeded) {
      input.syncedFiles.add(file);
    }
    for (const file of plan.filesToSync) {
      if (!succeeded.has(file)) input.syncedFiles.delete(file);
    }
    return { fullScan: false, syncedChanges: [] };
  }
  await input.sync();
  input.syncedFiles.clear();
  input.syncedRevisions.clear();
  return { fullScan: true, syncedChanges: [] };
}

export function isFlashcardInSelectedDeck(
  card: Pick<FlashcardRecord, 'deck'>,
  selectedDeck: string
): boolean {
  if (!selectedDeck) return true;
  return card.deck === selectedDeck || card.deck.startsWith(`${selectedDeck}/`);
}

export function canRateLoadedFlashcard(input: {
  card: Pick<FlashcardRecord, 'id' | 'deck'> | null;
  loadedDeck: string | null;
  selectedDeck: string;
  loadError: string | null;
  idle: boolean;
  inFlight?: boolean;
  alreadyRated?: boolean;
}): boolean {
  if (!input.card || !input.idle) return false;
  if (input.loadError) return false;
  if (input.loadedDeck === null) return false;
  if (input.loadedDeck !== input.selectedDeck) return false;
  if (!isFlashcardInSelectedDeck(input.card, input.loadedDeck)) return false;
  if (input.inFlight || input.alreadyRated) return false;
  return true;
}

export function applyFlashcardQueueLoadResult(input: {
  deck: string;
  result:
    | { ok: true; summary: FlashcardsSummary; dueCards: readonly FlashcardRecord[] }
    | { ok: false; message: string; runSync: boolean; forceFullScan: boolean };
  ratedCardIds: ReadonlySet<string>;
}): {
  queueState: FlashcardQueueState;
  summary?: FlashcardsSummary;
  loadError: FlashcardLoadError | null;
} {
  if (!input.result.ok) {
    return {
      queueState: { loadedDeck: null, cards: [] },
      loadError: {
        deck: input.deck,
        message: input.result.message,
        runSync: input.result.runSync,
        forceFullScan: input.result.forceFullScan
      }
    };
  }
  return {
    queueState: {
      loadedDeck: input.deck,
      cards: input.result.dueCards.filter(
        (card) => !input.ratedCardIds.has(card.id) && isFlashcardInSelectedDeck(card, input.deck)
      )
    },
    summary: input.result.summary,
    loadError: null
  };
}

interface FlashcardsReviewDrawerProps {
  open: boolean;
  api?: FlashcardsClientApi;
  dirtyFiles?: readonly string[] | (() => readonly string[]);
  pendingSync?: () => FlashcardPendingSyncSnapshot;
  onConsumePendingChanges?: (synced: readonly FlashcardPendingChange[]) => void;
  onConsumeFullSync?: (snapshot: {
    changes: readonly FlashcardPendingChange[];
    externalEpoch: number;
  }) => void;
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

export const FLASHCARD_BATCH_SIZE = 50;

export function isFlashcardRatingShortcutSafe(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
}): boolean {
  if (event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (event.repeat) return false;
  if (!['1', '2', '3', '4'].includes(event.key)) return false;
  const target = event.target;
  if (target && typeof target === 'object' && 'closest' in target) {
    const element = target as {
      isContentEditable?: boolean;
      closest?: (selector: string) => unknown;
    };
    if (element.isContentEditable) return false;
    if (element.closest?.('input, textarea, select, [contenteditable="true"]')) return false;
  }
  return true;
}

export function isFlashcardRevealShortcutSafe(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
}): boolean {
  if (![' ', 'Enter'].includes(event.key)) return false;
  if (event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (event.repeat) return false;
  const target = event.target;
  if (target && typeof target === 'object' && 'closest' in target) {
    const element = target as {
      isContentEditable?: boolean;
      closest?: (selector: string) => unknown;
    };
    if (element.isContentEditable) return false;
    if (element.closest?.('input, textarea, select, button, [contenteditable="true"]')) return false;
  }
  return true;
}

/** V09: stale responses must never replace the currently selected deck's queue. */
export function isCurrentFlashcardRequest(
  request: { deck: string; id: number },
  current: { deck: string; id: number }
): boolean {
  return request.id === current.id && request.deck === current.deck;
}

/** A failed refill only retries fetching; it must never re-submit the card just rated. */
export function removeRatedCard(
  cards: readonly FlashcardRecord[],
  cardId: string
): FlashcardRecord[] {
  return cards.filter((card) => card.id !== cardId);
}

/**
 * V09: the idle condition shared by all score/reveal entries. Loading/syncing also
 * lock entry so a stale queue from the previous deck can never be rated.
 */
export function isFlashcardEntryIdleState(state: {
  submitting: boolean;
  switchingDeck: boolean;
  refilling: boolean;
  loadingCards: boolean;
  syncing: boolean;
}): boolean {
  return !(
    state.submitting ||
    state.switchingDeck ||
    state.refilling ||
    state.loadingCards ||
    state.syncing
  );
}
export const isFlashcardEntryIdle = isFlashcardEntryIdleState;

export function previewForCurrentCard(card: FlashcardRecord, nowMs: number): FsrsIntervalPreview[] {
  return previewIntervals(card, new Date(nowMs));
}

export type FlashcardCompletionState = 'loading' | 'deck-complete' | 'all-complete';

export function resolveFlashcardCompletionState(
  loading: boolean,
  summary: FlashcardsSummary | null,
  dueCards: FlashcardRecord[],
  selectedDeck: string,
  pendingCards?: readonly FlashcardRecord[]
): FlashcardCompletionState {
  if (loading) return 'loading';
  if (dueCards.length > 0) return 'loading';
  if (pendingCards && pendingCards.length > 0) return 'loading';
  if (!summary) return 'loading';
  const deckDue = selectedDeck
    ? summary.decks
        .filter(
          (deck) => deck.deck === selectedDeck || deck.deck.startsWith(`${selectedDeck}/`)
        )
        .reduce((total, deck) => total + deck.due, 0)
    : summary.dueToday;
  if (deckDue > 0) return 'deck-complete';
  // A nested/current deck may be exhausted while other decks still have cards.
  if (selectedDeck && summary.dueToday > 0) return 'deck-complete';
  return 'all-complete';
}

/**
 * Minimal Paper Flashcards Recall Drawer powered by Obsidian Spaced-Repetition
 * native Markdown syntax (`::`, `:::`, `?`, `==cloze==`) + FSRS-4.5 sidecar DB.
 * Zero mutation to Vault Markdown; honest mastery only from real recalls.
 */
export function FlashcardsReviewDrawer({
  open,
  api,
  dirtyFiles,
  pendingSync,
  onConsumePendingChanges,
  onConsumeFullSync,
  onClose,
  onOpenVaultNote,
  onCopyText,
  onToast
}: FlashcardsReviewDrawerProps): ReactElement | null {
  const [syncing, setSyncing] = useState(false);
  const [summary, setSummary] = useState<FlashcardsSummary | null>(null);
  const [queueState, setQueueState] = useState<FlashcardQueueState>({
    loadedDeck: null,
    cards: []
  });
  const [loadError, setLoadError] = useState<FlashcardLoadError | null>(null);
  const [selectedDeck, setSelectedDeck] = useState<string>('');
  const [revealed, setRevealed] = useState(false);
  const [loadingCards, setLoadingCards] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [switchingDeck, setSwitchingDeck] = useState(false);
  const [refilling, setRefilling] = useState(false);
  const [lastApplied, setLastApplied] = useState<string | null>(null);
  const [ankiCopied, setAnkiCopied] = useState(false);
  const cardShownAtRef = useRef<number>(Date.now());
  const busyRef = useRef(false);
  const queueStateRef = useRef<FlashcardQueueState>({ loadedDeck: null, cards: [] });
  const syncedFilesRef = useRef<Set<string>>(new Set());
  const syncedRevisionsRef = useRef<Map<string, number>>(new Map());
  const requestIdRef = useRef(0);
  const switchRequestIdRef = useRef(0);
  const currentRequestRef = useRef({ deck: '', id: 0 });
  const ratedCardIdsRef = useRef<Set<string>>(new Set());
  const inFlightReviewIdsRef = useRef<Set<string>>(new Set());
  const initialDirtyFilesRef = useRef<readonly string[] | (() => readonly string[])>(
    dirtyFiles ?? []
  );
  initialDirtyFilesRef.current = dirtyFiles ?? [];
  const pendingSyncRef = useRef(pendingSync);
  pendingSyncRef.current = pendingSync;
  const onConsumePendingChangesRef = useRef(onConsumePendingChanges);
  onConsumePendingChangesRef.current = onConsumePendingChanges;
  const onConsumeFullSyncRef = useRef(onConsumeFullSync);
  onConsumeFullSyncRef.current = onConsumeFullSync;

  const commitQueueState = useCallback((next: FlashcardQueueState) => {
    queueStateRef.current = next;
    setQueueState(next);
  }, []);

  const queueMatchesSelection =
    !loadError && queueState.loadedDeck !== null && queueState.loadedDeck === selectedDeck;
  const candidateCard = queueMatchesSelection ? (queueState.cards[0] ?? null) : null;
  const currentCard =
    candidateCard && isFlashcardInSelectedDeck(candidateCard, selectedDeck) ? candidateCard : null;
  const busy = submitting || switchingDeck || refilling;
  const entryIdle = isFlashcardEntryIdle({
    submitting,
    switchingDeck,
    refilling,
    loadingCards,
    syncing
  });
  busyRef.current = busy;
  const currentPreviews = useMemo(
    () => (currentCard ? previewForCurrentCard(currentCard, Date.now()) : []),
    [currentCard]
  );

  const refreshAll = useCallback(
    async (
      runSync: boolean,
      deckFilter = selectedDeck,
      dirtyFilesOverride?: readonly string[],
      options?: { forceFullScan?: boolean }
    ): Promise<void> => {
      if (!api) return;
      const request = { deck: deckFilter, id: ++requestIdRef.current };
      currentRequestRef.current = request;
      setSyncing(true);
      setLoadingCards(true);
      setLoadError(null);
      let syncCompleted = !runSync;
      const forceFullScan = Boolean(options?.forceFullScan);
      try {
        if (runSync) {
          const snapshot =
            dirtyFilesOverride === undefined ? pendingSyncRef.current?.() : undefined;
          await runFlashcardSyncStep({
            sync: (args) => api.sync(args),
            pendingSnapshot: snapshot,
            dirtyFiles: dirtyFilesOverride,
            syncedFiles: syncedFilesRef.current,
            syncedRevisions: syncedRevisionsRef.current,
            forceFullScan,
            onConsumePendingChanges: onConsumePendingChangesRef.current,
            onConsumeFullSync: onConsumeFullSyncRef.current
          });
          syncCompleted = true;
        }
        const [sum, due] = await Promise.all([
          api.summary(),
          api.listDue({ deck: deckFilter || undefined, limit: FLASHCARD_BATCH_SIZE })
        ]);
        if (!isCurrentFlashcardRequest(request, currentRequestRef.current)) return;
        const applied = applyFlashcardQueueLoadResult({
          deck: deckFilter,
          result: { ok: true, summary: sum, dueCards: due },
          ratedCardIds: ratedCardIdsRef.current
        });
        if (applied.summary) setSummary(applied.summary);
        commitQueueState(applied.queueState);
        setLoadError(applied.loadError);
        setRevealed(false);
        cardShownAtRef.current = Date.now();
      } catch (error) {
        if (!isCurrentFlashcardRequest(request, currentRequestRef.current)) return;
        const message = `闪卡同步失败：${error instanceof Error ? error.message : String(error)}`;
        const applied = applyFlashcardQueueLoadResult({
          deck: deckFilter,
          result: {
            ok: false,
            message,
            runSync: !syncCompleted,
            forceFullScan: !syncCompleted && forceFullScan
          },
          ratedCardIds: ratedCardIdsRef.current
        });
        commitQueueState(applied.queueState);
        setLoadError(applied.loadError);
        setRevealed(false);
        onToast?.('error', message);
      } finally {
        if (isCurrentFlashcardRequest(request, currentRequestRef.current)) {
          setSyncing(false);
          setLoadingCards(false);
        }
      }
    },
    [api, commitQueueState, selectedDeck, onToast]
  );

  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;

  // Run initial Vault scan ONLY when opening the drawer (never reset reveal state on parent poll re-renders, V075-F1).
  useEffect(() => {
    if (!open || !api) return;
    switchRequestIdRef.current += 1;
    setSelectedDeck('');
    commitQueueState({ loadedDeck: null, cards: [] });
    setLoadError(null);
    setRevealed(false);
    setSubmitting(false);
    setSwitchingDeck(false);
    setRefilling(false);
    setLastApplied(null);
    ratedCardIdsRef.current.clear();
    inFlightReviewIdsRef.current.clear();
    if (pendingSyncRef.current) {
      void refreshAllRef.current(true, '');
    } else {
      const dirty =
        typeof initialDirtyFilesRef.current === 'function'
          ? initialDirtyFilesRef.current()
          : initialDirtyFilesRef.current;
      void refreshAllRef.current(true, '', dirty);
    }
  }, [open, api, commitQueueState]);

  const handleRate = useCallback(
    async (rating: FlashcardRating): Promise<void> => {
      const idle = isFlashcardEntryIdle({
        submitting,
        switchingDeck,
        refilling,
        loadingCards,
        syncing
      });
      if (
        !api ||
        busyRef.current ||
        !canRateLoadedFlashcard({
          card: currentCard,
          loadedDeck: queueStateRef.current.loadedDeck,
          selectedDeck,
          loadError: loadError?.message ?? null,
          idle,
          inFlight: currentCard ? inFlightReviewIdsRef.current.has(currentCard.id) : false,
          alreadyRated: currentCard ? ratedCardIdsRef.current.has(currentCard.id) : false
        })
      ) {
        return;
      }
      const cardToRate = currentCard!;
      const targetDeck = queueStateRef.current.loadedDeck!;
      const request = currentRequestRef.current;
      if (request.deck !== targetDeck) return;
      const cardId = cardToRate.id;
      inFlightReviewIdsRef.current.add(cardId);
      busyRef.current = true;
      setSubmitting(true);
      let activeRequest = request;
      try {
        const elapsedMs = Math.max(0, Date.now() - cardShownAtRef.current);
        const res = await api.review({ cardId, rating, elapsedMs });
        if (!isCurrentFlashcardRequest(request, currentRequestRef.current)) return;
        if (res.ok) {
          ratedCardIdsRef.current.add(cardId);
          setLastApplied(res.appliedIntervalLabel ?? null);
          const remaining =
            queueStateRef.current.loadedDeck === targetDeck
              ? removeRatedCard(queueStateRef.current.cards, cardId)
              : [];
          commitQueueState({ loadedDeck: targetDeck, cards: remaining });
          setRevealed(false);
          cardShownAtRef.current = Date.now();
          const nextSummary = await api.summary().catch(() => null);
          if (!isCurrentFlashcardRequest(request, currentRequestRef.current)) return;
          if (nextSummary) setSummary(nextSummary);
          if (remaining.length === 0) {
            setRefilling(true);
            const refillRequestId = ++requestIdRef.current;
            const refillRequest = { deck: targetDeck, id: refillRequestId };
            activeRequest = refillRequest;
            currentRequestRef.current = refillRequest;
            const refilled = await Promise.all([
              api.summary(),
              api.listDue({
                deck: targetDeck || undefined,
                limit: FLASHCARD_BATCH_SIZE
              })
            ]).catch(() => null);
            if (!isCurrentFlashcardRequest(refillRequest, currentRequestRef.current)) return;
            if (refilled) {
              setSummary(refilled[0]);
              commitQueueState({
                loadedDeck: targetDeck,
                cards: refilled[1].filter(
                  (card) =>
                    card.id !== cardId &&
                    !ratedCardIdsRef.current.has(card.id) &&
                    isFlashcardInSelectedDeck(card, targetDeck)
                )
              });
              setLoadError(null);
            }
            setRevealed(false);
            cardShownAtRef.current = Date.now();
          }
        } else if (res.error) {
          onToast?.('error', res.error);
        }
      } finally {
        inFlightReviewIdsRef.current.delete(cardId);
        busyRef.current = false;
        setRefilling(false);
        setSubmitting(false);
        if (isCurrentFlashcardRequest(activeRequest, currentRequestRef.current)) {
          setLoadingCards(false);
        }
      }
    },
    [
      api,
      commitQueueState,
      currentCard,
      loadError,
      loadingCards,
      onToast,
      refilling,
      selectedDeck,
      submitting,
      switchingDeck,
      syncing
    ]
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        onClose();
        return;
      }
      if (!currentCard || !entryIdle) return;
      if (!revealed && isFlashcardRevealShortcutSafe(event)) {
        event.preventDefault();
        setRevealed(true);
        return;
      }
      if (revealed && isFlashcardRatingShortcutSafe(event)) {
        event.preventDefault();
        void handleRate(Number(event.key) as FlashcardRating);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, currentCard, revealed, entryIdle, handleRate, onClose]);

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
              onClick={() =>
                void refreshAll(true, selectedDeck, undefined, { forceFullScan: true })
              }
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
                  disabled={busy}
                  onChange={(e) => {
                    const next = e.target.value;
                    const switchId = ++switchRequestIdRef.current;
                    setSelectedDeck(next);
                    setSwitchingDeck(true);
                    setRevealed(false);
                    setLoadError(null);
                    void refreshAllRef.current(false, next).finally(() => {
                      if (switchRequestIdRef.current === switchId) {
                        setSwitchingDeck(false);
                      }
                    });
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
                      const previewLabel = currentPreviews.find(
                        (p) => p.rating === btn.rating
                      )?.label;
                      return (
                        <StableActionButton
                          key={btn.rating}
                          className={`paper-button compact flashcard-rate-button${btn.rating === 3 ? ' primary' : ''}`}
                          idleLabel={btn.label}
                          reserveLabels={[btn.label, `${btn.label} 10m`, `${btn.label} 1d`]}
                          phase={submitting ? 'busy' : 'idle'}
                          disabled={!isFlashcardEntryIdle({
                            submitting,
                            switchingDeck,
                            refilling,
                            loadingCards,
                            syncing
                          })}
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
                    disabled={!isFlashcardEntryIdle({
                      submitting,
                      switchingDeck,
                      refilling,
                      loadingCards,
                      syncing
                    })}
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
              {loadError ? (
                <div className="flashcard-error-state" data-testid="flashcards-load-error">
                  <span>{loadError.message}</span>
                  <StableActionButton
                    className="paper-button compact"
                    idleLabel="重试"
                    disabled={loadingCards || syncing}
                    onClick={() =>
                      void refreshAll(loadError.runSync, selectedDeck, undefined, {
                        forceFullScan: loadError.forceFullScan
                      })
                    }
                    data-testid="flashcards-retry"
                  />
                </div>
              ) : resolveFlashcardCompletionState(
                  loadingCards || syncing || !queueMatchesSelection,
                  summary,
                  queueState.cards,
                  selectedDeck
                ) === 'loading' ? (
                <span>正在加载闪卡…</span>
              ) : resolveFlashcardCompletionState(
                  loadingCards || syncing || !queueMatchesSelection,
                  summary,
                  queueState.cards,
                  selectedDeck
                ) === 'deck-complete' ? (
                <span>当前牌组已完成，可在上方切换到其他牌组继续复习。</span>
              ) : summary && summary.total > 0 ? (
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
