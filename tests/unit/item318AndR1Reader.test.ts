import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CardDto } from '../../src/shared/ipc';
import type { NoteSummary } from '../../src/entities/notes/notesVault';
import type { StudyDeskItem, StudyDeskSnapshot } from '../../src/shared/studyDeskHomeContract';
import {
  SHORTCUT_COMMANDS,
  buildShortcutRows,
  filterShortcutRows,
  findShortcutConflicts,
  formatShortcutLabel,
  resolveEffectiveShortcuts,
  validateShortcutRecording
} from '../../src/shared/shortcutRegistry';
import {
  checkShortcutCommandGate,
  resolveCourseViewShortcut,
  resolveShellWindowShortcut
} from '../../src/shared/mainShortcutDispatch';
import {
  collectBoundOtherDeskNotePaths,
  provisionalDistilledCandidate,
  scoreDistilledNotes
} from '../../src/renderer/src/features/studyDesk/distilledNoteMatching';
import {
  chooseInitialDistilledRelPath,
  resolveNotesDotVisible
} from '../../src/renderer/src/ui/DistilledNoteReaderPane';
import {
  isEligibleAutoInsertCaptureCard,
  isManualCropCaptureSource,
  markdownReferencesCard,
  planCaptureAutoInsert
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import {
  advanceCaptureSeenState,
  formatCaptureInsertedToast,
  formatCaptureReadOnlyToast
} from '../../src/renderer/src/ui/NotesPanel';

const read = (file: string): string => fs.readFileSync(file, 'utf8');

function makeCard(overrides: Partial<CardDto> = {}): CardDto {
  return {
    id: 'card-manual-1',
    day: '2026-12-30',
    created: '2026-12-30T10:00:00+08:00',
    source: 'webview',
    track: 'manual',
    captureSource: 'manual-frame',
    course: '二叉树',
    courseUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
    anchor: '1:23',
    anchorSeconds: 83,
    image: '../../assets/2026-12-30/card-manual-1.png',
    audio: null,
    captions: [],
    transcript: [],
    width: 1280,
    height: 720,
    note: '',
    imageUrl: 'studydesk-asset://2026-12-30/card-manual-1.png',
    audioUrl: null,
    ...overrides
  };
}

function makeNote(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    relPath: 'notes/数据结构/二叉树/第1讲.md',
    kind: 'other',
    subject: '数据结构',
    course: '二叉树',
    lesson: '第1讲',
    title: '二叉树 第1讲',
    bytes: 120,
    updatedAt: '2026-12-30T10:00:00.000Z',
    ...overrides
  };
}

function makeDeskItem(overrides: Partial<StudyDeskItem> = {}): StudyDeskItem {
  return {
    id: 'item-p1',
    kind: 'web_video',
    title: '二叉树 第1讲',
    projectId: null,
    projectName: null,
    projectColor: null,
    projectArchived: false,
    sourceKey: 'web:bvid:BV1xx411c7mD:p=1',
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
    localPath: null,
    vaultRelPath: null,
    relativeDir: null,
    sha256: null,
    bytes: null,
    taskId: 'task-p1',
    packId: 'pack-p1',
    noteRelPath: 'notes/数据结构/二叉树/第1讲.md',
    distilledAt: '2026-12-30T10:00:00.000Z',
    todoDoneAt: null,
    dueDate: null,
    sortOrder: 0,
    hidden: false,
    claimId: null,
    createdAt: '2026-12-30T09:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    status: 'video_distilled',
    linkedTaskStatus: 'distilled',
    linkedTaskError: null,
    completed: true,
    noteMissing: false,
    noteConflict: false,
    ...overrides
  };
}

function makeSnapshot(items: StudyDeskItem[]): StudyDeskSnapshot {
  return {
    generatedAt: '2026-12-30T10:00:00.000Z',
    projects: [],
    archivedProjects: [],
    items,
    counts: {
      visibleItems: items.length,
      openTodos: 0,
      confirmedVideos: items.length,
      missingNotes: 0,
      noteConflicts: 0,
      unprojected: items.length
    },
    warnings: []
  };
}

