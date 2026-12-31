import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import { inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import {
  buildFilteredGalleryFrames,
  buildFrameIndexMap,
  formatFrameMarkReason,
  formatGalleryRangeLabel,
  FRAME_MARK_REASON_LABELS,
  nextFrameMarkOpSeq,
  pruneSelectionToVisible,
  reconcileLightboxTransition,
  reconcileMarkOverrides,
  recordFrameMarkOverrides,
  resolveEffectiveUserFrameValue,
  resolveFrameMarkDisplay,
  resolveSingleMarkSubmitTarget,
  type FrameMarkMenuState,
  type FrameMarkOverrideEntry,
  type LightboxTarget
} from '../../src/renderer/src/ui/frameMarkDisplay';
import { runTaskInspectorRequest } from '../../src/renderer/src/modules/DistillQueueModule';
import {
  clampWindowStart,
  computeGalleryWindow,
  GALLERY_WINDOW_SIZE,
  TaskMaterialDrawer
} from '../../src/renderer/src/ui/TaskMaterialDrawer';

const DAY = '2026-12-30';
const URL_A = 'https://www.bilibili.com/video/BV1item324a';
const URL_B = 'https://www.bilibili.com/video/BV1item324b';

function makePng(width: number, height: number, rgb: [number, number, number] = [40, 100, 160]) {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data.set([...rgb, 255], offset);
  }
  return PNG.sync.write(png);
}

const SAMPLE_PNG = makePng(1200, 750);

function makeFrame(
  cardId: string,
  index: number,
  overrides: Partial<TaskFramePreview> = {}
): TaskFramePreview {
  const secs = index * 10;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return {
    cardId,
    anchorSeconds: secs,
    anchorLabel: `${mins}:${String(rem).padStart(2, '0')}`,
    imageUrl: `studydesk-asset://${cardId}.png`,
    imageRelPath: `assets/${DAY}/${cardId}.png`,
    sourceLabel: '自动采样',
    track: 'distill',
    note: '',
    createdAt: `${DAY}T10:00:00Z`,
    fileExists: true,
    ...overrides
  };
}

function makeSnapshot(frames: TaskFramePreview[]): TaskMaterialSnapshot {
  const stats = {
    frames: frames.length,
    transcripts: 0,
    audioDurationLabel: '',
    videoDurationLabel: '2:00',
    hasForegroundNote: false,
    pendingAudioChunks: 0,
    failedAudioChunks: 0
  };
  return {
    ok: true,
    taskId: 'task_item324',
    title: '合成测试课程',
    day: DAY,
    sourceUrl: URL_A,
    packId: 'p'.repeat(32),
    kind: 'web_distill',
    status: 'ready_for_agent',
    summary: {
      headline: '已备好素材',
      pills: [],
      audioRecordedSeconds: 0,
      hasAudio: false,
      needsAsrAction: false,
      technicalDetail: '',
      statusLabel: '待蒸馏',
      statusTone: 'neutral',
      metaParts: [],
      stats
    },
    stats,
    videoStorage: 'external',
    vaultVideoRelPath: null,
    hostedVideoAvailable: false,
    sourceVideoMissing: false,
    sourceDisplayName: 'bilibili.com',
    webJumpSupported: true,
    frames,
    totalFrames: frames.length,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: 0,
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    foregroundNote: null
  };
}

