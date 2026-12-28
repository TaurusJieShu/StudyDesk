import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { StudyStore } from '../../src/entities/store/studyStore';
import { lintNoteDraft } from '../../src/entities/notes/noteLint';
import {
  buildTimelineAlignment,
  buildVisualOutline,
  computeFrameSetId,
  selectNearestFrame,
  type AlignmentFrame,
  type AlignmentPack
} from '../../src/entities/vpm/alignment';
import {
  createLocalOcrProvider,
  OCR_ADVISORY,
  type LocalOcrProvider,
  type LocalOcrStatus,
  type OcrFrameResult
} from '../../src/entities/vpm/localOcr';
import {
  VpmService,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { listZipEntries, readZipEntry } from '../../src/plugins/pdf-ppt/pptx';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD_OCR_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-ocr-helper.mjs');
const RESOURCES_OCR_HELPER = path.join(REPO_ROOT, 'resources', 'ocr-macos');
const SAMPLE_TEXT_FRAME = path.join(
  REPO_ROOT,
  'tests',
  'fixtures',
  'vault-sample',
  'assets',
  '2026-12-24',
  '20261224-224420-2e9c.png'
);
const HAS_MACOS_VISION = process.platform === 'darwin' && fs.existsSync('/usr/bin/swiftc');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DAY = '2026-12-24';
const COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const COURSE_URL = 'http://127.0.0.1:55111/course.html';
const FIXED_NOW = 1766587800;
const SECRET_FOREGROUND_TOKEN = 'SECRET_W41_FOREGROUND_NOTE_TOKEN_XYZ';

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

interface VpmEnv {
  root: string;
  store: StudyStore;
  vpmStore: VpmStore;
  service: VpmService;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // best effort temp cleanup
    }
  }
});

function createVpmEnv(options: { ocrProvider?: LocalOcrProvider } = {}): VpmEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v075-ocr-align-'));
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const service = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports'),
    nowSeconds: () => FIXED_NOW,
    ...(options.ocrProvider ? { ocrProvider: options.ocrProvider } : {})
  });
  cleanups.push(() => {
    vpmStore.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, vpmStore, service };
}

function unavailableOcrStatus(reason = '测试注入的未配置 OCR provider。'): LocalOcrStatus {
  return {
    available: false,
    configured: false,
    provider: 'none',
    engine: 'none',
    binaryPath: null,
    reason
  };
}

function availableOcrStatus(overrides: Partial<LocalOcrStatus> = {}): LocalOcrStatus {
  return {
    available: true,
    configured: true,
    provider: 'local',
    engine: 'macos-vision',
    binaryPath: '/tmp/fake-ocr-macos',
    ...overrides
  };
}

type RecognizeCall = {
  imagePath: string;
  options: { fast?: boolean; langs?: string[]; timeoutMs?: number } | undefined;
};

interface MockOcrProvider extends LocalOcrProvider {
  calls: RecognizeCall[];
}

function makeMockOcrProvider(
  status: LocalOcrStatus,
  result?: Partial<OcrFrameResult> | ((imagePath: string) => Partial<OcrFrameResult>)
): MockOcrProvider {
  const calls: RecognizeCall[] = [];
  const recognizeFile = async (
    imagePath: string,
    options?: { fast?: boolean; langs?: string[]; timeoutMs?: number }
  ): Promise<OcrFrameResult> => {
    calls.push({ imagePath, options });
    const base: OcrFrameResult = status.available
      ? {
          configured: true,
          ok: true,
          provider: 'local',
          engine: status.engine,
          model: 'VNRecognizeTextRequest-accurate',
          text: '二叉树的中序遍历',
          lines: [{ text: '二叉树的中序遍历', confidence: 0.97, box: [0.1, 0.2, 0.5, 0.08] }],
          size: { width: 1480, height: 784 },
          elapsed_ms: 12,
          advisory: OCR_ADVISORY
        }
      : {
          configured: false,
          ok: false,
          provider: 'none',
          engine: 'none',
          model: null,
          text: '',
          lines: [],
          size: null,
          elapsed_ms: 0,
          advisory: OCR_ADVISORY,
          reason: status.reason
        };
    const patch = typeof result === 'function' ? result(imagePath) : result;
    return { ...base, ...(patch ?? {}) };
  };
  return { calls, status: () => status, recognizeFile };
}

interface SeedCard {
  id: string;
  anchorSeconds: number;
  created: string;
  png?: Buffer;
}

const DEFAULT_CARDS: SeedCard[] = [
  { id: '20261224-224420-2e9c', anchorSeconds: 3, created: '2026-12-24T22:44:20.789+08:00' },
  { id: '20261224-224421-b13e', anchorSeconds: 14, created: '2026-12-24T22:44:21.085+08:00' },
  { id: '20261224-224421-092f', anchorSeconds: 26, created: '2026-12-24T22:44:21.528+08:00' }
];

