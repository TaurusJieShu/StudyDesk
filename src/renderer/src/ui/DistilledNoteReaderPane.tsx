import '../styles/live-markdown.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { CardDto, CardSeekInput, VaultNoteReadResult } from '../../../shared/ipc';
import type { NoteSummary } from '../../../entities/notes/notesVault';
import { formatLessonLabel } from '../../../shared/url';
import type { StudyDeskSnapshot } from '../../../shared/studyDeskHomeContract';
import {
  buildPartUrlMap,
  buildSeekTarget,
  collectBoundOtherDeskNotePaths,
  lessonKeyForNotes,
  noteDisplayTitle,
  parseFrontmatterSourceUrls,
  relativeNoteTitle,
  resolveDefaultNotesTab,
  resolveVaultNoteImageSrc,
  countNoteCharacters,
  imageAnchorSnapshot,
  deskNoteSummary,
  matchVerifiedDeskNote,
  provisionalDistilledCandidate,
  scoreDistilledNotes,
  type DistilledNoteCandidate,
  type NotesPaneTab,
  type DistilledNoteMatch
} from '../features/studyDesk/distilledNoteMatching';
import { BookVaultIcon, ExternalNoteIcon, RefreshIcon } from './Icons';
import { renderPaperMarkdown, useResolvedStudyDeskCards } from './MarkdownRenderer';

export type DistilledNoteReaderLoader = (relPath: string) => Promise<VaultNoteReadResult>;

export interface DistilledNoteReaderBridge {
  getSnapshot: () => Promise<StudyDeskSnapshot>;
  onChanged?: (listener: (event: { reason?: string }) => void) => () => void;
}

let cachedDeskSnapshot: StudyDeskSnapshot | null = null;
let cachedDeskSnapshotAt = 0;
let deskSnapshotPromise: Promise<StudyDeskSnapshot> | null = null;
/**
 * The descriptor only changes on lesson switches, so the workbench shares one
 * short-lived snapshot instead of re-scanning the Vault on every card edit.
 */
const DESK_SNAPSHOT_TTL_MS = 2_500;
/** Lesson switches bypass the short TTL so defaults never read a stale lesson's note. */
let cachedDeskLessonKey: string | null = null;

export function resetDeskSnapshotCacheForTests(): void {
  cachedDeskSnapshot = null;
  cachedDeskSnapshotAt = 0;
  deskSnapshotPromise = null;
  cachedDeskLessonKey = null;
}

function invalidateDeskSnapshotCache(): void {
  cachedDeskSnapshot = null;
  cachedDeskSnapshotAt = 0;
  deskSnapshotPromise = null;
  cachedDeskLessonKey = null;
}

export function invalidateDeskSnapshotForRefresh(): void {
  invalidateDeskSnapshotCache();
}

async function readDeskSnapshot(
  bridge: DistilledNoteReaderBridge,
  force: boolean,
  lessonKey: string
): Promise<StudyDeskSnapshot> {
  if (
    !force &&
    cachedDeskSnapshot &&
    cachedDeskLessonKey === lessonKey &&
    Date.now() - cachedDeskSnapshotAt < DESK_SNAPSHOT_TTL_MS
  ) {
    return cachedDeskSnapshot;
  }
  if (deskSnapshotPromise) return deskSnapshotPromise;
  const request = bridge
    .getSnapshot()
    .then((snapshot) => {
      cachedDeskSnapshot = snapshot;
      cachedDeskSnapshotAt = Date.now();
      cachedDeskLessonKey = lessonKey;
      return snapshot;
    })
    .finally(() => {
      if (deskSnapshotPromise === request) deskSnapshotPromise = null;
    });
  deskSnapshotPromise = request;
  return request;
}

export function resolveDeskBridge(): DistilledNoteReaderBridge | null {
  if (typeof window === 'undefined') return null;
  const desk = window.studyDesk?.desk ?? window.studydesk?.desk;
  if (!desk || typeof desk.getSnapshot !== 'function') return null;
  return {
    getSnapshot: () => desk.getSnapshot(),
    ...(typeof desk.onChanged === 'function'
      ? {
          onChanged: (listener: (event: { reason?: string }) => void) =>
            desk.onChanged(listener as never)
        }
      : {})
  };
}

