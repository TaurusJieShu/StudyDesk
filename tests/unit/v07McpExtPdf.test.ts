import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudyStore, type CardWithMeta } from '../../src/entities/store/studyStore';
import { buildSessionMaterial, groupDayLessons } from '../../src/entities/store/sessionMaterial';
import { exportMaterialPack, renderTranscriptMarkdown } from '../../src/entities/store/exportPack';
import { buildPack, buildPacks, packIdFor, classifyAsrSource } from '../../src/entities/vpm/pack';
import {
  VpmService,
  VpmError,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { listZipEntries, readZipEntry } from '../../src/plugins/pdf-ppt/pptx';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { createPdfPptPlugin, type PdfPptPlugin } from '../../src/plugins/pdf-ppt';
import {
  DocumentRenderer,
  RenderPool,
  classifyPdfErrorText,
  fileFingerprint,
  probePdfPageCount
} from '../../src/plugins/pdf-ppt/renderer';
import { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createZip } from '../../src/entities/vpm/zip';
import { createReceiver, type DecodedCapture, type ReceiverHandle } from '../../src/main/receiver';
import { startVpmDemoServer, type VpmDemoServerHandle } from '../../src/main/vpmDemoServer';
import { seedDemoPack, seedSyntheticDemoPack } from '../../src/entities/vpm/demoPack';
import { SYNTHETIC_DEMO_NOTICE } from '../../src/entities/vpm/demoSample';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised as an external stdio tool.
import { createNoteTools } from '../../scripts/notes-mcp-server.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM tool definitions are exercised directly.
import { createVpmPackTools } from '../../scripts/vpm-pack-tools.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension helper module.
import { normalizeLessonUrl, regionImageFresh } from '../../extension/lib/session.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension helper module.
import { probeConnection } from '../../extension/lib/api.js';

const DAY = '2026-12-24';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const COURSE_URL = 'http://127.0.0.1:55111/course.html';
const FIXED_NOW = 1766587800;
const SECRET_PRIVATE_NOTE_TOKEN_XYZ = 'SECRET_PRIVATE_NOTE_TOKEN_XYZ';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const TRANSCRIPT = [
  { time: 0, text: '同学们好,今天我们学习二叉树的中序遍历。' },
  { time: 3, text: '中序遍历的口诀是,先遍历左子树,' },
  { time: 5, text: '再访问根节点,最后遍历右子树。' },
  { time: 7, text: '为什么呢?' },
  { time: 8, text: '因为中序遍历要求按照从左到右的顺序访问每一个节点。' },
  { time: 11, text: '我们来看一个例子,假设根节点是A,' },
  { time: 13, text: '左子树包含B和D,右子树包含C和E,' },
  { time: 16, text: '按照中序遍历,先访问左子树的D和B,' },
  { time: 20, text: '然后访问根节点A,最后访问右子树的C和E,' },
  { time: 23, text: '所以结果是D、B、A、C、E。' },
  { time: 26, text: '地规实现非常简洁' },
  { time: 27, text: '先地规便立左子数' },
  { time: 28, text: '再访问当前节点' }
];

const fakeImages: ImageProcessor = {
  size() {
    return { width: 1480, height: 784 };
  },
  renderFrame(_buffer, targetWidth): RenderedImage {
    const width = targetWidth;
    const height = Math.round((width * 784) / 1480);
    return {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, width & 0xff, height & 0xff, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width,
      height
    };
  },
  renderRegion(_buffer, region, maxWidth) {
    const sourceSize = { width: 1480, height: 784 };
    const x = Math.floor(region.x * sourceSize.width);
    const y = Math.floor(region.y * sourceSize.height);
    const cropWidth = Math.max(1, Math.ceil(region.width * sourceSize.width));
    const cropHeight = Math.max(1, Math.ceil(region.height * sourceSize.height));
    const outputWidth = Math.min(cropWidth, maxWidth);
    const outputHeight = Math.max(1, Math.round((cropHeight * outputWidth) / cropWidth));
    return {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, outputWidth & 0xff, outputHeight & 0xff]),
      mimeType: 'image/png',
      width: outputWidth,
      height: outputHeight,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize,
      outputSize: { width: outputWidth, height: outputHeight }
    };
  }
};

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

interface VpmEnv {
  root: string;
  store: StudyStore;
  vpmStore: VpmStore;
  service: VpmService;
  setNow(seconds: number): void;
}

function createVpmEnv(): VpmEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-vpm-'));
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  let now = FIXED_NOW;
  const service = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports'),
    nowSeconds: () => now
  });
  cleanups.push(() => {
    vpmStore.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    vpmStore,
    service,
    setNow(seconds: number) {
      now = seconds;
    }
  };
}

function saveBasicCard(
  store: StudyStore,
  input: {
    id: string;
    anchorSeconds: number;
    created: string;
    course?: string;
    courseUrl?: string;
    day?: string;
    note?: string;
    durationSeconds?: number;
  }
): void {
  store.saveCard({
    id: input.id,
    day: input.day ?? DAY,
    created: input.created,
    course: input.course ?? COURSE,
    courseUrl: input.courseUrl ?? COURSE_URL,
    anchorSeconds: input.anchorSeconds,
    width: 1480,
    height: 784,
    note: input.note ?? '',
    durationSeconds: input.durationSeconds ?? 36,
    png: TINY_PNG
  });
}

function seedVpmPack(env: VpmEnv): { pack: string } {
  saveBasicCard(env.store, {
    id: '20261224-224420-2e9c',
    anchorSeconds: 3,
    created: '2026-12-24T22:44:20.789+08:00',
    note: '中序遍历：左 → 根 → 右'
  });
  saveBasicCard(env.store, {
    id: '20261224-224421-b13e',
    anchorSeconds: 14,
    created: '2026-12-24T22:44:21.085+08:00',
    note: '递归定义：先左、再根、最后右'
  });
  saveBasicCard(env.store, {
    id: '20261224-224421-092f',
    anchorSeconds: 26,
    created: '2026-12-24T22:44:21.320+08:00',
    note: '遍历示例：D → B → E → A → C → F'
  });
  const audio = env.store.writeAudio(DAY, '20261224-224421-092f', Buffer.from('RIFF-wav'));
  env.store.setTranscript(DAY, '20261224-224421-092f', TRANSCRIPT, audio, {
    audioWindowStart: 0,
    audioDurationSeconds: 30,
    transcriptSource: 'whisper-cli · ggml-large-v3-q5_0.bin'
  });
  const packs = env.service.listPacks().packs;
  return { pack: packs[0]!.pack };
}

function makeCard(
  overrides: Partial<CardWithMeta> & { id: string; anchorSeconds: number }
): CardWithMeta {
  const anchor = Math.max(0, Math.floor(overrides.anchorSeconds));
  return {
    day: DAY,
    created: '2026-12-24T10:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: COURSE,
    courseUrl: COURSE_URL,
    anchor: `${Math.floor(anchor / 60)}:${String(anchor % 60).padStart(2, '0')}`,
    anchorSeconds: anchor,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 320,
    height: 180,
    note: '',
    durationSeconds: 400,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: null,
    ...overrides
  };
}

async function listenHttp(
  handler: http.RequestListener
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

describe('v0.7 M01 review bundle privacy (BLOCKER)', () => {
  it('excludes the private foreground note from EVERY zip entry by default', () => {
    const env = createVpmEnv();
    const { pack } = seedVpmPack(env);
    env.store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: `# 私密随堂稿\n\n${SECRET_PRIVATE_NOTE_TOKEN_XYZ}`
    });

    const descriptor = env.service.createReviewBundle(pack);
    const zip = env.service.exportZip(String(descriptor.id));
    const entries = listZipEntries(zip.buffer);
    expect(entries.length).toBeGreaterThan(5);
    for (const entry of entries) {
      const content = readZipEntry(zip.buffer, entry);
      expect(content.includes(SECRET_PRIVATE_NOTE_TOKEN_XYZ)).toBe(false);
    }
    const manifestEntry = JSON.parse(
      readZipEntry(
        zip.buffer,
        entries.find((entry) => entry.name === 'manifest.json')!
      ).toString('utf8')
    ) as {
      manifest: Record<string, unknown>;
      foreground_note_included: boolean;
      limitations: string[];
    };
    expect(manifestEntry.foreground_note_included).toBe(false);
    expect(manifestEntry.manifest.foreground_note).toBeUndefined();
    expect(manifestEntry.limitations.join('\n')).toContain('默认不包含用户私密随堂笔记');
    expect(descriptor.foreground_note_included).toBe(false);
  });

  it('includes the note only when explicitly requested and marks the bundle clearly', async () => {
    const env = createVpmEnv();
    const { pack } = seedVpmPack(env);
    env.store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: `# 私密随堂稿\n\n${SECRET_PRIVATE_NOTE_TOKEN_XYZ}`
    });
    const descriptor = (await env.service.rpc('export_review_bundle', {
      pack,
      include_foreground_note: true
    })) as Record<string, unknown>;
    expect(descriptor.foreground_note_included).toBe(true);
    const zip = env.service.exportZip(String(descriptor.id));
    const entries = listZipEntries(zip.buffer);
    const manifestEntry = JSON.parse(
      readZipEntry(
        zip.buffer,
        entries.find((entry) => entry.name === 'manifest.json')!
      ).toString('utf8')
    ) as {
      manifest: { foreground_note?: { markdown: string } };
      limitations: string[];
    };
    expect(manifestEntry.manifest.foreground_note?.markdown).toContain(
      SECRET_PRIVATE_NOTE_TOKEN_XYZ
    );
    expect(manifestEntry.limitations.join('\n')).toContain('include_foreground_note=true');
    // transcript.txt still never embeds the foreground note.
    const transcript = readZipEntry(
      zip.buffer,
      entries.find((entry) => entry.name === 'transcript.txt')!
    ).toString('utf8');
    expect(transcript).not.toContain(SECRET_PRIVATE_NOTE_TOKEN_XYZ);
    expect(() => env.service.createReviewBundle(pack, { includeForegroundNote: 'yes' })).toThrow(
      /include_foreground_note/
    );
  });
});