describe('Item 318 · dual-focus frame capture shortcuts', () => {
  it('registers Mod+Shift+S and Mod+Alt+S with zero conflicts while keeping bare S', () => {
    const defaults = resolveEffectiveShortcuts();
    expect(defaults['workbench.captureFrame']).toBe('S');
    expect(defaults['notes.captureVideoFrame']).toBe('Mod+Shift+S');
    expect(defaults['notes.selectCaptureFrame']).toBe('Mod+Alt+S');
    expect(findShortcutConflicts(defaults)).toEqual({});

    expect(formatShortcutLabel(defaults['notes.captureVideoFrame'], 'darwin')).toBe('⌘⇧S');
    expect(formatShortcutLabel(defaults['notes.captureVideoFrame'], 'win32')).toBe('Ctrl+Shift+S');
    expect(formatShortcutLabel(defaults['notes.selectCaptureFrame'], 'darwin')).toBe('⌘⌥S');
    expect(formatShortcutLabel(defaults['notes.selectCaptureFrame'], 'win32')).toBe('Ctrl+Alt+S');

    const cmdDirect = SHORTCUT_COMMANDS.find((c) => c.id === 'notes.captureVideoFrame');
    const cmdSelect = SHORTCUT_COMMANDS.find((c) => c.id === 'notes.selectCaptureFrame');
    expect(cmdDirect?.scope).toBe('workbench');
    expect(cmdSelect?.scope).toBe('workbench');

    expect(validateShortcutRecording('notes.captureVideoFrame', 'Mod+Shift+S', 'darwin').ok).toBe(
      true
    );
    expect(validateShortcutRecording('notes.selectCaptureFrame', 'Mod+Alt+S', 'darwin').ok).toBe(
      true
    );
    expect(validateShortcutRecording('notes.captureVideoFrame', 'S', 'darwin').ok).toBe(false);
    expect(validateShortcutRecording('notes.selectCaptureFrame', 'Alt+S', 'darwin').ok).toBe(false);

    const rows = buildShortcutRows();
    const matched = filterShortcutRows(rows, 'all', '插帧', 'darwin').map((r) => r.command.id);
    expect(matched).toContain('notes.captureVideoFrame');
    expect(matched).toContain('notes.selectCaptureFrame');
  });

  it('dispatches both shortcuts identically from course WebContentsView and shell editor focus', () => {
    const macDirect = {
      type: 'keyDown',
      key: 'S',
      code: 'KeyS',
      meta: true,
      shift: true,
      alt: false,
      control: false,
      isAutoRepeat: false,
      isComposing: false
    };
    const macSelect = {
      type: 'keyDown',
      key: 'ß',
      code: 'KeyS',
      meta: true,
      shift: false,
      alt: true,
      control: false,
      isAutoRepeat: false,
      isComposing: false
    };
    const winDirect = { ...macDirect, meta: false, control: true };
    const winSelect = { ...macSelect, key: 's', meta: false, control: true };

    // Left course WebContentsView focus (even inside editable inputs on the page).
    expect(
      resolveCourseViewShortcut(macDirect, {}, 'darwin', { editableOrComposing: true })
    ).toEqual({
      commandId: 'notes.captureVideoFrame',
      action: { kind: 'capture-frame' }
    });
    expect(
      resolveCourseViewShortcut(macSelect, {}, 'darwin', { editableOrComposing: true })
    ).toEqual({
      commandId: 'notes.selectCaptureFrame',
      action: { kind: 'capture-selection' }
    });
    expect(resolveCourseViewShortcut(winDirect, {}, 'win32')).toEqual({
      commandId: 'notes.captureVideoFrame',
      action: { kind: 'capture-frame' }
    });
    expect(resolveCourseViewShortcut(winSelect, {}, 'win32')).toEqual({
      commandId: 'notes.selectCaptureFrame',
      action: { kind: 'capture-selection' }
    });

    // Right companion Markdown editor / main shell window focus.
    expect(resolveShellWindowShortcut(macDirect, {}, 'darwin')).toEqual({
      commandId: 'notes.captureVideoFrame',
      action: { kind: 'capture-frame' }
    });
    expect(resolveShellWindowShortcut(macSelect, {}, 'darwin')).toEqual({
      commandId: 'notes.selectCaptureFrame',
      action: { kind: 'capture-selection' }
    });
    expect(resolveShellWindowShortcut(winDirect, {}, 'win32')).toEqual({
      commandId: 'notes.captureVideoFrame',
      action: { kind: 'capture-frame' }
    });
    expect(resolveShellWindowShortcut(winSelect, {}, 'win32')).toEqual({
      commandId: 'notes.selectCaptureFrame',
      action: { kind: 'capture-selection' }
    });

    // Modals and shortcut capture lock block both paths.
    expect(resolveCourseViewShortcut(macDirect, {}, 'darwin', undefined, { modalOpen: true })).toBe(
      null
    );
    expect(resolveShellWindowShortcut(macSelect, {}, 'darwin', { modalOpen: true })).toBeNull();
    expect(
      checkShortcutCommandGate('notes.captureVideoFrame', {
        source: 'dom',
        activeModule: 'vault'
      }).allowed
    ).toBe(false);
    expect(
      checkShortcutCommandGate('notes.captureVideoFrame', {
        source: 'module-window',
        standaloneModule: 'notes'
      }).allowed
    ).toBe(true);
    expect(
      checkShortcutCommandGate('notes.selectCaptureFrame', {
        source: 'web-contents-view',
        activeModule: 'workbench'
      }).allowed
    ).toBe(true);
  });

  it('prevents double dispatch in WorkbenchPage and surfaces both shortcuts in ShortcutHelpModal', () => {
    const workbench = read('src/renderer/src/pages/WorkbenchPage.tsx');
    const domOrderSlice = workbench.slice(
      workbench.indexOf('const order: ShortcutCommandId[] = ['),
      workbench.indexOf('for (const id of order)')
    );
    expect(domOrderSlice).not.toContain("'notes.captureVideoFrame'");
    expect(domOrderSlice).not.toContain("'notes.selectCaptureFrame'");
    expect(workbench).toContain("case 'notes.captureVideoFrame':");
    expect(workbench).toContain("case 'notes.selectCaptureFrame':");

    const helpSrc = read('src/renderer/src/ui/ShortcutHelpModal.tsx');
    expect(helpSrc).toContain("'notes.captureVideoFrame'");
    expect(helpSrc).toContain("'notes.selectCaptureFrame'");
    expect(helpSrc).toContain('直接插帧入伴看笔记');
    expect(helpSrc).toContain('自由框选插帧入伴看笔记');
  });
});

