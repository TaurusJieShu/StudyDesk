import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CreateTaskRecordInput } from '../../src/core/contracts';
import { TaskStore } from '../../src/core/taskStore';
import { DatabaseSync } from 'node:sqlite';
import { buildTaskMaterialLedger } from '../../src/plugins/video-distill/materialVersion';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { TRUSTED_IPC_POLICIES } from '../../src/main/trustedIpc';
import { IPC } from '../../src/shared/ipc';
import type { CardRecord } from '../../src/entities/card/model';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import {
  deleteTaskFrame,
  formatDurationHuman,
  formatTaskHumanSummary,
  inspectTaskMaterials,
  setTaskFrameValues,
  listTaskFrameThumbs,
  parseRecordedAudioSeconds,
  resolveTaskCards,
  type TaskInspectorDeps
} from '../../src/entities/store/taskInspector';
import type { TaskHumanSummary } from '../../src/shared/taskInspector';
import type { DistillTask } from '../../src/shared/tasks';
import {
  buildTranscriptClipboardText,
  filterTranscriptLines,
  resolveTranscriptJumpPlan
} from '../../src/renderer/src/ui/TaskMaterialDrawer';

const DAY_A = '2026-12-25';
const DAY_B = '2026-12-26';
const URL_A = 'https://www.bilibili.com/video/BV1lessonA?t=120';
const URL_B = 'https://www.bilibili.com/video/BV1lessonB';

const JIE_COVERAGE =
  'Web 自动蒸馏（scene 场景跳变，sensitivity=medium，轮询 1500ms）：共落卡 22 帧；画面跳变 8 次；' +
  '同步音频：已录制 400.0s（2 段 WAV），本地 whisper 0 段；音频分片 2 段；' +
  'duration_s=813.876（课程页播放器最后读数）。';

const RAW_JARGON = ['sensitivity=', 'duration_s=', '轮询', 'WAV', 'auto_capture', 'pack '];

let tmpRoot = '';
let store: StudyStore;
let tasks: TaskStore;
let deps: TaskInspectorDeps;
let seq = 0;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w37-'));
  store = new StudyStore(path.join(tmpRoot, 'store'));
  store.init();
  tasks = new TaskStore(store.dbPath);
  tasks.init();
  deps = {
    store,
    tasks,
    resolveAssetUrl: (rel) => `studydesk-asset://store/${rel}`
  };
  seq = 0;
});