describe('v0.7 M02 list_packs summary / get_manifest note', () => {
  it('never returns foreground_note text in list_packs, only has_foreground_note', async () => {
    const env = createVpmEnv();
    saveBasicCard(env.store, {
      id: '20261224-200000-aaaa',
      anchorSeconds: 5,
      created: '2026-12-24T20:00:00+08:00',
      course: '课程 A',
      courseUrl: 'https://example.test/lesson-a'
    });
    saveBasicCard(env.store, {
      id: '20261224-200100-bbbb',
      anchorSeconds: 6,
      created: '2026-12-24T20:01:00+08:00',
      course: '课程 B',
      courseUrl: 'https://example.test/lesson-b'
    });
    env.store.saveLessonNote({
      courseUrl: 'https://example.test/lesson-a',
      courseTitle: '课程 A',
      day: DAY,
      markdown: 'LESSON_A_SECRET_TOKEN_AAA'
    });
    env.store.saveLessonNote({
      courseUrl: 'https://example.test/lesson-b',
      courseTitle: '课程 B',
      day: DAY,
      markdown: 'LESSON_B_SECRET_TOKEN_BBB'
    });
    const listed = (await env.service.rpc('list_packs', {})) as {
      packs: Array<Record<string, unknown>>;
    };
    expect(listed.packs).toHaveLength(2);
    for (const entry of listed.packs) {
      expect(entry.has_foreground_note).toBe(true);
      expect(entry).not.toHaveProperty('foreground_note');
      expect(JSON.stringify(entry)).not.toMatch(/SECRET_TOKEN/);
      expect(typeof entry.foreground_note_chars).toBe('number');
    }
    const packA = listed.packs.find(
      (entry) => (entry.capture as { course?: string }).course === '课程 A'
    )!;
    const manifestA = (await env.service.rpc('get_manifest', { pack: packA.pack })) as {
      foreground_note?: { markdown: string };
    };
    expect(manifestA.foreground_note?.markdown).toContain('LESSON_A_SECRET_TOKEN_AAA');
    expect(JSON.stringify(manifestA)).not.toContain('LESSON_B_SECRET_TOKEN_BBB');
  });

  it('documents the summary contract in the MCP tool definition', async () => {
    const env = createVpmEnv();
    seedVpmPack(env);
    const vpmTools = createVpmPackTools({
      apiUrl: 'http://127.0.0.1:1',
      token: 't',
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(String(init.body ?? '{}')) as { method?: string };
        if (body.method === 'list_packs') {
          return new Response(
            JSON.stringify({ ok: true, result: env.service.listPackSummaries() }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }) as unknown as typeof fetch
    });
    const listDef = vpmTools.tools.find((tool: { name: string }) => tool.name === 'list_packs');
    expect(listDef.description).toContain('has_foreground_note');
    expect(listDef.description).toContain('不包含 foreground_note 正文');
    const result = (await vpmTools.callTool('list_packs', {})) as {
      structuredContent: { packs: Array<Record<string, unknown>> };
    };
    expect(result.structuredContent.packs[0]).not.toHaveProperty('foreground_note');
    expect(result.structuredContent.packs[0]).toHaveProperty('has_foreground_note');
  });
});

describe('v0.7 M03 transcript version cursor + stable segment_id + manifest.updated', () => {
  it('returns transcript_version/cursor, stable segment_id and rejects stale cursors', () => {
    const env = createVpmEnv();
    const { pack } = seedVpmPack(env);
    const first = env.service.getTranscript({ pack, offset: 0, limit: 5 });
    const version1 = first.transcript_version as string;
    expect(version1).toMatch(/^[0-9a-f]{16}$/);
    expect(first.stale_cursor).toBe(false);
    expect(typeof first.cursor).toBe('string');
    const refs = first.segment_refs as Array<{ index: number; segment_id: string; id: string }>;
    // v0.7.5 P1-5: segment_id is card-scoped content-addressed (card:12 hex), never a card-local ordinal.
    expect(refs[0]!.segment_id).toMatch(/^[^:]+:[0-9a-f]{12}$/);
    const allBefore = env.service.getTranscript({ pack, offset: 0, limit: 100 });
    const segmentsBefore = allBefore.segments as Array<{ segment_id: string; text: string }>;
    const idsBefore = new Map(segmentsBefore.map((segment) => [segment.text, segment.segment_id]));
    expect(idsBefore.size).toBe(segmentsBefore.length);
    expect(refs[0]!.segment_id).toBe(idsBefore.get(segmentsBefore[0]!.text));
    const second = env.service.getTranscript({
      pack,
      cursor: first.cursor as string,
      limit: 5
    });
    expect(second.stale_cursor).toBe(false);
    expect(second.offset).toBe(5);
    expect(second.transcript_version).toBe(version1);

    const before = env.service.getManifest(pack).updated;
    env.setNow(FIXED_NOW + 1000);
    const card = env.store.readCardWithMeta('20261224-224421-092f')!;
    env.store.setTranscript(
      DAY,
      '20261224-224421-092f',
      [{ time: -2, text: '补录的前置句：先看定义。' }, ...TRANSCRIPT],
      card.audio,
      { audioWindowStart: 0, audioDurationSeconds: 30, transcriptSource: card.transcriptSource }
    );
    const after = env.service.getManifest(pack);
    expect(after.updated).toBeGreaterThan(before);
    const stale = env.service.getTranscript({
      pack,
      offset: 5,
      limit: 5,
      cursor: first.cursor as string
    });
    expect(stale.stale_cursor).toBe(true);
    expect(stale.segments).toEqual([]);
    expect(stale.transcript_version).not.toBe(version1);
    expect(String(stale.stale_cursor_note)).toContain('offset=0');

    // Stable segment_id survives prepending a new first line: existing sentences
    // keep their exact content-addressed ids instead of drifting to another line.
    const fresh = env.service.getTranscript({ pack, offset: 0, limit: 100 });
    const segmentsAfter = fresh.segments as Array<{ segment_id: string; text: string }>;
    for (const segment of segmentsBefore) {
      const after = segmentsAfter.find((item) => item.text === segment.text);
      expect(after?.segment_id).toBe(segment.segment_id);
    }
    const prepended = segmentsAfter.find((segment) => segment.text.startsWith('补录的前置句'))!;
    expect(prepended.segment_id).toMatch(/^[^:]+:[0-9a-f]{12}$/);
    expect(segmentsBefore.some((segment) => segment.segment_id === prepended.segment_id)).toBe(
      false
    );
    const hello = segmentsAfter.find((segment) => segment.text.startsWith('同学们好'))!;
    expect(hello.segment_id).toBe(idsBefore.get(hello.text));
  });
});

describe('v0.7 M07 short-sentence dedupe', () => {
  it('keeps same-card repeats and only dedupes identical text from overlapping windows of different cards', () => {
    const repeated = makeCard({
      id: 'card-terms',
      anchorSeconds: 10,
      audioWindowStart: 0,
      audioDurationSeconds: 20,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: '三' },
        { time: 1, text: '三' },
        { time: 2, text: '三' }
      ]
    });
    const single = buildPack([repeated]);
    expect(single.segments.map((segment) => segment.text)).toEqual(['三', '三', '三']);

    // A (0–10s) and C (6–16s) do not overlap: identical text must stay.
    const cardA = makeCard({
      id: 'card-a',
      anchorSeconds: 5,
      audioWindowStart: 0,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [{ time: 5, text: '同一句话' }]
    });
    const cardC = makeCard({
      id: 'card-c',
      anchorSeconds: 11,
      audioWindowStart: 6,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [{ time: 5.1, text: '同一句话' }]
    });
    const disjoint = buildPack([cardA, cardC]);
    expect(disjoint.segments.filter((segment) => segment.text === '同一句话')).toHaveLength(2);

    // Chain elimination guard: B is skipped (same event as A) and must NOT let
    // C (2.8s away from A) be eliminated just because it is close to B.
    const cardB2 = makeCard({
      id: 'card-b2',
      anchorSeconds: 6,
      audioWindowStart: 0,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [{ time: 6.4, text: '同一句话' }]
    });
    const cardC2 = makeCard({
      id: 'card-c2',
      anchorSeconds: 7,
      audioWindowStart: 0,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [{ time: 7.8, text: '同一句话' }]
    });
    const chained = buildPack([cardA, cardB2, cardC2]);
    const kept = chained.segments.filter((segment) => segment.text === '同一句话');
    expect(kept.map((segment) => segment.card_id)).toEqual(['card-a', 'card-c2']);
  });
});

describe('v0.7 A02/A08/A13/A17 + honesty in pack.ts', () => {
  it('excludes audio-only / hasImage=false companion cards from scenes and frames but keeps transcripts', () => {
    const visual = makeCard({
      id: 'visual-1',
      anchorSeconds: 5,
      durationSeconds: 100,
      transcriptSource: 'whisper-cli · test',
      audioWindowStart: 0,
      audioDurationSeconds: 34,
      transcript: [{ time: 0, text: '第一句' }]
    });
    const audioOnly = makeCard({
      id: 'audio-only',
      anchorSeconds: 30,
      durationSeconds: 100,
      audioOnly: true,
      hasImage: false,
      transcriptSource: 'whisper-cli · test',
      audioWindowStart: 30,
      audioDurationSeconds: 10,
      transcript: [{ time: 0, text: '伴随卡的转写句' }]
    });
    const pack = buildPack([visual, audioOnly]);
    expect(pack.scenes.map((scene) => scene.card_id)).toEqual(['visual-1']);
    expect(pack.manifest.coverage.frames.count).toBe(1);
    expect(pack.manifest.coverage.frames.sampled_at).toEqual([5]);
    expect(pack.manifest.counts.previews).toBe(1);
    expect(pack.segments.map((segment) => segment.text)).toContain('伴随卡的转写句');
    expect(pack.manifest.limitations.join('\n')).toContain('audioOnly');
  });

  it('labels auto-distill frames honestly instead of calling them user crops', () => {
    const manual = makeCard({ id: 'manual-1', anchorSeconds: 1, captureSource: 'manual-crop' });
    const auto = makeCard({
      id: 'auto-1',
      anchorSeconds: 2,
      track: 'distill',
      captureSource: 'extension-auto'
    });
    const pack = buildPack([manual, auto]);
    const autoScene = pack.scenes.find((scene) => scene.card_id === 'auto-1')!;
    expect(autoScene.track).toBe('distill');
    expect(autoScene.frame_origin).toBe('auto_distill');
    expect(autoScene.note).toContain('自动蒸馏');
    expect(autoScene.note).toContain('不是用户框选截图');
    const manualScene = pack.scenes.find((scene) => scene.card_id === 'manual-1')!;
    expect(manualScene.track).toBe('manual');
    expect(manualScene.note).toContain('手动');
    expect(pack.manifest.limitations.join('\n')).toContain('不是用户框选截图');
  });

  it('reports remote ASR honestly instead of hard-coding local', () => {
    expect(classifyAsrSource('whisper-cli · ggml-large-v3-q5_0.bin')).toBe('local');
    expect(classifyAsrSource('macos-speech · zh-CN')).toBe('local');
    expect(classifyAsrSource('openai-api · whisper-1')).toBe('remote');
    expect(classifyAsrSource('captions')).toBe('srt');
    const remoteCard = makeCard({
      id: 'remote-card',
      anchorSeconds: 10,
      durationSeconds: 30,
      audioWindowStart: 0,
      audioDurationSeconds: 20,
      transcriptSource: 'openai-api · whisper-1',
      transcript: [{ time: 1, text: '远端转写的一句' }]
    });
    const pack = buildPack([remoteCard]);
    expect(pack.manifest.asr.source).toBe('remote');
    expect(pack.manifest.asr.engine).toContain('openai-api');
    expect(pack.manifest.asr.source_note).toContain('远端');
    expect(pack.manifest.asr.source_note).not.toContain('真实来源是 StudyDesk 本机');
  });

  it('respects unknown ASR timestamps and the real audioDurationSeconds coverage', () => {
    const weird = makeCard({
      id: 'weird-times',
      anchorSeconds: 100,
      durationSeconds: 600,
      audioWindowStart: 100,
      audioDurationSeconds: 2,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: Number.NaN, text: '没有时间字段的第一句' },
        { time: 0, text: '有时间字段的第二句' }
      ]
    });
    const pack = buildPack([weird]);
    expect(pack.manifest.coverage.transcript.covered_ranges).toEqual([[100, 102]]);
    expect(pack.manifest.coverage.transcript.missing_ranges).toEqual([
      [0, 100],
      [102, 600]
    ]);
    expect(pack.manifest.coverage.transcript.full).toBe(false);
    expect(pack.manifest.asr.full_transcript).toBe(false);
    const unknownTime = pack.segments.find((segment) => segment.text.includes('没有时间'))!;
    expect(unknownTime.time_estimated).toBe(true);
    expect(Number.isFinite(unknownTime.start)).toBe(true);
    expect(unknownTime.start).toBeLessThanOrEqual(102);
  });
});