describe('Item 324: backend readback & mark_frame_feedback callback', () => {
  let root: string;
  let store: StudyStore;
  let tasks: TaskStore;
  let feedback: FrameFeedbackStore;
  let vpmStore: VpmStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-item324-'));
    vi.stubEnv('STUDYDESK_FRAME_FEEDBACK_DIR', path.join(root, 'feedback'));
    feedback = new FrameFeedbackStore(path.join(root, 'user'));
    store = new StudyStore(path.join(root, 'store'));
    store.init();
    tasks = new TaskStore({ dbPath: store.dbPath });
    tasks.init();
    vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
  });

  afterEach(() => {
    feedback.close();
    vpmStore.close();
    tasks.close();
    store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function saveCard(id: string, taskId: string, courseUrl: string, t: number, extra: Partial<SaveCardInput> = {}) {
    return store.saveCard({
      id,
      taskId,
      day: DAY,
      created: `${DAY}T10:00:00Z`,
      source: 'webview',
      track: 'distill',
      course: 'Course 324',
      courseUrl,
      anchorSeconds: t,
      width: 1200,
      height: 750,
      note: '',
      transcript: [],
      png: SAMPLE_PNG,
      ...extra
    });
  }

  function makeVpm(onFrameFeedbackChanged?: ConstructorParameters<typeof VpmService>[0]['onFrameFeedbackChanged']) {
    return new VpmService({
      store,
      vpmStore,
      frameFeedback: feedback,
      imageProcessor: nodeImageProcessor,
      getTask: (id) => tasks.getTask(id),
      baseUrl: () => 'http://127.0.0.1:1',
      exportRoot: path.join(root, 'exports'),
      resolveTaskPackId: (taskId) => tasks.getTask(taskId)?.packId ?? null,
      onFrameFeedbackChanged
    });
  }

  it('does not touch feedback.sqlite when frameFeedback.enabled is false', () => {
    const taskA = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: URL_A,
      title: 'Task A',
      durationSeconds: 120
    });
    saveCard('card_a1', taskA.id, URL_A, 10);
    feedback.configure(false, 500);
    const spy = vi.spyOn(feedback, 'getPackFeedback');

    const snapshot = inspectTaskMaterials(
      {
        store,
        tasks,
        frameFeedback: feedback,
        resolveAssetUrl: (rel) => `studydesk-asset://${rel}`
      },
      taskA.id
    );

    expect(spy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(feedback.directory, 'feedback.sqlite'))).toBe(false);
    expect(snapshot.frames).toHaveLength(1);
    expect(snapshot.frames[0]?.agentFrameValue).toBeUndefined();
    expect(snapshot.frames[0]?.agentReason).toBeUndefined();
  });

  it('reads back only agent rows belonging to the inspected task cards when enabled', () => {
    feedback.configure(true, 500);
    const taskA = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: URL_A,
      title: 'Task A',
      durationSeconds: 120
    });
    const taskB = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: URL_B,
      title: 'Task B',
      durationSeconds: 120
    });

    const cardA1 = saveCard('card_a1', taskA.id, URL_A, 5);
    const cardA2 = saveCard('card_a2', taskA.id, URL_A, 15);
    const cardA3 = saveCard('card_a3', taskA.id, URL_A, 25);
    const cardB1 = saveCard('card_b1', taskB.id, URL_B, 10);

    // Human sample row on cardA1 must NOT populate agentFrameValue.
    feedback.record('manual_capture', () => ({
      card: cardA1.card,
      task: taskA,
      imagePath: () => cardA1.imagePath
    }));

    // Agent duplicate row on cardA2 referencing cardA1.
    expect(
      feedback.recordAgentLabel('agent_unnecessary', () => ({
        card: cardA2.card,
        task: taskA,
        imagePath: () => cardA2.imagePath,
        agentReason: 'duplicate',
        duplicateOf: cardA1.card.id
      }))
    ).toBe('recorded');

    // Agent useful row on cardA3 with reason key_content.
    expect(
      feedback.recordAgentLabel('agent_useful', () => ({
        card: cardA3.card,
        task: taskA,
        imagePath: () => cardA3.imagePath,
        agentReason: 'key_content',
        duplicateOf: null
      }))
    ).toBe('recorded');

    // Agent row on taskB must NOT leak into taskA.
    expect(
      feedback.recordAgentLabel('agent_unnecessary', () => ({
        card: cardB1.card,
        task: taskB,
        imagePath: () => cardB1.imagePath,
        agentReason: 'blurry',
        duplicateOf: null
      }))
    ).toBe('recorded');

    const snapshot = inspectTaskMaterials(
      {
        store,
        tasks,
        frameFeedback: feedback,
        resolveAssetUrl: (rel) => `studydesk-asset://${rel}`
      },
      taskA.id
    );

    expect(snapshot.frames.map((f) => f.cardId)).toEqual(['card_a1', 'card_a2', 'card_a3']);
    // card_a1 only has human sample row -> no agent* fields
    expect(snapshot.frames[0]?.agentFrameValue).toBeUndefined();
    expect(snapshot.frames[0]?.agentReason).toBeUndefined();
    // card_a2 has agent duplicate pointing to card_a1
    expect(snapshot.frames[1]?.agentFrameValue).toBe('unnecessary');
    expect(snapshot.frames[1]?.agentReason).toBe('duplicate');
    expect(snapshot.frames[1]?.agentDuplicateOf).toBe('card_a1');
    expect(typeof snapshot.frames[1]?.agentUpdatedAt).toBe('string');
    // card_a3 has agent useful
    expect(snapshot.frames[2]?.agentFrameValue).toBe('useful');
    expect(snapshot.frames[2]?.agentReason).toBe('key_content');
    expect(snapshot.frames[2]?.agentDuplicateOf).toBeNull();
  });

  it('invokes onFrameFeedbackChanged when recorded > 0 and skips when recorded === 0', () => {
    const task = tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      day: DAY,
      sourceUrl: URL_A,
      title: 'Task Notify',
      durationSeconds: 120
    });
    const c1 = saveCard('card_n1', task.id, URL_A, 10);
    const c2 = saveCard('card_n2', task.id, URL_A, 20);
    const onChanged = vi.fn();

    // 1. Disabled -> recorded === 0 -> callback NOT called.
    feedback.configure(false, 500);
    const vpm = makeVpm(onChanged);
    const packList = vpm.listPackSummaries() as { packs: Array<{ pack: string }> };
    const packId = packList.packs[0]!.pack;
    const disabledRes = vpm.markFrameFeedback({
      pack: packId,
      items: [{ card_id: c2.card.id, verdict: 'unnecessary', reason: 'blurry' }]
    });
    expect(disabledRes.recorded).toBe(0);
    expect(onChanged).not.toHaveBeenCalled();

    // 2. Enabled, human label preserved -> recorded === 0 -> callback NOT called.
    feedback.configure(true, 500);
    feedback.record('manual_capture', () => ({
      card: c1.card,
      task,
      imagePath: () => c1.imagePath
    }));
    const preservedRes = vpm.markFrameFeedback({
      pack: packId,
      items: [{ card_id: c1.card.id, verdict: 'unnecessary', reason: 'talking_head' }]
    });
    expect(preservedRes.recorded).toBe(0);
    expect(onChanged).not.toHaveBeenCalled();

    // 3. Enabled, valid agent mark -> recorded === 1 -> callback called with taskIds/cardIds.
    const okRes = vpm.markFrameFeedback({
      pack: packId,
      items: [
        {
          card_id: c2.card.id,
          verdict: 'unnecessary',
          reason: 'duplicate',
          duplicate_of: c1.card.id
        }
      ]
    });
    expect(okRes.recorded).toBe(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledWith({
      taskIds: [task.id],
      cardIds: [c2.card.id],
      recorded: 1
    });

    // 4. Throwing callback must never break MCP markFrameFeedback response.
    const throwingVpm = makeVpm(() => {
      throw new Error('listener boom');
    });
    const safeRes = throwingVpm.markFrameFeedback({
      pack: packId,
      items: [{ card_id: c2.card.id, verdict: 'useful', reason: 'key_content' }]
    });
    expect(safeRes.ok).toBe(true);
    expect(safeRes.recorded).toBe(1);
  });
});