export function useDistilledNoteMatch(input: {
  notes: ReadonlyArray<NoteSummary>;
  courseUrl: string;
  courseTitle: string;
  lessonLabel: string;
  deskBridge: DistilledNoteReaderBridge | null;
}): {
  match: ReturnType<typeof scoreDistilledNotes>;
  deskNote: DistilledNoteCandidate | null;
  refresh: () => void;
  loading: boolean;
  settled: boolean;
  error: string | null;
} {
  const [snapshot, setSnapshot] = useState<StudyDeskSnapshot | null>(() => cachedDeskSnapshot);
  const [loading, setLoading] = useState(
    () => Boolean(input.deskBridge) && cachedDeskSnapshot === null
  );
  const [error, setError] = useState<string | null>(null);
  const [forceTick, setForceTick] = useState(0);
  const forceRef = useRef(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const lessonKey = lessonKeyForNotes(input.courseUrl);
  /**
   * Only a snapshot fetched for THIS lesson key counts as settled; a cached
   * snapshot from the previous lesson must not drive its default tab.
   */
  const settledLessonRef = useRef<string | null>(
    cachedDeskSnapshot && cachedDeskLessonKey === lessonKey ? lessonKey : null
  );

  useEffect(() => {
    let alive = true;
    if (!input.deskBridge) {
      setSnapshot(null);
      setError(null);
      setLoading(false);
      settledLessonRef.current = lessonKeyForNotes(input.courseUrl);
      return () => {
        alive = false;
      };
    }
    const force = forceRef.current || forceTick > 0;
    forceRef.current = false;
    setLoading(true);
    setError(null);
    readDeskSnapshot(input.deskBridge, force, lessonKeyForNotes(input.courseUrl))
      .then((next) => {
        if (!alive) return;
        settledLessonRef.current = lessonKeyForNotes(inputRef.current.courseUrl);
        setSnapshot(next);
      })
      .catch((reason) => {
        if (!alive) return;
        settledLessonRef.current = lessonKeyForNotes(inputRef.current.courseUrl);
        setSnapshot(null);
        setError(reason instanceof Error ? reason.message : '成品笔记匹配失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [forceTick, input.courseUrl, input.deskBridge, lessonKey]);

  useEffect(() => {
    const subscribe = input.deskBridge?.onChanged;
    if (typeof subscribe !== 'function') return;
    return subscribe((event) => {
      if (event.reason !== 'notes' && event.reason !== 'desk') return;
      invalidateDeskSnapshotCache();
      setForceTick((value) => value + 1);
    });
  }, [input.deskBridge]);

  const deskMatched = useMemo(
    () => (snapshot ? matchVerifiedDeskNote(snapshot, input.courseUrl) : null),
    [input.courseUrl, snapshot]
  );
  const boundOtherRelPaths = useMemo(
    () => collectBoundOtherDeskNotePaths(snapshot, input.courseUrl),
    [input.courseUrl, snapshot]
  );
  const deskNoteFallback = useMemo(
    () =>
      deskMatched
        ? deskNoteSummary({
            relPath: deskMatched.relPath,
            title: deskMatched.item.title,
            courseTitle: input.courseTitle,
            lessonLabel: input.lessonLabel,
            updatedAt: deskMatched.item.distilledAt ?? deskMatched.item.updatedAt
          })
        : null,
    [deskMatched, input.courseTitle, input.lessonLabel]
  );
  const deskVerified = deskMatched
    ? {
        relPath: deskMatched.relPath,
        taskId: deskMatched.taskId,
        packId: deskMatched.packId
      }
    : null;

  const match = useMemo(
    () =>
      scoreDistilledNotes(
        input.notes,
        {
          currentCourseUrl: input.courseUrl,
          courseTitle: input.courseTitle,
          lessonLabel: input.lessonLabel,
          boundOtherRelPaths
        },
        deskVerified,
        deskNoteFallback
      ),
    [
      boundOtherRelPaths,
      deskNoteFallback,
      deskVerified,
      input.courseTitle,
      input.courseUrl,
      input.lessonLabel,
      input.notes
    ]
  );
  const deskNote =
    deskVerified && match.preferredRelPath === deskVerified.relPath
      ? (match.candidates.find((entry) => entry.relPath === deskVerified.relPath) ?? null)
      : null;
  const refresh = useCallback(() => {
    invalidateDeskSnapshotCache();
    forceRef.current = true;
    setForceTick((value) => value + 1);
  }, []);
  const settled = settledLessonRef.current === lessonKey;
  return { match, deskNote, refresh, loading, settled, error };
}

export function shouldAutoOpenDistilled(input: {
  lessonKey: string;
  hasMatch: boolean;
  manualChoice: NotesPaneTab | null;
}): NotesPaneTab {
  return resolveDefaultNotesTab(input.hasMatch, input.manualChoice);
}

export function resolveNotesDotVisible(input: {
  settled: boolean;
  hasCandidates: boolean;
  hasDeskNote: boolean;
  hasPreferred?: boolean;
}): boolean {
  if (!input.settled) return false;
  if (input.hasPreferred !== undefined) {
    return input.hasDeskNote || input.hasPreferred;
  }
  return input.hasCandidates || input.hasDeskNote;
}

/**
 * Pure per-lesson default-tab state machine used by NotesPanel and offline
 * tests. `settled` is false while the desk snapshot is still resolving for the
 * active lesson; no default is applied until it settles.
 */
export interface NotesTabDefaultState {
  lessonKey: string | null;
  settledLesson: string | null;
  /** Lessons whose first settled default has already been applied. */
  autoApplied: Set<string>;
  manualByLesson: Map<string, NotesPaneTab>;
}

export function createNotesTabDefaultState(): NotesTabDefaultState {
  return {
    lessonKey: null,
    settledLesson: null,
    autoApplied: new Set(),
    manualByLesson: new Map()
  };
}

export function markNotesTabManual(
  state: NotesTabDefaultState,
  lessonKey: string,
  tab: NotesPaneTab
): void {
  if (!lessonKey) return;
  state.manualByLesson.set(lessonKey, tab);
  state.autoApplied.add(lessonKey);
}

export function markNotesTabSettled(state: NotesTabDefaultState, lessonKey: string): void {
  state.settledLesson = lessonKey;
}

/**
 * Returns the tab to show after the desk snapshot settles. `null` means the
 * caller should keep its current tab (e.g. manual choice or still loading).
 */
export function resolveSettledNotesTab(
  state: NotesTabDefaultState,
  lessonKey: string,
  hasMatch: boolean
): NotesPaneTab | null {
  if (!lessonKey) return null;
  const manual = state.manualByLesson.get(lessonKey) ?? null;
  if (state.autoApplied.has(lessonKey)) {
    // Already applied once for this lesson: never silently jump again.
    return null;
  }
  if (manual) {
    state.autoApplied.add(lessonKey);
    return null;
  }
  state.autoApplied.add(lessonKey);
  state.lessonKey = lessonKey;
  return resolveDefaultNotesTab(hasMatch, null);
}

export function chooseInitialDistilledRelPath(input: {
  candidates: ReadonlyArray<DistilledNoteCandidate>;
  selected: string | null;
  lessonKey: string;
  lastAutoOpened: { lessonKey: string; relPath: string } | null;
  preferredRelPath?: string | null;
}): string | null {
  if (input.selected) return input.selected;
  if (input.preferredRelPath !== undefined) {
    if (
      input.lastAutoOpened &&
      input.lastAutoOpened.lessonKey === input.lessonKey &&
      input.lastAutoOpened.relPath === input.preferredRelPath
    ) {
      return input.lastAutoOpened.relPath;
    }
    return input.preferredRelPath ?? null;
  }
  if (
    input.lastAutoOpened &&
    input.lastAutoOpened.lessonKey === input.lessonKey &&
    input.candidates.some((entry) => entry.relPath === input.lastAutoOpened?.relPath)
  ) {
    return input.lastAutoOpened.relPath;
  }
  return input.candidates[0]?.relPath ?? null;
}

export interface DistilledNoteReaderPaneProps {
  courseUrl: string;
  courseTitle: string;
  notes: ReadonlyArray<NoteSummary>;
  match: DistilledNoteMatch;
  deskNote: DistilledNoteCandidate | null;
  matchLoading: boolean;
  cardsById: Map<string, CardDto>;
  onSeek: (target: CardSeekInput) => void;
  onLoadNote: DistilledNoteReaderLoader;
  onOpenInLibrary: (relPath: string) => void;
  onRefreshMatch: () => void;
  onNoteSelected?: (note: NoteSummary) => void;
  onManualNoteSelected?: (note: NoteSummary) => void;
  initialRelPath?: string | null;
}

export function DistilledNoteReaderPane({
  courseUrl,
  courseTitle,
  notes,
  match,
  deskNote,
  matchLoading,
  cardsById,
  onSeek,
  onLoadNote,
  onOpenInLibrary,
  onRefreshMatch,
  onNoteSelected,
  onManualNoteSelected,
  initialRelPath
}: DistilledNoteReaderPaneProps): ReactElement {
  const lessonKey = lessonKeyForNotes(courseUrl);
  const lessonLabel = useMemo(
    () => formatLessonLabel(courseTitle, courseUrl),
    [courseTitle, courseUrl]
  );
  const loading = matchLoading;
  const selectionRef = useRef<{ lessonKey: string; relPath: string } | null>(
    initialRelPath ? { lessonKey, relPath: initialRelPath } : null
  );
  const [selection, setSelectionState] = useState<{
    lessonKey: string;
    relPath: string;
  } | null>(selectionRef.current);
  const setSelection = (next: { lessonKey: string; relPath: string } | null): void => {
    selectionRef.current = next;
    setSelectionState(next);
  };
  const selectedRelPath =
    selection?.lessonKey === lessonKey
      ? selection.relPath
      : initialRelPath
        ? initialRelPath
        : null;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [contentState, setContentState] = useState<{
    relPath: string;
    content: string;
  } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement>(null);
  const lightboxOpenerRef = useRef<HTMLElement | null>(null);
  const onLoadNoteRef = useRef(onLoadNote);
  onLoadNoteRef.current = onLoadNote;
  const lastLessonRef = useRef(lessonKey);
  const autoOpenedRef = useRef<{ lessonKey: string; relPath: string } | null>(null);

  const openLightbox = useCallback((next: { src: string; alt: string }): void => {
    lightboxOpenerRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setLightbox(next);
  }, []);

  const closeLightbox = useCallback((): void => {
    setLightbox(null);
    const opener = lightboxOpenerRef.current;
    lightboxOpenerRef.current = null;
    if (opener && opener.isConnected) {
      window.requestAnimationFrame(() => {
        if (opener.isConnected) opener.focus();
      });
    }
  }, []);

  useEffect(() => {
    if (lastLessonRef.current !== lessonKey) {
      lastLessonRef.current = lessonKey;
      autoOpenedRef.current = null;
      setPickerOpen(false);
      setContentState(null);
      setReadError(null);
      lightboxOpenerRef.current = null;
      setLightbox(null);
      if (selectionRef.current && selectionRef.current.lessonKey !== lessonKey) {
        setSelection(initialRelPath ? { lessonKey, relPath: initialRelPath } : null);
      }
    }
  }, [initialRelPath, lessonKey]);

  const provisional = useMemo(
    () =>
      matchLoading
        ? provisionalDistilledCandidate({
            loading,
            match,
            notes,
            courseTitle,
            lessonLabel,
            currentCourseUrl: courseUrl
          })
        : null,
    [courseTitle, courseUrl, lessonLabel, loading, match, notes, matchLoading]
  );
  const candidateList = useMemo(
    () => (provisional ? [...match.candidates, provisional] : match.candidates),
    [match.candidates, provisional]
  );
  const chosenRelPath = useMemo(
    () =>
      chooseInitialDistilledRelPath({
        candidates: candidateList,
        selected: selectedRelPath,
        lessonKey,
        lastAutoOpened: autoOpenedRef.current,
        preferredRelPath: match.preferredRelPath ?? provisional?.relPath ?? null
      }),
    [candidateList, lessonKey, match.preferredRelPath, provisional?.relPath, selectedRelPath]
  );
  useEffect(() => {
    lightboxOpenerRef.current = null;
    setLightbox(null);
  }, [chosenRelPath, lessonKey]);
  useEffect(() => {
    if (!lightbox || typeof window === 'undefined') return;
    lightboxCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeLightbox();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [closeLightbox, lightbox]);
  useEffect(() => {
    if (!chosenRelPath) return;
    if (lastLessonRef.current !== lessonKey) return;
    autoOpenedRef.current = { lessonKey, relPath: chosenRelPath };
  }, [chosenRelPath, lessonKey]);

  const chosenNoteVersion = useMemo(() => {
    if (!chosenRelPath) return '';
    const fromNotes = notes.find((entry) => entry.relPath === chosenRelPath);
    if (fromNotes) return `${fromNotes.updatedAt}|${fromNotes.bytes}`;
    const candidate = candidateList.find((entry) => entry.relPath === chosenRelPath);
    return candidate ? `${candidate.updatedAt}|0` : '';
  }, [candidateList, chosenRelPath, notes]);

  useEffect(() => {
    if (!chosenRelPath) {
      setContentState(null);
      setReadError(null);
      return;
    }
    let alive = true;
    setReading(true);
    setReadError(null);
    void onLoadNoteRef
      .current(chosenRelPath)
      .then((result) => {
        if (!alive) return;
        if (result.ok && typeof result.content === 'string') {
          setContentState({ relPath: chosenRelPath, content: result.content });
        } else {
          setContentState(null);
          setReadError(result.error || '无法读取该成品笔记');
        }
      })
      .catch((reason) => {
        if (!alive) return;
        setContentState(null);
        setReadError(reason instanceof Error ? reason.message : '无法读取该成品笔记');
      })
      .finally(() => {
        if (alive) setReading(false);
      });
    return () => {
      alive = false;
    };
  }, [chosenNoteVersion, chosenRelPath, reloadTick]);

  const markdown = contentState?.relPath === chosenRelPath ? contentState.content : '';
  const characterCount = useMemo(() => countNoteCharacters(markdown), [markdown]);
  const resolvedCards = useResolvedStudyDeskCards(markdown, cardsById);
  const partUrlMap = useMemo(
    () => buildPartUrlMap(parseFrontmatterSourceUrls(markdown), courseUrl),
    [courseUrl, markdown]
  );
  const seekViaRenderer = useCallback(
    (target: { seconds: number; courseUrl?: string; cardId?: string; anchorLabel?: string }) => {
      const seconds = imageAnchorSnapshot(target.anchorLabel ?? '') ?? target.seconds;
      onSeek({
        ...buildSeekTarget(seconds, target.courseUrl || courseUrl),
        ...(target.cardId ? { cardId: target.cardId } : {})
      });
    },
    [courseUrl, onSeek]
  );
  const selectedNoteSummary = useMemo(() => {
    if (!chosenRelPath) return null;
    const fromNotes = notes.find((entry) => entry.relPath === chosenRelPath);
    if (fromNotes) return fromNotes;
    const candidate = candidateList.find((entry) => entry.relPath === chosenRelPath);
    return deskNoteSummary({
      relPath: chosenRelPath,
      title: candidate?.title ?? null,
      courseTitle,
      lessonLabel,
      updatedAt: candidate?.updatedAt ?? null
    });
  }, [candidateList, chosenRelPath, courseTitle, lessonLabel, notes]);
  const imageDir = useMemo(() => {
    if (!chosenRelPath) return '';
    const index = chosenRelPath.lastIndexOf('/');
    return index >= 0 ? chosenRelPath.slice(0, index) : '';
  }, [chosenRelPath]);
  useEffect(() => {
    if (!selectedNoteSummary || !chosenRelPath) return;
    onNoteSelected?.(selectedNoteSummary);
  }, [chosenRelPath, onNoteSelected, selectedNoteSummary]);
  const renderedMarkdown = useMemo(
    () =>
      markdown
        ? renderPaperMarkdown(markdown, {
            cardsById: resolvedCards,
            currentCourseUrl: courseUrl,
            partUrlMap: partUrlMap.size >= 2 ? partUrlMap : undefined,
            onSeek: (target) => seekViaRenderer(target),
            onPreviewImage: openLightbox,
            resolveImageSrc: (rawSrc) => resolveVaultNoteImageSrc(imageDir, rawSrc),
            stripYamlFrontmatter: true
          })
        : [],
    [courseUrl, imageDir, markdown, openLightbox, partUrlMap, resolvedCards, seekViaRenderer]
  );
  const selectedTitle = useMemo(() => {
    if (!chosenRelPath) return '尚无本课成品笔记';
    const candidate = candidateList.find((entry) => entry.relPath === chosenRelPath);
    if (candidate) return candidate.title;
    const note = notes.find((entry) => entry.relPath === chosenRelPath);
    return note ? noteDisplayTitle(note) : relativeNoteTitle({ relPath: chosenRelPath });
  }, [candidateList, chosenRelPath, notes]);
  const adoptLibraryNote = (note: NoteSummary): void => {
    setPickerOpen(false);
    setSelection({ lessonKey, relPath: note.relPath });
    onManualNoteSelected?.(note);
    autoOpenedRef.current = { lessonKey, relPath: note.relPath };
    setContentState(null);
    setReloadTick((value) => value + 1);
  };

  if (!chosenRelPath) {
    return (
      <div className="distilled-reader is-empty" data-testid="distilled-reader">
        <div className="distilled-reader-tools">
          <span
            className="distilled-reader-title"
            title={lessonLabel}
            data-testid="distilled-note-title"
          >
            {lessonLabel}
          </span>
          <div className="distilled-reader-actions">
            <button
              type="button"
              className="notes-icon-btn"
              onClick={() => {
                onRefreshMatch();
                setReloadTick((value) => value + 1);
              }}
              title="刷新成品笔记列表"
              aria-label="刷新成品笔记列表"
              data-testid="distilled-note-refresh"
            >
              <RefreshIcon size={13} />
            </button>
          </div>
        </div>
        {loading ? <p className="distilled-reader-loading">正在查找本课成品笔记…</p> : null}
        <div className="distilled-empty" data-testid="distilled-empty">
          <span className="distilled-empty-mark" aria-hidden="true">
            ◇
          </span>
          <strong>尚无本课成品笔记</strong>
          <p>先看伴看笔记与摘录；蒸馏完成后，这里会默认打开可对照精读的成品。</p>
          <button
            type="button"
            className="paper-button compact"
            onClick={() => setPickerOpen(true)}
            data-testid="distilled-pick-library"
          >
            <BookVaultIcon size={12} />
            从笔记库选择一篇
          </button>
        </div>
        {pickerOpen ? (
          <LibraryPicker
            notes={notes}
            courseTitle={courseTitle}
            lessonLabel={lessonLabel}
            onPick={adoptLibraryNote}
            onClose={() => setPickerOpen(false)}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="distilled-reader" data-testid="distilled-reader">
      <div className="distilled-reader-tools">
        <div className="distilled-title-wrap">
          <button
            type="button"
            className="distilled-title-btn"
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((open) => !open)}
            title="切换到本课其他成品或从笔记库选择"
            data-testid="distilled-note-title"
          >
            <span>{selectedTitle}</span>
            <span className="distilled-title-caret" aria-hidden="true">
              ⌄
            </span>
          </button>
          {candidateList.length > 1 ? (
            <span className="distilled-count mono">{candidateList.length}</span>
          ) : null}
          {deskNote ? (
            <span className="distilled-verified" title="已由任务与 Vault 核验绑定">
              已核验
            </span>
          ) : null}
        </div>
        <div className="distilled-reader-actions">
          <button
            type="button"
            className={`notes-icon-btn${reading ? ' is-busy' : ''}`}
            onClick={() => {
              onRefreshMatch();
              setReloadTick((value) => value + 1);
            }}
            title="刷新成品笔记（重新读取 Vault 最新正文）"
            aria-label="刷新成品笔记"
            data-testid="distilled-note-refresh"
          >
            <RefreshIcon size={13} />
          </button>
          <button
            type="button"
            className="notes-icon-btn"
            onClick={() => {
              if (!chosenRelPath) return;
              onOpenInLibrary(chosenRelPath);
            }}
            title="在笔记库打开"
            aria-label="在笔记库打开"
            data-testid="distilled-open-library"
          >
            <ExternalNoteIcon size={13} />
          </button>
        </div>
      </div>
      {pickerOpen ? (
        <LibraryPicker
          notes={notes}
          activeRelPath={chosenRelPath}
          courseTitle={courseTitle}
          lessonLabel={lessonLabel}
          onPick={adoptLibraryNote}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
      <div className="distilled-reader-scroll" data-testid="distilled-note-scroll">
        {reading && !markdown ? (
          <p className="distilled-reader-loading">正在加载成品笔记…</p>
        ) : readError ? (
          <div className="distilled-reader-error" role="alert">
            <strong>成品笔记暂时无法读取</strong>
            <p>{readError}</p>
            <div className="distilled-reader-error-actions">
              <button
                type="button"
                className="paper-button compact"
                onClick={() => setReloadTick((value) => value + 1)}
              >
                重试
              </button>
              {chosenRelPath ? (
                <button
                  type="button"
                  className="ghost-button compact"
                  onClick={() => onOpenInLibrary(chosenRelPath)}
                >
                  在笔记库打开
                </button>
              ) : null}
            </div>
          </div>
        ) : markdown ? (
          <div className="md-rich-document distilled-note-body">{renderedMarkdown}</div>
        ) : (
          <div className="distilled-empty" data-testid="distilled-empty">
            <strong>这篇成品暂时是空的</strong>
            <p>可在笔记库中继续编辑；这里会实时读取最新正文。</p>
          </div>
        )}
      </div>
      <div className="distilled-reader-foot">
        <span className="mono">
          {chosenRelPath ? `${characterCount} 字 · 只读对照` : ''}
        </span>
      </div>
      {lightbox ? (
        <div
          className="notes-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          tabIndex={-1}
          data-testid="distilled-image-lightbox"
          onClick={closeLightbox}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeLightbox();
            }
          }}
        >
          <button
            ref={lightboxCloseRef}
            type="button"
            className="notes-image-lightbox-close"
            aria-label="关闭图片预览"
            onClick={(event) => {
              event.stopPropagation();
              closeLightbox();
            }}
          >
            ×
          </button>
          <img src={lightbox.src} alt={lightbox.alt} onClick={(event) => event.stopPropagation()} />
        </div>
      ) : null}
    </div>
  );
}

export function LibraryPicker({
  notes,
  activeRelPath,
  courseTitle,
  lessonLabel,
  onPick,
  onClose
}: {
  notes: ReadonlyArray<NoteSummary>;
  activeRelPath?: string | null;
  courseTitle?: string;
  lessonLabel?: string;
  onPick: (note: NoteSummary) => void;
  onClose: () => void;
}): ReactElement {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const isSameLesson = (note: NoteSummary): boolean => {
      const lesson = (lessonLabel ?? '').trim();
      const course = (courseTitle ?? '').trim();
      if (lesson && note.lesson.trim() === lesson) return true;
      return Boolean(course && note.course.trim() === course);
    };
    const sorted = [...notes].sort((left, right) => {
      const sameDelta = Number(isSameLesson(right)) - Number(isSameLesson(left));
      if (sameDelta !== 0) return sameDelta;
      const leftTime = Date.parse(left.updatedAt);
      const rightTime = Date.parse(right.updatedAt);
      return (
        (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0)
      );
    });
    if (!needle) return sorted.slice(0, 60);
    return sorted
      .filter((note) =>
        `${note.title} ${note.course} ${note.lesson} ${note.relPath}`.toLowerCase().includes(needle)
      )
      .slice(0, 60);
  }, [courseTitle, lessonLabel, notes, query]);
  return (
    <div
      className="distilled-picker"
      role="dialog"
      aria-label="从笔记库选择一篇成品"
      data-testid="distilled-library-picker"
    >
      <div className="distilled-picker-head">
        <strong>从笔记库选择一篇</strong>
        <button
          type="button"
          className="footnote-link"
          onClick={onClose}
          aria-label="关闭笔记库选择"
        >
          关闭
        </button>
      </div>
      <input
        ref={inputRef}
        className="paper-input distilled-picker-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="搜索标题、课程或路径"
        aria-label="搜索笔记"
      />
      {filtered.length === 0 ? (
        <p className="distilled-picker-empty">
          {notes.length === 0 ? '笔记库还没有可对照阅读的成品笔记。' : '没有匹配的成品笔记。'}
        </p>
      ) : (
        <ul className="distilled-picker-list">
          {filtered.map((note) => (
            <li key={note.relPath}>
              <button
                type="button"
                className={`distilled-picker-item${
                  activeRelPath === note.relPath ? ' is-active' : ''
                }`}
                onClick={() => onPick(note)}
              >
                <span className="distilled-picker-title">{noteDisplayTitle(note)}</span>
                <span className="distilled-picker-meta mono">
                  {note.course || '未分类'} · {note.lesson || '未分讲'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
