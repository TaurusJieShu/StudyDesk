import { describe, expect, it } from 'vitest';
import { formatTaskHumanSummary } from '../../src/entities/store/taskInspector';
import { buildUnifiedTaskSummary, type UnifiedTaskSummary } from '../../src/shared/taskSummary';
import type { DistillTask } from '../../src/shared/tasks';

const BASE_TASK: DistillTask = {
  id: 'task_summary_base',
  packId: null,
  kind: 'local_video',
  status: 'ready_for_agent',
  title: '线性代数',
  subject: '数学',
  course: '线性代数',
  lesson: '特征值',
  sourceUrl: 'file:///tmp/lecture.mp4',
  localPath: '/tmp/lecture.mp4',
  day: '2026-12-27',
  progress: 100,
  progressLabel: '',
  frameCount: 36,
  segmentCount: 3,
  durationSeconds: 292,
  coverageNote: '',
  error: null,
  createdAt: '2026-12-27T09:00:00.000Z',
  updatedAt: '2026-12-27T09:10:00.000Z'
};

function makeTask(overrides: Partial<DistillTask> = {}): DistillTask {
  return { ...BASE_TASK, ...overrides };
}

const BANNED_DOMAIN_WORDS = ['老师原话', '课堂录音', '随堂笔记', '本讲', '原话'];

function textOf(summary: UnifiedTaskSummary): string {
  return [
    summary.statusLabel,
    summary.headline,
    ...summary.pills.map((pill) => pill.label),
    ...summary.metaParts
  ].join('\n');
}

describe('buildUnifiedTaskSummary 队列与详情统一输出', () => {
  it('本地视频示例产出统一的 status / meta / stats / pills / technicalDetail', () => {
    const task = makeTask({
      frameCount: 36,
      segmentCount: 3,
      durationSeconds: 292,
      audioRecordedSeconds: 280,
      packId: 'a'.repeat(32),
      asrProvider: 'local-whisper',
      coverageNote: '本地视频拆分：lecture.mp4；音轨真实时长 280.0s（WAV 采样）。'
    });
    const summary = buildUnifiedTaskSummary({
      task,
      frameCount: 36,
      transcriptCount: 3,
      audioRecordedSeconds: 280,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      hasForegroundNote: true,
      hasAudio: true
    });

    expect(summary.statusLabel).toBe('素材已就绪');
    expect(summary.statusTone).toBe('brand');
    expect(summary.metaParts).toEqual(['本地视频', '4:52', '36 帧', '已转写 3 条', '12-27']);
    expect(summary.stats).toEqual({
      frames: 36,
      transcripts: 3,
      audioDurationLabel: '4:40',
      videoDurationLabel: '4:52',
      hasForegroundNote: true,
      pendingAudioChunks: 0,
      failedAudioChunks: 0
    });
    expect(summary.pills).toContainEqual({ label: '36 张画面', tone: 'neutral' });
    expect(summary.pills).toContainEqual({ label: '已转写 3 句', tone: 'brand' });
    expect(summary.pills).toContainEqual({ label: '录音 4:40', tone: 'neutral' });
    expect(summary.pills).toContainEqual({ label: '视频 4:52', tone: 'neutral' });
    expect(summary.pills).toContainEqual({ label: '已附伴看笔记', tone: 'neutral' });
    expect(summary.audioRecordedSeconds).toBe(280);
    expect(summary.hasAudio).toBe(true);
    expect(summary.needsAsrAction).toBe(false);
    expect(summary.technicalDetail).toContain('packId: ' + 'a'.repeat(32));
    expect(summary.technicalDetail).toContain('asrProvider: local-whisper');
    expect(summary.technicalDetail).toContain('本地视频拆分：lecture.mp4');
    expect(summary.headline).toContain('36 张画面');
    expect(summary.headline).toContain('3 条语音转写');
  });

  it('单参数调用与 formatTaskHumanSummary 共享同一份摘要逻辑', () => {
    const task = makeTask({
      frameCount: 12,
      segmentCount: 2,
      durationSeconds: 100,
      audioRecordedSeconds: 90,
      coverageNote: 'sync note',
      packId: 'b'.repeat(32),
      asrProvider: 'macos-speech'
    });
    const direct = buildUnifiedTaskSummary(task);
    const fromInspector = formatTaskHumanSummary(task, {
      frameCount: 12,
      transcriptCount: 2,
      audioRecordedSeconds: 90,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      hasForegroundNote: false,
      hasAudio: true
    });
    const explicit = buildUnifiedTaskSummary({
      task,
      frameCount: 12,
      transcriptCount: 2,
      audioRecordedSeconds: 90,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      hasForegroundNote: false,
      hasAudio: true
    });

    expect(direct).toEqual(explicit);
    expect(fromInspector).toEqual(explicit);
    expect(fromInspector.statusLabel).toBe('素材已就绪');
    expect(fromInspector.metaParts).toEqual(['本地视频', '1:40', '12 帧', '已转写 2 条', '12-27']);
    expect(fromInspector.stats?.videoDurationLabel).toBe('1:40');
    expect(fromInspector.technicalDetail).toBe(
      ['sync note', 'packId: ' + 'b'.repeat(32), 'asrProvider: macos-speech'].join('\n')
    );
  });

  it('独立调用时从任务字段和 coverageNote 推导音频/转写统计', () => {
    const task = makeTask({
      frameCount: 22,
      segmentCount: 0,
      durationSeconds: 813.876,
      coverageNote: 'Web 自动蒸馏：已录制 400.0s（2 段 WAV）；duration_s=813.876。'
    });
    const summary = buildUnifiedTaskSummary(task);
    expect(summary.stats?.frames).toBe(22);
    expect(summary.stats?.transcripts).toBe(0);
    expect(summary.stats?.audioDurationLabel).toBe('6:40');
    expect(summary.stats?.videoDurationLabel).toBe('13:34');
    expect(summary.audioRecordedSeconds).toBe(400);
    expect(summary.hasAudio).toBe(true);
    expect(summary.needsAsrAction).toBe(true);
    expect(summary.pills).toContainEqual({ label: '录音 6:40 · 未转写', tone: 'warning' });
    expect(summary.headline).toContain('语音转写');
  });

  it('使用通用中性文案，不含领域化硬编码', () => {
    const variants: DistillTask[] = [
      makeTask({ id: 'v1', status: 'queued' }),
      makeTask({ id: 'v2', status: 'preparing', progress: 42 }),
      makeTask({ id: 'v3', status: 'ready_for_agent' }),
      makeTask({
        id: 'v4',
        kind: 'web_distill',
        status: 'ready_for_agent',
        frameCount: 22,
        segmentCount: 0,
        audioRecordedSeconds: 400,
        durationSeconds: 813.876
      }),
      makeTask({
        id: 'v5',
        status: 'failed',
        error: 'sensitivity=high 轮询 1500ms WAV auto_capture 中断'
      }),
      makeTask({ id: 'v6', status: 'cancelled' }),
      makeTask({ id: 'v7', status: 'distilled', frameCount: 10, segmentCount: 8 }),
      makeTask({
        id: 'v8',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        frameCount: 0,
        segmentCount: 0
      })
    ];
    for (const task of variants) {
      const summary = buildUnifiedTaskSummary({
        task,
        hasForegroundNote: true,
        hasAudio: true,
        audioRecordedSeconds: task.audioRecordedSeconds ?? 0
      });
      const text = textOf(summary);
      for (const banned of BANNED_DOMAIN_WORDS) {
        expect(text).not.toContain(banned);
      }
      expect(summary.pills).toContainEqual({ label: '已附伴看笔记', tone: 'neutral' });
    }
  });
});

