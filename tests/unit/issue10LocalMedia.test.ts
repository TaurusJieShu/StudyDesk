import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { buildPacks } from '../../src/entities/vpm/pack';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { OpenAiApiTranscriber, resetOpenAiResponseFormatCache } from '../../src/main/transcriber';
import {
  MAX_SAMPLE_FRAMES,
  extractFrames,
  normalizeChunkTranscriptSegments,
  planLocalFrameSampling,
  probeVideo,
  runLocalVideoSplit
} from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { planAudioChunks } from '../../src/plugins/video-distill/timelineAudio';

const DAY = '2026-12-27';
const COURSE = 'Issue10 本地媒体';
const LESSON = '22 分钟高变化课程';
const EVIDENCE_DIR = process.env.STUDYDESK_EVIDENCE_DIR?.trim() || '';

let tmpRoot = '';
let highChange22mPath = '';
let static22mPath = '';
let shortVideoPath = '';

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr).slice(0, 400)}`
    );
  }
}

function makePlainText(chunkIndex: number): string {
  const first = chunkIndex + 1;
  return `第${first}个音频块整段转写。` + '这一块包含课程概念、推导步骤与例题结论。'.repeat(10);
}

interface CompatibleEndpoint {
  url: string;
  attempts: Array<{ filename: string; format: string; status: number }>;
  chunkResponses: Array<{ filename: string; format: string }>;
  close(): Promise<void>;
}

function multipartField(body: Buffer, name: string): string {
  const text = body.toString('latin1');
  const pattern = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]+)`);
  return pattern.exec(text)?.[1]?.trim() ?? '';
}

async function startCompatibleEndpoint(options: {
  responseFormat: 'json' | 'text';
  failChunkIndexOnce?: number;
  failChunkStatus?: number;
}): Promise<CompatibleEndpoint> {
  const attempts: Array<{ filename: string; format: string; status: number }> = [];
  const chunkResponses: Array<{ filename: string; format: string }> = [];
  let failChunkIndex = options.failChunkIndexOnce ?? -1;
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/audio/transcriptions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const filename = /name="file"; filename="([^"]*)"/.exec(body.toString('latin1'))?.[1] ?? '';
      const format = multipartField(body, 'response_format');
      const chunkIndexRaw =
        /-asr-(\d{3})\.wav$/.exec(filename)?.[1] ??
        /asr-chunk-(\d{3})\.wav$/.exec(filename)?.[1] ??
        '';
      const chunkIndex = chunkIndexRaw ? Number(chunkIndexRaw) : chunkResponses.length;
      const record = (status: number): void => {
        attempts.push({ filename, format, status });
      };
      if (format === 'verbose_json') {
        record(501);
        res.writeHead(501, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'verbose_json unsupported' }));
        return;
      }
      if (options.responseFormat === 'text' && format === 'json') {
        record(501);
        res.writeHead(501, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'json unsupported' }));
        return;
      }
      if (failChunkIndex === chunkIndex) {
        failChunkIndex = -1;
        const failStatus = options.failChunkStatus ?? 500;
        record(failStatus);
        res.writeHead(failStatus, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('isolated chunk failure');
        return;
      }
      const text = makePlainText(chunkIndex);
      record(200);
      chunkResponses.push({ filename, format });
      if (format === 'json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text }));
      } else {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(text);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    attempts,
    chunkResponses,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function useCompatibleEndpoint(fixture: Fixture, endpoint: CompatibleEndpoint): void {
  fixture.ctx.transcriber = new OpenAiApiTranscriber(() => ({
    enabled: true,
    baseUrl: `${endpoint.url}/v1`,
    apiKey: '',
    model: 'compatible-stub-model'
  }));
}

function writeEvidence(name: string, data: unknown): void {
  if (!EVIDENCE_DIR) return;
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE_DIR, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue10-local-media-'));
  highChange22mPath = path.join(tmpRoot, 'high-change-22m.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=320x180:r=1:d=1320',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=1320',
    '-vf',
    "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,4),2)'",
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '32k',
    '-shortest',
    highChange22mPath
  ]);
  static22mPath = path.join(tmpRoot, 'static-22m.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=320x180:r=1:d=1320',
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    static22mPath
  ]);
  shortVideoPath = path.join(tmpRoot, 'short-3s.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=10:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=3',
    '-c:v',
    'mpeg4',
    '-q:v',
    '6',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    shortVideoPath
  ]);
}, 60_000);

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  logs: Array<{ type: string; data: Record<string, unknown> }>;
}