afterEach(() => {
  tasks.close();
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function stamp(offsetSeconds: number, day = DAY_A): string {
  const base =
    day === DAY_B
      ? Date.parse('2026-12-26T09:00:00.000+08:00')
      : Date.parse('2026-12-25T09:00:00.000+08:00');
  return new Date(base + offsetSeconds * 1000).toISOString();
}

function addCard(overrides: Partial<SaveCardInput> = {}): CardRecord {
  seq += 1;
  const id = overrides.id ?? `card_${seq}`;
  const result = store.saveCard({
    id,
    day: DAY_A,
    created: stamp(seq),
    source: 'webview',
    track: 'distill',
    course: '深度学习',
    courseUrl: URL_A,
    anchorSeconds: 0,
    width: 96,
    height: 54,
    png: Buffer.from(`png-${id}`),
    ...overrides
  });
  return result.card;
}

function createTask(overrides: Partial<CreateTaskRecordInput> & { id: string }): DistillTask {
  return tasks.createTask({
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: '卷积神经网络',
    subject: '深度学习',
    course: '深度学习',
    lesson: '卷积神经网络',
    sourceUrl: URL_A,
    day: DAY_A,
    progress: 100,
    progressLabel: '已就绪',
    frameCount: 0,
    segmentCount: 0,
    durationSeconds: 813.876,
    coverageNote: JIE_COVERAGE,
    ...overrides
  });
}

function createStoreSpy(): { spyDeps: TaskInspectorDeps; calls: string[] } {
  const calls: string[] = [];
  const spyDeps: TaskInspectorDeps = {
    ...deps,
    store: {
      listDay: (day: string) => {
        calls.push(day);
        return store.listDay(day);
      },
      deleteCard: (day, id, options) => store.deleteCard(day, id, options),
      getLessonNote: (courseUrl) => store.getLessonNote(courseUrl),
      resolveAsset: (relativePath) => store.resolveAsset(relativePath)
    }
  };
  return { spyDeps, calls };
}

function summaryText(summary: TaskHumanSummary): string {
  return [summary.headline, ...summary.pills.map((pill) => pill.label)].join('\n');
}

function expectNoJargon(summary: TaskHumanSummary): void {
  const text = summaryText(summary);
  for (const token of RAW_JARGON) {
    expect(text).not.toContain(token);
  }
}

function summarize(
  task: DistillTask,
  overrides: Partial<Parameters<typeof formatTaskHumanSummary>[1]> = {}
): TaskHumanSummary {
  return formatTaskHumanSummary(task, {
    frameCount: 22,
    transcriptCount: 0,
    audioRecordedSeconds: 400,
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    hasForegroundNote: false,
    ...overrides
  });
}

describe('formatDurationHuman 人类可读时长', () => {
  it('rounds fractional seconds and formats mm:ss / h:mm:ss', () => {
    expect(formatDurationHuman(813.876)).toBe('13:34');
    expect(formatDurationHuman(3661)).toBe('1:01:01');
    expect(formatDurationHuman(400)).toBe('6:40');
    expect(formatDurationHuman(59.4)).toBe('0:59');
    expect(formatDurationHuman(60)).toBe('1:00');
    expect(formatDurationHuman(3600)).toBe('1:00:00');
  });

  it('returns an empty string for zero, nullish, negative or non-finite input', () => {
    expect(formatDurationHuman(0)).toBe('');
    expect(formatDurationHuman(0.2)).toBe('');
    expect(formatDurationHuman(-30)).toBe('');
    expect(formatDurationHuman(null)).toBe('');
    expect(formatDurationHuman(undefined)).toBe('');
    expect(formatDurationHuman(Number.NaN)).toBe('');
  });
});

describe('parseRecordedAudioSeconds 录音时长推断', () => {
  it('parses legacy coverage notes that predate task_audio_chunks (已录制 400.0s)', () => {
    const task = createTask({
      id: 'legacy_400',
      coverageNote:
        '旧版自动蒸馏：共落卡 22 帧；同步音频：已录制 400.0s（2 段 WAV）；duration_s=813.876s。'
    });
    expect(parseRecordedAudioSeconds(task, 0, [])).toBe(400);
  });

  it('parses offline batch coverage notes without mistaking the chunk count for seconds', () => {
    const task = createTask({
      id: 'offline_batch',
      coverageNote:
        'Web 自动蒸馏（interval）：离线 ASR：已录制 2 段音频（400.0s WAV）待离线提交 ASR；duration_s=813.876。'
    });
    expect(parseRecordedAudioSeconds(task, 2, [])).toBe(400);
  });

  it('parses trimmed local-video audio track durations (音轨真实时长)', () => {
    const task = createTask({
      id: 'local_video_audio',
      kind: 'local_video',
      coverageNote:
        '本地视频拆分：lecture.mp4；音轨真实时长 360.5s（WAV 采样）；duration_s=360.5s（ffprobe）。'
    });
    expect(parseRecordedAudioSeconds(task, 1, [])).toBe(360.5);
  });

  it('prefers per-card audio metadata when cards were enriched with capture meta', () => {
    const first = addCard({
      id: 'meta_1',
      audio: 'audio/2026-12-25/meta_1.wav',
      audioWindowStart: 0,
      audioDurationSeconds: 200
    });
    const second = addCard({
      id: 'meta_2',
      audio: 'audio/2026-12-25/meta_2.wav',
      audioWindowStart: 200,
      audioDurationSeconds: 200
    });
    const metas = [first, second]
      .map((card) => store.readCardWithMeta(card.id))
      .filter((card): card is NonNullable<typeof card> => card !== null);
    const task = createTask({
      id: 'meta_preferred',
      coverageNote: '已录制 999.0s（旧覆盖说明）'
    });
    expect(parseRecordedAudioSeconds(task, 2, metas)).toBe(400);
  });

  it('falls back to video duration only when audio evidence exists', () => {
    const withAudio = createTask({
      id: 'fallback_duration',
      coverageNote: '没有写明音频秒数的旧记录',
      durationSeconds: 813.876
    });
    expect(parseRecordedAudioSeconds(withAudio, 2, [])).toBe(813.9);

    const noAudio = createTask({
      id: 'no_audio',
      coverageNote: '纯画面，未开启音频',
      durationSeconds: 813.876
    });
    expect(parseRecordedAudioSeconds(noAudio, 0, [])).toBe(0);
  });
});

describe('resolveTaskCards 任务素材隔离', () => {
  it('isolates lesson A from lesson B on the same study day via canonical URL', () => {
    const a1 = addCard({ id: 'a1', courseUrl: URL_A, anchorSeconds: 30 });
    const a2 = addCard({
      id: 'a2',
      courseUrl: 'https://www.bilibili.com/video/BV1lessonA?vd_source=abc&spm_id_from=333',
      anchorSeconds: 10
    });
    const b1 = addCard({ id: 'b1', courseUrl: URL_B, anchorSeconds: 5 });
    const taskA = createTask({ id: 'task_a', sourceUrl: URL_A });

    const resolved = resolveTaskCards(taskA, [b1, a1, a2]);
    expect(resolved.map((card) => card.id)).toEqual(['a2', 'a1']);
  });

  it('keeps exact task ownership strict for two tasks sharing the same lesson URL', () => {
    const t1 = addCard({ id: 't1_card', taskId: 'task_1' });
    const t2 = addCard({ id: 't2_card', taskId: 'task_2' });
    const task1 = createTask({ id: 'task_1', sourceUrl: URL_A });
    const orphan = createTask({ id: 'task_3', sourceUrl: URL_A });

    expect(resolveTaskCards(task1, [t1, t2]).map((card) => card.id)).toEqual(['t1_card']);
    // A same-URL task with no owned cards must never inherit another task's frames.
    expect(resolveTaskCards(orphan, [t1, t2])).toEqual([]);
  });

  it('manual_notes prefers manual cards when distill cards share the lesson URL', () => {
    const manual = addCard({ id: 'manual_card', track: 'manual' });
    const distill = addCard({ id: 'distill_card', track: 'distill' });
    const task = createTask({
      id: 'manual_task',
      kind: 'manual_notes',
      sourceUrl: URL_A
    });
    expect(resolveTaskCards(task, [distill, manual]).map((card) => card.id)).toEqual([
      'manual_card'
    ]);
  });

  it('distill tasks prefer distill cards and fall back to all URL-matched cards', () => {
    const manual = addCard({ id: 'manual_card2', track: 'manual' });
    const distill = addCard({ id: 'distill_card2', track: 'distill' });
    const task = createTask({ id: 'web_task', kind: 'web_distill', sourceUrl: URL_A });
    expect(resolveTaskCards(task, [manual, distill]).map((card) => card.id)).toEqual([
      'distill_card2'
    ]);

    const legacyOnlyManual = addCard({ id: 'legacy_manual', track: 'manual' });
    expect(resolveTaskCards(task, [legacyOnlyManual]).map((card) => card.id)).toEqual([
      'legacy_manual'
    ]);
  });

  it('never returns an unrelated URL even when the course name matches', () => {
    const unrelated = addCard({
      id: 'unrelated',
      course: '深度学习',
      courseUrl: 'https://www.bilibili.com/video/BV1otherLesson'
    });
    const task = createTask({
      id: 'strict_url_task',
      course: '深度学习',
      lesson: '卷积神经网络',
      sourceUrl: URL_A
    });
    expect(resolveTaskCards(task, [unrelated])).toEqual([]);
  });

  it('empty sourceUrl matches by lesson/course text only among URL-less cards', () => {
    const matching = addCard({
      id: 'no_url_match',
      course: '卷积神经网络',
      courseUrl: '',
      track: 'manual'
    });
    const urlBearing = addCard({
      id: 'url_bearing',
      course: '卷积神经网络',
      courseUrl: URL_B,
      track: 'manual'
    });
    const unrelated = addCard({
      id: 'text_unrelated',
      course: '线性代数',
      courseUrl: '',
      track: 'manual'
    });
    const task = createTask({
      id: 'no_url_task',
      kind: 'manual_notes',
      sourceUrl: '',
      course: '卷积神经网络',
      lesson: '卷积神经网络',
      title: '卷积神经网络'
    });
    expect(
      resolveTaskCards(task, [matching, urlBearing, unrelated]).map((card) => card.id)
    ).toEqual(['no_url_match']);
  });
});

describe('formatTaskHumanSummary 中文摘要', () => {
  it('explains untranscribed recorded audio (Jie case: 22 frames, 400s, 0 segments)', () => {
    const task = createTask({
      id: 'jie_task',
      frameCount: 22,
      segmentCount: 0,
      packId: 'a'.repeat(32),
      asrProvider: 'local-whisper',
      coverageNote: JIE_COVERAGE,
      durationSeconds: 813.876
    });
    const summary = summarize(task, { hasForegroundNote: true });

    expect(summary.headline).toBe(
      '已捕获 22 张画面与 6:40 录音，文字尚未转写；点击「立即转写」补全语音转写，或直接交由 Agent 按画面整理。'
    );
    expect(summary.pills).toContainEqual({ label: '22 张画面', tone: 'neutral' });
    expect(summary.pills).toContainEqual({ label: '录音 6:40 · 未转写', tone: 'warning' });
    expect(summary.pills).toContainEqual({ label: '视频 13:34', tone: 'neutral' });
    expect(summary.pills).toContainEqual({ label: '已附伴看笔记', tone: 'neutral' });
    expect(summary.audioRecordedSeconds).toBe(400);
    expect(summary.needsAsrAction).toBe(true);
    expect(summary.technicalDetail).toContain(JIE_COVERAGE);
    expect(summary.technicalDetail).toContain(`packId: ${'a'.repeat(32)}`);
    expect(summary.technicalDetail).toContain('asrProvider: local-whisper');
    expectNoJargon(summary);
  });

  it('celebrates ready frames + transcripts with a brand transcript pill', () => {
    const task = createTask({ id: 'ready_task', frameCount: 22, segmentCount: 28 });
    const summary = summarize(task, { transcriptCount: 28 });

    expect(summary.headline).toBe(
      '素材已齐备（22 张画面 · 28 条语音转写），可直接交由 Agent 或 AI 预整理。'
    );
    expect(summary.pills).toContainEqual({ label: '已转写 28 句', tone: 'brand' });
    expect(summary.needsAsrAction).toBe(false);
    expectNoJargon(summary);
  });

  it('describes frames-only tasks without audio', () => {
    const task = createTask({ id: 'frames_only_task' });
    const summary = summarize(task, {
      frameCount: 22,
      transcriptCount: 0,
      audioRecordedSeconds: 0,
      pendingAudioChunks: 0,
      failedAudioChunks: 0
    });

    expect(summary.headline).toBe('已捕获 22 张画面（无录音），可直接交由 Agent 看图整理。');
    expect(summary.pills).toContainEqual({ label: '22 张画面', tone: 'neutral' });
    expect(summary.needsAsrAction).toBe(false);
    expectNoJargon(summary);
  });

  it('surfaces failed audio chunks as retryable ASR work', () => {
    const task = createTask({ id: 'failed_chunks_task' });
    const summary = summarize(task, {
      transcriptCount: 0,
      failedAudioChunks: 2
    });

    expect(summary.needsAsrAction).toBe(true);
    expect(summary.pills).toContainEqual({
      label: '有 2 段转写失败可重试',
      tone: 'danger'
    });
    expect(summary.headline).toContain('2 段转写失败');
    expect(summary.headline).toContain('立即转写');
    expectNoJargon(summary);

    const partial = summarize(task, { transcriptCount: 4, failedAudioChunks: 2 });
    expect(partial.needsAsrAction).toBe(true);
    expect(partial.pills).toContainEqual({
      label: '有 2 段转写失败可重试',
      tone: 'warning'
    });
    expect(partial.pills).toContainEqual({ label: '已转写 4 句', tone: 'brand' });
    expectNoJargon(partial);
  });

  it('marks pending offline audio with a 待转写 pill and ASR action', () => {
    const task = createTask({ id: 'pending_task' });
    const summary = summarize(task, {
      transcriptCount: 0,
      pendingAudioChunks: 3
    });

    expect(summary.needsAsrAction).toBe(true);
    expect(summary.pills).toContainEqual({ label: '录音 6:40 · 待转写', tone: 'warning' });
    expect(summary.headline).toContain('3 段录音待转写');
    expectNoJargon(summary);
  });

  it('shows clean progress for preparing/queued tasks and suppresses ASR action', () => {
    const preparing = createTask({
      id: 'preparing_task',
      status: 'preparing',
      progress: 42
    });
    const preparingSummary = summarize(preparing, {
      frameCount: 5,
      pendingAudioChunks: 2,
      failedAudioChunks: 1
    });
    expect(preparingSummary.headline).toContain('正在整理素材');
    expect(preparingSummary.pills[0]).toEqual({
      label: '正在整理素材 · 42%',
      tone: 'brand'
    });
    expect(preparingSummary.pills.some((pill) => pill.label.includes('未转写'))).toBe(false);
    expect(preparingSummary.needsAsrAction).toBe(false);
    expectNoJargon(preparingSummary);

    const queued = createTask({ id: 'queued_task', status: 'queued', progress: 0 });
    const queuedSummary = summarize(queued, { frameCount: 0, audioRecordedSeconds: 0 });
    expect(queuedSummary.headline).toContain('排队等待处理');
    expect(queuedSummary.pills[0]).toEqual({ label: '排队等待处理', tone: 'neutral' });
    expect(queuedSummary.needsAsrAction).toBe(false);
    expectNoJargon(queuedSummary);
  });

  it('sanitizes raw telemetry out of failed-task headlines', () => {
    const failed = createTask({
      id: 'failed_task',
      status: 'failed',
      error: 'sensitivity=high 轮询 1500ms duration_s=12.5 WAV auto_capture 中断'
    });
    const summary = summarize(failed, { audioRecordedSeconds: 0, pendingAudioChunks: 0 });

    expect(summary.headline.startsWith('处理中断：')).toBe(true);
    expect(summary.headline).toContain('重试');
    expect(summary.pills).toContainEqual({ label: '处理中断', tone: 'danger' });
    expectNoJargon(summary);
  });

  it('keeps raw jargon out of headline/pills across every state while preserving coverageNote', () => {
    const states: Array<{ task: DistillTask; stats: Parameters<typeof summarize>[1] }> = [
      { task: createTask({ id: 's1' }), stats: {} },
      {
        task: createTask({ id: 's2' }),
        stats: { transcriptCount: 28 }
      },
      {
        task: createTask({ id: 's3' }),
        stats: { audioRecordedSeconds: 0 }
      },
      {
        task: createTask({ id: 's4' }),
        stats: { failedAudioChunks: 2 }
      },
      {
        task: createTask({ id: 's5' }),
        stats: { pendingAudioChunks: 2 }
      },
      {
        task: createTask({ id: 's6', status: 'preparing', progress: 30 }),
        stats: {}
      },
      { task: createTask({ id: 's7', status: 'queued' }), stats: {} },
      {
        task: createTask({
          id: 's8',
          status: 'failed',
          error: 'sensitivity=high 轮询 1500ms duration_s=10 WAV auto_capture'
        }),
        stats: {}
      },
      { task: createTask({ id: 's9', status: 'cancelled' }), stats: {} },
      { task: createTask({ id: 's10', status: 'distilled' }), stats: { transcriptCount: 12 } }
    ];
    for (const state of states) {
      const summary = summarize(state.task, state.stats);
      expectNoJargon(summary);
      expect(summary.technicalDetail).toContain(JIE_COVERAGE);
    }
  });
});

describe('inspectTaskMaterials 素材检查', () => {
  function seedInspectionTask() {
    const task = createTask({
      id: 'task_inspect',
      frameCount: 3,
      segmentCount: 3,
      coverageNote: JIE_COVERAGE,
      packId: 'b'.repeat(32),
      asrProvider: 'local-whisper',
      durationSeconds: 813.876
    });
    // Saved out of chronological order on purpose.
    const c3 = addCard({
      id: 'c3',
      taskId: task.id,
      anchorSeconds: 180,
      created: stamp(30),
      note: 'Web 自动蒸馏 · 画面跳变（视频区域裁剪）'
    });
    const c1 = addCard({
      id: 'c1',
      taskId: task.id,
      anchorSeconds: 20,
      created: stamp(10),
      note: 'Web 自动蒸馏 · 画面跳变（纯净视频帧）',
      audioWindowStart: 20,
      audioDurationSeconds: 30,
      transcript: [{ time: 2, text: '先讲定义' }]
    });
    const c2 = addCard({
      id: 'c2',
      taskId: task.id,
      anchorSeconds: 90,
      created: stamp(20),
      note: 'Web 自动截屏（每 12s 采样，画面变化时新增）',
      audioWindowStart: 90,
      audioDurationSeconds: 30,
      transcript: [{ time: 3, text: '再看公式', timeEstimated: true }]
    });
    const audioCard = addCard({
      id: 'c_audio',
      taskId: task.id,
      anchorSeconds: 95,
      created: stamp(25),
      note: 'Web 自动蒸馏 · 连续音频段（无换页）',
      audio: 'audio/2026-12-25/c_audio.wav',
      audioOnly: true,
      hasImage: false,
      audioWindowStart: 95,
      audioDurationSeconds: 340,
      transcript: [{ time: 10, text: '最后总结' }]
    });
    return { task, c1, c2, c3, audioCard };
  }

  it('sorts frames chronologically, skips audioOnly cards, and keeps totals accurate', () => {
    const { task, audioCard } = seedInspectionTask();
    const snapshot = inspectTaskMaterials(deps, task.id);

    expect(snapshot.ok).toBe(true);
    expect(snapshot.frames.map((frame) => frame.cardId)).toEqual(['c1', 'c2', 'c3']);
    expect(snapshot.frames.map((frame) => frame.anchorSeconds)).toEqual([20, 90, 180]);
    expect(snapshot.frames.map((frame) => frame.anchorLabel)).toEqual(['0:20', '1:30', '3:00']);
    expect(snapshot.frames.some((frame) => frame.cardId === audioCard.id)).toBe(false);
    expect(snapshot.totalFrames).toBe(3);
    expect(snapshot.frames[0]?.track).toBe('distill');
    expect(snapshot.frames[0]?.imageRelPath).toBe('assets/2026-12-25/c1.png');
    expect(snapshot.frames[0]?.imageUrl).toBe('studydesk-asset://store/assets/2026-12-25/c1.png');
    expect(snapshot.frames[0]?.fileExists).toBe(true);
  });

  it('sorts transcripts chronologically with absolute times and preserves timeEstimated', () => {
    const { task } = seedInspectionTask();
    const snapshot = inspectTaskMaterials(deps, task.id);

    expect(snapshot.transcripts.map((line) => line.text)).toEqual([
      '先讲定义',
      '再看公式',
      '最后总结'
    ]);
    expect(snapshot.transcripts.map((line) => line.timeSeconds)).toEqual([22, 93, 105]);
    expect(snapshot.transcripts.map((line) => line.timeLabel)).toEqual(['0:22', '1:33', '1:45']);
    expect(snapshot.transcripts[1]?.timeEstimated).toBe(true);
    expect(snapshot.transcripts[0]?.timeEstimated).toBeUndefined();
    expect(snapshot.transcripts[2]?.cardId).toBe('c_audio');
    expect(new Set(snapshot.transcripts.map((line) => line.id)).size).toBe(3);
    expect(snapshot.totalTranscripts).toBe(3);
  });

  it('keeps unanchored window_relative times visible but non-jumpable, and anchored ones jumpable', () => {
    const task = createTask({ id: 'task_unanchored', frameCount: 1, segmentCount: 1 });
    addCard({
      id: 'unanchored_card',
      taskId: task.id,
      anchorSeconds: 600,
      transcriptTimeBase: 'window_relative',
      audioWindowStart: null,
      audioDurationSeconds: null,
      transcript: [{ time: 12, text: '无起点相对时间句' }]
    });
    const snapshot = inspectTaskMaterials(deps, task.id);
    const line = snapshot.transcripts.find((entry) => entry.text === '无起点相对时间句')!;
    expect(line.timeSeconds).toBe(12);
    expect(line.timeLabel).toBe('0:12');
    expect(line.timeEstimated).toBe(true);
    expect(line.jumpable).toBe(false);
    const plan = resolveTranscriptJumpPlan(snapshot, line);
    expect(plan.ok).toBe(false);
    expect(plan.seconds).toBeUndefined();
    expect(plan.reason).toContain('相对时间');
    expect(buildTranscriptClipboardText(snapshot, line)).toContain('[0:12 ≈]');
    expect(buildTranscriptClipboardText(snapshot, line)).toContain('无起点相对时间句');
    expect(filterTranscriptLines(snapshot.transcripts, '0:12')).toContainEqual(line);

    const anchoredTask = createTask({ id: 'task_anchored', frameCount: 1, segmentCount: 1 });
    addCard({
      id: 'anchored_card',
      taskId: anchoredTask.id,
      anchorSeconds: 600,
      transcriptTimeBase: 'window_relative',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcript: [{ time: 12, text: '有起点相对时间句' }]
    });
    const anchoredSnapshot = inspectTaskMaterials(deps, anchoredTask.id);
    const anchoredLine = anchoredSnapshot.transcripts.find(
      (entry) => entry.text === '有起点相对时间句'
    )!;
    expect(anchoredLine.timeSeconds).toBe(612);
    expect(anchoredLine.jumpable).not.toBe(false);
    expect(resolveTranscriptJumpPlan(anchoredSnapshot, anchoredLine)).toMatchObject({
      ok: true,
      seconds: 612
    });
  });

  it('maps capture families to the six clean human source labels', () => {
    const task = createTask({ id: 'labels_task', frameCount: 6 });
    addCard({
      id: 'manual',
      taskId: task.id,
      track: 'manual',
      captureSource: 'manual-crop',
      anchorSeconds: 1
    });
    addCard({
      id: 'scene',
      taskId: task.id,
      note: 'Web 自动蒸馏 · 画面跳变（纯净视频帧）',
      anchorSeconds: 2
    });
    addCard({
      id: 'interval',
      taskId: task.id,
      note: 'Web 自动截屏（每 12s 采样，画面变化时新增）',
      anchorSeconds: 3
    });
    addCard({
      id: 'extension',
      taskId: task.id,
      source: 'extension',
      anchorSeconds: 4
    });
    addCard({
      id: 'local',
      taskId: task.id,
      note: '本地视频采样帧 1/40 · t=0:04（interval）',
      anchorSeconds: 5
    });
    addCard({
      id: 'viewport',
      taskId: task.id,
      captureSource: 'viewport',
      anchorSeconds: 6
    });

    const snapshot = inspectTaskMaterials(deps, task.id);
    const labels = Object.fromEntries(
      snapshot.frames.map((frame) => [frame.cardId, frame.sourceLabel])
    );
    expect(labels).toEqual({
      manual: '手动框选',
      scene: '画面跳变',
      interval: '定时补帧',
      extension: 'Chrome 扩展',
      local: '本地拆分',
      viewport: '整页截图'
    });
  });

  it('attaches the linked foreground lesson note and summarizes it', () => {
    const { task } = seedInspectionTask();
    store.saveLessonNote({
      courseUrl: URL_A,
      courseTitle: '深度学习 · 卷积神经网络',
      markdown: '# 我的随堂笔记\n\n卷积核共享权重。',
      day: DAY_A
    });

    const snapshot = inspectTaskMaterials(deps, task.id);
    expect(snapshot.foregroundNote).not.toBeNull();
    expect(snapshot.foregroundNote?.title).toBe('深度学习 · 卷积神经网络');
    expect(snapshot.foregroundNote?.markdown).toBe('# 我的随堂笔记\n\n卷积核共享权重。');
    expect(snapshot.foregroundNote?.updatedAt).toBeTruthy();
    expect(snapshot.summary.pills).toContainEqual({ label: '已附伴看笔记', tone: 'neutral' });
  });

  it('truncates huge foreground notes to a bounded preview', () => {
    const { task } = seedInspectionTask();
    const huge = '课堂笔记'.repeat(10_000);
    store.saveLessonNote({
      courseUrl: URL_A,
      courseTitle: '海量笔记',
      markdown: huge,
      day: DAY_A
    });

    const snapshot = inspectTaskMaterials(deps, task.id);
    expect(snapshot.foregroundNote?.markdown.length).toBeLessThan(huge.length);
    expect(snapshot.foregroundNote?.markdown.length).toBeLessThan(20_100);
    expect(snapshot.foregroundNote?.markdown).toContain('已截断预览');
  });

  it('reports missing image files gracefully (fileExists: false)', () => {
    const { task, c2 } = seedInspectionTask();
    fs.rmSync(store.resolveAsset(c2.image), { force: true });

    const snapshot = inspectTaskMaterials(deps, task.id);
    const frame = snapshot.frames.find((entry) => entry.cardId === 'c2');
    expect(frame?.fileExists).toBe(false);
    expect(frame?.imageUrl).toContain('c2.png');
    expect(snapshot.frames.find((entry) => entry.cardId === 'c1')?.fileExists).toBe(true);
  });

  it('never leaks another lesson’s frames or transcripts on the same day', () => {
    const { task } = seedInspectionTask();
    addCard({
      id: 'lesson_b_frame',
      courseUrl: URL_B,
      anchorSeconds: 45,
      transcript: [{ time: 5, text: '另一讲的秘密句子' }]
    });

    const snapshot = inspectTaskMaterials(deps, task.id);
    expect(snapshot.frames.map((frame) => frame.cardId)).toEqual(['c1', 'c2', 'c3']);
    expect(snapshot.transcripts.map((line) => line.text)).not.toContain('另一讲的秘密句子');
    expect(snapshot.totalFrames).toBe(3);
    expect(snapshot.totalTranscripts).toBe(3);
  });

  it('reports audio chunk status and requests ASR when chunks failed', () => {
    const { task, audioCard } = seedInspectionTask();
    tasks.recordAudioChunk({
      id: 'chunk_1',
      taskId: task.id,
      cardId: audioCard.id,
      chunkIndex: 0,
      chunkSeq: 0,
      audioRelPath: 'audio/2026-12-25/c_audio.wav',
      startSec: 0,
      endSec: 200,
      status: 'ok'
    });
    tasks.recordAudioChunk({
      id: 'chunk_2',
      taskId: task.id,
      cardId: audioCard.id,
      chunkIndex: 1,
      chunkSeq: 1,
      audioRelPath: 'audio/2026-12-25/c_audio-2.wav',
      startSec: 200,
      endSec: 400,
      status: 'pending'
    });
    tasks.recordAudioChunk({
      id: 'chunk_3',
      taskId: task.id,
      cardId: audioCard.id,
      chunkIndex: 2,
      chunkSeq: 2,
      audioRelPath: 'audio/2026-12-25/c_audio-3.wav',
      startSec: 400,
      endSec: 420,
      status: 'failed',
      error: 'timeout'
    });

    const snapshot = inspectTaskMaterials(deps, task.id);
    expect(snapshot.audioChunksCount).toBe(3);
    expect(snapshot.pendingAudioChunks).toBe(1);
    expect(snapshot.failedAudioChunks).toBe(1);
    expect(snapshot.summary.audioRecordedSeconds).toBe(400);
    expect(snapshot.summary.needsAsrAction).toBe(true);
    expect(snapshot.summary.pills).toContainEqual({
      label: '有 1 段转写失败可重试',
      tone: 'warning'
    });
  });

  it('caps frames/transcripts while keeping total counts', () => {
    const task = createTask({ id: 'cap_task', frameCount: 5 });
    for (let index = 0; index < 5; index += 1) {
      addCard({
        id: `cap_${index}`,
        taskId: task.id,
        anchorSeconds: index * 10,
        transcript: [{ time: index * 10 + 1, text: `句子 ${index}` }]
      });
    }

    const snapshot = inspectTaskMaterials(deps, task.id, {
      maxFrames: 2,
      maxTranscripts: 2
    });
    expect(snapshot.frames).toHaveLength(2);
    expect(snapshot.totalFrames).toBe(5);
    expect(snapshot.frames.map((frame) => frame.cardId)).toEqual(['cap_0', 'cap_1']);
    expect(snapshot.transcripts).toHaveLength(2);
    expect(snapshot.totalTranscripts).toBe(5);
    expect(snapshot.transcripts[0]?.text).toBe('句子 0');
  });

  it('returns a clean ok:false snapshot for an unknown task', () => {
    const snapshot = inspectTaskMaterials(deps, 'missing_task');
    expect(snapshot.ok).toBe(false);
    expect(snapshot.taskId).toBe('missing_task');
    expect(snapshot.error).toContain('任务不存在');
    expect(snapshot.frames).toEqual([]);
    expect(snapshot.transcripts).toEqual([]);
    expect(snapshot.totalFrames).toBe(0);
    expect(snapshot.foregroundNote).toBeNull();
    expect(snapshot.summary.headline).toContain('未找到');
  });

  it('places null-anchor frames last and falls back to transcriptSegments/plain text', () => {
    const { task, c1, c2, c3 } = seedInspectionTask();
    const nullAnchor = {
      ...c2,
      id: 'c_null',
      anchorSeconds: Number.NaN,
      anchor: '',
      transcript: [],
      transcriptSegments: [{ time: 7, text: '来自 transcriptSegments' }]
    } as unknown as CardRecord;
    const plainTranscript = {
      ...c1,
      id: 'c_plain',
      anchorSeconds: 5,
      anchor: '0:05',
      transcript: [],
      transcriptSegments: ['纯文本原话']
    } as unknown as CardRecord;

    const customDeps: TaskInspectorDeps = {
      ...deps,
      store: {
        listDay: (day) => {
          const existing = store
            .listDay(day)
            .filter((card) => card.id !== 'c1' && card.id !== 'c2');
          return [...existing, nullAnchor, plainTranscript];
        },
        deleteCard: (day, id, options) => store.deleteCard(day, id, options),
        getLessonNote: (courseUrl) => store.getLessonNote(courseUrl),
        resolveAsset: (relativePath) => store.resolveAsset(relativePath)
      }
    };

    const snapshot = inspectTaskMaterials(customDeps, task.id);
    expect(snapshot.frames.at(-1)?.cardId).toBe('c_null');
    expect(snapshot.frames.at(-1)?.anchorSeconds).toBeNull();
    expect(snapshot.frames.at(-1)?.anchorLabel).toBe('时间未知');
    expect(snapshot.frames[0]?.cardId).toBe('c_plain');
    expect(snapshot.frames.some((frame) => frame.cardId === c3.id)).toBe(true);

    const texts = snapshot.transcripts.map((line) => line.text);
    expect(texts).toContain('来自 transcriptSegments');
    expect(texts).toContain('纯文本原话');
  });
});

describe('listTaskFrameThumbs 批量缩略图', () => {
  it('queries listDay at most once per distinct study day', () => {
    const taskA1 = createTask({ id: 'thumbs_a1', sourceUrl: URL_A, day: DAY_A });
    const taskA2 = createTask({ id: 'thumbs_a2', sourceUrl: URL_A, day: DAY_A });
    const taskB = createTask({ id: 'thumbs_b', sourceUrl: URL_B, day: DAY_B });
    addCard({ id: 'ta1_1', taskId: taskA1.id, anchorSeconds: 10 });
    addCard({ id: 'ta2_1', taskId: taskA2.id, anchorSeconds: 20 });
    addCard({ id: 'tb_1', taskId: taskB.id, day: DAY_B, courseUrl: URL_B, anchorSeconds: 30 });

    const { spyDeps, calls } = createStoreSpy();
    const thumbs = listTaskFrameThumbs(
      spyDeps,
      [taskA1.id, taskA2.id, taskB.id, taskA1.id, 'missing_task'],
      6
    );

    expect(calls.slice().sort()).toEqual([DAY_A, DAY_B]);
    expect(calls).toHaveLength(2);
    expect(thumbs[taskA1.id]?.map((thumb) => thumb.cardId)).toEqual(['ta1_1']);
    expect(thumbs[taskA2.id]?.map((thumb) => thumb.cardId)).toEqual(['ta2_1']);
    expect(thumbs[taskB.id]?.map((thumb) => thumb.cardId)).toEqual(['tb_1']);
    expect(thumbs.missing_task).toEqual([]);
  });

  it('evenly samples first/middle/last frames and caps at maxPerTask', () => {
    const task = createTask({ id: 'thumbs_spread', frameCount: 20 });
    for (let index = 0; index < 20; index += 1) {
      addCard({
        id: `spread_${String(index).padStart(2, '0')}`,
        taskId: task.id,
        anchorSeconds: index * 10
      });
    }
    const thumbs = listTaskFrameThumbs(deps, [task.id], 5);
    const anchors = thumbs[task.id]?.map((thumb) => thumb.anchorSeconds) ?? [];
    expect(thumbs[task.id]).toHaveLength(5);
    expect(anchors).toEqual([0, 50, 100, 140, 190]);
    expect(thumbs[task.id]?.[0]?.imageUrl).toContain('spread_00.png');
    expect(thumbs[task.id]?.[4]?.anchorLabel).toBe('3:10');
  });

  it('skips audioOnly cards and respects maxPerTask=0', () => {
    const task = createTask({ id: 'thumbs_visual', frameCount: 2 });
    addCard({ id: 'visual_1', taskId: task.id, anchorSeconds: 10 });
    addCard({
      id: 'audio_only',
      taskId: task.id,
      anchorSeconds: 20,
      audioOnly: true,
      hasImage: false
    });

    const thumbs = listTaskFrameThumbs(deps, [task.id], 6);
    expect(thumbs[task.id]?.map((thumb) => thumb.cardId)).toEqual(['visual_1']);
    expect(listTaskFrameThumbs(deps, [task.id], 0)[task.id]).toEqual([]);
  });
});

describe('deleteTaskFrame 安全删帧', () => {
  it('deletes a frame, removes its asset, and decrements task.frameCount', () => {
    const task = createTask({ id: 'delete_task', frameCount: 3 });
    const first = addCard({ id: 'del_1', taskId: task.id, anchorSeconds: 10 });
    const second = addCard({ id: 'del_2', taskId: task.id, anchorSeconds: 20 });
    addCard({ id: 'del_3', taskId: task.id, anchorSeconds: 30 });
    addCard({
      id: 'del_audio',
      taskId: task.id,
      anchorSeconds: 25,
      audioOnly: true,
      hasImage: false
    });
    const secondAbs = store.resolveAsset(second.image);
    expect(fs.existsSync(secondAbs)).toBe(true);

    const result = deleteTaskFrame(deps, task.id, second.id);
    expect(result).toEqual({
      ok: true,
      taskId: task.id,
      cardId: second.id,
      remainingFrames: 2
    });
    expect(tasks.getTask(task.id)?.frameCount).toBe(2);
    expect(store.readCard(DAY_A, second.id)).toBeNull();
    expect(fs.existsSync(secondAbs)).toBe(false);
    expect(store.readCard(DAY_A, first.id)).not.toBeNull();
  });

  it('refuses to delete a card that belongs to another lesson on the same day', () => {
    const task = createTask({ id: 'guard_task', frameCount: 1 });
    addCard({ id: 'guard_own', taskId: task.id, anchorSeconds: 10 });
    const other = addCard({
      id: 'guard_other',
      courseUrl: URL_B,
      anchorSeconds: 20
    });

    const result = deleteTaskFrame(deps, task.id, other.id);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('不属于');
    expect(result.remainingFrames).toBe(1);
    expect(store.readCard(DAY_A, other.id)).not.toBeNull();
    expect(tasks.getTask(task.id)?.frameCount).toBe(1);
  });

  it('propagates foreground-note citation guard failures cleanly', () => {
    const task = createTask({ id: 'cited_task', frameCount: 2 });
    const cited = addCard({ id: 'cited_card', taskId: task.id, anchorSeconds: 10 });
    addCard({ id: 'free_card', taskId: task.id, anchorSeconds: 20 });
    store.saveLessonNote({
      courseUrl: URL_A,
      courseTitle: '深度学习 · 卷积',
      markdown: `这段引用来自 ![[studydesk-card:${cited.id}]]，不能删。`,
      day: DAY_A
    });

    const result = deleteTaskFrame(deps, task.id, cited.id);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('引用');
    expect(result.error).toContain('深度学习 · 卷积');
    expect(result.remainingFrames).toBe(2);
    expect(store.readCard(DAY_A, cited.id)).not.toBeNull();
    expect(tasks.getTask(task.id)?.frameCount).toBe(2);
  });

  it('refuses unknown tasks, unknown cards, and empty ids without touching storage', () => {
    const missingTask = deleteTaskFrame(deps, 'no_such_task', 'card_x');
    expect(missingTask.ok).toBe(false);
    expect(missingTask.error).toContain('任务不存在');

    const task = createTask({ id: 'unknown_card_task', frameCount: 1 });
    addCard({ id: 'known_card', taskId: task.id, anchorSeconds: 10 });
    const missingCard = deleteTaskFrame(deps, task.id, 'card_missing');
    expect(missingCard.ok).toBe(false);
    expect(missingCard.error).toContain('不属于');
    expect(tasks.getTask(task.id)?.frameCount).toBe(1);

    expect(deleteTaskFrame(deps, '', 'card_x').error).toContain('缺少任务 ID');
    expect(deleteTaskFrame(deps, task.id, '').error).toContain('缺少画面 ID');
  });
});

describe('manual frame value marks', () => {
  it('migrates old cards idempotently and leaves material versions and disabled feedback untouched', () => {
    const task = createTask({ id: 'mark-task' });
    const card = addCard({ id: 'mark-card', taskId: task.id });
    const version = buildTaskMaterialLedger(store, tasks, task).version;
    tasks.close();
    store.close();
    const db = new DatabaseSync(path.join(tmpRoot, 'store', 'studydesk.db'));
    db.exec('ALTER TABLE cards DROP COLUMN user_frame_value');
    db.close();
    store.init();
    tasks.init();
    store.init();
    expect(store.readUserFrameValues([card.id]).size).toBe(0);
    const feedback = new FrameFeedbackStore(tmpRoot);
    feedback.configure(false, 10);
    expect(store.setUserFrameValues([{ cardId: card.id, value: 'useful' }])).toEqual([
      { cardId: card.id, before: null, after: 'useful' }
    ]);
    expect(buildTaskMaterialLedger(store, tasks, task).version).toBe(version);
    expect(fs.existsSync(path.join(tmpRoot, 'frame-feedback'))).toBe(false);
    feedback.close();
    store.close();
    store.init();
    expect(store.readUserFrameValues([card.id]).get(card.id)).toBe('useful');
  });

  it('restricts IPC to tasks and rejects foreign and audio cards while restoring mixed values', () => {
    expect(TRUSTED_IPC_POLICIES[IPC.TasksSetFrameValues]).toEqual({
      workbench: true,
      modules: ['tasks']
    });
    const task = createTask({ id: 'marks-owner' });
    const foreignTask = createTask({ id: 'marks-foreign', sourceUrl: URL_B });
    const a = addCard({ id: 'mark-a', taskId: task.id });
    const b = addCard({ id: 'mark-b', taskId: task.id });
    const audio = addCard({ id: 'mark-audio', taskId: task.id, audioOnly: true });
    const foreign = addCard({ id: 'mark-foreign', taskId: foreignTask.id, courseUrl: URL_B });
    const fullDeps = { ...deps, store };
    for (const cardId of [audio.id, foreign.id]) {
      expect(
        setTaskFrameValues(fullDeps, {
          taskId: task.id,
          changes: [
            { cardId: a.id, value: 'useful' },
            { cardId, value: 'unnecessary' }
          ]
        }).ok
      ).toBe(false);
      expect(store.readUserFrameValues([a.id]).size).toBe(0);
    }
    store.setUserFrameValues([{ cardId: a.id, value: 'useful' }]);
    const result = setTaskFrameValues(fullDeps, {
      taskId: task.id,
      changes: [
        { cardId: a.id, value: 'unnecessary' },
        { cardId: b.id, value: 'unnecessary' },
        { cardId: b.id, value: 'unnecessary' }
      ]
    });
    expect(result.changed).toEqual([
      { cardId: a.id, before: 'useful', after: 'unnecessary' },
      { cardId: b.id, before: null, after: 'unnecessary' }
    ]);
    expect(
      setTaskFrameValues(fullDeps, {
        taskId: task.id,
        changes: result.changed.map(({ cardId, before }) => ({ cardId, value: before }))
      }).ok
    ).toBe(true);
    expect([...store.readUserFrameValues([a.id, b.id])]).toEqual([[a.id, 'useful']]);
  });
});