describe('Item 324: frameMarkDisplay priority, labels & tooltips', () => {
  it('maps every backend reason code to concise Chinese label', () => {
    expect(FRAME_MARK_REASON_LABELS).toEqual({
      duplicate: '重复',
      talking_head: '纯口播',
      subtitle_only: '仅字幕',
      blurry: '模糊',
      off_topic: '无关',
      key_content: '关键内容',
      other: '其他'
    });
    expect(formatFrameMarkReason('duplicate')).toBe('重复');
    expect(formatFrameMarkReason('talking_head')).toBe('纯口播');
    expect(formatFrameMarkReason('subtitle_only')).toBe('仅字幕');
    expect(formatFrameMarkReason('blurry')).toBe('模糊');
    expect(formatFrameMarkReason('off_topic')).toBe('无关');
    expect(formatFrameMarkReason('key_content')).toBe('关键内容');
    expect(formatFrameMarkReason('other')).toBe('其他');
    expect(formatFrameMarkReason('')).toBeNull();
    expect(formatFrameMarkReason(null)).toBeNull();
  });

  it('gives human marks priority while preserving AI history in tooltip and lightbox', () => {
    const frames = [
      makeFrame('f1', 0),
      makeFrame('f2', 1, {
        userFrameValue: 'useful',
        agentFrameValue: 'unnecessary',
        agentReason: 'duplicate',
        agentDuplicateOf: 'f1'
      }),
      makeFrame('f3', 2, {
        userFrameValue: 'unnecessary',
        agentFrameValue: 'useful',
        agentReason: 'key_content'
      })
    ];
    const indexMap = buildFrameIndexMap(frames);

    const d2 = resolveFrameMarkDisplay(frames[1]!, indexMap);
    expect(d2.effectiveValue).toBe('useful');
    expect(d2.visualState).toBe('useful');
    expect(d2.source).toBe('human');
    expect(d2.badgeText).toBe('有用');
    expect(d2.cardClassName).toContain('is-useful');
    expect(d2.cardClassName).toContain('is-human-mark');
    expect(d2.tooltip).toContain('人工标记为有用');
    expect(d2.tooltip).toContain('AI 曾标：重复 · 同 #1 · 0:00');
    expect(d2.lightbox.primaryText).toBe('人工：有用');
    expect(d2.lightbox.secondaryPrefix).toBe('AI 曾标：重复');
    expect(d2.lightbox.secondaryDuplicateTarget?.frameNumber).toBe(1);

    const d3 = resolveFrameMarkDisplay(frames[2]!, indexMap);
    expect(d3.effectiveValue).toBe('unnecessary');
    expect(d3.visualState).toBe('unnecessary');
    expect(d3.source).toBe('human');
    expect(d3.badgeText).toBe('废');
    expect(d3.tooltip).toContain('人工标记为废帧');
    expect(d3.tooltip).toContain('AI 曾标：有用 · 关键内容');
  });

  it('splits AI duplicate from generic AI waste and resolves #N references cleanly', () => {
    const frames = [
      makeFrame('f1', 0, { agentFrameValue: 'useful', agentReason: 'key_content' }),
      makeFrame('f2', 1, {
        agentFrameValue: 'unnecessary',
        agentReason: 'duplicate',
        agentDuplicateOf: 'f1'
      }),
      makeFrame('f3', 2, {
        agentFrameValue: 'unnecessary',
        agentDuplicateOf: 'missing-card'
      }),
      makeFrame('f4', 3, { agentFrameValue: 'unnecessary', agentReason: 'talking_head' }),
      makeFrame('f5', 4, { agentFrameValue: 'unnecessary', agentReason: 'subtitle_only' }),
      makeFrame('f6', 5, { agentFrameValue: 'unnecessary', agentReason: 'blurry' }),
      makeFrame('f7', 6, { agentFrameValue: 'unnecessary', agentReason: 'off_topic' }),
      makeFrame('f8', 7, { agentFrameValue: 'unnecessary', agentReason: 'other' }),
      makeFrame('f9', 8)
    ];
    const indexMap = buildFrameIndexMap(frames);

    const useful = resolveFrameMarkDisplay(frames[0]!, indexMap);
    expect(useful.visualState).toBe('useful');
    expect(useful.badgeText).toBe('AI·有用');
    expect(useful.tooltip).toBe('AI 标记为有用 · 原因：关键内容');

    const dup = resolveFrameMarkDisplay(frames[1]!, indexMap);
    expect(dup.visualState).toBe('duplicate');
    expect(dup.badgeText).toBe('AI·重复');
    expect(dup.duplicateHintText).toBe('同 #1');
    expect(dup.duplicateTarget?.globalIndex).toBe(0);
    expect(dup.cardClassName).toContain('is-duplicate');
    expect(dup.tooltip).toBe('AI 标记为废帧 · 原因：重复（同 #1 · 0:00）');

    const dupUnresolved = resolveFrameMarkDisplay(frames[2]!, indexMap);
    expect(dupUnresolved.visualState).toBe('duplicate');
    expect(dupUnresolved.duplicateHintText).toBeNull();
    expect(dupUnresolved.lightbox.unresolvedDuplicate).toBe(true);

    expect(resolveFrameMarkDisplay(frames[3]!, indexMap).badgeText).toBe('AI·纯口播');
    expect(resolveFrameMarkDisplay(frames[4]!, indexMap).badgeText).toBe('AI·仅字幕');
    expect(resolveFrameMarkDisplay(frames[5]!, indexMap).badgeText).toBe('AI·模糊');
    expect(resolveFrameMarkDisplay(frames[6]!, indexMap).badgeText).toBe('AI·无关');
    expect(resolveFrameMarkDisplay(frames[7]!, indexMap).badgeText).toBe('AI·废');

    const unmarked = resolveFrameMarkDisplay(frames[8]!, indexMap);
    expect(unmarked.visualState).toBe('none');
    expect(unmarked.badgeText).toBeNull();
    expect(unmarked.tooltip).toBeNull();
    expect(unmarked.lightbox.hasMark).toBe(false);
  });
});

