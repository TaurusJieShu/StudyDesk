import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { buildSessionMaterial } from '../../src/entities/store/sessionMaterial';
import { renderTranscriptMarkdown } from '../../src/entities/store/exportPack';
import { StudyStore, type CardWithMeta } from '../../src/entities/store/studyStore';
import {
  buildPack,
  mapCardTranscriptTimes,
  resolveTranscriptTimeFrame,
  stableSegmentIdFor
} from '../../src/entities/vpm/pack';
import {
  createReceiver,
  MAX_BODY_BYTES,
  MAX_CONCURRENT_CAPTURE_BYTES,
  type DecodedCapture,
  type ReceiverHandle
} from '../../src/main/receiver';
import { createPdfPptPlugin } from '../../src/plugins/pdf-ppt';
import { DocumentRenderer, RenderPool } from '../../src/plugins/pdf-ppt/renderer';
import { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import type { DocumentRecord } from '../../src/shared/pdfPpt';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  MAX_SEGMENT_BYTES,
  RecordingSegmentPlanner,
  segmentOperationId
} from '../../extension/offscreen.js';

const DAY = '2026-12-25';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'local-unit-test-token-v071';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      /* best effort */
    }
  }
});

function makeCard(
  overrides: Partial<CardWithMeta> & { id: string; anchorSeconds: number }
): CardWithMeta {
  const anchor = Math.max(0, Math.floor(overrides.anchorSeconds));
  return {
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: 'v0.7.1 回归课程',
    courseUrl: 'https://example.test/v071/course',
    anchor: `${Math.floor(anchor / 60)}:${String(anchor % 60).padStart(2, '0')}`,
    anchorSeconds: anchor,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 320,
    height: 180,
    note: '',
    durationSeconds: 300,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: null,
    ...overrides
  };
}

function fakeMaterialStore(root: string, cards: CardWithMeta[]): StudyStore {
  const byId = new Map(cards.map((card) => [card.id, card]));
  return {
    listDay: () => cards,
    readCardWithMeta: (id: string) => byId.get(id) ?? null,
    resolveAsset: (relative: string) => path.join(root, relative),
    getLessonNote: () => null
  } as unknown as StudyStore;
}

function extractContentFunction(name: string): (...args: unknown[]) => unknown {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'extension/content.js'), 'utf8');
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`content.js is missing ${name}`);
  let depth = 0;
  let inString: string | null = null;
  let inLineComment = false;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (inLineComment) {
      if (char === '\n') inLineComment = false;
      continue;
    }
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === inString) inString = null;
      continue;
    }
    if (char === '/' && next === '/') {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      inString = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        const fnSource = source.slice(start, index + 1);
        return new Function(`return (${fnSource});`)() as (...args: unknown[]) => unknown;
      }
    }
  }
  throw new Error(`unterminated ${name}`);
}

function makeMinimalRawPdf(): Buffer {
  const pageOne = 'BT /F1 20 Tf 72 720 Td (V071 Page 1) Tj ET';
  const pageTwo = 'BT /F1 20 Tf 72 720 Td (V071 Page 2) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    `<< /Length ${Buffer.byteLength(pageOne, 'latin1')} >>\nstream\n${pageOne}\nendstream`,
    `<< /Length ${Buffer.byteLength(pageTwo, 'latin1')} >>\nstream\n${pageTwo}\nendstream`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function createPdfFile(filePath: string, pages: Array<{ top: string }>): void {
  const script = [
    'import sys, json, fitz',
    'out_path = sys.argv[1]',
    'pages = json.loads(sys.argv[2])',
    'doc = fitz.open()',
    'for item in pages:',
    '    page = doc.new_page(width=595, height=842)',
    '    page.insert_textbox(fitz.Rect(60, 60, 535, 240), item.get("top", ""), fontsize=14, fontname="china-s")',
    'doc.save(out_path)',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, filePath, JSON.stringify(pages)], {
    encoding: 'utf8',
    timeout: 20_000
  });
  if (result.error || result.status !== 0 || !fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, makeMinimalRawPdf());
  }
}

