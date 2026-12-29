import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildPlaybackTick,
  buildPollStructuralSnapshot,
  decidePollBroadcast
} from '../../src/main/pollStateGuard';
import {
  normalizeBatchTaskDeleteFrameRequest,
  runCoalescedFrameBatchDeletion
} from '../../src/main/frameBatchDelete';
import {
  applyPlaybackTickToAppState,
  buildBatchTaskFrameDeleteRequestOptions,
  buildTaskFrameDeleteRequestOptions
} from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import {
  getCurrentPlaybackTimeSeconds,
  getLatestPlaybackTick,
  publishPlaybackTick,
  subscribePlaybackClock
} from '../../src/renderer/src/features/studyDesk/playbackClockStore';
import {
  CourseBoundsDeduper,
  roundCourseBoundsRect
} from '../../src/renderer/src/features/studyDesk/courseBoundsDeduper';
import { createRafLatestConsumer } from '../../src/renderer/src/features/studyDesk/rafThrottler';
import {
  clampRestoredPage,
  createWorkbenchModuleSessionCache,
  focusTaskTitleButton
} from '../../src/renderer/src/features/studyDesk/moduleSessionCache';
import type { AppState } from '../../src/shared/ipc';
import {
  formatCourseZoomResetTooltip,
  resolveSpeedMenuLayout
} from '../../src/renderer/src/modules/VideoCourseModule';
import { ShortcutSettingsPanel } from '../../src/renderer/src/modules/settings/ShortcutSettingsPanel';

function makePlayback(currentTime: number, paused: boolean) {
  return {
    found: true,
    currentTime,
    duration: 600,
    paused,
    ended: false,
    seeking: false,
    playbackRate: 1,
    readyState: 4,
    error: null,
    mediaKey: 'bilibili:BV1',
    videoId: 'BV1',
    mediaTitle: '示例课程',
    mediaAuthor: '讲师'
  };
}

function makeSnapshotInput(currentTime: number, paused: boolean) {
  return {
    courseUrl: 'https://www.bilibili.com/video/BV1',
    courseTitle: '示例课程',
    playback: makePlayback(currentTime, paused),
    browserNav: {
      canGoBack: false,
      canGoForward: false,
      url: 'https://www.bilibili.com/video/BV1',
      title: '示例课程',
      loading: false,
      playbackRate: 1,
      cookieCount: 0,
      cookieSource: 'persist' as const,
      zoomFactor: 1
    },
    muted: false,
    outputMuted: false,
    day: '2026-12-29',
    captureDay: '2026-12-29',
    selectedDay: '2026-12-29',
    uiZoomFactor: 1,
    courseZoomFactor: 1
  };
}