function seedPack(
  env: VpmEnv,
  cards: SeedCard[] = DEFAULT_CARDS
): { pack: string; cardIds: string[] } {
  for (const card of cards) {
    env.store.saveCard({
      id: card.id,
      day: DAY,
      created: card.created,
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: card.anchorSeconds,
      width: 740,
      height: 392,
      note: '',
      durationSeconds: 36,
      png: card.png ?? TINY_PNG
    });
  }
  const transcriptCardId = cards[cards.length - 1]!.id;
  const audio = env.store.writeAudio(DAY, transcriptCardId, Buffer.from('RIFF-wav'));
  env.store.setTranscript(DAY, transcriptCardId, TRANSCRIPT, audio, {
    audioWindowStart: 0,
    audioDurationSeconds: 30,
    transcriptSource: 'whisper-cli · ggml-large-v3-q5_0.bin'
  });
  const packs = env.service.listPacks().packs;
  return { pack: packs[0]!.pack, cardIds: cards.map((card) => card.id) };
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Mirrors VpmService.alignmentFrames so tests can recompute the expected id independently. */
function expectedFrameSetId(env: VpmEnv): string {
  const frames: AlignmentFrame[] = env.store
    .listAllWithMeta()
    .filter((card) => card.audioOnly !== true && card.hasImage !== false)
    .sort((a, b) => a.anchorSeconds - b.anchorSeconds || a.id.localeCompare(b.id))
    .map((card) => ({
      cardId: card.id,
      sampledT: card.anchorSeconds,
      imageSha256: sha256Hex(fs.readFileSync(env.store.resolveAsset(card.image)))
    }));
  return computeFrameSetId(frames);
}

const ALIGNMENT_FRAMES: AlignmentFrame[] = [
  { cardId: 'card-a', sampledT: 3, imageSha256: 'a'.repeat(64) },
  { cardId: 'card-b', sampledT: 14, imageSha256: 'b'.repeat(64) },
  { cardId: 'card-c', sampledT: 26, imageSha256: 'c'.repeat(64) }
];

function sampleAlignmentPack(overrides: Partial<AlignmentPack> = {}): AlignmentPack {
  return {
    pack: 'a'.repeat(32),
    durationS: 36,
    frames: ALIGNMENT_FRAMES,
    segments: [
      { index: 0, segmentId: 'seg-0', start: 0, end: 2, text: '开场' },
      { index: 1, segmentId: 'seg-1', start: 3, end: 5, text: '中序遍历口诀' },
      { index: 2, segmentId: 'seg-2', start: 11, end: 13, text: '先左子树' },
      { index: 3, segmentId: 'seg-3', start: 13, end: 16, text: '跨边界句' },
      { index: 4, segmentId: 'seg-4', start: 26, end: 28, text: '递归实现' },
      { index: 5, segmentId: 'seg-5', start: 30, end: 34, text: '收尾' }
    ],
    ...overrides
  };
}

describe('alignment: computeFrameSetId', () => {
  it('is a deterministic 16-hex SHA-256 prefix over ordered frame tuples', () => {
    const first = computeFrameSetId(ALIGNMENT_FRAMES);
    const second = computeFrameSetId(ALIGNMENT_FRAMES.map((frame) => ({ ...frame })));
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(first);
    expect(computeFrameSetId([])).toMatch(/^[0-9a-f]{16}$/);
    expect(computeFrameSetId([])).toBe(computeFrameSetId([]));
  });

  it('changes when a frame is deleted, re-sampled (sampledT) or its image hash changes', () => {
    const base = computeFrameSetId(ALIGNMENT_FRAMES);
    const deleted = computeFrameSetId(ALIGNMENT_FRAMES.slice(0, 2));
    const resampledT = computeFrameSetId(
      ALIGNMENT_FRAMES.map((frame, index) => (index === 1 ? { ...frame, sampledT: 15 } : frame))
    );
    const newImage = computeFrameSetId(
      ALIGNMENT_FRAMES.map((frame, index) =>
        index === 2 ? { ...frame, imageSha256: 'd'.repeat(64) } : frame
      )
    );
    expect(new Set([base, deleted, resampledT, newImage]).size).toBe(4);
  });

  it('changes when frames are reordered', () => {
    const reordered = [ALIGNMENT_FRAMES[2]!, ALIGNMENT_FRAMES[0]!, ALIGNMENT_FRAMES[1]!];
    expect(computeFrameSetId(reordered)).not.toBe(computeFrameSetId(ALIGNMENT_FRAMES));
  });
});

describe('alignment: selectNearestFrame', () => {
  const frames = [
    { cardId: 'card-b', sampledT: 14 },
    { cardId: 'card-c', sampledT: 14 },
    { cardId: 'card-a', sampledT: 3 },
    { cardId: 'card-d', sampledT: 26 }
  ];

  it('picks the nearest sampled frame and reports same-second ties sorted by cardId', () => {
    const exactTie = selectNearestFrame(frames, 14);
    expect(exactTie?.frame.cardId).toBe('card-b');
    expect(exactTie?.candidateCardIds).toEqual(['card-b', 'card-c']);
    expect(exactTie?.ties).toEqual(['card-b', 'card-c']);
    expect(exactTie?.deltaS).toBe(0);

    const nearest = selectNearestFrame(frames, 19.5);
    expect(nearest?.frame.cardId).toBe('card-b');
    expect(nearest?.deltaS).toBe(5.5);
    expect(nearest?.ties).toEqual(['card-b', 'card-c']);
  });

  it('reports every tied candidate and returns null for an empty frame list', () => {
    const midpointTie = selectNearestFrame(
      [
        { cardId: 'card-a', sampledT: 3 },
        { cardId: 'card-b', sampledT: 14 }
      ],
      8.5
    );
    expect(midpointTie?.frame.cardId).toBe('card-a');
    expect(midpointTie?.ties).toEqual(['card-a', 'card-b']);
    expect(midpointTie?.deltaS).toBe(5.5);
    expect(selectNearestFrame([], 10)).toBeNull();
  });
});

describe('alignment: buildTimelineAlignment', () => {
  it('maps each speech segment to its nearest sampled frame by midpoint with delta_s', () => {
    const pack = sampleAlignmentPack();
    const alignment = buildTimelineAlignment(pack);
    expect(alignment.pack).toBe(pack.pack);
    expect(alignment.frame_set_id).toBe(computeFrameSetId(pack.frames));
    expect(alignment.frame_count).toBe(3);
    expect(alignment.segment_count).toBe(6);
    expect(alignment.matched_count).toBe(6);
    expect(alignment.unmatched_count).toBe(0);
    expect(
      alignment.items.map((item) => [item.index, item.card_id, item.sampled_t, item.delta_s])
    ).toEqual([
      [0, 'card-a', 3, 2],
      [1, 'card-a', 3, 1],
      [2, 'card-b', 14, 2],
      [3, 'card-b', 14, 0.5],
      [4, 'card-c', 26, 1],
      [5, 'card-c', 26, 6]
    ]);
    expect(alignment.items[0]!.midpoint_s).toBe(1);
    expect(alignment.items[0]!.matched).toBe(true);
    expect(alignment.items[2]!.midpoint_s).toBe(12);
  });

  it('reports matched=false with null frame fields when the pack has no sampled frames', () => {
    const alignment = buildTimelineAlignment(sampleAlignmentPack({ frames: [] }));
    expect(alignment.frame_count).toBe(0);
    expect(alignment.matched_count).toBe(0);
    expect(alignment.unmatched_count).toBe(6);
    for (const item of alignment.items) {
      expect(item.matched).toBe(false);
      expect(item.card_id).toBeNull();
      expect(item.sampled_t).toBeNull();
      expect(item.delta_s).toBeNull();
      expect(item.candidate_card_ids).toEqual([]);
      expect(item.ties).toEqual([]);
    }
  });

  it('surfaces tied candidate card ids for same-timestamp frames', () => {
    const alignment = buildTimelineAlignment(
      sampleAlignmentPack({
        frames: [
          { cardId: 'card-z', sampledT: 10, imageSha256: 'z'.repeat(64) },
          { cardId: 'card-y', sampledT: 10, imageSha256: 'y'.repeat(64) }
        ],
        segments: [{ index: 0, segmentId: 'seg-0', start: 8, end: 12, text: '平局' }]
      })
    );
    expect(alignment.items[0]).toMatchObject({
      card_id: 'card-y',
      sampled_t: 10,
      delta_s: 0,
      candidate_card_ids: ['card-y', 'card-z'],
      ties: ['card-y', 'card-z']
    });
  });
});

describe('alignment: buildVisualOutline', () => {
  it('attributes speech by midpoint into [sampled_t, next_sampled_t) spans', () => {
    const outline = buildVisualOutline(sampleAlignmentPack());
    expect(outline.frame_count).toBe(3);
    expect(outline.spans.map((span) => [span.card_id, span.span_start_s, span.span_end_s])).toEqual(
      [
        ['card-a', 3, 14],
        ['card-b', 14, 26],
        ['card-c', 26, 36]
      ]
    );
    expect(outline.spans[0]!.segments.map((segment) => segment.index)).toEqual([1, 2]);
    expect(outline.spans[1]!.segments.map((segment) => segment.index)).toEqual([3]);
    expect(outline.spans[2]!.segments.map((segment) => segment.index)).toEqual([4, 5]);
    expect(outline.spans.map((span) => span.speech_count)).toEqual([2, 1, 2]);
    expect(outline.spans.map((span) => span.speech_seconds)).toEqual([4, 3, 6]);
    expect(outline.framed_segment_count).toBe(5);
    expect(outline.unframed_count).toBe(1);
    expect(outline.unframed_speech.map((item) => item.index)).toEqual([0]);
  });

  it('flags crosses_boundary for speech segments straddling a sampled-frame boundary', () => {
    const outline = buildVisualOutline(sampleAlignmentPack());
    const spanA = outline.spans[0]!;
    const spanB = outline.spans[1]!;
    const spanC = outline.spans[2]!;
    expect(spanA.segments.find((segment) => segment.index === 2)?.crosses_boundary).toBe(false);
    expect(spanB.segments[0]!.index).toBe(3);
    expect(spanB.segments[0]!.crosses_boundary).toBe(true);
    expect(spanB.segments[0]!.midpoint_delta_s).toBe(0.5);
    expect(spanB.crosses_boundary_count).toBe(1);
    expect(spanC.segments[0]!.crosses_boundary).toBe(false);
    expect(spanA.crosses_boundary_count).toBe(0);
  });

  it('lists speech before the first sampled frame as unframed_speech', () => {
    const outline = buildVisualOutline(sampleAlignmentPack());
    expect(outline.unframed_speech).toHaveLength(1);
    expect(outline.unframed_speech[0]).toMatchObject({
      index: 0,
      segment_id: 'seg-0',
      midpoint_s: 1,
      reason: 'before_first_frame'
    });
    expect(outline.frame_set_id).toBe(computeFrameSetId(ALIGNMENT_FRAMES));
  });

  it('lists every speech segment as unframed when the pack has no sampled frames', () => {
    const outline = buildVisualOutline(sampleAlignmentPack({ frames: [] }));
    expect(outline.spans).toEqual([]);
    expect(outline.framed_segment_count).toBe(0);
    expect(outline.unframed_count).toBe(6);
    expect(outline.unframed_speech.every((item) => item.reason === 'no_frames')).toBe(true);
  });

  it('closes the last span at duration_s, or leaves it open-ended when duration is unknown', () => {
    const withDuration = buildVisualOutline(sampleAlignmentPack({ durationS: 36 }));
    expect(withDuration.spans[2]!.span_end_s).toBe(36);
    const unknown = buildVisualOutline(sampleAlignmentPack({ durationS: null }));
    expect(unknown.spans[2]!.span_end_s).toBeNull();
    expect(unknown.spans[2]!.segments.map((segment) => segment.index)).toEqual([4, 5]);
  });

  it('reports speech after a known duration as unframed (after_duration)', () => {
    const outline = buildVisualOutline(
      sampleAlignmentPack({
        durationS: 10,
        frames: [{ cardId: 'card-a', sampledT: 3, imageSha256: 'a'.repeat(64) }],
        segments: [{ index: 0, segmentId: 'seg-0', start: 11, end: 13, text: '已超出时长' }]
      })
    );
    expect(outline.spans[0]!.span_end_s).toBe(10);
    expect(outline.unframed_speech[0]).toMatchObject({ index: 0, reason: 'after_duration' });
  });
});

describe('VpmService: frame_set_id, OCR manifest status and ocrFrame wiring', () => {
  it('getManifest exposes frame_set_id and an honest unconfigured OCR capability', () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    const manifest = env.service.getManifest(seeded.pack);
    expect(manifest.frame_set_id).toMatch(/^[0-9a-f]{16}$/);
    expect(manifest.frame_set_id).toBe(expectedFrameSetId(env));
    expect(manifest.capabilities.ocr).toBe(false);
    expect(manifest.ocr).toMatchObject({
      available: false,
      configured: false,
      provider: 'none',
      engine: 'none',
      advisory: OCR_ADVISORY
    });
    expect(String(manifest.ocr.reason)).toContain('未配置');
    expect(manifest.limitations.join('\n')).toContain('未配置 OCR');
  });

  it('getManifest reflects an available injected OCR provider and drops the stale unconfigured claim', () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(availableOcrStatus()) });
    const seeded = seedPack(env);
    const manifest = env.service.getManifest(seeded.pack);
    expect(manifest.capabilities.ocr).toBe(true);
    expect(manifest.ocr).toMatchObject({
      available: true,
      configured: true,
      provider: 'local',
      engine: 'macos-vision'
    });
    expect(manifest.ocr.reason).toBeUndefined();
    expect(manifest.limitations.join('\n')).not.toContain('未配置 OCR');
    expect(manifest.limitations.join('\n')).toContain('OCR 可用');
  });

  it('frame_set_id changes immediately when a card image is re-sampled or a frame is deleted', () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    const initial = env.service.getManifest(seeded.pack).frame_set_id;
    const firstCard = env.store.readCardWithMeta(seeded.cardIds[0]!)!;
    fs.writeFileSync(
      env.store.resolveAsset(firstCard.image),
      Buffer.from('re-sampled-image-bytes')
    );
    const resampled = env.service.getManifest(seeded.pack).frame_set_id;
    expect(resampled).not.toBe(initial);
    expect(resampled).toBe(expectedFrameSetId(env));
    expect(env.store.deleteCard(DAY, seeded.cardIds[1]!, { force: true })).toBe(true);
    const afterDelete = env.service.getManifest(seeded.pack).frame_set_id;
    expect(afterDelete).not.toBe(resampled);
    expect(afterDelete).not.toBe(initial);
  });

  it('ocrFrame keeps a synchronous configured:false fallback when the provider is unavailable', async () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    const ocr = env.service.ocrFrame({ pack: seeded.pack, t: 26 });
    expect(ocr).not.toBeInstanceOf(Promise);
    expect(ocr).toMatchObject({
      text: '',
      model: null,
      provider: 'none',
      engine: 'none',
      configured: false,
      ok: false,
      lines: [],
      advisory: OCR_ADVISORY,
      pack: seeded.pack,
      t: 26
    });
    expect(String((ocr as Record<string, unknown>).reason)).toContain('未配置 OCR');
    const rpcResult = (await env.service.rpc('ocr_frame', {
      pack: seeded.pack,
      t: 26
    })) as Record<string, unknown>;
    expect(rpcResult).toMatchObject({ configured: false, provider: 'none', text: '' });
  });

  it('ocrFrame with an injected provider runs OCR on the nearest sampled frame with full metadata', async () => {
    const provider = makeMockOcrProvider(availableOcrStatus());
    const env = createVpmEnv({ ocrProvider: provider });
    const seeded = seedPack(env);
    const ocr = (await env.service.ocrFrame({ pack: seeded.pack, t: 10 })) as Record<
      string,
      unknown
    >;
    expect(ocr).toMatchObject({
      pack: seeded.pack,
      t: 10,
      card_id: '20261224-224421-b13e',
      candidate_card_ids: ['20261224-224421-b13e'],
      ties: [],
      sampled_t: 14,
      sampled_delta_s: 4,
      configured: true,
      ok: true,
      provider: 'local',
      engine: 'macos-vision',
      model: 'VNRecognizeTextRequest-accurate',
      text: '二叉树的中序遍历',
      size: { width: 1480, height: 784 },
      elapsed_ms: 12,
      advisory: OCR_ADVISORY
    });
    expect(ocr.lines).toEqual([
      { text: '二叉树的中序遍历', confidence: 0.97, box: [0.1, 0.2, 0.5, 0.08] }
    ]);
    expect(String(ocr.sampling_note)).toContain('最近采样点是 14s');
    expect(provider.calls).toHaveLength(1);
    const card = env.store.readCardWithMeta('20261224-224421-b13e')!;
    expect(provider.calls[0]!.imagePath).toBe(env.store.resolveAsset(card.image));
    expect(fs.existsSync(provider.calls[0]!.imagePath)).toBe(true);
  });

  it('ocrFrame tie-breaks same-second frames like get_frame_at and honors explicit card_id', async () => {
    const provider = makeMockOcrProvider(availableOcrStatus());
    const env = createVpmEnv({ ocrProvider: provider });
    const seeded = seedPack(env, [
      { id: '20261224-224421-aaaa', anchorSeconds: 14, created: '2026-12-24T22:44:21.100+08:00' },
      { id: '20261224-224421-bbbb', anchorSeconds: 14, created: '2026-12-24T22:44:21.200+08:00' }
    ]);
    const frame = env.service.getFrameAt({ pack: seeded.pack, t: 14 });
    expect(frame.meta.card_id).toBe('20261224-224421-aaaa');
    expect(frame.meta.ties).toEqual(['20261224-224421-aaaa', '20261224-224421-bbbb']);
    const auto = (await env.service.ocrFrame({ pack: seeded.pack, t: 14 })) as Record<
      string,
      unknown
    >;
    expect(auto.card_id).toBe('20261224-224421-aaaa');
    expect(auto.ties).toEqual(['20261224-224421-aaaa', '20261224-224421-bbbb']);
    expect(String(auto.sampling_note)).toContain('平局');
    const explicit = (await env.service.ocrFrame({
      pack: seeded.pack,
      t: 14,
      card_id: '20261224-224421-bbbb'
    })) as Record<string, unknown>;
    expect(explicit.card_id).toBe('20261224-224421-bbbb');
    expect(explicit.selection).toBe('card_id');
    expect(explicit.ties).toEqual([]);
    expect(provider.calls).toHaveLength(2);
  });

  it('ocrFrame propagates provider failure as configured:true ok:false without throwing', async () => {
    const provider = makeMockOcrProvider(availableOcrStatus(), {
      ok: false,
      configured: true,
      provider: 'local',
      text: '',
      lines: [],
      reason: 'cannot decode image: fixture'
    });
    const env = createVpmEnv({ ocrProvider: provider });
    const seeded = seedPack(env);
    const ocr = (await env.service.ocrFrame({ pack: seeded.pack, t: 3 })) as Record<
      string,
      unknown
    >;
    expect(ocr).toMatchObject({
      configured: true,
      ok: false,
      provider: 'local',
      engine: 'macos-vision',
      text: '',
      lines: [],
      reason: 'cannot decode image: fixture',
      sampled_t: 3,
      sampled_delta_s: 0,
      card_id: '20261224-224420-2e9c',
      advisory: OCR_ADVISORY
    });
  });

  it('ocrFrame turns provider exceptions into a structured local failure', async () => {
    const provider = makeMockOcrProvider(availableOcrStatus());
    provider.recognizeFile = async () => {
      throw new Error('spawn exploded');
    };
    const env = createVpmEnv({ ocrProvider: provider });
    const seeded = seedPack(env);
    const ocr = (await env.service.ocrFrame({ pack: seeded.pack, t: 3 })) as Record<
      string,
      unknown
    >;
    expect(ocr.configured).toBe(true);
    expect(ocr.ok).toBe(false);
    expect(ocr.provider).toBe('local');
    expect(String(ocr.reason)).toContain('spawn exploded');
    expect(ocr.advisory).toBe(OCR_ADVISORY);
  });

  it('ocrFrame forwards optional fast/langs/timeout_ms to the provider', async () => {
    const provider = makeMockOcrProvider(availableOcrStatus());
    const env = createVpmEnv({ ocrProvider: provider });
    const seeded = seedPack(env);
    await env.service.ocrFrame({
      pack: seeded.pack,
      t: 3,
      fast: true,
      langs: ['zh-Hans', 'en-US'],
      timeout_ms: 4500
    });
    expect(provider.calls[0]!.options).toEqual({
      fast: true,
      langs: ['zh-Hans', 'en-US'],
      timeoutMs: 4500
    });
  });

  it('rpc(ocr_frame) resolves the configured provider result', async () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(availableOcrStatus()) });
    const seeded = seedPack(env);
    const result = (await env.service.rpc('ocr_frame', {
      pack: seeded.pack,
      t: 14
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      configured: true,
      ok: true,
      provider: 'local',
      card_id: '20261224-224421-b13e',
      sampled_t: 14,
      sampled_delta_s: 0,
      text: '二叉树的中序遍历'
    });
  });

  it('getAlignment + rpc(get_alignment) expose timeline and visual_outline with frame_set_id', async () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    const alignment = env.service.getAlignment(seeded.pack) as {
      frame_set_id: string;
      stale: boolean;
      timeline: { frame_set_id: string; items: unknown[]; segment_count: number };
      visual_outline: { frame_set_id: string; spans: unknown[]; unframed_speech: unknown[] };
    };
    expect(alignment.stale).toBe(false);
    expect(alignment.frame_set_id).toBe(expectedFrameSetId(env));
    expect(alignment.timeline.frame_set_id).toBe(alignment.frame_set_id);
    expect(alignment.visual_outline.frame_set_id).toBe(alignment.frame_set_id);
    expect(alignment.timeline.segment_count).toBe(13);
    expect(alignment.timeline.items).toHaveLength(13);
    expect(alignment.visual_outline.spans).toHaveLength(3);
    expect(alignment.visual_outline.unframed_speech).toHaveLength(1);
    const rpcAlignment = (await env.service.rpc('get_alignment', {
      pack: seeded.pack
    })) as typeof alignment;
    expect(rpcAlignment.frame_set_id).toBe(alignment.frame_set_id);
    expect(rpcAlignment.timeline.segment_count).toBe(13);
  });

  it('getAlignment stale guard withholds alignment when frame_set_id does not match', async () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    const alignment = env.service.getAlignment(seeded.pack) as { frame_set_id: string };
    const wrong = alignment.frame_set_id === '0'.repeat(16) ? '1'.repeat(16) : '0'.repeat(16);
    const stale = env.service.getAlignment(seeded.pack, { frame_set_id: wrong }) as Record<
      string,
      unknown
    >;
    expect(stale).toMatchObject({
      stale: true,
      frame_set_id: alignment.frame_set_id,
      expected_frame_set_id: wrong,
      timeline: null,
      visual_outline: null
    });
    expect(String(stale.note)).toContain('stale');
    const fresh = env.service.getAlignment(seeded.pack, {
      frame_set_id: alignment.frame_set_id
    }) as Record<string, unknown>;
    expect(fresh.stale).toBe(false);
    const viaRpc = (await env.service.rpc('get_alignment', {
      pack: seeded.pack,
      frame_set_id: wrong
    })) as Record<string, unknown>;
    expect(viaRpc.stale).toBe(true);
  });
});

