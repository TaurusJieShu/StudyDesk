import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC, type CardDto } from '../../src/shared/ipc';
import {
  consumePendingNoteInsertEntry,
  enqueuePendingNoteInsert,
  type PendingNoteInsertEntry
} from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import {
  advanceCaptureSeenState,
  formatCaptureReadOnlyToast,
  planPendingCaptureDrain
} from '../../src/renderer/src/ui/NotesPanel';
import {
  buildInlineImageMarkdown,
  insertSnippetAtOffset,
  markdownReferencesCard
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const read = (file: string): string => fs.readFileSync(file, 'utf8');

const LESSON_A_URL = 'https://www.bilibili.com/video/BV1xx411c7mD?p=1';
const LESSON_B_URL = 'https://www.bilibili.com/video/BV1xx411c7mD?p=2';
const LESSON_A_KEY = canonicalizeLessonUrl(LESSON_A_URL);
const LESSON_B_KEY = canonicalizeLessonUrl(LESSON_B_URL);

function makeCard(overrides: Partial<CardDto> = {}): CardDto {
  const id = overrides.id ?? 'card-1';
  const day = overrides.day ?? '2026-12-30';
  return {
    id,
    day,
    created: `${day}T10:00:00+08:00`,
    source: 'webview',
    track: 'manual',
    captureSource: 'manual-frame',
    course: '二叉树',
    courseUrl: LESSON_A_URL,
    anchor: '1:23',
    anchorSeconds: 83,
    image: `../../assets/${day}/${id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 1280,
    height: 720,
    note: '',
    imageUrl: `studydesk-asset://${day}/${id}.png`,
    audioUrl: null,
    ...overrides
  };
}

function makePngBytes(): Buffer {
  return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
}

describe('R4 #1 · persistent pending note insert queue and explicit consume', () => {
  it('queues two consecutive direct captures in single-pane video mode and inserts both in order when returning to split mode', () => {
    const card1 = makeCard({ id: 'shot-1', anchor: '1:00', anchorSeconds: 60 });
    const card2 = makeCard({ id: 'shot-2', anchor: '2:00', anchorSeconds: 120 });
    const cardOther = makeCard({
      id: 'shot-b',
      courseUrl: LESSON_B_URL,
      anchor: '0:30',
      anchorSeconds: 30
    });

    // While in single-pane video mode (NotesPanel unmounted), controller keeps both entries.
    let queue: PendingNoteInsertEntry[] = [];
    queue = enqueuePendingNoteInsert(queue, {
      cardId: card1.id,
      lessonKey: LESSON_A_KEY,
      nonce: 1,
      courseUrl: LESSON_A_URL,
      anchor: card1.anchor
    });
    // Duplicate (lessonKey, cardId) is ignored without disturbing order.
    queue = enqueuePendingNoteInsert(queue, {
      cardId: card1.id,
      lessonKey: LESSON_A_KEY,
      nonce: 2,
      courseUrl: LESSON_A_URL,
      anchor: card1.anchor
    });
    queue = enqueuePendingNoteInsert(queue, {
      cardId: card2.id,
      lessonKey: LESSON_A_KEY,
      nonce: 3,
      courseUrl: LESSON_A_URL,
      anchor: card2.anchor
    });
    // Entry for another lesson stays isolated.
    queue = enqueuePendingNoteInsert(queue, {
      cardId: cardOther.id,
      lessonKey: LESSON_B_KEY,
      nonce: 4,
      courseUrl: LESSON_B_URL,
      anchor: cardOther.anchor
    });
    expect(queue.map((e) => `${e.lessonKey}:${e.cardId}`)).toEqual([
      `${LESSON_A_KEY}:shot-1`,
      `${LESSON_A_KEY}:shot-2`,
      `${LESSON_B_KEY}:shot-b`
    ]);

    // Returning to split mode on Lesson A mounts NotesPanel fresh (`seen.ready = false`).
    const seen = advanceCaptureSeenState({
      seen: { ready: false, cardsDay: '', ids: new Set() },
      cards: [card1, card2, cardOther],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(seen.newCards).toEqual([]);

    const plan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: [],
      cards: [card1, card2, cardOther],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: seen.canCaptureToday,
      currentMarkdown: '课上笔记',
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(plan.toInsert.map((c) => c.id)).toEqual(['shot-1', 'shot-2']);
    expect(plan.consumeExplicit).toEqual([]);

    const snippet = plan.toInsert.map((c) => buildInlineImageMarkdown(c)).join('\n\n');
    const inserted = insertSnippetAtOffset('课上笔记', 4, 4, snippet, { blockLevel: true });
    expect(inserted.markdown.indexOf('studydesk-card:shot-1')).toBeGreaterThan(-1);
    expect(inserted.markdown.indexOf('studydesk-card:shot-2')).toBeGreaterThan(
      inserted.markdown.indexOf('studydesk-card:shot-1')
    );

    // Confirm and consume only Lesson A's entries; Lesson B's entry must survive.
    for (const card of plan.toInsert) {
      expect(markdownReferencesCard(inserted.markdown, card.id)).toBe(true);
      const entry = plan.explicitByCardId.get(card.id)!;
      queue = consumePendingNoteInsertEntry(queue, {
        lessonKey: entry.lessonKey,
        cardId: entry.cardId
      });
    }
    expect(queue.map((e) => `${e.lessonKey}:${e.cardId}`)).toEqual([`${LESSON_B_KEY}:shot-b`]);
  });

  it('never replays a deleted image after switching modules and returning to the same lesson', () => {
    const card1 = makeCard({ id: 'shot-del', anchor: '1:10', anchorSeconds: 70 });
    let queue: PendingNoteInsertEntry[] = enqueuePendingNoteInsert([], {
      cardId: card1.id,
      lessonKey: LESSON_A_KEY,
      nonce: 10,
      courseUrl: LESSON_A_URL
    });

    // First mount inserts and consumes `shot-del`.
    const firstPlan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: [],
      cards: [card1],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: true,
      currentMarkdown: '',
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(firstPlan.toInsert.map((c) => c.id)).toEqual(['shot-del']);
    queue = consumePendingNoteInsertEntry(queue, {
      lessonKey: LESSON_A_KEY,
      cardId: 'shot-del'
    });
    expect(queue).toEqual([]);

    // User deletes the reference, switches to Vault (NotesPanel unmounts), returns to Lesson A.
    const remountSeen = advanceCaptureSeenState({
      seen: { ready: false, cardsDay: '', ids: new Set() },
      cards: [card1],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(remountSeen.newCards).toEqual([]);

    const remountPlan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: [],
      cards: [card1],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: true,
      currentMarkdown: '已删除图片后的正文',
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(remountPlan.toInsert).toEqual([]);
    expect(remountPlan.consumeExplicit).toEqual([]);

    // Also verify: if an unconsumed duplicate arrives for a card already in Markdown, it consumes cleanly without duplicating.
    const dupQueue = enqueuePendingNoteInsert([], {
      cardId: card1.id,
      lessonKey: LESSON_A_KEY,
      nonce: 11,
      courseUrl: LESSON_A_URL
    });
    const dupPlan = planPendingCaptureDrain({
      explicitEntries: dupQueue,
      fallbackEntries: [],
      cards: [card1],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: true,
      currentMarkdown: buildInlineImageMarkdown(card1),
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(dupPlan.toInsert).toEqual([]);
    expect(dupPlan.consumeExplicit).toEqual([{ lessonKey: LESSON_A_KEY, cardId: 'shot-del' }]);
  });

  it('consumes explicit insert requests after readOnly recovery rejection so remounting never replays or re-toasts', () => {
    const card1 = makeCard({ id: 'shot-ro', anchor: '3:05', anchorSeconds: 185 });
    let queue: PendingNoteInsertEntry[] = enqueuePendingNoteInsert([], {
      cardId: card1.id,
      lessonKey: LESSON_A_KEY,
      nonce: 20,
      courseUrl: LESSON_A_URL,
      anchor: card1.anchor
    });

    const firstPlan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: [],
      cards: [card1],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: true,
      currentMarkdown: '原正文',
      insertedCardIds: new Set(),
      recoveryLocked: true,
      notifiedReadOnlyIds: new Set()
    });
    expect(firstPlan.toInsert).toEqual([]);
    expect(firstPlan.readOnlyNotifyCards.map((c) => c.id)).toEqual(['shot-ro']);
    expect(formatCaptureReadOnlyToast(firstPlan.readOnlyNotifyCards[0]!.anchor)).toContain(
      '3:05'
    );
    expect(firstPlan.consumeExplicit).toEqual([{ lessonKey: LESSON_A_KEY, cardId: 'shot-ro' }]);

    for (const target of firstPlan.consumeExplicit) {
      queue = consumePendingNoteInsertEntry(queue, target);
    }
    expect(queue).toEqual([]);

    // Switch module away and return (fresh refs, even after unlocking recovery draft).
    const remountPlan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: [],
      cards: [card1],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: true,
      currentMarkdown: '原正文',
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(remountPlan.toInsert).toEqual([]);
    expect(remountPlan.readOnlyNotifyCards).toEqual([]);
  });

  it('wires persistent queue and consume callback through all three NotesPanel call sites in WorkbenchPage', () => {
    const workbenchSrc = read('src/renderer/src/pages/WorkbenchPage.tsx');
    expect(
      (workbenchSrc.match(/pendingNoteInserts=\{desk\.pendingNoteInserts\}/g) ?? []).length
    ).toBe(3);
    expect(
      (
        workbenchSrc.match(
          /onConsumePendingNoteInsert=\{desk\.consumePendingNoteInsert\}/g
        ) ?? []
      ).length
    ).toBe(3);
  });
});

describe('R4 #2 · switching browse day only seeds baseline without reinserting old cards', () => {
  it('returns empty newCards when switching from D-1 to D containing old-today and new-today', () => {
    const yesterdayCard = makeCard({ id: 'old-yday', day: '2026-12-29' });
    const oldToday = makeCard({ id: 'old-today', day: '2026-12-30' });
    const newToday = makeCard({ id: 'new-today', day: '2026-12-30' });

    const onYesterday = advanceCaptureSeenState({
      seen: { ready: true, cardsDay: '2026-12-29', ids: new Set([yesterdayCard.id]) },
      cards: [yesterdayCard],
      cardsDay: '2026-12-29',
      captureDay: '2026-12-30'
    });
    expect(onYesterday.canCaptureToday).toBe(false);
    expect(onYesterday.newCards).toEqual([]);

    // Pure day switch back to D: must emit zero cards.
    const switchedToToday = advanceCaptureSeenState({
      seen: onYesterday.nextSeen,
      cards: [oldToday, newToday],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(switchedToToday.canCaptureToday).toBe(true);
    expect(switchedToToday.newCards).toEqual([]);
    expect(switchedToToday.nextSeen.cardsDay).toBe('2026-12-30');
    expect(switchedToToday.nextSeen.ids.has('old-today')).toBe(true);
    expect(switchedToToday.nextSeen.ids.has('new-today')).toBe(true);

    // Same-day incremental capture still falls back properly when prevDay === nextDay.
    const sameDayExtra = makeCard({ id: 'same-day-extra', day: '2026-12-30' });
    const sameDayDiff = advanceCaptureSeenState({
      seen: switchedToToday.nextSeen,
      cards: [oldToday, newToday, sameDayExtra],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(sameDayDiff.newCards.map((c) => c.id)).toEqual(['same-day-extra']);
  });

  it('inserts only the newly captured card when crossing days with an explicit queue event', () => {
    const oldToday = makeCard({ id: 'old-today', day: '2026-12-30' });
    const newToday = makeCard({ id: 'new-today', day: '2026-12-30' });

    const seenResult = advanceCaptureSeenState({
      seen: { ready: true, cardsDay: '2026-12-29', ids: new Set(['y-1']) },
      cards: [oldToday, newToday],
      cardsDay: '2026-12-30',
      captureDay: '2026-12-30'
    });
    expect(seenResult.newCards).toEqual([]);

    const queue = enqueuePendingNoteInsert([], {
      cardId: 'new-today',
      lessonKey: LESSON_A_KEY,
      nonce: 99,
      courseUrl: LESSON_A_URL
    });
    const plan = planPendingCaptureDrain({
      explicitEntries: queue,
      fallbackEntries: seenResult.newCards.map((card) => ({
        lessonKey: LESSON_A_KEY,
        day: '2026-12-30',
        cardId: card.id,
        card
      })),
      cards: [oldToday, newToday],
      extraCards: new Map(),
      currentLessonKey: LESSON_A_KEY,
      currentCourseUrl: LESSON_A_URL,
      cardsDay: '2026-12-30',
      canCaptureToday: seenResult.canCaptureToday,
      currentMarkdown: '已有正文',
      insertedCardIds: new Set(),
      recoveryLocked: false,
      notifiedReadOnlyIds: new Set()
    });
    expect(plan.toInsert.map((c) => c.id)).toEqual(['new-today']);
    expect(plan.toInsert.some((c) => c.id === 'old-today')).toBe(false);
  });
});

describe('R4 #3 & R4 #5 · main-process direct frame capture guards and hidden-course shortcut hint', () => {
  let tmpDir: string;

  async function importMain() {
    vi.resetModules();
    vi.doMock('electron', () => {
      const noop = () => undefined;
      const app = {
        getAppPath: () => process.cwd(),
        getPath: () => tmpDir,
        setPath: noop,
        setName: noop,
        commandLine: { appendSwitch: noop },
        requestSingleInstanceLock: () => true,
        whenReady: () => new Promise(() => undefined),
        on: noop,
        quit: noop,
        exit: noop
      };
      class FakeBrowserWindow {}
      class FakeWebContents {
        static fromFrame = () => undefined;
      }
      return {
        app,
        BrowserWindow: FakeBrowserWindow,
        WebContents: FakeWebContents,
        webContents: new FakeWebContents(),
        Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
        WebContentsView: class {},
        dialog: {},
        ipcMain: { handle: noop, on: noop },
        nativeTheme: {},
        session: { defaultSession: {}, fromPartition: () => ({}) },
        protocol: { registerSchemesAsPrivileged: noop, handle: noop },
        clipboard: {},
        shell: {},
        screen: {
          getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
        }
      };
    });
    return import('../../src/main/main');
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-r4-main-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('R4 #3: refuses viewport fallback on pages without video or failed video crop, with platform-aware shortcut hints', async () => {
    const main = await importMain();
    expect(main.formatDirectFrameMissingToast('darwin')).toBe(
      '当前页未检测到视频画面，请改用自由框选 (⌘⌥S)'
    );
    expect(main.formatDirectFrameMissingToast('win32')).toBe(
      '当前页未检测到视频画面，请改用自由框选 (Ctrl+Alt+S)'
    );

    // 1. Page without <video>
    const savedNoVideo: unknown[] = [];
    const toastsNoVideo: Array<{ tone: string; text: string }> = [];
    const seenOpts: unknown[] = [];
    const noVideoOutcome = await main.runDirectVideoFrameCapture({
      getSnapshot: () => ({ url: LESSON_A_URL, viewGeneration: 1 }),
      captureFrame: async (options) => {
        seenOpts.push(options);
        return null;
      },
      saveCard: (frame) => savedNoVideo.push(frame),
      toast: (tone, text) => toastsNoVideo.push({ tone, text }),
      platform: 'darwin'
    });
    expect(noVideoOutcome).toBe('missing');
    expect(seenOpts).toEqual([{ allowViewportFallback: false, ignoreDistillPause: true }]);
    expect(savedNoVideo).toEqual([]);
    expect(toastsNoVideo).toEqual([
      { tone: 'info', text: '当前页未检测到视频画面，请改用自由框选 (⌘⌥S)' }
    ]);

    // 2. Video crop failed / viewport frame rejected defensively
    const savedViewport: unknown[] = [];
    const toastsViewport: Array<{ tone: string; text: string }> = [];
    const viewportOutcome = await main.runDirectVideoFrameCapture({
      getSnapshot: () => ({ url: LESSON_A_URL, viewGeneration: 1 }),
      captureFrame: async () => ({
        png: makePngBytes(),
        anchorSeconds: 10,
        durationSeconds: 120,
        title: '登录页',
        url: LESSON_A_URL,
        paused: true,
        captureSource: 'viewport'
      }),
      saveCard: (frame) => savedViewport.push(frame),
      toast: (tone, text) => toastsViewport.push({ tone, text }),
      platform: 'win32'
    });
    expect(viewportOutcome).toBe('missing');
    expect(savedViewport).toEqual([]);
    expect(toastsViewport).toEqual([
      { tone: 'info', text: '当前页未检测到视频画面，请改用自由框选 (Ctrl+Alt+S)' }
    ]);

    // 3. Mid-probe navigation / lesson switch cancels cleanly without cross-lesson save
    let snapshot = { url: LESSON_A_URL, viewGeneration: 3 };
    const savedStale: unknown[] = [];
    const toastsStale: Array<{ tone: string; text: string }> = [];
    const staleOutcome = await main.runDirectVideoFrameCapture({
      getSnapshot: () => snapshot,
      captureFrame: async () => {
        snapshot = { url: LESSON_B_URL, viewGeneration: 4 };
        return {
          png: makePngBytes(),
          anchorSeconds: 5,
          durationSeconds: 60,
          title: '第2讲',
          url: LESSON_B_URL,
          paused: false,
          captureSource: 'video-canvas'
        };
      },
      saveCard: (frame) => savedStale.push(frame),
      toast: (tone, text) => toastsStale.push({ tone, text }),
      platform: 'darwin'
    });
    expect(staleOutcome).toBe('stale');
    expect(savedStale).toEqual([]);
    expect(toastsStale).toEqual([
      { tone: 'info', text: '页面已切换来源，本次插帧已取消，请重试' }
    ]);
    expect(
      main.isDirectFrameCaptureStale(
        { url: LESSON_A_URL, viewGeneration: 3 },
        { url: LESSON_A_URL, viewGeneration: 4 }
      )
    ).toBe(true);
    expect(
      main.isDirectFrameCaptureStale(
        { url: LESSON_A_URL, viewGeneration: 3 },
        { url: LESSON_B_URL, viewGeneration: 3 }
      )
    ).toBe(true);
    expect(
      main.isDirectFrameCaptureStale(
        { url: LESSON_A_URL, viewGeneration: 3 },
        { url: LESSON_A_URL, viewGeneration: 3 }
      )
    ).toBe(false);
  });

  it('R4 #5: shows an explicit hint instead of silently swallowing Mod+Alt+S / Mod+Shift+S when course view is hidden', async () => {
    const main = await importMain();
    const sent: Array<{ channel: string; payload?: unknown }> = [];
    const beginSelection = vi.fn();
    const captureVideoFrame = vi.fn();

    main.setShortcutModalOpenForMain(false);
    main.executeShortcutDispatchForMain(
      { commandId: 'notes.selectCaptureFrame', action: { kind: 'capture-selection' } },
      undefined,
      {
        source: 'main-window',
        activeModule: 'notes',
        isCourseVisible: () => false,
        beginSelection,
        captureVideoFrame,
        sendToMainUi: (channel, payload) => sent.push({ channel, payload })
      }
    );
    main.executeShortcutDispatchForMain(
      { commandId: 'notes.captureVideoFrame', action: { kind: 'capture-frame' } },
      undefined,
      {
        source: 'main-window',
        activeModule: 'notes',
        isCourseVisible: () => false,
        beginSelection,
        captureVideoFrame,
        sendToMainUi: (channel, payload) => sent.push({ channel, payload })
      }
    );
    expect(beginSelection).not.toHaveBeenCalled();
    expect(captureVideoFrame).not.toHaveBeenCalled();
    expect(sent).toEqual([
      {
        channel: IPC.Toast,
        payload: { tone: 'info', text: main.COURSE_HIDDEN_CAPTURE_HINT }
      },
      {
        channel: IPC.Toast,
        payload: { tone: 'info', text: main.COURSE_HIDDEN_CAPTURE_HINT }
      }
    ]);

    // When modal is open, modal gate blocks silently without firing the hidden-course hint.
    sent.length = 0;
    main.setShortcutModalOpenForMain(true);
    main.executeShortcutDispatchForMain(
      { commandId: 'notes.selectCaptureFrame', action: { kind: 'capture-selection' } },
      undefined,
      {
        source: 'main-window',
        activeModule: 'notes',
        isCourseVisible: () => false,
        beginSelection,
        captureVideoFrame,
        sendToMainUi: (channel, payload) => sent.push({ channel, payload })
      }
    );
    expect(sent).toEqual([]);
    main.setShortcutModalOpenForMain(false);
  });
});
