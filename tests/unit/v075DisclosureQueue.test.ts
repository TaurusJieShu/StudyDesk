import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_OCR_ADVISORY,
  EvidenceReadLogStore,
  evaluatePublishGate,
  renderDisclosureMarkdown,
  summarizeTranscriptCoverage,
  type PublishGateInput,
  type TranscriptReadLogEntry
} from '../../src/entities/vpm/evidenceDisclosure';
import {
  CHECKPOINT_FILE_NAME,
  FairLaneScheduler,
  QUEUE_CHECKPOINT_VERSION,
  checkpointFilePath,
  readQueueCheckpoint,
  recoverNonTerminalTasks,
  writeQueueCheckpoint,
  type LaneUnitOutcome,
  type QueueCheckpoint,
  type SourceFingerprint
} from '../../src/plugins/video-distill/persistentQueue';
import type { DistillTask } from '../../src/shared/tasks';

const PACK = 'a'.repeat(32);
const PACK_B = 'b'.repeat(32);
const VERSION = 'tv-1';
const SHA = 'sha-1111111111111111111111111111111111111111111111111111111111111111';
const REVISION = { transcriptVersion: VERSION, transcriptSha: SHA };

let tmpRoot = '';

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w44-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function recordPages(
  store: EvidenceReadLogStore,
  pages: ReadonlyArray<readonly [number, number]>,
  revision = REVISION,
  pack = PACK
): void {
  for (const [offset, count] of pages) {
    store.recordTranscriptRead({ pack, ...revision, offset, count });
  }
}

function gateInput(
  store: EvidenceReadLogStore,
  overrides: Partial<PublishGateInput> = {}
): PublishGateInput {
  return {
    pack: PACK,
    transcriptVersion: VERSION,
    transcriptSha: SHA,
    totalSegments: 12,
    store,
    visualClaimCardIds: [],
    totalFrames: 4,
    ocrUsed: false,
    ...overrides
  };
}

function makeTask(id: string, overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id,
    packId: null,
    kind: 'local_video',
    status: 'preparing',
    title: `任务 ${id}`,
    subject: '数据结构',
    course: '数据结构',
    lesson: '第 1 讲',
    sourceUrl: '',
    localPath: null,
    day: '2026-12-25',
    progress: 10,
    progressLabel: '准备中',
    frameCount: 0,
    segmentCount: 0,
    durationSeconds: null,
    coverageNote: '',
    error: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides
  };
}

function createSourceFile(name = 'lecture.mp4', content = 'fake-video-bytes'): string {
  const filePath = path.join(tmpRoot, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function fingerprintOf(filePath: string): SourceFingerprint {
  const stat = fs.statSync(filePath);
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('EvidenceReadLogStore transcript coverage', () => {
  it('merges contiguous and overlapping half-open pages', () => {
    const store = new EvidenceReadLogStore();
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: 0, count: 3 });
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: 3, count: 3 });
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: 4, count: 3 });
    expect(store.getTranscriptReadLog(PACK, REVISION)?.ranges).toEqual([[0, 7]]);
  });

  it('reports transcriptRead full for contiguous pagination to the end', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [
      [0, 4],
      [4, 4],
      [8, 4]
    ]);
    const result = evaluatePublishGate(gateInput(store));
    expect(result.transcriptRead).toBe('full');
    expect(result.readRatio).toBe(1);
    expect(result.unreadRanges).toEqual([]);
    expect(result.canPublishComplete).toBe(true);
  });

  it('reports partial with exact unreadRanges when a middle page is skipped', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [
      [0, 4],
      [8, 4]
    ]);
    const result = evaluatePublishGate(gateInput(store));
    expect(result.transcriptRead).toBe('partial');
    expect(result.unreadRanges).toEqual([[4, 8]]);
    expect(result.readRatio).toBe(0.6667);
    expect(result.canPublishComplete).toBe(false);
    expect(result.blockingReasons[0]).toContain('[4, 8)');
  });

  it('merges out-of-order and overlapping pages without overcounting', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [
      [8, 4],
      [0, 5],
      [4, 4]
    ]);
    const coverage = summarizeTranscriptCoverage(store.transcriptReadRanges(PACK, REVISION), 12);
    expect(coverage.transcriptRead).toBe('full');
    expect(coverage.coveredSegments).toBe(12);
    expect(coverage.unreadRanges).toEqual([]);
  });

  it('clips out-of-bounds and negative-offset pages instead of inflating coverage', () => {
    const store = new EvidenceReadLogStore();
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: -2, count: 5 });
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: 10, count: 10 });
    store.recordTranscriptRead({ pack: PACK, ...REVISION, offset: 5, count: 0 });
    expect(store.transcriptReadRanges(PACK, REVISION)).toEqual([
      [0, 3],
      [10, 20]
    ]);
    const coverage = summarizeTranscriptCoverage(store.transcriptReadRanges(PACK, REVISION), 12);
    expect(coverage.coveredSegments).toBe(5);
    expect(coverage.unreadRanges).toEqual([[3, 10]]);
  });

  it('invalidates the prior read log immediately when transcriptVersion changes', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    const nextRevision = { transcriptVersion: 'tv-2', transcriptSha: SHA };
    expect(store.getTranscriptReadLog(PACK, nextRevision)).toBeNull();
    const staleGate = evaluatePublishGate(gateInput(store, nextRevision));
    expect(staleGate.transcriptRead).toBe('none');
    expect(staleGate.unreadRanges).toEqual([[0, 12]]);

    store.recordTranscriptRead({ pack: PACK, ...nextRevision, offset: 0, count: 4 });
    expect(store.getTranscriptReadLog(PACK, nextRevision)?.ranges).toEqual([[0, 4]]);
    expect(store.getTranscriptReadLog(PACK, REVISION)).toBeNull();
  });

  it('invalidates the prior read log immediately when transcriptSha changes', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    const nextRevision = {
      transcriptVersion: VERSION,
      transcriptSha: 'sha-2222222222222222222222222222222222222222222222222222222222222222'
    };
    expect(store.getTranscriptReadLog(PACK, nextRevision)).toBeNull();
    recordPages(store, [[0, 6]], nextRevision);
    expect(store.getTranscriptReadLog(PACK, nextRevision)?.ranges).toEqual([[0, 6]]);
    expect(store.getTranscriptReadLog(PACK, REVISION)).toBeNull();
  });

  it('isolates transcript read logs per pack', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]], REVISION, PACK);
    recordPages(store, [[0, 2]], REVISION, PACK_B);
    expect(store.transcriptReadRanges(PACK, REVISION)).toEqual([[0, 12]]);
    expect(store.transcriptReadRanges(PACK_B, REVISION)).toEqual([[0, 2]]);
  });

  it('treats totalSegments === 0 as full without inventing segments', () => {
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 0,
      readRanges: [],
      visualClaimCardIds: []
    });
    expect(result.transcriptRead).toBe('full');
    expect(result.readRatio).toBe(1);
    expect(result.unreadRanges).toEqual([]);
    expect(result.canPublishComplete).toBe(true);
  });

  it('reports none with the full unread range when nothing was read', () => {
    const coverage = summarizeTranscriptCoverage([], 12);
    expect(coverage.transcriptRead).toBe('none');
    expect(coverage.readRatio).toBe(0);
    expect(coverage.unreadRanges).toEqual([[0, 12]]);
  });

  it('reports leading and trailing gaps around a partial read', () => {
    const coverage = summarizeTranscriptCoverage([[2, 5]], 10);
    expect(coverage.transcriptRead).toBe('partial');
    expect(coverage.unreadRanges).toEqual([
      [0, 2],
      [5, 10]
    ]);
    expect(coverage.readRatio).toBe(0.3);
  });

  it('rejects invalid totalSegments instead of silently passing the gate', () => {
    expect(() => summarizeTranscriptCoverage([], -1)).toThrow(/totalSegments/);
    expect(() => summarizeTranscriptCoverage([], 1.5)).toThrow(/totalSegments/);
  });
});