describe('VpmService: review bundle alignment files and M01 privacy', () => {
  it('includes timeline.json + visual_outline.json + frame_set_id without leaking foreground_note', () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(unavailableOcrStatus()) });
    const seeded = seedPack(env);
    env.store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: `# 私密随堂稿\n\n${SECRET_FOREGROUND_TOKEN}`
    });
    const descriptor = env.service.createReviewBundle(seeded.pack);
    const zip = env.service.exportZip(String(descriptor.id));
    const entries = listZipEntries(zip.buffer);
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'index.html',
        'manifest.json',
        'timeline.json',
        'visual_outline.json',
        'transcript.json',
        'scenes.json',
        'checksums.json'
      ])
    );
    for (const entry of entries) {
      const content = readZipEntry(zip.buffer, entry).toString('utf8');
      expect(content.includes(SECRET_FOREGROUND_TOKEN)).toBe(false);
    }
    const byName = (name: string): Buffer => {
      const entry = entries.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(`missing zip entry ${name}`);
      return readZipEntry(zip.buffer, entry);
    };
    const manifestEntry = JSON.parse(byName('manifest.json').toString('utf8')) as {
      frame_set_id: string;
      foreground_note_included: boolean;
      manifest: {
        frame_set_id?: string;
        foreground_note?: unknown;
        capabilities: { ocr: boolean };
        ocr: { available: boolean; provider: string };
      };
    };
    expect(manifestEntry.frame_set_id).toBe(expectedFrameSetId(env));
    expect(descriptor.frame_set_id).toBe(manifestEntry.frame_set_id);
    expect(manifestEntry.foreground_note_included).toBe(false);
    expect(manifestEntry.manifest.foreground_note).toBeUndefined();
    expect(manifestEntry.manifest.frame_set_id).toBe(manifestEntry.frame_set_id);
    expect(manifestEntry.manifest.capabilities.ocr).toBe(false);
    expect(manifestEntry.manifest.ocr).toMatchObject({ available: false, provider: 'none' });
    const timeline = JSON.parse(byName('timeline.json').toString('utf8')) as {
      frame_set_id: string;
      items: unknown[];
    };
    expect(timeline.frame_set_id).toBe(manifestEntry.frame_set_id);
    expect(timeline.items).toHaveLength(13);
    const outline = JSON.parse(byName('visual_outline.json').toString('utf8')) as {
      frame_set_id: string;
      spans: unknown[];
      unframed_speech: unknown[];
    };
    expect(outline.frame_set_id).toBe(manifestEntry.frame_set_id);
    expect(outline.spans).toHaveLength(3);
    expect(outline.unframed_speech).toHaveLength(1);
    const checksums = JSON.parse(byName('checksums.json').toString('utf8')) as {
      files: Record<string, string>;
    };
    expect(checksums.files['timeline.json']).toMatch(/^[0-9a-f]{64}$/);
    expect(checksums.files['visual_outline.json']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps alignment files free of foreground_note even when explicitly included', async () => {
    const env = createVpmEnv({ ocrProvider: makeMockOcrProvider(availableOcrStatus()) });
    const seeded = seedPack(env);
    env.store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: `# 私密随堂稿\n\n${SECRET_FOREGROUND_TOKEN}`
    });
    const descriptor = (await env.service.rpc('export_review_bundle', {
      pack: seeded.pack,
      include_foreground_note: true
    })) as Record<string, unknown>;
    expect(descriptor.foreground_note_included).toBe(true);
    const zip = env.service.exportZip(String(descriptor.id));
    const entries = listZipEntries(zip.buffer);
    const byName = (name: string): Buffer => {
      const entry = entries.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(`missing zip entry ${name}`);
      return readZipEntry(zip.buffer, entry);
    };
    const manifestEntry = JSON.parse(byName('manifest.json').toString('utf8')) as {
      manifest: { foreground_note?: { markdown: string }; capabilities: { ocr: boolean } };
      limitations: string[];
    };
    expect(manifestEntry.manifest.foreground_note?.markdown).toContain(SECRET_FOREGROUND_TOKEN);
    expect(manifestEntry.manifest.capabilities.ocr).toBe(true);
    expect(manifestEntry.limitations.join('\n')).toContain('include_foreground_note=true');
    expect(byName('timeline.json').toString('utf8')).not.toContain(SECRET_FOREGROUND_TOKEN);
    expect(byName('visual_outline.json').toString('utf8')).not.toContain(SECRET_FOREGROUND_TOKEN);
    expect(byName('transcript.txt').toString('utf8')).not.toContain(SECRET_FOREGROUND_TOKEN);
  });
});