describe('v0.7 M10 evidence sampled_t verification', () => {
  it('rejects visual_supported when the artifact real sampled_t is outside the claimed range', () => {
    const env = createVpmEnv();
    const { pack } = seedVpmPack(env);
    const frame = env.service.getFrameAt({ pack, t: 17.5 });
    const artifactId = (frame.meta.artifact as { id: string }).id;
    expect(frame.meta.sampled_t).toBe(14);
    expect(() =>
      env.service.recordEvidence({
        pack,
        claim: '17.5 秒处画面显示…',
        start: 17.5,
        assessment: 'visual_supported',
        artifact_ids: [artifactId]
      })
    ).toThrow(/sampled_t=14/);
    try {
      env.service.recordEvidence({
        pack,
        claim: '17.5 秒处画面显示…',
        start: 17.5,
        assessment: 'visual_supported',
        artifact_ids: [artifactId]
      });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(VpmError);
      expect((error as VpmError).code).toBe('sampled_time_out_of_range');
      expect((error as VpmError).message).toContain('missing_context');
    }
    const downgraded = env.service.recordEvidence({
      pack,
      claim: '17.5 秒处只能标未核实',
      start: 17.5,
      assessment: 'unverified',
      artifact_ids: [artifactId]
    });
    expect(downgraded.duplicate).toBe(false);
    const inRange = env.service.recordEvidence({
      pack,
      claim: '13–17.5 秒区间内包含 14 秒采样帧',
      start: 13,
      end: 17.5,
      assessment: 'visual_supported',
      artifact_ids: [artifactId]
    });
    expect(inRange.duplicate).toBe(false);
    const nearTolerance = env.service.getFrameAt({ pack, t: 14.4 });
    const nearId = (nearTolerance.meta.artifact as { id: string }).id;
    expect(
      env.service.recordEvidence({
        pack,
        claim: '±0.5s 容差内',
        start: 14.4,
        assessment: 'visual_supported',
        artifact_ids: [nearId]
      }).duplicate
    ).toBe(false);
    const farFrame = env.service.getFrameAt({ pack, t: 14.6 });
    const farId = (farFrame.meta.artifact as { id: string }).id;
    expect(farFrame.meta.sampled_t).toBe(14);
    expect(() =>
      env.service.recordEvidence({
        pack,
        claim: '超出容差',
        start: 14.6,
        assessment: 'visual_supported',
        artifact_ids: [farId]
      })
    ).toThrow(/sampled_t/);
  });
});

describe('v0.7 M11 same-second frame precision', () => {
  it('surfaces ties and accepts card_id / scene_index to fetch each frame', () => {
    const env = createVpmEnv();
    saveBasicCard(env.store, {
      id: '20261224-210000-aaaa',
      anchorSeconds: 14,
      created: '2026-12-24T21:00:00+08:00',
      note: '同页第一处摘录'
    });
    saveBasicCard(env.store, {
      id: '20261224-210001-bbbb',
      anchorSeconds: 14,
      created: '2026-12-24T21:00:01+08:00',
      note: '同页第二处摘录'
    });
    const pack = env.service.listPacks().packs[0]!.pack;
    const tie = env.service.getFrameAt({ pack, t: 14 });
    expect(tie.meta.candidate_card_ids).toEqual(['20261224-210000-aaaa', '20261224-210001-bbbb']);
    expect(tie.meta.ties).toEqual(['20261224-210000-aaaa', '20261224-210001-bbbb']);
    expect(String(tie.meta.sampling_note)).toContain('card_id');

    const second = env.service.getFrameAt({
      pack,
      t: 14,
      card_id: '20261224-210001-bbbb'
    });
    expect(second.meta.card_id).toBe('20261224-210001-bbbb');
    expect(second.meta.selection).toBe('card_id');
    expect(second.meta.ties).toEqual([]);
    expect((second.meta.artifact as { card_id: string }).card_id).toBe('20261224-210001-bbbb');

    const scenes = env.service.listScenes(pack).scenes;
    const sceneIndex = scenes.findIndex((scene) => scene.card_id === '20261224-210001-bbbb');
    const viaScene = env.service.getFrameAt({ pack, t: 14, scene_index: sceneIndex });
    expect(viaScene.meta.card_id).toBe('20261224-210001-bbbb');
    expect(viaScene.meta.selection).toBe('scene_index');

    const batch = env.service.getFrames({
      pack,
      times: [14],
      card_id: '20261224-210001-bbbb'
    });
    expect((batch.meta.frames as Array<{ card_id: string }>)[0]!.card_id).toBe(
      '20261224-210001-bbbb'
    );
    const region = env.service.getFrameRegion({
      pack,
      t: 14,
      card_id: '20261224-210001-bbbb',
      x: 0,
      y: 0,
      width: 0.5,
      height: 0.5
    });
    expect(region.meta.card_id).toBe('20261224-210001-bbbb');
    expect(() => env.service.getFrameAt({ pack, t: 14, card_id: 'missing-card' })).toThrow(
      /card_id 不在本 pack/
    );
  });
});