describe('EvidenceReadLogStore frame inspection separation', () => {
  it('does not treat extracted frames as inspected', () => {
    const store = new EvidenceReadLogStore();
    store.recordExtractedFrames(PACK, ['card-b', 'card-a']);
    expect(store.inspectedCardIds(PACK)).toEqual([]);
    expect(store.frameInspectionSummary(PACK).extractedOnly).toEqual(['card-a', 'card-b']);
    expect(store.frameClaimStatus(PACK, 'card-a')).toBe('extracted_only');
  });

  it('keeps contact-sheet-only views out of inspectedCardIds', () => {
    const store = new EvidenceReadLogStore();
    store.recordExtractedFrames(PACK, ['card-a', 'card-b']);
    store.recordContactSheetFrames(PACK, ['card-a']);
    const summary = store.frameInspectionSummary(PACK);
    expect(summary.inspected).toEqual([]);
    expect(summary.contactSheetOnly).toEqual(['card-a']);
    expect(summary.extractedOnly).toEqual(['card-b']);
    expect(store.frameClaimStatus(PACK, 'card-a')).toBe('contact_sheet_only');
  });

  it('lets direct inspection upgrade a contact-sheet card', () => {
    const store = new EvidenceReadLogStore();
    store.recordContactSheetFrames(PACK, ['card-a']);
    store.recordInspectedFrames(PACK, ['card-a']);
    const summary = store.frameInspectionSummary(PACK);
    expect(summary.inspected).toEqual(['card-a']);
    expect(summary.contactSheetOnly).toEqual([]);
    expect(store.frameClaimStatus(PACK, 'card-a')).toBe('inspected');
  });

  it('deduplicates frame ids and reports unseen claims', () => {
    const store = new EvidenceReadLogStore();
    store.recordInspectedFrames(PACK, ['card-b', 'card-a', 'card-a', '   ']);
    expect(store.inspectedCardIds(PACK)).toEqual(['card-a', 'card-b']);
    expect(store.frameClaimStatus(PACK, 'card-missing')).toBe('unseen');
  });
});