describe('noteLint: preview contract', () => {
  it('passes a clean preview and ignores timestamps/images inside fenced code blocks', () => {
    const body = [
      '# 一页树',
      '',
      '```text',
      '[01:20] t=00:30',
      '![帧](assets/20261224-224421-092f.png)',
      '```',
      '',
      '中序遍历：先左子树，再根节点，最后右子树。'
    ].join('\n');
    const result = lintNoteDraft({ kind: 'preview', body, availableAssets: [] });
    expect(result).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('rejects raw timestamps in preview prose (t=01:20 and [03:45]) with line numbers', () => {
    const body = ['# 预习', '', '老师在 t=01:20 处给出定义。', '', '口诀见 [03:45]。'].join('\n');
    const result = lintNoteDraft({ kind: 'preview', body });
    expect(result.ok).toBe(false);
    expect(result.errors.map((finding) => [finding.code, finding.line])).toEqual([
      ['preview.raw_timestamp', 3],
      ['preview.raw_timestamp', 5]
    ]);
    expect(result.errors.every((finding) => finding.message.includes('时间戳'))).toBe(true);
  });

  it('keeps scanning after an unclosed fence (inside only) and warns about it', () => {
    const body = [
      '# 预习',
      '',
      '```',
      '[01:20] 依然在代码块里',
      '![帧](assets/not-checked.png)'
    ].join('\n');
    const result = lintNoteDraft({ kind: 'preview', body, availableAssets: [] });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      code: 'markdown.unclosed_code_fence',
      severity: 'warning',
      line: 3
    });
  });

  it('flags raw video frame dumps (studydesk-card:, card-id screenshot, timestamp frame) even when concept diagrams are allowed', () => {
    const body = [
      '# 预习',
      '',
      '![第一个采样帧](assets/20261224-224421-092f.png)',
      '![studydesk-card:20261224-224421-092f](studydesk-card:20261224-224421-092f)',
      '![t=01:20 的帧](assets/frame-01-20.png)',
      '纯文本引用 studydesk-card:20261224-224421-092f'
    ].join('\n');
    for (const allowConceptDiagrams of [false, true]) {
      const result = lintNoteDraft({
        kind: 'preview',
        body,
        allowConceptDiagrams,
        availableAssets: ['assets/20261224-224421-092f.png']
      });
      expect(result.ok).toBe(false);
      const codes = result.errors.map((finding) => finding.code);
      expect(codes.filter((code) => code === 'preview.raw_frame_dump')).toHaveLength(4);
      expect(codes).not.toContain('preview.image_not_allowed');
      expect(codes).not.toContain('preview.image_not_concept_diagram');
    }
  });

  it('rejects every image in preview when allowConceptDiagrams is false/omitted', () => {
    const body = '# 预习\n\n![中序遍历树结构示意图](assets/树示例.png)';
    const rejected = lintNoteDraft({
      kind: 'preview',
      body,
      availableAssets: ['assets/树示例.png']
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.map((finding) => finding.code)).toEqual(['preview.image_not_allowed']);
    const allowed = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: ['assets/树示例.png']
    });
    expect(allowed).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('allowConceptDiagrams=true still rejects an unclear image', () => {
    const body = '# 预习\n\n![](assets/random-picture.png)';
    const result = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: ['assets/random-picture.png']
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map((finding) => finding.code)).toEqual([
      'preview.image_not_concept_diagram'
    ]);
  });

  it('validates relative image links against availableAssets and skips external URLs and inline code', () => {
    const body = [
      '# 预习',
      '',
      '![树结构示意图](assets/树示例.png)',
      '![不存在的概念图](assets/missing-diagram.png)',
      '![外链](https://example.test/diagram.png)',
      '`![行内代码](assets/代码里的.png)`'
    ].join('\n');
    const result = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: ['assets/树示例.png']
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'asset.missing', line: 4 });
    expect(result.errors[0]!.message).toContain('assets/missing-diagram.png');
  });

  it('resolves ./ and percent-encoded relative asset paths', () => {
    const body = ['# 预习', '', '![树结构示意图](./assets/%E6%A0%91%E7%A4%BA%E4%BE%8B.png)'].join(
      '\n'
    );
    const result = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: ['assets/树示例.png']
    });
    expect(result).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('resolves reference-style images against availableAssets', () => {
    const body = ['# 预习', '', '![树结构示意图][tree]', '', '[tree]: assets/树示例.png'].join(
      '\n'
    );
    const ok = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: ['assets/树示例.png']
    });
    expect(ok).toEqual({ ok: true, errors: [], warnings: [] });
    const broken = lintNoteDraft({
      kind: 'preview',
      body,
      allowConceptDiagrams: true,
      availableAssets: []
    });
    expect(broken.ok).toBe(false);
    expect(broken.errors.map((finding) => finding.code)).toEqual(['asset.missing']);
  });
});