describe('Item 324: hide-waste filter invariants & drawer rendering', () => {
  it('preserves original #N numbers, clamps pages, counts hidden frames, and prunes selection', () => {
    const frames = Array.from({ length: 24 }, (_, idx) => {
      if (idx % 2 === 1) {
        return makeFrame(`c-${idx + 1}`, idx, {
          agentFrameValue: 'unnecessary',
          agentReason: idx % 4 === 1 ? 'duplicate' : 'talking_head',
          agentDuplicateOf: idx % 4 === 1 ? 'c-1' : null
        });
      }
      if (idx === 0) {
        return makeFrame('c-1', 0, { userFrameValue: 'useful' });
      }
      return makeFrame(`c-${idx + 1}`, idx);
    });

    const filtered = buildFilteredGalleryFrames(frames, true);
    expect(filtered.wasteCount).toBe(12);
    expect(filtered.hiddenCount).toBe(12);
    expect(filtered.isHiding).toBe(true);
    expect(filtered.visibleItems).toHaveLength(12);
    // Original #N preserved: c-3 stays #3, c-23 stays #23.
    expect(filtered.visibleItems[1]?.frame.cardId).toBe('c-3');
    expect(filtered.visibleItems[1]?.frameNumber).toBe(3);
    expect(filtered.visibleItems[11]?.frameNumber).toBe(23);

    // Page clamping from old page 3 (windowStart = 20) down to filtered page 2 (windowStart = 10).
    const clampedStart = clampWindowStart(20, filtered.visibleItems.length, GALLERY_WINDOW_SIZE);
    expect(clampedStart).toBe(10);
    const win = computeGalleryWindow(filtered.visibleItems, clampedStart, GALLERY_WINDOW_SIZE);
    expect(formatGalleryRangeLabel(win.rangeLabel, filtered.hiddenCount)).toBe(
      '第 11–12 张 / 共 12 张 · 已隐藏 12 张废帧'
    );

    // Selection pruning strips hidden waste cardIds while keeping visible ones.
    const visibleIds = new Set(filtered.visibleItems.map((i) => i.frame.cardId));
    const pruned = pruneSelectionToVisible(new Set(['c-1', 'c-2', 'c-3', 'c-4']), visibleIds);
    expect([...pruned]).toEqual(['c-1', 'c-3']);
  });

  it('handles all-hidden waste case cleanly', () => {
    const allWaste = [
      makeFrame('w1', 0, { userFrameValue: 'unnecessary' }),
      makeFrame('w2', 1, { agentFrameValue: 'unnecessary', agentReason: 'blurry' })
    ];
    const filtered = buildFilteredGalleryFrames(allWaste, true);
    expect(filtered.isHiding).toBe(true);
    expect(filtered.hiddenCount).toBe(2);
    expect(filtered.visibleItems).toHaveLength(0);
  });

  it('renders distinct visual states and the inline hide-waste toggle in TaskMaterialDrawer', () => {
    const frames = [
      makeFrame('f1', 0, { userFrameValue: 'useful' }),
      makeFrame('f2', 1, { agentFrameValue: 'useful', agentReason: 'key_content' }),
      makeFrame('f3', 2, {
        agentFrameValue: 'unnecessary',
        agentReason: 'duplicate',
        agentDuplicateOf: 'f1'
      }),
      makeFrame('f4', 3, { agentFrameValue: 'unnecessary', agentReason: 'talking_head' }),
      makeFrame('f5', 4, { agentFrameValue: 'unnecessary', agentReason: 'blurry' }),
      makeFrame('f6', 5, { userFrameValue: 'unnecessary' })
    ];
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        snapshot: makeSnapshot(frames),
        coverage: null,
        runningAsr: false,
        onClose: () => undefined
      })
    );
    expect(html).toContain('AI·有用');
    expect(html).toContain('AI·重复');
    expect(html).toContain('同 #1');
    expect(html).toContain('AI·纯口播');
    expect(html).toContain('AI·模糊');
    expect(html).toContain('is-duplicate is-agent-mark');
    expect(html).toContain('is-useful is-human-mark');
    expect(html).toContain('is-useful is-agent-mark');
    expect(html).toContain('is-unnecessary is-agent-mark');
    expect(html).toContain('is-unnecessary is-human-mark');
    expect(html).toContain('data-testid="toggle-hide-waste-frames"');
    expect(html).toContain('隐藏废帧 (4)');
    expect(html).toContain('AI 标记为废帧 · 原因：重复（同 #1 · 0:00）');
    // Toggle sits directly left of 多选管理 in the same toolbar row.
    expect(html.indexOf('data-testid="toggle-hide-waste-frames"')).toBeLessThan(
      html.indexOf('data-testid="toggle-gallery-multi-select"')
    );
  });

  it('wires DistillQueueModule silent refresh listener for frame-feedback events', () => {
    const queueSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/modules/DistillQueueModule.tsx'),
      'utf8'
    );
    expect(queueSrc).toContain("payload?.reason !== 'frame-feedback'");
    expect(queueSrc).toContain("viewRef.current !== 'inspector'");
    expect(queueSrc).toContain('openTaskInspectorRef.current(activeTaskId, { keepScroll: true, silent: true })');

    const mainSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/main.ts'),
      'utf8'
    );
    expect(mainSrc).toContain('onFrameFeedbackChanged');
    expect(mainSrc).toContain("reason: 'frame-feedback'");
  });

  it('renders inline retry state (not stuck loading) when initial load fails', () => {
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        error: '后台读取超时',
        snapshot: null,
        coverage: null,
        runningAsr: false,
        onRefresh: () => undefined,
        onClose: () => undefined
      })
    );
    expect(html).toContain('data-testid="inspector-error"');
    expect(html).toContain('后台读取超时');
    expect(html).toContain('data-testid="inspector-retry"');
    expect(html).not.toContain('material-inspector-loading');
    expect(html).toMatch(/data-testid="inspector-refresh"[^>]*>/);
    expect(html).not.toMatch(/disabled=""[^>]*data-testid="inspector-refresh"/);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Item 324 Astra R1 regressions: lightbox lock, request race & override reclaim', () => {
  it('P1: locks lightbox by cardId so hiding predecessor A never redirects B mark menu to C', () => {
    const baseFrames = [
      makeFrame('A', 0),
      makeFrame('B', 1),
      makeFrame('C', 2),
      makeFrame('D', 3, { agentFrameValue: 'unnecessary', agentReason: 'blurry' })
    ];
    const initial = buildFilteredGalleryFrames(baseFrames, true);
    expect(initial.visibleItems.map((i) => i.frame.cardId)).toEqual(['A', 'B', 'C']);

    // User opens lightbox on B (index 1) and opens single-frame mark menu on B.
    let target: LightboxTarget | null = { cardId: 'B', fallbackIndex: 1 };
    let markMenu: FrameMarkMenuState = { kind: 'single', cardId: 'B' };

    // MCP marks predecessor A as waste while hideWaste is enabled.
    const afterHideA = buildFilteredGalleryFrames(
      baseFrames.map((f) =>
        f.cardId === 'A' ? { ...f, agentFrameValue: 'unnecessary', agentReason: 'talking_head' } : f
      ),
      true
    );
    expect(afterHideA.visibleItems.map((i) => i.frame.cardId)).toEqual(['B', 'C']);

    const step1 = reconcileLightboxTransition({
      target,
      markMenu,
      visibleItems: afterHideA.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(step1.activeItem?.frame.cardId).toBe('B');
    expect(step1.activeIndex).toBe(0);
    expect(step1.target).toEqual({ cardId: 'B', fallbackIndex: 0 });
    expect(step1.markMenu).toEqual({ kind: 'single', cardId: 'B' });
    // Actual submitted cardId is B, NEVER C.
    expect(resolveSingleMarkSubmitTarget(step1.markMenu, step1.activeItem?.frame.cardId ?? null)).toBe('B');
    // Guard rejects stale menu payload if active card were somehow C.
    expect(resolveSingleMarkSubmitTarget({ kind: 'single', cardId: 'B' }, 'C')).toBeNull();

    // Restore A -> B moves back to index 1 while staying locked on B with menu intact.
    target = step1.target;
    markMenu = step1.markMenu;
    const afterRestoreA = buildFilteredGalleryFrames(baseFrames, true);
    const step2 = reconcileLightboxTransition({
      target,
      markMenu,
      visibleItems: afterRestoreA.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(step2.activeItem?.frame.cardId).toBe('B');
    expect(step2.activeIndex).toBe(1);
    expect(step2.markMenu).toEqual({ kind: 'single', cardId: 'B' });
    expect(resolveSingleMarkSubmitTarget(step2.markMenu, step2.activeItem?.frame.cardId ?? null)).toBe('B');

    // Target B itself disappears (marked waste while hideWaste=true) -> menu closes immediately.
    const afterHideB = buildFilteredGalleryFrames(
      baseFrames.map((f) =>
        f.cardId === 'B' ? { ...f, agentFrameValue: 'unnecessary', agentReason: 'blurry' } : f
      ),
      true
    );
    const step3 = reconcileLightboxTransition({
      target: step2.target,
      markMenu: step2.markMenu,
      visibleItems: afterHideB.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(step3.targetMissing).toBe(true);
    expect(step3.markMenu).toBeNull();
    expect(step3.activeItem?.frame.cardId).toBe('C');
    expect(resolveSingleMarkSubmitTarget(step3.markMenu, step3.activeItem?.frame.cardId ?? null)).toBeNull();

    // All frames hidden -> lightbox and menu both close cleanly.
    const empty = buildFilteredGalleryFrames(
      baseFrames.map((f) => ({ ...f, agentFrameValue: 'unnecessary', agentReason: 'blurry' })),
      true
    );
    const step4 = reconcileLightboxTransition({
      target: step3.target,
      markMenu: { kind: 'single', cardId: 'C' },
      visibleItems: empty.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(step4.target).toBeNull();
    expect(step4.activeItem).toBeNull();
    expect(step4.activeIndex).toBeNull();
    expect(step4.markMenu).toBeNull();
  });

  it('P1: synchronizes gallery windowStart across page boundaries when predecessor hides/reappears', () => {
    const twelveFrames = Array.from({ length: 12 }, (_, idx) => makeFrame(`F${idx}`, idx));
    const initial = buildFilteredGalleryFrames(twelveFrames, true);
    // Viewing F10 at index 10 -> page 2 (windowStart = 10).
    const onPage2 = reconcileLightboxTransition({
      target: { cardId: 'F10', fallbackIndex: 10 },
      markMenu: { kind: 'single', cardId: 'F10' },
      visibleItems: initial.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(onPage2.activeIndex).toBe(10);
    expect(onPage2.windowStart).toBe(10);

    // Hide predecessor F0 -> F10 shifts to index 9 -> page 1 (windowStart = 0).
    const shiftedLeft = buildFilteredGalleryFrames(
      twelveFrames.map((f) =>
        f.cardId === 'F0' ? { ...f, agentFrameValue: 'unnecessary', agentReason: 'talking_head' } : f
      ),
      true
    );
    const movedToPage1 = reconcileLightboxTransition({
      target: onPage2.target,
      markMenu: onPage2.markMenu,
      visibleItems: shiftedLeft.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(movedToPage1.activeItem?.frame.cardId).toBe('F10');
    expect(movedToPage1.activeIndex).toBe(9);
    expect(movedToPage1.windowStart).toBe(0);
    expect(movedToPage1.markMenu).toEqual({ kind: 'single', cardId: 'F10' });

    // Restore F0 -> F10 returns to index 10 -> page 2 (windowStart = 10).
    const movedBack = reconcileLightboxTransition({
      target: movedToPage1.target,
      markMenu: movedToPage1.markMenu,
      visibleItems: initial.visibleItems,
      windowSize: GALLERY_WINDOW_SIZE
    });
    expect(movedBack.activeItem?.frame.cardId).toBe('F10');
    expect(movedBack.activeIndex).toBe(10);
    expect(movedBack.windowStart).toBe(10);
  });

  function createCoordinatorHarness(requests: Array<Deferred<TaskMaterialSnapshot>>) {
    let callIdx = 0;
    let seq = 0;
    let activeTaskId: string | null = null;
    let loading = false;
    let error: string | null = null;
    let snapshot: TaskMaterialSnapshot | null = null;
    let snapshotFetchSeq: number | undefined;
    const loadingHistory: boolean[] = [];
    const toasts: string[] = [];

    const run = (taskId: string, options?: { keepScroll?: boolean; silent?: boolean }) =>
      runTaskInspectorRequest<TaskMaterialSnapshot, null>(taskId, options, {
        nextSeq: () => ++seq,
        getSeq: () => seq,
        getActiveTaskId: () => activeTaskId,
        setActiveTaskId: (id) => {
          activeTaskId = id;
        },
        getSnapshotTaskId: () => snapshot?.taskId ?? null,
        nextSnapshotFetchSeq: () => nextFrameMarkOpSeq(),
        inspectTask: () => requests[callIdx++]!.promise,
        onStartNonSilent: ({ switchingTask }) => {
          loading = true;
          loadingHistory.push(true);
          error = null;
          if (switchingTask) {
            snapshot = null;
            snapshotFetchSeq = undefined;
          }
        },
        onSuccess: ({ snapshot: nextSnap, snapshotFetchSeq: fetchSeq }) => {
          error = null;
          snapshot = nextSnap;
          snapshotFetchSeq = fetchSeq;
        },
        onError: ({ message, silent, hasRenderedSnapshot }) => {
          if (!hasRenderedSnapshot) error = message;
          if (!silent || !hasRenderedSnapshot) toasts.push(message);
        },
        onFinallyLatest: () => {
          loading = false;
          loadingHistory.push(false);
        }
      });

    return {
      run,
      state: () => ({ loading, error, snapshot, snapshotFetchSeq, loadingHistory, toasts })
    };
  }

  it('P2: clears loading when silent refresh supersedes normal load (new finishes first)', async () => {
    const req1 = createDeferred<TaskMaterialSnapshot>();
    const req2 = createDeferred<TaskMaterialSnapshot>();
    const h = createCoordinatorHarness([req1, req2]);

    const p1 = h.run('task_item324');
    expect(h.state().loading).toBe(true);

    const p2 = h.run('task_item324', { keepScroll: true, silent: true });
    expect(h.state().loading).toBe(true);

    const snap2 = makeSnapshot([makeFrame('new', 0)]);
    req2.resolve(snap2);
    await p2;
    expect(h.state().snapshot).toBe(snap2);
    expect(h.state().loading).toBe(false);

    req1.resolve(makeSnapshot([makeFrame('old', 0)]));
    await p1;
    expect(h.state().snapshot).toBe(snap2);
    expect(h.state().loading).toBe(false);
  });

  it('P2: keeps loading until newer silent refresh settles (old finishes first)', async () => {
    const req1 = createDeferred<TaskMaterialSnapshot>();
    const req2 = createDeferred<TaskMaterialSnapshot>();
    const h = createCoordinatorHarness([req1, req2]);

    const p1 = h.run('task_item324');
    const p2 = h.run('task_item324', { keepScroll: true, silent: true });

    req1.resolve(makeSnapshot([makeFrame('old', 0)]));
    await p1;
    expect(h.state().loading).toBe(true);
    expect(h.state().snapshot).toBeNull();

    const snap2 = makeSnapshot([makeFrame('new', 0)]);
    req2.resolve(snap2);
    await p2;
    expect(h.state().snapshot).toBe(snap2);
    expect(h.state().loading).toBe(false);
  });

  it('P2: surfaces error and stops loading when initial load is superseded by failing silent request', async () => {
    const req1 = createDeferred<TaskMaterialSnapshot>();
    const req2 = createDeferred<TaskMaterialSnapshot>();
    const req3 = createDeferred<TaskMaterialSnapshot>();
    const h = createCoordinatorHarness([req1, req2, req3]);

    const p1 = h.run('task_item324');
    const p2 = h.run('task_item324', { keepScroll: true, silent: true });

    req2.reject(new Error('network down'));
    await p2;
    expect(h.state().loading).toBe(false);
    expect(h.state().snapshot).toBeNull();
    expect(h.state().error).toBe('network down');
    expect(h.state().toasts).toEqual(['network down']);

    req1.resolve(makeSnapshot([makeFrame('stale', 0)]));
    await p1;
    expect(h.state().snapshot).toBeNull();
    expect(h.state().error).toBe('network down');

    // Retry clears error and succeeds cleanly.
    const p3 = h.run('task_item324');
    expect(h.state().loading).toBe(true);
    expect(h.state().error).toBeNull();
    const recovered = makeSnapshot([makeFrame('recovered', 0)]);
    req3.resolve(recovered);
    await p3;
    expect(h.state().loading).toBe(false);
    expect(h.state().error).toBeNull();
    expect(h.state().snapshot).toBe(recovered);
  });

  it('P2: does not flicker loading when silent refresh runs on top of existing snapshot', async () => {
    const req1 = createDeferred<TaskMaterialSnapshot>();
    const req2 = createDeferred<TaskMaterialSnapshot>();
    const h = createCoordinatorHarness([req1, req2]);

    const p1 = h.run('task_item324');
    const snap1 = makeSnapshot([makeFrame('v1', 0)]);
    req1.resolve(snap1);
    await p1;
    expect(h.state().loadingHistory).toEqual([true, false]);

    const p2 = h.run('task_item324', { keepScroll: true, silent: true });
    req2.reject(new Error('transient'));
    await p2;
    expect(h.state().loadingHistory).toEqual([true, false, false]);
    expect(h.state().snapshot).toBe(snap1);
    expect(h.state().error).toBeNull();
    expect(h.state().toasts).toEqual([]);
  });

  it('P2: reclaims stale local overrides on newer snapshots while preserving in-flight local writes', async () => {
    let overrides: Record<string, FrameMarkOverrideEntry> = {};

    // 1. Local window marks F1 as useful.
    const write1 = nextFrameMarkOpSeq();
    overrides = recordFrameMarkOverrides(overrides, [{ cardId: 'F1', value: 'useful' }], write1);
    expect(resolveEffectiveUserFrameValue('F1', null, overrides, write1 - 1)).toBe('useful');

    // 2. Another window changes F1 to unnecessary; a newer snapshot fetch starts after write1.
    const reqAfterChange = createDeferred<TaskMaterialSnapshot>();
    const reqInFlight = createDeferred<TaskMaterialSnapshot>();
    const h = createCoordinatorHarness([reqAfterChange, reqInFlight]);

    const p1 = h.run('task_item324', { keepScroll: true, silent: true });
    reqAfterChange.resolve(makeSnapshot([makeFrame('F1', 0, { userFrameValue: 'unnecessary' })]));
    await p1;
    const fetch1Seq = h.state().snapshotFetchSeq!;
    expect(fetch1Seq).toBeGreaterThan(write1);
    expect(resolveEffectiveUserFrameValue('F1', 'unnecessary', overrides, fetch1Seq)).toBe('unnecessary');
    overrides = reconcileMarkOverrides(overrides, fetch1Seq);
    expect(overrides).toEqual({});

    // 3. Snapshot fetch starts FIRST, then local write completes while fetch is in flight -> no flicker.
    const p2 = h.run('task_item324', { keepScroll: true, silent: true });
    const write2 = nextFrameMarkOpSeq();
    overrides = recordFrameMarkOverrides(overrides, [{ cardId: 'F1', value: 'useful' }], write2);
    reqInFlight.resolve(makeSnapshot([makeFrame('F1', 0, { userFrameValue: undefined })]));
    await p2;
    const fetch2Seq = h.state().snapshotFetchSeq!;
    expect(write2).toBeGreaterThan(fetch2Seq);
    expect(resolveEffectiveUserFrameValue('F1', undefined, overrides, fetch2Seq)).toBe('useful');
    expect(reconcileMarkOverrides(overrides, fetch2Seq)).toEqual({
      F1: { value: 'useful', writtenSeq: write2 }
    });

    // 4. Local clear (null) followed by cross-window re-mark to useful -> stale null reclaimed.
    const clearSeq = nextFrameMarkOpSeq();
    overrides = recordFrameMarkOverrides(overrides, [{ cardId: 'F1', value: null }], clearSeq);
    expect(resolveEffectiveUserFrameValue('F1', 'useful', overrides, fetch2Seq)).toBeUndefined();
    const afterClearFetchSeq = nextFrameMarkOpSeq();
    expect(afterClearFetchSeq).toBeGreaterThan(clearSeq);
    expect(resolveEffectiveUserFrameValue('F1', 'useful', overrides, afterClearFetchSeq)).toBe('useful');
    overrides = reconcileMarkOverrides(overrides, afterClearFetchSeq);
    expect(overrides).toEqual({});

    // 5. Repeat-same-value write converges when a previous override had stale opposite value.
    const staleSeq = nextFrameMarkOpSeq();
    overrides = recordFrameMarkOverrides(overrides, [{ cardId: 'F1', value: 'unnecessary' }], staleSeq);
    const repeatSeq = nextFrameMarkOpSeq();
    overrides = recordFrameMarkOverrides(overrides, [{ cardId: 'F1', value: 'useful' }], repeatSeq);
    expect(resolveEffectiveUserFrameValue('F1', 'unnecessary', overrides, staleSeq)).toBe('useful');
    const finalFetchSeq = nextFrameMarkOpSeq();
    overrides = reconcileMarkOverrides(overrides, finalFetchSeq);
    expect(overrides).toEqual({});
  });
});