describe('evaluatePublishGate', () => {
  it('blocks complete when a visual claim cites an extracted-but-uninspected frame', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    store.recordExtractedFrames(PACK, ['card-a']);
    const result = evaluatePublishGate(gateInput(store, { visualClaimCardIds: ['card-a'] }));
    expect(result.verdict).toBe('partial');
    expect(result.canPublishComplete).toBe(false);
    expect(result.uninspectedClaimCardIds).toEqual(['card-a']);
    expect(result.blockingReasons.join('\n')).toContain('仅被提取');
  });

  it('does not count contact-sheet-only inspection as full frame inspection', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    store.recordContactSheetFrames(PACK, ['card-a']);
    const result = evaluatePublishGate(gateInput(store, { visualClaimCardIds: ['card-a'] }));
    expect(result.verdict).toBe('partial');
    expect(result.canPublishComplete).toBe(false);
    expect(result.blockingReasons.join('\n')).toContain('contact sheet');
  });

  it('blocks complete when a claim frame was never accessed', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    const result = evaluatePublishGate(gateInput(store, { visualClaimCardIds: ['card-ghost'] }));
    expect(result.uninspectedClaimCardIds).toEqual(['card-ghost']);
    expect(result.blockingReasons.join('\n')).toContain('未见实际查看记录');
  });

  it('returns complete when transcript is full and every visual claim was inspected', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [
      [0, 5],
      [5, 7]
    ]);
    store.recordExtractedFrames(PACK, ['card-a', 'card-b', 'card-c']);
    store.recordInspectedFrames(PACK, ['card-a']);
    store.recordInspectedFrames(PACK, ['card-b', 'card-c']);
    const result = evaluatePublishGate(
      gateInput(store, {
        visualClaimCardIds: ['card-c', 'card-a', 'card-b', 'card-a'],
        totalFrames: 4
      })
    );
    expect(result.verdict).toBe('complete');
    expect(result.canPublishComplete).toBe(true);
    expect(result.blockingReasons).toEqual([]);
    expect(result.uninspectedClaimCardIds).toEqual([]);
    expect(result.inspectedFrameCount).toBe(3);
    expect(result.disclosureMarkdown).toContain('实际查看 3/4 张');
  });

  it('deduplicates and sorts visual claim ids', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 12]]);
    store.recordInspectedFrames(PACK, ['card-b']);
    const result = evaluatePublishGate(
      gateInput(store, { visualClaimCardIds: ['card-z', 'card-a', 'card-z'] })
    );
    expect(result.uninspectedClaimCardIds).toEqual(['card-a', 'card-z']);
  });

  it('ignores a stale readLog even when its ranges look complete', () => {
    const staleLog: TranscriptReadLogEntry = {
      pack: PACK,
      transcriptVersion: 'tv-old',
      transcriptSha: 'sha-old',
      ranges: [[0, 12]]
    };
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 12,
      readLog: staleLog,
      visualClaimCardIds: []
    });
    expect(result.transcriptRead).toBe('none');
    expect(result.canPublishComplete).toBe(false);
  });

  it('ignores a readLog whose pack does not match', () => {
    const otherPackLog: TranscriptReadLogEntry = {
      pack: PACK_B,
      ...REVISION,
      ranges: [[0, 12]]
    };
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 12,
      readLog: otherPackLog,
      visualClaimCardIds: []
    });
    expect(result.transcriptRead).toBe('none');
  });

  it('blocks complete when transcript is partial even if every visual claim is inspected', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 6]]);
    store.recordInspectedFrames(PACK, ['card-a']);
    const result = evaluatePublishGate(
      gateInput(store, { visualClaimCardIds: ['card-a'], totalFrames: 1 })
    );
    expect(result.verdict).toBe('partial');
    expect(result.blockingReasons).toHaveLength(1);
    expect(result.blockingReasons[0]).toContain('转录未完整通读');
  });

  it('accepts raw readRanges without a store', () => {
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 6,
      readRanges: [[0, 6]],
      visualClaimCardIds: []
    });
    expect(result.transcriptRead).toBe('full');
    expect(result.verdict).toBe('complete');
  });

  it('reports blocking reasons for both transcript gaps and uninspected claims', () => {
    const store = new EvidenceReadLogStore();
    recordPages(store, [[0, 3]]);
    store.recordExtractedFrames(PACK, ['card-a']);
    const result = evaluatePublishGate(gateInput(store, { visualClaimCardIds: ['card-a'] }));
    expect(result.blockingReasons).toHaveLength(2);
    expect(result.blockingReasons[0]).toContain('转录未完整通读');
    expect(result.blockingReasons[1]).toContain('视觉结论引用了未实际查看的帧');
  });
});