describe('C01 — 500ms polling never broadcasts full AppState on pure clock ticks or when paused', () => {
  it('paused with unchanged snapshot over 60 ticks (30 seconds) emits ZERO full-state and ZERO tick messages', () => {
    const input = makeSnapshotInput(125.4, true);
    let prev = buildPollStructuralSnapshot(input);
    let lastTick: number | null = 125.4;
    let fullStateBroadcasts = 0;
    let tickBroadcasts = 0;
    for (let i = 0; i < 60; i += 1) {
      const next = buildPollStructuralSnapshot(input);
      const decision = decidePollBroadcast({
        previousSnapshot: prev,
        nextSnapshot: next,
        playback: input.playback,
        courseUrl: input.courseUrl,
        lastTickCurrentTime: lastTick
      });
      if (decision.broadcastFullState) fullStateBroadcasts += 1;
      if (decision.tick) tickBroadcasts += 1;
      prev = next;
      lastTick = decision.nextLastTickCurrentTime;
    }
    expect(fullStateBroadcasts).toBe(0);
    expect(tickBroadcasts).toBe(0);
  });

  it('playing 30 seconds (60 polls) emits ZERO full AppState broadcasts and <=30 lightweight clock ticks', () => {
    const base = makeSnapshotInput(10, false);
    let prev = buildPollStructuralSnapshot(base);
    let lastTick: number | null = 10;
    let fullStateBroadcasts = 0;
    let tickBroadcasts = 0;
    for (let i = 1; i <= 60; i += 1) {
      const input = makeSnapshotInput(10 + i * 0.5, false);
      const next = buildPollStructuralSnapshot(input);
      const decision = decidePollBroadcast({
        previousSnapshot: prev,
        nextSnapshot: next,
        playback: input.playback,
        courseUrl: input.courseUrl,
        lastTickCurrentTime: lastTick
      });
      if (decision.broadcastFullState) fullStateBroadcasts += 1;
      if (decision.tick) tickBroadcasts += 1;
      prev = next;
      lastTick = decision.nextLastTickCurrentTime;
    }
    expect(fullStateBroadcasts).toBe(0);
    expect(tickBroadcasts).toBe(30);
  });

  it('structural changes (pause toggle, rate, mute, day, zoom, url, title) still emit full state immediately', () => {
    const prev = buildPollStructuralSnapshot(makeSnapshotInput(10, false));
    for (const mutate of [
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.playback.paused = true;
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.playback.playbackRate = 1.5;
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.muted = true;
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.selectedDay = '2026-12-28';
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.courseZoomFactor = 1.2;
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.uiZoomFactor = 1.1;
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.courseUrl = 'https://example.com/other';
      },
      (input: ReturnType<typeof makeSnapshotInput>) => {
        input.courseTitle = '新课程标题';
      }
    ]) {
      const nextInput = makeSnapshotInput(10.2, false);
      mutate(nextInput);
      const decision = decidePollBroadcast({
        previousSnapshot: prev,
        nextSnapshot: buildPollStructuralSnapshot(nextInput),
        playback: nextInput.playback,
        courseUrl: nextInput.courseUrl,
        lastTickCurrentTime: 10
      });
      expect(decision.broadcastFullState).toBe(true);
      expect(decision.tick).toBeNull();
    }
  });

  it('applyPlaybackTickToAppState mutates clock refs without changing state reference and notifies clock subscribers', () => {
    const basePlayback = makePlayback(12, false);
    const appState = { playback: basePlayback, tasks: [{ id: 't' }] } as unknown as AppState;
    const listener = vi.fn();
    const unsubscribe = subscribePlaybackClock(listener);
    try {
      const tick = buildPlaybackTick(
        makePlayback(12.5, false),
        'https://www.bilibili.com/video/BV1'
      );
      const updated = applyPlaybackTickToAppState(appState, tick);
      expect(updated).toBe(appState);
      expect(appState.playback.currentTime).toBe(12.5);
      expect(appState.tasks).toHaveLength(1);
      publishPlaybackTick(tick);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getLatestPlaybackTick()?.currentTime).toBe(12.5);
      expect(getCurrentPlaybackTimeSeconds(basePlayback)).toBe(12.5);
    } finally {
      unsubscribe();
    }
  });

  it('static wiring: main.ts pollOnce uses decidePollBroadcast and never unconditionally calls buildState()', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/main.ts'), 'utf8');
    const pollStart = source.indexOf('async function pollOnce()');
    const pollEnd = source.indexOf('async function seekTo(', pollStart);
    const pollBody = source.slice(pollStart, pollEnd);
    expect(pollBody).toContain('decidePollBroadcast({');
    expect(pollBody).toContain('refreshDayIfNeeded({ deferBroadcast: true })');
    expect(pollBody).toContain('IPC.PlaybackTick');
    expect(pollBody).not.toContain('buildState()');
  });
});