describe('v0.7 M12/M13/M14 material export scope, versioned atomic write, timeline', () => {
  function setupTwoCourseStore(): {
    root: string;
    store: StudyStore;
    vaultRoot: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-export-'));
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    store.saveCard({
      id: '20261224-100000-aaaa',
      day: DAY,
      created: '2026-12-24T10:00:00+08:00',
      course: '课程 A',
      courseUrl: 'https://www.youtube.com/watch?v=aaa',
      anchorSeconds: 10,
      width: 640,
      height: 360,
      note: 'CARD_A_MARKER',
      png: TINY_PNG
    });
    store.saveCard({
      id: '20261224-100100-bbbb',
      day: DAY,
      created: '2026-12-24T10:01:00+08:00',
      course: '课程 B',
      courseUrl: 'https://www.youtube.com/watch?v=bbb',
      anchorSeconds: 20,
      width: 640,
      height: 360,
      note: 'CARD_B_MARKER',
      png: TINY_PNG
    });
    store.saveLessonNote({
      courseUrl: 'https://www.youtube.com/watch?v=aaa',
      courseTitle: '课程 A',
      day: DAY,
      markdown: 'NOTE_A_SECRET_TOKEN'
    });
    store.saveLessonNote({
      courseUrl: 'https://www.youtube.com/watch?v=bbb',
      courseTitle: '课程 B',
      day: DAY,
      markdown: 'NOTE_B_SECRET_TOKEN'
    });
    return { root, store, vaultRoot };
  }

  it('refuses silent all-day mixing on a multi-course day and supports pack/course scoping', () => {
    const { root, store, vaultRoot } = setupTwoCourseStore();
    const exportRoot = path.join(root, 'exports');
    const lessons = groupDayLessons(store, DAY);
    expect(lessons).toHaveLength(2);
    expect(lessons.map((lesson) => lesson.course)).toEqual(['课程 A', '课程 B']);
    expect(lessons[0]!.packId).toBe(
      packIdFor(DAY, '课程 A', 'https://www.youtube.com/watch?v=aaa')
    );

    const refused = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '不存在的课程',
      lesson: '第一讲',
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('multiple_courses');
    expect(refused.courses).toHaveLength(2);
    expect(refused.error).toContain('拒绝静默混导');
    expect(fs.existsSync(path.join(exportRoot, `${DAY} 第一讲`))).toBe(false);

    const scopedByPack = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '课程 A',
      lesson: '第一讲',
      packId: lessons[0]!.packId,
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(scopedByPack.ok).toBe(true);
    expect(scopedByPack.cardCount).toBe(1);
    const sessionA = JSON.parse(
      fs.readFileSync(path.join(scopedByPack.dir!, 'session.json'), 'utf8')
    ) as {
      cards: Array<{ id: string; note: string }>;
      scope: { kind: string; packId: string | null };
      dayLessons: unknown[];
      foregroundNote?: string;
    };
    expect(sessionA.cards.map((card) => card.id)).toEqual(['20261224-100000-aaaa']);
    expect(sessionA.cards[0]!.note).toContain('CARD_A_MARKER');
    expect(sessionA.scope).toMatchObject({ kind: 'pack', packId: lessons[0]!.packId });
    expect(sessionA.dayLessons).toHaveLength(2);
    // Astra #5: the material pack now matches the review bundle's privacy
    // baseline — the private foreground note requires explicit opt-in.
    expect(sessionA.foregroundNote).toBeUndefined();
    expect(JSON.stringify(sessionA)).not.toContain('NOTE_A_SECRET_TOKEN');
    expect(JSON.stringify(sessionA)).not.toContain('CARD_B_MARKER');
    expect(JSON.stringify(sessionA)).not.toContain('NOTE_B_SECRET_TOKEN');
    expect(fs.readdirSync(path.join(scopedByPack.versionDir!, 'assets', DAY))).toEqual([
      '20261224-100000-aaaa.png'
    ]);
    // Vault stays empty: exports live in app data only.
    expect(fs.readdirSync(vaultRoot)).toEqual([]);

    const scopedByUrl = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '课程 B',
      lesson: '第一讲',
      courseUrl: 'https://www.youtube.com/watch?v=bbb',
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(scopedByUrl.ok).toBe(true);
    expect(scopedByUrl.cardCount).toBe(1);
    expect(scopedByUrl.shortId).not.toBe(scopedByPack.shortId);

    const allDay = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '整日',
      lesson: '整日导出',
      includeAllDay: true,
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(allDay.ok).toBe(true);
    expect(allDay.cardCount).toBe(2);
    const sessionAll = JSON.parse(
      fs.readFileSync(path.join(allDay.dir!, 'session.json'), 'utf8')
    ) as { scope: { kind: string } };
    expect(sessionAll.scope.kind).toBe('all_day');

    const badScope = exportMaterialPack({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '课程 A',
      lesson: '第一讲',
      packId: 'f'.repeat(32),
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    });
    expect(badScope.ok).toBe(false);
    expect(badScope.code).toBe('scope_not_found');
    expect(badScope.courses).toHaveLength(2);
  });

  it('writes immutable versioned directories with the short ID and never deletes old packages/user files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-export-ver-'));
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    const exportRoot = path.join(root, 'exports');
    fs.mkdirSync(vaultRoot, { recursive: true });
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    store.saveCard({
      id: '20261224-120000-cccc',
      day: DAY,
      created: '2026-12-24T12:00:00+08:00',
      course: '单课程',
      courseUrl: 'https://example.test/single',
      anchorSeconds: 12,
      width: 640,
      height: 360,
      note: 'single',
      png: TINY_PNG
    });
    const baseInput = {
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '单课程',
      lesson: '第一讲',
      exportRoot,
      apiBase: 'http://127.0.0.1:47821'
    };
    const first = exportMaterialPack(baseInput);
    expect(first.ok).toBe(true);
    expect(first.version).toBe('v1');
    expect(first.shortId).toMatch(/^[0-9a-f]{8}$/);
    expect(first.versionDir!).toContain(`[${first.shortId}]`);
    expect(first.versionDir!.endsWith(path.join('versions', 'v1'))).toBe(true);
    expect(first.dir).toBe(path.join(exportRoot, `${DAY} 第一讲`));
    expect(fs.existsSync(path.join(first.dir!, 'session.json'))).toBe(true);
    const v1Session = fs.readFileSync(path.join(first.versionDir!, 'session.json'), 'utf8');
    const v1Hash = crypto.createHash('sha256').update(v1Session).digest('hex');
    fs.writeFileSync(path.join(first.dir!, 'user-extra.txt'), 'user notes keep me', 'utf8');

    const second = exportMaterialPack(baseInput);
    expect(second.ok).toBe(true);
    expect(second.version).toBe('v2');
    expect(second.versionDir).not.toBe(first.versionDir);
    expect(fs.existsSync(first.versionDir!)).toBe(true);
    expect(fs.readFileSync(path.join(first.versionDir!, 'user-extra.txt'), 'utf8')).toBe(
      'user notes keep me'
    );
    expect(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(first.versionDir!, 'session.json')))
        .digest('hex')
    ).toBe(v1Hash);
    const v2Hash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(second.versionDir!, 'session.json')))
      .digest('hex');

    // Simulate a failed third export: old complete package must remain intact.
    fs.rmSync(store.resolveAsset(`assets/${DAY}/20261224-120000-cccc.png`));
    const failed = exportMaterialPack(baseInput);
    expect(failed.ok).toBe(false);
    expect(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(second.versionDir!, 'session.json')))
        .digest('hex')
    ).toBe(v2Hash);
    expect(fs.existsSync(path.join(second.versionDir!, 'assets', DAY))).toBe(true);
    const versionsDir = path.dirname(second.versionDir!);
    expect(fs.readdirSync(versionsDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    expect(fs.existsSync(path.join(versionsDir, 'v3'))).toBe(false);

    // Legacy real directory (pre-versioning) is preserved, never rm -rf'd.
    fs.writeFileSync(store.resolveAsset(`assets/${DAY}/20261224-120000-cccc.png`), TINY_PNG);
    const legacyRoot = path.join(root, 'exports-legacy');
    const legacyDir = path.join(legacyRoot, `${DAY} 第一讲`);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'old-user.txt'), 'legacy user file', 'utf8');
    const legacyExport = exportMaterialPack({ ...baseInput, exportRoot: legacyRoot });
    expect(legacyExport.ok).toBe(true);
    const preserved = fs
      .readdirSync(path.dirname(legacyExport.versionDir!))
      .filter((name) => name.startsWith('legacy-'));
    expect(preserved).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(path.dirname(legacyExport.versionDir!), preserved[0]!, 'old-user.txt'),
        'utf8'
      )
    ).toBe('legacy user file');
  });

  it('maps audio-window transcripts to absolute video time and never re-offsets captions', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-export-time-'));
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const courseUrl = 'https://example.test/m14';
    store.saveCard({
      id: '20261224-093000-m14a',
      day: DAY,
      created: '2026-12-24T09:30:00+08:00',
      course: '课程 M14',
      courseUrl,
      anchorSeconds: 1250,
      width: 640,
      height: 360,
      captions: ['[0:03] 字幕绝对时间'],
      png: TINY_PNG
    });
    const audio = store.writeAudio(DAY, '20261224-093000-m14a', Buffer.from('RIFF-wav'));
    store.setTranscript(
      DAY,
      '20261224-093000-m14a',
      [
        { time: 5, text: '第一句' },
        { time: 12, text: '第二句' }
      ],
      audio,
      { audioWindowStart: 1200, audioDurationSeconds: 60, transcriptSource: 'whisper-cli · test' }
    );
    const material = buildSessionMaterial({
      store,
      vaultRoot,
      day: DAY,
      subject: '测试',
      course: '课程 M14',
      lesson: '第一讲',
      courseUrl
    });
    const card = material.cards[0]!;
    expect(card.audioWindowStart).toBe(1200);
    expect(card.audioWindowStartKnown).toBe(true);
    expect(card.audioDurationSeconds).toBe(60);
    expect(card.timebase).toBe('audio_window_offset');
    expect(card.transcript.map((segment) => segment.time)).toEqual([1205, 1212]);
    const md = renderTranscriptMarkdown(material);
    expect(md).toContain('- [20:05] 第一句');
    expect(md).toContain('- [20:12] 第二句');
    expect(md).toContain('audioWindowStart=1200s');
    expect(md).toContain('- [0:03] 字幕绝对时间');
    expect(md).not.toContain('- [20:03] 字幕绝对时间');
    expect(JSON.stringify(material)).toContain('"audioWindowStart":1200');
    expect(JSON.stringify(material)).toContain('"audioWindowStartKnown":true');

    // Unknown window start: keep relative seconds and mark as unknown.
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-export-time2-'));
    const store2 = new StudyStore(path.join(root2, 'store'));
    store2.init();
    const vault2 = path.join(root2, 'vault');
    fs.mkdirSync(vault2, { recursive: true });
    cleanups.push(() => {
      store2.close();
      fs.rmSync(root2, { recursive: true, force: true });
    });
    store2.saveCard({
      id: '20261224-093500-old1',
      day: DAY,
      created: '2026-12-24T09:35:00+08:00',
      course: '旧课程',
      courseUrl: 'https://example.test/legacy',
      anchorSeconds: 3,
      width: 640,
      height: 360,
      transcript: [{ time: 3, text: '相对句' }],
      transcriptSource: 'whisper-cli · test',
      png: TINY_PNG
    });
    const legacyMaterial = buildSessionMaterial({
      store: store2,
      vaultRoot: vault2,
      day: DAY,
      subject: '测试',
      course: '旧课程',
      lesson: '第一讲'
    });
    const legacyCard = legacyMaterial.cards[0]!;
    expect(legacyCard.audioWindowStart).toBeNull();
    expect(legacyCard.audioWindowStartKnown).toBe(false);
    expect(legacyCard.transcript[0]!.time).toBe(3);
    const legacyMd = renderTranscriptMarkdown(legacyMaterial);
    expect(legacyMd).toContain('音频窗起点未知');
    expect(legacyMd).toContain('- [0:03] 相对句');
    expect(JSON.stringify(legacyMaterial)).toContain('"audioWindowStartKnown":false');
  });
});