describe('renderDisclosureMarkdown', () => {
  it('renders honest Chinese disclosure from real evidence stats', () => {
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 12,
      readRanges: [[0, 12]],
      visualClaimCardIds: ['card-a'],
      inspectedCardIds: ['card-a'],
      totalFrames: 3,
      ocrUsed: false,
      openIssues: 2,
      gaps: ['20–30 秒音频缺失']
    });
    const markdown = result.disclosureMarkdown;
    expect(markdown).toContain('## 本次蒸馏核证说明（What I Actually Did）');
    expect(markdown).toContain('已读 12/12 段（100%');
    expect(markdown).toContain('连续覆盖 [0, 12)');
    expect(markdown).toContain('实际查看 1/3 张采样帧（33.3%');
    expect(markdown).toContain('未使用 OCR');
    expect(markdown).toContain(DEFAULT_OCR_ADVISORY);
    expect(markdown).toContain('未决问题 2 条');
    expect(markdown).toContain('20–30 秒音频缺失');
    expect(markdown).toContain('complete（可发布完整版）');
  });

  it('shows unread ranges and partial verdict without claiming full coverage', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 12,
      coveredSegments: 4,
      transcriptRead: 'partial',
      unreadRanges: [[4, 12]],
      verdict: 'partial',
      blockingReasons: ['转录未完整通读'],
      visualClaimCardIds: [],
      inspectedCardIds: [],
      totalFrames: 0
    });
    expect(markdown).toContain('已读 4/12 段（33.3%）');
    expect(markdown).toContain('未读区间 [4, 12)');
    expect(markdown).not.toContain('100%');
    expect(markdown).toContain('partial（仅可如实标注为部分完成');
    expect(markdown).toContain('未达标原因：转录未完整通读');
  });

  it('never rounds partial coverage up to 100%', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 1000,
      coveredSegments: 999,
      transcriptRead: 'partial',
      unreadRanges: [[999, 1000]]
    });
    expect(markdown).toContain('99.9%');
    expect(markdown).not.toContain('100%');
  });

  it('does not fabricate a total frame count when it is unknown', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 4,
      coveredSegments: 4,
      transcriptRead: 'full',
      inspectedCardIds: ['card-a']
    });
    expect(markdown).toContain('实际查看 1 张采样帧（总采样帧数未提供，不估算覆盖率）');
    expect(markdown).not.toContain('1/1');
  });

  it('discloses contact-sheet-only and extracted-only frames without counting them as inspected', () => {
    const result = evaluatePublishGate({
      pack: PACK,
      ...REVISION,
      totalSegments: 4,
      readRanges: [[0, 4]],
      visualClaimCardIds: ['card-a'],
      totalFrames: 2,
      contactSheetCardIds: ['card-a'],
      extractedCardIds: ['card-b']
    });
    expect(result.inspectedFrameCount).toBe(0);
    expect(result.disclosureMarkdown).toContain('实际查看 0/2 张采样帧（0%');
    expect(result.disclosureMarkdown).toContain('仅在 contact sheet 中预览 1 张（不计为完整看图）');
    expect(result.disclosureMarkdown).toContain('仅提取未查看 1 张');
    expect(result.disclosureMarkdown).toContain('1 张引用帧未实际查看（card-a）');
  });

  it('reports unknown issue/gap stats as unknown instead of zero', () => {
    const markdown = renderDisclosureMarkdown({ totalSegments: 0 });
    expect(markdown).toContain('未决问题/缺口：未记录（不臆测为 0）');
    expect(markdown).not.toContain('未决问题/缺口：无');
  });

  it('reports explicit zero issues and empty gaps as none', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 0,
      openIssues: 0,
      gaps: []
    });
    expect(markdown).toContain('未决问题/缺口：无');
  });

  it('keeps the OCR advisory honest with custom text and OCR usage state', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 0,
      ocrUsed: true,
      ocrAdvisory: '自定义 OCR 提示：请核对原图'
    });
    expect(markdown).toContain('使用过 OCR 辅助（结果仍须回原图核对）');
    expect(markdown).toContain('自定义 OCR 提示：请核对原图');
  });

  it('flags inconsistent inspected > total frame stats instead of showing >100%', () => {
    const markdown = renderDisclosureMarkdown({
      totalSegments: 0,
      inspectedCardIds: ['a', 'b', 'c'],
      totalFrames: 2
    });
    expect(markdown).toContain('实际查看 3 张，但上报总采样帧仅 2 张（数据不一致，不计算覆盖率）');
    expect(markdown).not.toContain('150%');
  });
});

