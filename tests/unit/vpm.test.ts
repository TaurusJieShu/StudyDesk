import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudyStore } from '../../src/entities/store/studyStore';
import { createLocalOcrProvider } from '../../src/entities/vpm/localOcr';
import {
  VpmService,
  VpmError,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DAY = '2026-12-24';
const COURSE = '12.2 二叉树的中序遍历 · 数据结构（第 3 版）';
const COURSE_URL = 'http://127.0.0.1:55111/course.html';
const PACK_ID = '6d2f9b9c16a0dc4b8a0e8fd5a1c3b7e2';
const FIXED_NOW = 1766587800;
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

let tmpRoot: string;
let store: StudyStore;
let vpmStore: VpmStore;
let service: VpmService;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-vpm-'));
  store = new StudyStore(path.join(tmpRoot, 'store'));
  store.init();
  vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  service = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(tmpRoot, 'exports'),
    nowSeconds: () => FIXED_NOW,
    ocrProvider: createLocalOcrProvider({ binaryPath: path.join(tmpRoot, 'missing-ocr') })
  });
});

afterEach(() => {
  vpmStore.close();
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function seedPack(): { pack: string } {
  const cards: Array<{
    id: string;
    anchorSeconds: number;
    created: string;
    note: string;
  }> = [
    {
      id: '20261224-224420-2e9c',
      anchorSeconds: 3,
      created: '2026-12-24T22:44:20.789+08:00',
      note: '中序遍历：左 → 根 → 右'
    },
    {
      id: '20261224-224421-b13e',
      anchorSeconds: 14,
      created: '2026-12-24T22:44:21.085+08:00',
      note: '递归定义：先左、再根、最后右'
    },
    {
      id: '20261224-224421-092f',
      anchorSeconds: 26,
      created: '2026-12-24T22:44:21.528+08:00',
      note: '示例：D → B → E → A → C → F'
    }
  ];
  for (const card of cards) {
    store.saveCard({
      id: card.id,
      day: DAY,
      created: card.created,
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: card.anchorSeconds,
      width: 740,
      height: 392,
      note: card.note,
      durationSeconds: 36,
      png: TINY_PNG
    });
  }
  const audio = store.writeAudio(DAY, cards[2]!.id, Buffer.from('RIFF-wav'));
  store.setTranscript(DAY, cards[2]!.id, TRANSCRIPT, audio, {
    audioWindowStart: 0,
    audioDurationSeconds: 30,
    transcriptSource: 'whisper-cli · ggml-large-v3-q5_0.bin'
  });
  const packs = service.listPacks().packs;
  return { pack: packs[0]!.pack };
}

describe('VPM pack manifest / scenes / coverage', () => {
  it('builds a 32-hex pack with honest sampled-frame and audio-window coverage', () => {
    seedPack();
    const { packs } = service.listPacks();
    expect(packs).toHaveLength(1);
    const manifest = packs[0]!;
    expect(manifest.pack).toMatch(/^[0-9a-f]{32}$/);
    expect(manifest.pack).not.toBe(PACK_ID);
    expect(manifest.video).toBe(`StudyDesk/${DAY}/${COURSE}.capture`);
    expect(manifest.video_url).toBe(COURSE_URL);
    expect(manifest.video_note).toContain('不是磁盘上的视频文件');
    expect(manifest.duration_s).toBe(36);
    expect(manifest.source_id).toBe(COURSE_URL);
    expect(Number.isInteger(manifest.created)).toBe(true);
    expect(Number.isInteger(manifest.updated)).toBe(true);
    expect(manifest.created).toBeLessThan(10_000_000_000);
    expect(manifest.updated).toBeGreaterThanOrEqual(manifest.created);
    expect(manifest.state).toBe('partial');
    expect(manifest.state_reason).toContain('采样帧');
    expect(manifest.counts).toEqual({ scenes: 3, segments: 13, previews: 3 });
    expect(manifest.asr).toMatchObject({
      source: 'local',
      ok: true,
      full_transcript: false
    });
    expect(manifest.asr.engine).toContain('whisper-cli');
    expect(manifest.asr.reason).toContain('0:30–0:36');
    expect(manifest.asr.source_note).toContain('不是 newapi');
    expect(manifest.files).toHaveLength(4);
    expect(manifest.files.filter((file) => file.endsWith('.wav'))).toHaveLength(1);
    expect(manifest.coverage.frames).toMatchObject({
      mode: 'sampled',
      continuous: false,
      count: 3,
      sampled_at: [3, 14, 26]
    });
    expect(manifest.coverage.transcript.covered_ranges).toEqual([[0, 30]]);
    expect(manifest.coverage.transcript.missing_ranges).toEqual([[30, 36]]);
    expect(manifest.coverage.transcript.full).toBe(false);
    expect(manifest.coverage.transcript.covered_seconds).toBe(30);
    expect(manifest.coverage.transcript.windows).toHaveLength(1);
    expect(manifest.coverage.transcript.windows[0]).toMatchObject({
      start: 0,
      end: 30,
      duration_s: 30,
      start_estimated: true
    });
    expect(manifest.coverage.scenes.kind).toBe('sampled_frames_not_semantic_chapters');
    expect(manifest.limitations.join('\n')).toContain('帧是采样');
    expect(manifest.limitations.join('\n')).toContain('音频是窗口');
    expect(manifest.limitations.join('\n')).toContain('未覆盖 0:30–0:36');
    expect(manifest.limitations.join('\n')).toContain('prepare_video');
    expect(manifest.capabilities).toMatchObject({
      prepare: false,
      continuous_frames: false,
      ocr: false
    });
  });

  it('lists sampled scenes with nearest-neighbour partitions, not semantic chapters', () => {
    const { pack } = seedPack();
    const result = service.listScenes(pack);
    expect(result.pack).toBe(pack);
    expect(result.note).toContain('不是语义章节');
    expect(result.scenes.map((scene) => scene.sampled_at)).toEqual([3, 14, 26]);
    expect(result.scenes.map((scene) => scene.index)).toEqual([0, 1, 2]);
    expect(result.scenes[0]).toMatchObject({ t0: 0, t1: 8.5, mmss: '0:03', sampled: true });
    expect(result.scenes[1]).toMatchObject({ t0: 8.5, t1: 20 });
    expect(result.scenes[2]).toMatchObject({ t0: 20, t1: 36, mmss: '0:26' });
    expect(result.scenes[2]?.preview).toBe(`assets/${DAY}/20261224-224421-092f.png`);
    expect(result.scenes[2]?.note).toContain('不是语义章节');
  });

  it('persists soft marks and leaves frame retrieval unchanged', () => {
    const { pack } = seedPack();
    const scenes = service.listScenes(pack).scenes;
    const first = scenes[0]!.card_id;
    const second = scenes[1]!.card_id;
    expect(service.getManifest(pack).exact_image_groups).toEqual([
      scenes.map((scene) => scene.card_id)
    ]);
    const before = service.getManifest(pack).frame_set_id;
    expect(
      store.setUserFrameValues([
        { cardId: first, value: 'unnecessary' },
        { cardId: second, value: 'useful' },
        { cardId: 'missing', value: 'useful' }
      ])
    ).toEqual([
      { cardId: first, before: null, after: 'unnecessary' },
      { cardId: second, before: null, after: 'useful' }
    ]);
    expect(store.readUserFrameValues([first, second]).get(first)).toBe('unnecessary');
    expect(service.listScenes(pack).scenes[0]?.user_frame_value).toBe('unnecessary');
    expect(service.getManifest(pack).frame_set_id).toBe(before);
    expect(service.getFrames({ pack, times: [3] }).images).toHaveLength(1);
    const changes = store.setUserFrameValues([
      { cardId: first, value: 'useful' },
      { cardId: second, value: null }
    ]);
    store.setUserFrameValues(changes.map(({ cardId, before: value }) => ({ cardId, value })));
    expect([...store.readUserFrameValues([first, second]).values()]).toEqual([
      'unnecessary',
      'useful'
    ]);
    store.close();
    store.init();
    expect(store.readUserFrameValues([first]).get(first)).toBe('unnecessary');
    expect(fs.existsSync(path.join(tmpRoot, 'store', 'feedback'))).toBe(false);
  });

  it('groups exact bytes only and ignores failed image reads', () => {
    const { pack } = seedPack();
    const scenes = service.listScenes(pack).scenes;
    const cards = store.listAllWithMeta();
    const imagePath = (index: number) =>
      store.resolveAsset(cards.find((card) => card.id === scenes[index]!.card_id)!.image);
    fs.writeFileSync(imagePath(1), Buffer.from('different'));
    expect(service.getManifest(pack).exact_image_groups).toEqual([
      [scenes[0]!.card_id, scenes[2]!.card_id]
    ]);
    fs.unlinkSync(imagePath(0));
    fs.unlinkSync(imagePath(1));
    expect(service.getManifest(pack).exact_image_groups).toBeUndefined();
  });

  it('sorts packs by created time desc and requires explicit pack when multiple exist', () => {
    seedPack();
    store.saveCard({
      id: '20261223-200000-aaaa',
      day: '2026-12-23',
      created: '2026-12-23T20:00:00.000+08:00',
      course: '第 1 讲 · 算法基础',
      courseUrl: 'http://127.0.0.1:55111/course.html',
      anchorSeconds: 5,
      width: 740,
      height: 392,
      png: TINY_PNG
    });
    const packs = service.listPacks().packs;
    expect(packs).toHaveLength(2);
    expect(packs[0]?.capture.day).toBe(DAY);
    expect(packs[1]?.capture.day).toBe('2026-12-23');
    expect(() => service.getManifest()).toThrowError(VpmError);
    expect(() => service.getManifest()).toThrow(/请显式传 pack/);
    expect(service.getManifest(packs[0]!.pack).pack).toBe(packs[0]!.pack);
    expect(() => service.getManifest('f'.repeat(32))).toThrow(/pack 不存在/);
  });
});

describe('VPM get_transcript pagination and global indices', () => {
  it('pages to next_offset=null and keeps global segment_refs indices across pages', () => {
    const { pack } = seedPack();
    const first = service.getTranscript({ pack, offset: 0, limit: 5 });
    expect(first.total).toBe(13);
    expect(first.next_offset).toBe(5);
    expect(first.transcript_status).toBe('partial');
    expect(first.segments).toHaveLength(5);
    expect(first.segment_refs).toHaveLength(5);
    const seg0 = (first.segments as Array<Record<string, unknown>>)[0]!;
    expect(seg0).toMatchObject({ start: 0, end: 3, timing: 'chunk' });
    expect((first.segment_refs as Array<Record<string, unknown>>)[0]).toMatchObject({
      index: 0,
      start: 0,
      end: 3
    });

    const second = service.getTranscript({ pack, offset: first.next_offset, limit: 5 });
    expect(second.next_offset).toBe(10);
    expect((second.segment_refs as Array<{ index: number }>).map((ref) => ref.index)).toEqual([
      5, 6, 7, 8, 9
    ]);
    const third = service.getTranscript({ pack, offset: second.next_offset, limit: 5 });
    expect(third.next_offset).toBeNull();
    expect((third.segment_refs as Array<{ index: number }>).map((ref) => ref.index)).toEqual([
      10, 11, 12
    ]);
    expect(third.segments).toHaveLength(3);

    const afterEnd = service.getTranscript({ pack, offset: 99, limit: 5 });
    expect(afterEnd.segments).toEqual([]);
    expect(afterEnd.next_offset).toBeNull();
    expect(afterEnd.total).toBe(13);
  });

  it('filters by time window or scene without renumbering global indices', () => {
    const { pack } = seedPack();
    const timeFiltered = service.getTranscript({ pack, start: 13, end: 26, offset: 0, limit: 2 });
    expect(timeFiltered.total).toBe(4);
    expect(timeFiltered.next_offset).toBe(2);
    expect((timeFiltered.segment_refs as Array<{ index: number }>).map((ref) => ref.index)).toEqual(
      [6, 7]
    );
    const timePage2 = service.getTranscript({
      pack,
      start: 13,
      end: 26,
      offset: timeFiltered.next_offset,
      limit: 2
    });
    expect(timePage2.next_offset).toBeNull();
    expect((timePage2.segment_refs as Array<{ index: number }>).map((ref) => ref.index)).toEqual([
      8, 9
    ]);

    const byScene = service.getTranscript({ pack, scene_index: 2, offset: 0, limit: 200 });
    expect(byScene.total).toBe(5);
    expect((byScene.segment_refs as Array<{ index: number }>).map((ref) => ref.index)).toEqual([
      8, 9, 10, 11, 12
    ]);
  });

  it('rejects deprecated max_chars and invalid pagination/time parameters', () => {
    const { pack } = seedPack();
    expect(() => service.getTranscript({ pack, max_chars: 100 })).toThrow(/max_chars 已废弃/);
    expect(() => service.getTranscript({ pack, limit: 0 })).toThrow(/limit/);
    expect(() => service.getTranscript({ pack, limit: 1001 })).toThrow(/limit/);
    expect(() => service.getTranscript({ pack, offset: -1 })).toThrow(/offset/);
    expect(() => service.getTranscript({ pack, start: 10, end: 5 })).toThrow(/end 必须大于 start/);
    expect(() => service.getTranscript({ pack, start: '10' })).toThrow(/有限数字秒/);
    expect(() => service.getTranscript({ pack, scene_index: 3 })).toThrow(/越界/);
  });
});

describe('VPM frames / regions / OCR', () => {
  it('never returns an audioOnly synthetic cover as a visual frame', () => {
    const audioCoverId = '20261224-230000-audio';
    store.saveCard({
      id: audioCoverId,
      day: DAY,
      created: '2026-12-24T23:00:00.000+08:00',
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: 0,
      width: 640,
      height: 360,
      durationSeconds: 36,
      audioOnly: true,
      hasImage: false,
      png: TINY_PNG
    });
    const pack = service.listPacks().packs[0]!.pack;
    expect(service.listScenes(pack).scenes).toEqual([]);

    const expectNoFrames = (run: () => unknown) => {
      try {
        run();
        throw new Error('expected no_frames');
      } catch (error) {
        expect(error).toBeInstanceOf(VpmError);
        expect((error as VpmError).code).toBe('no_frames');
      }
    };
    expectNoFrames(() => service.getFrameAt({ pack, t: 0 }));
    expectNoFrames(() => service.getFrameAt({ pack, t: 0, card_id: audioCoverId }));
    const emptyBatch = service.getFrames({ pack, times: [0] });
    expect(emptyBatch.images).toEqual([]);
    expect(emptyBatch.meta.errors).toEqual([
      expect.objectContaining({ index: 0, t: 0, error: expect.stringContaining('no_frames') })
    ]);
    const cardBatch = service.getFrames({ pack, times: [0], card_id: audioCoverId });
    expect(cardBatch.images).toEqual([]);
    expect(cardBatch.meta.errors).toEqual([
      expect.objectContaining({ index: 0, t: 0, error: expect.stringContaining('no_frames') })
    ]);

    const realCoverId = '20261224-230001-visual';
    store.saveCard({
      id: realCoverId,
      day: DAY,
      created: '2026-12-24T23:00:01.000+08:00',
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: 0,
      width: 740,
      height: 392,
      durationSeconds: 36,
      png: TINY_PNG
    });
    expect(service.getFrameAt({ pack, t: 0 }).meta.card_id).toBe(realCoverId);
    expect(service.getFrameAt({ pack, t: 0, card_id: realCoverId }).meta.card_id).toBe(realCoverId);
    expect(service.getFrames({ pack, times: [0] }).images).toHaveLength(1);
    expectNoFrames(() => service.getFrameAt({ pack, t: 0, card_id: audioCoverId }));
  });

  it('returns nearest sampled frame metadata plus native image bytes', () => {
    const { pack } = seedPack();
    const result = service.getFrameAt({ pack, t: 12, resolution: 'low' });
    expect(result.meta).toMatchObject({
      pack,
      t: 12,
      width: 640,
      sampled_t: 14,
      sampled_delta_s: 2,
      requested_width: 640,
      upscaled: false
    });
    expect(result.meta.sampling_note).toContain('采样帧');
    const artifact = result.meta.artifact as Record<string, unknown>;
    expect(artifact).toMatchObject({
      pack,
      t: 12,
      kind: 'frame',
      width: 640,
      mime_type: 'image/jpeg',
      sampled_t: 14
    });
    expect(artifact.id).toMatch(/^art_[0-9a-f]{24}$/);
    expect(artifact.url).toBe(`http://127.0.0.1:47821/api/artifacts/${artifact.id}`);
    expect(result.image.mimeType).toBe('image/jpeg');
    expect(result.image.width).toBe(640);
    expect(result.image.buffer.subarray(0, 2).toString('hex')).toBe('ffd8');

    const high = service.getFrameAt({ pack, t: 3, resolution: 'high' });
    expect(high.image.width).toBe(1920);
    expect(high.meta.upscaled).toBe(true);
  });

  it('validates t and resolution and rejects whole batch when any time is invalid', () => {
    const { pack } = seedPack();
    expect(() => service.getFrameAt({ pack, t: 36 })).toThrow(/超出课程时长/);
    expect(() => service.getFrameAt({ pack, t: -1 })).toThrow(/不能小于/);
    expect(() => service.getFrameAt({ pack, t: '3' })).toThrow(/有限数字秒/);
    expect(() => service.getFrameAt({ pack, t: 3, resolution: 100 })).toThrow(/resolution/);
    expect(() => service.getFrames({ pack, times: [] })).toThrow(/1–8/);
    expect(() => service.getFrames({ pack, times: [1, 2, 3, 4, 5, 6, 7, 8, 9] })).toThrow(/1–8/);
    expect(() => service.getFrames({ pack, times: [3, 99] })).toThrow(/超出课程时长/);
  });

  it('batches 1–8 frames and crops normalized regions to PNG without upscaling', () => {
    const { pack } = seedPack();
    const batch = service.getFrames({ pack, times: [3, 14, 26], resolution: 'mid' });
    expect((batch.meta.frames as unknown[]).length).toBe(3);
    expect(batch.images).toHaveLength(3);
    expect(batch.images.map((image) => image.width)).toEqual([1280, 1280, 1280]);
    expect(batch.meta.errors).toEqual([]);

    const region = service.getFrameRegion({
      pack,
      t: 26,
      x: 0.1,
      y: 0.1,
      width: 0.5,
      height: 0.5,
      max_width: 320
    });
    const artifact = region.meta.artifact as Record<string, unknown>;
    expect(artifact).toMatchObject({
      kind: 'region',
      mime_type: 'image/png',
      width: 320,
      requested_width: 320,
      upscaled: false
    });
    expect(artifact.pixel_box).toEqual({ x: 148, y: 78, width: 740, height: 392 });
    expect(artifact.source_size).toEqual({ width: 1480, height: 784 });
    expect(artifact.output_size).toEqual({ width: 320, height: 170 });
    expect(region.image.mimeType).toBe('image/png');
    expect(region.image.buffer.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(() =>
      service.getFrameRegion({ pack, t: 26, x: 0.6, y: 0, width: 0.5, height: 0.5 })
    ).toThrow(/越界/);
    expect(() =>
      service.getFrameRegion({ pack, t: 26, x: 0, y: 0, width: 0.2, height: 0.2, max_width: 100 })
    ).toThrow(/max_width/);
  });

  it('reports OCR as unconfigured instead of pretending to recognize text', () => {
    const { pack } = seedPack();
    const ocr = service.ocrFrame({ pack, t: 26 });
    expect(ocr).toMatchObject({
      text: '',
      model: null,
      provider: 'none',
      configured: false,
      pack,
      t: 26
    });
    expect(String(ocr.reason)).toContain('未配置 OCR');
  });
});

describe('VPM evidence / issues / review bundle', () => {
  function setupEvidence(): {
    pack: string;
    artifactId: string;
    frameT: number;
  } {
    const { pack } = seedPack();
    const frame = service.getFrameAt({ pack, t: 26, resolution: 'mid' });
    return {
      pack,
      artifactId: (frame.meta.artifact as { id: string }).id,
      frameT: 26
    };
  }

  it('validates references, stores agent_reported evidence, dedupes and paginates', () => {
    const { pack, artifactId } = setupEvidence();
    const record = service.recordEvidence({
      pack,
      claim: '遍历示例的树：根 A，左子 B（子 D、E），右子 C（右子 F）；中序 D→B→E→A→C→F',
      start: 13,
      end: 26.2,
      assessment: 'visual_supported',
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9, 10],
      reasoning: '画面 0:26 的示例树与笔记一致；旁白例子见冲突记录'
    });
    expect(record.duplicate).toBe(false);
    expect(record.id).toMatch(/^ev_[0-9a-f]{24}$/);
    expect(record.kind).toBe('evidence');
    expect(record.status).toBe('active');
    expect(Number.isInteger(record.created)).toBe(true);
    expect(record.created).toBe(FIXED_NOW);
    const data = record.data as Record<string, unknown>;
    expect(data).toMatchObject({
      assessment: 'visual_supported',
      assessment_origin: 'agent_reported',
      references_verified: true
    });
    expect((data.transcript_snapshot as unknown[]).length).toBe(5);
    expect((data.artifacts_snapshot as unknown[]).length).toBe(1);
    expect(data.verification).toMatchObject({ semantic_content_certified: false });

    const duplicate = service.recordEvidence({
      pack,
      claim: String(data.claim),
      start: 13,
      end: 26.2,
      assessment: 'visual_supported',
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9, 10],
      reasoning: String(data.reasoning)
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.id).toBe(record.id);

    const keyed = service.recordEvidence({
      pack,
      claim: '中序遍历的理由是「从左到右」访问每个节点',
      start: 8,
      end: 11,
      assessment: 'transcript_only',
      transcript_indices: [4],
      idempotency_key: 'ev-reason-1'
    });
    expect(keyed.duplicate).toBe(false);
    const keyedAgain = service.recordEvidence({
      pack,
      claim: '中序遍历的理由是「从左到右」访问每个节点',
      start: 8,
      end: 11,
      assessment: 'transcript_only',
      transcript_indices: [4],
      idempotency_key: 'ev-reason-1'
    });
    expect(keyedAgain.duplicate).toBe(true);
    expect(keyedAgain.id).toBe(keyed.id);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '不同内容但复用同一个幂等键',
        start: 8,
        end: 11,
        assessment: 'transcript_only',
        transcript_indices: [4],
        idempotency_key: 'ev-reason-1'
      })
    ).toThrow(/idempotency_key/);

    const page1 = service.listEvidence({ pack, offset: 0, limit: 1 });
    expect(page1.total).toBe(2);
    expect(page1.next_offset).toBe(1);
    const page2 = service.listEvidence({ pack, offset: 1, limit: 1 });
    expect(page2.next_offset).toBeNull();
    const global = service.listEvidence({ offset: 0, limit: 10 });
    expect(global.total).toBe(2);
  });

  it('rejects evidence without references or with out-of-range/unknown references', () => {
    const { pack, artifactId } = setupEvidence();
    expect(() =>
      service.recordEvidence({ pack, claim: '无引用', start: 3, assessment: 'unverified' })
    ).toThrow(/至少引用/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '声称看图但没图',
        start: 26,
        assessment: 'visual_supported',
        transcript_indices: [10]
      })
    ).toThrow(/visual_supported/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '只给图却说 transcript_only',
        start: 26,
        assessment: 'transcript_only',
        artifact_ids: [artifactId]
      })
    ).toThrow(/transcript_only/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '图不在范围',
        start: 3,
        end: 5,
        assessment: 'visual_supported',
        artifact_ids: [artifactId]
      })
    ).toThrow(/不在声明范围/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '索引不存在',
        start: 3,
        assessment: 'transcript_only',
        transcript_indices: [99]
      })
    ).toThrow(/transcript_index 不存在/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '范围不与片段相交',
        start: 30,
        end: 32,
        assessment: 'transcript_only',
        transcript_indices: [0]
      })
    ).toThrow(/不相交/);
    expect(() =>
      service.recordEvidence({
        pack,
        claim: '空 claim',
        start: 3,
        assessment: 'unverified',
        transcript_indices: [0]
      })
    ).toThrow();
  });

  it('reports, lists, dedupes and updates issues while preserving history', () => {
    const { pack, artifactId } = setupEvidence();
    const evidence = service.recordEvidence({
      pack,
      claim: '旁白例子与 0:26 画面树不一致',
      start: 13,
      end: 26.2,
      assessment: 'conflict',
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9]
    });
    const issue = service.reportIssue({
      pack,
      start: 13,
      end: 26,
      category: 'transcript',
      summary: '旁白例子与 0:26 画面树不一致',
      details:
        '旁白：左 B、D，右 C、E，结果 D、B、A、C、E；画面：左子 B 带 D、E，右子 C 带右子 F，结果 D、B、E、A、C、F。',
      attempted: '已查看 0:14 递归定义与 0:26 遍历示例两张采样帧并核对转录。',
      unresolved_reason: '无法确认是旁白口误还是另一个例子，不猜答案。',
      evidence_ids: [evidence.id],
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9]
    });
    expect(issue.duplicate).toBe(false);
    expect(issue.id).toMatch(/^iss_[0-9a-f]{24}$/);
    expect(issue.status).toBe('open');
    expect(issue.history).toEqual([]);
    const data = issue.data as Record<string, unknown>;
    expect(data).toMatchObject({
      category: 'transcript',
      references_verified: true
    });
    expect((data.evidence_snapshot as unknown[]).length).toBe(1);

    const duplicate = service.reportIssue({
      pack,
      start: 13,
      end: 26,
      category: 'transcript',
      summary: String(data.summary),
      details: String(data.details),
      attempted: String(data.attempted),
      unresolved_reason: String(data.unresolved_reason),
      evidence_ids: [evidence.id],
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9]
    });
    expect(duplicate.duplicate).toBe(true);

    const updated = service.updateIssue({
      issue_id: issue.id,
      status: 'reviewing',
      note: '复核中：再看 0:13 附近是否还有画面更正'
    });
    expect(updated.status).toBe('reviewing');
    expect(updated.history).toHaveLength(1);
    expect(updated.history[0]).toMatchObject({
      status: 'reviewing',
      previous_status: 'open'
    });

    const reopened = service.reportIssue({
      pack,
      start: 13,
      end: 26,
      category: 'transcript',
      summary: String(data.summary),
      details: String(data.details),
      attempted: String(data.attempted),
      unresolved_reason: String(data.unresolved_reason),
      evidence_ids: [evidence.id],
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9]
    });
    expect(reopened.duplicate).toBe(true);
    expect(reopened.status).toBe('reviewing');

    expect(() =>
      service.updateIssue({ issue_id: issue.id, status: 'reviewing', note: '   ' })
    ).toThrow(/note/);
    expect(() => service.updateIssue({ issue_id: issue.id, status: 'done', note: 'x' })).toThrow(
      /status/
    );
    expect(() =>
      service.updateIssue({ issue_id: 'iss_missing', status: 'resolved', note: 'x' })
    ).toThrow(/issue 不存在/);

    const reviewingList = service.listIssues({ pack, status: 'reviewing', offset: 0, limit: 50 });
    expect(reviewingList.total).toBe(1);
    const openList = service.listIssues({ pack, status: 'open', offset: 0, limit: 50 });
    expect(openList.total).toBe(0);
    const all = service.listIssues({ offset: 0, limit: 1 });
    expect(all.total).toBe(1);
  });

  it('exports an offline ZIP review bundle with transcript, evidence, issues, referenced images and no video', () => {
    const { pack, artifactId } = setupEvidence();
    const evidence = service.recordEvidence({
      pack,
      claim: '示例树的中序结果是 D→B→E→A→C→F',
      start: 13,
      end: 26.2,
      assessment: 'visual_supported',
      artifact_ids: [artifactId],
      transcript_indices: [6, 7, 8, 9, 10]
    });
    service.reportIssue({
      pack,
      start: 30,
      end: 36,
      category: 'missing_context',
      summary: '0:30–0:36 未捕获',
      details: '捕获窗口只有最近 30 秒。',
      unresolved_reason: '需要重新抓取完整音频或字幕'
    });
    const descriptor = service.createReviewBundle(pack);
    expect(String(descriptor.id)).toMatch(/^exp_[0-9a-f]{24}$/);
    expect(String(descriptor.filename)).toMatch(/\.zip$/);
    expect(Number(descriptor.size)).toBeGreaterThan(1000);
    expect(String(descriptor.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(descriptor.url)).toBe(`http://127.0.0.1:47821/api/exports/${descriptor.id}`);
    expect(descriptor.missing).toEqual([]);
    expect((descriptor.limitations as string[]).join('\n')).toContain('不包含原视频');
    expect((descriptor.limitations as string[]).join('\n')).toContain('OCR');

    const zip = service.exportZip(String(descriptor.id));
    expect(zip.buffer.subarray(0, 4).toString('hex')).toBe('504b0304');
    expect(zip.filename).toBe(descriptor.filename);
    const names = listZipEntries(zip.buffer);
    expect(names).toEqual(
      expect.arrayContaining([
        'index.html',
        'manifest.json',
        'transcript.json',
        'transcript.txt',
        'scenes.json',
        'evidence.json',
        'issues.json',
        'checksums.json',
        `images/${artifactId}.jpg`
      ])
    );
    expect(names.some((name) => /\.(mp4|webm|mov|mkv)$/i.test(name))).toBe(false);
    const manifestJson = JSON.parse(readZipEntry(zip.buffer, 'manifest.json')) as {
      pack: string;
      missing: unknown[];
      limitations: string[];
      counts: { evidence: number; issues: number; images: number };
    };
    expect(manifestJson.pack).toBe(pack);
    expect(manifestJson.missing).toEqual([]);
    expect(manifestJson.counts).toEqual({ evidence: 1, issues: 1, images: 1 });
    expect(readZipEntry(zip.buffer, 'transcript.txt')).toContain('[#0]');
    expect(readZipEntry(zip.buffer, 'issues.json')).toContain('0:30–0:36 未捕获');
    expect(readZipEntry(zip.buffer, 'evidence.json')).toContain(evidence.id);
    expect(() => service.createReviewBundle('f'.repeat(32))).toThrow(/pack 不存在/);
    expect(() => service.exportZip('exp_missing')).toThrow(/export 不存在/);
  });
});

function listZipEntries(zip: Buffer): string[] {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let index = 0; index < total; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory');
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    names.push(zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

function findSignatureBackwards(buffer: Buffer, signature: number): number {
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === signature) return index;
  }
  return -1;
}

function readZipEntry(zip: Buffer, wanted: string): string {
  const eocd = findSignatureBackwards(zip, 0x06054b50);
  if (eocd < 0) throw new Error('ZIP EOCD not found');
  const total = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === wanted) {
      const size = zip.readUInt32LE(offset + 24);
      const localOffset = zip.readUInt32LE(offset + 42);
      const localNameLength = zip.readUInt16LE(localOffset + 26);
      const localExtraLength = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      return zip.subarray(dataStart, dataStart + size).toString('utf8');
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`ZIP entry not found: ${wanted}`);
}