describe('C02 — batch frame deletion coalesces broadcasts and retains failed IDs', () => {
  it('50-frame batch deletion yields the event loop between frames and performs exactly 1 refresh + 1 state broadcast', async () => {
    const cardIds = Array.from({ length: 50 }, (_, i) => `card-${i + 1}`);
    let yieldCount = 0;
    const refreshOnce = vi.fn();
    let deletedLive = 50;
    const summary = await runCoalescedFrameBatchDeletion({
      taskId: 'task-1',
      cardIds,
      initialRemainingFrames: 50,
      yieldTurn: async () => {
        yieldCount += 1;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      deleteOne: async () => {
        deletedLive -= 1;
        return { ok: true, remainingFrames: deletedLive };
      },
      refreshOnce
    });
    expect(summary.okCount).toBe(50);
    expect(summary.failCount).toBe(0);
    expect(summary.failedCardIds).toEqual([]);
    expect(summary.remainingFrames).toBe(0);
    expect(yieldCount).toBe(49);
    expect(refreshOnce).toHaveBeenCalledTimes(1);
  });

  it('partial failures keep exact failed IDs in summary while refreshing once; all-fail refreshes 0 times', async () => {
    const cardIds = Array.from({ length: 50 }, (_, i) => `card-${i + 1}`);
    const refreshOnce = vi.fn();
    const summary = await runCoalescedFrameBatchDeletion({
      taskId: 'task-1',
      cardIds,
      initialRemainingFrames: 50,
      yieldTurn: async () => undefined,
      deleteOne: async (cardId) => {
        const index = Number(cardId.split('-')[1]);
        if (index % 10 === 0) {
          return { ok: false, remainingFrames: 45, error: '被伴看笔记引用' };
        }
        return { ok: true };
      },
      refreshOnce
    });
    expect(summary.okCount).toBe(45);
    expect(summary.failCount).toBe(5);
    expect(summary.failedCardIds).toEqual([
      'card-10',
      'card-20',
      'card-30',
      'card-40',
      'card-50'
    ]);
    expect(refreshOnce).toHaveBeenCalledTimes(1);

    refreshOnce.mockClear();
    const allFail = await runCoalescedFrameBatchDeletion({
      taskId: 'task-1',
      cardIds: ['a', 'b'],
      initialRemainingFrames: 2,
      yieldTurn: async () => undefined,
      deleteOne: async () => ({ ok: false, error: '拒绝' }),
      refreshOnce
    });
    expect(allFail.ok).toBe(false);
    expect(allFail.failedCardIds).toEqual(['a', 'b']);
    expect(refreshOnce).not.toHaveBeenCalled();
  });

  it('TaskMaterialDrawer handleBatchDelete keeps failed IDs in multi-select instead of clearing', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/ui/TaskMaterialDrawer.tsx'),
      'utf8'
    );
    const start = source.indexOf('const handleBatchDelete = useCallback');
    const end = source.indexOf('const toggleCardSelected', start);
    const block = source.slice(start, end);
    expect(block).toContain('summary.failedCardIds');
    expect(block).toContain('setSelectedCardIds(failedIds)');
    expect(block).toContain('setMultiSelectMode(true)');
  });

  it('single frame delete no longer double-broadcasts and batch request normalizes/dedupes IDs', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/main/main.ts'), 'utf8');
    const singleIdx = source.indexOf('IPC.TasksDeleteFrame,');
    const singleBlock = source.slice(singleIdx, singleIdx + 900);
    expect(singleBlock).not.toContain('broadcastState()');
    expect(source).toContain('IPC.TasksDeleteFrames,');

    const normalized = normalizeBatchTaskDeleteFrameRequest({
      taskId: '  t9  ',
      cardIds: ['c1', 'c1', ' c2 ', '', 42],
      recoveryRefsOk: true,
      activeNoteRefs: [{ cardId: 'c1', lessonLabel: '草稿' }]
    });
    expect(normalized).toEqual({
      taskId: 't9',
      cardIds: ['c1', 'c2'],
      recoveryRefsOk: true,
      activeNoteRefs: [{ cardId: 'c1', lessonLabel: '草稿' }]
    });
  });

  it('batch recovery preflight scans localStorage once and returns matching refs', () => {
    const store: Record<string, string> = {
      'studydesk.draftRecovery.lesson-1': JSON.stringify({
        lessonKey: 'lesson-1',
        courseTitle: '课 A',
        markdown: '![[studydesk-card:c1]] and studydesk-card:c2',
        seq: 3,
        updatedAt: Date.now()
      })
    };
    const keys = () => Object.keys(store).filter((k) => k.startsWith('studydesk.draftRecovery.'));
    const fakeStorage = {
      get length() {
        return keys().length;
      },
      key: (i: number) => keys()[i] ?? null,
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      }
    };
    const getItemSpy = vi.spyOn(fakeStorage, 'getItem');
    const options = { storage: fakeStorage } as unknown as Parameters<
      typeof buildBatchTaskFrameDeleteRequestOptions
    >[1];
    const result = buildBatchTaskFrameDeleteRequestOptions(['c1', 'c3'], options);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.options.recoveryRefsOk).toBe(true);
      expect(result.options.activeNoteRefs).toEqual([{ cardId: 'c1', lessonLabel: '课 A' }]);
    }
    const single = buildTaskFrameDeleteRequestOptions('c3', options);
    expect(single.ok).toBe(true);
    expect(getItemSpy.mock.calls.length).toBeLessThan(10);
    getItemSpy.mockRestore();
  });
});