function createFixture(name: string): Fixture {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const logs: Array<{ type: string; data: Record<string, unknown> }> = [];
  const transcriber: TranscriberLike = {
    name: 'unused-test-stub',
    detail: 'unused-test-stub',
    transcribe: async () => ({
      ok: false,
      error: 'test did not configure a compatible ASR endpoint',
      engine: 'unused-test-stub',
      detail: 'unused-test-stub'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: (type, data) => {
      logs.push({ type, data: (data ?? {}) as Record<string, unknown> });
    },
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'openai-api'
  });
  service.setContext(ctx);
  return { root, store, tasks, annotations, events, routes, service, ctx, logs };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

describe('Issue #10 local video dynamic sampling and complete transcript', () => {
  it('samples a 22-minute high-change video end-to-end above 40 frames with full transcript pagination', async () => {
    resetOpenAiResponseFormatCache();
    const endpoint = await startCompatibleEndpoint({ responseFormat: 'json' });
    const fixture = createFixture('main-22m');
    useCompatibleEndpoint(fixture, endpoint);
    const vpmStore = new VpmStore(fixture.store.dbPath);
    vpmStore.init();
    try {
      const sourceUrl = pathToFileURL(highChange22mPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: LESSON,
        subject: '测试',
        course: COURSE,
        lesson: LESSON,
        sourceUrl,
        localPath: highChange22mPath,
        day: DAY,
        asrMode: 'realtime',
        asrProvider: 'openai-api'
      });
      const split = await runLocalVideoSplit({
        ctx: fixture.ctx,
        task,
        filePath: highChange22mPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '',
        course: COURSE,
        lesson: LESSON,
        frameMode: 'hybrid',
        intervalSeconds: 12,
        runAsr: true,
        asrMode: 'realtime',
        asrProvider: 'openai-api',
        captureAudio: true
      });
      expect(split).not.toBeNull();
      const current = fixture.tasks.getTask(task.id)!;
      expect(current.status).toBe('ready_for_agent');
      expect(current.frameCount).toBeGreaterThan(40);
      expect(current.frameCount).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
      expect(current.durationSeconds ?? 0).toBeGreaterThan(1319);
      expect(current.durationSeconds ?? 0).toBeLessThan(1321);
      const chunkCount = current.audioChunkCount;
      expect(chunkCount).toBeGreaterThanOrEqual(22);
      expect(current.failedAudioChunks).toBe(0);
      expect(current.pendingAudioChunks).toBe(0);
      expect(current.segmentCount).toBe(chunkCount);
      expect(current.coverageNote).toContain(`上限 ${MAX_SAMPLE_FRAMES} 帧`);
      expect(current.coverageNote).toContain(`实际采样 ${current.frameCount} 帧`);
      expect(current.coverageNote).toContain(`全片分块转写 ${chunkCount} 段（共 ${chunkCount} 块`);
      expect(endpoint.chunkResponses).toHaveLength(chunkCount);
      expect(endpoint.attempts.filter((attempt) => attempt.status === 200)).toHaveLength(chunkCount);
      expect(endpoint.attempts).toHaveLength(chunkCount + 1);
      expect(endpoint.attempts[0]).toMatchObject({ format: 'verbose_json', status: 501 });
      expect(endpoint.attempts[1]).toMatchObject({ format: 'json', status: 200 });

      const cards = fixture.store.listDay(DAY);
      expect(cards).toHaveLength(current.frameCount);
      expect(cards[0]?.anchorSeconds ?? 99).toBeLessThan(1.5);
      expect(cards[cards.length - 1]?.anchorSeconds ?? 0).toBeGreaterThan(1310);
      const anchorTimes = cards.map((card) => card.anchorSeconds);
      for (let index = 1; index < anchorTimes.length; index += 1) {
        expect(anchorTimes[index]!).toBeGreaterThan(anchorTimes[index - 1]!);
      }
      for (const card of cards) {
        expect(fs.existsSync(fixture.store.resolveAsset(card.image))).toBe(true);
      }

      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows).toHaveLength(chunkCount);
      expect(rows.every((row) => row.status === 'ok')).toBe(true);
      expect(rows[0]?.startSec).toBe(0);
      expect(rows[chunkCount - 1]?.endSec).toBe(1320);
      for (let index = 1; index < rows.length; index += 1) {
        expect(rows[index]!.startSec).toBe(rows[index - 1]!.endSec);
      }
      for (const row of rows) {
        expect((row.endSec ?? 0) - (row.startSec ?? 0)).toBeGreaterThan(0);
        expect((row.endSec ?? 0) - (row.startSec ?? 0)).toBeLessThanOrEqual(120);
        expect(((row.endSec ?? 0) - (row.startSec ?? 0)) * 32_000).toBeLessThanOrEqual(
          18 * 1024 * 1024
        );
        expect(fs.existsSync(fixture.store.resolveAsset(row.audioRelPath))).toBe(true);
      }

      const audioCards = cards.filter((card) => Boolean(card.audio));
      expect(audioCards.length).toBeGreaterThan(1);
      const combinedTranscript = audioCards
        .flatMap((card) => fixture.store.readCardWithMeta(card.id)?.transcript ?? [])
        .sort((a, b) => a.time - b.time);
      expect(combinedTranscript).toHaveLength(current.segmentCount);
      expect(combinedTranscript.map((segment) => segment.time)).toEqual(
        rows.map((row) => row.startSec!)
      );
      expect(combinedTranscript.every((segment) => segment.timeEstimated === true)).toBe(true);
      expect(combinedTranscript.every((segment) => segment.text.includes('音频块整段转写'))).toBe(true);
      const coveredRanges: Array<[number, number]> = [];
      for (const card of audioCards) {
        const audioMetaPath = `${fixture.store.resolveAsset(card.audio ?? '')}.meta.json`;
        expect(fs.existsSync(audioMetaPath)).toBe(true);
        const audioMeta = JSON.parse(fs.readFileSync(audioMetaPath, 'utf8')) as {
          transcriptCoverageRanges: Array<[number, number]>;
        };
        coveredRanges.push(...audioMeta.transcriptCoverageRanges);
      }
      coveredRanges.sort((a, b) => a[0] - b[0]);
      const mergedCovered: Array<[number, number]> = [];
      for (const [start, end] of coveredRanges) {
        const last = mergedCovered[mergedCovered.length - 1];
        if (last && start <= last[1] + 0.001) last[1] = Math.max(last[1], end);
        else mergedCovered.push([start, end]);
      }
      expect(mergedCovered).toEqual([[0, 1320]]);

      const snapshot = inspectTaskMaterials(
        {
          store: fixture.store,
          tasks: fixture.tasks,
          resolveAssetUrl: (rel) => `studydesk-asset://store/${rel}`,
          fileExists: (absPath) => fs.existsSync(absPath)
        },
        task.id
      );
      expect(snapshot.ok).toBe(true);
      expect(snapshot.totalFrames).toBe(current.frameCount);
      expect(snapshot.frames).toHaveLength(current.frameCount);
      expect(snapshot.totalTranscripts).toBe(current.segmentCount);
      expect(snapshot.transcripts).toHaveLength(current.segmentCount);
      expect(snapshot.frames[snapshot.frames.length - 1]?.anchorSeconds ?? 0).toBeGreaterThan(1310);
      expect(snapshot.transcripts[snapshot.transcripts.length - 1]?.timeSeconds).toBe(
        rows[rows.length - 1]!.startSec!
      );

      const packs = buildPacks(fixture.store.listAllWithMeta());
      expect(packs).toHaveLength(1);
      const build = packs[0]!;
      expect(build.manifest.duration_s).toBe(1320);
      expect(build.manifest.counts.scenes).toBe(current.frameCount);
      expect(build.manifest.counts.segments).toBe(current.segmentCount);
      expect(build.manifest.coverage.transcript.full).toBe(true);
      expect(build.manifest.coverage.transcript.covered_ranges).toEqual([[0, 1320]]);
      expect(build.manifest.coverage.transcript.missing_ranges).toEqual([]);
      expect(build.manifest.state).toBe('ready');
      expect(build.manifest.asr.ok).toBe(true);
      expect(build.manifest.asr.source).toBe('remote');
      expect(build.manifest.asr.engine).toContain('openai-api');
      expect(build.manifest.asr.engine).toContain('compatible-stub-model');
      expect(build.segments).toHaveLength(current.segmentCount);
      expect(build.segments[0]?.start ?? 99).toBeLessThan(1);
      expect(build.segments[build.segments.length - 1]?.end ?? 0).toBeCloseTo(1320, 1);
      for (let index = 1; index < build.segments.length; index += 1) {
        expect(build.segments[index]!.start).toBeGreaterThanOrEqual(
          build.segments[index - 1]!.end - 1e-6
        );
      }
      for (const segment of build.segments) {
        expect(segment.start).toBeLessThan(segment.end);
        expect(segment.end).toBeLessThanOrEqual(1320 + 1e-6);
      }

      const vpm = new VpmService({
        store: fixture.store,
        vpmStore,
        imageProcessor: nodeImageProcessor,
        baseUrl: () => 'http://127.0.0.1:47821',
        exportRoot: path.join(fixture.root, 'exports')
      });
      const pack = build.manifest.pack;
      const manifest = vpm.getManifest(pack);
      expect(manifest.counts.scenes).toBe(current.frameCount);
      expect(manifest.coverage.transcript.full).toBe(true);
      expect(manifest.coverage.transcript.missing_ranges).toEqual([]);
      const scenesResponse = vpm.listScenes(pack) as {
        scenes: Array<{ sampled_at: number; t0: number; t1: number }>;
      };
      expect(scenesResponse.scenes).toHaveLength(current.frameCount);
      expect(scenesResponse.scenes[0]?.t0).toBe(0);
      expect(scenesResponse.scenes[scenesResponse.scenes.length - 1]?.t1).toBe(1320);
      expect(
        scenesResponse.scenes[scenesResponse.scenes.length - 1]?.sampled_at ?? 0
      ).toBeGreaterThan(1310);

      const collected: Array<{
        index: number;
        start: number;
        end: number;
        text: string;
        timing: string;
      }> = [];
      let cursor: string | undefined;
      let pages = 0;
      let nextOffset: number | null = 0;
      while (nextOffset !== null) {
        const page = vpm.getTranscript({
          pack,
          limit: 3,
          ...(cursor ? { cursor } : { offset: nextOffset })
        }) as {
          stale_cursor: boolean;
          total: number;
          offset: number;
          next_offset: number | null;
          cursor: string | null;
          transcript_status: string;
          segments: Array<{ start: number; end: number; text: string; timing: string }>;
          segment_refs: Array<{ index: number; start: number; end: number }>;
        };
        pages += 1;
        expect(page.stale_cursor).toBe(false);
        expect(page.total).toBe(current.segmentCount);
        expect(page.transcript_status).toBe('complete');
        expect(page.segments).toHaveLength(page.segment_refs.length);
        for (let index = 0; index < page.segments.length; index += 1) {
          const segment = page.segments[index]!;
          const ref = page.segment_refs[index]!;
          expect(ref.index).toBe(page.offset + index);
          expect(ref.start).toBe(segment.start);
          expect(ref.end).toBe(segment.end);
          collected.push({ index: ref.index, ...segment });
        }
        nextOffset = page.next_offset;
        cursor = page.cursor ?? undefined;
        expect(pages).toBeLessThan(100);
      }
      expect(pages).toBeGreaterThan(1);
      expect(collected).toHaveLength(current.segmentCount);
      expect(pages).toBe(Math.ceil(current.segmentCount / 3));
      expect(collected.map((segment) => segment.index)).toEqual(
        Array.from({ length: current.segmentCount }, (_, index) => index)
      );
      for (let index = 0; index < collected.length; index += 1) {
        const segment = collected[index]!;
        expect(segment.timing).toBe('chunk');
        expect(segment.start).toBeLessThan(segment.end);
        if (index > 0) {
          expect(segment.start).toBeGreaterThanOrEqual(collected[index - 1]!.start);
          expect(segment.start).toBeGreaterThanOrEqual(collected[index - 1]!.end - 1e-6);
        }
      }
      expect(collected[collected.length - 1]?.end ?? 0).toBeCloseTo(1320, 1);

      const tailFrame = vpm.getFrameAt({ pack, t: 1319, resolution: 'low' });
      expect(Number((tailFrame.meta as { sampled_t?: unknown }).sampled_t)).toBeGreaterThan(1310);
      expect(tailFrame.image.width).toBeGreaterThan(0);
      expect(fs.existsSync(path.join(fixture.root, 'vault'))).toBe(false);
      writeEvidence('issue10-json-22m.json', {
        disclosure:
          'Synthetic 22-minute high-change video processed by real ffprobe/ffmpeg; ASR uses a local HTTP OpenAI-compatible simulated endpoint (whole-chunk json text, not real speech recognition).',
        frames: {
          count: current.frameCount,
          first: cards[0]?.anchorSeconds ?? null,
          last: cards[cards.length - 1]?.anchorSeconds ?? null
        },
        audio: {
          chunkCount: rows.length,
          chunks: rows.map((row) => ({
            index: row.chunkIndex,
            startSec: row.startSec,
            endSec: row.endSec,
            status: row.status
          })),
          chunkTranscriptionRequests: endpoint.chunkResponses.length,
          httpAttempts: endpoint.attempts
        },
        transcript: {
          segmentCount: build.segments.length,
          first: build.segments[0]
            ? { start: build.segments[0].start, end: build.segments[0].end }
            : null,
          last: build.segments[build.segments.length - 1]
            ? {
                start: build.segments[build.segments.length - 1]!.start,
                end: build.segments[build.segments.length - 1]!.end
              }
            : null
        },
        ui: {
          totalFrames: snapshot.totalFrames,
          renderedFrames: snapshot.frames.length,
          totalTranscripts: snapshot.totalTranscripts,
          renderedTranscripts: snapshot.transcripts.length
        },
        mcp: {
          pages,
          limit: 3,
          total: collected.length,
          indices: collected.map((segment) => segment.index),
          firstStart: collected[0]?.start ?? null,
          lastEnd: collected[collected.length - 1]?.end ?? null
        },
        coverage: build.manifest.coverage.transcript
      });
    } finally {
      await endpoint.close();
      resetOpenAiResponseFormatCache();
      vpmStore.close();
      await closeFixture(fixture);
    }
  }, 60_000);

  it('samples more frames from a high-change 22-minute video than a static one while capping resources', async () => {
    const highDir = path.join(tmpRoot, 'density-high');
    const lowDir = path.join(tmpRoot, 'density-low');
    fs.mkdirSync(highDir, { recursive: true });
    fs.mkdirSync(lowDir, { recursive: true });
    const high = await extractFrames(highChange22mPath, {
      frameMode: 'scene',
      intervalSeconds: 10,
      durationSeconds: 1320,
      workDir: highDir
    });
    const low = await extractFrames(static22mPath, {
      frameMode: 'scene',
      intervalSeconds: 10,
      durationSeconds: 1320,
      workDir: lowDir
    });
    expect(high.length).toBeGreaterThan(40);
    expect(high.length).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
    expect(low.length).toBeLessThan(high.length);
    expect(low.length).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
    expect(high[0]?.t ?? 99).toBeLessThan(1.5);
    expect(high[high.length - 1]?.t ?? 0).toBeGreaterThan(1315);
    expect(low[0]?.t ?? 99).toBeLessThan(1.5);
    expect(low[low.length - 1]?.t ?? 0).toBeGreaterThan(1315);
    const sampling = planLocalFrameSampling(1320, 10, 'scene');
    expect(sampling.budget).toBe(MAX_SAMPLE_FRAMES);
    expect(sampling.tailStartSeconds).toBe(1318);
    writeEvidence('issue10-density-22m.json', {
      disclosure:
        'Real ffmpeg scene-mode extraction on synthetic 22-minute videos; ASR was not involved in this density check.',
      highChange: {
        count: high.length,
        first: high[0]?.t ?? null,
        last: high[high.length - 1]?.t ?? null
      },
      static: {
        count: low.length,
        first: low[0]?.t ?? null,
        last: low[low.length - 1]?.t ?? null
      },
      budget: sampling.budget,
      minGapSeconds: sampling.minGapSeconds,
      tailStartSeconds: sampling.tailStartSeconds
    });
  }, 60_000);

  it('marks a failed 22-minute chunk as a real transcript gap and fills it on offline retry', async () => {
    resetOpenAiResponseFormatCache();
    const endpoint = await startCompatibleEndpoint({
      responseFormat: 'text',
      failChunkIndexOnce: 1,
      // Use non-bisecting 422 (Issue #34 auto-bisects HTTP 5xx chunks) to verify
      // deterministic gap tracking and offline retry fill-in.
      failChunkStatus: 422
    });
    const fixture = createFixture('partial-retry');
    useCompatibleEndpoint(fixture, endpoint);
    try {
      const sourceUrl = pathToFileURL(highChange22mPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: '22 分钟部分失败',
        subject: '测试',
        course: COURSE,
        lesson: '部分失败',
        sourceUrl,
        localPath: highChange22mPath,
        day: DAY,
        asrMode: 'realtime',
        asrProvider: 'openai-api'
      });
      await runLocalVideoSplit({
        ctx: fixture.ctx,
        task,
        filePath: highChange22mPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '',
        course: COURSE,
        lesson: '部分失败',
        frameMode: 'hybrid',
        intervalSeconds: 12,
        runAsr: true,
        asrMode: 'realtime',
        asrProvider: 'openai-api',
        captureAudio: true
      });
      const partialTask = fixture.tasks.getTask(task.id)!;
      expect(partialTask.status).toBe('ready_for_agent');
      expect(partialTask.frameCount).toBeGreaterThan(40);
      const chunkCount = partialTask.audioChunkCount;
      expect(chunkCount).toBeGreaterThanOrEqual(22);
      expect(partialTask.failedAudioChunks).toBe(1);
      expect(partialTask.pendingAudioChunks).toBe(0);
      expect(partialTask.segmentCount).toBe(chunkCount - 1);
      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows).toHaveLength(chunkCount);
      expect(rows.map((row) => row.status)).toEqual(
        Array.from({ length: chunkCount }, (_, index) => (index === 1 ? 'failed' : 'ok'))
      );
      const failedStart = rows[1]!.startSec!;
      const failedEnd = rows[1]!.endSec!;
      expect(endpoint.chunkResponses).toHaveLength(chunkCount - 1);
      expect(endpoint.attempts).toHaveLength(chunkCount + 4);
      expect(endpoint.attempts.filter((attempt) => attempt.status === 422)).toHaveLength(1);
      expect(endpoint.attempts[0]).toMatchObject({ format: 'verbose_json', status: 501 });
      expect(endpoint.attempts[1]).toMatchObject({ format: 'json', status: 501 });
      expect(endpoint.attempts[2]).toMatchObject({ format: 'text', status: 200 });
      const initialHttpAttempts = endpoint.attempts.length;
      const initialChunkResponses = endpoint.chunkResponses.length;

      const partialPack = buildPacks(fixture.store.listAllWithMeta())[0]!;
      expect(partialPack.manifest.coverage.transcript.full).toBe(false);
      expect(partialPack.manifest.coverage.transcript.covered_ranges).toEqual([
        [0, failedStart],
        [failedEnd, 1320]
      ]);
      expect(partialPack.manifest.coverage.transcript.missing_ranges).toEqual([
        [failedStart, failedEnd]
      ]);
      expect(partialPack.manifest.state).toBe('partial');
      expect(partialPack.transcript_status).toBe('partial');
      expect(
        partialPack.manifest.limitations.some((line) => line.includes('部分分段转写失败或为空'))
      ).toBe(true);
      const snapshot = inspectTaskMaterials(
        {
          store: fixture.store,
          tasks: fixture.tasks,
          resolveAssetUrl: (rel) => `studydesk-asset://store/${rel}`,
          fileExists: (absPath) => fs.existsSync(absPath)
        },
        task.id
      );
      expect(snapshot.failedAudioChunks).toBe(1);
      expect(snapshot.summary.needsAsrAction).toBe(true);

      const retried = await fixture.service.runOfflineAsr(task.id);
      expect(retried.ok).toBe(true);
      const retriedTask = fixture.tasks.getTask(task.id)!;
      expect(retriedTask.audioChunkCount).toBe(chunkCount);
      expect(retriedTask.failedAudioChunks).toBe(0);
      expect(retriedTask.pendingAudioChunks).toBe(0);
      expect(retriedTask.segmentCount).toBe(chunkCount);
      expect(endpoint.chunkResponses).toHaveLength(chunkCount);
      expect(endpoint.attempts).toHaveLength(chunkCount + 5);
      const audioCards = fixture.store.listDay(DAY).filter((card) => Boolean(card.audio));
      expect(audioCards.length).toBeGreaterThan(1);
      const transcript = audioCards
        .flatMap((card) => fixture.store.readCardWithMeta(card.id)?.transcript ?? [])
        .sort((a, b) => a.time - b.time);
      expect(transcript.map((segment) => segment.time)).toEqual(rows.map((row) => row.startSec!));
      expect(transcript[1]?.text).toContain('第2个音频块整段转写');
      const fullPack = buildPacks(fixture.store.listAllWithMeta())[0]!;
      expect(fullPack.manifest.coverage.transcript.full).toBe(true);
      expect(fullPack.manifest.coverage.transcript.covered_ranges).toEqual([[0, 1320]]);
      expect(fullPack.manifest.coverage.transcript.missing_ranges).toEqual([]);
      expect(fullPack.manifest.state).toBe('ready');
      expect(fullPack.transcript_status).toBe('complete');
      const mergedSidecarRanges: Array<[number, number]> = [];
      for (const card of audioCards) {
        const sidecar = JSON.parse(
          fs.readFileSync(`${fixture.store.resolveAsset(card.audio ?? '')}.meta.json`, 'utf8')
        ) as { transcriptCoverageRanges: Array<[number, number]>; failedTranscriptChunks: number };
        expect(sidecar.failedTranscriptChunks).toBe(0);
        mergedSidecarRanges.push(...sidecar.transcriptCoverageRanges);
      }
      mergedSidecarRanges.sort((a, b) => a[0] - b[0]);
      const coalesced: Array<[number, number]> = [];
      for (const [start, end] of mergedSidecarRanges) {
        const last = coalesced[coalesced.length - 1];
        if (last && start <= last[1] + 0.001) last[1] = Math.max(last[1], end);
        else coalesced.push([start, end]);
      }
      expect(coalesced).toEqual([[0, 1320]]);
      writeEvidence('issue10-text-partial-retry-22m.json', {
        disclosure:
          'Synthetic 22-minute high-change video processed by real ffprobe/ffmpeg; ASR uses a local HTTP OpenAI-compatible simulated endpoint returning plain text (not real speech recognition).',
        audio: {
          chunkCount: retriedTask.audioChunkCount,
          initialChunkRequests: rows.length,
          initialSuccessfulChunkResponses: initialChunkResponses,
          initialHttpAttempts,
          retryChunkRequests: 1,
          finalSuccessfulChunkResponses: endpoint.chunkResponses.length,
          finalHttpAttempts: endpoint.attempts.length
        },
        transcript: {
          initialSegmentCount: partialTask.segmentCount,
          finalSegmentCount: retriedTask.segmentCount,
          initialTimes: partialPack.segments.map((segment) => segment.start),
          finalTimes: transcript.map((segment) => segment.time)
        },
        coverage: {
          initial: partialPack.manifest.coverage.transcript,
          final: fullPack.manifest.coverage.transcript
        },
        ui: {
          initialFailedAudioChunks: snapshot.failedAudioChunks,
          initialNeedsAsrAction: snapshot.summary.needsAsrAction
        }
      });
    } finally {
      await endpoint.close();
      resetOpenAiResponseFormatCache();
      await closeFixture(fixture);
    }
  }, 60_000);

  it('keeps short-video, tail-chunk and corrupt-input regressions honest', async () => {
    expect(planAudioChunks(1320, { maxSeconds: 600 })).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 600 },
      { index: 1, startSeconds: 600, endSeconds: 1200 },
      { index: 2, startSeconds: 1200, endSeconds: 1320 }
    ]);
    expect(planAudioChunks(1320, { maxSeconds: 900 })).toEqual([
      { index: 0, startSeconds: 0, endSeconds: 900 },
      { index: 1, startSeconds: 900, endSeconds: 1320 }
    ]);
    const wholeChunk = normalizeChunkTranscriptSegments(
      [{ time: 0, text: '整块文本。', timeEstimated: true }],
      { chunkStartSec: 600, chunkEndSec: 1200 }
    );
    expect(wholeChunk).toEqual([
      {
        time: 600,
        text: '整块文本。',
        timeEstimated: true
      }
    ]);
    const timed = normalizeChunkTranscriptSegments(
      [
        { time: 0, text: '真实起点' },
        { time: 12.5, text: '真实第二句', timeEstimated: false }
      ],
      { chunkStartSec: 600, chunkEndSec: 720 }
    );
    expect(timed.map((segment) => segment.time)).toEqual([600, 612.5]);

    const shortDir = path.join(tmpRoot, 'short-frames');
    fs.mkdirSync(shortDir, { recursive: true });
    const frames = await extractFrames(shortVideoPath, {
      frameMode: 'hybrid',
      intervalSeconds: 1,
      durationSeconds: 3,
      workDir: shortDir
    });
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.length).toBeLessThanOrEqual(MAX_SAMPLE_FRAMES);
    expect(frames[0]?.t ?? 99).toBeLessThan(1);
    expect(frames[frames.length - 1]?.t ?? 0).toBeGreaterThan(2);

    const corruptPath = path.join(tmpRoot, 'corrupt.mp4');
    fs.writeFileSync(corruptPath, 'not a media file');
    await expect(probeVideo(corruptPath)).rejects.toThrow();
  }, 60_000);
});