interface PdfPluginFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  plugin: ReturnType<typeof createPdfPptPlugin>;
}

function setupPdfFixture(name: string): PdfPluginFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-v071-pdf-${name}-`));
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'unit-stub',
    detail: 'unit-stub',
    transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub', detail: 'unit-stub' })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events: new EventBus(),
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
  };
  const plugin = createPdfPptPlugin();
  plugin.init(ctx);
  cleanups.push(() => {
    plugin.dispose();
    tasks.close();
    annotations.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, vaultRoot, store, tasks, annotations, plugin };
}

describe('v0.7.1 R4/M14 shared transcriptTimeBase mapping (VPM ↔ Markdown)', () => {
  it('maps window_relative, course_absolute and legacy absolute seconds to the same 125s without double offset', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v071-timebase-'));
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = {
      id: 'card-timebase',
      anchorSeconds: 125,
      durationSeconds: 300,
      audioWindowStart: 120,
      audioDurationSeconds: 30,
      transcriptSource: 'whisper-cli · test'
    };
    const cases: Array<{ label: string; card: CardWithMeta; expectedTimebase: string }> = [
      {
        label: 'window_relative',
        card: makeCard({
          ...base,
          transcriptTimeBase: 'window_relative',
          transcript: [{ time: 5, text: '第五秒' }]
        }),
        expectedTimebase: 'audio_window_offset'
      },
      {
        label: 'course_absolute',
        card: makeCard({
          ...base,
          transcriptTimeBase: 'course_absolute',
          transcript: [{ time: 125, text: '第五秒' }]
        }),
        expectedTimebase: 'course_absolute'
      },
      {
        label: 'legacy absolute (no transcriptTimeBase)',
        card: makeCard({ ...base, transcript: [{ time: 125, text: '第五秒' }] }),
        expectedTimebase: 'legacy_absolute'
      },
      {
        label: 'legacy relative (no transcriptTimeBase)',
        card: makeCard({ ...base, transcript: [{ time: 5, text: '第五秒' }] }),
        expectedTimebase: 'audio_window_offset'
      }
    ];
    for (const entry of cases) {
      const pack = buildPack([entry.card]);
      const segment = pack.segments.find((item) => item.text === '第五秒')!;
      expect(segment.start, entry.label).toBe(125);
      expect(segment.end, entry.label).toBeGreaterThan(segment.start);
      expect(segment.timebase, entry.label).toBe(entry.expectedTimebase);

      const material = buildSessionMaterial({
        store: fakeMaterialStore(root, [entry.card]),
        vaultRoot,
        day: DAY,
        subject: '测试',
        course: entry.card.course,
        lesson: '第一讲',
        courseUrl: entry.card.courseUrl
      });
      const materialCard = material.cards[0]!;
      expect(materialCard.transcript[0]!.time, entry.label).toBe(125);
      expect(materialCard.transcript[0]!.time, entry.label).toBe(segment.start);
      expect(materialCard.timebase, entry.label).toBe(entry.expectedTimebase);
      expect(renderTranscriptMarkdown(material), entry.label).toContain('- [2:05] 第五秒');
      expect(mapCardTranscriptTimes(entry.card).segments[0]!.time, entry.label).toBe(125);
    }
    expect(resolveTranscriptTimeFrame(cases[1]!.card).absolute).toBe(true);
    expect(resolveTranscriptTimeFrame(cases[0]!.card).absolute).toBe(false);
  });
});

describe('v0.7.1 E03/E07/D11 extension helpers, payload fields and syntax', () => {
  it('builds continuous rateSegments across 2x playback, pause and seek', () => {
    const builder = extractContentFunction('buildRateSegmentsFromSamples') as (
      samples: unknown[]
    ) => Array<Record<string, unknown>>;
    const segments = builder([
      { wallMs: 0, videoTime: 120, playbackRate: 2, paused: false },
      { wallMs: 10000, videoTime: 140, playbackRate: 2, paused: false },
      { wallMs: 12000, videoTime: 144, playbackRate: 2, paused: true },
      { wallMs: 17000, videoTime: 144, playbackRate: 2, paused: false },
      { wallMs: 22000, videoTime: 154, playbackRate: 2, paused: false },
      { wallMs: 22000, videoTime: 300, playbackRate: 2, paused: false },
      { wallMs: 27000, videoTime: 310, playbackRate: 2, paused: false },
      { wallMs: 32000, videoTime: 320, playbackRate: 2, paused: false }
    ]);
    expect(segments).toEqual([
      {
        videoStart: 120,
        videoEnd: 144,
        wallStartMs: 0,
        wallEndMs: 12000,
        playbackRate: 2,
        paused: false
      },
      {
        videoStart: 144,
        videoEnd: 144,
        wallStartMs: 12000,
        wallEndMs: 17000,
        playbackRate: 2,
        paused: true
      },
      {
        videoStart: 144,
        videoEnd: 154,
        wallStartMs: 17000,
        wallEndMs: 22000,
        playbackRate: 2,
        paused: false
      },
      {
        videoStart: 300,
        videoEnd: 320,
        wallStartMs: 22000,
        wallEndMs: 32000,
        playbackRate: 2,
        paused: false
      }
    ]);
  });

  it('emits per-cue captionIntervals bounded by min(nextStart, start + 6)', () => {
    const builder = extractContentFunction('buildCaptionIntervals') as (
      captions: unknown[]
    ) => Array<[number, number]>;
    expect(
      builder([
        { from: 3, text: '片头一句' },
        { from: 43, text: '片尾一句' },
        { from: 50, to: 52, text: '有显式结束' },
        { from: 52.5, text: '紧随其后' }
      ])
    ).toEqual([
      [3, 9],
      [43, 49],
      [50, 52],
      [52.5, 58.5]
    ]);
  });

  it('wires rateSegments/captionIntervals/capturedAt through background, content and offscreen', () => {
    const backgroundSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/background.js'), 'utf8');
    const contentSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/content.js'), 'utf8');
    const offscreenSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/offscreen.js'), 'utf8');
    for (const needle of [
      'SD_CONTENT_RATE_TIMELINE_START',
      'SD_CONTENT_RATE_TIMELINE_STOP',
      'rateSegments',
      'captionIntervals',
      'capturedAt',
      'segmentOperationIdPrefix'
    ]) {
      expect(backgroundSrc).toContain(needle);
    }
    for (const needle of [
      'ratechange',
      "'pause'",
      "'play'",
      "'seeked'",
      'heartbeat',
      'SD_CONTENT_RATE_TIMELINE_START',
      'SD_CONTENT_RATE_TIMELINE_STOP',
      'captionIntervals',
      'capturedAt'
    ]) {
      expect(contentSrc).toContain(needle);
    }
    for (const needle of [
      'MAX_SEGMENT_BYTES',
      'segmentIndex',
      'segmentTotal',
      ':seg-',
      'pendingSegmentUploads',
      'SD_OFFSCREEN_RETRY_PENDING'
    ]) {
      expect(offscreenSrc).toContain(needle);
    }
    for (const file of ['background.js', 'content.js', 'offscreen.js']) {
      const check = spawnSync(
        process.execPath,
        ['--check', path.join(REPO_ROOT, 'extension', file)],
        {
          encoding: 'utf8'
        }
      );
      expect(check.status, `${file}: ${check.stderr}`).toBe(0);
    }
  });
});

describe('v0.7.1 A13 per-segment timeEstimated passthrough', () => {
  it('marks only estimated segments with time_estimated in VPM packs and material exports', () => {
    const card = makeCard({
      id: 'card-a13',
      anchorSeconds: 110,
      audioWindowStart: 100,
      audioDurationSeconds: 20,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 1, text: '实测句' },
        { time: 2, text: '估算句', timeEstimated: true },
        { time: 3, text: '另一实测句' }
      ]
    });
    const pack = buildPack([card]);
    const measured = pack.segments.find((segment) => segment.text === '实测句')!;
    const estimated = pack.segments.find((segment) => segment.text === '估算句')!;
    expect(estimated.time_estimated).toBe(true);
    expect('time_estimated' in measured).toBe(false);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v071-a13-'));
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const material = buildSessionMaterial({
      store: fakeMaterialStore(root, [card]),
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: card.course,
      lesson: '第一讲',
      courseUrl: card.courseUrl
    });
    const segments = material.cards[0]!.transcript;
    expect(segments.find((segment) => segment.text === '估算句')!.timeEstimated).toBe(true);
    expect(segments.find((segment) => segment.text === '实测句')!.timeEstimated).toBeUndefined();
    expect(segments.map((segment) => segment.time)).toEqual([101, 102, 103]);
  });
});

describe('v0.7.1 M03 immutable content-addressed segmentId', () => {
  it('keeps B/C segment_id stable after prepending A and honors persisted segment ids', () => {
    const base = {
      id: 'card-m03',
      anchorSeconds: 10,
      durationSeconds: 120,
      audioWindowStart: 0,
      audioDurationSeconds: 60,
      transcriptSource: 'whisper-cli · test'
    };
    const card = makeCard({
      ...base,
      transcript: [
        { time: 10, text: 'B句' },
        { time: 20, text: 'C句' }
      ]
    });
    const first = buildPack([card]);
    const idB = first.segments.find((segment) => segment.text === 'B句')!.segment_id;
    const idC = first.segments.find((segment) => segment.text === 'C句')!.segment_id;
    expect(idB).toBe(`${card.id}:${stableSegmentIdFor(card.id, 10, 'B句', 0)}`);
    expect(idB).toMatch(/^card-m03:[0-9a-f]{12}$/);
    expect(idB).not.toBe(idC);

    const rebuilt = buildPack([
      { ...card, transcript: [{ time: 0, text: 'A句' }, ...card.transcript] }
    ]);
    expect(rebuilt.segments.map((segment) => segment.text)).toEqual(['A句', 'B句', 'C句']);
    expect(rebuilt.segments.map((segment) => segment.index)).toEqual([0, 1, 2]);
    expect(rebuilt.segments.find((segment) => segment.text === 'B句')!.segment_id).toBe(idB);
    expect(rebuilt.segments.find((segment) => segment.text === 'C句')!.segment_id).toBe(idC);
    const idA = rebuilt.segments.find((segment) => segment.text === 'A句')!.segment_id;
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(idC);

    const repeated = makeCard({
      ...base,
      id: 'card-m03-dup',
      transcript: [
        { time: 5, text: '重复句' },
        { time: 5, text: '重复句' }
      ]
    });
    const dupPack = buildPack([repeated]);
    expect(dupPack.segments).toHaveLength(2);
    expect(dupPack.segments[0]!.segment_id).not.toBe(dupPack.segments[1]!.segment_id);
    const dupIds = dupPack.segments.map((segment) => segment.segment_id);
    const dupShifted = buildPack([
      { ...repeated, transcript: [{ time: 2, text: '前置句' }, ...repeated.transcript] }
    ]);
    expect(
      dupShifted.segments
        .filter((segment) => segment.text === '重复句')
        .map((segment) => segment.segment_id)
    ).toEqual(dupIds);

    const persisted = buildPack([
      makeCard({
        ...base,
        id: 'card-m03-persisted',
        transcript: [{ time: 7, text: '持久化句', segmentId: 'persisted-seg-0001' }]
      })
    ]);
    expect(persisted.segments[0]!.segment_id).toBe('card-m03-persisted:persisted-seg-0001');
  });
});

describe('v0.7.1 M08 persistent receiver idempotency across restarts', () => {
  it('never calls onCapture again when findIdempotentCapture hits after restart (JSON/binary/WS)', async () => {
    const persisted = new Map<string, { cardId: string; anchor: string }>();
    let firstCalls = 0;
    const first = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => {
        firstCalls += 1;
        persisted.set('op-restart-1', { cardId: 'card-persisted-1', anchor: '12:05' });
        persisted.set('op-restart-ws', { cardId: 'card-persisted-ws', anchor: '12:06' });
        persisted.set('op-restart-bin', { cardId: 'card-persisted-bin', anchor: '12:07' });
        return { cardId: 'card-persisted-1', anchor: '12:05' };
      }
    });
    cleanups.push(() => first.close());
    const body = {
      url: 'https://example.test/lesson',
      title: 'lesson',
      t: 12,
      image: PNG_DATA_URL,
      operationId: 'op-restart-1'
    };
    const initial = await fetch(`${first.url}/api/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': first.token },
      body: JSON.stringify(body)
    });
    expect(initial.status).toBe(200);
    expect(firstCalls).toBe(1);
    await first.close();

    let restartCalls = 0;
    let lookups = 0;
    const second = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => {
        restartCalls += 1;
        return { cardId: 'should-not-happen', anchor: '0:00' };
      },
      findIdempotentCapture: (operationId) => {
        lookups += 1;
        const hit = persisted.get(operationId);
        return hit ? { ...hit } : null;
      }
    });
    cleanups.push(() => second.close());
    const headers = { 'content-type': 'application/json', 'x-studydesk-token': second.token };
    const replay = await fetch(`${second.url}/api/capture`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    expect(replay.status).toBe(200);
    const replayJson = (await replay.json()) as Record<string, unknown>;
    expect(replayJson).toMatchObject({
      ok: true,
      cardId: 'card-persisted-1',
      anchor: '12:05',
      duplicate: true,
      idempotent_replay: true
    });
    expect(restartCalls).toBe(0);
    expect(lookups).toBe(1);
    // Cache backfill: repeating the same operationId no longer queries persistence.
    const replayAgain = await fetch(`${second.url}/api/capture`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    const replayAgainJson = (await replayAgain.json()) as { cardId: string; duplicate?: boolean };
    expect(replayAgainJson.cardId).toBe('card-persisted-1');
    expect(replayAgainJson.duplicate).toBe(true);
    expect(lookups).toBe(1);

    // HTTP binary entry also uses the persistent lookup.
    const binaryMeta = encodeURIComponent(
      JSON.stringify({ ...body, operationId: 'op-restart-bin' })
    );
    const binary = await fetch(`${second.url}/api/capture/binary`, {
      method: 'POST',
      headers: {
        'content-type': 'audio/webm',
        'x-studydesk-token': second.token,
        'x-studydesk-meta': binaryMeta
      },
      body: Buffer.from([1, 2, 3])
    });
    expect(binary.status).toBe(200);
    expect(await binary.json()).toMatchObject({
      cardId: 'card-persisted-bin',
      anchor: '12:07',
      duplicate: true
    });
    expect(restartCalls).toBe(0);

    // WebSocket entry too.
    const ws = new WebSocket(`ws://127.0.0.1:${second.port}/api/ws?token=${second.token}`, {
      origin: 'chrome-extension://abcdef'
    });
    let saved: Record<string, unknown> | null = null;
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        if (message.type === 'ready') {
          ws.send(
            JSON.stringify({
              type: 'start',
              mimeType: 'audio/webm',
              meta: { ...body, operationId: 'op-restart-ws', image: PNG_DATA_URL },
              image: PNG_DATA_URL
            })
          );
          ws.send(Buffer.from([1, 2, 3]));
          ws.send(JSON.stringify({ type: 'end' }));
        }
        if (message.type === 'saved') {
          saved = message;
          resolve();
        }
        if (message.type === 'error') reject(new Error(String(message.error)));
      });
    });
    ws.close();
    expect(saved).toMatchObject({
      type: 'saved',
      ok: true,
      cardId: 'card-persisted-ws',
      anchor: '12:06',
      duplicate: true
    });
    expect(restartCalls).toBe(0);
  });
});