describe('C06 — module switch session cache restores position and focus without persistent mounts', () => {
  it('cache stores and restores home filters, expanded groups, queue detail/filter and PDF page', () => {
    const cache = createWorkbenchModuleSessionCache();
    cache.home = {
      filter: 'video',
      selectedProjectId: 'proj-2',
      showAllProjects: true,
      expandedGroups: ['p:proj-2', 'dir:第一章'],
      groupVisibleLimits: { 'dir:第一章': 36 },
      scrollTop: 420
    };
    cache.queue = {
      filterStatus: 'failed',
      inspectingTaskId: 'task-42',
      returnFocusTaskId: 'task-42',
      scrollTop: 260
    };
    cache.pdf = { activeDocId: 'doc-7', page: 18, pdfZoom: 1.25, fitMode: 'width' };

    const restoredHome = { ...cache.home, expandedGroups: [...cache.home!.expandedGroups] };
    expect(restoredHome.filter).toBe('video');
    expect(restoredHome.expandedGroups).toEqual(['p:proj-2', 'dir:第一章']);
    expect(restoredHome.scrollTop).toBe(420);

    const restoredQueue = { ...cache.queue };
    expect(restoredQueue.filterStatus).toBe('failed');
    expect(restoredQueue.inspectingTaskId).toBe('task-42');
    expect(restoredQueue.scrollTop).toBe(260);
    expect(cache.pdf?.activeDocId).toBe('doc-7');
    expect(cache.pdf?.page).toBe(18);
  });

  it('focusTaskTitleButton focuses the original task title link and clamps PDF page', () => {
    const focus = vi.fn();
    const button = { focus, isConnected: true };
    const row = {
      querySelector: vi.fn((selector: string) =>
        selector.includes('task-title-link') ? button : null
      )
    };
    const root = {
      querySelector: vi.fn((selector: string) => (selector.includes('li[data-task-id') ? row : null))
    };
    expect(focusTaskTitleButton(root as unknown as HTMLElement, 'task-42')).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focusTaskTitleButton(root as unknown as HTMLElement, null)).toBe(false);
    expect(clampRestoredPage(99, 20)).toBe(20);
    expect(clampRestoredPage(0, 20)).toBe(1);
  });

  it('components restore cached initial state synchronously on first render', () => {
    const sourceHome = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx'),
      'utf8'
    );
    expect(sourceHome).toContain('homeCache?.filter ?? initialFilter');
    expect(sourceHome).toContain('new Set(homeCache?.expandedGroups ?? [])');
    expect(sourceHome).toContain('sessionCache.home = {');

    const sourceQueue = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/DistillQueueModule.tsx'),
      'utf8'
    );
    expect(sourceQueue).toContain("queueCache?.inspectingTaskId ? 'inspector' : 'queue'");
    expect(sourceQueue).toContain('focusTaskTitleButton(root, targetTaskId)');
    expect(sourceQueue).toContain('sessionCache.queue = {');

    const sourcePdf = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/PdfPptModule.tsx'),
      'utf8'
    );
    expect(sourcePdf).toContain('pdfCache?.activeDocId ?? null');
    expect(sourcePdf).toContain('sessionCache.pdf = { ...latestPdfCacheRef.current }');

    const sourceWb = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/pages/WorkbenchPage.tsx'),
      'utf8'
    );
    expect(sourceWb).toContain("activeModule === 'home' ? (");
    expect(sourceWb).toContain("activeModule === 'tasks' ? (");
    expect(sourceWb).toContain("activeModule === 'pdf' ? (");
  });
});