describe('queue checkpoint persistence', () => {
  it('writes atomically to <workDir>/checkpoint.json and normalizes indices', () => {
    const workDir = path.join(tmpRoot, 'task-a');
    const written = writeQueueCheckpoint(workDir, {
      taskId: 'task-a',
      completedFrameIndices: [7, 2, 2, 0],
      completedAsrChunkIndices: [3, 1, 3]
    });
    expect(written).toBe(path.join(workDir, CHECKPOINT_FILE_NAME));
    expect(fs.readdirSync(workDir)).toEqual([CHECKPOINT_FILE_NAME]);
    const raw = JSON.parse(fs.readFileSync(written, 'utf8')) as QueueCheckpoint;
    expect(raw.version).toBe(QUEUE_CHECKPOINT_VERSION);
    expect(raw.completedFrameIndices).toEqual([0, 2, 7]);
    expect(raw.completedAsrChunkIndices).toEqual([1, 3]);
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('expected valid checkpoint');
    expect(read.checkpoint.completedFrameIndices).toEqual([0, 2, 7]);
    expect(read.checkpoint.completedAsrChunkIndices).toEqual([1, 3]);
    expect(read.checkpoint.sourceFingerprint).toBeNull();
  });

  it('accepts an explicit .json checkpoint path as well as a work directory', () => {
    const filePath = path.join(tmpRoot, 'custom', 'state.json');
    writeQueueCheckpoint(filePath, { taskId: 'task-x', completedFrameIndices: [1] });
    expect(checkpointFilePath(filePath)).toBe(filePath);
    const read = readQueueCheckpoint(filePath);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('expected valid checkpoint');
    expect(read.checkpoint.taskId).toBe('task-x');
  });

  it('overwrites an existing checkpoint without leaving temp files behind', () => {
    const workDir = path.join(tmpRoot, 'overwrite');
    writeQueueCheckpoint(workDir, { taskId: 'task-a', completedFrameIndices: [0] });
    writeQueueCheckpoint(workDir, { taskId: 'task-a', completedFrameIndices: [0, 1, 2] });
    expect(fs.readdirSync(workDir)).toEqual([CHECKPOINT_FILE_NAME]);
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('expected valid checkpoint');
    expect(read.checkpoint.completedFrameIndices).toEqual([0, 1, 2]);
  });

  it('round-trips source fingerprint and planned counts', () => {
    const sourcePath = createSourceFile();
    const fingerprint = fingerprintOf(sourcePath);
    const workDir = path.join(tmpRoot, 'fp-roundtrip');
    writeQueueCheckpoint(workDir, {
      taskId: 'task-fp',
      sourcePath,
      sourceFingerprint: fingerprint,
      completedFrameIndices: [3],
      completedAsrChunkIndices: [0, 2],
      frameCount: 40,
      asrChunkCount: 12,
      updatedAt: 123456
    });
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(true);
    if (!read.ok) throw new Error('expected valid checkpoint');
    expect(read.checkpoint.sourcePath).toBe(sourcePath);
    expect(read.checkpoint.sourceFingerprint).toEqual(fingerprint);
    expect(read.checkpoint.frameCount).toBe(40);
    expect(read.checkpoint.asrChunkCount).toBe(12);
    expect(read.checkpoint.updatedAt).toBe(123456);
  });

  it('reports a missing checkpoint with missing=true and a clear reason', () => {
    const read = readQueueCheckpoint(path.join(tmpRoot, 'missing'));
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('expected missing checkpoint');
    expect(read.missing).toBe(true);
    expect(read.reason).toContain('检查点文件不存在');
  });

  it('reports corrupt checkpoint JSON with a clear human reason', () => {
    const workDir = path.join(tmpRoot, 'corrupt-json');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, CHECKPOINT_FILE_NAME), '{not json');
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('expected corrupt checkpoint');
    expect(read.missing).toBe(false);
    expect(read.reason).toContain('检查点 JSON 已损坏');
  });

  it('rejects malformed checkpoint index arrays', () => {
    const workDir = path.join(tmpRoot, 'bad-indices');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(workDir, CHECKPOINT_FILE_NAME),
      JSON.stringify({
        version: 1,
        taskId: 'task-a',
        sourcePath: null,
        sourceFingerprint: null,
        completedFrameIndices: [1, -2],
        completedAsrChunkIndices: []
      })
    );
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('expected invalid checkpoint');
    expect(read.reason).toContain('completedFrameIndices');
  });

  it('rejects a malformed fingerprint in a checkpoint with a 指纹损坏 reason', () => {
    const workDir = path.join(tmpRoot, 'bad-fingerprint');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(workDir, CHECKPOINT_FILE_NAME),
      JSON.stringify({
        version: 1,
        taskId: 'task-a',
        sourcePath: null,
        sourceFingerprint: { size: 'not-a-number', mtimeMs: 1 },
        completedFrameIndices: [],
        completedAsrChunkIndices: []
      })
    );
    const read = readQueueCheckpoint(workDir);
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('expected invalid fingerprint');
    expect(read.reason).toContain('检查点源文件指纹损坏');
  });

  it('rejects malformed input fingerprint when writing', () => {
    expect(() =>
      writeQueueCheckpoint(path.join(tmpRoot, 'bad-write'), {
        taskId: 'task-a',
        sourceFingerprint: { size: -1, mtimeMs: 1 }
      })
    ).toThrow(/指纹损坏/);
  });
});