describe('v0.7.1 M09 byte-threshold segment rolling and receiver budgets', () => {
  it('rolls a 65 MiB stream into ≤16 MiB segments with per-segment idempotent keys', () => {
    expect(MAX_SEGMENT_BYTES).toBe(16 * 1024 * 1024);
    expect(segmentOperationId('op-session-1', 0)).toBe('op-session-1:seg-0');
    expect(segmentOperationId(' op-session-1 ', 3)).toBe('op-session-1:seg-3');
    const planner = new RecordingSegmentPlanner(MAX_SEGMENT_BYTES);
    const megabyte = 1024 * 1024;
    let sealedEvents = 0;
    for (let chunk = 0; chunk < 65; chunk += 1) {
      if (planner.addChunk(megabyte)) sealedEvents += 1;
    }
    const segments = planner.finish();
    expect(sealedEvents).toBe(4);
    expect(segments).toEqual([16, 16, 16, 16, 1].map((count) => count * megabyte));
    expect(segments.reduce((sum, bytes) => sum + bytes, 0)).toBe(65 * megabyte);
    expect(Math.max(...segments)).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
  });

  it('keeps 64 MiB / 96 MiB budgets and rejects a >64 MiB single segment with 413', async () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_CONCURRENT_CAPTURE_BYTES).toBe(96 * 1024 * 1024);
    const captures: DecodedCapture[] = [];
    const receiver: ReceiverHandle = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: (capture) => {
        captures.push(capture);
        return { cardId: `card-${captures.length}`, anchor: '0:01' };
      }
    });
    cleanups.push(() => receiver.close());
    const tooBigMeta = encodeURIComponent(
      JSON.stringify({
        image: PNG_DATA_URL,
        operationId: 'op-too-big:seg-0',
        segmentIndex: 0
      })
    );
    const tooBig = await fetch(`${receiver.url}/api/capture/binary`, {
      method: 'POST',
      headers: {
        'content-type': 'audio/webm',
        'x-studydesk-token': receiver.token,
        'x-studydesk-meta': tooBigMeta
      },
      body: Buffer.alloc(MAX_BODY_BYTES + 1, 0x61)
    });
    expect(tooBig.status).toBe(413);
    const tooBigJson = (await tooBig.json()) as { ok: boolean; code?: string };
    expect(tooBigJson).toMatchObject({ ok: false, code: 'payload_too_large' });
    expect(captures).toHaveLength(0);

    const segmentMeta = encodeURIComponent(
      JSON.stringify({
        image: PNG_DATA_URL,
        operationId: 'op-segments:seg-2',
        segmentIndex: 2,
        segmentTotal: 4
      })
    );
    const inBudget = await fetch(`${receiver.url}/api/capture/binary`, {
      method: 'POST',
      headers: {
        'content-type': 'audio/webm',
        'x-studydesk-token': receiver.token,
        'x-studydesk-meta': segmentMeta
      },
      body: Buffer.from([1, 2, 3, 4])
    });
    expect(inBudget.status).toBe(200);
    expect(await inBudget.json()).toMatchObject({
      ok: true,
      segmentIndex: 2,
      segmentTotal: 4
    });
    expect(captures).toHaveLength(1);
    expect(captures[0]!.payload.segmentIndex).toBe(2);
    expect(captures[0]!.payload.segmentTotal).toBe(4);
    expect(captures[0]!.payload.operationId).toBe('op-segments:seg-2');
  }, 60_000);
});

