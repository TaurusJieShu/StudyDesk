import '../styles/workbench-polish.css';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactElement
} from 'react';
import { createPortal } from 'react-dom';
import { formatAnchor } from '../../../entities/card/time';
import type { CardsUiState } from '../features/cards/cardsReducer';
import type {
  AppState,
  CardDeleteOptions,
  CardDeleteResult,
  CardDto,
  CardSeekInput,
  LessonNoteActionResult,
  LessonNoteRecord,
  LessonNoteSyncRefsPayload,
  NotesExportPayload,
  NotesExportResponse,
  PromoteManualSessionInput,
  SaveLessonNoteInput,
  SaveLessonNoteToVaultInput,
  VaultNoteReadResult
} from '../../../shared/ipc';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import type { OrganizeResult } from '../../../shared/organize';
import { canonicalizeLessonUrl, formatLessonLabel, isSameLessonUrl } from '../../../shared/url';
import { noteShortcutLabels } from '../../../shared/shortcutLabels';
import {
  formatShortcutLabel,
  resolveNoteEditorShortcutCommand
} from '../../../shared/shortcutRegistry';
import { useEffectiveShortcuts } from '../features/shortcuts/effectiveShortcuts';
import { AfterClassPanel } from './AfterClassPanel';
import { CardItem } from './CardItem';
import { EmptyState } from './EmptyState';
import {
  BookVaultIcon,
  CaptureFrameIcon,
  ClockIcon,
  CrosshairIcon,
  CodeIcon,
  AudioRecActiveIcon,
  DistillQueueIcon,
  ExpandIcon,
  ImagePlusIcon,
  MoreIcon,
  PopoutIcon,
  SplitPaneIcon,
  TrashIcon,
  WaveIcon
} from './Icons';
import {
  extractStudyDeskCardIds,
  getStudyDeskCompat,
  normalizeInlineImageInsertResult,
  useResolvedStudyDeskCards
} from './MarkdownRenderer';
import {
  buildInlineImageMarkdown,
  insertSnippetAtOffset,
  isEligibleAutoInsertCaptureCard,
  LiveMarkdownEditor,
  markdownReferencesCard,
  validateInlineImageDataUrl,
  validateInlineImageFile,
  type LiveMarkdownEditorHandle
} from './LiveMarkdownEditor';
import { StableActionButton } from './StableActionButton';
import { getCurrentPlaybackTimeSeconds } from '../features/studyDesk/playbackClockStore';
import type { PendingNoteInsertEntry } from '../features/studyDesk/useStudyDesk';
import {
  companionLessonTitle,
  resolveDefaultNotesTab,
  type NotesPaneTab
} from '../features/studyDesk/distilledNoteMatching';
import {
  DistilledNoteReaderPane,
  resolveDeskBridge,
  resolveNotesDotVisible,
  useDistilledNoteMatch
} from './DistilledNoteReaderPane';
import { clampMenuToSafeRect, toSafeAreaRect } from '../features/studyDesk/nativeViewSafeArea';
import { ExportMarkdownIcon, ExportPdfIcon } from '../modules/vault/VaultIcons';
import {
  DRAFT_RECOVERY_PREFIX,
  allocateClientSaveSeq,
  clearDraftRecovery,
  clearDraftRecoveryExact,
  decideVaultBaselineAdoption,
  draftRecoveryExactMatches,
  draftRecoveryRefsForCard,
  findOwnVerifiedDraftRecovery,
  mergeProtectedRecoveryMarkdown,
  peekClientSaveSeq,
  preservedRecoveryMarkdownForLesson,
  readDraftRecovery,
  recoveryStorageKey,
  runConflictDraftCopy,
  scanDraftRecoveryActiveNoteRefs,
  sharedLessonNoteSaveQueue,
  writeDraftRecovery,
  type DraftRecoveryOptions,
  type DraftRecoveryRecord,
  type LessonNoteEditEpoch
} from './lessonNoteSaveQueue';
import '../styles/live-markdown.css';
import '../styles/distilled-reader.css';

type NotesModalKind = 'recent' | 'vault' | 'afterclass';