describe('v0.7 M04 mark_task_distilled unique ready task', () => {
  it('only patches the unique ready_for_agent task and lists candidates on ambiguity', async () => {
    let tasks: Array<{ id: string; packId: string; status: string }> = [];
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = await listenHttp((req, res) => {
      void (async () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/tasks' && req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, tasks }));
          return;
        }
        if (req.url?.startsWith('/api/tasks/') && req.method === 'PATCH') {
          patches.push({ url: req.url, body: await readJson(req) });
          res.end(
            JSON.stringify({
              ok: true,
              task: { id: req.url.split('/').pop(), status: 'distilled' }
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      })();
    });
    cleanups.push(() => server.close());
    const tools = createNoteTools({ apiUrl: server.url, token: 'tok' });
    const textOf = (result: { content?: Array<{ text?: string }> }): string =>
      String(result.content?.[0]?.text ?? '');

    tasks = [
      { id: 'task-ready', packId: 'pack-1', status: 'ready_for_agent' },
      { id: 'task-distilled', packId: 'pack-1', status: 'distilled' },
      { id: 'task-preparing', packId: 'pack-1', status: 'preparing' }
    ];
    const okResult = await tools.callTool('mark_task_distilled', { packId: 'pack-1' });
    expect(okResult.isError).toBeUndefined();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.url).toBe('/api/tasks/task-ready');
    expect(patches[0]!.body.status).toBe('distilled');

    patches.length = 0;
    tasks = [
      { id: 'task-distilled', packId: 'pack-2', status: 'distilled' },
      { id: 'task-preparing', packId: 'pack-2', status: 'preparing' }
    ];
    const noReady = await tools.callTool('mark_task_distilled', { packId: 'pack-2' });
    expect(noReady.isError).toBe(true);
    expect(textOf(noReady)).toContain('ready_for_agent');
    expect(textOf(noReady)).toContain('task-distilled');
    expect(textOf(noReady)).toContain('task-preparing');
    expect(patches).toHaveLength(0);

    tasks = [
      { id: 'task-r1', packId: 'pack-3', status: 'ready_for_agent' },
      { id: 'task-r2', packId: 'pack-3', status: 'ready_for_agent' }
    ];
    const ambiguous = await tools.callTool('mark_task_distilled', { packId: 'pack-3' });
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous)).toContain('task-r1');
    expect(textOf(ambiguous)).toContain('task-r2');
    expect(textOf(ambiguous)).toContain('taskId');
    expect(patches).toHaveLength(0);
  });

  it('demo server collection PATCH selects only the unique ready task for a packId', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-demo-m04-'));
    const storeRoot = path.join(root, 'store');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const seeded = seedSyntheticDemoPack(storeRoot);
    const handle = await startVpmDemoServer({ storeRoot });
    cleanups.push(() => handle.close());
    const auth = { authorization: `Bearer ${handle.token}` };
    const list = (await (await fetch(`${handle.url}/api/tasks`, { headers: auth })).json()) as {
      tasks: Array<{ id: string; packId: string; status: string }>;
    };
    expect(list.tasks).toHaveLength(1);
    expect(list.tasks[0]!.packId).toBe(seeded.packId);
    const taskId = list.tasks[0]!.id;
    const completeTask = (expectedPackId: string) =>
      fetch(`${handle.url}/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'distilled',
          expectedStatus: 'ready_for_agent',
          expectedPackId
        }),
        signal: AbortSignal.timeout(10_000)
      });
    const premature = await completeTask(seeded.packId);
    expect(premature.status).toBe(409);
    expect(await premature.json()).toMatchObject({ error: expect.stringContaining('成功写回') });
    const written = await fetch(`${handle.url}/api/notes/write`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId,
        packId: seeded.packId,
        subject: '测试',
        course: '合成课程',
        lesson: '一讲',
        body: '从材料整理的一篇有效笔记。'
      }),
      signal: AbortSignal.timeout(10_000)
    });
    expect(written.status).toBe(200);
    const wrongPack = await completeTask('f'.repeat(32));
    expect(wrongPack.status).toBe(409);
    expect(await wrongPack.json()).toMatchObject({
      error: expect.stringContaining('不属于指定 pack')
    });
    const first = await fetch(`${handle.url}/api/tasks`, {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ packId: seeded.packId, status: 'distilled', progressLabel: 'done' })
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { ok: boolean; task: { status: string } };
    expect(firstBody.task.status).toBe('distilled');
    const second = await fetch(`${handle.url}/api/tasks`, {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ packId: seeded.packId, status: 'distilled' })
    });
    expect(second.status).toBe(409);
    const secondBody = (await second.json()) as {
      ok: boolean;
      code: string;
      candidates: Array<{ taskId: string; status: string }>;
    };
    expect(secondBody.code).toBe('no_ready_task');
    expect(secondBody.candidates).toEqual([{ taskId: list.tasks[0]!.id, status: 'distilled' }]);
  });
});

describe('v0.7 M06 packaged synthetic demo sample', () => {
  it('seeds the embedded synthetic sample without any docs/source fixture or npm', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-synth-'));
    const storeRoot = path.join(root, 'store');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const result = seedDemoPack({ storeRoot });
    expect(result.notice).toBe(SYNTHETIC_DEMO_NOTICE);
    expect(result.notice).toContain('合成');
    expect(result.cards).toBe(2);
    expect(result.packId).toMatch(/^[0-9a-f]{32}$/);
    const store = new StudyStore(storeRoot);
    store.init();
    try {
      const cards = store.listAllWithMeta();
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect(fs.existsSync(store.resolveAsset(card.image))).toBe(true);
      }
      const build = buildPacks(cards)[0]!;
      expect(build.manifest.counts).toEqual({ scenes: 2, segments: 6, previews: 2 });
      expect(build.manifest.duration_s).toBe(10);
      expect(build.manifest.coverage.transcript.covered_ranges).toEqual([[0, 6]]);
      expect(build.manifest.coverage.transcript.missing_ranges).toEqual([[6, 10]]);
      expect(build.manifest.asr.source).toBe('other');
    } finally {
      store.close();
    }
    const handle: VpmDemoServerHandle = await startVpmDemoServer({
      storeRoot,
      demoNotice: result.notice
    });
    cleanups.push(() => handle.close());
    const listed = (await (
      await fetch(`${handle.url}/api/vpm/rpc`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${handle.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'list_packs', params: {} })
      })
    ).json()) as { ok: boolean; result: { packs: Array<Record<string, unknown>> } };
    expect(listed.result.packs[0]).toMatchObject({ demo: true });
    expect((listed.result.packs[0]!.limitations as string[])[0]).toContain('合成');
  });

  it('packages demo modules and reads the version from package.json', () => {
    const pkgSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/package-mac.mjs'), 'utf8');
    expect(pkgSrc).toContain('dist/entities/vpm/demoPack.js');
    expect(pkgSrc).toContain('demoSample.js');
    expect(pkgSrc).toContain('PACKAGE_JSON.version');
    expect(pkgSrc).not.toContain("const VERSION = '0.6.0'");
  });
});

describe('v0.7 M08/M09 receiver idempotency, memory budget, CORS and log redaction', () => {
  const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
  const TOKEN = 'test-token';

  async function startReceiver(
    overrides: {
      maxBodyBytes?: number;
      maxConcurrentBytes?: number;
      onCapture?: (capture: DecodedCapture) => unknown;
    } = {}
  ): Promise<{
    receiver: ReceiverHandle;
    captures: DecodedCapture[];
    logs: Array<{ type: string; data?: object }>;
  }> {
    const captures: DecodedCapture[] = [];
    const logs: Array<{ type: string; data?: object }> = [];
    const receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      ...(overrides.maxBodyBytes ? { maxBodyBytes: overrides.maxBodyBytes } : {}),
      ...(overrides.maxConcurrentBytes ? { maxConcurrentBytes: overrides.maxConcurrentBytes } : {}),
      logger: (type, data) => logs.push({ type, data }),
      onCapture: (capture) => {
        captures.push(capture);
        if (overrides.onCapture) return overrides.onCapture(capture) as never;
        return { cardId: `card-${captures.length}`, anchor: '0:05' };
      }
    });
    cleanups.push(() => receiver.close());
    return { receiver, captures, logs };
  }

  it('reuses the cached result for a repeated operationId (HTTP repeat, concurrent, WS→HTTP fallback)', async () => {
    let calls = 0;
    const { receiver, captures } = await startReceiver({
      onCapture: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { cardId: `card-${calls}`, anchor: '0:05' };
      }
    });
    const headers = { 'content-type': 'application/json', 'x-studydesk-token': receiver.token };
    const body = {
      url: 'https://example.test/lesson',
      title: 'lesson',
      t: 12,
      image: PNG_DATA_URL,
      operationId: 'op-abc-123'
    };
    const [first, second] = await Promise.all([
      fetch(`${receiver.url}/api/capture`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      }),
      fetch(`${receiver.url}/api/capture`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      })
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstJson = (await first.json()) as { cardId: string; anchor: string };
    const secondJson = (await second.json()) as {
      cardId: string;
      anchor: string;
      idempotent_replay?: boolean;
    };
    expect(secondJson.cardId).toBe(firstJson.cardId);
    expect(secondJson.anchor).toBe(firstJson.anchor);
    expect(secondJson.idempotent_replay).toBe(true);
    expect(calls).toBe(1);
    expect(captures).toHaveLength(1);

    // WS upload followed by HTTP-binary fallback with the SAME operationId.
    const ws = new WebSocket(`ws://127.0.0.1:${receiver.port}/api/ws?token=${receiver.token}`, {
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
              meta: {
                url: 'https://example.test/ws',
                t: 30,
                image: PNG_DATA_URL,
                operationId: 'op-ws-fallback'
              },
              image: PNG_DATA_URL
            })
          );
          ws.send(Buffer.from([1, 2, 3, 4]));
          ws.send(JSON.stringify({ type: 'end' }));
        }
        if (message.type === 'saved') {
          saved = message;
          resolve();
        }
      });
    });
    ws.close();
    expect(saved?.cardId).toBeTruthy();
    const wsCardId = String(saved!.cardId);
    const callsBeforeFallback = calls;
    const meta = encodeURIComponent(
      JSON.stringify({
        url: 'https://example.test/ws',
        t: 30,
        image: PNG_DATA_URL,
        operationId: 'op-ws-fallback'
      })
    );
    const fallback = await fetch(`${receiver.url}/api/capture/binary`, {
      method: 'POST',
      headers: {
        'content-type': 'audio/webm',
        'x-studydesk-meta': meta,
        'x-studydesk-token': receiver.token
      },
      body: Buffer.from([1, 2, 3, 4])
    });
    expect(fallback.status).toBe(200);
    const fallbackJson = (await fallback.json()) as {
      cardId: string;
      idempotent_replay?: boolean;
    };
    expect(fallbackJson.cardId).toBe(wsCardId);
    expect(fallbackJson.idempotent_replay).toBe(true);
    expect(calls).toBe(callsBeforeFallback);

    // A different operationId still creates a new card.
    const other = await fetch(`${receiver.url}/api/capture`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, operationId: 'op-other' })
    });
    expect(other.status).toBe(200);
    expect(calls).toBe(callsBeforeFallback + 1);
  });

  it('returns explicit 413 JSON when per-request or concurrent memory budgets are exceeded', async () => {
    const small = await startReceiver({ maxBodyBytes: 512 });
    const tooBig = await fetch(`${small.receiver.url}/api/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-studydesk-token': small.receiver.token },
      body: JSON.stringify({ image: `data:image/png;base64,${'A'.repeat(900)}` })
    });
    expect(tooBig.status).toBe(413);
    const tooBigJson = (await tooBig.json()) as { ok: boolean; code: string; error: string };
    expect(tooBigJson).toMatchObject({ ok: false, code: 'payload_too_large' });
    expect(tooBigJson.error).toContain('单次上限');
    expect(small.captures).toHaveLength(0);

    const budgeted = await startReceiver({ maxBodyBytes: 4096, maxConcurrentBytes: 1024 });
    const ws = new WebSocket(
      `ws://127.0.0.1:${budgeted.receiver.port}/api/ws?token=${budgeted.receiver.token}`,
      { origin: 'chrome-extension://abcdef' }
    );
    const wsErrors: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        if (message.type === 'ready') {
          ws.send(
            JSON.stringify({
              type: 'start',
              mimeType: 'audio/webm',
              meta: { image: PNG_DATA_URL }
            })
          );
        }
        if (message.type === 'started') {
          ws.send(Buffer.alloc(600, 1));
          resolve();
        }
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const overBudget = await fetch(`${budgeted.receiver.url}/api/capture`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': budgeted.receiver.token
      },
      body: JSON.stringify({
        image: `data:image/png;base64,${'A'.repeat(600)}`
      })
    });
    expect(overBudget.status).toBe(413);
    const overJson = (await overBudget.json()) as { ok: boolean; code: string; error: string };
    expect(overJson).toMatchObject({ ok: false, code: 'memory_budget_exceeded' });
    expect(overJson.error).toContain('并发内存预算');
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      if (message.type === 'error') wsErrors.push(message);
    });
    ws.send(JSON.stringify({ type: 'abort' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    ws.close();
    expect(budgeted.captures).toHaveLength(0);
  });

  it('tightens CORS/Origin, echoes only allowed origins and redacts credentials in logs', async () => {
    const { receiver, logs } = await startReceiver({
      onCapture: () => {
        throw new Error(
          `boom token=${TOKEN} Bearer abc.def ?token=secret123 https://user:pass@example.test/x?token=qq`
        );
      }
    });
    const ok = await fetch(`${receiver.url}/api/health`, {
      headers: { origin: 'chrome-extension://abcdef' }
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('chrome-extension://abcdef');
    expect(ok.headers.get('access-control-allow-origin')).not.toBe('*');

    const badPrefix = await fetch(`${receiver.url}/api/notes/list`, {
      headers: { origin: 'http://127.0.0.1.evil.example' }
    });
    expect(badPrefix.status).toBe(403);
    const badOptions = await fetch(`${receiver.url}/api/capture`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' }
    });
    expect(badOptions.status).toBe(403);
    const localOrigin = await fetch(`${receiver.url}/api/notes/list`, {
      headers: { origin: 'http://localhost:5555', 'x-studydesk-token': receiver.token }
    });
    expect(localOrigin.status).toBe(501);
    expect(localOrigin.headers.get('access-control-allow-origin')).toBe('http://localhost:5555');

    const errored = await fetch(`${receiver.url}/api/capture`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': receiver.token,
        origin: 'chrome-extension://abcdef'
      },
      body: JSON.stringify({ image: PNG_DATA_URL, operationId: 'op-redact' })
    });
    expect(errored.status).toBe(422);
    const loggedText = JSON.stringify(logs);
    expect(loggedText).toContain('[redacted');
    expect(loggedText).not.toContain(TOKEN);
    expect(loggedText).not.toContain('secret123');
    expect(loggedText).not.toContain('user:pass');
    expect(loggedText).not.toContain('abc.def');
  });
});

