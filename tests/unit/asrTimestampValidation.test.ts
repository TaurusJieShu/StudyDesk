import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { packIdFor } from '../../src/entities/vpm/pack';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  mergeChunkTranscripts,
  transcribeWavChunked,
  writeLocalVideoCoverageSidecar
} from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  OpenAiApiTranscriber,
  parseOpenAiTranscriptionBody,
  resetOpenAiResponseFormatCache
} from '../../src/main/transcriber';

const DAY = '2026-12-27';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetOpenAiResponseFormatCache();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sd-ts-validation-${label}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeToneWav(dir: string, seconds: number, name = 'tone.wav'): string {
  const file = path.join(dir, name);
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=16000:duration=${seconds}`,
      file
    ],
    { timeout: 12_000 }
  );
  return file;
}

async function startLoopbackAsr(handler: (body: string) => unknown): Promise<{
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const format = /name="response_format"\r\n\r\n([^\r\n]+)/.exec(raw)?.[1]?.trim() ?? '';
      requests.push(format);
      if (req.url !== '/v1/audio/transcriptions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const payload = handler(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

describe('defect 6: explicit invalid ASR timestamps never estimate or fake silence', () => {
  it.each([
    ['string literal', { start: 'invalid-time', text: 'bad string' }],
    ['object value', { start: { seconds: 0.1 }, text: 'bad object' }],
    ['array value', { start: [0], text: 'bad array' }],
    ['null value', { start: null, text: 'bad null' }],
    ['boolean value', { start: true, text: 'bad boolean' }],
    ['empty string', { start: '   ', text: 'empty string' }],
    ['non-finite string', { start: 'Infinity', text: 'inf string' }],
    ['hex string', { start: '0x10', text: 'hex string' }],
    ['unit-suffixed string', { start: '2.5s', text: 'unit suffix' }],
    ['malformed end string', { start: 0, end: 'bad-end', text: 'bad end' }],
    ['malformed end object', { start: 0, end: { ms: 100 }, text: 'bad end object' }],
    ['inverted end', { start: 2, end: 1, text: 'inverted end' }],
    ['non-finite numeric start', { start: 'NaN', text: 'nan string' }]
  ])('rejects non-empty segment with %s', async (_label, segment) => {
    const dir = tempDir('single');
    const wav = makeToneWav(dir, 0.25);
    const endpoint = await startLoopbackAsr(() => ({ segments: [segment] }));
    const asr = new OpenAiApiTranscriber(() => ({
      baseUrl: endpoint.baseUrl,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));
    const native = await asr.transcribe(wav);
    expect(native.ok).toBe(false);
    expect(native.silent).not.toBe(true);
    expect(native.segments).toBeUndefined();

    const outcome = await transcribeWavChunked(
      { transcriber: asr } as unknown as PluginKernelContext,
      wav,
      { provider: 'openai-api', maxChunkSeconds: 120, course: 'Synthetic' }
    );
    expect(outcome.failedChunks).toBe(1);
    expect(outcome.chunks[0]).toMatchObject({ status: 'failed', segments: [] });
    expect(outcome.segments).toEqual([]);
  });

  it('keeps finite negative offsets at provider level for bounds filtering and fails the chunk', async () => {
    const dir = tempDir('negative-number');
    const wav = makeToneWav(dir, 0.25);
    const endpoint = await startLoopbackAsr(() => ({
      segments: [{ start: -1, text: 'negative' }]
    }));
    const asr = new OpenAiApiTranscriber(() => ({
      baseUrl: endpoint.baseUrl,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));
    const native = await asr.transcribe(wav);
    expect(native).toMatchObject({ ok: true });
    expect(native.silent).not.toBe(true);
    const outcome = await transcribeWavChunked(
      { transcriber: asr } as unknown as PluginKernelContext,
      wav,
      { provider: 'openai-api', maxChunkSeconds: 120, course: 'Synthetic' }
    );
    expect(outcome.failedChunks).toBe(1);
    expect(outcome.segments).toEqual([]);
  });

  it.each([
    [
      'malformed non-empty segment list with empty text',
      { segments: [{ start: 'invalid-time', text: '' }] }
    ],
    ['object start on empty text', { segments: [{ start: { seconds: 0.1 }, text: '' }] }],
    ['null start on empty text', { segments: [{ start: null, text: '' }] }],
    ['out-of-window start on empty text', { segments: [{ start: -1, text: '' }] }],
    [
      'non-object entry in non-empty segment list',
      { segments: [null, { text: 'valid', start: 0 }] }
    ],
    [
      'mixed valid and invalid starts',
      {
        segments: [
          { start: 0, text: 'ok' },
          { start: {}, text: 'bad' }
        ]
      }
    ],
    ['non-array segments object', { segments: { start: 0 }, text: 'fallback' }]
  ])('never turns %s into silent success', async (_label, body) => {
    const dir = tempDir('silent');
    const wav = makeToneWav(dir, 0.25);
    const endpoint = await startLoopbackAsr(() => body);
    const asr = new OpenAiApiTranscriber(() => ({
      baseUrl: endpoint.baseUrl,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));
    const native = await asr.transcribe(wav);
    expect(native.ok).toBe(false);
    expect(native.silent).not.toBe(true);
    expect(native.segments).toBeUndefined();
  });

  it('keeps compatible plain text, omitted timestamps, numeric strings, and legal empty segments', () => {
    const plain = parseOpenAiTranscriptionBody({ text: '纯文本兼容行' });
    expect(plain?.segments[0]).toMatchObject({
      time: 0,
      text: '纯文本兼容行',
      timeEstimated: true
    });

    const omitted = parseOpenAiTranscriptionBody({
      segments: [{ text: '没有 start 字段' }, { timestamp: 4, text: '其他字段不算 start' }]
    });
    expect(omitted?.segments.every((segment) => segment.timeEstimated === true)).toBe(true);

    const numericString = parseOpenAiTranscriptionBody({
      segments: [
        { start: '2.5', text: '数字字符串' },
        { start: 0.25, text: '浮点' }
      ]
    });
    expect(numericString?.timingUnknown).toBe(false);
    expect(numericString?.segments.map((segment) => segment.time)).toEqual([0.25, 2.5]);

    expect(parseOpenAiTranscriptionBody({ segments: [] })).toBeNull();
    expect(parseOpenAiTranscriptionBody({ segments: [{ start: 0.1, text: '' }] })).toBeNull();
    expect(
      parseOpenAiTranscriptionBody({ segments: [{ start: -1, text: 'negative' }] })
    ).not.toBeNull();
  });

  it('treats legal empty segments as silence but never estimated negative offsets', async () => {
    const dir = tempDir('legal-empty');
    const wav = makeToneWav(dir, 0.25);
    for (const body of [
      { segments: [] },
      { text: '' },
      { text: '  ', segments: [{ start: 0.1, text: '' }] }
    ]) {
      const endpoint = await startLoopbackAsr(() => body);
      const asr = new OpenAiApiTranscriber(() => ({
        baseUrl: endpoint.baseUrl,
        apiKey: '',
        model: 'synthetic',
        language: 'zh'
      }));
      const native = await asr.transcribe(wav);
      expect(native).toMatchObject({ ok: true, silent: true, segments: [] });
      const outcome = await transcribeWavChunked(
        { transcriber: asr } as unknown as PluginKernelContext,
        wav,
        { provider: 'openai-api', maxChunkSeconds: 120 }
      );
      expect(outcome.failedChunks).toBe(0);
      expect(outcome.chunks[0]).toMatchObject({ status: 'ok', segments: [] });
      await endpoint.close();
    }
  });

  it('leaves retryable gaps in SQLite, VPM and coverage sidecar and heals on retry (initial path)', async () => {
    const root = tempDir('sqlite-vpm');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
    const asr = new OpenAiApiTranscriber(() => {
      throw new Error('unused');
    });
    let endpointMode: 'invalid' | 'valid' = 'invalid';
    const endpoint = await startLoopbackAsr(() =>
      endpointMode === 'invalid'
        ? { segments: [{ start: 'invalid-time', text: '不应估算的正文' }] }
        : { segments: [{ start: 0.05, text: '重试后正常正文' }] }
    );
    const liveAsr = new OpenAiApiTranscriber(() => ({
      baseUrl: endpoint.baseUrl,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));
    const ctx = {
      userDataDir: root,
      vaultRoot: path.join(root, 'vault'),
      store,
      tasks,
      annotations,
      transcriber: liveAsr,
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:47821',
      log: () => undefined,
      safeRun: async (_id: string, _label: string, fn: () => Promise<void>) => fn()
    } as unknown as PluginKernelContext;

    const service = new VideoDistillServiceImpl({ getDefaultAsrProvider: () => 'openai-api' });
    service.setContext(ctx);
    cleanups.push(async () => {
      await service.dispose().catch(() => undefined);
      vpmStore.close();
      tasks.close();
      annotations.close();
      store.close();
    });

    const wav = makeToneWav(root, 0.25);
    const outcome = await transcribeWavChunked(ctx, wav, {
      provider: 'openai-api',
      maxChunkSeconds: 120,
      course: '时间校验课'
    });
    expect(outcome.failedChunks).toBe(1);
    expect(mergeChunkTranscripts(outcome.chunks)).toEqual([]);

    const packId = packIdFor(DAY, '时间校验课', 'https://example.invalid/ts-lesson');
    const task = tasks.createTask({
      kind: 'local_video',
      status: 'ready_for_agent',
      title: '时间校验',
      subject: '测试',
      course: '时间校验课',
      lesson: '时间校验',
      sourceUrl: 'https://example.invalid/ts-lesson',
      packId,
      day: DAY
    });
    const wavRel = store.writeAudio(DAY, `${task.id}-full`, fs.readFileSync(wav), 'wav');
    const cardId = 'card-ts-gap';
    store.saveCard({
      id: cardId,
      day: DAY,
      created: `${DAY}T10:00:00+08:00`,
      taskId: task.id,
      source: 'webview',
      course: '时间校验课',
      courseUrl: 'https://example.invalid/ts-lesson',
      anchorSeconds: 0,
      width: 16,
      height: 16,
      durationSeconds: 0.25,
      audio: wavRel,
      audioWindowStart: 0,
      audioDurationSeconds: 0.25,
      transcript: [],
      transcriptSource: outcome.source,
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      )
    });
    store.setTranscriptStatus?.(
      DAY,
      cardId,
      outcome.failedChunks > 0 ? 'failed' : 'ok',
      outcome.errors[0] ?? null
    );
    tasks.recordAudioChunk({
      taskId: task.id,
      cardId,
      chunkIndex: 0,
      chunkSeq: 0,
      audioRelPath: wavRel,
      startSec: 0,
      endSec: 0.25,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: outcome.chunks[0]!.status,
      segments: outcome.chunks[0]!.segments,
      error: outcome.chunks[0]!.error,
      source: 'local-video-split'
    });
    writeLocalVideoCoverageSidecar(store.resolveAsset(wavRel), {
      taskId: task.id,
      cardId,
      durationSeconds: 0.25,
      coverageRanges: [],
      chunkCount: 1,
      failedChunks: 1,
      pendingChunks: 0
    });

    const vpm = new VpmService({
      store: Object.assign(store, {
        listAudioChunksForTask: (id: string) => tasks.listAudioChunks(id)
      }),
      vpmStore,
      imageProcessor: nodeImageProcessor,
      baseUrl: () => 'http://127.0.0.1:47821',
      exportRoot: path.join(root, 'exports')
    });
    const manifest = vpm.getManifest(packId) as {
      state: string;
      coverage: { transcript: { full: boolean; missing_ranges: Array<[number, number]> } };
    };
    expect(manifest.coverage.transcript.full).toBe(false);
    expect(manifest.coverage.transcript.missing_ranges).toEqual([[0, 0.25]]);
    expect(vpm.getTranscript({ pack: packId }).segments).toEqual([]);
    expect(tasks.listAudioChunks(task.id)[0]).toMatchObject({ status: 'failed', segments: [] });
    expect(store.readCardWithMeta(cardId)?.transcript).toEqual([]);
    expect(store.readCardWithMeta(cardId)?.transcriptStatus).toBe('failed');

    // Offline retry on the same failed row via VideoDistillServiceImpl.runOfflineAsr.
    endpointMode = 'valid';
    const retryResult = await service.runOfflineAsr(task.id);
    expect(retryResult.ok, retryResult.error).toBe(true);
    expect(tasks.listAudioChunks(task.id)[0]).toMatchObject({ status: 'ok' });
    expect(store.readCardWithMeta(cardId)?.transcript.map((s) => s.text)).toEqual([
      '重试后正常正文'
    ]);
    expect(vpm.getTranscript({ pack: packId }).segments).toHaveLength(1);
    expect(asr.name).toBe('openai-api');
  });

  it('keeps non-local-video initial capture and offline retry consistent for invalid vs omitted timestamps', async () => {
    const root = tempDir('extension-audio');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    let endpointMode: 'invalid' | 'missing' = 'invalid';
    const endpoint = await startLoopbackAsr(() =>
      endpointMode === 'invalid'
        ? { segments: [{ start: { seconds: 0.1 }, text: '扩展分片非法时间' }] }
        : { segments: [{ text: '扩展分片省略起点' }] }
    );
    const liveAsr = new OpenAiApiTranscriber(() => ({
      baseUrl: endpoint.baseUrl,
      apiKey: '',
      model: 'synthetic',
      language: 'zh'
    }));
    const ctx = {
      userDataDir: root,
      vaultRoot: path.join(root, 'vault'),
      store,
      tasks,
      annotations,
      transcriber: liveAsr,
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:47821',
      log: () => undefined,
      safeRun: async (_id: string, _label: string, fn: () => Promise<void>) => fn()
    } as unknown as PluginKernelContext;
    const service = new VideoDistillServiceImpl({ getDefaultAsrProvider: () => 'openai-api' });
    service.setContext(ctx);
    cleanups.push(async () => {
      await service.dispose().catch(() => undefined);
      tasks.close();
      annotations.close();
      store.close();
    });

    const packId = packIdFor(DAY, 'Web 课', 'https://example.invalid/web-ts');
    const task = tasks.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Web 课',
      subject: '测试',
      course: 'Web 课',
      lesson: 'Web 课',
      sourceUrl: 'https://example.invalid/web-ts',
      packId,
      day: DAY
    });
    const wavPath = makeToneWav(root, 2.0, 'ext-chunk.wav');
    const wavRel = store.writeAudio(DAY, `${task.id}-ext-000`, fs.readFileSync(wavPath), 'wav');
    const cardId = 'card-web-ts';
    store.saveCard({
      id: cardId,
      day: DAY,
      created: `${DAY}T10:00:00+08:00`,
      taskId: task.id,
      source: 'webview',
      track: 'distill',
      course: 'Web 课',
      courseUrl: 'https://example.invalid/web-ts',
      anchorSeconds: 0,
      width: 16,
      height: 16,
      durationSeconds: 2,
      audio: wavRel,
      audioWindowStart: 0,
      audioDurationSeconds: 2,
      transcript: [],
      png: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      )
    });
    // Mimic realtime capture enqueue -> direct ctx.transcriber.transcribe (service.ts non-split path).
    tasks.recordAudioChunk({
      taskId: task.id,
      cardId,
      chunkIndex: 0,
      chunkSeq: 0,
      audioRelPath: wavRel,
      startSec: 0,
      endSec: 2,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: 'pending',
      segments: [],
      source: 'extension-audio'
    });
    const initialNative = await liveAsr.transcribe(store.resolveAsset(wavRel), {
      provider: 'openai-api',
      course: 'Web 课'
    });
    expect(initialNative.ok).toBe(false);
    if (!initialNative.ok) {
      store.setTranscriptStatus?.(DAY, cardId, 'failed', initialNative.error);
      tasks.updateAudioChunk(tasks.listAudioChunks(task.id)[0]!.id, {
        status: 'failed',
        error: initialNative.error,
        asrProvider: 'openai-api'
      });
    }
    expect(store.readCardWithMeta(cardId)?.transcriptStatus).toBe('failed');

    // Offline retry with still-invalid payload keeps failed gap.
    tasks.updateTask({ id: task.id, status: 'ready_for_agent' });
    const retryInvalid = await service.runOfflineAsr(task.id);
    expect(retryInvalid.succeededChunks ?? 0).toBe(0);
    expect(tasks.listAudioChunks(task.id)[0]).toMatchObject({ status: 'failed', segments: [] });
    expect(store.readCardWithMeta(cardId)?.transcriptStatus).toBe('failed');

    // Offline retry with omitted timestamps succeeds with timeEstimated=true.
    endpointMode = 'missing';
    const retryMissing = await service.runOfflineAsr(task.id);
    expect(retryMissing.ok, retryMissing.error).toBe(true);
    expect(tasks.listAudioChunks(task.id)[0]).toMatchObject({ status: 'ok' });
    const cardAfter = store.readCardWithMeta(cardId);
    expect(cardAfter?.transcript).toHaveLength(1);
    expect(cardAfter?.transcript[0]).toMatchObject({
      text: '扩展分片省略起点',
      timeEstimated: true
    });
    expect(cardAfter?.transcriptStatus).toBe('ok');
  });
});