function NotesModal({
  open,
  title,
  onClose,
  children,
  testId,
  wide = false
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactElement | ReactElement[] | null;
  testId: string;
  wide?: boolean;
}): ReactElement | null {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);
  if (!open) return null;
  const content = (
    <div
      className="notes-modal-overlay"
      data-testid={testId}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`notes-modal${wide ? ' is-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="notes-modal-head">
          <h2 className="notes-modal-title">{title}</h2>
          <button
            type="button"
            className="notes-modal-close"
            onClick={onClose}
            aria-label="关闭"
            data-testid="notes-modal-close"
          >
            <svg
              viewBox="0 0 16 16"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <div className="notes-modal-body">{children}</div>
      </div>
    </div>
  );
  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('读取图片失败'));
    };
    reader.readAsDataURL(file);
  });
}

interface NotesPanelProps {
  state: AppState | null;
  cardsState: CardsUiState;
  surfaceMode: ModuleSurfaceMode;
  layoutOrientation?: 'horizontal' | 'vertical';
  focusRequest: {
    cardId: string;
    nonce: number;
    autoInsertNote?: boolean;
    courseUrl?: string;
    anchor?: string;
  } | null;
  pendingNoteInserts?: ReadonlyArray<PendingNoteInsertEntry>;
  onConsumePendingNoteInsert?: (target: { lessonKey: string; cardId: string }) => void;
  onStartSelection: () => void;
  onCaptureVideoFrame?: () => Promise<boolean> | boolean | void;
  onRequestAudio: () => void | Promise<boolean | void>;
  onDraft: (cardId: string, value: string) => void;
  onSaveNote: (cardId: string, note: string) => void;
  onDeleteCard: (cardId: string, options?: CardDeleteOptions) => Promise<CardDeleteResult>;
  onSelectDay: (day: string) => Promise<void>;
  onOrganize: (cardId: string) => Promise<OrganizeResult>;
  onClearDraft: (cardId: string) => void;
  onSetCurrent: (cardId: string) => void;
  onToggleExpanded: (cardId: string) => void;
  onSeek: (target: CardSeekInput) => void;
  onExportNotes: (payload: NotesExportPayload) => Promise<NotesExportResponse>;
  onPromoteManual: (input: PromoteManualSessionInput) => Promise<unknown>;
  onDeleteAnnotation: (id: string) => Promise<boolean>;
  onCopyText: (text: string) => Promise<boolean>;
  onRevealPath: (targetPath: string) => void;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  onToggleFocus: () => void;
  onDetachWindow?: () => void;
  onGetLessonNote: (courseUrl: string) => Promise<LessonNoteRecord | null>;
  onSaveLessonNote: (input: SaveLessonNoteInput) => Promise<LessonNoteActionResult>;
  onSyncLessonNoteRefs?: (payload: LessonNoteSyncRefsPayload) => Promise<boolean>;
  onSaveLessonNoteToVault: (input: SaveLessonNoteToVaultInput) => Promise<LessonNoteActionResult>;
  onListLessonNotes?: (day?: string) => Promise<LessonNoteRecord[]>;
  onReadVaultNote?: (relPath: string) => Promise<VaultNoteReadResult>;
  onOpenVaultNote?: (relPath: string) => void;
  onOpenCourse?: (url: string) => Promise<boolean>;
  onNavigateTasks?: () => void;
  onRetryCardTranscribe?: (cardId: string) => Promise<void>;
  onFlushVault?: () => Promise<boolean>;
}

export function extractActiveCardRefs(
  md: string,
  lessonLabel: string
): Array<{ cardId: string; lessonLabel: string }> {
  const refs: Array<{ cardId: string; lessonLabel: string }> = [];
  const seen = new Set<string>();
  const re = /studydesk-card:([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null = re.exec(md);
  while (match !== null) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      refs.push({ cardId: id, lessonLabel: lessonLabel || '当前伴看草稿' });
    }
    match = re.exec(md);
  }
  return refs;
}

/**
 * Astra #02-11②: crash-recovery drafts that still cite screenshots must be
 * merged into every live-reference registration and delete guard, even after
 * a reload cleared the in-memory window registry.
 */
export function mergeRecoveryActiveCardRefs(
  refs: ReadonlyArray<{ cardId: string; lessonLabel: string }>,
  recoveryRefs: ReadonlyArray<{ cardId: string; lessonLabel: string }>
): Array<{ cardId: string; lessonLabel: string }> {
  const seen = new Set<string>();
  const merged: Array<{ cardId: string; lessonLabel: string }> = [];
  for (const ref of [...refs, ...recoveryRefs]) {
    if (!ref || !ref.cardId || seen.has(ref.cardId)) continue;
    seen.add(ref.cardId);
    merged.push({ cardId: ref.cardId, lessonLabel: ref.lessonLabel || '崩溃恢复草稿（未保存）' });
  }
  return merged;
}

/** Astra #02-11②: refs passed to a card delete, including undiscarded recovery drafts. */
export function recoveryProtectedCardDeleteRefs(
  cardId: string,
  liveRefs: ReadonlyArray<{ cardId: string; lessonLabel: string }>,
  options?: DraftRecoveryOptions
): Array<{ cardId: string; lessonLabel: string }> {
  return mergeRecoveryActiveCardRefs(liveRefs, draftRecoveryRefsForCard(cardId, options));
}

/**
 * Astra #02-11①: the editor must stay locked while an undiscarded recovery
 * draft exists for the current lesson, or until the user explicitly restores
 * or discards it. Pure so it can be regression-tested without Electron.
 */
export function notesEditorRecoveryLock(input: {
  recoveryMarkdown: string | null | undefined;
  recoveryLessonKey: string | null | undefined;
  currentLessonKey: string;
  restoring?: boolean;
}): boolean {
  if (input.restoring === true) return false;
  return Boolean(
    input.currentLessonKey &&
    input.recoveryLessonKey === input.currentLessonKey &&
    typeof input.recoveryMarkdown === 'string' &&
    input.recoveryMarkdown.trim().length > 0
  );
}

export const NOTES_COMPANION_TAB_ID = 'notes-mode-notes';
export const NOTES_DISTILLED_TAB_ID = 'notes-mode-distilled';
export const NOTES_EXCERPTS_TAB_ID = 'notes-mode-cards';

/**
 * Dual-Track Foreground Notes Workspace:
 * - Strictly hides background auto-distill frames (`card.track === 'distill'`), so the
 *   foreground stays serene for Markdown writing and intentional manual captures (`S` / `A`).
 * - Per-lesson Markdown note is strictly scoped to `canonicalizeLessonUrl(course.url)`
 *   and auto-saved to private store (automatically fed into the lesson's VPM pack), with
 *   optional 1-click "存入 Vault" in the bottom status row.
 */
export interface CaptureSeenState {
  ready: boolean;
  cardsDay: string;
  ids: Set<string>;
}

/**
 * Advances the fallback `cards` diff tracker without swallowing the first
 * fresh manual capture arriving after an empty cold start or day rollover.
 */
export function advanceCaptureSeenState(input: {
  seen: CaptureSeenState;
  cards: ReadonlyArray<CardDto>;
  cardsDay: string;
  captureDay: string;
}): {
  nextSeen: CaptureSeenState;
  newCards: CardDto[];
  canCaptureToday: boolean;
} {
  const { seen, cards, cardsDay, captureDay } = input;
  const canCaptureToday = !cardsDay || !captureDay || cardsDay === captureDay;
  if (!seen.ready || (seen.cardsDay && seen.cardsDay !== cardsDay)) {
    // Cold start or browse-day switch only establishes the baseline `seen.ids`
    // for that day's snapshot. Cross-day fresh captures arrive explicitly via
    // `pendingNoteInserts`; same-day fallback diffs only run when prevDay === nextDay.
    return {
      nextSeen: {
        ready: true,
        cardsDay,
        ids: new Set(cards.map((card) => card.id))
      },
      newCards: [],
      canCaptureToday
    };
  }
  const nextIds = new Set(seen.ids);
  const nextSeen: CaptureSeenState = {
    ready: true,
    cardsDay,
    ids: nextIds
  };
  const newCards: CardDto[] = [];
  for (const card of cards) {
    if (nextIds.has(card.id)) continue;
    nextIds.add(card.id);
    if (canCaptureToday) newCards.push(card);
  }
  return { nextSeen, newCards, canCaptureToday };
}

export interface PendingAutoCaptureEntry {
  lessonKey: string;
  day: string;
  cardId: string;
  card: CardDto;
}

export interface CaptureDrainPlan {
  consumeExplicit: Array<{ lessonKey: string; cardId: string }>;
  alreadyReferencedIds: string[];
  fetchCardIds: string[];
  remainingFallback: PendingAutoCaptureEntry[];
  toInsert: CardDto[];
  explicitByCardId: Map<string, PendingNoteInsertEntry>;
  readOnlyNotifyCards: CardDto[];
}

/**
 * Pure drain planner shared by `NotesPanel` and unit tests:
 * - Preserves queue order for explicit entries and never consumes entries for other lessons.
 * - Immediately marks already-inserted / already-referenced / ineligible entries consumed.
 * - On `recoveryLocked` (readOnly recovery draft), blocks writes, emits one-shot toast
 *   targets, and consumes matching explicit entries so remounting never replays them.
 */
export function planPendingCaptureDrain(input: {
  explicitEntries: ReadonlyArray<PendingNoteInsertEntry>;
  fallbackEntries: ReadonlyArray<PendingAutoCaptureEntry>;
  cards: ReadonlyArray<CardDto>;
  extraCards: ReadonlyMap<string, CardDto>;
  currentLessonKey: string;
  currentCourseUrl: string;
  cardsDay: string;
  canCaptureToday: boolean;
  currentMarkdown: string;
  insertedCardIds: ReadonlySet<string>;
  recoveryLocked: boolean;
  notifiedReadOnlyIds: ReadonlySet<string>;
}): CaptureDrainPlan {
  const {
    explicitEntries,
    fallbackEntries,
    cards,
    extraCards,
    currentLessonKey,
    currentCourseUrl,
    cardsDay,
    canCaptureToday,
    currentMarkdown,
    insertedCardIds,
    recoveryLocked,
    notifiedReadOnlyIds
  } = input;

  const consumeExplicit: Array<{ lessonKey: string; cardId: string }> = [];
  const alreadyReferencedIds: string[] = [];
  const fetchCardIds: string[] = [];
  const explicitByCardId = new Map<string, PendingNoteInsertEntry>();
  const toInsertById = new Map<string, CardDto>();

  // 1. Drain explicit insert queue first (never gated on `cardsDay === captureDay`).
  for (const entry of explicitEntries) {
    if (entry.lessonKey && entry.lessonKey !== currentLessonKey) {
      continue;
    }
    if (insertedCardIds.has(entry.cardId)) {
      consumeExplicit.push({ lessonKey: entry.lessonKey, cardId: entry.cardId });
      continue;
    }
    if (markdownReferencesCard(currentMarkdown, entry.cardId)) {
      alreadyReferencedIds.push(entry.cardId);
      consumeExplicit.push({ lessonKey: entry.lessonKey, cardId: entry.cardId });
      continue;
    }
    const resolvedCard =
      cards.find((item) => item.id === entry.cardId) ?? extraCards.get(entry.cardId) ?? null;
    if (!resolvedCard) {
      fetchCardIds.push(entry.cardId);
      continue;
    }
    if (!isEligibleAutoInsertCaptureCard(resolvedCard, currentCourseUrl)) {
      consumeExplicit.push({ lessonKey: entry.lessonKey, cardId: entry.cardId });
      continue;
    }
    explicitByCardId.set(entry.cardId, entry);
    toInsertById.set(entry.cardId, resolvedCard);
  }

  // 2. Drain same-day fallback `cards` diff queue.
  const remainingFallback: PendingAutoCaptureEntry[] = [];
  for (const entry of fallbackEntries) {
    if (!canCaptureToday || entry.lessonKey !== currentLessonKey || entry.day !== cardsDay) {
      continue;
    }
    if (insertedCardIds.has(entry.cardId)) continue;
    if (markdownReferencesCard(currentMarkdown, entry.cardId)) {
      alreadyReferencedIds.push(entry.cardId);
      continue;
    }
    if (!isEligibleAutoInsertCaptureCard(entry.card, currentCourseUrl)) continue;
    if (!toInsertById.has(entry.cardId)) toInsertById.set(entry.cardId, entry.card);
  }

  const candidateCards = [...toInsertById.values()];
  if (recoveryLocked && candidateCards.length > 0) {
    const readOnlyNotifyCards: CardDto[] = [];
    for (const card of candidateCards) {
      const explicitEntry = explicitByCardId.get(card.id);
      if (explicitEntry) {
        consumeExplicit.push({ lessonKey: explicitEntry.lessonKey, cardId: explicitEntry.cardId });
      }
      if (!notifiedReadOnlyIds.has(card.id)) {
        readOnlyNotifyCards.push(card);
      }
    }
    return {
      consumeExplicit,
      alreadyReferencedIds,
      fetchCardIds,
      remainingFallback,
      toInsert: [],
      explicitByCardId,
      readOnlyNotifyCards
    };
  }

  return {
    consumeExplicit,
    alreadyReferencedIds,
    fetchCardIds,
    remainingFallback,
    toInsert: candidateCards,
    explicitByCardId,
    readOnlyNotifyCards: []
  };
}

export function formatCaptureInsertedToast(input: {
  confirmed: ReadonlyArray<Pick<CardDto, 'anchor' | 'anchorSeconds'>>;
  viewMode: NotesPaneTab;
}): string {
  const firstAnchor =
    input.confirmed[0]?.anchor || formatAnchor(input.confirmed[0]?.anchorSeconds ?? 0);
  if (input.viewMode === 'notes') {
    return input.confirmed.length === 1
      ? `已插帧 · ${firstAnchor}`
      : `已插帧 · ${input.confirmed.length} 张截图`;
  }
  return input.confirmed.length === 1
    ? `已插帧入伴看 · ${firstAnchor}`
    : `已插帧入伴看 · ${input.confirmed.length} 张截图`;
}

export function formatCaptureReadOnlyToast(anchor: string): string {
  return `已落卡 · ${anchor}（当前有待处理的恢复草稿，处理后可插图）`;
}

export function NotesPanel({
  state,
  cardsState,
  surfaceMode,
  layoutOrientation = 'horizontal',
  focusRequest,
  pendingNoteInserts,
  onConsumePendingNoteInsert,
  onStartSelection,
  onCaptureVideoFrame,
  onRequestAudio,
  onDraft,
  onSaveNote,
  onDeleteCard,
  onSelectDay,
  onOrganize,
  onClearDraft,
  onSetCurrent,
  onToggleExpanded,
  onSeek,
  onExportNotes,
  onPromoteManual,
  onDeleteAnnotation,
  onCopyText,
  onRevealPath,
  onToast,
  onToggleFocus,
  onDetachWindow,
  onGetLessonNote,
  onSaveLessonNote,
  onSyncLessonNoteRefs = (payload) =>
    typeof window !== 'undefined' && window.studydesk?.syncLessonNoteRefs
      ? window.studydesk.syncLessonNoteRefs(payload)
      : Promise.resolve(false),
  onSaveLessonNoteToVault,
  onListLessonNotes,
  onReadVaultNote,
  onOpenVaultNote,
  onOpenCourse,
  onNavigateTasks,
  onRetryCardTranscribe,
  onFlushVault
}: NotesPanelProps): ReactElement {
  const panelRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<LiveMarkdownEditorHandle>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const insertedCardIdsRef = useRef<Set<string>>(new Set());
  const inlineInsertBusyRef = useRef(false);
  const recoveryRestoreRef = useRef(false);
  const pendingAutoCapturesRef = useRef<PendingAutoCaptureEntry[]>([]);
  const explicitInsertQueueRef = useRef<Map<string, PendingNoteInsertEntry>>(new Map());
  const pendingCardFetchRef = useRef<Set<string>>(new Set());
  const notifiedReadOnlyIdsRef = useRef<Set<string>>(new Set());
  const lastProcessedFocusNonceRef = useRef<number>(0);
  const [captureQueueTick, setCaptureQueueTick] = useState(0);
  const captureSeenRef = useRef<CaptureSeenState>({
    ready: false,
    cardsDay: '',
    ids: new Set()
  });
  const [captureFrameBusy, setCaptureFrameBusy] = useState(false);

  // Foreground shows ONLY manual captures (never background auto-distill spam!)
  const manualCards = useMemo(
    () => cardsState.cards.filter((card) => card.track !== 'distill'),
    [cardsState.cards]
  );

  const previousCountRef = useRef(manualCards.length);
  const [viewMode, setViewMode] = useState<NotesPaneTab>('notes');
  const manualTabByLessonRef = useRef<Map<string, NotesPaneTab>>(new Map());
  const autoDefaultLessonRef = useRef<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [moreMenuPos, setMoreMenuPos] = useState<{
    top: number;
    left: number;
    maxWidth?: number;
    maxHeight?: number;
  } | null>(null);
  const [distilledExporting, setDistilledExporting] = useState<'markdown' | 'pdf' | null>(null);
  const distilledExportingRef = useRef(false);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const recentLoadedRef = useRef(false);
  const [manualDistilledSelection, setManualDistilledSelection] = useState<{
    lessonKey: string;
    relPath: string;
  } | null>(null);
  const [autoDistilledRelPath, setAutoDistilledRelPath] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState(false);
  const [markdown, setMarkdown] = useState('');
  const [markdownOwnerKey, setMarkdownOwnerKey] = useState<string>(
    canonicalizeLessonUrl(state?.course?.url ?? '')
  );
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [savedVaultPath, setSavedVaultPath] = useState<string | null>(null);
  const [activeModal, setActiveModal] = useState<NotesModalKind | null>(null);
  const [vaultSubject, setVaultSubject] = useState('');
  const [vaultCourse, setVaultCourse] = useState('');
  const [vaultLesson, setVaultLesson] = useState('');
  const [vaultConflict, setVaultConflict] = useState<{
    existingRelPath: string;
    existingHash?: string;
    targetKey: string;
    message: string;
  } | null>(null);
  const [draftConflict, setDraftConflict] = useState<{
    serverNote: LessonNoteRecord;
    message: string;
  } | null>(null);
  const [copyingConflict, setCopyingConflict] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<DraftRecoveryRecord | null>(null);
  const [failedImageInsert, setFailedImageInsert] = useState<{
    lessonKey: string;
    docEpoch: number;
    dataUrl: string;
    courseUrl: string;
    courseTitle: string;
    anchorSeconds: number;
    error: string;
  } | null>(null);
  const [savingVault, setSavingVault] = useState(false);
  const [recentNotes, setRecentNotes] = useState<LessonNoteRecord[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [extraCards, setExtraCards] = useState<Map<string, CardDto>>(() => new Map());
  const [imageBusy, setImageBusy] = useState(false);
  const [audioPending, setAudioPending] = useState(false);

  const audio = state?.audio;
  const playback = state?.playback;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const readCurrentSeconds = useCallback(() => {
    const current = playbackRef.current;
    return current?.found ? Math.floor(getCurrentPlaybackTimeSeconds(current)) : 0;
  }, []);
  const course = state?.course;
  const currentCourseUrl = course?.url ?? '';
  const currentCourseTitle = course?.title ?? '';
  // macOS: 随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存） · Windows/Linux uses Ctrl+ equivalents below.
  const effectiveShortcuts = useEffectiveShortcuts();
  const noteHints = useMemo(() => {
    const base = noteShortcutLabels();
    const saveLabel = formatShortcutLabel(effectiveShortcuts['notes.saveNote']) || '未分配';
    const tsLabel = formatShortcutLabel(effectiveShortcuts['notes.insertTimestamp']) || '未分配';
    const captureFrameLabel =
      formatShortcutLabel(effectiveShortcuts['notes.captureVideoFrame']) || '未分配';
    const selectCaptureLabel =
      formatShortcutLabel(effectiveShortcuts['notes.selectCaptureFrame']) || '未分配';
    const legacyCaptureLabel =
      formatShortcutLabel(effectiveShortcuts['workbench.captureFrame']) || 'S';
    return {
      ...base,
      save: saveLabel,
      insertTimestamp: tsLabel,
      captureVideoFrame: captureFrameLabel,
      selectCaptureFrame: selectCaptureLabel,
      legacyCaptureFrame: legacyCaptureLabel,
      placeholder: `随手记（${tsLabel} 插时刻 · ${base.pasteImage} 贴图${saveLabel !== '未分配' ? ` · ${saveLabel} 保存` : ''}）`
    };
  }, [effectiveShortcuts]);
  const currentLessonKey = canonicalizeLessonUrl(currentCourseUrl);
  // Astra R1 P0-3: synchronously hide the previous lesson's Markdown the instant
  // `currentLessonKey` changes so Lesson A's text/refs can NEVER leak into Lesson B.
  const displayedMarkdown = markdownOwnerKey === currentLessonKey ? markdown : '';

  // Local cards (current day + inline image cards returned by the backend) enriched
  // asynchronously with cross-day `getCardById` lookups via MarkdownRenderer's hook.
  const localCardsById = useMemo(() => {
    const map = new Map(cardsState.cards.map((card) => [card.id, card]));
    for (const [id, card] of extraCards) {
      if (!map.has(id)) map.set(id, card);
    }
    return map;
  }, [cardsState.cards, extraCards]);
  const getCardByIdCompat = useCallback((cardId: string): Promise<unknown> => {
    const bridge = getStudyDeskCompat();
    if (!bridge?.getCardById) return Promise.resolve(null);
    return Promise.resolve(bridge.getCardById(cardId)).catch(() => null);
  }, []);
  const cardsById = useResolvedStudyDeskCards(displayedMarkdown, localCardsById, getCardByIdCompat);

  const [lessonScope, setLessonScope] = useState<'current' | 'all' | string>('current');
  const [manualScope, setManualScope] = useState(false);

  const docEpochRef = useRef(0);
  const loadingLessonRef = useRef<{
    lessonKey: string;
    epoch: number;
    courseUrl: string;
    courseTitle: string;
    pendingUserMarkdown: string | null;
    /** Astra #02-11①: recovery draft captured synchronously when load began. */
    pendingRecoveryMarkdown: string;
  } | null>(null);
  const loadFailedLessonRef = useRef<{
    lessonKey: string;
    epoch: number;
    error: string;
  } | null>(null);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const lastLessonKeyRef = useRef(currentLessonKey);
  const liveLessonKeyRef = useRef(currentLessonKey);
  liveLessonKeyRef.current = currentLessonKey;
  const lastCourseUrlRef = useRef(currentCourseUrl);
  const lastCourseTitleRef = useRef(currentCourseTitle);
  const dirtyMarkdownRef = useRef<{
    dirty: boolean;
    value: string;
    lessonKey: string;
    revision: number;
    seq: number;
    epoch: LessonNoteEditEpoch | null;
  }>({ dirty: false, value: '', lessonKey: '', revision: 0, seq: 0, epoch: null });
  const saveTimerRef = useRef<number | null>(null);
  const saveQueue = sharedLessonNoteSaveQueue;
  const captureDayRef = useRef<string | undefined>(state?.captureDay || state?.day);
  captureDayRef.current = state?.captureDay || state?.day;
  const onSaveLessonNoteRef = useRef(onSaveLessonNote);
  onSaveLessonNoteRef.current = onSaveLessonNote;
  const onSyncLessonNoteRefsRef = useRef(onSyncLessonNoteRefs);
  onSyncLessonNoteRefsRef.current = onSyncLessonNoteRefs;

  const syncLessonNoteRefsNow = useCallback(
    (lessonKey: string, clientSaveSeq: number, text: string, lessonLabel?: string): void => {
      if (!lessonKey) return;
      const label = (lessonLabel ?? '').trim() || '当前伴看草稿';
      const refs = extractActiveCardRefs(text, label);
      // Astra #02-11②: keep every crash-recovery citation alive on each sync.
      const recoveryScan = scanDraftRecoveryActiveNoteRefs();
      if (!recoveryScan.ok) {
        // Audit #07 P1-09: never publish a partial/empty ref list when recovery
        // storage cannot be read; keep the last registered protection intact.
        return;
      }
      const protectedRefs = mergeRecoveryActiveCardRefs(refs, recoveryScan.refs);
      void Promise.resolve(
        onSyncLessonNoteRefsRef.current({
          lessonKey,
          clientSaveSeq,
          refs: protectedRefs
        })
      ).catch(() => undefined);
    },
    []
  );

  const rememberInsertedCardRefs = useCallback((text: string): void => {
    for (const cardId of extractStudyDeskCardIds(text)) {
      insertedCardIdsRef.current.add(cardId);
    }
  }, []);

  const flushLessonMarkdown = useCallback(
    (
      targetUrl: string,
      targetTitle: string,
      text: string,
      editEpoch: LessonNoteEditEpoch | null,
      seq?: number
    ): Promise<boolean> => {
      if (!targetUrl || !editEpoch) return Promise.resolve(false);
      const targetKey = canonicalizeLessonUrl(targetUrl);
      const clientSaveSeq = seq ?? allocateClientSaveSeq();
      if (targetKey === lastLessonKeyRef.current) {
        setSaveStatus('saving');
      }
      const day = state?.captureDay || state?.day;
      return saveQueue
        .enqueue({
          epoch: editEpoch,
          clientSaveSeq,
          courseUrl: targetUrl,
          courseTitle: targetTitle || formatLessonLabel('', targetUrl),
          markdown: text,
          ...(day ? { day } : {}),
          save: (input) => onSaveLessonNoteRef.current(input)
        })
        .then((outcome) => {
          if (!outcome.sent) {
            if (
              targetKey === lastLessonKeyRef.current &&
              dirtyMarkdownRef.current.lessonKey === targetKey &&
              dirtyMarkdownRef.current.epoch === editEpoch
            ) {
              setSaveStatus('idle');
            }
            return false;
          }
          const res = outcome.result;
          const isCurrentEpochForLesson =
            targetKey === lastLessonKeyRef.current &&
            dirtyMarkdownRef.current.lessonKey === targetKey &&
            dirtyMarkdownRef.current.epoch === editEpoch;
          if (res?.ok) {
            if (isCurrentEpochForLesson) {
              dirtyMarkdownRef.current.revision = editEpoch.baseRevision;
            }
            const isLatestForCurrent =
              isCurrentEpochForLesson && clientSaveSeq >= dirtyMarkdownRef.current.seq;
            // R3: seq-gated cleanup protects a newer D2 recovery copy even when an older
            // D1 response lands after switching lessons.
            clearDraftRecovery(targetKey, undefined, clientSaveSeq);
            if (targetKey !== lastLessonKeyRef.current) {
              // Keep citations alive if a newer undiscarded recovery draft still exists for the left lesson (Astra R10).
              const preserved = preservedRecoveryMarkdownForLesson(targetKey);
              syncLessonNoteRefsNow(
                targetKey,
                clientSaveSeq,
                preserved,
                preserved ? targetTitle : ''
              );
            }
            if (isLatestForCurrent) {
              dirtyMarkdownRef.current.dirty = false;
              setDraftConflict(null);
              setRecoveryDraft(null);
              setSaveStatus('saved');
              if (res.note?.vaultRelPath) setSavedVaultPath(res.note.vaultRelPath);
            }
            return true;
          }
          // Any !res.ok aborts the epoch inside the queue; surface the conflict for the active
          // epoch even when a newer seq is still queued behind the failed save.
          if (isCurrentEpochForLesson) {
            if ((res?.conflict || res?.staleIgnored) && res.note) {
              setDraftConflict({
                serverNote: res.note,
                message: res.error || '该讲笔记已在另一处更新，已保留你的草稿避免静默覆盖。'
              });
            }
            setSaveStatus('idle');
          }
          return false;
        });
    },
    [saveQueue, state?.captureDay, state?.day, syncLessonNoteRefsNow]
  );

  const flushLessonMarkdownRef = useRef(flushLessonMarkdown);
  flushLessonMarkdownRef.current = flushLessonMarkdown;
  const currentCourseUrlRef = useRef(currentCourseUrl);
  currentCourseUrlRef.current = currentCourseUrl;
  const currentCourseTitleRef = useRef(currentCourseTitle);
  currentCourseTitleRef.current = currentCourseTitle;
  // Keep latest title ref synced without re-triggering the lesson load effect (Qwen4 P0-5).
  useEffect(() => {
    lastCourseTitleRef.current = currentCourseTitle;
  }, [currentCourseTitle]);

  // Switch lesson cleanly: flush previous lesson's Markdown draft, reset Vault form & scope, load new lesson's draft.
  // Keyed strictly on `currentLessonKey` so a late-arriving webpage title NEVER reloads and wipes unsaved typing!
  useEffect(() => {
    const prevKey = lastLessonKeyRef.current;
    const prevTitle = lastCourseTitleRef.current;
    const prevUrl = lastCourseUrlRef.current;
    const activeUrl = currentCourseUrlRef.current;
    const stagedLeaving =
      loadingLessonRef.current && loadingLessonRef.current.lessonKey === prevKey
        ? loadingLessonRef.current
        : null;
    loadingLessonRef.current = null;
    loadFailedLessonRef.current = null;
    docEpochRef.current += 1;
    const loadEpoch = docEpochRef.current;

    if (currentLessonKey && prevKey && currentLessonKey !== prevKey) {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const prevDraft = dirtyMarkdownRef.current;
      if (stagedLeaving && stagedLeaving.pendingUserMarkdown !== null && prevUrl) {
        // User typed/captured in `prevKey` before its DB load resolved and then switched away:
        // resolve its real revision asynchronously and merge-save without touching the new lesson.
        const stagedText = stagedLeaving.pendingUserMarkdown;
        void Promise.resolve(onGetLessonNote(prevUrl))
          .then((record) => {
            const dbMd = record?.markdown ?? '';
            const merged = dbMd.trim()
              ? `${dbMd.replace(/\n+$/, '')}\n\n${stagedText}`
              : stagedText;
            const rev = record?.revision ?? 0;
            const epoch = saveQueue.createEpoch(prevKey, rev);
            const seq = allocateClientSaveSeq();
            syncLessonNoteRefsNow(prevKey, seq, merged, prevTitle);
            return flushLessonMarkdownRef.current(prevUrl, prevTitle, merged, epoch, seq);
          })
          .catch(() => undefined);
      } else if (prevDraft.dirty && prevDraft.lessonKey === prevKey && prevUrl) {
        // P0-2: keep the leaving lesson's live refs fresh until its queued save settles.
        syncLessonNoteRefsNow(prevKey, prevDraft.seq, prevDraft.value, prevTitle);
        const prevEpoch = prevDraft.epoch ?? saveQueue.createEpoch(prevKey, prevDraft.revision);
        void flushLessonMarkdownRef.current(
          prevUrl,
          prevTitle,
          prevDraft.value,
          prevEpoch,
          prevDraft.seq
        );
      } else {
        // Clean switch: preserve citations from any undiscarded recovery draft for the leaving lesson (Astra R10).
        const preserved = preservedRecoveryMarkdownForLesson(prevKey);
        syncLessonNoteRefsNow(prevKey, allocateClientSaveSeq(), preserved, prevTitle);
      }
      setLessonScope('current');
      setManualScope(false);
      // Reset Vault export targets on lesson switch so Lesson B NEVER overwrites Lesson A (Round 1 P0-1).
      setActiveModal(null);
      setVaultCourse('');
      setVaultLesson('');
      setVaultConflict(null);
      setDraftConflict(null);
      setRecoveryDraft(null);
      setFailedImageInsert(null);
      insertedCardIdsRef.current = new Set();
      notifiedReadOnlyIdsRef.current = new Set();
      pendingCardFetchRef.current = new Set();
      pendingAutoCapturesRef.current = pendingAutoCapturesRef.current.filter(
        (item) => item.lessonKey === currentLessonKey
      );
      if (pendingNoteInserts === undefined) {
        for (const [id, entry] of explicitInsertQueueRef.current) {
          if (entry.lessonKey && entry.lessonKey !== currentLessonKey) {
            // Preserve entries scoped to other lessons for when the user returns.
            continue;
          }
          if (!entry.lessonKey) {
            explicitInsertQueueRef.current.delete(id);
          }
        }
      }
    }

    lastLessonKeyRef.current = currentLessonKey;
    lastCourseUrlRef.current = activeUrl;
    lastCourseTitleRef.current = currentCourseTitleRef.current;

    if (!currentLessonKey || !activeUrl) {
      if (prevKey && !dirtyMarkdownRef.current.dirty) {
        const preserved = preservedRecoveryMarkdownForLesson(prevKey);
        syncLessonNoteRefsNow(prevKey, allocateClientSaveSeq(), preserved, prevTitle);
      }
      setMarkdown('');
      setMarkdownOwnerKey('');
      setSavedVaultPath(null);
      setSaveStatus('idle');
      setDraftConflict(null);
      setRecoveryDraft(null);
      setFailedImageInsert(null);
      dirtyMarkdownRef.current = {
        dirty: false,
        value: '',
        lessonKey: '',
        revision: 0,
        seq: peekClientSaveSeq(),
        epoch: saveQueue.createEpoch('', 0)
      };
      return;
    }

    let alive = true;
    const loadKey = currentLessonKey;
    const pendingDraft = saveQueue.getPendingDraft(loadKey);

    const loadFromDatabase = async (): Promise<void> => {
      let record: LessonNoteRecord | null;
      try {
        record = await onGetLessonNote(activeUrl);
      } catch (error) {
        if (!alive || lastLessonKeyRef.current !== loadKey || docEpochRef.current !== loadEpoch) {
          return;
        }
        const stagedOnError =
          loadingLessonRef.current &&
          loadingLessonRef.current.lessonKey === loadKey &&
          loadingLessonRef.current.epoch === loadEpoch
            ? loadingLessonRef.current
            : null;
        loadingLessonRef.current = null;
        const msg = error instanceof Error ? error.message : String(error) || '数据库读取失败';
        loadFailedLessonRef.current = { lessonKey: loadKey, epoch: loadEpoch, error: msg };
        if (stagedOnError && stagedOnError.pendingUserMarkdown !== null) {
          const failSeq = allocateClientSaveSeq();
          const errorMarkdown = mergeProtectedRecoveryMarkdown({
            dbMarkdown: '',
            recoveryMarkdown: stagedOnError.pendingRecoveryMarkdown,
            userMarkdown: stagedOnError.pendingUserMarkdown
          });
          writeDraftRecovery({
            lessonKey: loadKey,
            courseUrl: activeUrl,
            courseTitle: currentCourseTitleRef.current || formatLessonLabel('', activeUrl),
            markdown: errorMarkdown,
            revision: 0,
            seq: failSeq,
            savedAt: new Date().toISOString()
          });
        }
        setSaveStatus('idle');
        onToastRef.current('error', `读取当前笔记失败：${msg}（已暂停自动覆盖，草稿已本地保护）`);
        return;
      }
      if (!alive || lastLessonKeyRef.current !== loadKey || docEpochRef.current !== loadEpoch) {
        return;
      }
      loadFailedLessonRef.current = null;
      const staged =
        loadingLessonRef.current &&
        loadingLessonRef.current.lessonKey === loadKey &&
        loadingLessonRef.current.epoch === loadEpoch
          ? loadingLessonRef.current
          : null;
      const dbMd = record?.markdown ?? '';
      const loadedRev = record?.revision ?? 0;
      const loadedEpoch = saveQueue.createEpoch(loadKey, loadedRev);

      // Astra R1/R2 P0-3/P1-7: if user edited or captured while DB load was in flight,
      // merge staged edits cleanly onto B's true DB content, rebase undo history onto
      // `dbMd` so a single undo never wipes B's original content, and flush at B's
      // real revision (never saving A's text or fake revision 0).
      if (staged && staged.pendingUserMarkdown !== null) {
        const stagedMd = staged.pendingUserMarkdown;
        // Astra #02-11①: a crash-recovery copy must also be merged here; a
        // staged keystroke can never silently replace the recovered draft.
        const recoveredBeforeRead = staged.pendingRecoveryMarkdown
          ? { markdown: staged.pendingRecoveryMarkdown }
          : readDraftRecovery(loadKey);
        const mergedMd = mergeProtectedRecoveryMarkdown({
          dbMarkdown: dbMd,
          recoveryMarkdown: recoveredBeforeRead?.markdown ?? '',
          userMarkdown: stagedMd
        });
        const mergeSeq = allocateClientSaveSeq();
        dirtyMarkdownRef.current = {
          dirty: true,
          value: mergedMd,
          lessonKey: loadKey,
          revision: loadedRev,
          seq: mergeSeq,
          epoch: loadedEpoch
        };
        loadingLessonRef.current = null;
        editorRef.current?.rebaseHistory(dbMd, mergedMd);
        setMarkdown(mergedMd);
        setMarkdownOwnerKey(loadKey);
        rememberInsertedCardRefs(mergedMd);
        setSavedVaultPath(record?.vaultRelPath ?? null);
        setDraftConflict(null);
        setRecoveryDraft(null);
        const label =
          record?.courseTitle ||
          formatLessonLabel(currentCourseTitleRef.current, activeUrl) ||
          '当前伴看草稿';
        syncLessonNoteRefsNow(loadKey, mergeSeq, mergedMd, label);
        writeDraftRecovery({
          lessonKey: loadKey,
          courseUrl: activeUrl,
          courseTitle: record?.courseTitle || currentCourseTitleRef.current || label,
          markdown: mergedMd,
          revision: loadedRev,
          seq: mergeSeq,
          savedAt: new Date().toISOString()
        });
        setSaveStatus('saving');
        void flushLessonMarkdownRef.current(
          activeUrl,
          record?.courseTitle || currentCourseTitleRef.current,
          mergedMd,
          loadedEpoch,
          mergeSeq
        );
        setCaptureQueueTick((tick) => tick + 1);
        return;
      }

      // Never clobber local typing if the user already modified an already-loaded note.
      if (dirtyMarkdownRef.current.dirty && dirtyMarkdownRef.current.lessonKey === loadKey) {
        loadingLessonRef.current = null;
        setCaptureQueueTick((tick) => tick + 1);
        return;
      }
      // Astra #02-11①: read the crash recovery copy BEFORE publishing the DB
      // markdown. Otherwise a user keystroke in the same tick overwrites the
      // recovery key as "newer user input" and the crash draft is lost.
      const recovered = readDraftRecovery(loadKey);
      const hasDistinctRecovery = Boolean(
        recovered && recovered.markdown.trim() && recovered.markdown !== dbMd
      );
      if (hasDistinctRecovery && recovered) {
        // Lock editing until the user explicitly restores or discards the
        // recovery copy; never let a keystroke silently replace it.
        // Assign `dirtyMarkdownRef` BEFORE clearing `loadingLessonRef` or calling
        // setState so any synchronous effect flush sees the real DB revision/epoch.
        const recoverySyncSeq = allocateClientSaveSeq();
        dirtyMarkdownRef.current = {
          dirty: false,
          value: dbMd,
          lessonKey: loadKey,
          revision: loadedRev,
          seq: recoverySyncSeq,
          epoch: loadedEpoch
        };
        loadingLessonRef.current = null;
        setRecoveryDraft(recovered);
        setMarkdown(dbMd);
        setMarkdownOwnerKey(loadKey);
        rememberInsertedCardRefs(`${dbMd}\n${recovered.markdown}`);
        setSavedVaultPath(record?.vaultRelPath ?? null);
        setSaveStatus('saved');
        setDraftConflict(null);
        const protectedText = `${dbMd}\n${recovered.markdown}`;
        syncLessonNoteRefsNow(
          loadKey,
          recoverySyncSeq,
          protectedText,
          record?.courseTitle || currentCourseTitleRef.current
        );
        setCaptureQueueTick((tick) => tick + 1);
        return;
      }
      const loadSyncSeq = allocateClientSaveSeq();
      dirtyMarkdownRef.current = {
        dirty: false,
        value: dbMd,
        lessonKey: loadKey,
        // Use revision 0 for uncreated lessons so concurrent first writes across 2 windows cannot overwrite each other (R3).
        revision: loadedRev,
        seq: loadSyncSeq,
        epoch: loadedEpoch
      };
      loadingLessonRef.current = null;
      editorRef.current?.rebaseHistory(dbMd, dbMd);
      setMarkdown(dbMd);
      setMarkdownOwnerKey(loadKey);
      rememberInsertedCardRefs(dbMd);
      setSavedVaultPath(record?.vaultRelPath ?? null);
      setSaveStatus(dbMd ? 'saved' : 'idle');
      setDraftConflict(null);
      // P0-2 / Astra R9: include citations from any unpersisted recovery copy so a reload
      // never drops protection for a card that only exists in the recovery draft yet.
      const protectedText = dbMd;
      syncLessonNoteRefsNow(
        loadKey,
        loadSyncSeq,
        protectedText,
        record?.courseTitle || currentCourseTitleRef.current
      );
      // No distinct recovery copy: auto-remove only our own window's key or the
      // legacy unscoped key, never a foreign window's recovery draft (R3).
      if (
        recovered &&
        (!recovered.storageKey ||
          recovered.storageKey === recoveryStorageKey(loadKey) ||
          recovered.storageKey === `${DRAFT_RECOVERY_PREFIX}${loadKey}`)
      ) {
        clearDraftRecovery(loadKey, recovered.storageKey, recovered.seq);
      }
      setRecoveryDraft(null);
      setCaptureQueueTick((tick) => tick + 1);
    };

    if (pendingDraft) {
      // Astra R9: a prior panel mount still has queued/in-flight saves for this exact lesson.
      // Adopt its latest draft, epoch, and seq immediately without publishing stale empty refs,
      // then wait for the window queue to settle before reconciling with SQLite.
      setMarkdown(pendingDraft.markdown);
      setMarkdownOwnerKey(loadKey);
      rememberInsertedCardRefs(pendingDraft.markdown);
      setSaveStatus('saving');
      setDraftConflict(null);
      setRecoveryDraft(null);
      dirtyMarkdownRef.current = {
        dirty: true,
        value: pendingDraft.markdown,
        lessonKey: loadKey,
        revision: pendingDraft.epoch.baseRevision,
        seq: pendingDraft.clientSaveSeq,
        epoch: pendingDraft.epoch
      };
      void (async () => {
        await saveQueue.waitForLessonIdle(loadKey);
        if (!alive || lastLessonKeyRef.current !== loadKey || docEpochRef.current !== loadEpoch) {
          return;
        }
        // User already typed a newer draft in this remounted panel; leave it untouched.
        if (
          dirtyMarkdownRef.current.lessonKey === loadKey &&
          dirtyMarkdownRef.current.seq > pendingDraft.clientSaveSeq
        ) {
          return;
        }
        if (pendingDraft.epoch.aborted) {
          // A prior save (e.g. seq=12) conflicted or failed so seq=13 was skipped:
          // preserve the pending draft & its live citations and surface the conflict banner.
          const conflict = saveQueue.getEpochConflict(pendingDraft.epoch.epochId);
          if (conflict) {
            setDraftConflict(conflict);
          } else {
            const latestServer = await onGetLessonNote(activeUrl).catch(() => null);
            if (
              !alive ||
              lastLessonKeyRef.current !== loadKey ||
              docEpochRef.current !== loadEpoch
            ) {
              return;
            }
            if (latestServer) {
              setDraftConflict({
                serverNote: latestServer,
                message: '该讲笔记已在另一处更新，已保留你的草稿避免静默覆盖。'
              });
            }
          }
          setSaveStatus('idle');
          return;
        }
        // Pending chain succeeded: SQLite now holds the latest draft; mark clean so loadFromDatabase reconciles.
        if (
          dirtyMarkdownRef.current.lessonKey === loadKey &&
          dirtyMarkdownRef.current.seq === pendingDraft.clientSaveSeq
        ) {
          dirtyMarkdownRef.current.dirty = false;
        }
        await loadFromDatabase();
      })();
    } else {
      // Astra R1 P0-3: synchronously clear Lesson A's text and stage any edits typed
      // while Lesson B's DB record is still in flight.
      // Astra #02-11①: snapshot any undiscarded crash recovery draft BEFORE the
      // DB read begins so a keystroke can never silently overwrite it.
      const preloadedRecovery = readDraftRecovery(loadKey);
      const preloadedRecoveryMarkdown =
        preloadedRecovery && preloadedRecovery.markdown.trim() ? preloadedRecovery.markdown : '';
      setMarkdown('');
      setMarkdownOwnerKey(loadKey);
      setSavedVaultPath(null);
      setSaveStatus('idle');
      setDraftConflict(null);
      setRecoveryDraft(preloadedRecoveryMarkdown ? preloadedRecovery : null);
      if (preloadedRecoveryMarkdown) {
        syncLessonNoteRefsNow(
          loadKey,
          allocateClientSaveSeq(),
          preloadedRecoveryMarkdown,
          currentCourseTitleRef.current
        );
      }
      dirtyMarkdownRef.current = {
        dirty: false,
        value: '',
        lessonKey: loadKey,
        revision: 0,
        seq: peekClientSaveSeq(),
        epoch: saveQueue.createEpoch(loadKey, 0)
      };
      loadingLessonRef.current = {
        lessonKey: loadKey,
        epoch: loadEpoch,
        courseUrl: activeUrl,
        courseTitle: currentCourseTitleRef.current,
        pendingUserMarkdown: null,
        pendingRecoveryMarkdown: preloadedRecoveryMarkdown
      };
      void loadFromDatabase();
    }
    return () => {
      alive = false;
    };
  }, [
    currentLessonKey,
    onGetLessonNote,
    rememberInsertedCardRefs,
    saveQueue,
    syncLessonNoteRefsNow
  ]);

  // Flush any pending unsaved Markdown draft on unmount or window close (R3):
  // synchronously persist a recovery copy BEFORE firing async IPC so unload interruption never loses keystrokes.
  useEffect(() => {
    const flushNow = (): void => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (dirtyMarkdownRef.current.dirty && lastCourseUrlRef.current) {
        const snapshot = dirtyMarkdownRef.current;
        const targetUrl = lastCourseUrlRef.current;
        const targetTitle = lastCourseTitleRef.current || formatLessonLabel('', targetUrl);
        syncLessonNoteRefsNow(snapshot.lessonKey, snapshot.seq, snapshot.value, targetTitle);
        const flushEpoch =
          snapshot.epoch ?? saveQueue.createEpoch(snapshot.lessonKey, snapshot.revision);
        writeDraftRecovery({
          lessonKey: snapshot.lessonKey,
          courseUrl: targetUrl,
          courseTitle: targetTitle,
          markdown: snapshot.value,
          revision: flushEpoch.baseRevision,
          seq: snapshot.seq,
          savedAt: new Date().toISOString()
        });
        // Astra R1/R2 P0-3: if the lesson's DB record has not resolved yet or
        // failed to read, persist only the recovery copy rather than firing a
        // blind revision-0 CAS write that could overwrite existing content.
        if (
          loadingLessonRef.current?.lessonKey === snapshot.lessonKey ||
          loadFailedLessonRef.current?.lessonKey === snapshot.lessonKey
        ) {
          return;
        }
        const day = captureDayRef.current;
        void saveQueue
          .enqueue({
            epoch: flushEpoch,
            clientSaveSeq: snapshot.seq,
            courseUrl: targetUrl,
            courseTitle: targetTitle,
            markdown: snapshot.value,
            ...(day ? { day } : {}),
            save: (input) => onSaveLessonNoteRef.current(input)
          })
          .then((outcome) => {
            if (outcome.ok && outcome.sent) {
              clearDraftRecovery(snapshot.lessonKey, undefined, snapshot.seq);
              if (dirtyMarkdownRef.current.seq === snapshot.seq) {
                dirtyMarkdownRef.current.dirty = false;
              }
            }
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener('beforeunload', flushNow);
    return () => {
      window.removeEventListener('beforeunload', flushNow);
      flushNow();
    };
  }, [saveQueue, syncLessonNoteRefsNow]);

  const handleMarkdownChange = (nextValue: string, options?: { immediate?: boolean }): void => {
    rememberInsertedCardRefs(nextValue);
    const activeLessonKey = currentLessonKey;
    const prevValue =
      dirtyMarkdownRef.current.lessonKey === activeLessonKey
        ? dirtyMarkdownRef.current.value
        : displayedMarkdown;
    const prevRefs = extractActiveCardRefs(prevValue, '');
    const nextRefs = extractActiveCardRefs(nextValue, '');
    // Compare reference ID sets (not just counts) so substituting X -> Y in one paste is detected (Astra P0-2).
    const prevRefIds = new Set(prevRefs.map((ref) => ref.cardId));
    const nextRefIds = new Set(nextRefs.map((ref) => ref.cardId));
    const refsChanged =
      prevRefIds.size !== nextRefIds.size || [...nextRefIds].some((id) => !prevRefIds.has(id));
    const addedCardRef = nextRefs.some((ref) => !prevRefIds.has(ref.cardId));
    const nextSeq = allocateClientSaveSeq();
    const lessonLabel = formatLessonLabel(currentCourseTitle, currentCourseUrl) || '当前伴看草稿';

    // Astra #02-11①: while a crash-recovery draft is awaiting restore/discard
    // (including the synchronous window before the DB read resolves), typing
    // must never overwrite it with a lower-value baseline edit.
    const loadingRecovery =
      loadingLessonRef.current &&
      loadingLessonRef.current.lessonKey === activeLessonKey &&
      loadingLessonRef.current.epoch === docEpochRef.current
        ? loadingLessonRef.current.pendingRecoveryMarkdown
        : '';
    // Also read storage synchronously: a keystroke in the very first render,
    // before the load effect has run, must not overwrite a crash draft either.
    const preEffectRecovery = recoveryRestoreRef.current
      ? null
      : readDraftRecovery(activeLessonKey);
    // Only a draft this editing session did NOT just write counts as a crash
    // recovery copy (our own keystroke receipts share the current dirty seq),
    // and only our own/legacy window key is at risk of being overwritten here.
    const preEffectProtectsRecovery = Boolean(
      preEffectRecovery &&
      preEffectRecovery.markdown.trim() &&
      preEffectRecovery.seq !== dirtyMarkdownRef.current.seq &&
      (!preEffectRecovery.storageKey ||
        preEffectRecovery.storageKey === recoveryStorageKey(activeLessonKey) ||
        preEffectRecovery.storageKey === `${DRAFT_RECOVERY_PREFIX}${activeLessonKey}`)
    );
    const protectedRecovery =
      recoveryDraft && recoveryDraft.lessonKey === activeLessonKey
        ? recoveryDraft.markdown
        : loadingRecovery || (preEffectProtectsRecovery ? (preEffectRecovery?.markdown ?? '') : '');
    if (
      protectedRecovery.trim() &&
      !recoveryRestoreRef.current &&
      nextValue !== displayedMarkdown &&
      !nextValue.includes(protectedRecovery)
    ) {
      onToast('info', '检测到未处理的崩溃恢复草稿：请先恢复或丢弃，再继续编辑');
      return;
    }

    // Astra R1 P0-3: if the lesson's DB record is still loading, stage the user's
    // fresh typing/captures locally without flushing at a fake revision 0; once
    // `getLessonNote` resolves, it merges onto the true DB content & revision.
    if (
      loadingLessonRef.current &&
      loadingLessonRef.current.lessonKey === activeLessonKey &&
      loadingLessonRef.current.epoch === docEpochRef.current
    ) {
      loadingLessonRef.current.pendingUserMarkdown = nextValue;
      setMarkdown(nextValue);
      setMarkdownOwnerKey(activeLessonKey);
      if (!loadingLessonRef.current.pendingRecoveryMarkdown) setRecoveryDraft(null);
      dirtyMarkdownRef.current = {
        ...dirtyMarkdownRef.current,
        dirty: true,
        value: nextValue,
        lessonKey: activeLessonKey,
        seq: nextSeq
      };
      if (activeLessonKey && (refsChanged || nextRefs.length > 0)) {
        syncLessonNoteRefsNow(activeLessonKey, nextSeq, nextValue, lessonLabel);
      }
      if (activeLessonKey && currentCourseUrl) {
        const writeMarkdown = loadingLessonRef.current.pendingRecoveryMarkdown
          ? mergeProtectedRecoveryMarkdown({
              dbMarkdown: '',
              recoveryMarkdown: loadingLessonRef.current.pendingRecoveryMarkdown,
              userMarkdown: nextValue
            })
          : nextValue;
        writeDraftRecovery({
          lessonKey: activeLessonKey,
          courseUrl: currentCourseUrl,
          courseTitle: currentCourseTitle || formatLessonLabel('', currentCourseUrl),
          markdown: writeMarkdown,
          revision: 0,
          seq: nextSeq,
          savedAt: new Date().toISOString()
        });
      }
      setSaveStatus('saving');
      return;
    }

    // Astra R2 P0-3: if DB load failed with an error (distinct from null / not found),
    // preserve edits locally in recovery storage without blind revision-0 writes.
    if (
      loadFailedLessonRef.current &&
      loadFailedLessonRef.current.lessonKey === activeLessonKey &&
      loadFailedLessonRef.current.epoch === docEpochRef.current
    ) {
      setMarkdown(nextValue);
      setMarkdownOwnerKey(activeLessonKey);
      dirtyMarkdownRef.current = {
        ...dirtyMarkdownRef.current,
        dirty: true,
        value: nextValue,
        lessonKey: activeLessonKey,
        seq: nextSeq
      };
      if (activeLessonKey && (refsChanged || nextRefs.length > 0)) {
        syncLessonNoteRefsNow(activeLessonKey, nextSeq, nextValue, lessonLabel);
      }
      if (activeLessonKey && currentCourseUrl) {
        writeDraftRecovery({
          lessonKey: activeLessonKey,
          courseUrl: currentCourseUrl,
          courseTitle: currentCourseTitle || formatLessonLabel('', currentCourseUrl),
          markdown: nextValue,
          revision: 0,
          seq: nextSeq,
          savedAt: new Date().toISOString()
        });
      }
      setSaveStatus('idle');
      return;
    }

    const existingDraft = dirtyMarkdownRef.current;
    const editEpoch =
      existingDraft.epoch && existingDraft.lessonKey === activeLessonKey
        ? existingDraft.epoch
        : saveQueue.createEpoch(activeLessonKey, 0);
    setMarkdown(nextValue);
    setMarkdownOwnerKey(activeLessonKey);
    // Astra R9: once the user edits a newer draft (overwriting the recovery key with a higher seq),
    // dismiss any stale recovery banner so clicking its old "discard" action cannot erase the new draft.
    setRecoveryDraft(null);
    dirtyMarkdownRef.current = {
      dirty: true,
      value: nextValue,
      lessonKey: activeLessonKey,
      revision: editEpoch.baseRevision,
      seq: nextSeq,
      epoch: editEpoch
    };
    if (activeLessonKey && (refsChanged || nextRefs.length > 0)) {
      // P0-2: live ref registration is decoupled from the CAS save queue and fires at 0ms.
      syncLessonNoteRefsNow(activeLessonKey, nextSeq, nextValue, lessonLabel);
    }
    if (activeLessonKey && currentCourseUrl) {
      writeDraftRecovery({
        lessonKey: activeLessonKey,
        courseUrl: currentCourseUrl,
        courseTitle: currentCourseTitle || formatLessonLabel('', currentCourseUrl),
        markdown: nextValue,
        revision: editEpoch.baseRevision,
        seq: nextSeq,
        savedAt: new Date().toISOString()
      });
    }
    setSaveStatus('saving');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    if (!currentCourseUrl) return;
    const snapUrl = currentCourseUrl;
    const snapTitle = currentCourseTitle;
    if (addedCardRef || options?.immediate) {
      // Immediately flush whenever a `studydesk-card:<id>` reference is inserted or pasted so another window
      // deleting that card within 650ms sees the persisted reference in SQLite (D13).
      saveTimerRef.current = null;
      void flushLessonMarkdown(snapUrl, snapTitle, nextValue, editEpoch, nextSeq);
      return;
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushLessonMarkdown(snapUrl, snapTitle, nextValue, editEpoch, nextSeq);
    }, 650);
  };

  const insertSnippetIntoEditor = (
    snippet: string,
    options?: { immediate?: boolean; blockLevel?: boolean }
  ): void => {
    const editor = editorRef.current;
    if (editor) {
      editor.insertSnippet(snippet, options);
      return;
    }
    const base =
      dirtyMarkdownRef.current.lessonKey === currentLessonKey
        ? dirtyMarkdownRef.current.value
        : displayedMarkdown;
    const inserted = insertSnippetAtOffset(base, base.length, base.length, snippet, {
      blockLevel: options?.blockLevel ?? false
    });
    handleMarkdownChange(inserted.markdown, options);
  };

  const insertCurrentTimestamp = (): void => {
    const secs = readCurrentSeconds();
    insertSnippetIntoEditor(`[${formatAnchor(secs)}] `);
  };

  const effectiveShortcutsRef = useRef(effectiveShortcuts);
  const saveFnRef = useRef<(() => void) | null>(null);
  const insertTsFnRef = useRef<(() => void) | null>(null);
  insertTsFnRef.current = insertCurrentTimestamp;

  useEffect(() => {
    effectiveShortcutsRef.current = effectiveShortcuts;
  }, [effectiveShortcuts]);
  useEffect(() => {
    saveFnRef.current = saveLessonMarkdownNow;
  });

  useEffect(() => {
    const runCommand = (commandId: string): void => {
      if (commandId === 'notes.saveNote') saveFnRef.current?.();
      else if (commandId === 'notes.insertTimestamp') insertTsFnRef.current?.();
      else if (commandId === 'notes.toggleSourceMode') setSourceMode((prev) => !prev);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (
        (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
      )
        return;
      if (event.target instanceof Element && event.target.closest('.vault-module')) return;
      const bindings = effectiveShortcutsRef.current;
      const command = resolveNoteEditorShortcutCommand(
        event,
        {
          save: bindings['notes.saveNote'],
          timestamp: bindings['notes.insertTimestamp'],
          toggleSource: bindings['notes.toggleSourceMode']
        },
        { disableTimestamp: false }
      );
      if (!command) return;
      event.preventDefault();
      event.stopPropagation();
      if (command === 'save') runCommand('notes.saveNote');
      else if (command === 'timestamp') runCommand('notes.insertTimestamp');
      else runCommand('notes.toggleSourceMode');
    };
    const onCustomCommand = (event: Event): void => {
      const commandId = (event as CustomEvent<{ commandId?: string }>).detail?.commandId;
      if (commandId) runCommand(commandId);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('studydesk:shortcut-command', onCustomCommand);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('studydesk:shortcut-command', onCustomCommand);
    };
  }, []);

  const handleInsertCardToMarkdown = (card: CardDto): void => {
    const lines: string[] = [];
    if (card.imageUrl) {
      lines.push(buildInlineImageMarkdown(card));
    }
    lines.push(`- [${card.anchor}] ${card.note.trim() || '关键画面摘录'}`);
    if (card.transcript.length > 0) {
      lines.push(`  > ${card.transcript.map((seg) => seg.text).join(' ')}`);
    }
    const snippet = lines.join('\n');
    rememberInsertedCardRefs(snippet);
    if (viewMode === 'cards') {
      setViewMode('notes');
      const inserted = insertSnippetAtOffset(markdown, markdown.length, markdown.length, snippet, {
        blockLevel: true
      });
      // Single immediate flush via handleMarkdownChange avoids concurrent duplicate CAS saves (RC-BLOCKER-01).
      handleMarkdownChange(inserted.markdown, { immediate: true });
    } else {
      insertSnippetIntoEditor(snippet, { immediate: true, blockLevel: true });
    }
    onToast('success', `已将 ${card.anchor} 截图与摘录引用进当前笔记`);
  };

  // Pass live unsaved `studydesk-card:<id>` refs on card deletion to close the 650ms debounce gap (D13).
  const handleDeleteCardWithLiveRefs = useCallback(
    (cardId: string, options?: CardDeleteOptions): Promise<CardDeleteResult> => {
      const label = formatLessonLabel(currentCourseTitle, currentCourseUrl) || '当前伴看笔记';
      const liveRefs = extractActiveCardRefs(dirtyMarkdownRef.current.value || markdown, label);
      // Astra #02-11②: a card cited only by an undiscarded crash-recovery draft
      // must still prompt for confirmation instead of being silently deleted.
      const protectedRefs = recoveryProtectedCardDeleteRefs(cardId, liveRefs);
      return onDeleteCard(cardId, {
        ...(options ?? {}),
        ...(protectedRefs.length > 0 ? { activeNoteRefs: protectedRefs } : {})
      });
    },
    [currentCourseTitle, currentCourseUrl, markdown, onDeleteCard]
  );

  const handleToggleRecentNotes = (): void => {
    if (!onListLessonNotes) return;
    if (activeModal === 'recent') {
      setActiveModal(null);
      return;
    }
    setActiveModal('recent');
    setLoadingRecent(true);
    void onListLessonNotes()
      .then((list) => {
        setRecentNotes(list.filter((item) => item.markdown.trim().length > 0).slice(0, 12));
      })
      .finally(() => setLoadingRecent(false));
  };

  const openRecentNotesFromMenu = (): void => {
    setMoreMenuOpen(false);
    handleToggleRecentNotes();
  };

  const handleJumpRecentNote = (note: LessonNoteRecord): void => {
    setActiveModal(null);
    if (!note.courseUrl) return;
    if (isSameLessonUrl(note.courseUrl, currentCourseUrl)) {
      editorRef.current?.focus();
      return;
    }
    void onOpenCourse?.(note.courseUrl);
  };

  const saveLessonMarkdownNow = (): void => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!currentCourseUrl) return;
    // Astra R1 P0-3: while initial DB load is still in flight, stage instead of
    // writing at fake revision 0; loadFromDatabase flushes with the real revision.
    if (
      loadingLessonRef.current &&
      loadingLessonRef.current.lessonKey === currentLessonKey &&
      loadingLessonRef.current.epoch === docEpochRef.current
    ) {
      loadingLessonRef.current.pendingUserMarkdown = displayedMarkdown;
      onToast('info', '正在读取当前笔记，读取完成后将自动保存');
      return;
    }
    if (
      loadFailedLessonRef.current &&
      loadFailedLessonRef.current.lessonKey === currentLessonKey &&
      loadFailedLessonRef.current.epoch === docEpochRef.current
    ) {
      onToast(
        'error',
        `当前笔记读取曾失败（${loadFailedLessonRef.current.error}），为防覆盖已有内容已暂停自动写入，草稿已本地保护`
      );
      return;
    }
    const manualSeq = allocateClientSaveSeq();
    const existingDraft = dirtyMarkdownRef.current;
    const editEpoch =
      existingDraft.epoch && existingDraft.lessonKey === currentLessonKey
        ? existingDraft.epoch
        : saveQueue.createEpoch(currentLessonKey, 0);
    dirtyMarkdownRef.current = {
      ...existingDraft,
      value: displayedMarkdown,
      lessonKey: currentLessonKey,
      revision: editEpoch.baseRevision,
      seq: manualSeq,
      epoch: editEpoch
    };
    void flushLessonMarkdown(
      currentCourseUrl,
      currentCourseTitle,
      displayedMarkdown,
      editEpoch,
      manualSeq
    ).then((ok) => {
      if (ok) onToast('success', '当前笔记已保存');
      else onToast('error', '当前笔记未能保存（存在版本冲突或写入异常），草稿已保留');
    });
  };

  const openVaultSave = (): void => {
    setActiveModal('vault');
    setVaultConflict(null);
    const label = formatLessonLabel(currentCourseTitle, currentCourseUrl);
    // Always populate fresh course/lesson defaults for the current lesson (Round 1 P0-1).
    setVaultCourse(label);
    setVaultLesson(label);
  };

  const performVaultSave = async (mode: 'create' | 'new_copy' | 'overwrite'): Promise<void> => {
    if (draftConflict) {
      onToast('error', '请先处理当前笔记的版本冲突，再存入 Vault');
      return;
    }
    if (!markdown.trim()) {
      onToast('error', '笔记内容为空，先写几行再存入 Vault');
      return;
    }
    if (!vaultSubject.trim() || !vaultCourse.trim() || !vaultLesson.trim()) {
      onToast('error', '请填写分类、来源与标题');
      return;
    }
    const snapLessonKey = currentLessonKey;
    const snapSeq = dirtyMarkdownRef.current.seq;
    const snapEpoch = dirtyMarkdownRef.current.epoch;
    const exportedMarkdown = markdown;
    const targetKey = `${vaultSubject.trim()}/${vaultCourse.trim()}/${vaultLesson.trim()}`;
    const expectedHash =
      mode === 'overwrite' && vaultConflict?.targetKey === targetKey
        ? vaultConflict.existingHash
        : undefined;
    setSavingVault(true);
    try {
      const res = await onSaveLessonNoteToVault({
        courseUrl: currentCourseUrl,
        subject: vaultSubject.trim(),
        course: vaultCourse.trim(),
        lesson: vaultLesson.trim(),
        markdown: exportedMarkdown,
        mode,
        overwrite: mode === 'overwrite',
        ...(expectedHash ? { expectedHash } : {})
      });
      if (res.ok) {
        if (dirtyMarkdownRef.current.lessonKey !== snapLessonKey) return;
        if (res.relPath) setSavedVaultPath(res.relPath);
        // P0-1: ONLY advance baseline revision if returned DB markdown matches what we exported!
        // If another window saved a newer draft (revision 2 with different text), NEVER blindly adopt
        // its revision while keeping our stale text — surface conflict instead so Window B is never overwritten.
        if (res.note && typeof res.note.revision === 'number') {
          const decision = decideVaultBaselineAdoption({
            exportedMarkdown,
            serverNote: res.note,
            currentRevision: dirtyMarkdownRef.current.revision,
            dirtySeq: dirtyMarkdownRef.current.seq,
            snapshotSeq: snapSeq
          });
          if (dirtyMarkdownRef.current.epoch === snapEpoch && snapEpoch !== null) {
            if (decision === 'adopt') {
              const adoptedEpoch = saveQueue.createEpoch(snapLessonKey, res.note.revision);
              saveQueue.abortEpoch(snapEpoch);
              dirtyMarkdownRef.current = {
                ...dirtyMarkdownRef.current,
                revision: res.note.revision,
                epoch: adoptedEpoch
              };
              setDraftConflict(null);
            } else if (decision === 'conflict') {
              setDraftConflict({
                serverNote: res.note,
                message: '该讲笔记已在另一处更新，已保留你的草稿并拒绝旧版本覆盖'
              });
            }
          }
        }
        setVaultConflict(null);
        setActiveModal(null);
      } else if (res.conflict) {
        const cleanMsg =
          res.error && !res.error.includes('expectedHash') && !res.error.includes('mode:')
            ? res.error
            : 'Vault 中已存在同名不同内容文件（可能来自上一讲或在 Obsidian 中修改过），请选择另存为新副本或确认覆盖。';
        setVaultConflict({
          existingRelPath: res.existingRelPath || targetKey,
          existingHash: res.existingHash,
          targetKey,
          message: cleanMsg
        });
      }
    } finally {
      setSavingVault(false);
    }
  };

  const submitSaveToVault = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await performVaultSave('create');
  };

  const insertInlineImagePayload = async (
    payload: { dataUrl: string } | { filePath: string; dataUrlFallback: string },
    originOverride?: {
      lessonKey: string;
      docEpoch: number;
      courseUrl: string;
      courseTitle: string;
      anchorSeconds: number;
    }
  ): Promise<boolean> => {
    const dataUrl = 'dataUrl' in payload ? payload.dataUrl : payload.dataUrlFallback;
    if ('dataUrl' in payload) {
      const validation = validateInlineImageDataUrl(dataUrl);
      if (!validation.ok) {
        onToast('error', validation.error ?? '图片格式不受支持');
        return false;
      }
    }
    const targetCourseUrl = originOverride?.courseUrl ?? currentCourseUrl;
    const targetCourseTitle = originOverride?.courseTitle ?? currentCourseTitle;
    const targetLessonKey = originOverride?.lessonKey ?? currentLessonKey;
    const targetDocEpoch = originOverride?.docEpoch ?? docEpochRef.current;
    const anchorSeconds = originOverride?.anchorSeconds ?? readCurrentSeconds();
    if (!targetCourseUrl || !targetLessonKey) {
      onToast('error', '先打开一个媒体页，再把图片内嵌进伴看笔记');
      return false;
    }
    const isStillOnTargetDoc = (): boolean =>
      lastLessonKeyRef.current === targetLessonKey && docEpochRef.current === targetDocEpoch;
    if (!isStillOnTargetDoc()) return false;

    const anchorLabel = formatAnchor(anchorSeconds);
    const bridge = getStudyDeskCompat();
    let snippet = '';
    let insertedCard: CardDto | null = null;
    if (bridge?.insertInlineImageCard) {
      inlineInsertBusyRef.current = true;
      let failureMessage = '';
      try {
        const raw = await bridge.insertInlineImageCard({
          ...('filePath' in payload ? { filePath: payload.filePath } : { dataUrl }),
          courseUrl: targetCourseUrl,
          courseTitle: targetCourseTitle,
          anchorSeconds,
          note: `笔记插图 · ${
            targetCourseTitle || formatLessonLabel('', targetCourseUrl) || '当前来源'
          }`
        });
        // Astra R1 P1-9: verify lesson + document epoch after EVERY await.
        if (!isStillOnTargetDoc()) return false;
        const normalized = normalizeInlineImageInsertResult(raw, {
          dataUrl,
          courseUrl: targetCourseUrl,
          courseTitle: targetCourseTitle,
          anchorSeconds,
          anchorLabel
        });
        if (normalized.ok && normalized.cardId) {
          snippet = `![${anchorLabel} 截图](studydesk-card:${normalized.cardId})`;
          insertedCard = normalized.card ?? null;
        } else {
          failureMessage = normalized.error || '图片卡片持久化失败';
        }
      } catch (error) {
        failureMessage =
          error instanceof Error ? error.message : String(error) || '图片卡片持久化失败';
      } finally {
        inlineInsertBusyRef.current = false;
        setCaptureQueueTick((tick) => tick + 1);
      }
      // Astra R1 P1-9: NEVER leak into another lesson after await/catch, and NEVER
      // silently dump a raw `data:image/...` URL into Markdown when the persistence
      // bridge exists and rejected; instead offer an explicit origin-preserving retry.
      if (!isStillOnTargetDoc()) return false;
      if (!snippet) {
        const errorText = failureMessage || '图片卡片保存失败，请重试';
        setFailedImageInsert({
          lessonKey: targetLessonKey,
          docEpoch: targetDocEpoch,
          dataUrl,
          courseUrl: targetCourseUrl,
          courseTitle: targetCourseTitle,
          anchorSeconds,
          error: errorText
        });
        onToast('error', `插入图片失败：${errorText}`);
        return false;
      }
      setFailedImageInsert(null);
      onToast('success', `已插入 ${anchorLabel} 图片卡片`);
    } else if (!('filePath' in payload)) {
      // Legacy / browser-only environments without Electron bridge.
      if (!isStillOnTargetDoc()) return false;
      snippet = `![${anchorLabel} 截图](${dataUrl})`;
      onToast('info', '图片卡片接口未就绪，已用内嵌图片兜底插入（点击图片可跳回当前时刻）');
    }
    if (!snippet) {
      onToast('error', '图片卡片接口未就绪，无法插入本地路径图片');
      return false;
    }
    if (!isStillOnTargetDoc()) return false;
    if (insertedCard) {
      const card = insertedCard;
      setExtraCards((prev) => {
        if (prev.has(card.id)) return prev;
        const next = new Map(prev);
        next.set(card.id, card);
        return next;
      });
    }
    rememberInsertedCardRefs(snippet);
    insertSnippetIntoEditor(snippet, { immediate: true, blockLevel: true });
    return true;
  };

  const handlePasteImageFile = async (file: File): Promise<void> => {
    const validation = validateInlineImageFile(file);
    if (!validation.ok) {
      onToast('error', validation.error ?? '图片格式不受支持');
      return;
    }
    // Capture origin + doc epoch BEFORE async FileReader await (Astra R1 P1-9).
    const originSnapshot = {
      lessonKey: currentLessonKey,
      docEpoch: docEpochRef.current,
      courseUrl: currentCourseUrl,
      courseTitle: currentCourseTitle,
      anchorSeconds: readCurrentSeconds()
    };
    setImageBusy(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (
        lastLessonKeyRef.current !== originSnapshot.lessonKey ||
        docEpochRef.current !== originSnapshot.docEpoch
      ) {
        return;
      }
      await insertInlineImagePayload({ dataUrl }, originSnapshot);
    } catch (error) {
      if (
        lastLessonKeyRef.current === originSnapshot.lessonKey &&
        docEpochRef.current === originSnapshot.docEpoch
      ) {
        onToast('error', error instanceof Error ? error.message : '读取图片失败');
      }
    } finally {
      setImageBusy(false);
    }
  };

  const handlePasteImagePath = async (filePath: string): Promise<void> => {
    const originSnapshot = {
      lessonKey: currentLessonKey,
      docEpoch: docEpochRef.current,
      courseUrl: currentCourseUrl,
      courseTitle: currentCourseTitle,
      anchorSeconds: readCurrentSeconds()
    };
    setImageBusy(true);
    try {
      await insertInlineImagePayload({ filePath, dataUrlFallback: '' }, originSnapshot);
    } catch (error) {
      onToast('error', error instanceof Error ? error.message : '读取图片路径失败');
    } finally {
      setImageBusy(false);
    }
  };

  const handlePickInlineImage = (): void => {
    if (imageBusy) return;
    imageInputRef.current?.click();
  };

  const handleInlineImageInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const validation = validateInlineImageFile(file);
    if (!validation.ok) {
      onToast('error', validation.error ?? '图片格式不受支持');
      return;
    }
    void handlePasteImageFile(file);
  };

  const captureDay = state?.captureDay || state?.day || '';
  const viewModeRef = useRef<NotesPaneTab>(viewMode);
  viewModeRef.current = viewMode;

  const controllerQueueManaged = pendingNoteInserts !== undefined;

  // Legacy fallback: when rendered without the controller-managed queue,
  // accept explicit `autoInsertNote: true` payloads via `focusRequest`.
  useEffect(() => {
    if (controllerQueueManaged) return;
    if (!focusRequest || focusRequest.autoInsertNote !== true) return;
    if (!focusRequest.cardId || focusRequest.nonce === lastProcessedFocusNonceRef.current) return;
    lastProcessedFocusNonceRef.current = focusRequest.nonce;
    if (insertedCardIdsRef.current.has(focusRequest.cardId)) return;
    const targetLessonKey =
      canonicalizeLessonUrl(focusRequest.courseUrl ?? '') || currentLessonKey;
    const existing = explicitInsertQueueRef.current.get(focusRequest.cardId);
    if (existing && existing.lessonKey === targetLessonKey) return;
    explicitInsertQueueRef.current.set(focusRequest.cardId, {
      cardId: focusRequest.cardId,
      lessonKey: targetLessonKey,
      nonce: focusRequest.nonce,
      ...(focusRequest.courseUrl ? { courseUrl: focusRequest.courseUrl } : {}),
      ...(focusRequest.anchor ? { anchor: focusRequest.anchor } : {})
    });
    setCaptureQueueTick((value) => value + 1);
  }, [controllerQueueManaged, currentLessonKey, focusRequest]);

  // Item #244 / Item 318: merge explicit capture queue (primary, controller-owned)
  // with the same-day `cards` diff fallback queue, enforce strict idempotency,
  // consume handled entries explicitly, and surface readOnly recovery refusal once.
  useEffect(() => {
    const cards = cardsState.cards;
    const cardsDay = cardsState.day || '';
    const prevCardsDay = captureSeenRef.current.cardsDay;
    const seenResult = advanceCaptureSeenState({
      seen: captureSeenRef.current,
      cards,
      cardsDay,
      captureDay
    });
    captureSeenRef.current = seenResult.nextSeen;

    const canCaptureToday = seenResult.canCaptureToday;
    if (prevCardsDay !== cardsDay) {
      pendingAutoCapturesRef.current = pendingAutoCapturesRef.current.filter(
        (item) => item.lessonKey === currentLessonKey && item.day === cardsDay
      );
    }

    const queuedIds = new Set(pendingAutoCapturesRef.current.map((item) => item.cardId));
    for (const card of seenResult.newCards) {
      if (!canCaptureToday || !currentCourseUrl || !currentLessonKey) continue;
      if (insertedCardIdsRef.current.has(card.id) || queuedIds.has(card.id)) continue;
      if (!isEligibleAutoInsertCaptureCard(card, currentCourseUrl)) continue;
      pendingAutoCapturesRef.current.push({
        lessonKey: currentLessonKey,
        day: cardsDay,
        cardId: card.id,
        card
      });
      queuedIds.add(card.id);
    }

    // Hold queued captures while a paste/toolbar inline image upload or the
    // lesson's initial DB read is in flight; completion bumps `captureQueueTick`.
    if (inlineInsertBusyRef.current) return;
    if (!currentCourseUrl || !currentLessonKey) return;
    if (
      loadingLessonRef.current?.lessonKey === currentLessonKey ||
      loadFailedLessonRef.current?.lessonKey === currentLessonKey
    ) {
      return;
    }

    const currentMarkdown =
      dirtyMarkdownRef.current.lessonKey === currentLessonKey
        ? dirtyMarkdownRef.current.value
        : displayedMarkdown;

    const explicitEntries: ReadonlyArray<PendingNoteInsertEntry> = controllerQueueManaged
      ? (pendingNoteInserts ?? [])
      : [...explicitInsertQueueRef.current.values()];

    const consumeExplicitEntry = (target: { lessonKey: string; cardId: string }): void => {
      if (controllerQueueManaged) {
        onConsumePendingNoteInsert?.(target);
      } else {
        explicitInsertQueueRef.current.delete(target.cardId);
      }
    };

    const recoveryLocked = notesEditorRecoveryLock({
      recoveryMarkdown: recoveryDraft?.markdown,
      recoveryLessonKey: recoveryDraft?.lessonKey,
      currentLessonKey,
      restoring: recoveryRestoreRef.current
    });

    const plan = planPendingCaptureDrain({
      explicitEntries,
      fallbackEntries: pendingAutoCapturesRef.current,
      cards,
      extraCards,
      currentLessonKey,
      currentCourseUrl,
      cardsDay,
      canCaptureToday,
      currentMarkdown,
      insertedCardIds: insertedCardIdsRef.current,
      recoveryLocked,
      notifiedReadOnlyIds: notifiedReadOnlyIdsRef.current
    });

    for (const cardId of plan.alreadyReferencedIds) {
      insertedCardIdsRef.current.add(cardId);
    }
    for (const target of plan.consumeExplicit) {
      consumeExplicitEntry(target);
    }
    for (const cardId of plan.fetchCardIds) {
      if (pendingCardFetchRef.current.has(cardId)) continue;
      pendingCardFetchRef.current.add(cardId);
      void getCardByIdCompat(cardId).then((fetched) => {
        const dto =
          fetched && typeof fetched === 'object' && 'id' in fetched
            ? (fetched as CardDto)
            : null;
        if (!dto || !dto.imageUrl) return;
        setExtraCards((prev) => {
          if (prev.has(dto.id)) return prev;
          const next = new Map(prev);
          next.set(dto.id, dto);
          return next;
        });
        setCaptureQueueTick((value) => value + 1);
      });
    }
    pendingAutoCapturesRef.current = plan.remainingFallback;

    if (recoveryLocked) {
      for (const card of plan.readOnlyNotifyCards) {
        notifiedReadOnlyIdsRef.current.add(card.id);
        const anchor = card.anchor || formatAnchor(card.anchorSeconds);
        onToast('info', formatCaptureReadOnlyToast(anchor));
      }
      return;
    }

    const toInsert = plan.toInsert;
    if (toInsert.length === 0) return;

    const combinedSnippet = toInsert.map((card) => buildInlineImageMarkdown(card)).join('\n\n');
    const activeTab = viewModeRef.current;
    const insertSelection =
      activeTab === 'notes' && editorRef.current?.getSelection
        ? editorRef.current.getSelection()
        : null;
    const needsBlankSeparator =
      currentMarkdown.trim().length > 0 &&
      (!insertSelection || insertSelection.start === currentMarkdown.length) &&
      !currentMarkdown.endsWith('\n\n');
    const snippetToInsert = needsBlankSeparator ? `\n${combinedSnippet}` : combinedSnippet;
    let didInsert = false;
    if (activeTab === 'notes' && editorRef.current) {
      didInsert = editorRef.current.insertSnippet(snippetToInsert, {
        immediate: true,
        blockLevel: true
      });
    } else {
      const inserted = insertSnippetAtOffset(
        currentMarkdown,
        currentMarkdown.length,
        currentMarkdown.length,
        snippetToInsert,
        { blockLevel: true }
      );
      handleMarkdownChange(inserted.markdown, { immediate: true });
      didInsert = true;
    }
    const afterMarkdown =
      dirtyMarkdownRef.current.lessonKey === currentLessonKey
        ? dirtyMarkdownRef.current.value
        : displayedMarkdown;
    const confirmed: CardDto[] = [];
    const unconfirmed: PendingAutoCaptureEntry[] = [];
    for (const card of toInsert) {
      const explicitEntry = plan.explicitByCardId.get(card.id);
      if (didInsert && markdownReferencesCard(afterMarkdown, card.id)) {
        insertedCardIdsRef.current.add(card.id);
        if (explicitEntry) {
          consumeExplicitEntry({ lessonKey: explicitEntry.lessonKey, cardId: explicitEntry.cardId });
        }
        confirmed.push(card);
      } else if (!explicitEntry) {
        unconfirmed.push({
          lessonKey: currentLessonKey,
          day: cardsDay,
          cardId: card.id,
          card
        });
      }
    }
    if (unconfirmed.length > 0) {
      pendingAutoCapturesRef.current = [...plan.remainingFallback, ...unconfirmed];
    }
    if (confirmed.length > 0) {
      if (activeTab === 'notes') {
        window.requestAnimationFrame(() => {
          editorRef.current?.focus();
        });
      }
      onToast('success', formatCaptureInsertedToast({ confirmed, viewMode: activeTab }));
    }
  }, [
    captureDay,
    captureQueueTick,
    cardsState.cards,
    cardsState.day,
    controllerQueueManaged,
    currentLessonKey,
    currentCourseUrl,
    displayedMarkdown,
    extraCards,
    getCardByIdCompat,
    onConsumePendingNoteInsert,
    onToast,
    pendingNoteInserts,
    recoveryDraft?.lessonKey,
    recoveryDraft?.markdown,
    viewMode
  ]);

  const lessonGroups = useMemo(() => {
    const map = new Map<
      string,
      { key: string; label: string; course: string; courseUrl: string; count: number }
    >();
    for (const card of manualCards) {
      const key = canonicalizeLessonUrl(card.courseUrl) || `title:${card.course}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.course && card.course) {
          existing.course = card.course;
          existing.label = formatLessonLabel(card.course, card.courseUrl);
        }
      } else {
        map.set(key, {
          key,
          label: formatLessonLabel(card.course, card.courseUrl),
          course: card.course,
          courseUrl: card.courseUrl,
          count: 1
        });
      }
    }
    return Array.from(map.values());
  }, [manualCards]);

  const currentLessonCards = useMemo(() => {
    if (!currentLessonKey) return manualCards;
    return manualCards.filter((card) => isSameLessonUrl(card.courseUrl, currentCourseUrl));
  }, [manualCards, currentLessonKey, currentCourseUrl]);

  const allExtensionFromElsewhere =
    Boolean(currentLessonKey) &&
    currentLessonCards.length === 0 &&
    manualCards.length > 0 &&
    manualCards.every((card) => card.source === 'extension');

  const effectiveScope: 'current' | 'all' | string = manualScope
    ? lessonScope
    : !currentLessonKey || allExtensionFromElsewhere
      ? 'all'
      : 'current';

  const visibleCards = useMemo(() => {
    if (effectiveScope === 'all') return manualCards;
    if (effectiveScope === 'current') return currentLessonCards;
    return manualCards.filter(
      (card) => (canonicalizeLessonUrl(card.courseUrl) || `title:${card.course}`) === effectiveScope
    );
  }, [effectiveScope, manualCards, currentLessonCards]);

  const hasOtherLessonCards =
    lessonGroups.length > 1 ||
    (Boolean(currentLessonKey) && currentLessonCards.length !== manualCards.length);

  useEffect(() => {
    const count = visibleCards.length;
    if (count > previousCountRef.current && cardsState.currentCardId) {
      const container = scrollRef.current;
      const card = container?.querySelector<HTMLElement>(
        `[data-card-id="${cardsState.currentCardId}"]`
      );
      card?.scrollIntoView({ block: 'nearest' });
    }
    previousCountRef.current = count;
  }, [visibleCards.length, cardsState.currentCardId]);

  const rawAnnotations = state?.annotations ?? [];
  const annotations = useMemo(() => {
    if (effectiveScope === 'all' || !currentLessonKey) return rawAnnotations;
    const targetUrl =
      effectiveScope === 'current'
        ? currentCourseUrl
        : lessonGroups.find((group) => group.key === effectiveScope)?.courseUrl;
    if (!targetUrl) return rawAnnotations;
    return rawAnnotations.filter((item) => isSameLessonUrl(item.url, targetUrl));
  }, [rawAnnotations, effectiveScope, currentLessonKey, currentCourseUrl, lessonGroups]);

  const availableDays = state?.availableDays ?? (state?.day ? [state.day] : []);
  const selectedDay = state?.selectedDay || state?.day || '';

  const selectedGroup =
    effectiveScope !== 'current' && effectiveScope !== 'all'
      ? lessonGroups.find((group) => group.key === effectiveScope)
      : undefined;

  const scopedCourseTitle =
    selectedGroup?.course || currentCourseTitle || visibleCards[0]?.course || '';
  const scopedCourseUrl =
    selectedGroup?.courseUrl ||
    (effectiveScope === 'current'
      ? currentCourseUrl || visibleCards[0]?.courseUrl || ''
      : effectiveScope === 'all'
        ? ''
        : currentCourseUrl || '');

  const cleanCourseHint = formatLessonLabel(scopedCourseTitle, scopedCourseUrl);
  const scopeLabel =
    effectiveScope === 'current'
      ? '本节'
      : effectiveScope === 'all'
        ? '今日全部'
        : (selectedGroup?.label ?? '所选来源');

  const isBottomDock = surfaceMode === 'docked' && layoutOrientation === 'vertical';
  const audioBusy = Boolean(audio?.grabbing) || audioPending;

  const deskBridge = useMemo(() => resolveDeskBridge(), []);
  const distilledLessonLabel = useMemo(
    () => formatLessonLabel(currentCourseTitle, currentCourseUrl),
    [currentCourseTitle, currentCourseUrl]
  );
  const distilledMatch = useDistilledNoteMatch({
    notes: state?.notes ?? [],
    courseUrl: currentCourseUrl,
    courseTitle: currentCourseTitle,
    lessonLabel: distilledLessonLabel,
    deskBridge
  });
  // The dot only reflects a settled exact/verifiable match for this lesson;
  // weak title/course candidates never light up the dot or auto-open.
  const hasMatchedDistilled = resolveNotesDotVisible({
    settled: distilledMatch.settled,
    hasCandidates: distilledMatch.match.candidates.length > 0,
    hasDeskNote: Boolean(distilledMatch.deskNote),
    hasPreferred: Boolean(distilledMatch.match.preferredRelPath)
  });
  const currentManualDistilledRelPath =
    manualDistilledSelection?.lessonKey === currentLessonKey
      ? manualDistilledSelection.relPath
      : null;
  const activeDistilledMenuRelPath =
    currentManualDistilledRelPath ??
    autoDistilledRelPath ??
    distilledMatch.match.preferredRelPath ??
    '';
  const recentAvailability = useMemo(() => {
    const map = new Map<string, LessonNoteRecord>();
    for (const note of recentNotes) {
      if (note.courseUrl) map.set(canonicalizeLessonUrl(note.courseUrl), note);
    }
    if (!recentLoadedRef.current && onListLessonNotes && currentLessonKey) {
      recentLoadedRef.current = true;
      void onListLessonNotes()
        .then((list) => {
          setRecentNotes(list.filter((item) => item.markdown.trim().length > 0).slice(0, 12));
        })
        .catch(() => undefined);
    }
    return map;
  }, [currentLessonKey, onListLessonNotes, recentNotes]);
  const selfHasRecent = Boolean(currentLessonKey && onListLessonNotes);
  const otherRecent = [...recentAvailability.entries()].some(([key]) => key !== currentLessonKey);
  const canOpenRecent = Boolean(
    onListLessonNotes && (selfHasRecent || otherRecent || recentAvailability.size > 0)
  );
  useEffect(() => {
    setManualDistilledSelection((prev) =>
      prev && prev.lessonKey === currentLessonKey ? prev : null
    );
    setAutoDistilledRelPath(null);
  }, [currentLessonKey]);
  useEffect(() => {
    if (!currentLessonKey) {
      autoDefaultLessonRef.current = null;
      setViewMode('notes');
      return;
    }
    if (autoDefaultLessonRef.current === currentLessonKey) return;
    if (!distilledMatch.settled) return;
    autoDefaultLessonRef.current = currentLessonKey;
    const manual = manualTabByLessonRef.current.get(currentLessonKey) ?? null;
    // Once the desk snapshot settles, only a verified desk binding or exact
    // non-conflicting course+lesson match opens 成品; weak candidates stay on 伴看.
    const hasMatch =
      Boolean(distilledMatch.deskNote) || Boolean(distilledMatch.match.preferredRelPath);
    setViewMode(resolveDefaultNotesTab(hasMatch, manual));
  }, [
    currentLessonKey,
    distilledMatch.settled,
    distilledMatch.deskNote,
    distilledMatch.match.preferredRelPath
  ]);

  const handleAutoNoteSelected = useCallback((note: { relPath: string }): void => {
    setAutoDistilledRelPath(note.relPath);
  }, []);

  const handleManualNoteSelected = useCallback(
    (note: { relPath: string }): void => {
      if (!currentLessonKey) return;
      setManualDistilledSelection({ lessonKey: currentLessonKey, relPath: note.relPath });
    },
    [currentLessonKey]
  );

  const defaultReadVaultNote = useCallback(async (relPath: string): Promise<VaultNoteReadResult> => {
    if (typeof window !== 'undefined' && window.studydesk?.readVaultNote) {
      return window.studydesk.readVaultNote(relPath);
    }
    return { ok: false, relPath, error: '成品读取接口尚未就绪' };
  }, []);

  const handleCaptureFrameClick = (): void => {
    if (captureFrameBusy) return;
    setCaptureFrameBusy(true);
    const runner =
      onCaptureVideoFrame ??
      (() =>
        typeof window !== 'undefined' && window.studydesk?.captureVideoFrame
          ? window.studydesk.captureVideoFrame()
          : Promise.resolve(false));
    void Promise.resolve(runner())
      .catch(() => false)
      .finally(() => {
        setCaptureFrameBusy(false);
      });
  };

  const chooseTab = (tab: NotesPaneTab): void => {
    if (currentLessonKey) manualTabByLessonRef.current.set(currentLessonKey, tab);
    setMoreMenuOpen(false);
    setViewMode(tab);
  };

  const openLibraryNote = (relPath: string): void => {
    if (onOpenVaultNote) {
      onOpenVaultNote(relPath);
      return;
    }
    onToast('info', '笔记库模块尚未就绪');
  };

  const openObsidianNote = (relPath: string): void => {
    const bridge = typeof window !== 'undefined' ? window.studydesk?.vaultWorkspace : undefined;
    if (!bridge?.openInObsidian) {
      onToast('info', 'Obsidian 打开接口尚未就绪');
      return;
    }
    void bridge
      .openInObsidian({ relPath })
      .then((result) => {
        if (!result.ok) onToast('error', result.error);
      })
      .catch((error) => {
        onToast('error', error instanceof Error ? error.message : '无法在 Obsidian 中打开');
      });
  };

  const exportDistilledNote = async (
    relPath: string,
    format: 'markdown' | 'pdf'
  ): Promise<void> => {
    if (!relPath || distilledExportingRef.current) return;
    setMoreMenuOpen(false);
    const bridge = typeof window !== 'undefined' ? window.studydesk?.vaultWorkspace : undefined;
    if (!bridge?.exportDocument) {
      onToast('error', '当前环境未接入导出接口');
      return;
    }
    distilledExportingRef.current = true;
    setDistilledExporting(format);
    try {
      if (onFlushVault) {
        const flushed = await onFlushVault();
        if (!flushed) {
          onToast('error', '笔记库存在未保存更改，已取消导出以免写入旧内容');
          return;
        }
      }
      const result = await bridge.exportDocument({ relPath, format });
      if (!result.ok) {
        onToast('error', `导出失败：${result.error}`);
        return;
      }
      if (result.canceled) return;
      const assetHint =
        format === 'markdown' && result.assetCount > 0
          ? `（含 ${result.assetCount} 张附图）`
          : '';
      onToast('success', `已导出「${result.fileName}」${assetHint}`);
      if (result.warning) {
        onToast('info', `部分资源提示：${result.warning}`);
      }
    } catch (error) {
      onToast('error', `导出失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      distilledExportingRef.current = false;
      setDistilledExporting(null);
    }
  };

  const computeSafeMoreMenuPos = useCallback(
    (menuWidth: number, menuHeight: number) => {
      const triggerRect = moreTriggerRef.current?.getBoundingClientRect();
      if (!triggerRect) return null;
      const panelRect = panelRef.current
        ? toSafeAreaRect(panelRef.current.getBoundingClientRect())
        : null;
      if (panelRect) {
        return clampMenuToSafeRect({
          anchorX: triggerRect.right - menuWidth,
          anchorY: triggerRect.bottom + 5,
          menuWidth,
          menuHeight,
          safeRect: panelRect,
          padding: 6
        });
      }
      return {
        top: triggerRect.bottom + 5,
        left: Math.max(8, Math.min(triggerRect.right - menuWidth, window.innerWidth - menuWidth - 8)),
        maxWidth: Math.max(120, window.innerWidth - 16),
        maxHeight: Math.max(120, window.innerHeight - 16)
      };
    },
    []
  );

  const toggleMoreMenu = (): void => {
    if (moreMenuOpen) {
      setMoreMenuOpen(false);
      return;
    }
    const nextPos = computeSafeMoreMenuPos(188, 220);
    if (nextPos) setMoreMenuPos(nextPos);
    setMoreMenuOpen(true);
  };

  useLayoutEffect(() => {
    if (!moreMenuOpen || !moreMenuRef.current) return;
    const rect = moreMenuRef.current.getBoundingClientRect();
    const clamped = computeSafeMoreMenuPos(rect.width || 188, rect.height || 180);
    if (!clamped) return;
    setMoreMenuPos((prev) =>
      prev &&
      prev.left === clamped.left &&
      prev.top === clamped.top &&
      prev.maxWidth === clamped.maxWidth &&
      prev.maxHeight === clamped.maxHeight
        ? prev
        : clamped
    );
  }, [computeSafeMoreMenuPos, moreMenuOpen, viewMode]);
  useEffect(() => {
    if (!moreMenuOpen || typeof window === 'undefined') return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (
        (target && moreMenuRef.current?.contains(target)) ||
        (target && moreTriggerRef.current?.contains(target))
      ) {
        return;
      }
      setMoreMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMoreMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreMenuOpen]);

  const handleRequestAudioClick = (): void => {
    if (audioBusy) return;
    setAudioPending(true);
    void Promise.resolve(onRequestAudio())
      .catch(() => false)
      .finally(() => {
        setAudioPending(false);
      });
  };

  useEffect(() => {
    if (audio?.grabbing) setAudioPending(false);
  }, [audio?.grabbing]);

  const handlePromoteCurrentLesson = (): void => {
    void onPromoteManual({
      day: selectedDay || undefined,
      course: scopedCourseTitle || undefined,
      courseUrl: scopedCourseUrl || undefined
    }).then((res) => {
      const ok =
        res && typeof res === 'object' && 'ok' in res
          ? Boolean((res as { ok?: unknown }).ok)
          : Boolean(res);
      if (ok) {
        setActiveModal(null);
        if (surfaceMode !== 'detached') {
          onNavigateTasks?.();
        }
      }
    });
  };

  return (
    <aside
      ref={panelRef}
      className={`notes-panel is-${surfaceMode}${isBottomDock ? ' is-bottom-dock' : ''}`}
      aria-label="前台笔记与手动摘录"
      data-testid="notes-module"
    >
      {playback?.error ? (
        <div className="playback-warning" role="status" data-testid="playback-warning">
          视频无法播放：{playback.error}。若为 DRM 加密媒体页，可在「设置 → 外部连接」启用 Chrome
          配套扩展抓取。
        </div>
      ) : null}
      {course?.failed ? (
        <div className="playback-warning" role="status">
          媒体页加载失败：{course.failed.description}（{course.failed.code}）。可在地址栏重试。
        </div>
      ) : null}

      <div className="panel-toolbar notes-topbar">
        <div className="toolbar-left">
          <div className="mode-seg notes-tabs" role="tablist" aria-label="笔记视图模式">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'notes'}
              className={`seg-btn${viewMode === 'notes' ? ' is-active' : ''}`}
              onClick={() => chooseTab('notes')}
              data-testid="notes-mode-notes"
              aria-label="伴看"
            >
              伴看
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'distilled'}
              className={`seg-btn${viewMode === 'distilled' ? ' is-active' : ''}`}
              onClick={() => chooseTab('distilled')}
              data-testid="notes-mode-distilled"
              aria-label="成品"
              title={hasMatchedDistilled ? '本课已有成品笔记' : '成品笔记'}
            >
              成品
              {hasMatchedDistilled ? (
                <span
                  className="notes-tab-badge"
                  aria-label="本课已有成品笔记"
                  data-testid="distilled-tab-dot"
                />
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'cards'}
              className={`seg-btn${viewMode === 'cards' ? ' is-active' : ''}`}
              onClick={() => chooseTab('cards')}
              data-testid="notes-mode-cards"
              aria-label="摘录"
            >
              摘录
            </button>
          </div>
        </div>

        <div className="toolbar-actions">
          <button
            className={`notes-icon-action${state?.selectionActive ? ' is-busy' : ''}`}
            type="button"
            onClick={onStartSelection}
            disabled={Boolean(state?.selectionActive)}
            title={`自由框选插帧 (${noteHints.selectCaptureFrame} / ${noteHints.legacyCaptureFrame})`}
            aria-label="自由框选插帧"
            data-testid="btn-select"
          >
            <CrosshairIcon size={15} />
          </button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="notes-hidden-file-input"
            onChange={handleInlineImageInputChange}
            data-testid="inline-image-file-input"
            tabIndex={-1}
            aria-hidden="true"
          />
          <button
            className={`notes-icon-action${audioBusy ? ' is-recording' : ''}`}
            type="button"
            onClick={handleRequestAudioClick}
            disabled={audioBusy}
            title="语音转写 (A)"
            aria-label="语音转写"
            aria-pressed={audioBusy}
            data-testid="btn-audio"
          >
            {audioBusy ? <AudioRecActiveIcon size={15} /> : <WaveIcon size={15} />}
          </button>
          <div className="notes-more-anchor">
            <button
              ref={moreTriggerRef}
              className={`notes-icon-action${moreMenuOpen ? ' is-recording' : ''}`}
              type="button"
              onClick={toggleMoreMenu}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              title="更多"
              aria-label="更多"
              data-testid="notes-more-menu-trigger"
            >
              <MoreIcon size={15} />
            </button>
            {moreMenuOpen ? (
              <div
                ref={moreMenuRef}
                className="notes-more-menu"
                role="menu"
                aria-label="更多操作"
                style={
                  moreMenuPos
                    ? ({
                        position: 'fixed',
                        top: moreMenuPos.top,
                        left: moreMenuPos.left,
                        right: 'auto',
                        ...(moreMenuPos.maxWidth !== undefined
                          ? { maxWidth: `${moreMenuPos.maxWidth}px` }
                          : {}),
                        ...(moreMenuPos.maxHeight !== undefined
                          ? { maxHeight: `${moreMenuPos.maxHeight}px`, overflowY: 'auto' }
                          : {})
                      } as const)
                    : undefined
                }
                data-testid="notes-more-menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={openRecentNotesFromMenu}
                  disabled={!canOpenRecent}
                  data-testid="btn-recent-lesson-notes"
                >
                  <ClockIcon size={12} />
                  历史笔记
                </button>
                {viewMode === 'distilled' && activeDistilledMenuRelPath ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => openLibraryNote(activeDistilledMenuRelPath)}
                    >
                      <BookVaultIcon size={12} />
                      在笔记库打开
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => openObsidianNote(activeDistilledMenuRelPath)}
                    >
                      在 Obsidian 打开
                    </button>
                    <div className="notes-more-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={Boolean(distilledExporting)}
                      onClick={() => void exportDistilledNote(activeDistilledMenuRelPath, 'markdown')}
                      data-testid="distilled-export-markdown"
                    >
                      <ExportMarkdownIcon size={12} />
                      {distilledExporting === 'markdown' ? '导出中…' : '导出 Markdown…'}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={Boolean(distilledExporting)}
                      onClick={() => void exportDistilledNote(activeDistilledMenuRelPath, 'pdf')}
                      data-testid="distilled-export-pdf"
                    >
                      <ExportPdfIcon size={12} />
                      {distilledExporting === 'pdf' ? '导出中…' : '导出 PDF…'}
                    </button>
                  </>
                ) : null}
                {viewMode === 'notes' ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        openVaultSave();
                      }}
                      disabled={!displayedMarkdown.trim() || Boolean(draftConflict)}
                    >
                      <BookVaultIcon size={12} />
                      存入 Vault
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setActiveModal('afterclass');
                      }}
                      data-testid="notes-more-promote"
                    >
                      <DistillQueueIcon size={12} />
                      素材整理
                    </button>
                  </>
                ) : null}
                <div className="notes-more-sep" role="separator" />
                {surfaceMode !== 'detached' ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onToggleFocus();
                    }}
                    data-testid="toggle-notes-focus"
                  >
                    {surfaceMode === 'focused' ? (
                      <SplitPaneIcon size={12} />
                    ) : (
                      <ExpandIcon size={12} />
                    )}
                    {surfaceMode === 'focused' ? '返回分屏学习台' : '放大笔记页'}
                  </button>
                ) : null}
                {onDetachWindow && surfaceMode !== 'detached' ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onDetachWindow();
                    }}
                  >
                    <PopoutIcon size={12} />
                    独立窗口打开
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {viewMode === 'notes' ? (
        <div className="notes-subbar" data-testid="notes-companion-subbar">
          <span
            className="notes-subbar-course"
            title={
              companionLessonTitle({
                courseTitle: currentCourseTitle,
                fallbackLabel: distilledLessonLabel,
                deskTitle: distilledMatch.deskNote?.title ?? null
              }) || '伴看笔记'
            }
            data-testid="notes-companion-title"
          >
            {companionLessonTitle({
              courseTitle: currentCourseTitle,
              fallbackLabel: distilledLessonLabel,
              deskTitle: distilledMatch.deskNote?.title ?? null
            }) || '伴看笔记'}
          </span>
          <div className="notes-subbar-actions">
            <button
              type="button"
              className={`notes-icon-action is-small${captureFrameBusy ? ' is-busy' : ''}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleCaptureFrameClick}
              disabled={captureFrameBusy}
              title={`直接插帧入笔记 (${noteHints.captureVideoFrame})`}
              aria-label="直接插帧入笔记"
              data-testid="btn-capture-frame"
              data-companion-only="true"
            >
              {captureFrameBusy ? (
                <span className="spinner" aria-hidden="true" />
              ) : (
                <CaptureFrameIcon size={14} />
              )}
            </button>
            <button
              type="button"
              className={`notes-icon-action is-small${imageBusy ? ' is-busy' : ''}`}
              onClick={handlePickInlineImage}
              disabled={imageBusy}
              title={`插图（PNG / JPG / WebP，≤ 10 MiB；也可 ${noteHints.pasteImage} 粘贴）`}
              aria-label="插图"
              data-testid="btn-insert-image"
              data-companion-only="true"
            >
              {imageBusy ? (
                <span className="spinner" aria-hidden="true" />
              ) : (
                <ImagePlusIcon size={14} />
              )}
            </button>
            <button
              type="button"
              className="notes-icon-action is-small"
              onClick={insertCurrentTimestamp}
              title={`插时刻（${noteHints.insertTimestamp}）`}
              aria-label="插时刻"
              data-testid="btn-insert-timestamp"
              data-companion-only="true"
            >
              <ClockIcon size={14} />
            </button>
            <button
              type="button"
              className={`notes-icon-action is-small${sourceMode ? ' is-source' : ''}`}
              onClick={() => setSourceMode((prev) => !prev)}
              title={sourceMode ? '回到实时渲染' : '切换源码编辑'}
              aria-label={sourceMode ? '回到实时渲染' : '切换源码编辑'}
              data-testid="btn-toggle-md-source"
              data-companion-only="true"
            >
              <CodeIcon size={14} />
            </button>
          </div>
        </div>
      ) : null}

      {viewMode === 'distilled' ? (
        <DistilledNoteReaderPane
          courseUrl={currentCourseUrl}
          courseTitle={currentCourseTitle}
          notes={state?.notes ?? []}
          match={distilledMatch.match}
          deskNote={distilledMatch.deskNote}
          matchLoading={distilledMatch.loading}
          cardsById={cardsById}
          onSeek={onSeek}
          onLoadNote={onReadVaultNote ?? defaultReadVaultNote}
          onOpenInLibrary={openLibraryNote}
          onRefreshMatch={() => {
            distilledMatch.refresh();
          }}
          initialRelPath={currentManualDistilledRelPath}
          onNoteSelected={handleAutoNoteSelected}
          onManualNoteSelected={handleManualNoteSelected}
        />
      ) : null}

      {viewMode === 'cards' ? (
        <div className="notes-subbar" data-testid="notes-excerpts-subbar">
          <span className="notes-subbar-course" title={distilledLessonLabel}>
            摘录 · {distilledLessonLabel || '当前来源'}
          </span>
          <div className="notes-subbar-actions">
            <span className="notes-subbar-hint mono">{visibleCards.length} 条</span>
          </div>
        </div>
      ) : null}

      {viewMode === 'notes' ? (
        <section
          className="md-notebook"
          aria-label="当前前台 Markdown 笔记"
          data-testid="lesson-markdown-notebook"
        >
          <LiveMarkdownEditor
            key={currentLessonKey || '__empty__'}
            ref={editorRef}
            value={displayedMarkdown}
            onChange={handleMarkdownChange}
            onSave={saveLessonMarkdownNow}
            onSeek={onSeek}
            currentCourseUrl={currentCourseUrl}
            currentTimeSeconds={playback?.found ? playback.currentTime : 0}
            getCurrentTimeSeconds={readCurrentSeconds}
            cardsById={cardsById}
            sourceMode={sourceMode}
            onToggleSourceMode={() => setSourceMode((prev) => !prev)}
            resetKey={currentLessonKey}
            readOnly={notesEditorRecoveryLock({
              recoveryMarkdown: recoveryDraft?.markdown,
              recoveryLessonKey: recoveryDraft?.lessonKey,
              currentLessonKey,
              restoring: recoveryRestoreRef.current
            })}
            onPasteImageFile={handlePasteImageFile}
            onPasteImagePath={handlePasteImagePath}
            placeholder={noteHints.placeholder}
          />

          <div className="md-notebook-foot is-companion">
            <span className="md-notebook-foot-status">
              {saveStatus === 'saving'
                ? '保存中…'
                : savedVaultPath
                  ? `已存草稿 · Vault：${savedVaultPath}`
                  : saveStatus === 'saved'
                    ? '当前草稿已保存'
                    : '按来源自动隔离'}
            </span>
            <span className="md-notebook-foot-right">
              {displayedMarkdown.length > 0 ? (
                <span className="mono">{displayedMarkdown.length} 字</span>
              ) : null}
              {displayedMarkdown.length > 0 ? (
                <span className="foot-sep" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <button
                type="button"
                className="notes-subbar-vault"
                disabled={!displayedMarkdown.trim() || Boolean(draftConflict)}
                onClick={openVaultSave}
                title={
                  draftConflict
                    ? '当前笔记存在未处理版本冲突，请先处理后再存入 Vault'
                    : '把这篇手写 Markdown（含引用截图）存入 Obsidian Vault'
                }
                data-testid="btn-save-md-vault"
                data-companion-only="true"
              >
                <BookVaultIcon size={11} />
                存入 Vault
              </button>
            </span>
          </div>
        </section>
      ) : viewMode === 'cards' ? (
        <div className="cards-scroll notes-cards-view" ref={scrollRef}>
          {hasOtherLessonCards || availableDays.length > 1 ? (
            <div
              className="lesson-scope-bar"
              role="region"
              aria-label="摘录隔离与日期筛选"
              data-testid="lesson-scope-bar"
            >
              {hasOtherLessonCards ? (
                <div className="lesson-scope-tabs" role="tablist" aria-label="摘录范围">
                  {currentLessonKey ? (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveScope === 'current'}
                      className={`scope-pill${effectiveScope === 'current' ? ' is-active' : ''}`}
                      onClick={() => {
                        setLessonScope('current');
                        setManualScope(true);
                      }}
                      data-testid="scope-current-lesson"
                    >
                      本节课 <span className="mono">{currentLessonCards.length}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveScope === 'all'}
                    className={`scope-pill${effectiveScope === 'all' ? ' is-active' : ''}`}
                    onClick={() => {
                      setLessonScope('all');
                      setManualScope(true);
                    }}
                    data-testid="scope-all-day"
                  >
                    今日全部 <span className="mono">{manualCards.length}</span>
                  </button>
                </div>
              ) : (
                <span className="scope-day-label">学习日期</span>
              )}
              <div className="lesson-scope-right">
                {hasOtherLessonCards && lessonGroups.length > 1 ? (
                  <select
                    className="paper-select lesson-filter-select"
                    aria-label="按来源筛选摘录"
                    value={
                      effectiveScope !== 'current' && effectiveScope !== 'all' ? effectiveScope : ''
                    }
                    onChange={(event) => {
                      const next = event.target.value;
                      setLessonScope(next || (currentLessonKey ? 'current' : 'all'));
                      setManualScope(true);
                    }}
                    data-testid="lesson-filter-select"
                  >
                    <option value="">按来源查看…</option>
                    {lessonGroups.map((group) => (
                      <option key={group.key} value={group.key}>
                        {group.label} ({group.count})
                      </option>
                    ))}
                  </select>
                ) : null}
                {availableDays.length > 1 ? (
                  <select
                    className="paper-select day-select mono"
                    aria-label="切换学习日期"
                    value={selectedDay}
                    onChange={(event) => void onSelectDay(event.target.value)}
                    data-testid="day-select"
                  >
                    {availableDays.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
            </div>
          ) : null}

          {annotations.length > 0 ? (
            <section className="annotations-strip" aria-label="网页高亮与文本摘录">
              <div className="strip-head">
                <strong>网页摘录</strong>
                <span className="mono">{annotations.length}</span>
              </div>
              <ul className="annotation-list">
                {annotations.slice(0, 6).map((item) => (
                  <li key={item.id} className={`annotation-item is-${item.color}`}>
                    <div className="annotation-body">
                      <p className="annotation-quote">{item.quote}</p>
                      {item.comment ? <p className="annotation-comment">{item.comment}</p> : null}
                    </div>
                    <button
                      className="footnote-icon-btn"
                      type="button"
                      onClick={() => void onDeleteAnnotation(item.id)}
                      aria-label="删除摘录"
                    >
                      <TrashIcon size={11} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {manualCards.length === 0 ? (
            <EmptyState />
          ) : visibleCards.length === 0 ? (
            <section className="lesson-empty-state" data-testid="lesson-empty-state">
              <p className="lesson-empty-desc">
                当前来源暂无手动截图摘录（今日其他来源有 <strong>{manualCards.length}</strong>{' '}
                条，已自动隔离）。
              </p>
              <div className="lesson-empty-actions">
                <button
                  className="ghost-button compact"
                  type="button"
                  onClick={() => {
                    setLessonScope('all');
                    setManualScope(true);
                  }}
                >
                  查看今日全部 ({manualCards.length})
                </button>
              </div>
            </section>
          ) : (
            <div className="card-list" role="list">
              {visibleCards.map((card) => {
                const isOtherLesson =
                  Boolean(currentLessonKey) &&
                  Boolean(card.courseUrl) &&
                  !isSameLessonUrl(card.courseUrl, currentCourseUrl);
                const lessonLabel = isOtherLesson
                  ? formatLessonLabel(card.course, card.courseUrl)
                  : undefined;
                return (
                  <CardItem
                    key={card.id}
                    card={card}
                    isCurrent={cardsState.currentCardId === card.id}
                    isOtherLesson={isOtherLesson}
                    lessonLabel={lessonLabel}
                    expanded={Boolean(cardsState.expanded[card.id])}
                    draft={cardsState.drafts[card.id]}
                    grabbing={Boolean(audio?.grabbing) && audio?.grabbingCardId === card.id}
                    focusNonce={
                      focusRequest && focusRequest.cardId === card.id ? focusRequest.nonce : null
                    }
                    onDraft={onDraft}
                    onSave={onSaveNote}
                    onDelete={handleDeleteCardWithLiveRefs}
                    onOrganize={onOrganize}
                    onClearDraft={onClearDraft}
                    onSetCurrent={onSetCurrent}
                    onToggleExpanded={onToggleExpanded}
                    onSeek={onSeek}
                    onInsertToMarkdown={handleInsertCardToMarkdown}
                    onRetryTranscribe={onRetryCardTranscribe}
                  />
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {/* Non-destructive floating notices: fixed overlays never push the editor down. */}
      {recoveryDraft && !draftConflict ? (
        <div
          className="notes-floating-notice"
          role="alert"
          data-testid="lesson-note-recovery-banner"
        >
          <div className="notes-floating-notice-body">
            <strong>发现未保存草稿</strong>
            <p>检测到上次关窗前尚未落库的当前草稿备份（{recoveryDraft.markdown.length} 字）。</p>
          </div>
          <div className="vault-save-actions">
            <button
              type="button"
              className="paper-button primary compact"
              onClick={() => {
                // Astra #02-11①: merge the recovery copy onto the DB baseline
                // rather than blindly replacing whatever is already loaded.
                const restored = mergeProtectedRecoveryMarkdown({
                  dbMarkdown: displayedMarkdown,
                  recoveryMarkdown: recoveryDraft.markdown,
                  userMarkdown: ''
                });
                setRecoveryDraft(null);
                recoveryRestoreRef.current = true;
                try {
                  handleMarkdownChange(restored);
                } finally {
                  recoveryRestoreRef.current = false;
                }
                if (
                  loadingLessonRef.current &&
                  loadingLessonRef.current.lessonKey === currentLessonKey
                ) {
                  // The restored text already contains the recovery copy, so
                  // the pending snapshot must not re-merge it on load.
                  loadingLessonRef.current.pendingRecoveryMarkdown = '';
                }
                onToast('success', '已恢复上次未保存的草稿');
              }}
            >
              恢复未保存草稿
            </button>
            <button
              type="button"
              className="ghost-button compact"
              onClick={() => {
                const discarded = recoveryDraft;
                // Astra R9: seq-gate discard so a stale banner can never erase a newer recovery copy.
                clearDraftRecovery(discarded.lessonKey, discarded.storageKey, discarded.seq);
                if (
                  loadingLessonRef.current &&
                  loadingLessonRef.current.lessonKey === currentLessonKey
                ) {
                  // Astra #02-11①: a discarded draft must never be resurrected
                  // from the synchronous load snapshot on the next keystroke.
                  loadingLessonRef.current.pendingRecoveryMarkdown = '';
                }
                setRecoveryDraft(null);
                if (currentLessonKey) {
                  const discardSyncSeq = allocateClientSaveSeq();
                  dirtyMarkdownRef.current.seq = discardSyncSeq;
                  syncLessonNoteRefsNow(
                    currentLessonKey,
                    discardSyncSeq,
                    dirtyMarkdownRef.current.value || markdown,
                    currentCourseTitle || formatLessonLabel('', currentCourseUrl)
                  );
                }
              }}
            >
              丢弃备份
            </button>
          </div>
        </div>
      ) : null}

      {draftConflict ? (
        <div
          className="notes-floating-notice"
          role="alert"
          data-testid="lesson-note-conflict-banner"
        >
          <div className="notes-floating-notice-body">
            <strong>笔记版本冲突</strong>
            <p>{draftConflict.message}</p>
          </div>
          <div className="vault-save-actions">
            <button
              type="button"
              className="paper-button primary compact"
              onClick={() => {
                const nextRev = draftConflict.serverNote.revision ?? 1;
                const overwriteSeq = allocateClientSaveSeq();
                if (saveTimerRef.current !== null) {
                  window.clearTimeout(saveTimerRef.current);
                  saveTimerRef.current = null;
                }
                if (dirtyMarkdownRef.current.epoch) {
                  saveQueue.abortEpoch(dirtyMarkdownRef.current.epoch);
                }
                const overwriteEpoch = saveQueue.createEpoch(currentLessonKey, nextRev);
                dirtyMarkdownRef.current = {
                  dirty: true,
                  value: markdown,
                  lessonKey: currentLessonKey,
                  revision: nextRev,
                  seq: overwriteSeq,
                  epoch: overwriteEpoch
                };
                setDraftConflict(null);
                syncLessonNoteRefsNow(
                  currentLessonKey,
                  overwriteSeq,
                  markdown,
                  currentCourseTitle || currentCourseUrl
                );
                if (currentCourseUrl) {
                  void flushLessonMarkdown(
                    currentCourseUrl,
                    currentCourseTitle,
                    markdown,
                    overwriteEpoch,
                    overwriteSeq
                  );
                }
              }}
            >
              以当前草稿覆盖最新版
            </button>
            <button
              type="button"
              className="paper-button compact"
              disabled={copyingConflict}
              aria-busy={copyingConflict}
              onClick={() => {
                if (copyingConflict) return;
                const snapLessonKey = currentLessonKey;
                const snapMarkdown = markdown;
                const snapEpoch = dirtyMarkdownRef.current.epoch;
                const snapSeq = dirtyMarkdownRef.current.seq;
                const snapServerNote = draftConflict.serverNote;
                // Audit #07 P1-12: lock the exact current-window key + body + seq;
                // foreign-window or legacy recovery keys are never candidates.
                const snapRecovery = findOwnVerifiedDraftRecovery(
                  snapLessonKey,
                  snapMarkdown,
                  snapSeq
                );
                setCopyingConflict(true);
                void runConflictDraftCopy(
                  {
                    lessonKey: snapLessonKey,
                    markdown: snapMarkdown,
                    serverNote: snapServerNote,
                    epoch: snapEpoch,
                    seq: snapSeq,
                    recovery: snapRecovery
                      ? {
                          lessonKey: snapRecovery.lessonKey,
                          storageKey: snapRecovery.storageKey,
                          windowKey: snapRecovery.storageKey,
                          body: snapRecovery.body,
                          seq: snapRecovery.seq
                        }
                      : null
                  },
                  {
                    copyText: onCopyText,
                    readCurrent: () => ({
                      lessonKey: liveLessonKeyRef.current,
                      epoch: dirtyMarkdownRef.current.epoch,
                      seq: dirtyMarkdownRef.current.seq
                    }),
                    verifyRecovery: (recovery) => draftRecoveryExactMatches(recovery),
                    clearRecovery: (lessonKey, storageKey, maxClearedSeq, expectedBody) => {
                      if (storageKey && expectedBody !== undefined) {
                        clearDraftRecoveryExact({
                          lessonKey,
                          storageKey,
                          body: expectedBody,
                          seq: maxClearedSeq
                        });
                      }
                    }
                  }
                )
                  .then((outcome) => {
                    if (outcome.status === 'copy_failed') {
                      onToast(
                        'error',
                        `复制草稿失败：${outcome.error}；已保留当前冲突草稿与恢复副本`
                      );
                      return;
                    }
                    if (outcome.status === 'stale') {
                      onToast('info', '已复制你的草稿，但编辑内容已更新，未自动切回最新版');
                      return;
                    }
                    if (
                      liveLessonKeyRef.current !== snapLessonKey ||
                      dirtyMarkdownRef.current.epoch !== snapEpoch ||
                      dirtyMarkdownRef.current.seq !== snapSeq
                    ) {
                      onToast('info', '已复制你的草稿，但编辑内容已更新，未自动切回最新版');
                      return;
                    }
                    if (saveTimerRef.current !== null) {
                      window.clearTimeout(saveTimerRef.current);
                      saveTimerRef.current = null;
                    }
                    if (dirtyMarkdownRef.current.epoch) {
                      saveQueue.abortEpoch(dirtyMarkdownRef.current.epoch);
                    }
                    const loadedServerRev = snapServerNote.revision ?? 1;
                    const adoptSeq = allocateClientSaveSeq();
                    const adoptedEpoch = saveQueue.createEpoch(snapLessonKey, loadedServerRev);
                    setMarkdown(snapServerNote.markdown);
                    setMarkdownOwnerKey(snapLessonKey);
                    rememberInsertedCardRefs(snapServerNote.markdown);
                    dirtyMarkdownRef.current = {
                      dirty: false,
                      value: snapServerNote.markdown,
                      lessonKey: snapLessonKey,
                      revision: loadedServerRev,
                      seq: adoptSeq,
                      epoch: adoptedEpoch
                    };
                    syncLessonNoteRefsNow(
                      snapLessonKey,
                      adoptSeq,
                      snapServerNote.markdown,
                      snapServerNote.courseTitle || currentCourseTitle
                    );
                    setRecoveryDraft(null);
                    setDraftConflict(null);
                    setSaveStatus('saved');
                    onToast('info', '已复制你的草稿到剪贴板，已切回最新版本');
                  })
                  .catch(() => {
                    onToast('error', '复制草稿失败：已保留当前冲突草稿与恢复副本');
                  })
                  .finally(() => {
                    setCopyingConflict(false);
                  });
              }}
            >
              {copyingConflict ? '正在复制…' : '复制我的草稿并加载最新版'}
            </button>
          </div>
        </div>
      ) : null}

      {failedImageInsert && failedImageInsert.lessonKey === currentLessonKey ? (
        <div className="notes-floating-notice" role="alert" data-testid="inline-image-retry-banner">
          <div className="notes-floating-notice-body">
            <strong>图片保存失败</strong>
            <p>
              {failedImageInsert.error}（保留原课与 {formatAnchor(failedImageInsert.anchorSeconds)}{' '}
              时刻，不会退化为失去来源的内嵌链接）
            </p>
          </div>
          <div className="vault-save-actions">
            <StableActionButton
              className="paper-button primary compact"
              idleLabel="重试保存图片"
              busyLabel="保存中…"
              reserveLabels={['重试保存图片', '保存中…']}
              phase={imageBusy ? 'busy' : 'idle'}
              disabled={imageBusy}
              onClick={() => {
                const retryTarget = failedImageInsert;
                if (!retryTarget) return;
                setImageBusy(true);
                void insertInlineImagePayload(
                  { dataUrl: retryTarget.dataUrl },
                  {
                    lessonKey: retryTarget.lessonKey,
                    docEpoch: retryTarget.docEpoch,
                    courseUrl: retryTarget.courseUrl,
                    courseTitle: retryTarget.courseTitle,
                    anchorSeconds: retryTarget.anchorSeconds
                  }
                ).finally(() => setImageBusy(false));
              }}
              data-testid="inline-image-retry-btn"
            />
            <button
              type="button"
              className="ghost-button compact"
              onClick={() => setFailedImageInsert(null)}
              data-testid="inline-image-retry-dismiss"
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}

      <NotesModal
        open={activeModal === 'recent'}
        title="历史笔记"
        onClose={() => setActiveModal(null)}
        testId="recent-lesson-notes-modal"
      >
        <div className="recent-notes-drawer" data-testid="recent-lesson-notes-drawer">
          <div className="recent-notes-head">
            <span>最近笔记</span>
            <button type="button" className="footnote-link" onClick={() => setActiveModal(null)}>
              收起
            </button>
          </div>
          {loadingRecent ? (
            <p className="recent-notes-empty">加载中…</p>
          ) : recentNotes.length === 0 ? (
            <p className="recent-notes-empty">暂无已保存的伴看笔记。</p>
          ) : (
            <ul className="recent-notes-list">
              {recentNotes.map((item) => {
                const isCurrentNote = isSameLessonUrl(item.courseUrl, currentCourseUrl);
                return (
                  <li key={item.lessonKey}>
                    <button
                      type="button"
                      className={`recent-note-item${isCurrentNote ? ' is-current' : ''}`}
                      onClick={() => handleJumpRecentNote(item)}
                      data-testid="recent-lesson-note-item"
                    >
                      <span className="recent-note-title">
                        {formatLessonLabel(item.courseTitle, item.courseUrl)}
                      </span>
                      <span className="recent-note-meta mono">
                        {item.day} · {item.markdown.trim().length} 字
                        {item.vaultRelPath ? ' · Vault' : ''}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </NotesModal>

      <NotesModal
        open={activeModal === 'vault'}
        title="存入 Obsidian Vault"
        onClose={() => {
          setVaultConflict(null);
          setActiveModal(null);
        }}
        testId="vault-save-modal"
      >
        <form className="vault-save-inline" onSubmit={(e) => void submitSaveToVault(e)}>
          <div className="vault-save-grid">
            <label className="vault-field">
              <span>分类（可选）</span>
              <input
                className="paper-input"
                type="text"
                placeholder="分类（可选）"
                value={vaultSubject}
                onChange={(e) => {
                  setVaultSubject(e.target.value);
                  setVaultConflict(null);
                }}
                data-testid="vault-save-subject"
              />
            </label>
            <label className="vault-field">
              <span>主题</span>
              <input
                className="paper-input"
                type="text"
                placeholder="主题"
                value={vaultCourse}
                onChange={(e) => {
                  setVaultCourse(e.target.value);
                  setVaultConflict(null);
                }}
                data-testid="vault-save-course"
              />
            </label>
            <label className="vault-field">
              <span>标题</span>
              <input
                className="paper-input"
                type="text"
                placeholder="标题"
                value={vaultLesson}
                onChange={(e) => {
                  setVaultLesson(e.target.value);
                  setVaultConflict(null);
                }}
                data-testid="vault-save-lesson"
              />
            </label>
          </div>
          <div className="vault-save-actions">
            <StableActionButton
              className="paper-button primary compact"
              type="submit"
              idleLabel="确认存入 Vault"
              busyLabel="写入中…"
              reserveLabels={['确认存入 Vault', '写入中…']}
              phase={savingVault ? 'busy' : 'idle'}
              disabled={savingVault}
              data-testid="vault-save-confirm"
            />
            <button
              className="ghost-button compact"
              type="button"
              onClick={() => {
                setVaultConflict(null);
                setActiveModal(null);
              }}
            >
              取消
            </button>
          </div>
          {vaultConflict ? (
            <div className="vault-conflict-box" role="alert" data-testid="vault-save-conflict">
              <p>{vaultConflict.message}</p>
              <p className="mono vault-conflict-path">{vaultConflict.existingRelPath}</p>
              <div className="vault-save-actions">
                <button
                  type="button"
                  className="paper-button primary compact"
                  disabled={savingVault}
                  onClick={() => void performVaultSave('new_copy')}
                  data-testid="vault-save-new-copy"
                >
                  另存为新副本（推荐）
                </button>
                <button
                  type="button"
                  className="paper-button compact danger"
                  disabled={savingVault}
                  onClick={() => void performVaultSave('overwrite')}
                  data-testid="vault-save-overwrite"
                >
                  确认覆盖原文件
                </button>
              </div>
            </div>
          ) : null}
        </form>
      </NotesModal>

      <NotesModal
        open={activeModal === 'afterclass'}
        title="素材整理"
        onClose={() => setActiveModal(null)}
        testId="afterclass-modal"
        wide
      >
        <div className="notes-afterclass-quick">
          <p className="notes-modal-hint">
            把「{scopeLabel}」的手动摘录与笔记送入蒸馏池，或导出素材包与提示词：
          </p>
          <button
            type="button"
            className="paper-button primary compact"
            onClick={handlePromoteCurrentLesson}
            disabled={visibleCards.length === 0}
            data-testid="btn-promote-from-modal"
          >
            <DistillQueueIcon size={13} />
            送入蒸馏池并前往整理
          </button>
        </div>
        <AfterClassPanel
          cardCount={visibleCards.length}
          courseHint={cleanCourseHint}
          lessonHint={cleanCourseHint}
          courseUrl={scopedCourseUrl}
          scopeLabel={scopeLabel}
          vaultPath={state?.vaultPath ?? ''}
          notes={state?.notes ?? []}
          compact={false}
          onExport={onExportNotes}
          onCopyText={onCopyText}
          onRevealPath={onRevealPath}
          onToast={onToast}
        />
      </NotesModal>
    </aside>
  );
}