describe('noteLint: review contract', () => {
  it('passes a clean review note with headings, anchors, existing assets and all open issue ids', () => {
    const body = [
      '# 二叉搜索树复习',
      '',
      '## 回忆骨架',
      '',
      '- 中序遍历：左子树 → 根 → 右子树（t=00:03）',
      '',
      '## 未决项',
      '',
      '- iss_open_001：[待证] 0:30–0:36 未捕获，需要补录后才能定论。'
    ].join('\n');
    const result = lintNoteDraft({
      kind: 'review',
      body,
      availableAssets: ['assets/树示例.png'],
      openIssueIds: ['iss_open_001']
    });
    expect(result).toEqual({ ok: true, errors: [], warnings: [] });
  });

  it('catches broken relative asset links in a review note', () => {
    const body = ['# 复习', '', '## 易错与辨析', '', '![树结构示意图](assets/不存在.png)'].join(
      '\n'
    );
    const result = lintNoteDraft({
      kind: 'review',
      body,
      availableAssets: ['assets/树示例.png']
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'asset.missing', line: 5 });
  });

  it('warns (without failing) when an openIssueId from the pack is missing from the note', () => {
    const body = [
      '# 复习',
      '',
      '## 回忆骨架',
      '',
      '- iss_open_001 已核对。',
      '',
      '- [待证] 还有一个未核实的结论。'
    ].join('\n');
    const result = lintNoteDraft({
      kind: 'review',
      body,
      openIssueIds: ['iss_open_001', 'iss_open_002']
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      code: 'review.dropped_open_issue',
      severity: 'warning'
    });
    expect(result.warnings[0]!.message).toContain('iss_open_002');
    expect(result.warnings[0]!.message).not.toContain('iss_open_001');
  });

  it('requires a non-empty body and a heading structure', () => {
    const empty = lintNoteDraft({ kind: 'review', body: '  \n\t' });
    expect(empty.ok).toBe(false);
    expect(empty.errors.map((finding) => finding.code).sort()).toEqual([
      'body.empty',
      'review.missing_heading'
    ]);
    const noHeading = lintNoteDraft({ kind: 'review', body: '只有正文，没有任何标题。' });
    expect(noHeading.ok).toBe(false);
    expect(noHeading.errors.map((finding) => finding.code)).toEqual(['review.missing_heading']);
  });

  it('ignores headings inside fenced code blocks when checking heading structure', () => {
    const body = ['```bash', '# 这不是标题，是注释', '```', '', '正文段落。'].join('\n');
    const result = lintNoteDraft({ kind: 'review', body });
    expect(result.ok).toBe(false);
    expect(result.errors.map((finding) => finding.code)).toEqual(['review.missing_heading']);
  });

  it('warns on heading level jumps and empty headings', () => {
    const jump = lintNoteDraft({ kind: 'review', body: '# 标题\n\n### 跳级小节\n' });
    expect(jump.ok).toBe(true);
    expect(jump.warnings.map((finding) => finding.code)).toContain('review.heading_level_jump');
    const emptyHeading = lintNoteDraft({ kind: 'review', body: '# \n\n正文。\n' });
    expect(emptyHeading.ok).toBe(true);
    expect(emptyHeading.warnings.map((finding) => finding.code)).toContain('review.empty_heading');
  });
});