describe('v0.7.1 P03 promoteToDistillTask propagates task update failures', () => {
  it('returns ok:false when updateTask throws or returns null, and retries cleanly', async () => {
    const fixture = setupPdfFixture('p03');
    const pdfPath = path.join(fixture.root, 'p03.pdf');
    createPdfFile(pdfPath, [{ top: 'P03 PAGE ONE' }, { top: 'P03 PAGE TWO' }]);
    const imported = await fixture.plugin.service.importDocument({
      filePath: pdfPath,
      title: 'P03 讲义'
    });
    expect(imported.ok).toBe(true);
    const doc = imported.document!;
    const excerptOne = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
      note: '第一条摘录'
    });
    expect(excerptOne.ok).toBe(true);
    const created = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(created.ok).toBe(true);
    const taskId = created.taskId!;
    fixture.tasks.updateTask({ id: taskId, status: 'distilled', progress: 100 });
    expect(fixture.tasks.getTask(taskId)!.status).toBe('distilled');

    const excerptTwo = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
      note: '第二条摘录'
    });
    expect(excerptTwo.ok).toBe(true);

    const updateSpy = vi.spyOn(fixture.tasks, 'updateTask').mockImplementation(() => {
      throw new Error('sqlite busy');
    });
    const failed = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('sqlite busy');
    expect(failed.taskId).toBeUndefined();
    expect(fixture.tasks.getTask(taskId)!.status).toBe('distilled');

    updateSpy.mockImplementation(() => null);
    const nullUpdate = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(nullUpdate.ok).toBe(false);
    expect(nullUpdate.error).toContain('任务更新未生效');
    expect(fixture.tasks.getTask(taskId)!.status).toBe('distilled');

    updateSpy.mockRestore();
    const retried = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(retried.ok).toBe(true);
    expect(retried.taskId).toBe(taskId);
    const reopened = fixture.tasks.getTask(taskId)!;
    expect(reopened.status).toBe('ready_for_agent');
    expect(reopened.frameCount).toBe(2);
  }, 60_000);
});