describe('C07 — splitter drag rAF throttling and bounds deduplication', () => {
  it('createRafLatestConsumer runs one delivery per frame with latest coordinates and flushes final point', () => {
    let rafSeq = 0;
    const callbacks = new Map<number, () => void>();
    const delivered: number[] = [];
    const consumer = createRafLatestConsumer<number>(
      (value) => delivered.push(value),
      (cb) => {
        rafSeq += 1;
        callbacks.set(rafSeq, cb);
        return rafSeq;
      },
      (id) => {
        callbacks.delete(id);
      }
    );

    consumer.schedule(10);
    consumer.schedule(20);
    consumer.schedule(30);
    expect(callbacks.size).toBe(1);
    expect(delivered).toEqual([]);
    const firstBatch = [...callbacks.values()];
    callbacks.clear();
    firstBatch.forEach((cb) => cb());
    expect(delivered).toEqual([30]);

    consumer.schedule(40);
    consumer.schedule(50);
    consumer.flush(55);
    expect(callbacks.size).toBe(0);
    expect(delivered).toEqual([30, 55]);
  });

  it('CourseBoundsDeduper skips identical rounded rects, sends changed rects, and NEVER skips hides', () => {
    const deduper = new CourseBoundsDeduper();
    const rect = { x: 10.2, y: 40.1, width: 500.3, height: 400.4, visible: true };
    expect(roundCourseBoundsRect(rect)).toEqual({
      x: 10,
      y: 40,
      width: 500,
      height: 400,
      visible: true
    });
    expect(deduper.shouldSend(rect)).toBe(true);
    deduper.markSent(rect);
    expect(deduper.shouldSend({ ...rect, x: 10.1, width: 500.2 })).toBe(false);
    expect(deduper.shouldSend({ ...rect, width: 502 })).toBe(true);
    deduper.markSent({ ...rect, width: 502 });
    expect(deduper.shouldSend({ x: 0, y: 0, width: 0, height: 0, visible: false })).toBe(true);
    expect(deduper.shouldSend({ x: 0, y: 0, width: 0, height: 0, visible: false })).toBe(true);
    expect(deduper.shouldSend({ ...rect, modalOnly: true })).toBe(true);
  });
});