describe('v0.7 E01–E11 + D11 extension helpers and wiring', () => {
  it('normalizes canonical lesson URLs (keeps p/v, strips tracking/hash) and matches cached covers strictly', () => {
    expect(
      normalizeLessonUrl('https://www.bilibili.com/video/BV1abc/?spm_id_from=333.999&p=2#reply')
    ).toBe(normalizeLessonUrl('https://www.bilibili.com/video/BV1abc?p=2'));
    expect(normalizeLessonUrl('https://www.bilibili.com/video/BV1abc?p=1')).not.toBe(
      normalizeLessonUrl('https://www.bilibili.com/video/BV1abc?p=2')
    );
    expect(normalizeLessonUrl('https://www.youtube.com/watch?v=abc&t=30')).toBe(
      normalizeLessonUrl('https://www.youtube.com/watch?v=abc')
    );
    const now = Date.now();
    const entry = {
      image: 'data:image/png;base64,AAAA',
      ts: now - 1000,
      tabId: 7,
      url: 'https://www.bilibili.com/video/BV1aaa/?spm_id_from=1'
    };
    expect(
      regionImageFresh({
        entry,
        tabId: 7,
        pageUrl: 'https://www.bilibili.com/video/BV1aaa',
        now
      })
    ).toBe(true);
    expect(
      regionImageFresh({
        entry,
        tabId: 8,
        pageUrl: 'https://www.bilibili.com/video/BV1aaa',
        now
      })
    ).toBe(false);
    expect(
      regionImageFresh({
        entry,
        tabId: 7,
        pageUrl: 'https://www.bilibili.com/video/BV1bbb',
        now
      })
    ).toBe(false);
    expect(
      regionImageFresh({
        entry: { ...entry, ts: now - 6 * 60 * 1000 },
        tabId: 7,
        pageUrl: 'https://www.bilibili.com/video/BV1aaa',
        now
      })
    ).toBe(false);
    expect(
      regionImageFresh({
        entry: { ...entry, tabId: null },
        tabId: 7,
        pageUrl: 'https://www.bilibili.com/video/BV1aaa',
        now
      })
    ).toBe(false);
  });

  it('probeConnection distinguishes reachable / authorized / business-ready states', async () => {
    const originalFetch = globalThis.fetch;
    let handler: (url: string) => Response | Promise<Response>;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return await handler(url);
    }) as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = originalFetch;
    });
    const settings = { receiverUrl: 'http://127.0.0.1:47821', token: 'tok' };
    const healthOk = () =>
      new Response(
        JSON.stringify({ ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    handler = (url) =>
      url.endsWith('/api/health')
        ? healthOk()
        : new Response(JSON.stringify({ ok: true, tasks: [] }), { status: 200 });
    expect((await probeConnection(settings)).state).toBe('ready');

    handler = (url) =>
      url.endsWith('/api/health')
        ? healthOk()
        : new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
    expect((await probeConnection(settings)).state).toBe('version_mismatch');

    handler = (url) =>
      url.endsWith('/api/health')
        ? healthOk()
        : new Response(JSON.stringify({ ok: false, error: 'boom' }), { status: 500 });
    expect((await probeConnection(settings)).state).toBe('degraded');

    handler = (url) => {
      if (url.endsWith('/api/health')) return healthOk();
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    };
    expect((await probeConnection(settings)).state).toBe('degraded');

    handler = (url) =>
      url.endsWith('/api/health')
        ? healthOk()
        : new Response(JSON.stringify({ ok: false, error: 'bad token' }), { status: 401 });
    expect((await probeConnection(settings)).state).toBe('unauthorized');

    handler = () => {
      throw new Error('ECONNREFUSED');
    };
    expect((await probeConnection(settings)).state).toBe('offline');
  });

  it('wires the E01–E11/D11 payload fields into background/offscreen/content/popup', () => {
    const backgroundSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/background.js'), 'utf8');
    const offscreenSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/offscreen.js'), 'utf8');
    const contentSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/content.js'), 'utf8');
    const popupSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/popup.js'), 'utf8');
    for (const needle of [
      "track: 'distill'",
      "track: 'manual'",
      'sessionId: sessionState.sessionId',
      'startedAtSeconds',
      'endedAtSeconds',
      'operationId',
      'ownerId',
      'captionsTruncated',
      'captionCoverageSeconds',
      'completedSessions',
      'cardIds',
      'verifyAutoCaptureTarget',
      'regionImageFresh',
      'closeOffscreenIfIdle'
    ]) {
      expect(backgroundSrc).toContain(needle);
    }
    for (const needle of [
      'starting',
      'ownerId',
      'operationId',
      'SD_OFFSCREEN_ABORT',
      'not_owner'
    ]) {
      expect(offscreenSrc).toContain(needle);
    }
    for (const needle of [
      'captionsTruncated',
      'captionCoverageSeconds',
      'createdAt: new Date().toISOString()'
    ]) {
      expect(contentSrc).toContain(needle);
    }
    for (const needle of [
      'hostOnly',
      'partitionKey',
      'partitionedCookiesSkipped',
      'include_all_day'
    ]) {
      const haystack =
        needle === 'include_all_day'
          ? fs.readFileSync(path.join(REPO_ROOT, 'scripts/notes-mcp-server.mjs'), 'utf8')
          : popupSrc;
      expect(haystack).toContain(needle);
    }
  });
});

// -------------------------------------------------------------------------
// PDF / PPT (P01–P07, P10, P15)
// -------------------------------------------------------------------------

interface PdfFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  routes: PluginRouteRegistry;
  plugin: PdfPptPlugin;
  setDay(day: string): void;
}