describe('v0.7.1 P07 render queue supersedes stale queued pages per document', () => {
  it('runs the newest queued page right after the active page and never cancels other docs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v071-p07-'));
    const store = new PdfPptStore({ dbPath: path.join(root, 'studydesk.db'), storeRoot: root });
    store.init();
    const renderer = new DocumentRenderer(store, { poolLimit: 1 });
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pdfPath = path.join(root, 'dummy.pdf');
    fs.writeFileSync(pdfPath, makeMinimalRawPdf());
    const makeDoc = (id: string): DocumentRecord => ({
      id,
      kind: 'pdf',
      title: id,
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 12,
      lastPage: 1,
      excerptCount: 0,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z'
    });
    const docA = makeDoc('doc-a');
    const docB = makeDoc('doc-b');
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
    };
    const started: string[] = [];
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      started.push(`${String(args[1])}:${Number(args[2])}`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
    };
    internals.getPageText = async () => ({ text: '', engine: 'none' });

    const pending = [renderer.renderPage(docA, 1), renderer.renderPage(docB, 1)];
    for (let page = 2; page <= 10; page += 1) pending.push(renderer.renderPage(docA, page));
    const results = await Promise.all(pending);
    expect(started).toEqual(['doc-a:1', 'doc-a:10', 'doc-b:1']);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(true);
    for (let index = 2; index <= 9; index += 1) {
      expect(results[index]!.ok).toBe(false);
      expect(results[index]!.superseded).toBe(true);
      expect(results[index]!.engine).toBe('superseded');
      expect(results[index]!.error).toContain('superseded');
    }
    expect(results[10]!.ok).toBe(true);

    const cropStarted: string[] = [];
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      cropStarted.push(`${String(args[1])}:${Number(args[2])}`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
    };
    const order = [
      renderer.renderPage(docB, 2),
      renderer.ensurePagePng(docB, 3),
      renderer.renderPage(docB, 4),
      renderer.renderPage(docB, 5)
    ];
    await Promise.all(order);
    expect(cropStarted).toEqual(['doc-b:2', 'doc-b:3', 'doc-b:5']);
  }, 60_000);

  it('keeps the RenderPool FIFO contract for unkeyed work and supersedes only same-key queued pages', async () => {
    const pool = new RenderPool(1);
    const started: string[] = [];
    const makeTask =
      (label: string, ms = 15) =>
      async () => {
        started.push(label);
        await new Promise((resolve) => setTimeout(resolve, ms));
        return label;
      };
    const first = pool.runLatest('doc-a', makeTask('a1'));
    const other = pool.runLatest('doc-b', makeTask('b1'));
    const stale = pool.runLatest('doc-a', makeTask('a2'));
    const latest = pool.runLatest('doc-a', makeTask('a10'));
    const outcomes = await Promise.all([first, other, stale, latest]);
    expect(started).toEqual(['a1', 'a10', 'b1']);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      'completed',
      'completed',
      'superseded',
      'completed'
    ]);
    const fifo = await Promise.all([pool.run(makeTask('f1', 5)), pool.run(makeTask('f2', 5))]);
    expect(fifo).toEqual(['f1', 'f2']);
  });
});