describe('noteLint: robustness and other kinds', () => {
  it('never throws on malformed Markdown across preview/review/other', () => {
    const malformed = [
      '![unclosed(assets/x.png',
      '[link](assets/',
      '<img src=',
      '```js',
      '[01:20] t=00:30 ![帧](20261224-224421-092f.png)',
      '~~~',
      '>>> *** ___ `unclosed inline'
    ].join('\n');
    for (const kind of ['preview', 'review', 'other'] as const) {
      const result = lintNoteDraft({
        kind,
        body: malformed,
        availableAssets: [],
        openIssueIds: ['iss_open_001']
      });
      expect(typeof result.ok).toBe('boolean');
      expect(Array.isArray(result.errors)).toBe(true);
      expect(Array.isArray(result.warnings)).toBe(true);
      expect(result.ok).toBe(result.errors.length === 0);
    }
    const nonStringBody = lintNoteDraft({
      kind: 'preview',
      body: undefined as unknown as string
    });
    expect(nonStringBody.ok).toBe(false);
    expect(nonStringBody.errors.map((finding) => finding.code)).toContain('body.empty');
  });

  it('other kind skips preview timestamp rules but still checks availableAssets when provided', () => {
    const body = ['t=01:20 只是普通记录', '', '![x](assets/missing.png)'].join('\n');
    const unchecked = lintNoteDraft({ kind: 'other', body });
    expect(unchecked.ok).toBe(true);
    const checked = lintNoteDraft({ kind: 'other', body, availableAssets: [] });
    expect(checked.ok).toBe(false);
    expect(checked.errors.map((finding) => finding.code)).toEqual(['asset.missing']);
    const withScheme = lintNoteDraft({
      kind: 'other',
      body: '![外链](https://example.test/a.png)',
      availableAssets: []
    });
    expect(withScheme.ok).toBe(true);
  });
});

