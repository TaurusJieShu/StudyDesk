import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { buildPacks } from '../../src/entities/vpm/pack';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  mergeChunkTranscripts,
  normalizeChunkTranscriptSegments,
  transcribeWavChunked,
  wavDurationSeconds,
  writeLocalVideoCoverageSidecar
} from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';

const DAY = '2026-12-27';
const COURSE = 'Issue10 二轮缺口';
const SOURCE_URL = 'https://example.invalid/issue10-round2-gaps';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

function makeTmpDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sd-r2-${name}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWav(seconds: number): Buffer {
  const samples = Math.round(seconds * 16000);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function createHarness(name: string) {
  const root = makeTmpDir(name);
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  let transcriber: TranscriberLike = {
    name: 'stub',
    detail: 'stub',
    transcribe: async () => ({ ok: false, error: 'unconfigured', engine: 'stub', detail: 'stub' })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    get transcriber() {
      return transcriber;
    },
    set transcriber(next: TranscriberLike) {
      transcriber = next;
    },
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  } as PluginKernelContext;
  const service = new VideoDistillServiceImpl({ getDefaultAsrProvider: () => 'openai-api' });
  service.setContext(ctx);
  const vpm = new VpmService({
    store,
    vpmStore,
    imageProcessor: nodeImageProcessor,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports')
  });
  cleanups.push(async () => {
    await service.dispose().catch(() => undefined);
    vpmStore.close();
    tasks.close();
    annotations.close();
    store.close();
  });
  return {
    root,
    store,
    tasks,
    vpmStore,
    vpm,
    ctx,
    service,
    setTranscriber: (t: TranscriberLike) => (transcriber = t)
  };
}

function tinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
}