describe('B06 & B09 — speed menu placement/selection and shortcut tooltip/conflict height', () => {
  it('B06 wide toolbar uses inline single row; narrow split switches to compact overlay away from nav buttons', () => {
    const wide = resolveSpeedMenuLayout({
      anchorLeft: 700,
      anchorRight: 786,
      barLeft: 60,
      barRight: 1100,
      barTop: 48,
      barBottom: 88,
      addressTop: 54,
      addressHeight: 28,
      navRight: 130,
      windowActionsLeft: 1000
    });
    expect(wide).toEqual({ mode: 'inline', rows: 1 });

    const narrow = resolveSpeedMenuLayout({
      anchorLeft: 470,
      anchorRight: 556,
      barLeft: 60,
      barRight: 620,
      barTop: 48,
      barBottom: 88,
      addressTop: 54,
      addressHeight: 28,
      navRight: 130,
      windowActionsLeft: 530
    });
    expect(narrow.mode).toBe('overlay');
    expect(narrow.style?.left).toBe('136px');
    expect(narrow.style?.width).toBe('388px');
    const top = Number.parseFloat(String(narrow.style?.top));
    const height = Number.parseFloat(String(narrow.style?.height));
    expect(top).toBeGreaterThanOrEqual(48);
    expect(top + height).toBeLessThanOrEqual(88);

    const ultraNarrow = resolveSpeedMenuLayout({
      anchorLeft: 320,
      anchorRight: 406,
      barLeft: 60,
      barRight: 440,
      barTop: 48,
      barBottom: 88,
      addressTop: 54,
      addressHeight: 28,
      navRight: 130,
      windowActionsLeft: 360
    });
    expect(ultraNarrow.mode).toBe('overlay');
    expect(ultraNarrow.rows).toBe(2);
    const ultraTop = Number.parseFloat(String(ultraNarrow.style?.top));
    const ultraHeight = Number.parseFloat(String(ultraNarrow.style?.height));
    expect(ultraTop + ultraHeight).toBeLessThanOrEqual(88);
  });

  it('B06 non-preset stepped rates (0.5x / 2.25x / 2.75x) keep current readout and return focus after selection', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/VideoCourseModule.tsx'),
      'utf8'
    );
    expect(source).toContain('idleLabel={rateLabel}');
    expect(source).toContain('reserveLabels={[');
    expect(source).toContain("'2.25x'");
    expect(source).toContain("'2.75x'");
    expect(source).toContain('aria-checked={selected}');
    expect(source).toContain('?.focus();');

    const css = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/styles/workbench-polish.css'),
      'utf8'
    );
    expect(css).toContain('.video-module .speed-menu button:hover');
    expect(css).toContain('.video-module .speed-menu button.is-selected');
    expect(css).toContain('button.is-selected::before');
  });

  it('B09 zoom reset tooltip reads effective binding and drops parentheses when unassigned', () => {
    expect(formatCourseZoomResetTooltip('Mod+Alt+0', 'darwin')).toBe(
      '当前媒体页缩放，点击重置为 100%（⌘⌥0）'
    );
    expect(formatCourseZoomResetTooltip('Mod+Shift+R', 'darwin')).toBe(
      '当前媒体页缩放，点击重置为 100%（⌘⇧R）'
    );
    expect(formatCourseZoomResetTooltip(null, 'darwin')).toBe(
      '当前媒体页缩放，点击重置为 100%'
    );
    expect(formatCourseZoomResetTooltip('', 'darwin')).toBe(
      '当前媒体页缩放，点击重置为 100%'
    );
    expect(formatCourseZoomResetTooltip(undefined, 'win32')).toBe(
      '当前媒体页缩放，点击重置为 100%'
    );
    expect(formatCourseZoomResetTooltip('Mod+Alt+9', 'win32')).toBe(
      '当前媒体页缩放，点击重置为 100%（Ctrl+Alt+9）'
    );
  });

  it('B09 ShortcutSettingsPanel renders fixed-height single-line conflict text with title tooltip', () => {
    const overrides = {
      'global.zoomIn': 'Mod+Shift+Y',
      'global.zoomOut': 'Mod+Shift+Y',
      'workbench.courseZoomReset': 'Mod+Shift+Y'
    };
    const html = renderToStaticMarkup(
      React.createElement(ShortcutSettingsPanel, {
        overrides,
        onSaveOverrides: async () => true,
        platform: 'darwin'
      })
    );
    expect(html).toContain('shortcut-conflict-text');
    expect(html).toContain('title="与「');
    const css = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/styles/settings-polish.css'),
      'utf8'
    );
    const conflictRule = css.slice(
      css.indexOf('.shortcut-conflict-text {'),
      css.indexOf('}', css.indexOf('.shortcut-conflict-text {')) + 1
    );
    expect(conflictRule).toContain('height: 16px;');
    expect(conflictRule).toContain('line-height: 16px;');
    expect(conflictRule).toContain('white-space: nowrap;');
    expect(conflictRule).toContain('text-overflow: ellipsis;');
    expect(conflictRule).toContain('overflow: hidden;');
    const rowRule = css.slice(
      css.indexOf('.shortcut-command-row {'),
      css.indexOf('}', css.indexOf('.shortcut-command-row {')) + 1
    );
    expect(rowRule).toContain('height: 52px;');
    expect(rowRule).toContain('min-height: 52px;');
    expect(rowRule).toContain('max-height: 52px;');
    expect(rowRule).toContain('overflow: hidden;');
  });
});