describe('buildUnifiedTaskSummary 状态与边界', () => {
  it('queued 与 preparing 展示对应状态且抑制转写动作提示', () => {
    const queued = buildUnifiedTaskSummary({
      task: makeTask({ status: 'queued', frameCount: 5 }),
      frameCount: 5,
      pendingAudioChunks: 2,
      failedAudioChunks: 1
    });
    expect(queued.statusLabel).toBe('排队等待处理');
    expect(queued.statusTone).toBe('neutral');
    expect(queued.pills[0]).toEqual({ label: '排队等待处理', tone: 'neutral' });
    expect(queued.needsAsrAction).toBe(false);
    expect(queued.headline).toContain('排队等待处理');

    const preparing = buildUnifiedTaskSummary({
      task: makeTask({ status: 'preparing', progress: 42, frameCount: 5 }),
      frameCount: 5,
      pendingAudioChunks: 2
    });
    expect(preparing.statusLabel).toBe('正在整理素材');
    expect(preparing.statusTone).toBe('brand');
    expect(preparing.pills[0]).toEqual({ label: '正在整理素材 · 42%', tone: 'brand' });
    expect(preparing.needsAsrAction).toBe(false);
    expect(preparing.headline).toContain('正在整理素材');
  });

  it('failed 清理技术黑话、保留 technicalDetail 并展示 danger 状态', () => {
    const coverage = 'sensitivity=high duration_s=12.5 轮询 1500ms WAV auto_capture pack aaaaaaaa';
    const task = makeTask({
      status: 'failed',
      error: 'sensitivity=high 轮询 1500ms duration_s=12.5 WAV auto_capture 中断',
      coverageNote: coverage
    });
    const summary = buildUnifiedTaskSummary({
      task,
      frameCount: 4,
      transcriptCount: 0,
      audioRecordedSeconds: 0,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      hasForegroundNote: false
    });
    expect(summary.statusLabel).toBe('处理中断');
    expect(summary.statusTone).toBe('danger');
    expect(summary.pills).toContainEqual({ label: '处理中断', tone: 'danger' });
    expect(summary.headline.startsWith('处理中断：')).toBe(true);
    expect(summary.headline).toContain('重试');
    const face = [
      summary.headline,
      ...summary.pills.map((pill) => pill.label),
      ...summary.metaParts
    ].join('\n');
    for (const token of ['sensitivity=', 'duration_s=', '轮询', 'WAV', 'auto_capture', 'pack ']) {
      expect(face).not.toContain(token);
    }
    expect(summary.technicalDetail).toBe(coverage);
  });

  it('cancelled 与 distilled 状态边界', () => {
    const cancelled = buildUnifiedTaskSummary({
      task: makeTask({ status: 'cancelled', frameCount: 6 })
    });
    expect(cancelled.statusLabel).toBe('已取消');
    expect(cancelled.statusTone).toBe('neutral');
    expect(cancelled.pills[0]).toEqual({ label: '已取消', tone: 'neutral' });
    expect(cancelled.headline).toContain('已取消');

    const distilled = buildUnifiedTaskSummary({
      task: makeTask({ status: 'distilled', frameCount: 10, segmentCount: 8 })
    });
    expect(distilled.statusLabel).toBe('整理完成');
    expect(distilled.statusTone).toBe('brand');
    expect(distilled.pills[0]).toEqual({ label: '整理完成', tone: 'brand' });
    expect(distilled.headline).toContain('整理完成');
    expect(distilled.headline).toContain('8 条语音转写');
  });

  it('转写失败、待转写、未知时长与未转写音频的 pill/headline 语义', () => {
    const failed = buildUnifiedTaskSummary({
      task: makeTask({ status: 'ready_for_agent', frameCount: 22 }),
      frameCount: 22,
      transcriptCount: 0,
      audioRecordedSeconds: 400,
      failedAudioChunks: 2
    });
    expect(failed.needsAsrAction).toBe(true);
    expect(failed.pills).toContainEqual({ label: '有 2 段转写失败可重试', tone: 'danger' });
    expect(failed.headline).toContain('2 段转写失败');
    expect(failed.metaParts).toContain('转写失败 2 段');

    const partial = buildUnifiedTaskSummary({
      task: makeTask({ status: 'ready_for_agent', frameCount: 22 }),
      frameCount: 22,
      transcriptCount: 4,
      audioRecordedSeconds: 400,
      failedAudioChunks: 2
    });
    expect(partial.pills).toContainEqual({ label: '已转写 4 句', tone: 'brand' });
    expect(partial.pills).toContainEqual({ label: '有 2 段转写失败可重试', tone: 'warning' });
    expect(partial.headline).toContain('已完成 4 条语音转写');

    const pending = buildUnifiedTaskSummary({
      task: makeTask({ status: 'ready_for_agent', frameCount: 22 }),
      frameCount: 22,
      transcriptCount: 0,
      audioRecordedSeconds: 400,
      pendingAudioChunks: 3
    });
    expect(pending.needsAsrAction).toBe(true);
    expect(pending.pills).toContainEqual({ label: '录音 6:40 · 待转写', tone: 'warning' });
    expect(pending.headline).toContain('3 段录音待转写');
    expect(pending.metaParts).toContain('待转写 3 段');

    const unknownDuration = buildUnifiedTaskSummary({
      task: makeTask({
        status: 'ready_for_agent',
        frameCount: 5,
        hasAudio: true,
        audioRecordedSeconds: null,
        coverageNote: '尚未记录秒数'
      }),
      frameCount: 5,
      transcriptCount: 0,
      audioRecordedSeconds: 0,
      hasAudio: true
    });
    expect(unknownDuration.needsAsrAction).toBe(true);
    expect(unknownDuration.pills).toContainEqual({ label: '有录音 · 时长未知', tone: 'warning' });
    expect(unknownDuration.pills.some((pill) => pill.label === '无录音')).toBe(false);
    expect(unknownDuration.headline).toContain('时长未知');

    const framesOnly = buildUnifiedTaskSummary({
      task: makeTask({ status: 'ready_for_agent', frameCount: 22, segmentCount: 0 }),
      frameCount: 22,
      transcriptCount: 0,
      audioRecordedSeconds: 0,
      hasAudio: false
    });
    expect(framesOnly.needsAsrAction).toBe(false);
    expect(framesOnly.headline).toBe('已捕获 22 张画面（无录音），可直接交由 Agent 看图整理。');
  });

  it('日期、空值和非有限数值被安全归一化', () => {
    const task = makeTask({
      kind: 'web_distill',
      day: '',
      createdAt: '2026-03-09T12:00:00.000Z',
      frameCount: -3,
      segmentCount: Number.NaN,
      durationSeconds: Number.POSITIVE_INFINITY,
      audioRecordedSeconds: -10,
      pendingAudioChunks: -1,
      failedAudioChunks: Number.NaN
    });
    const summary = buildUnifiedTaskSummary({
      task,
      frameCount: -3,
      transcriptCount: Number.NaN,
      audioRecordedSeconds: -10,
      pendingAudioChunks: -1,
      failedAudioChunks: Number.NaN
    });
    expect(summary.metaParts).toEqual(['网页视频', '03-09']);
    expect(summary.stats).toEqual({
      frames: 0,
      transcripts: 0,
      audioDurationLabel: '',
      videoDurationLabel: '',
      hasForegroundNote: false,
      pendingAudioChunks: 0,
      failedAudioChunks: 0
    });
    expect(summary.needsAsrAction).toBe(false);
    expect(summary.headline).toBe('还没有捕获到素材，请先打开页面截图或开启录音。');
  });
});