describe('recoverNonTerminalTasks', () => {
  it('requeues preparing and queued tasks with valid checkpoints and ignores terminal tasks', () => {
    const sourcePath = createSourceFile();
    const fingerprint = fingerprintOf(sourcePath);
    const workDirA = path.join(tmpRoot, 'work-a');
    writeQueueCheckpoint(workDirA, {
      taskId: 'task-a',
      sourcePath,
      sourceFingerprint: fingerprint,
      completedFrameIndices: [5, 2, 2],
      completedAsrChunkIndices: [1, 0]
    });
    const tasks = [
      makeTask('task-a', { status: 'preparing', localPath: sourcePath }),
      makeTask('task-b', { status: 'queued', localPath: sourcePath }),
      makeTask('task-c', { status: 'ready_for_agent', localPath: sourcePath }),
      makeTask('task-d', { status: 'distilled', localPath: sourcePath }),
      makeTask('task-e', { status: 'failed', localPath: sourcePath }),
      makeTask('task-f', { status: 'cancelled', localPath: sourcePath })
    ];
    const result = recoverNonTerminalTasks(tasks, {
      workDirFor: (task) =>
        task.id === 'task-a' ? workDirA : path.join(tmpRoot, `work-${task.id}`)
    });
    expect(result.failed).toEqual([]);
    expect(result.requeued.map((task) => task.taskId)).toEqual(['task-a', 'task-b']);
    const [recoveredA, recoveredB] = result.requeued;
    expect(recoveredA?.resumedFromCheckpoint).toBe(true);
    expect(recoveredA?.checkpointPath).toBe(path.join(workDirA, CHECKPOINT_FILE_NAME));
    expect(recoveredA?.completedFrameIndices).toEqual([2, 5]);
    expect(recoveredA?.completedAsrChunkIndices).toEqual([0, 1]);
    expect(recoveredA?.sourceFingerprint).toEqual(fingerprint);
    expect(recoveredB?.resumedFromCheckpoint).toBe(false);
    expect(recoveredB?.checkpoint).toBeNull();
    expect(recoveredB?.completedFrameIndices).toEqual([]);
    expect(recoveredB?.note).toContain('从头执行');
    expect(tasks[0]?.status).toBe('preparing');
    expect(tasks[1]?.status).toBe('queued');
  });

  it('fails a task with a clear reason when its local source file is missing', () => {
    const missingPath = path.join(tmpRoot, 'deleted-lecture.mp4');
    const result = recoverNonTerminalTasks(
      [makeTask('task-missing', { status: 'preparing', localPath: missingPath })],
      { workDirFor: () => path.join(tmpRoot, 'missing-work') }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.taskId).toBe('task-missing');
    expect(result.failed[0]?.reason).toContain('源文件不存在');
    expect(result.failed[0]?.reason).toContain(missingPath);
  });

  it('fails a task when the saved fingerprint size does not match', () => {
    const sourcePath = createSourceFile();
    const actual = fingerprintOf(sourcePath);
    const workDir = path.join(tmpRoot, 'size-mismatch');
    writeQueueCheckpoint(workDir, {
      taskId: 'task-size',
      sourcePath,
      sourceFingerprint: { size: actual.size + 1, mtimeMs: actual.mtimeMs }
    });
    const result = recoverNonTerminalTasks(
      [makeTask('task-size', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('源文件指纹不匹配');
    expect(result.failed[0]?.reason).toContain(`size=${actual.size}`);
  });

  it('fails a task when the saved fingerprint mtimeMs does not match', () => {
    const sourcePath = createSourceFile();
    const actual = fingerprintOf(sourcePath);
    const workDir = path.join(tmpRoot, 'mtime-mismatch');
    writeQueueCheckpoint(workDir, {
      taskId: 'task-mtime',
      sourcePath,
      sourceFingerprint: { size: actual.size, mtimeMs: actual.mtimeMs + 5_000 }
    });
    const result = recoverNonTerminalTasks(
      [makeTask('task-mtime', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('源文件指纹不匹配');
    expect(result.failed[0]?.reason).toContain('mtimeMs=');
  });

  it('fails a task when the checkpoint fingerprint is malformed', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'malformed-fp');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(workDir, CHECKPOINT_FILE_NAME),
      JSON.stringify({
        version: 1,
        taskId: 'task-bad-fp',
        sourcePath,
        sourceFingerprint: { size: 'oops', mtimeMs: 0 },
        completedFrameIndices: [],
        completedAsrChunkIndices: []
      })
    );
    const result = recoverNonTerminalTasks(
      [makeTask('task-bad-fp', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('检查点源文件指纹损坏');
  });

  it('fails a local video task that has no localPath at all', () => {
    const result = recoverNonTerminalTasks([makeTask('task-no-path', { status: 'queued' })], {
      workDirFor: () => path.join(tmpRoot, 'no-path-work')
    });
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('缺少源文件路径');
  });

  it('requeues from scratch when no checkpoint exists but the source is intact', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'fresh-work');
    const result = recoverNonTerminalTasks(
      [makeTask('task-fresh', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.failed).toEqual([]);
    expect(result.requeued).toHaveLength(1);
    expect(result.requeued[0]?.resumedFromCheckpoint).toBe(false);
    expect(result.requeued[0]?.completedFrameIndices).toEqual([]);
    expect(result.requeued[0]?.completedAsrChunkIndices).toEqual([]);
    expect(result.requeued[0]?.sourceFingerprint).toEqual(fingerprintOf(sourcePath));
  });

  it('treats the fingerprint as optional when the checkpoint has none', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'optional-fp');
    writeQueueCheckpoint(workDir, {
      taskId: 'task-optional',
      sourcePath,
      sourceFingerprint: null,
      completedFrameIndices: [4]
    });
    const result = recoverNonTerminalTasks(
      [makeTask('task-optional', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.failed).toEqual([]);
    expect(result.requeued[0]?.resumedFromCheckpoint).toBe(true);
    expect(result.requeued[0]?.completedFrameIndices).toEqual([4]);
    expect(result.requeued[0]?.sourceFingerprint).toEqual(fingerprintOf(sourcePath));
  });

  it('fails when a checkpoint belongs to a different task', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'wrong-task');
    writeQueueCheckpoint(workDir, {
      taskId: 'someone-else',
      sourcePath,
      sourceFingerprint: fingerprintOf(sourcePath)
    });
    const result = recoverNonTerminalTasks(
      [makeTask('task-a', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('检查点任务不匹配');
    expect(result.failed[0]?.reason).toContain('someone-else');
  });

  it('fails when the checkpoint JSON is corrupt', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'corrupt-work');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, CHECKPOINT_FILE_NAME), '{broken');
    const result = recoverNonTerminalTasks(
      [makeTask('task-corrupt', { status: 'preparing', localPath: sourcePath })],
      { workDirFor: () => workDir }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('检查点 JSON 已损坏');
  });

  it('requeues non-local queued tasks that have no local source', () => {
    const result = recoverNonTerminalTasks(
      [
        makeTask('task-web', {
          status: 'queued',
          kind: 'web_distill',
          sourceUrl: 'https://example.test/lesson'
        })
      ],
      { workDirFor: () => path.join(tmpRoot, 'web-work') }
    );
    expect(result.failed).toEqual([]);
    expect(result.requeued).toHaveLength(1);
    expect(result.requeued[0]?.checkpoint).toBeNull();
    expect(result.requeued[0]?.sourceFingerprint).toBeNull();
  });

  it('uses the checkpoint sourcePath when the task has no localPath', () => {
    const sourcePath = createSourceFile();
    const workDir = path.join(tmpRoot, 'checkpoint-source');
    writeQueueCheckpoint(workDir, {
      taskId: 'task-checkpoint-path',
      sourcePath,
      sourceFingerprint: fingerprintOf(sourcePath),
      completedAsrChunkIndices: [2]
    });
    const result = recoverNonTerminalTasks(
      [
        makeTask('task-checkpoint-path', {
          status: 'queued',
          kind: 'web_distill',
          sourceUrl: 'https://example.test/lesson',
          localPath: null
        })
      ],
      { workDirFor: () => workDir }
    );
    expect(result.failed).toEqual([]);
    expect(result.requeued[0]?.completedAsrChunkIndices).toEqual([2]);
    expect(result.requeued[0]?.sourceFingerprint).toEqual(fingerprintOf(sourcePath));
  });

  it('supports checkpointRoot with one encoded directory per task', () => {
    const sourcePath = createSourceFile();
    const checkpointRoot = path.join(tmpRoot, 'checkpoint-root');
    writeQueueCheckpoint(path.join(checkpointRoot, 'task-root'), {
      taskId: 'task-root',
      sourcePath,
      sourceFingerprint: fingerprintOf(sourcePath),
      completedFrameIndices: [1, 2]
    });
    const result = recoverNonTerminalTasks(
      [makeTask('task-root', { status: 'queued', localPath: sourcePath })],
      { checkpointRoot }
    );
    expect(result.failed).toEqual([]);
    expect(result.requeued[0]?.completedFrameIndices).toEqual([1, 2]);
  });

  it('fails when the local source path points at a directory', () => {
    const directorySource = path.join(tmpRoot, 'a-directory.mp4');
    fs.mkdirSync(directorySource, { recursive: true });
    const result = recoverNonTerminalTasks(
      [makeTask('task-dir', { status: 'preparing', localPath: directorySource })],
      { workDirFor: () => path.join(tmpRoot, 'dir-work') }
    );
    expect(result.requeued).toEqual([]);
    expect(result.failed[0]?.reason).toContain('源文件不是常规文件');
  });
});

describe('FairLaneScheduler', () => {
  it('interleaves Task B on the next round-robin tick before Task A finishes its queue', async () => {
    const scheduler = new FairLaneScheduler();
    const gates = Array.from({ length: 10 }, () => deferred());
    const trace: string[] = [];
    const aOutcomes: Array<Promise<LaneUnitOutcome>> = [];
    for (let index = 0; index < 10; index += 1) {
      aOutcomes.push(
        scheduler.enqueueUnit('frames', 'task-a', async () => {
          trace.push(`A${index}:start`);
          await gates[index]!.promise;
          trace.push(`A${index}:end`);
        })
      );
    }
    await flush();
    expect(trace).toEqual(['A0:start']);

    const bOutcome = scheduler.enqueueUnit('frames', 'task-b', async () => {
      trace.push('B0:start');
      trace.push('B0:end');
    });
    gates[0]!.resolve();
    await flush();
    expect(trace).toEqual(['A0:start', 'A0:end', 'B0:start', 'B0:end', 'A1:start']);
    expect(await bOutcome).toEqual({ status: 'completed' });

    for (let index = 1; index < gates.length; index += 1) {
      gates[index]!.resolve();
      await flush();
    }
    const outcomes = await Promise.all(aOutcomes);
    expect(outcomes.every((outcome) => outcome.status === 'completed')).toBe(true);
    expect(trace.indexOf('B0:end')).toBeLessThan(trace.indexOf('A1:end'));
    expect(trace.indexOf('B0:end')).toBeLessThan(trace.indexOf('A2:start'));
    expect(scheduler.isIdle()).toBe(true);
  });

  it('rotates round-robin across three tasks within one lane', async () => {
    const scheduler = new FairLaneScheduler();
    const trace: string[] = [];
    const outcomes = [
      scheduler.enqueueUnit('asr', 'task-a', () => {
        trace.push('A0');
      }),
      scheduler.enqueueUnit('asr', 'task-b', () => {
        trace.push('B0');
      }),
      scheduler.enqueueUnit('asr', 'task-c', () => {
        trace.push('C0');
      }),
      scheduler.enqueueUnit('asr', 'task-a', () => {
        trace.push('A1');
      }),
      scheduler.enqueueUnit('asr', 'task-b', () => {
        trace.push('B1');
      })
    ];
    await Promise.all(outcomes);
    expect(trace).toEqual(['A0', 'B0', 'C0', 'A1', 'B1']);
  });

  it('runs frames and asr concurrently while each lane stays serialized', async () => {
    const scheduler = new FairLaneScheduler();
    const frameGate = deferred();
    const asrGate = deferred();
    const starts: string[] = [];
    const frame1 = scheduler.enqueueUnit('frames', 'task-a', async () => {
      starts.push('frames:1:start');
      await frameGate.promise;
      starts.push('frames:1:end');
    });
    const asr1 = scheduler.enqueueUnit('asr', 'task-a', async () => {
      starts.push('asr:1:start');
      await asrGate.promise;
      starts.push('asr:1:end');
    });
    const frame2 = scheduler.enqueueUnit('frames', 'task-a', () => {
      starts.push('frames:2');
    });
    await flush();
    expect(starts).toContain('frames:1:start');
    expect(starts).toContain('asr:1:start');
    expect(starts).not.toContain('frames:2');
    expect(scheduler.isLaneRunning('frames')).toBe(true);
    expect(scheduler.isLaneRunning('asr')).toBe(true);
    expect(scheduler.pendingCount('frames')).toBe(1);

    frameGate.resolve();
    await flush();
    expect(starts).toContain('frames:2');
    expect(starts).not.toContain('asr:1:end');

    asrGate.resolve();
    expect(await frame1).toEqual({ status: 'completed' });
    expect(await asr1).toEqual({ status: 'completed' });
    expect(await frame2).toEqual({ status: 'completed' });
    expect(scheduler.isIdle()).toBe(true);
  });

  it('runs the ocr lane independently from frames and asr', async () => {
    const scheduler = new FairLaneScheduler();
    const ocrGate = deferred();
    const starts: string[] = [];
    const ocr = scheduler.enqueueUnit('ocr', 'task-o', async () => {
      starts.push('ocr:start');
      await ocrGate.promise;
      starts.push('ocr:end');
    });
    const frames = scheduler.enqueueUnit('frames', 'task-o', () => {
      starts.push('frames:run');
    });
    await flush();
    expect(starts).toContain('ocr:start');
    expect(starts).toContain('frames:run');
    expect(scheduler.isLaneRunning('ocr')).toBe(true);
    ocrGate.resolve();
    expect(await ocr).toEqual({ status: 'completed' });
    expect(await frames).toEqual({ status: 'completed' });
  });

  it('cancelTask removes pending queued units while letting the in-flight unit finish', async () => {
    const scheduler = new FairLaneScheduler();
    const gate = deferred();
    const starts: string[] = [];
    const running = scheduler.enqueueUnit('frames', 'task-a', async () => {
      starts.push('A0:start');
      await gate.promise;
      starts.push('A0:end');
    });
    const pendingOne = scheduler.enqueueUnit('frames', 'task-a', () => {
      starts.push('A1:should-not-run');
    });
    const pendingTwo = scheduler.enqueueUnit('frames', 'task-a', () => {
      starts.push('A2:should-not-run');
    });
    const otherTask = scheduler.enqueueUnit('frames', 'task-b', () => {
      starts.push('B0:run');
    });
    await flush();
    expect(starts).toEqual(['A0:start']);

    expect(scheduler.cancelTask('task-a')).toBe(2);
    await expect(pendingOne).resolves.toEqual({ status: 'cancelled' });
    await expect(pendingTwo).resolves.toEqual({ status: 'cancelled' });

    gate.resolve();
    await expect(running).resolves.toEqual({ status: 'completed' });
    await expect(otherTask).resolves.toEqual({ status: 'completed' });
    expect(starts).toEqual(['A0:start', 'A0:end', 'B0:run']);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('cancelling synchronously after enqueue prevents queued units from starting', async () => {
    const scheduler = new FairLaneScheduler();
    const ran: string[] = [];
    const first = scheduler.enqueueUnit('asr', 'task-a', () => {
      ran.push('A0');
    });
    const second = scheduler.enqueueUnit('ocr', 'task-a', () => {
      ran.push('A1');
    });
    expect(scheduler.cancelTask('task-a')).toBe(2);
    await expect(first).resolves.toEqual({ status: 'cancelled' });
    await expect(second).resolves.toEqual({ status: 'cancelled' });
    await flush();
    expect(ran).toEqual([]);
    expect(scheduler.isIdle()).toBe(true);
  });

  it('isolates runUnit failures and continues the lane', async () => {
    const errors: string[] = [];
    const scheduler = new FairLaneScheduler({
      onUnitError: ({ taskId, error }) => errors.push(`${taskId}:${error}`)
    });
    const failing = scheduler.enqueueUnit('frames', 'task-a', () => {
      throw new Error('boom');
    });
    const following = scheduler.enqueueUnit('frames', 'task-b', () => undefined);
    expect(await failing).toEqual({ status: 'failed', error: 'boom' });
    expect(await following).toEqual({ status: 'completed' });
    expect(errors).toEqual(['task-a:boom']);
    expect(scheduler.isIdle()).toBe(true);
  });

  it('allows a task to be re-enqueued after cancellation', async () => {
    const scheduler = new FairLaneScheduler();
    const ran: string[] = [];
    const cancelled = scheduler.enqueueUnit('frames', 'task-a', () => {
      ran.push('old');
    });
    scheduler.cancelTask('task-a');
    await expect(cancelled).resolves.toEqual({ status: 'cancelled' });
    const retried = scheduler.enqueueUnit('frames', 'task-a', () => {
      ran.push('new');
    });
    expect(await retried).toEqual({ status: 'completed' });
    expect(ran).toEqual(['new']);
  });

  it('preserves FIFO order within the same task', async () => {
    const scheduler = new FairLaneScheduler();
    const ran: string[] = [];
    const outcomes = [0, 1, 2].map((index) =>
      scheduler.enqueueUnit('ocr', 'task-a', () => {
        ran.push(`unit-${index}`);
      })
    );
    await Promise.all(outcomes);
    expect(ran).toEqual(['unit-0', 'unit-1', 'unit-2']);
  });
});