describe.skipIf(!HAS_MACOS_VISION)('macOS Vision OCR end-to-end via VpmService', () => {
  let visionTmp = '';
  let helperPath = '';
  let buildStdout = '';

  beforeAll(() => {
    if (!HAS_MACOS_VISION) return;
    visionTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v075-vision-'));
    helperPath = path.join(visionTmp, 'ocr-macos');
    const build = spawnSync(process.execPath, [BUILD_OCR_SCRIPT], {
      cwd: REPO_ROOT,
      env: { ...process.env, STUDYDESK_OCR_OUTPUT: helperPath },
      encoding: 'utf8',
      timeout: 150_000
    });
    if (build.status !== 0 || !fs.existsSync(helperPath)) {
      throw new Error(`failed to build Vision OCR helper:\n${build.stdout}\n${build.stderr}`);
    }
    buildStdout = String(build.stdout ?? '');
  }, 300_000);

  afterAll(() => {
    if (visionTmp) fs.rmSync(visionTmp, { recursive: true, force: true });
  });

  it('runs the compiled helper through VpmService.ocrFrame and leaves resources/ocr-macos untouched', async () => {
    const samplePng = fs.existsSync(SAMPLE_TEXT_FRAME)
      ? fs.readFileSync(SAMPLE_TEXT_FRAME)
      : TINY_PNG;
    const env = createVpmEnv({
      ocrProvider: createLocalOcrProvider({ binaryPath: helperPath, env: {} })
    });
    const seeded = seedPack(
      env,
      DEFAULT_CARDS.map((card) => ({ ...card, png: samplePng }))
    );
    const manifest = env.service.getManifest(seeded.pack);
    expect(manifest.capabilities.ocr).toBe(true);
    expect(manifest.ocr).toMatchObject({
      available: true,
      configured: true,
      provider: 'local',
      engine: 'macos-vision'
    });
    const ocr = (await env.service.ocrFrame({ pack: seeded.pack, t: 14 })) as Record<
      string,
      unknown
    >;
    expect(ocr.configured).toBe(true);
    expect(ocr.ok).toBe(true);
    expect(ocr.provider).toBe('local');
    expect(ocr.engine).toBe('macos-vision');
    expect(ocr.model).toBe('VNRecognizeTextRequest-accurate');
    expect(ocr.sampled_t).toBe(14);
    expect(ocr.sampled_delta_s).toBe(0);
    expect(ocr.card_id).toBe('20261224-224421-b13e');
    expect(ocr.advisory).toBe(OCR_ADVISORY);
    if (fs.existsSync(SAMPLE_TEXT_FRAME)) {
      expect(String(ocr.text).trim().length).toBeGreaterThan(0);
      expect((ocr.lines as unknown[]).length).toBeGreaterThan(0);
    } else {
      expect(ocr.ok).toBe(true);
    }
    expect(buildStdout).toContain(helperPath);
    expect(buildStdout).not.toContain(path.relative(REPO_ROOT, RESOURCES_OCR_HELPER));
  }, 120_000);
});