function setupPdfFixture(name: string): PdfFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-v07-pdf-${name}-`));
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
  let day = DAY;
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events: new EventBus(),
    routes,
    getDay: () => day,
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
  return {
    root,
    vaultRoot,
    store,
    tasks,
    annotations,
    routes,
    plugin,
    setDay(next: string) {
      day = next;
    }
  };
}

function makeMinimalRawPdf(): Buffer {
  const pageOne = 'BT /F1 20 Tf 72 720 Td (Page 1 Binary Tree Traversal) Tj ET';
  const pageTwo = 'BT /F1 20 Tf 72 720 Td (Page 2 Recursion and Stack) Tj ET';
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

function createPdfFile(
  filePath: string,
  pages: Array<{ top: string; bottom?: string }>
): { usedFitz: boolean } {
  const script = [
    'import sys, json, fitz',
    'out_path = sys.argv[1]',
    'pages = json.loads(sys.argv[2])',
    'doc = fitz.open()',
    'for item in pages:',
    '    page = doc.new_page(width=595, height=842)',
    '    page.insert_textbox(fitz.Rect(60, 60, 535, 240), item.get("top", ""), fontsize=14, fontname="china-s")',
    '    bottom = item.get("bottom", "")',
    '    if bottom:',
    '        page.insert_textbox(fitz.Rect(60, 520, 535, 800), bottom, fontsize=14, fontname="china-s")',
    'doc.save(out_path)',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, filePath, JSON.stringify(pages)], {
    encoding: 'utf8',
    timeout: 20_000
  });
  if (result.error || result.status !== 0 || !fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, makeMinimalRawPdf());
    return { usedFitz: false };
  }
  return { usedFitz: true };
}

function createEncryptedPdf(filePath: string): boolean {
  const script = [
    'import sys, fitz',
    'doc = fitz.open()',
    'page = doc.new_page(width=595, height=842)',
    'page.insert_textbox(fitz.Rect(60, 60, 535, 240), "encrypted content", fontsize=14)',
    'doc.save(sys.argv[1], encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="owner")',
    'doc.close()'
  ].join('\n');
  const result = spawnSync('python3', ['-c', script, filePath], {
    encoding: 'utf8',
    timeout: 20_000
  });
  return !result.error && result.status === 0 && fs.existsSync(filePath);
}

describe('v0.7 P01 bbox-only quote text', () => {
  it('never saves the page-prefix 300 chars as a bbox quote and extracts region text when possible', async () => {
    const fixture = setupPdfFixture('p01');
    const pdfPath = path.join(fixture.root, 'two-areas.pdf');
    const { usedFitz } = createPdfFile(pdfPath, [
      { top: 'TOP_SENTINEL 中序遍历概述', bottom: 'BOTTOM_FORMULA_SENTINEL 左根右' },
      { top: 'SECOND_PAGE_TOP' }
    ]);
    const imported = await fixture.plugin.service.importDocument({
      filePath: pdfPath,
      title: 'P01 讲义'
    });
    expect(imported.ok).toBe(true);
    const doc = imported.document!;
    const rendered = await fixture.plugin.service.renderPage(doc.id, 1);
    expect(rendered.ok).toBe(true);
    const pageText = rendered.pageText || '';
    expect(pageText).toContain('TOP_SENTINEL');
    const oldAutoQuote = pageText.slice(0, 300);

    const saved = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0.62, width: 1, height: 0.38 },
      note: '页底公式',
      quoteText: oldAutoQuote
    });
    expect(saved.ok).toBe(true);
    const quote = saved.excerpt!.quoteText;
    expect(quote).not.toBe(oldAutoQuote);
    expect(quote).not.toContain('TOP_SENTINEL');
    if (usedFitz) {
      expect(quote).toContain('BOTTOM_FORMULA_SENTINEL');
    }

    const explicit = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0, y: 0.62, width: 1, height: 0.38 },
      note: '用户明确输入的引文',
      quoteText: '用户手输引文'
    });
    expect(explicit.ok).toBe(true);
    expect(explicit.excerpt!.quoteText).toBe('用户手输引文');
  }, 60_000);
});

describe('v0.7 P02/P03 promote across days and after distilled', () => {
  it('reuses real card days/packIds, validates the pack, and reopens a distilled task on new excerpts', async () => {
    const fixture = setupPdfFixture('p02');
    fixture.setDay('2026-12-24');
    const pdfPath = path.join(fixture.root, 'promote.pdf');
    createPdfFile(pdfPath, [{ top: 'FIRST PAGE' }, { top: 'SECOND PAGE' }]);
    const doc = (
      await fixture.plugin.service.importDocument({ filePath: pdfPath, title: '入池讲义' })
    ).document!;
    await fixture.plugin.service.renderPage(doc.id, 1);
    await fixture.plugin.service.renderPage(doc.id, 2);
    const ex1 = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
      note: '第一张'
    });
    expect(ex1.ok).toBe(true);

    const promotedDay1 = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(promotedDay1.ok).toBe(true);
    const task1 = fixture.tasks.getTask(promotedDay1.taskId!)!;
    expect(task1.day).toBe('2026-12-24');
    expect(task1.frameCount).toBe(1);
    const buildsDay1 = buildPacks(fixture.store.listAllWithMeta());
    expect(buildsDay1).toHaveLength(1);
    expect(buildsDay1[0]!.manifest.pack).toBe(task1.packId);
    expect(buildsDay1[0]!.manifest.counts.scenes).toBe(task1.frameCount);

    // "Next day": no new excerpts -> must reuse the real pack, never fabricate a new-day pack.
    fixture.setDay('2026-12-25');
    const promotedAgain = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(promotedAgain.ok).toBe(true);
    expect(promotedAgain.taskId).toBe(task1.id);
    expect(fixture.tasks.listTasks({ kind: 'manual_notes' })).toHaveLength(1);
    expect(buildPacks(fixture.store.listAllWithMeta())).toHaveLength(1);
    expect(fixture.tasks.getTask(task1.id)!.frameCount).toBe(1);

    // New excerpt on the next day -> new pack for 2026-12-25 with only the new card.
    const ex2 = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 2,
      bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
      note: '第二天的第二张'
    });
    expect(ex2.ok).toBe(true);
    const promotedNew = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(promotedNew.ok).toBe(true);
    expect(promotedNew.taskId).not.toBe(task1.id);
    const task2 = fixture.tasks.getTask(promotedNew.taskId!)!;
    expect(task2.day).toBe('2026-12-25');
    expect(task2.packId).not.toBe(task1.packId);
    expect(task2.frameCount).toBe(1);
    const builds = buildPacks(fixture.store.listAllWithMeta());
    expect(builds).toHaveLength(2);
    const pack2 = builds.find((build) => build.manifest.pack === task2.packId)!;
    expect(pack2.manifest.counts.scenes).toBe(1);

    // P03: mark distilled, then add another excerpt -> task reopens with honest counts.
    fixture.tasks.updateTask({ id: task2.id, status: 'distilled', progress: 100 });
    expect(fixture.tasks.getTask(task2.id)!.status).toBe('distilled');
    const ex3 = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.55, y: 0.1, width: 0.3, height: 0.3 },
      note: '追加的第三张'
    });
    expect(ex3.ok).toBe(true);
    const reopened = await fixture.plugin.service.promoteToDistillTask(doc.id);
    expect(reopened.ok).toBe(true);
    expect(reopened.taskId).toBe(task2.id);
    const reopenedTask = fixture.tasks.getTask(task2.id)!;
    expect(reopenedTask.status).toBe('ready_for_agent');
    expect(reopenedTask.frameCount).toBe(2);
    expect(reopenedTask.coverageNote).toContain('重新打开');
    expect(fixture.tasks.listTasks({ kind: 'manual_notes' })).toHaveLength(2);
  }, 90_000);
});

describe('v0.7 P04 transactional excerpt save', () => {
  it('rolls back excerpt + document touch atomically and cleans the cropped image on failure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-p04-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new PdfPptStore({ dbPath: path.join(root, 'tx.db'), storeRoot: root });
    store.init();
    cleanups.push(() => store.close());
    store.insertDocument({
      id: 'txdoc',
      kind: 'pdf',
      title: 'tx',
      subject: '',
      filePath: path.join(root, 'x.pdf'),
      convertedPdfPath: null,
      pageCount: 2,
      lastPage: 1,
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z'
    });
    const db = new DatabaseSync(store.dbPath);
    db.exec(
      "CREATE TRIGGER fail_touch BEFORE UPDATE OF updated_at ON pdf_documents WHEN NEW.id = 'txdoc' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;"
    );
    db.close();
    expect(() =>
      store.insertExcerptTransactional(
        {
          id: 'txexc',
          docId: 'txdoc',
          page: 1,
          bbox: { x: 0, y: 0, width: 0.5, height: 0.5 },
          imageRelPath: 'assets/docs/txdoc/txexc.png',
          note: 'n',
          quoteText: '',
          tags: [],
          createdAt: '2026-12-24T00:00:01.000Z'
        },
        { updatedAt: '2026-12-24T00:00:01.000Z' }
      )
    ).toThrow(/injected failure/);
    expect(store.listExcerpts('txdoc')).toHaveLength(0);
    expect(store.getDocument('txdoc')!.updatedAt).toBe('2026-12-24T00:00:00.000Z');

    // Service-level: cropped image is removed when the DB write fails.
    const fixture = setupPdfFixture('p04-service');
    const pdfPath = path.join(fixture.root, 'p04.pdf');
    createPdfFile(pdfPath, [{ top: 'P04 PAGE' }]);
    const doc = (await fixture.plugin.service.importDocument({ filePath: pdfPath, title: 'P04' }))
      .document!;
    await fixture.plugin.service.renderPage(doc.id, 1);
    const spy = vi
      .spyOn(PdfPptStore.prototype, 'insertExcerptTransactional')
      .mockImplementation(() => {
        throw new Error('boom');
      });
    let failed;
    try {
      failed = await fixture.plugin.service.saveExcerpt({
        docId: doc.id,
        page: 1,
        bbox: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
        note: '会失败',
        quoteText: '用户引文'
      });
    } finally {
      spy.mockRestore();
    }
    expect(failed.ok).toBe(false);
    const docDir = fixture.store.resolveAsset(`assets/docs/${doc.id}`);
    expect(fs.readdirSync(docDir).filter((name) => name.startsWith('exc-'))).toEqual([]);
    expect(fixture.store.resolveAsset(`assets/docs/${doc.id}`)).toBeTruthy();
  }, 60_000);
});

describe('v0.7 P05 source fingerprint and versioned render caches', () => {
  it('re-probes replaced same-path files, isolates caches by version and keeps old excerpt provenance', async () => {
    const fixture = setupPdfFixture('p05');
    const pdfPath = path.join(fixture.root, 'lecture.pdf');
    createPdfFile(pdfPath, [{ top: 'V1_PAGE_ONE' }, { top: 'V1_PAGE_TWO' }]);
    const imported = await fixture.plugin.service.importDocument({
      filePath: pdfPath,
      title: '版本讲义'
    });
    const doc = imported.document!;
    expect(doc.pageCount).toBe(2);
    expect(doc.sourceFingerprint).toBeTruthy();
    const v1Fingerprint = doc.sourceFingerprint!;
    const firstRender = await fixture.plugin.service.renderPage(doc.id, 1);
    expect(firstRender.ok).toBe(true);
    expect(firstRender.pageText).toContain('V1_PAGE_ONE');
    const v1ImageRel = decodeURIComponent(new URL(firstRender.imageUrl).pathname).replace(
      /^\/+/,
      ''
    );
    const saved = await fixture.plugin.service.saveExcerpt({
      docId: doc.id,
      page: 1,
      bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
      note: '旧版摘录'
    });
    expect(saved.ok).toBe(true);
    expect(saved.excerpt!.sourceVersion).toBeTruthy();
    const oldVersion = saved.excerpt!.sourceVersion!;

    // Replace the file at the same path with a new 3-page version.
    const replacement = path.join(fixture.root, 'replacement.pdf');
    createPdfFile(replacement, [{ top: 'V2_FIRST' }, { top: 'V2_SECOND' }, { top: 'V2_THIRD' }]);
    fs.copyFileSync(replacement, pdfPath);
    const bumped = new Date(Date.now() + 5000);
    fs.utimesSync(pdfPath, bumped, bumped);
    const reimported = await fixture.plugin.service.importDocument({
      filePath: pdfPath,
      title: '版本讲义'
    });
    expect(reimported.ok).toBe(true);
    const updated = reimported.document!;
    expect(updated.pageCount).toBe(3);
    expect(updated.sourceFingerprint).not.toBe(v1Fingerprint);

    const secondRender = await fixture.plugin.service.renderPage(doc.id, 1);
    expect(secondRender.ok).toBe(true);
    expect(secondRender.pageText).toContain('V2_FIRST');
    expect(secondRender.pageText).not.toContain('V1_PAGE_ONE');
    const v2ImageRel = decodeURIComponent(new URL(secondRender.imageUrl).pathname).replace(
      /^\/+/,
      ''
    );
    expect(v2ImageRel).not.toBe(v1ImageRel);
    expect(fs.existsSync(fixture.store.resolveAsset(v1ImageRel))).toBe(true);
    expect(fs.existsSync(fixture.store.resolveAsset(v2ImageRel))).toBe(true);
    const excerptsAfter = await fixture.plugin.service.listExcerpts(doc.id);
    expect(excerptsAfter).toHaveLength(1);
    expect(excerptsAfter[0]!.sourceVersion).toBe(oldVersion);

    // Render-time detection without re-import.
    createPdfFile(replacement, [{ top: 'V3_ONLY' }]);
    fs.copyFileSync(replacement, pdfPath);
    const bumped3 = new Date(Date.now() + 15000);
    fs.utimesSync(pdfPath, bumped3, bumped3);
    const thirdRender = await fixture.plugin.service.renderPage(doc.id, 1);
    expect(thirdRender.ok).toBe(true);
    expect(thirdRender.pageText).toContain('V3_ONLY');
    const latestDoc = (await fixture.plugin.service.listDocuments()).find((d) => d.id === doc.id)!;
    expect(latestDoc.pageCount).toBe(1);
  }, 90_000);
});

describe('v0.7 P06 PPTX presentation order', () => {
  const slideXml = (marker: string) =>
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
      '  xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
      '  <p:cSld><p:spTree><p:sp><p:txBody>',
      `    <a:p><a:r><a:t>${marker}</a:t></a:r></a:p>`,
      '  </p:txBody></p:sp></p:spTree></p:cSld>',
      '</p:sld>'
    ].join('\n');

  function buildDeck(withPresentation: boolean): Buffer {
    const entries: Array<{ name: string; data: Buffer }> = [
      {
        name: '[Content_Types].xml',
        data: Buffer.from('<?xml version="1.0"?><Types xmlns="x"/>', 'utf8')
      },
      { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml('SLIDE_ONE'), 'utf8') },
      { name: 'ppt/slides/slide2.xml', data: Buffer.from(slideXml('SLIDE_TWO'), 'utf8') },
      { name: 'ppt/slides/slide3.xml', data: Buffer.from(slideXml('SLIDE_THREE'), 'utf8') }
    ];
    if (withPresentation) {
      entries.push({
        name: 'ppt/presentation.xml',
        data: Buffer.from(
          [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
            '  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
            '  <p:sldIdLst>',
            '    <p:sldId id="257" r:id="rId3"/>',
            '    <p:sldId id="258" r:id="rId1"/>',
            '    <p:sldId id="259" r:id="rId2"/>',
            '  </p:sldIdLst>',
            '</p:presentation>'
          ].join('\n'),
          'utf8'
        )
      });
      entries.push({
        name: 'ppt/_rels/presentation.xml.rels',
        data: Buffer.from(
          [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
            '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>',
            '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>',
            '  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>',
            '</Relationships>'
          ].join('\n'),
          'utf8'
        )
      });
    }
    return createZip(entries);
  }

  it('orders slides by presentation.xml sldIdLst + rels and flags unknown order when rels are missing', async () => {
    const ordered = listZipEntries(buildDeck(true));
    expect(ordered.length).toBeGreaterThan(3);
    const parsed = await import('../../src/plugins/pdf-ppt/pptx').then(
      (mod) => mod.parsePptxSlidesFromBuffer
    );
    const slides = parsed(buildDeck(true));
    expect(slides.map((slide) => slide.text)).toEqual(['SLIDE_THREE', 'SLIDE_ONE', 'SLIDE_TWO']);
    expect(slides.every((slide) => slide.orderKnown)).toBe(true);

    const fallback = parsed(buildDeck(false));
    expect(fallback.map((slide) => slide.text)).toEqual(['SLIDE_ONE', 'SLIDE_TWO', 'SLIDE_THREE']);
    expect(fallback.every((slide) => slide.orderKnown === false)).toBe(true);

    const fixture = setupPdfFixture('p06');
    const pptxPath = path.join(fixture.root, 'no-rels.pptx');
    fs.writeFileSync(pptxPath, buildDeck(false));
    const pptStore = new PdfPptStore({
      dbPath: fixture.store.dbPath,
      storeRoot: fixture.store.root
    });
    pptStore.init();
    cleanups.push(() => pptStore.close());
    const renderer = new DocumentRenderer(pptStore);
    const text = await renderer.readPageText(
      {
        id: 'doc-pptx-order',
        kind: 'pptx',
        title: '无关系课件',
        subject: '',
        filePath: pptxPath,
        convertedPdfPath: null,
        pageCount: 3,
        lastPage: 1,
        excerptCount: 0,
        createdAt: '',
        updatedAt: '',
        sourceFingerprint: null
      },
      1
    );
    expect(text.text).toContain('幻灯片顺序未知');
    expect(text.text).toContain('SLIDE_ONE');
  }, 60_000);
});

describe('v0.7 P07 bounded render pool + in-flight coalescing', () => {
  it('limits concurrent tasks to the pool limit with FIFO order', async () => {
    const pool = new RenderPool(2);
    let running = 0;
    let maxRunning = 0;
    const started: number[] = [];
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        pool.run(async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          started.push(index);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running -= 1;
          return index;
        })
      )
    );
    expect(results).toEqual([0, 1, 2, 3, 4, 5]);
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxRunning).toBe(2);
    expect(pool.activeCount).toBe(0);
    expect(pool.pendingCount).toBe(0);
  });

  it('coalesces concurrent same (docId, page, version) renders and uses unique temp names', async () => {
    const fixture = setupPdfFixture('p07');
    const pdfPath = path.join(fixture.root, 'render.pdf');
    createPdfFile(pdfPath, [{ top: 'POOL PAGE ONE' }, { top: 'POOL PAGE TWO' }]);
    const doc = (await fixture.plugin.service.importDocument({ filePath: pdfPath, title: 'P07' }))
      .document!;
    const renderer = new DocumentRenderer(
      new PdfPptStore({ dbPath: fixture.store.dbPath, storeRoot: fixture.store.root })
    );
    const pptStore = (renderer as unknown as { store: PdfPptStore }).store;
    pptStore.init();
    cleanups.push(() => pptStore.close());
    expect(renderer.renderPoolStats().limit).toBe(2);
    let calls = 0;
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      renderPdfPageImage: (...args: unknown[]) => Promise<{ ok: boolean; imageRelPath: string }>;
    };
    const original = internals.renderPdfPageImageNow.bind(renderer);
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return await original(...args);
    };
    const version = crypto
      .createHash('sha256')
      .update(doc.sourceFingerprint ?? 'unknown')
      .digest('hex')
      .slice(0, 12);
    const [first, second] = await Promise.all([
      internals.renderPdfPageImage(pdfPath, doc.id, 2, version),
      internals.renderPdfPageImage(pdfPath, doc.id, 2, version)
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.imageRelPath).toBe(second.imageRelPath);
    expect(calls).toBe(1);
    const pagesDir = path.dirname(pptStore.resolveAsset(first.imageRelPath));
    expect(fs.readdirSync(pagesDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  }, 60_000);
});

describe('v0.7 P10 error kind classification', () => {
  it('classifies password / corrupt / missing_tool / other from tool text', () => {
    expect(classifyPdfErrorText('Command Line Error: Incorrect password')).toBe('password');
    expect(classifyPdfErrorText('fitz-needs-pass: encrypted PDF requires password')).toBe(
      'password'
    );
    expect(classifyPdfErrorText("Syntax Error: Couldn't find trailer dictionary")).toBe('corrupt');
    expect(classifyPdfErrorText('fitz-open-failed: Failed to open file')).toBe('corrupt');
    expect(classifyPdfErrorText('系统未找到 python3（未安装或不在 PATH 中）')).toBe('missing_tool');
    expect(classifyPdfErrorText('command exited with status 1')).toBe('other');
  });

  it('reports password-protected and corrupt PDFs distinctly (no poppler install hint for password)', async () => {
    const fixture = setupPdfFixture('p10');
    const corruptPath = path.join(fixture.root, 'not-a.pdf');
    fs.writeFileSync(corruptPath, Buffer.from('this is definitely not a pdf file'));
    const corruptProbe = await probePdfPageCount(corruptPath);
    expect(corruptProbe.ok).toBe(false);
    if (!corruptProbe.ok) {
      expect(corruptProbe.errorKind).toBe('corrupt');
      expect(corruptProbe.error).toContain('损坏');
    }
    const corruptImport = await fixture.plugin.service.importDocument({
      filePath: corruptPath,
      title: '损坏文件'
    });
    expect(corruptImport.ok).toBe(false);
    expect(corruptImport.error).toContain('损坏');
    expect(corruptImport.error).not.toContain('brew install poppler');

    const encryptedPath = path.join(fixture.root, 'encrypted.pdf');
    const createdEncrypted = createEncryptedPdf(encryptedPath);
    if (createdEncrypted) {
      const probe = await probePdfPageCount(encryptedPath);
      expect(probe.ok).toBe(false);
      if (!probe.ok) {
        expect(probe.errorKind).toBe('password');
        expect(probe.error).toContain('密码');
        expect(probe.error).not.toContain('poppler');
      }
      const imported = await fixture.plugin.service.importDocument({
        filePath: encryptedPath,
        title: '加密文件'
      });
      expect(imported.ok).toBe(false);
      expect(imported.error).toContain('密码');
      expect(imported.error).not.toContain('brew install poppler');
    }
    const corruptPptx = path.join(fixture.root, 'broken.pptx');
    fs.writeFileSync(corruptPptx, Buffer.from('not a zip at all'));
    const pptxImport = await fixture.plugin.service.importDocument({
      filePath: corruptPptx,
      title: '坏 PPTX'
    });
    expect(pptxImport.ok).toBe(false);
    expect(pptxImport.error).toContain('损坏');
  }, 60_000);
});

describe('v0.7 P15 old .ppt Quick Look preview honesty', () => {
  it('marks previewOnly/pageCountUnknown and refuses to pretend the deck is one page', async () => {
    const fixture = setupPdfFixture('p15');
    const pptStore = new PdfPptStore({
      dbPath: fixture.store.dbPath,
      storeRoot: fixture.store.root
    });
    pptStore.init();
    cleanups.push(() => pptStore.close());
    const dummyPpt = path.join(fixture.root, 'old.ppt');
    fs.writeFileSync(dummyPpt, 'dummy ppt');
    const inserted = pptStore.insertDocument({
      id: 'ppt-preview-doc',
      kind: 'ppt',
      title: '旧版课件',
      subject: '',
      filePath: dummyPpt,
      convertedPdfPath: null,
      pageCount: 1,
      lastPage: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sourceFingerprint: fileFingerprint(dummyPpt) ?? '0:0',
      previewOnly: true,
      pageCountUnknown: true
    });
    expect(inserted.previewOnly).toBe(true);
    expect(inserted.pageCountUnknown).toBe(true);
    const listed = await fixture.plugin.service.listDocuments();
    expect(listed.find((doc) => doc.id === 'ppt-preview-doc')).toMatchObject({
      previewOnly: true,
      pageCountUnknown: true
    });
    const beyondCover = await fixture.plugin.service.renderPage('ppt-preview-doc', 2);
    expect(beyondCover.ok).toBe(false);
    expect(beyondCover.previewOnly).toBe(true);
    expect(beyondCover.error).toContain('封面预览');
    expect(beyondCover.error).toContain('总页数未知');
    expect(beyondCover.error).not.toContain('共 1 页');
  }, 60_000);
});