describe('Item 318 · deterministic screenshot insertion and idempotency', () => {
  it('marks cold-start empty snapshots ready immediately so the first manual card is never swallowed', () => {
    const initial = { ready: false, cardsDay: '', ids: new Set<string>() };
    const afterEmpty = advanceCaptureSeenState({
      seen: initial,
      cards: [],
      cardsDay: '',
      captureDay: '2026-12-30'
    });
    expect(afterEmpty.nextSeen.ready).toBe(true);
    expect(afterEmpty.newCards).toEqual([]);

    const firstCard = makeCard({ id: 'first-shot' });
    const afterFirst = advanceCaptureSeenState({
      seen: afterEmpty.nextSeen,
      cards: [firstCard],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(afterFirst.newCards.map((c) => c.id)).toEqual(['first-shot']);

    // Re-observing the same card never emits it twice.
    const repeat = advanceCaptureSeenState({
      seen: afterFirst.nextSeen,
      cards: [firstCard],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(repeat.newCards).toEqual([]);
  });

  it('seeds pre-existing cards on non-empty cold start and skips historical browse days', () => {
    const existing = makeCard({ id: 'old-1' });
    const seeded = advanceCaptureSeenState({
      seen: { ready: false, cardsDay: '', ids: new Set() },
      cards: [existing],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(seeded.nextSeen.ready).toBe(true);
    expect(seeded.newCards).toEqual([]);

    const yesterday = advanceCaptureSeenState({
      seen: seeded.nextSeen,
      cards: [makeCard({ id: 'y-1', day: '2026-12-29' })],
      cardsDay: '2026-12-29',
      captureDay: '2026-12-30'
    });
    expect(yesterday.canCaptureToday).toBe(false);
    expect(yesterday.newCards).toEqual([]);
  });

  it('classifies manual-frame as auto-insert eligible and enforces strict Markdown idempotency', () => {
    expect(isManualCropCaptureSource('manual-frame')).toBe(true);
    const frameCard = makeCard({ id: 'direct-42', captureSource: 'manual-frame' });
    expect(
      isEligibleAutoInsertCaptureCard(frameCard, 'https://www.bilibili.com/video/BV1xx411c7mD?p=1')
    ).toBe(true);
    expect(
      isEligibleAutoInsertCaptureCard(frameCard, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2')
    ).toBe(false);

    const first = planCaptureAutoInsert({
      markdown: '随手记',
      cards: [frameCard],
      newCardIds: [frameCard.id],
      currentCourseUrl: frameCard.courseUrl,
      insertedCardIds: new Set()
    });
    expect(first.inserted).toBe(true);
    expect(markdownReferencesCard(first.markdown, frameCard.id)).toBe(true);

    const second = planCaptureAutoInsert({
      markdown: first.markdown,
      cards: [frameCard],
      newCardIds: [frameCard.id],
      currentCourseUrl: frameCard.courseUrl,
      insertedCardIds: new Set()
    });
    expect(second.inserted).toBe(false);
    expect(second.markdown).toBe(first.markdown);
  });

  it('formats distinct toasts for companion tab, background tab, and readOnly recovery draft', () => {
    const card = makeCard({ anchor: '2:15', anchorSeconds: 135 });
    expect(formatCaptureInsertedToast({ confirmed: [card], viewMode: 'notes' })).toBe(
      '已插帧 · 2:15'
    );
    expect(formatCaptureInsertedToast({ confirmed: [card], viewMode: 'distilled' })).toBe(
      '已插帧入伴看 · 2:15'
    );
    expect(formatCaptureInsertedToast({ confirmed: [card], viewMode: 'cards' })).toBe(
      '已插帧入伴看 · 2:15'
    );
    expect(formatCaptureReadOnlyToast('2:15')).toBe(
      '已落卡 · 2:15（当前有待处理的恢复草稿，处理后可插图）'
    );
  });

  it('wires explicit FocusNote payload, manual-frame saving, and fixed 28px button in source', () => {
    const mainSrc = read('src/main/main.ts');
    expect(mainSrc).toContain("captureSource: 'manual-frame'");
    expect(mainSrc).toContain('autoInsertNote: true');
    expect(mainSrc).toContain('trustedIpc.handle(IPC.CaptureVideoFrame');

    const notesSrc = read('src/renderer/src/ui/NotesPanel.tsx');
    expect(notesSrc).toContain('explicitInsertQueueRef');
    expect(notesSrc).toContain('data-testid="btn-capture-frame"');
    expect(notesSrc).toContain('formatCaptureReadOnlyToast');
  });
});

describe('Astra R1 #3–#7 · distilled note reader hardening', () => {
  it('#3: never lights green dot or auto-opens P1 when watching P2 of the same BV', () => {
    const p1Note = makeNote({
      relPath: 'notes/数据结构/二叉树/第1讲.md',
      course: '二叉树',
      lesson: '第1讲'
    });
    const snap = makeSnapshot([makeDeskItem({})]);
    const p2Url = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2';

    const boundOther = collectBoundOtherDeskNotePaths(snap, p2Url);
    expect(boundOther.has(p1Note.relPath)).toBe(true);

    const match = scoreDistilledNotes(
      [p1Note],
      {
        currentCourseUrl: p2Url,
        courseTitle: '二叉树',
        lessonLabel: '第2讲',
        boundOtherRelPaths: boundOther
      },
      null
    );
    expect(match.preferredRelPath).toBeNull();
    expect(match.matchedFromDesk).toBe(false);
    expect(
      resolveNotesDotVisible({
        settled: true,
        hasCandidates: match.candidates.length > 0,
        hasDeskNote: false,
        hasPreferred: Boolean(match.preferredRelPath)
      })
    ).toBe(false);
    expect(
      chooseInitialDistilledRelPath({
        candidates: match.candidates,
        selected: null,
        lessonKey: p2Url,
        lastAutoOpened: null,
        preferredRelPath: match.preferredRelPath
      })
    ).toBeNull();
    expect(
      provisionalDistilledCandidate({
        loading: true,
        match: { candidates: [], preferredRelPath: null, matchedFromDesk: false },
        notes: [p1Note],
        courseTitle: '二叉树',
        lessonLabel: '第2讲',
        boundOtherRelPaths: boundOther,
        currentCourseUrl: p2Url
      })
    ).toBeNull();
  });

  it('#3: never auto-opens another course note sharing the same lesson name 「第一讲」', () => {
    const otherCourseNote = makeNote({
      relPath: 'notes/计算机网络/HTTP/第一讲.md',
      course: 'HTTP',
      lesson: '第一讲',
      title: 'HTTP 第一讲'
    });
    const match = scoreDistilledNotes(
      [otherCourseNote],
      {
        currentCourseUrl: 'https://www.bilibili.com/video/BV1yy411c7mD?p=1',
        courseTitle: '操作系统',
        lessonLabel: '第一讲',
        boundOtherRelPaths: new Set()
      },
      null
    );
    // Still available for manual picker, never auto-selected.
    expect(match.candidates.map((c) => c.relPath)).toEqual([otherCourseNote.relPath]);
    expect(match.preferredRelPath).toBeNull();
    expect(
      resolveNotesDotVisible({
        settled: true,
        hasCandidates: true,
        hasDeskNote: false,
        hasPreferred: Boolean(match.preferredRelPath)
      })
    ).toBe(false);
    expect(
      provisionalDistilledCandidate({
        loading: true,
        match: { candidates: [], preferredRelPath: null, matchedFromDesk: false },
        notes: [otherCourseNote],
        courseTitle: '操作系统',
        lessonLabel: '第一讲'
      })
    ).toBeNull();
  });

  it('#4–#7: verifies manual selection persistence, file version reload, lightbox focus/reset, and memoized word count', () => {
    const notesSrc = read('src/renderer/src/ui/NotesPanel.tsx');
    const readerSrc = read('src/renderer/src/ui/DistilledNoteReaderPane.tsx');

    // #4: manual selection stored per lessonKey separately from auto-selected path.
    expect(notesSrc).toContain('manualDistilledSelection');
    expect(notesSrc).toContain('autoDistilledRelPath');
    expect(notesSrc).toContain('initialRelPath={currentManualDistilledRelPath}');
    expect(notesSrc).toContain('onManualNoteSelected={handleManualNoteSelected}');
    expect(readerSrc).toContain('onManualNoteSelected?.(note)');
    // Auto selection effect never calls onManualNoteSelected.
    const autoEffectStart = readerSrc.indexOf('if (!selectedNoteSummary || !chosenRelPath) return;');
    const autoEffectSlice = readerSrc.slice(autoEffectStart, autoEffectStart + 200);
    expect(autoEffectSlice).not.toContain('onManualNoteSelected');

    // #5: chosenNoteVersion (updatedAt|bytes) drives automatic re-read on same-path overwrite.
    expect(readerSrc).toContain('const chosenNoteVersion = useMemo(');
    expect(readerSrc).toContain('}, [chosenNoteVersion, chosenRelPath, reloadTick]);');
    expect(readerSrc).toContain('onLoadNoteRef.current = onLoadNote;');

    // #6: lightbox clears on lessonKey/chosenRelPath change, listens on window Escape, focuses close & restores opener.
    expect(readerSrc).toContain('lightboxCloseRef.current?.focus();');
    expect(readerSrc).toContain("window.addEventListener('keydown', onKeyDown, true);");
    expect(readerSrc).toContain('opener.focus()');
    const clearStart = readerSrc.lastIndexOf('lightboxOpenerRef.current = null;\n    setLightbox(null);');
    const clearLightboxBlock = readerSrc.slice(clearStart, clearStart + 120);
    expect(clearLightboxBlock).toContain('[chosenRelPath, lessonKey]');

    // #7: countNoteCharacters memoized before early return and never called inline in JSX.
    const memoIdx = readerSrc.indexOf('const characterCount = useMemo(() => countNoteCharacters(markdown), [markdown]);');
    const earlyReturnIdx = readerSrc.indexOf('if (!chosenRelPath) {\n    return (');
    expect(memoIdx).toBeGreaterThan(0);
    expect(earlyReturnIdx).toBeGreaterThan(memoIdx);
    expect(readerSrc).toContain('${characterCount} 字 · 只读对照');
    expect(readerSrc).not.toContain('${countNoteCharacters(markdown)}');
  });
});
