import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import { afterEach, describe, expect, it } from 'vitest';
import { StudyStore } from '../../src/entities/store/studyStore';
import { DEMO_PACK_NOTICE, seedDemoPack } from '../../src/entities/vpm/demoPack';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { buildPacks } from '../../src/entities/vpm/pack';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

let tmpRoot: string | null = null;

afterEach(() => {
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = null;
  }
});

describe('demo pack seeding', () => {
  it('seeds an isolated demo store from the real captured sample without touching real data', () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-demo-pack-'));
    const storeRoot = path.join(tmpRoot, 'store');
    const result = seedDemoPack({
      storeRoot,
      sampleDir: path.join(REPO_ROOT, 'tests', 'fixtures', 'vault-sample')
    });
    expect(result.packId).toMatch(/^[0-9a-f]{32}$/);
    expect(result.packId).toBe('6466dc8f9dc9f8538f0c9442c210a889');
    expect(result.cards).toBe(3);
    expect(result.notice).toBe(DEMO_PACK_NOTICE);
    expect(result.notice).toContain('演示素材');
    expect(result.notice).toContain('覆盖不完整');
    expect(fs.existsSync(path.join(storeRoot, 'studydesk.db'))).toBe(true);

    const store = new StudyStore(storeRoot);
    store.init();
    const vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
    try {
      const cards = store.listAllWithMeta();
      expect(cards).toHaveLength(3);
      for (const card of cards) {
        expect(card.durationSeconds).toBe(36);
        expect(fs.existsSync(store.resolveAsset(card.image))).toBe(true);
      }
      const audioCard = cards.find((card) => card.audio);
      expect(audioCard).toMatchObject({
        audioWindowStart: 0,
        audioDurationSeconds: 30,
        transcriptSource: 'whisper-cli · ggml-large-v3-q5_0.bin'
      });
      expect(audioCard?.transcript).toHaveLength(13);

      const build = buildPacks(cards)[0]!;
      expect(build.manifest).toMatchObject({
        pack: result.packId,
        duration_s: 36,
        state: 'partial',
        counts: { scenes: 3, segments: 13, previews: 3 }
      });

      const service = new VpmService({
        store,
        vpmStore,
        imageProcessor: nodeImageProcessor,
        baseUrl: () => 'http://127.0.0.1:1',
        exportRoot: path.join(tmpRoot, 'exports'),
        demoNotice: DEMO_PACK_NOTICE
      });
      const manifest = service.getManifest(result.packId);
      expect(manifest.demo).toBe(true);
      expect(manifest.limitations[0]).toBe(DEMO_PACK_NOTICE);
    } finally {
      vpmStore.close();
      store.close();
    }
  });
});

describe('nodeImageProcessor (pure JS for demo server)', () => {
  it('resizes to the requested JPEG width and crops regions to PNG without upscaling', () => {
    const png = new PNG({ width: 4, height: 2 });
    png.data.fill(200);
    const pngBuffer = PNG.sync.write(png);

    expect(nodeImageProcessor.size(pngBuffer)).toEqual({ width: 4, height: 2 });
    const frame = nodeImageProcessor.renderFrame(pngBuffer, 8);
    expect(frame.mimeType).toBe('image/jpeg');
    expect(frame.width).toBe(8);
    expect(frame.height).toBe(4);
    expect(frame.buffer.subarray(0, 2).toString('hex')).toBe('ffd8');
    const decoded = jpeg.decode(frame.buffer, { useTArray: true });
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(4);

    const region = nodeImageProcessor.renderRegion(
      pngBuffer,
      { x: 0, y: 0, width: 0.5, height: 0.5 },
      16
    );
    expect(region.mimeType).toBe('image/png');
    expect(region.pixelBox).toEqual({ x: 0, y: 0, width: 2, height: 1 });
    expect(region.sourceSize).toEqual({ width: 4, height: 2 });
    expect(region.outputSize).toEqual({ width: 2, height: 1 });
    expect(region.width).toBe(2);
    expect(region.height).toBe(1);
    expect(region.buffer.subarray(0, 4).toString('hex')).toBe('89504e47');
  });
});