/** Builds an 11-chunk (1320s) local-video card whose chunk 1 [120,240] failed. */
function seedElevenChunkGap(
  harness: ReturnType<typeof createHarness>,
  options?: { writeSidecar?: boolean; localPath?: string }
) {
  const task = harness.tasks.createTask({
    kind: 'local_video',
    status: 'ready_for_agent',
    title: '22 分钟缺口',
    subject: '测试',
    course: COURSE,
    lesson: '22 分钟缺口',
    sourceUrl: SOURCE_URL,
    day: DAY,
    ...(options?.localPath ? { localPath: options.localPath } : {})
  });
  const wavRel = harness.store.writeAudio(DAY, `${task.id}-full`, makeWav(1320), 'wav');
  const firstCardId = 'card-gap-first';
  const segments = Array.from({ length: 11 }, (_, index) =>
    index === 1 ? [] : [{ time: index * 120, text: `第${index + 1}块内容`, timeEstimated: true }]
  );
  const flatSegments = segments.flat();
  harness.store.saveCard({
    id: firstCardId,
    day: DAY,
    created: '2026-12-27T10:00:00+08:00',
    source: 'webview',
    track: 'distill',
    course: COURSE,
    courseUrl: SOURCE_URL,
    anchorSeconds: 0,
    audio: wavRel,
    transcript: flatSegments,
    width: 320,
    height: 180,
    png: tinyPng(),
    durationSeconds: 1320,
    audioWindowStart: 0,
    audioDurationSeconds: 1320,
    transcriptSource: 'openai-api:test-model',
    transcriptStatus: 'failed',
    taskId: task.id,
    transcriptTimeBase: 'course_absolute'
  });
  for (let index = 1; index < 8; index += 1) {
    harness.store.saveCard({
      id: `card-visual-${index}`,
      day: DAY,
      created: `2026-12-27T10:00:${String(index).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'distill',
      course: COURSE,
      courseUrl: SOURCE_URL,
      anchorSeconds: index * 180,
      audio: null,
      transcript: [],
      width: 320,
      height: 180,
      png: tinyPng(),
      durationSeconds: 1320,
      taskId: task.id
    });
  }
  for (let index = 0; index < 11; index += 1) {
    const sliceRel = harness.store.writeAudio(
      DAY,
      `${task.id}-asr-${String(index).padStart(3, '0')}`,
      makeWav(120),
      'wav'
    );
    harness.tasks.recordAudioChunk({
      taskId: task.id,
      cardId: firstCardId,
      chunkIndex: index,
      chunkSeq: index,
      audioRelPath: sliceRel,
      startSec: index * 120,
      endSec: (index + 1) * 120,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: index === 1 ? 'failed' : 'ok',
      segments: segments[index]!,
      error: index === 1 ? 'isolated failure' : null,
      source: 'local-video-split'
    });
  }
  harness.tasks.updateTask({
    id: task.id,
    packId: buildPacks(harness.store.listAllWithMeta())[0]?.manifest.pack ?? null,
    failedAudioChunks: 1,
    audioChunkCount: 11,
    segmentCount: 10
  });
  if (options?.writeSidecar !== false) {
    const ranges = Array.from({ length: 11 }, (_, i) => i)
      .filter((i) => i !== 1)
      .map((i) => [i * 120, (i + 1) * 120]);
    fs.writeFileSync(
      `${harness.store.resolveAsset(wavRel)}.meta.json`,
      JSON.stringify({
        version: 1,
        taskId: task.id,
        cardId: firstCardId,
        rawDurationSeconds: 1320,
        videoStartSeconds: 0,
        videoEndSeconds: 1320,
        playbackRate: 1,
        normalized: true,
        transcriptCoverageRanges: ranges,
        transcriptChunkCount: 11,
        failedTranscriptChunks: 1,
        pendingTranscriptChunks: 0
      }),
      'utf8'
    );
  }
  const pack = buildPacks(harness.store.listAllWithMeta())[0]!.manifest.pack;
  const wavAbs = harness.store.resolveAsset(wavRel);
  return { task, firstCardId, wavRel, wavAbs, pack };
}

describe('Issue #10 round-2 gap bounds and sidecar integrity', () => {
  it('keeps a 5 ms gap between silent successful chunks with either coverage source', () => {
    const sidecarPath = path.join(makeTmpDir('exact-coverage'), 'clip.wav');
    const ranges: Array<[number, number]> = [
      [-1, 4],
      [4.005, 10.005],
      [10.006, 11],
      [-2, -1],
      [8, 8],
      [9, NaN]
    ];
    expect(
      writeLocalVideoCoverageSidecar(sidecarPath, {
        taskId: 'task',
        cardId: 'card',
        durationSeconds: 10,
        coverageRanges: ranges,
        chunkCount: 8,
        failedChunks: 1,
        pendingChunks: 1
      })
    ).toBe(true);
    const sidecar = JSON.parse(fs.readFileSync(`${sidecarPath}.meta.json`, 'utf8'));
    expect(sidecar.transcriptCoverageRanges).toEqual([
      [0, 4],
      [4.005, 10]
    ]);
    const card = {
      id: 'card',
      day: DAY,
      created: '2026-12-27T10:00:00+08:00',
      source: 'webview' as const,
      track: 'distill' as const,
      course: COURSE,
      courseUrl: SOURCE_URL,
      captions: [],
      note: '',
      image: 'card.png',
      audio: 'clip.wav',
      anchorSeconds: 0,
      width: 320,
      height: 180,
      archived: false,
      durationSeconds: 10,
      taskId: 'task',
      audioWindowStart: 0,
      audioDurationSeconds: null,
      transcript: [],
      transcriptSource: 'local-whisper',
      transcriptTimeBase: 'course_absolute' as const
    };
    const chunks = [
      ...ranges.map(([startSec, endSec]) => ({ startSec, endSec, status: 'ok' })),
      { startSec: 4, endSec: 4.005, status: 'failed' },
      { startSec: 5, endSec: null, status: 'pending' }
    ].map((chunk, chunkIndex) => ({
      ...chunk,
      chunkIndex,
      source: 'local-video-split',
      cardId: card.id
    }));
    const options = { resolveTaskAudioChunks: () => chunks };
    for (const input of [
      card,
      { ...card, transcriptCoverageRanges: sidecar.transcriptCoverageRanges }
    ]) {
      const [pack] = buildPacks([input], options);
      expect(pack!.manifest.coverage.transcript).toMatchObject({
        covered_ranges: [
          [0, 4],
          [4.005, 10]
        ],
        missing_ranges: [[4, 4.005]],
        covered_seconds: 9.995,
        full: false
      });
      expect(pack!.segments).toEqual([]);
    }
    const [unknown] = buildPacks([{ ...card, durationSeconds: null }], {
      resolveTaskAudioChunks: () => chunks.slice(0, 2)
    });
    expect(unknown!.manifest.coverage.transcript).toMatchObject({
      duration_s: null,
      covered_ranges: [
        [0, 4],
        [4.005, 10.005]
      ],
      missing_ranges: [],
      full: false
    });
    const [outOfBounds] = buildPacks(
      [{ ...card, transcript: [{ time: 10.007, text: 'padding' }] }],
      {
        resolveTaskAudioChunks: () => chunks.slice(2, 6)
      }
    );
    const [noAudio] = buildPacks([{ ...card, audio: null, audioWindowStart: null }]);
    for (const pack of [outOfBounds!, noAudio!]) {
      expect(pack.manifest.coverage.transcript).toMatchObject({
        covered_ranges: [],
        missing_ranges: [[0, 10]],
        full: false
      });
      expect(pack.segments).toEqual([]);
    }
  });

  it.each([
    { duration: 10, wavEnd: 10.005, sidecar: true },
    { duration: 36, wavEnd: 36.011, sidecar: false }
  ])(
    'bounds padded local WAV coverage and queries to $duration s',
    ({ duration, wavEnd, sidecar }) => {
      const h = createHarness('padded-wav');
      const task = h.tasks.createTask({
        kind: 'local_video',
        title: 'AAC padding',
        sourceUrl: SOURCE_URL,
        day: DAY
      });
      const audio = h.store.writeAudio(DAY, 'padded', makeWav(wavEnd), 'wav');
      const card = {
        day: DAY,
        created: '2026-12-27T10:00:00+08:00',
        source: 'webview' as const,
        track: 'distill' as const,
        course: COURSE,
        courseUrl: SOURCE_URL,
        width: 320,
        height: 180,
        png: tinyPng(),
        durationSeconds: duration,
        taskId: task.id
      };
      h.store.saveCard({
        ...card,
        id: 'audio-card',
        anchorSeconds: 0,
        audio,
        audioWindowStart: 0,
        audioDurationSeconds: wavEnd,
        transcriptTimeBase: 'course_absolute',
        transcriptSource: 'local-whisper',
        transcriptStatus: 'ok',
        transcript: [
          { time: 0.5, text: 'speech' },
          { time: duration - 0.003, text: 'last speech' },
          { time: duration + 0.001, text: 'outside the video' }
        ]
      });
      h.store.saveCard({
        ...card,
        id: 'visual-card',
        anchorSeconds: 4,
        audio: null,
        transcript: []
      });
      h.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'audio-card',
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: audio,
        startSec: 0,
        endSec: wavEnd,
        status: 'ok',
        source: 'local-video-split'
      });
      if (sidecar) {
        fs.writeFileSync(
          `${h.store.resolveAsset(audio)}.meta.json`,
          JSON.stringify({ transcriptCoverageRanges: [[0, wavEnd]] })
        );
      }
      const pack = buildPacks(h.store.listAllWithMeta())[0]!.manifest.pack;
      const expectedCoverage = {
        duration_s: duration,
        covered_ranges: [[0, duration]],
        covered_seconds: duration,
        missing_ranges: [],
        full: true,
        windows: [{ card_id: 'audio-card', start: 0, end: duration }]
      };
      expect(h.vpm.getManifest(pack)).toMatchObject({
        duration_s: duration,
        coverage: { transcript: expectedCoverage }
      });
      expect(h.vpm.getTranscript({ pack, start: duration - 0.003, end: duration })).toMatchObject({
        coverage: expectedCoverage,
        segments: [{ start: duration - 0.003, end: duration, text: 'last speech' }]
      });
      expect(h.vpm.getTranscript({ pack, start: duration, end: wavEnd }).segments).toEqual([]);
    }
  );

  it.each(['valid', 'missing', 'corrupt'])(
    'uses the original ledger chunk for legacy persisted offsets with %s sidecar',
    (sidecar) => {
      const h = createHarness('legacy-spill');
      const task = h.tasks.createTask({
        kind: 'local_video',
        title: 'Legacy spill',
        sourceUrl: SOURCE_URL,
        day: DAY
      });
      const audio = h.store.writeAudio(DAY, 'legacy-spill', makeWav(120.047), 'wav');
      const first = [
        { time: 119.9, text: '嗯' },
        { time: 120.013, text: 'out of chunk' }
      ];
      const tail = [{ time: 120.005, text: '嗯' }];
      const cardId = 'legacy-spill';
      h.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-27T10:00:00+08:00',
        source: 'webview',
        track: 'distill',
        course: COURSE,
        courseUrl: SOURCE_URL,
        anchorSeconds: 0,
        audio,
        transcript: [...first, ...tail],
        width: 320,
        height: 180,
        png: tinyPng(),
        durationSeconds: 120.24,
        audioWindowStart: 0,
        audioDurationSeconds: 120.047,
        transcriptTimeBase: 'course_absolute',
        taskId: task.id
      });
      [first, tail].forEach((segments, index) =>
        h.tasks.recordAudioChunk({
          taskId: task.id,
          cardId,
          chunkIndex: index,
          chunkSeq: index,
          startSec: index === 0 ? 0 : 120,
          endSec: index === 0 ? 120 : 120.047,
          audioRelPath: audio,
          status: 'ok',
          source: 'local-video-split',
          segments
        })
      );
      if (sidecar !== 'missing') {
        fs.writeFileSync(
          `${h.store.resolveAsset(audio)}.meta.json`,
          sidecar === 'valid'
            ? JSON.stringify({ transcriptCoverageRanges: [[0, 120.047]] })
            : '{invalid'
        );
      }
      const pack = buildPacks(h.store.listAllWithMeta())[0]!.manifest.pack;
      expect(
        h.vpm.getTranscript({ pack }).segments.map(({ start, end, text }) => [start, end, text])
      ).toEqual([
        [119.9, 120, '嗯'],
        [120.005, 120.047, '嗯']
      ]);
      expect(h.vpm.getTranscript({ pack, start: 120.02, end: 120.03 }).segments).toMatchObject([
        { start: 120.005, end: 120.047, text: '嗯' }
      ]);
    }
  );

  it('never returns previous-chunk text for [125,239] when [120,240] failed, and stays bounded on tail queries', () => {
    const h = createHarness('gap-window');
    const seeded = seedElevenChunkGap(h);
    const pack = seeded.pack;
    const gapQuery = h.vpm.getTranscript({ pack, start: 125, end: 239, limit: 50 }) as {
      segments: Array<{ start: number; end: number; text: string }>;
    };
    expect(gapQuery.segments).toEqual([]);
    const beforeGap = h.vpm.getTranscript({ pack, start: 10, end: 110, limit: 50 }) as {
      segments: Array<{ start: number; end: number; text: string }>;
    };
    expect(beforeGap.segments.map((s) => s.text)).toEqual(['第1块内容']);
    expect(beforeGap.segments[0]!.end).toBeLessThanOrEqual(120);
    const tailQuery = h.vpm.getTranscript({ pack, start: 1300, end: 1320, limit: 50 }) as {
      segments: Array<{ start: number; end: number; text: string }>;
    };
    expect(tailQuery.segments.map((s) => s.text)).toEqual(['第11块内容']);
    expect(tailQuery.segments[0]!.start).toBe(1200);
    expect(tailQuery.segments[0]!.end).toBeLessThanOrEqual(1320);
  });

  it('falls back to task_audio_chunks instead of claiming full when sidecar is missing or corrupt', () => {
    for (const mode of ['missing', 'corrupt', 'bad-shape'] as const) {
      const h = createHarness(`sidecar-${mode}`);
      const seeded = seedElevenChunkGap(h, { writeSidecar: false });
      const metaPath = `${seeded.wavAbs}.meta.json`;
      if (mode === 'corrupt') fs.writeFileSync(metaPath, '{broken json', 'utf8');
      if (mode === 'bad-shape') {
        fs.writeFileSync(metaPath, JSON.stringify({ transcriptCoverageRanges: 'oops' }), 'utf8');
      }
      const manifest = h.vpm.getManifest(seeded.pack) as {
        state: string;
        coverage: { transcript: { full: boolean; missing_ranges: Array<[number, number]> } };
      };
      expect(manifest.coverage.transcript.full, mode).toBe(false);
      expect(manifest.coverage.transcript.missing_ranges, mode).toEqual([[120, 240]]);
      expect(manifest.state, mode).toBe('partial');
      const gapQuery = h.vpm.getTranscript({ pack: seeded.pack, start: 125, end: 239 }) as {
        segments: unknown[];
      };
      expect(gapQuery.segments, mode).toEqual([]);
    }
  });

  it.each([false, true])(
    'keeps physical ownership across the 27 ms final WAV slice (failed=%s)',
    async (failed) => {
      const h = createHarness('wav-boundary');
      const wav = path.join(h.root, 'synthetic.wav');
      fs.writeFileSync(wav, makeWav(120.027));
      const durations: Array<number | null> = [];
      h.setTranscriber({
        name: 'openai-api',
        detail: 'stub',
        transcribe: async (wavPath) => {
          durations.push(wavDurationSeconds(fs.readFileSync(wavPath)));
          if (failed && durations.length === 2) {
            return {
              ok: false,
              engine: 'openai-api',
              detail: 'stub',
              error: 'isolated tail failure'
            };
          }
          return {
            ok: true,
            engine: 'openai-api',
            detail: 'stub',
            segments:
              durations.length === 1
                ? [
                    { time: -0.005, text: 'negative offset' },
                    { time: 119.9, text: '嗯' },
                    { time: 120, text: 'exclusive end' },
                    { time: 120.013, text: 'out of chunk' }
                  ]
                : [
                    { time: 0.005, text: '嗯' },
                    { time: 0.027, text: 'exclusive tail end' }
                  ]
          };
        }
      });
      // Pass an explicit chunkPlan so this boundary-ownership test still exercises
      // a 27ms final slice even though planAudioChunks now rebalances <1s tails.
      const result = await transcribeWavChunked(h.ctx, wav, {
        provider: 'openai-api',
        maxChunkSeconds: 120,
        chunkPlan: [
          { index: 0, startSeconds: 0, endSeconds: 120 },
          { index: 1, startSeconds: 120, endSeconds: 120.027 }
        ]
      });
      const first = { time: 119.9, text: '嗯' };
      const tail = { time: 120.005, text: '嗯' };
      expect(durations).toEqual([120, 0.027]);
      expect(result.failedChunks).toBe(Number(failed));
      expect(result.chunks.map((chunk) => chunk.segments)).toEqual([[first], failed ? [] : [tail]]);
      expect(mergeChunkTranscripts(result.chunks)).toEqual(failed ? [first] : [first, tail]);
    }
  );

  it('clamps out-of-chunk ASR offsets to the physical chunk bounds and drops out-of-chunk lines', () => {
    const mapped = normalizeChunkTranscriptSegments(
      [
        { time: 2, text: '正常句' },
        { time: 160, text: '块外幻觉偏移' },
        { time: 119.99, text: '贴边句' }
      ],
      { chunkStartSec: 120, chunkEndSec: 240 }
    );
    expect(mapped.map((s) => s.text)).not.toContain('块外幻觉偏移');
    for (const segment of mapped) {
      expect(segment.time).toBeGreaterThanOrEqual(120);
      expect(segment.time).toBeLessThan(240);
    }
    const lateEdge = normalizeChunkTranscriptSegments(
      [
        { time: 119.995, text: '第一句贴边' },
        { time: 119.999, text: '第二句同贴边' },
        { time: 200, text: '越界句' }
      ],
      { chunkStartSec: 0, chunkEndSec: 120 }
    );
    for (const segment of lateEdge) {
      expect(segment.time).toBeLessThan(120);
    }
  });

  it('preserves identical short sentences on adjacent non-overlapping chunks but dedupes proven overlap', () => {
    const nonOverlap = mergeChunkTranscripts([
      {
        index: 0,
        startSec: 0,
        endSec: 120,
        segments: [
          { time: 10, text: '今天讲递归。' },
          { time: 119.5, text: '好' }
        ]
      },
      {
        index: 1,
        startSec: 120,
        endSec: 240,
        segments: [
          { time: 120.5, text: '好' },
          { time: 130, text: '接着看下一题。' }
        ]
      }
    ]);
    expect(nonOverlap.map((s) => s.text)).toEqual(['今天讲递归。', '好', '好', '接着看下一题。']);

    const touchingExact = mergeChunkTranscripts([
      {
        index: 0,
        startSec: 0,
        endSec: 120,
        segments: [{ time: 119.9, text: 'synthetic repeated' }]
      },
      {
        index: 1,
        startSec: 120,
        endSec: 240,
        segments: [{ time: 120.005, text: 'synthetic repeated' }]
      }
    ]);
    expect(touchingExact.map((s) => s.text)).toEqual(['synthetic repeated', 'synthetic repeated']);

    const provenOverlap = mergeChunkTranscripts([
      {
        index: 0,
        startSec: 0,
        endSec: 122,
        segments: [{ time: 120, text: '重叠句' }]
      },
      {
        index: 1,
        startSec: 120,
        endSec: 240,
        segments: [{ time: 120.4, text: '重叠句' }]
      }
    ]);
    expect(provenOverlap.map((s) => s.text)).toEqual(['重叠句']);
  });

  it('marks explicit empty ASR text as silent and an empty HTTP body as failed', async () => {
    const h = createHarness('silent-endpoint');
    let requestCount = 0;
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      req.resume();
      req.on('end', () => {
        const index = requestCount++;
        if (index < 2) {
          res.writeHead(501).end('unsupported format');
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(index === 2 ? '{"text":""}' : '');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    );
    const port = (server.address() as AddressInfo).port;
    const { OpenAiApiTranscriber } = await import('../../src/main/transcriber');
    h.setTranscriber(
      new OpenAiApiTranscriber(() => ({
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: '',
        model: 'silent-stub'
      }))
    );
    const wavAbs = path.join(h.root, 'silent.wav');
    fs.writeFileSync(wavAbs, makeWav(3));
    const result = await transcribeWavChunked(h.ctx, wavAbs, {
      course: COURSE,
      provider: 'openai-api',
      maxChunkSeconds: 2
    });
    expect(result.failedChunks).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.segments).toEqual([]);
    expect(result.chunks.map(({ status }) => status)).toEqual(['ok', 'failed']);
  });
});

describe('Issue #10 round-2 precise single-chunk retry after WAV loss', () => {
  it('re-cuts only the missing failed chunk when its slice WAV was deleted, preserving all other ok chunks', async () => {
    const h = createHarness('recut-slice-missing');
    const seeded = seedElevenChunkGap(h);
    const failedRow = h.tasks.listAudioChunks(seeded.task.id).find((row) => row.chunkIndex === 1)!;
    fs.rmSync(h.store.resolveAsset(failedRow.audioRelPath), { force: true });
    const calls: string[] = [];
    h.setTranscriber({
      name: 'openai-api',
      detail: 'openai-api · stub',
      transcribe: async (wavPath) => {
        calls.push(path.basename(wavPath));
        const wavDuration = fs.statSync(wavPath).size / 32000;
        expect(wavDuration).toBeGreaterThan(119);
        expect(wavDuration).toBeLessThan(121);
        return {
          ok: true,
          segments: [{ time: 0, text: '第2块补齐内容', timeEstimated: true }],
          engine: 'openai-api',
          detail: 'openai-api · stub'
        };
      }
    });
    const result = await h.service.runOfflineAsr(seeded.task.id);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(result.processedChunks).toBe(1);
    const card = h.store.readCardWithMeta(seeded.firstCardId)!;
    expect(card.transcript.map((s) => s.time)).toEqual(
      Array.from({ length: 11 }, (_, i) => i * 120)
    );
    const manifest = h.vpm.getManifest(seeded.pack) as {
      coverage: { transcript: { full: boolean; covered_ranges: Array<[number, number]> } };
    };
    expect(manifest.coverage.transcript.full).toBe(true);
    expect(manifest.coverage.transcript.covered_ranges).toEqual([[0, 1320]]);
  });

  it('re-cuts from original local video when both failed slice WAV and card source WAV are gone', async () => {
    const h = createHarness('recut-full-missing');
    const videoDir = makeTmpDir('src-video');
    const videoPath = path.join(videoDir, 'source.wav');
    const { spawnSync } = await import('node:child_process');
    const ff = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=1320',
        '-c:a',
        'pcm_s16le',
        videoPath
      ],
      { timeout: 30_000 }
    );
    expect(ff.status).toBe(0);
    const seeded = seedElevenChunkGap(h, { localPath: videoPath });
    fs.rmSync(seeded.wavAbs, { force: true });
    const failedRow = h.tasks.listAudioChunks(seeded.task.id).find((row) => row.chunkIndex === 1)!;
    fs.rmSync(h.store.resolveAsset(failedRow.audioRelPath), { force: true });
    const calls: string[] = [];
    h.setTranscriber({
      name: 'openai-api',
      detail: 'openai-api · stub',
      transcribe: async (wavPath) => {
        calls.push(path.basename(wavPath));
        const duration = fs.statSync(wavPath).size / 32000;
        expect(duration).toBeGreaterThan(119);
        expect(duration).toBeLessThan(121);
        return {
          ok: true,
          segments: [{ time: 0, text: '缺源重切成功' }],
          engine: 'openai-api',
          detail: 'openai-api · stub'
        };
      }
    });
    const result = await h.service.runOfflineAsr(seeded.task.id);
    expect(calls.length, `processed=${result.processedChunks} error=${result.error}`).toBe(1);
    expect(result.ok).toBe(true);
    const card = h.store.readCardWithMeta(seeded.firstCardId)!;
    expect(card.transcript.map((s) => s.time)).toEqual(
      Array.from({ length: 11 }, (_, i) => i * 120)
    );
  }, 60_000);

  it('fails honestly without corrupting other ok chunks when all physical audio sources are gone', async () => {
    const h = createHarness('recut-no-source');
    const seeded = seedElevenChunkGap(h);
    fs.rmSync(seeded.wavAbs, { force: true });
    const failedRow = h.tasks.listAudioChunks(seeded.task.id).find((row) => row.chunkIndex === 1)!;
    fs.rmSync(h.store.resolveAsset(failedRow.audioRelPath), { force: true });
    let calls = 0;
    h.setTranscriber({
      name: 'openai-api',
      detail: 'openai-api · stub',
      transcribe: async () => {
        calls += 1;
        return {
          ok: true,
          segments: [{ time: 0, text: '不应到达' }],
          engine: 'stub',
          detail: 'stub'
        };
      }
    });
    const result = await h.service.runOfflineAsr(seeded.task.id);
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    const card = h.store.readCardWithMeta(seeded.firstCardId)!;
    expect(card.transcript.map((s) => s.time)).toEqual(
      [0, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => i * 120)
    );
  });

  it('22-minute real ffmpeg extraction: [120,240] gap never leaks chunk 0 on [125,239], single retry fills tail to 1320 and stale cursor re-pages cleanly', async () => {
    const dir = makeTmpDir('sol-22m-e2e');
    const mediaPath = path.join(dir, 'media.mp4');
    const { spawnSync } = await import('node:child_process');
    const ff = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=160x90:r=1:d=1320',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=1320',
        '-vf',
        "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,4),2)'",
        '-c:v',
        'mpeg4',
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        '-shortest',
        mediaPath
      ],
      { timeout: 30_000 }
    );
    expect(ff.status, String(ff.stderr)).toBe(0);

    const h = createHarness('sol-22m-harness');
    const { pathToFileURL } = await import('node:url');
    const { runLocalVideoSplit } = await import('../../src/plugins/video-distill/localSplit');
    const sourceUrl = pathToFileURL(mediaPath).href;
    const task = h.tasks.createTask({
      kind: 'local_video',
      status: 'preparing',
      title: '22 分钟实抽',
      subject: 'Sample',
      course: 'Synthetic22m',
      lesson: 'Lesson',
      sourceUrl,
      localPath: mediaPath,
      day: DAY,
      asrMode: 'realtime',
      asrProvider: 'openai-api'
    });
    const requests: number[] = [];
    let retry = false;
    h.setTranscriber({
      name: 'openai-api',
      detail: 'openai-api · stub',
      transcribe: async (wavPath) => {
        const chunk = Number(
          /chunk-(\d+)\.wav$/.exec(wavPath)?.[1] ??
            /asr-(\d+)\.wav$/.exec(wavPath)?.[1] ??
            /asr-(\d+)-\d+\.wav$/.exec(wavPath)?.[1]
        );
        requests.push(chunk);
        if (!retry && chunk === 1) {
          return {
            ok: false,
            error: 'synthetic chunk failure',
            engine: 'openai-api',
            detail: 'stub'
          };
        }
        return {
          ok: true,
          segments: [{ time: 0, text: `synthetic block ${chunk}`, timeEstimated: true }],
          engine: 'openai-api',
          detail: 'openai-api · stub'
        };
      }
    });
    const split = await runLocalVideoSplit({
      ctx: h.ctx,
      task,
      filePath: mediaPath,
      sourceUrl,
      day: DAY,
      title: task.title,
      subject: 'Sample',
      course: 'Synthetic22m',
      lesson: 'Lesson',
      frameMode: 'hybrid',
      intervalSeconds: 12,
      runAsr: true,
      asrMode: 'realtime',
      asrProvider: 'openai-api',
      captureAudio: true
    });
    expect(split).not.toBeNull();
    expect(split!.frameCount).toBeGreaterThan(40);
    expect(split!.failedAudioChunks).toBe(1);
    const chunkCount = split!.audioChunkCount;
    expect(chunkCount).toBeGreaterThanOrEqual(22);
    const rows = h.tasks.listAudioChunks(task.id);
    expect(rows).toHaveLength(chunkCount);
    expect(rows[rows.length - 1]!.endSec).toBe(1320);
    const headEnd = rows[0]!.endSec!;
    const failedStart = rows[1]!.startSec!;
    const failedEnd = rows[1]!.endSec!;

    const firstPack = buildPacks(h.store.listAllWithMeta())[0]!;
    expect(firstPack.manifest.coverage.transcript.missing_ranges).toEqual([
      [failedStart, failedEnd]
    ]);
    const packId = split!.packId!;
    const first = h.vpm.getTranscript({ pack: packId, limit: 2 }) as { cursor: string };
    const queryGap = h.vpm.getTranscript({
      pack: packId,
      start: failedStart + 5,
      end: failedEnd - 1,
      limit: 2
    }) as {
      segments: Array<{ start: number; end: number }>;
    };
    expect(queryGap.segments).toEqual([]);
    const queryHead = h.vpm.getTranscript({ pack: packId, start: 0, end: headEnd, limit: 5 }) as {
      segments: Array<{ start: number; end: number; text: string }>;
    };
    expect(queryHead.segments.map((s) => s.text)).toEqual(['synthetic block 0']);
    expect(queryHead.segments[0]!.end).toBe(headEnd);

    const counts = requests.length;
    retry = true;
    const failed = rows.find((r) => r.status === 'failed')!;
    fs.unlinkSync(h.store.resolveAsset(failed.audioRelPath));
    const r = await h.service.runOfflineAsr(task.id);
    expect(r.ok).toBe(true);
    expect(requests.slice(counts)).toEqual([1]);

    const second = buildPacks(h.store.listAllWithMeta())[0]!;
    expect(second.manifest.coverage.transcript.missing_ranges).toEqual([]);
    expect(second.manifest.coverage.transcript.covered_ranges).toEqual([[0, 1320]]);
    expect(second.segments.length).toBe(chunkCount);
    expect(second.segments[second.segments.length - 1]!.end).toBe(1320);
    expect(h.vpm.getTranscript({ pack: packId, cursor: first.cursor, limit: 2 }).stale_cursor).toBe(
      true
    );
    let cursor: string | null = null;
    const all: Array<{ index: number; start: number; end: number }> = [];
    do {
      const p = h.vpm.getTranscript({
        pack: packId,
        limit: 3,
        ...(cursor ? { cursor } : { offset: 0 })
      }) as {
        cursor: string | null;
        segment_refs: Array<{ index: number; start: number; end: number }>;
      };
      all.push(...p.segment_refs);
      cursor = p.cursor;
    } while (cursor);
    expect(all.map((s) => s.index)).toEqual(Array.from({ length: chunkCount }, (_, i) => i));
    expect(all[all.length - 1]!.end).toBe(1320);
  }, 60_000);
});

describe('scripts/mcp.mjs smoke pagination helper', () => {
  async function loadPagination() {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore -- plain ESM launcher script is exercised directly.
    const mod = await import('../../scripts/mcp.mjs');
    if (typeof mod.collectTranscriptPages !== 'function') {
      throw new Error('scripts/mcp.mjs does not export collectTranscriptPages yet');
    }
    return mod.collectTranscriptPages as (input: {
      callPage: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
      pack: string;
      limit?: number;
      maxPages?: number;
      maxStaleRestarts?: number;
    }) => Promise<{
      total: number;
      pages: number;
      staleRestarts: number;
      indices: number[];
      nextOffset: null;
    }>;
  }

  function parseStubOffset(params: Record<string, unknown>): number {
    if (typeof params.cursor === 'string') {
      const raw = params.cursor.slice(params.cursor.lastIndexOf(':') + 1);
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    }
    return typeof params.offset === 'number' ? params.offset : 0;
  }

  it('reads all 501 segments across 101 pages by reusing cursor', async () => {
    const collectTranscriptPages = await loadPagination();
    const seen: Array<Record<string, unknown>> = [];
    const total = 501;
    const limit = 5;
    const result = await collectTranscriptPages({
      pack: 'pack-501',
      limit,
      callPage: async (params) => {
        seen.push({ ...params });
        const offset = parseStubOffset(params);
        const items = Array.from({ length: Math.min(limit, total - offset) }, (_, k) => {
          const idx = offset + k;
          return { index: idx, id: 's' + idx, segment_id: 's' + idx, start: idx, end: idx + 1 };
        });
        const nextOffset = offset + items.length < total ? offset + items.length : null;
        return {
          stale_cursor: false,
          transcript_version: 'v1',
          cursor: nextOffset === null ? null : 'v1:' + nextOffset,
          offset,
          limit,
          total,
          next_offset: nextOffset,
          segment_refs: items,
          segments: items.map((item) => ({ start: item.start, end: item.end, text: 't' }))
        };
      }
    });
    expect(result.total).toBe(501);
    expect(result.pages).toBe(101);
    expect(result.nextOffset).toBeNull();
    expect(result.indices).toHaveLength(501);
    expect(result.indices[0]).toBe(0);
    expect(result.indices[500]).toBe(500);
    expect(seen[0]?.offset).toBe(0);
    for (const call of seen.slice(1)) {
      expect(typeof call.cursor).toBe('string');
      expect(call.offset).toBeUndefined();
    }
  });

  it('restarts from offset=0 with bounded retries on stale_cursor and fails when never settling', async () => {
    const collectTranscriptPages = await loadPagination();
    let calls = 0;
    const result = await collectTranscriptPages({
      pack: 'pack-stale',
      limit: 2,
      maxStaleRestarts: 2,
      callPage: async (params) => {
        calls += 1;
        const offset = parseStubOffset(params);
        if (calls === 2) {
          return {
            stale_cursor: true,
            next_offset: null,
            cursor: null,
            segments: [],
            segment_refs: [],
            total: 3,
            transcript_status: 'complete'
          };
        }
        const items = Array.from({ length: Math.min(2, 3 - offset) }, (_, k) => {
          const idx = offset + k;
          return { index: idx, id: 's' + idx, segment_id: 's' + idx, start: idx, end: idx + 1 };
        });
        const nextOffset = offset + items.length < 3 ? offset + items.length : null;
        return {
          stale_cursor: false,
          transcript_version: 'v2',
          cursor: nextOffset === null ? null : 'v2:' + nextOffset,
          offset,
          limit: 2,
          total: 3,
          next_offset: nextOffset,
          segment_refs: items,
          segments: items.map((item) => ({ start: item.start, end: item.end, text: 't' }))
        };
      }
    });
    expect(result.staleRestarts).toBe(1);
    expect(result.indices).toEqual([0, 1, 2]);
    expect(calls).toBe(4);

    await expect(
      collectTranscriptPages({
        pack: 'pack-always-stale',
        limit: 2,
        maxStaleRestarts: 2,
        callPage: async () => ({
          stale_cursor: true,
          next_offset: null,
          cursor: null,
          segments: [],
          segment_refs: [],
          total: 3
        })
      })
    ).rejects.toThrow(/stale_cursor/);
  });

  it('throws instead of reporting next_offset=null when hitting maxPages or non-advancing next_offset', async () => {
    const collectTranscriptPages = await loadPagination();
    await expect(
      collectTranscriptPages({
        pack: 'pack-cap',
        limit: 5,
        maxPages: 10,
        callPage: async (params) => {
          const offset = parseStubOffset(params);
          return {
            stale_cursor: false,
            transcript_version: 'v1',
            cursor: 'v1:' + (offset + 5),
            total: 501,
            next_offset: offset + 5,
            segment_refs: [],
            segments: []
          };
        }
      })
    ).rejects.toThrow(/next_offset|null|上限|页数/);

    await expect(
      collectTranscriptPages({
        pack: 'pack-stuck',
        limit: 5,
        maxPages: 20,
        callPage: async () => ({
          stale_cursor: false,
          transcript_version: 'v1',
          cursor: 'v1:0',
          total: 501,
          next_offset: 0,
          segment_refs: [],
          segments: []
        })
      })
    ).rejects.toThrow(/分页没有前进/);
  });
});
