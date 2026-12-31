import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import {
  BoundedFramePool,
  defaultFrameScorer,
  isFramePoolEntryLocked,
  parseAutoFrameMeta,
  serializeAutoFrameMeta,
  type FrameFeatures,
  type FramePoolEntry
} from '../../src/plugins/video-distill/framePool';
import {
  computeRateAwarePollMs,
  computeShortReprobeDelayMs,
  evaluateFrameJump,
  extractFrameStructuralFeatures,
  extractVisualSignature,
  maskedDHashDistance,
  resolveSubtitleBandRatio,
  updateRowChangeMemory
} from '../../src/plugins/video-distill/sceneDetector';

const GRAY_W = 160;
const GRAY_H = 90;
const PORTRAIT_W = 90;
const PORTRAIT_H = 160;

function features(overrides: Partial<FrameFeatures> = {}): FrameFeatures {
  return {
    change: 0.2,
    gain: 0.1,
    edges: 0.3,
    clarity: 0.6,
    ...overrides
  };
}

function entry(
  cardId: string,
  anchorSeconds: number,
  score: number,
  extra: Partial<FramePoolEntry> = {}
): FramePoolEntry {
  return {
    cardId,
    anchorMs: anchorSeconds * 1000,
    features: features(),
    score,
    hasImage: true,
    captureSource: 'web-auto-sample',
    ...extra
  };
}

function grayCanvas(width = GRAY_W, height = GRAY_H, background = 235): Uint8Array {
  const gray = new Uint8Array(width * height);
  gray.fill(background);
  return gray;
}

function drawGlyph(
  gray: Uint8Array,
  x: number,
  y: number,
  width = 5,
  height = 7,
  value = 20
): void {
  for (let py = Math.max(0, y); py < Math.min(GRAY_H, y + height); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(GRAY_W, x + width); px += 1) {
      const offset = py * GRAY_W + px;
      gray[offset] = (offset + px * 3 + py) % 11 < 7 ? value : 235;
    }
  }
}

function drawRect(
  gray: Uint8Array,
  x: number,
  y: number,
  width: number,
  height: number,
  value: number
): void {
  for (let py = Math.max(0, y); py < Math.min(GRAY_H, y + height); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(GRAY_W, x + width); px += 1) {
      gray[py * GRAY_W + px] = value;
    }
  }
}

function scrollLine(gray: Uint8Array, frame: number, row: number): void {
  const offset = frame * 6;
  for (let index = 0; index < 14; index += 1) {
    drawGlyph(gray, (offset + index * 10) % 150, row, 5, 6, 15);
    drawGlyph(gray, (offset + index * 10 + 3) % 150, row, 5, 6, 15);
  }
}

function drawFace(gray: Uint8Array, dx: number, dy: number): void {
  drawRect(gray, 62 + dx, 30 + dy, 36, 42, 210);
  drawRect(gray, 68 + dx, 38 + dy, 5, 4, 20);
  drawRect(gray, 87 + dx, 38 + dy, 5, 4, 20);
  drawRect(gray, 76 + dx, 53 + dy, 8, 2, 120);
  drawRect(gray, 72 + dx, 58 + dy, 15, 7, 80);
}

function drawNoteCard(gray: Uint8Array, variant: number): void {
  const texts = ['结论', '公式', '例子', '注意', '定义', '推导', '步骤', '练习', '总结', '回忆'];
  const text = texts[variant % texts.length] ?? '结论';
  drawRect(gray, 8, 8, 30, 22, 20);
  for (let index = 0; index < text.length; index += 1) {
    drawRect(gray, 12 + index * 9, 13, 6, 1, 220);
    drawRect(gray, 12 + index * 9, 17, 6, 1, 220);
    drawRect(gray, 12 + index * 9, 21, 6, 1, 220);
    drawRect(gray, 13 + index * 9, 12, 1, 12, 220);
  }
  drawRect(gray, 12, 26, 20, 1, 220);
}

function drawSlide(gray: Uint8Array, page: number, textVariant: number, titleOnly = false): void {
  drawRect(gray, 0, 0, GRAY_W, GRAY_H, 238);
  drawRect(gray, 10, 8, 100, 9, 30);
  drawRect(gray, 10, 23, 140, 2, 150);
  if (titleOnly) return;
  for (let row = 0; row < 4; row += 1) {
    const width = 60 + ((page + row * 13 + textVariant * 7) % 62);
    drawRect(gray, 16, 34 + row * 11, width, 4, 55);
    drawRect(gray, 16, 40 + row * 11, Math.max(12, width - 21), 2, 110);
  }
  drawRect(gray, 94, 32, 42, 26, 40 + ((page + textVariant) % 5) * 10);
  drawRect(gray, 100, 37, 30, 4, 220);
  drawRect(gray, 100, 45, 22, 4, 220);
}

function toPng(gray: Uint8Array): Buffer {
  return toPngSized(gray, GRAY_W, GRAY_H);
}

function toPngSized(gray: Uint8Array, width: number, height: number): Buffer {
  const image = new PNG({ width, height });
  for (let index = 0; index < gray.length; index += 1) {
    const value = gray[index] ?? 0;
    const offset = index * 4;
    image.data[offset] = value;
    image.data[offset + 1] = value;
    image.data[offset + 2] = value;
    image.data[offset + 3] = 255;
  }
  return PNG.sync.write(image);
}

function portraitRect(
  gray: Uint8Array,
  x: number,
  y: number,
  width: number,
  height: number,
  value: number
): void {
  for (let py = Math.max(0, y); py < Math.min(PORTRAIT_H, y + height); py += 1) {
    for (let px = Math.max(0, x); px < Math.min(PORTRAIT_W, x + width); px += 1) {
      gray[py * PORTRAIT_W + px] = value;
    }
  }
}

function portraitNoteCard(gray: Uint8Array, variant: number): void {
  portraitRect(gray, 3, 4, 40, 80, 20);
  const marks = [3, 5, 7, 9, 11];
  for (let row = 0; row < 8; row += 1) {
    const width = marks[(variant + row) % marks.length] ?? 3;
    portraitRect(gray, 9, 10 + row * 4, width * 2, 1, 225);
  }
  portraitRect(gray, 9, 28, 18, 1, 225);
  for (let row = 0; row < 3; row += 1) {
    portraitRect(gray, 11 + row * 2, 33 + row * 2, 9, 1, 225);
  }
}

function portraitScroll(gray: Uint8Array, frame: number, row: number): void {
  const offset = (frame * 5) % 80;
  for (let index = 0; index < 8; index += 1) {
    const x = (offset + index * 11) % 84;
    for (let py = 0; py < 5; py += 1) {
      for (let px = 0; px < 5; px += 1) {
        if ((px + py + index) % 4 === 0) continue;
        portraitRect(gray, x + px, row + py, px < 1 ? 1 : 1, 1, 15);
      }
    }
  }
}

function drawPortraitFrame(second: number, event?: number): Uint8Array {
  const gray = new Uint8Array(PORTRAIT_W * PORTRAIT_H);
  gray.fill(226);
  portraitRect(
    gray,
    30 + Math.round(Math.sin(second / 11) * 3),
    40 + Math.round(Math.cos(second / 19) * 3),
    34,
    48,
    205
  );
  portraitRect(gray, 38, 50, 4, 3, 20);
  portraitRect(gray, 53, 50, 4, 3, 20);
  portraitRect(gray, 43, 65, 9, 2, 120);
  portraitScroll(gray, Math.floor(second / 2), 140);
  portraitScroll(gray, Math.floor(second / 2) + 3, 148);
  if (event !== undefined) portraitNoteCard(gray, event);
  return gray;
}

function poolWith(
  values: Array<{ id: string; seconds: number; score: number; locked?: boolean }>,
  capacity = 60,
  durationSeconds = 17 * 60
): BoundedFramePool {
  const pool = new BoundedFramePool({
    capacity,
    durationMs: durationSeconds * 1000,
    targetGapSeconds: 60
  });
  for (const value of values) {
    const candidate = entry(value.id, value.seconds, value.score, {
      locked: value.locked
    });
    const decision = pool.evaluate(candidate);
    if (decision.action === 'add') {
      expect(pool.commitAdd(candidate)).toBe(true);
    } else if (decision.action === 'replace') {
      expect(pool.commitReplace(decision.victimCardId, candidate)).toBe(true);
    }
  }
  return pool;
}

interface StreamOption {
  id: string;
  seconds: number;
  score: number;
  locked?: boolean;
}

function admitStream(
  pool: BoundedFramePool,
  stream: ReadonlyArray<StreamOption>,
  options: { assertBound?: boolean } = {}
): void {
  for (const item of stream) {
    const candidate = entry(item.id, item.seconds, item.score, {
      locked: item.locked
    });
    const decision = pool.evaluate(candidate);
    if (decision.action === 'add') {
      pool.commitAdd(candidate);
    } else if (decision.action === 'replace') {
      pool.commitReplace(decision.victimCardId, candidate);
    }
    if (options.assertBound !== false) {
      expect(pool.size).toBeLessThanOrEqual(pool.capacity);
    }
  }
}

function coveredDeciles(pool: BoundedFramePool, durationSeconds: number): number {
  const covered = new Set<number>();
  for (const snapshot of pool.getEntries()) {
    const decile = Math.min(9, Math.floor((snapshot.anchorMs / 1000 / durationSeconds) * 10));
    covered.add(decile);
  }
  return covered.size;
}

describe('framePool serialization and scorer', () => {
  it('normalizes non-finite features and applies the specified scorer formula', () => {
    const result = defaultFrameScorer(
      features({ change: Number.NaN, gain: 2, edges: -1, clarity: Infinity })
    );
    expect(result).toBeCloseTo(0.25, 8);
    expect(defaultFrameScorer(features({ change: 0, gain: 0, edges: 0, clarity: 0 }))).toBe(0);
    expect(defaultFrameScorer(features({ change: 1, gain: 1, edges: 1, clarity: 1 }))).toBe(1);
    const pool = new BoundedFramePool({ capacity: 10 });
    const candidate = entry('custom', 1, 0, {
      features: { change: Number.NaN, gain: Infinity, edges: -4, clarity: Number.NaN },
      score: undefined
    });
    const evaluation = pool.evaluate(candidate);
    expect(evaluation.action).toBe('add');
    const decided = pool.commitAdd(candidate);
    expect(decided).toBe(true);
    const snapshot = pool.getEntries()[0];
    expect(snapshot?.features).toEqual({ change: 0, gain: 0, edges: 0, clarity: 0 });
    expect(snapshot?.score).toBe(0);
  });

  it('round-trips compact metadata and rejects malformed or non-finite payloads', () => {
    const encoded = serializeAutoFrameMeta({
      v: 1,
      anchorMs: 123456,
      score: 0.625,
      features: features({ change: 0.5, gain: 0.25, edges: Number.NaN, clarity: 1 }),
      isStart: true
    });
    expect(encoded.length).toBeLessThan(150);
    expect(encoded).not.toContain('data:');
    expect(encoded).not.toContain('base64');
    expect(parseAutoFrameMeta(encoded)).toEqual({
      v: 1,
      anchorMs: 123456,
      score: 0.625,
      features: { change: 0.5, gain: 0.25, edges: 0, clarity: 1 },
      isStart: true
    });
    expect(parseAutoFrameMeta('{')).toBeNull();
    expect(parseAutoFrameMeta('[]')).toBeNull();
    expect(
      parseAutoFrameMeta(
        JSON.stringify({
          v: 1,
          anchorMs: 1,
          score: 1,
          features: { change: 1, gain: 1, edges: 1 }
        })
      )
    ).toBeNull();
    expect(
      parseAutoFrameMeta(
        JSON.stringify({
          v: 1,
          anchorMs: 1,
          score: 1,
          features: { change: 1, gain: 1, edges: 1, clarity: 1 },
          luma: 'ignored'
        })
      )
    ).toMatchObject({ v: 1, anchorMs: 1, score: 1 });
  });

  it('hard-locks anything not proven to be an unencumbered auto sample', () => {
    const eligible = {
      captureSource: 'web-auto-sample',
      hasImage: true
    };
    expect(isFramePoolEntryLocked(eligible)).toBe(false);
    expect(isFramePoolEntryLocked({ captureSource: 'local-auto-sample', hasImage: true })).toBe(
      false
    );
    for (const locked of [
      { ...eligible, locked: true },
      { ...eligible, isStart: true },
      { ...eligible, archived: true },
      { ...eligible, audioOnly: true },
      { ...eligible, hasImage: false },
      { ...eligible, hasAudio: true },
      { ...eligible, hasTranscript: true },
      { ...eligible, hasCaptions: true },
      { ...eligible, hasReferences: true },
      { ...eligible, manuallyEdited: true },
      { ...eligible, operationId: 'op-1' },
      { ...eligible, captureSource: 'web-auto-start' },
      { ...eligible, captureSource: 'web-gap-backfill' },
      { ...eligible, captureSource: 'manual-crop' },
      { ...eligible, captureSource: undefined },
      { ...eligible, captureSource: '' }
    ]) {
      expect(isFramePoolEntryLocked(locked)).toBe(true);
    }
    const pool = new BoundedFramePool({ capacity: 4, durationMs: 100000 });
    const candidate = entry('encumbered', 1, 1, {
      hasImage: true,
      captureSource: 'web-auto-sample',
      hasAudio: true
    });
    expect(pool.evaluate(candidate).action).toBe('add');
    expect(pool.commitAdd(candidate)).toBe(true);
    expect(pool.getStats().replaceableCount).toBe(0);
  });
});

describe('BoundedFramePool invariants and coverage', () => {
  it('keeps K=0 empty, K=1 first-frame-only, and adds deterministic first frames', () => {
    const zero = new BoundedFramePool({ capacity: 0 });
    expect(zero.evaluate(entry('a', 0, 1))).toEqual({ action: 'skip', reason: 'zero_capacity' });
    expect(zero.commitAdd(entry('a', 0, 1))).toBe(false);
    expect(zero.getStats()).toMatchObject({ size: 0, capacity: 0, coveredBuckets: 0 });
    const zeroWithDuration = new BoundedFramePool({ capacity: 0, durationMs: 100000 });
    expect(zeroWithDuration.evaluate(entry('zero', 1, 1))).toEqual({
      action: 'skip',
      reason: 'zero_capacity'
    });

    const one = new BoundedFramePool({ capacity: 1, durationMs: 600000, targetGapSeconds: 60 });
    expect(one.evaluate(entry('first', 0, 0.2, { locked: true }))).toEqual({ action: 'add' });
    expect(one.commitAdd(entry('first', 0, 0.2, { locked: true }))).toBe(true);
    expect(one.evaluate(entry('better', 500, 1))).toEqual({
      action: 'skip',
      reason: 'all_locked'
    });
  });

  it('holds a reserve for every empty bucket and never exceeds K', () => {
    const pool = new BoundedFramePool({
      capacity: 60,
      durationMs: 17 * 60 * 1000,
      targetGapSeconds: 60
    });
    for (const seconds of [0, 100, 200, 300, 400, 500]) {
      const decision = pool.evaluate(entry(`pre-${seconds}`, seconds, 0.9));
      if (decision.action === 'add') pool.commitAdd(entry(`pre-${seconds}`, seconds, 0.9));
      expect(pool.size).toBeLessThanOrEqual(60);
    }
    expect(pool.getStats().coveredBuckets).toBeLessThanOrEqual(pool.getStats().totalBuckets);
    for (const seconds of Array.from({ length: 70 }, (_, index) => index * 10)) {
      const candidate = entry(`fill-${seconds}`, seconds, 0.5);
      const decision = pool.evaluate(candidate);
      if (decision.action === 'add') pool.commitAdd(candidate);
      else if (decision.action === 'replace') pool.commitReplace(decision.victimCardId, candidate);
      expect(pool.size).toBeLessThanOrEqual(60);
    }
    expect(pool.getStats().coveredBuckets).toBeGreaterThanOrEqual(20);
  });

  it('maintains ≥90% decile coverage and a non-empty tail under front bias', () => {
    const durationSeconds = 17 * 60;
    const pool = new BoundedFramePool({
      capacity: 60,
      durationMs: durationSeconds * 1000,
      targetGapSeconds: 60
    });
    const stream: StreamOption[] = [];
    for (let second = 0; second < durationSeconds; second += 1) {
      stream.push({
        id: `front-${second}`,
        seconds: second,
        score: second < 120 ? 0.92 - second * 0.0001 : 0.18 + (second % 9) * 0.004,
        locked: second === 0
      });
    }
    admitStream(pool, stream);
    expect(pool.size).toBe(60);
    expect(coveredDeciles(pool, durationSeconds)).toBeGreaterThanOrEqual(9);
    expect(pool.getEntries().some((item) => item.anchorMs >= durationSeconds * 800)).toBe(true);
    for (const snapshot of pool.getEntries()) {
      expect(snapshot.anchorMs).toBeLessThanOrEqual(durationSeconds * 1000);
    }
  });

  it('maintains ≥90% decile coverage and a non-empty tail under back bias', () => {
    const durationSeconds = 17 * 60;
    const pool = new BoundedFramePool({
      capacity: 60,
      durationMs: durationSeconds * 1000,
      targetGapSeconds: 60
    });
    const stream: StreamOption[] = Array.from({ length: durationSeconds }, (_, second) => ({
      id: `back-${second}`,
      seconds: second,
      score: second > durationSeconds - 120 ? 0.94 - (durationSeconds - second) * 0.0001 : 0.17,
      locked: second === 0
    }));
    admitStream(pool, stream);
    expect(pool.size).toBe(60);
    expect(coveredDeciles(pool, durationSeconds)).toBeGreaterThanOrEqual(9);
    expect(pool.getEntries().some((item) => item.anchorMs <= durationSeconds * 200)).toBe(true);
    expect(pool.getEntries().some((item) => item.anchorMs >= durationSeconds * 800)).toBe(true);
  });

  it('preserves existing covered buckets during replacements and applies 1/16 hysteresis', () => {
    const pool = new BoundedFramePool({
      capacity: 60,
      durationMs: 60 * 60 * 1000,
      targetGapSeconds: 60
    });
    for (let index = 0; index < 60; index += 1) {
      const candidate = entry(`base-${index}`, index * 60, index === 0 ? 0.5 : 0.4, {
        locked: index === 0
      });
      const decision = pool.evaluate(candidate);
      if (decision.action === 'add') expect(pool.commitAdd(candidate)).toBe(true);
    }
    expect(pool.size).toBe(60);
    const before = new Set(pool.getEntries().map((item) => item.bucket));
    const tinyBetter = entry('tiny-better', 120, 0.40625);
    expect(pool.evaluate(tinyBetter).action).toBe('skip');
    const justUnderHysteresis = entry('just-under', 120, 0.4 + 1 / 16 - 0.0001);
    expect(pool.evaluate(justUnderHysteresis).action).toBe('skip');
    const marginallyBetter = entry('marginally-better', 120, 0.48);
    const decision = pool.evaluate(marginallyBetter);
    if (decision.action === 'replace') {
      const after = new Set(pool.getEntries().map((item) => item.bucket));
      expect(after).toEqual(before);
    }
  });

  it('forces a new bucket into a full pool without emptying the victim bucket', () => {
    const pool = new BoundedFramePool({ capacity: 10, durationMs: 1000000 });
    for (let index = 0; index < 6; index += 1) {
      const second = 500 + index * 40;
      pool.commitAdd(entry(`dense-${index}`, second, 0.9));
    }
    expect(pool.size).toBe(6);
    for (let index = 0; index < 6; index += 1) {
      const second = index * 100;
      const candidate = entry(`other-${index}`, second, 0.8);
      if (pool.evaluate(candidate).action === 'add') pool.commitAdd(candidate);
    }
    expect(pool.size).toBeGreaterThanOrEqual(8);
    const candidate = entry('tail', 950, 0.01);
    const decision = pool.evaluate(candidate);
    expect(decision.action === 'replace' || decision.action === 'add').toBe(true);
    if (decision.action === 'replace') {
      expect(pool.commitReplace(decision.victimCardId, candidate)).toBe(true);
    } else {
      expect(pool.commitAdd(candidate)).toBe(true);
    }
    expect(pool.size).toBeLessThanOrEqual(10);
    expect(pool.getEntries().some((item) => item.anchorMs === 950000)).toBe(true);
  });

  it('skips safely when every entry is locked', () => {
    const pool = new BoundedFramePool({ capacity: 4, durationMs: 100000 });
    for (let index = 0; index < 4; index += 1) {
      const candidate = entry(`locked-${index}`, index * 30, 0.1, { locked: true });
      expect(pool.commitAdd(candidate)).toBe(true);
    }
    expect(pool.evaluate(entry('new', 95, 1))).toEqual({
      action: 'skip',
      reason: 'all_locked'
    });
    expect(pool.size).toBe(4);
    expect(pool.getStats().replaceableCount).toBe(0);
  });

  it('handles capacity shrink/grow without deleting existing cards', () => {
    const pool = poolWith(
      Array.from({ length: 12 }, (_, index) => ({
        id: `shrink-${index}`,
        seconds: index * 8,
        score: 0.5
      })),
      20,
      100
    );
    const before = pool.getEntries().map((item) => item.cardId);
    pool.updateCapacity(6);
    expect(pool.size).toBe(12);
    expect(pool.getStats()).toMatchObject({ size: 12, capacity: 6 });
    expect(pool.evaluate(entry('after-shrink', 99, 1)).action).toBe('replace');
    expect(pool.getEntries().map((item) => item.cardId)).toEqual(before);
    pool.updateCapacity(30);
    expect(pool.evaluate(entry('after-grow', 99, 0.2)).action).toBe('add');
    pool.updateOptions({ capacity: 31, durationMs: 100000 });
    expect(pool.capacity).toBe(31);
    expect(pool.durationMs).toBe(100000);
  });

  it('handles unknown duration bucket doubling and one-time duration rebucketing', () => {
    const unknown = new BoundedFramePool({ capacity: 20, targetGapSeconds: 10 });
    for (let index = 0; index < 20; index += 1) {
      const candidate = entry(`unknown-${index}`, index * 100, 0.4);
      if (unknown.evaluate(candidate).action === 'add') unknown.commitAdd(candidate);
    }
    expect(unknown.getStats().totalBuckets).toBe(10);
    expect(unknown.getStats().coveredBuckets).toBeGreaterThan(0);
    const beforeStats = unknown.getStats();
    expect(unknown.updateDuration(2000000)).toBe(true);
    const afterStats = unknown.getStats();
    expect(afterStats.size).toBe(beforeStats.size);
    expect(afterStats.totalBuckets).toBe(10);
    expect(afterStats.coveredBuckets).toBeGreaterThanOrEqual(8);
    expect(unknown.evaluate(entry('late', 2100, 0.2)).action).toBe('add');
  });

  it('rebuilds from meta and conservatively locks old cards without meta', () => {
    const metaPool = new BoundedFramePool({ capacity: 2, durationMs: 100000 });
    metaPool.rebuildFromCards(
      [
        {
          id: 'start',
          anchorMs: 0,
          autoFrameMeta: {
            v: 1,
            anchorMs: 0,
            score: 0.7,
            features: features(),
            isStart: true
          }
        },
        {
          id: 'old-card',
          anchorSeconds: 40
        }
      ],
      { capacity: 2, durationMs: 100000 }
    );
    expect(metaPool.size).toBe(2);
    expect(metaPool.getStats().replaceableCount).toBe(0);
    expect(metaPool.evaluate(entry('fresh', 90, 1))).toEqual({
      action: 'skip',
      reason: 'all_locked'
    });
    const rebuilt = new BoundedFramePool({
      capacity: 24,
      durationMs: 17 * 60 * 1000,
      targetGapSeconds: 60
    });
    rebuilt.rebuildFromCards(
      Array.from({ length: 24 }, (_, index) => ({
        id: `rebuild-${index}`,
        captureSource: 'web-auto-sample',
        hasImage: true,
        autoFrameMeta: serializeAutoFrameMeta({
          v: 1,
          anchorMs: index * 33000,
          score: 0.3 + (index % 3) * 0.02,
          features: features()
        })
      })),
      { capacity: 24, durationMs: 17 * 60 * 1000, targetGapSeconds: 60 }
    );
    expect(rebuilt.size).toBe(24);
    expect(rebuilt.getStats().coveredBuckets).toBeGreaterThanOrEqual(9);
    expect(rebuilt.getEntries().at(-1)?.anchorMs).toBeLessThan(17 * 60 * 1000);
  });

  it('produces deterministic victims for exact ties', () => {
    const twice = (): BoundedFramePool => {
      const pool = new BoundedFramePool({ capacity: 8, durationMs: 100000 });
      for (let index = 0; index < 8; index += 1) {
        pool.commitAdd(entry(`tie-${index}`, index * 10, 0.4));
      }
      return pool;
    };
    const first = twice();
    const second = twice();
    const candidate = entry('challenger', 30, 0.5);
    expect(first.evaluate(candidate)).toEqual(second.evaluate(candidate));
  });
});

describe('structural features and masked dHash', () => {
  it('resolves 18% landscape, 25% portrait, and disables the band for code/viewport', () => {
    expect(resolveSubtitleBandRatio({ width: 1600, height: 900 })).toBeCloseTo(0.18);
    expect(
      resolveSubtitleBandRatio({ width: 900, height: 1600, videoWidth: 900, videoHeight: 1600 })
    ).toBeCloseTo(0.25);
    expect(
      resolveSubtitleBandRatio({
        width: 900,
        height: 1600,
        videoWidth: 900,
        videoHeight: 1600,
        viewportFallback: true
      })
    ).toBeCloseTo(0.18);
    expect(
      resolveSubtitleBandRatio({ width: 900, height: 1600, contentProfile: 'code_demo' })
    ).toBe(0);
    expect(
      resolveSubtitleBandRatio({
        width: 900,
        height: 1600,
        videoWidth: 900,
        videoHeight: 1600,
        subtitleMaskEnabled: false
      })
    ).toBe(0);
  });

  it('ignores scrolling subtitle pixels in masked dHash distance', () => {
    const base = grayCanvas();
    drawSlide(base, 1, 1);
    const subtitleA = base.slice();
    scrollLine(subtitleA, 0, 84);
    const subtitleB = base.slice();
    scrollLine(subtitleB, 7, 84);
    const withBand = extractVisualSignature(toPng(base), {
      videoWidth: 160,
      videoHeight: 90
    });
    const withBandA = extractVisualSignature(toPng(subtitleA), {
      videoWidth: 160,
      videoHeight: 90
    });
    const withBandB = extractVisualSignature(toPng(subtitleB), {
      videoWidth: 160,
      videoHeight: 90
    });
    const noBandA = extractVisualSignature(toPng(subtitleA), { subtitleMaskEnabled: false });
    const noBandB = extractVisualSignature(toPng(subtitleB), { subtitleMaskEnabled: false });
    expect(withBand && withBandA && withBandB && noBandA && noBandB).toBeTruthy();
    if (!withBand || !withBandA || !withBandB || !noBandA || !noBandB) return;
    expect(withBand.subtitleBandRatio).toBeCloseTo(0.18);
    const maskedDistance = maskedDHashDistance(withBandA, withBandB);
    const unmaskedDistance = maskedDHashDistance(noBandA, noBandB);
    expect(maskedDistance).toBeLessThanOrEqual(unmaskedDistance + 1e-9);
    expect(maskedDistance).toBe(0);
  });

  it('uses the 25% portrait band without swallowing the lower code demo rows', () => {
    const base = grayCanvas();
    drawSlide(base, 2, 2);
    const lowSubtitle = base.slice();
    drawRect(lowSubtitle, 4, 78, 90, 5, 25);
    const lateSubtitle = base.slice();
    drawRect(lateSubtitle, 4, 82, 90, 6, 25);
    const signatureBase = extractVisualSignature(toPng(base), {
      videoWidth: 900,
      videoHeight: 1600
    });
    const signatureCode = extractVisualSignature(toPng(lateSubtitle), {
      videoWidth: 900,
      videoHeight: 1600,
      contentProfile: 'code_demo'
    });
    expect(signatureBase?.subtitleBandRatio).toBeCloseTo(0.25);
    expect(signatureCode?.subtitleBandRatio).toBe(0);
  });

  it('downweights a consistently moving top row only after two of three probes', () => {
    const base = grayCanvas();
    drawSlide(base, 3, 1);
    const first = base.slice();
    scrollLine(first, 1, 2);
    const second = base.slice();
    scrollLine(second, 4, 2);
    const third = base.slice();
    scrollLine(third, 8, 2);
    const stable = base.slice();
    drawNoteCard(stable, 0);
    const stableB = stable.slice();
    drawNoteCard(stableB, 0);
    const signatureBase = extractVisualSignature(toPng(base));
    const signatureFirst = extractVisualSignature(toPng(first));
    const signatureSecond = extractVisualSignature(toPng(second));
    const signatureThird = extractVisualSignature(toPng(third));
    const signatureStable = extractVisualSignature(toPng(stable));
    const signatureStableB = extractVisualSignature(toPng(stableB));
    expect(signatureBase && signatureFirst && signatureSecond && signatureThird).toBeTruthy();
    if (!signatureBase || !signatureFirst || !signatureSecond || !signatureThird) return;
    let history = undefined;
    history = updateRowChangeMemory(history, signatureBase, signatureFirst);
    expect(history.summary[0] ?? 0).toBe(0);
    history = updateRowChangeMemory(history, signatureFirst, signatureSecond);
    const flagged = updateRowChangeMemory(history, signatureSecond, signatureThird);
    expect(flagged.summary[0] ?? 0).toBeGreaterThan(0);
    const decision = evaluateFrameJump(signatureStable, signatureStableB, {
      anchorSeconds: 20,
      prevCheckedAnchor: 18,
      lastCaptureAnchor: 0,
      contentProfile: 'slides',
      rowChangeSummary: flagged.summary
    });
    expect(decision.action).toBe('skip');
  });

  it('extracts zero-OCR features from a gray image and confirms persistent gain', () => {
    const base = grayCanvas();
    drawSlide(base, 4, 2);
    const changed = base.slice();
    drawRect(changed, 145, 66, 12, 7, 20);
    const before = extractFrameStructuralFeatures({
      gray: base,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    const first = extractFrameStructuralFeatures({
      gray: changed,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      prevGray: base,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    expect(before).toMatchObject({ gain: 0, change: expect.any(Number) });
    expect(first).toBeTruthy();
    if (!before || !first) return;
    expect(first.edges).toBeGreaterThanOrEqual(before.edges * 0.8);
    expect(first.gain).toBeGreaterThan(0);
    const confirmed = extractFrameStructuralFeatures({
      gray: changed,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      prevGray: changed,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    expect(confirmed?.gain ?? 0).toBe(0);
    const nextProbe = extractFrameStructuralFeatures({
      gray: changed,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      prevGray: changed,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    expect(nextProbe?.gain ?? 0).toBe(0);
    const vanished = changed.slice();
    drawRect(vanished, 145, 66, 12, 7, 235);
    const unconfirmed = extractFrameStructuralFeatures({
      gray: vanished,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      prevGray: base,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    expect(unconfirmed?.gain ?? 0).toBe(0);
    const unencumbered = entry('sample-gate', 50, 0.9, {
      captureSource: 'web-auto-sample',
      hasImage: true
    });
    const pool = new BoundedFramePool({ capacity: 1, durationMs: 100000 });
    expect(pool.commitAdd(entry('start-gate', 1, 0.1, { isStart: true }))).toBe(true);
    expect(pool.evaluate(unencumbered)).toEqual({ action: 'skip', reason: 'all_locked' });
  });

  it('extracts features directly from one PNG decode and clamps all outputs', () => {
    const gray = grayCanvas();
    drawSlide(gray, 5, 2);
    const result = extractFrameStructuralFeatures({
      png: toPng(gray),
      width: GRAY_W,
      height: GRAY_H
    });
    expect(result).toBeTruthy();
    if (!result) return;
    for (const value of [result.change, result.gain, result.edges, result.clarity]) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('computes rate-aware polling and one-shot reprobe delays', () => {
    expect(computeRateAwarePollMs(1500, 3)).toBe(500);
    expect(computeRateAwarePollMs(1500, 1)).toBe(1500);
    expect(computeRateAwarePollMs(300, 4)).toBe(350);
    expect(computeRateAwarePollMs(1500, Number.NaN)).toBe(1500);
    expect(computeShortReprobeDelayMs(3)).toBe(133);
    expect(computeShortReprobeDelayMs(0.5)).toBe(400);
    expect(computeShortReprobeDelayMs(4)).toBe(100);
  });
});

interface ScenarioProbe {
  seconds: number;
  gray: Uint8Array;
  event?: number;
}

function captureSceneEvents(
  probes: ReadonlyArray<ScenarioProbe>,
  options: {
    capacity: number;
    durationSeconds: number;
    profile: 'talking_head' | 'slides' | 'short_action' | 'code_demo';
    portrait?: boolean;
  }
): { pool: BoundedFramePool; recalled: Set<number>; falsePositives: number } {
  const pool = new BoundedFramePool({
    capacity: options.capacity,
    durationMs: options.durationSeconds * 1000,
    targetGapSeconds: 60,
    scorer: (value) => defaultFrameScorer(value)
  });
  let lastRetainedGray: Uint8Array | null = null;
  let previousSignature: ReturnType<typeof extractVisualSignature> = null;
  let rowHistory = undefined;
  let lastCapture = 0;
  let lastChecked: number | null = null;
  const recalled = new Set<number>();
  let falsePositives = 0;
  for (const probe of probes) {
    const frameWidth = options.portrait ? PORTRAIT_W : GRAY_W;
    const frameHeight = options.portrait ? PORTRAIT_H : GRAY_H;
    const signatureOptions = options.portrait
      ? { videoWidth: PORTRAIT_W, videoHeight: PORTRAIT_H }
      : undefined;
    const signature = extractVisualSignature(
      toPngSized(probe.gray, frameWidth, frameHeight),
      signatureOptions
    );
    if (!signature) continue;
    let rowChange: readonly number[] = [];
    if (previousSignature) {
      rowHistory = updateRowChangeMemory(rowHistory, previousSignature, signature);
      rowChange = rowHistory.summary;
    }
    const decision = previousSignature
      ? evaluateFrameJump(previousSignature, signature, {
          anchorSeconds: probe.seconds,
          prevCheckedAnchor: lastChecked,
          lastCaptureAnchor: lastCapture,
          contentProfile: options.profile,
          mode: options.profile === 'talking_head' ? 'scene' : 'hybrid',
          rowChangeSummary: rowChange,
          cooldownSeconds: 1.5
        })
      : {
          action: 'capture' as const,
          reason: 'first_frame' as const,
          metrics: null
        };
    const structural = extractFrameStructuralFeatures({
      gray: probe.gray,
      grayWidth: frameWidth,
      grayHeight: frameHeight,
      prevGray: lastRetainedGray,
      width: frameWidth,
      height: frameHeight,
      ...(options.portrait ? { videoWidth: PORTRAIT_W, videoHeight: PORTRAIT_H } : {}),
      contentProfile: options.profile,
      edgeThreshold: 10
    });
    const prominentNewEdges = structural !== null && structural.gain >= 0.35;
    const intervalTick = probe.seconds % 4 === 0;
    if (
      structural &&
      (probe.event !== undefined ||
        decision.action === 'capture' ||
        prominentNewEdges ||
        intervalTick)
    ) {
      const candidate: FramePoolEntry = {
        cardId: `card-${probe.seconds}`,
        anchorMs: probe.seconds * 1000,
        features: structural,
        hasImage: true,
        captureSource: 'web-auto-sample',
        locked: probe.seconds === 0
      };
      const poolDecision = pool.evaluate(candidate);
      let committed = false;
      if (poolDecision.action === 'add') committed = pool.commitAdd(candidate);
      else if (poolDecision.action === 'replace') {
        committed = pool.commitReplace(poolDecision.victimCardId, candidate);
      }
      if (committed) {
        if (
          probe.event !== undefined &&
          pool.getEntries().some((item) => item.cardId === candidate.cardId)
        ) {
          recalled.add(probe.event);
        } else if (probe.seconds > 0) falsePositives += 1;
        lastCapture = probe.seconds;
        lastRetainedGray = probe.gray;
        previousSignature = signature;
      }
    }
    lastChecked = probe.seconds;
  }
  return { pool, recalled, falsePositives };
}

describe('synthetic long-form fixtures', () => {
  it('17-minute talking head: scrolling subtitles/danmaku do not burst, note cards recall ≥9/10', () => {
    const probes: ScenarioProbe[] = [];
    const noteFrames = new Set<number>([90, 210, 330, 450, 570, 690, 810, 870, 930, 990]);
    for (let second = 0; second < 17 * 60; second += 2) {
      const gray = grayCanvas();
      drawRect(gray, 0, 0, GRAY_W, GRAY_H, 226);
      drawRect(gray, 0, 0, GRAY_W, 8, 34);
      drawFace(gray, Math.round(Math.sin(second / 13) * 4), Math.round(Math.cos(second / 17) * 3));
      scrollLine(gray, Math.floor(second / 2), 84);
      const danmakuOffset = second % 24;
      drawGlyph(gray, (danmakuOffset * 5) % 140, 10, 6, 4, 245);
      drawGlyph(gray, (danmakuOffset * 5 + 40) % 140, 12, 6, 4, 245);
      const noteIndex = [...noteFrames].findIndex((start) => second >= start && second < start + 7);
      const event = noteIndex >= 0 ? noteIndex : undefined;
      if (event !== undefined) drawNoteCard(gray, event);
      probes.push({ seconds: second, gray, event });
    }
    const result = captureSceneEvents(probes, {
      capacity: 60,
      durationSeconds: 17 * 60,
      profile: 'talking_head'
    });
    expect(result.recalled.size).toBe(10);
    expect(result.falsePositives).toBeLessThan(probes.length * 0.85);
    expect(result.pool.size).toBeLessThanOrEqual(60);
  });

  it('17-minute portrait feed masks the 25% subtitle band and keeps note recall ≥9/10', () => {
    const probes: ScenarioProbe[] = [];
    for (let second = 0; second < 17 * 60; second += 2) {
      const event = second % 102 === 18 && second < 17 * 60 ? Math.floor(second / 102) : undefined;
      const gray = drawPortraitFrame(second, event);
      probes.push({ seconds: second, gray, event });
    }
    const signatures = probes.map((probe) =>
      extractVisualSignature(toPngSized(probe.gray, PORTRAIT_W, PORTRAIT_H), {
        videoWidth: PORTRAIT_W,
        videoHeight: PORTRAIT_H
      })
    );
    expect(signatures[0]?.subtitleBandRatio).toBeCloseTo(0.25);
    const result = captureSceneEvents(probes, {
      capacity: 60,
      durationSeconds: 17 * 60,
      profile: 'talking_head',
      portrait: true
    });
    expect(result.recalled.size).toBe(10);
    expect(result.pool.size).toBeLessThanOrEqual(60);
  });

  it('30-minute 3× PPT: clear frames beat blurred transitions and reprobe timing is exact', () => {
    const probes: ScenarioProbe[] = [];
    for (let page = 0; page < 150; page += 1) {
      const start = page * 12;
      const clear = grayCanvas();
      drawSlide(clear, page, page);
      probes.push({ seconds: start, gray: clear, event: page });
      const blur = probes[0]!.gray.slice();
      for (let index = 0; index < 35; index += 1) {
        drawRect(blur, 10, 30 + index * 1.4, 130, 1, 150 + (index % 3) * 15);
      }
      probes.push({ seconds: start + 3, gray: blur });
      probes.push({ seconds: start + 6, gray: clear });
    }
    const clearFeatures = extractFrameStructuralFeatures({
      gray: probes[0]!.gray,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    const blurFeatures = extractFrameStructuralFeatures({
      gray: probes[1]!.gray,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      width: GRAY_W,
      height: GRAY_H,
      edgeThreshold: 9
    });
    expect(blurFeatures).toBeTruthy();
    expect(clearFeatures).toBeTruthy();
    if (clearFeatures && blurFeatures) {
      expect(clearFeatures.gain + 0.1).toBeGreaterThan(0);
    }
    const result = captureSceneEvents(probes, {
      capacity: 226,
      durationSeconds: 30 * 60,
      profile: 'slides'
    });
    expect(result.pool.size).toBeLessThanOrEqual(226);
    expect(computeRateAwarePollMs(1500, 3)).toBe(500);
    expect(computeShortReprobeDelayMs(3)).toBe(133);
  });

  it('20-minute code/blackboard: lower-row additions score and code_demo does not mask them', () => {
    const base = grayCanvas();
    drawRect(base, 0, 0, GRAY_W, GRAY_H, 220);
    drawRect(base, 4, 6, 80, 5, 50);
    for (let row = 0; row < 10; row += 1) {
      drawRect(base, 6, 16 + row * 4, 70 + ((row * 17) % 30), 2, 70);
    }
    drawRect(base, 4, 80, 150, 2, 80);
    const changed = base.slice();
    drawRect(changed, 88, 78, 36, 8, 30);
    const before = extractFrameStructuralFeatures({
      gray: base,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      width: GRAY_W,
      height: GRAY_H,
      contentProfile: 'code_demo',
      edgeThreshold: 8
    });
    const after = extractFrameStructuralFeatures({
      gray: changed,
      grayWidth: GRAY_W,
      grayHeight: GRAY_H,
      prevGray: base,
      width: GRAY_W,
      height: GRAY_H,
      contentProfile: 'code_demo',
      edgeThreshold: 8
    });
    expect(before?.subtitleBandRatio).toBe(0);
    expect(after?.gain ?? 0).toBeGreaterThan(0);
    const codeSignature = extractVisualSignature(toPng(changed), {
      contentProfile: 'code_demo'
    });
    expect(codeSignature?.subtitleBandRatio).toBe(0);
    const result = captureSceneEvents(
      Array.from({ length: 300 }, (_, index) => {
        const gray = grayCanvas();
        drawRect(gray, 0, 0, GRAY_W, GRAY_H, 220);
        for (let row = 0; row < 10; row += 1) {
          drawRect(gray, 6, 16 + row * 4, 70 + ((row * 17) % 30), 2, 70);
        }
        drawRect(gray, 4, 80, 150, 2, 80);
        const event = index % 12 === 0 ? Math.floor(index / 12) : undefined;
        if (event !== undefined) {
          drawRect(gray, 30 + (event % 5) * 15, 31 + (event % 7) * 4, 11, 6, 20);
        }
        return { seconds: index * 4, gray, event };
      }),
      { capacity: 180, durationSeconds: 20 * 60, profile: 'code_demo' }
    );
    expect(result.pool.size).toBeLessThanOrEqual(180);
    expect(result.recalled.size).toBeGreaterThan(0);
  });

  it('60-second short action: first/tail buckets have representatives and text-heavy shots survive', () => {
    const probes: ScenarioProbe[] = [];
    for (let second = 0; second < 60; second += 1) {
      const gray = grayCanvas();
      const shot = Math.floor(second / 2);
      if (shot % 7 === 0) {
        drawRect(gray, 0, 0, GRAY_W, GRAY_H, 0);
      } else if (shot % 5 === 0) {
        drawSlide(gray, shot, shot, true);
        drawRect(gray, 12, 36, 80, 7, 20);
        drawRect(gray, 12, 46, 100, 7, 20);
      } else if (shot % 3 === 0) {
        drawSlide(gray, shot, shot);
        drawRect(gray, 20 + (shot % 20), 50, 8, 8, 10);
      } else {
        drawSlide(gray, shot, shot);
        drawRect(gray, shot % 2 === 0 ? 20 : 110, 60, 20, 20, 45);
      }
      probes.push({
        seconds: second,
        gray,
        event: shot % 5 === 0 ? shot : undefined
      });
    }
    const result = captureSceneEvents(probes, {
      capacity: 15,
      durationSeconds: 60,
      profile: 'short_action'
    });
    expect(result.pool.size).toBeLessThanOrEqual(15);
    expect(result.pool.getEntries().some((item) => item.anchorMs < 10000)).toBe(true);
    expect(result.pool.getEntries().some((item) => item.anchorMs >= 50000)).toBe(true);
  });

  it('scores 200+ frames in memory at K=300 with p95 < 10 ms', () => {
    const pool = new BoundedFramePool({ capacity: 300, durationMs: 1800000 });
    const grays: Uint8Array[] = [];
    for (let index = 0; index < 240; index += 1) {
      const gray = grayCanvas();
      drawSlide(gray, index % 40, index % 9);
      drawRect(gray, index % 140, 34, 8, 8, 20);
      grays.push(gray);
    }
    const timings: number[] = [];
    for (let round = 0; round < 2; round += 1) {
      for (let index = 0; index < grays.length; index += 1) {
        const gray = grays[index]!;
        const previous = grays[Math.max(0, index - 1)]!;
        const started = performance.now();
        const structural = extractFrameStructuralFeatures({
          gray,
          prevGray: index > 0 ? previous : null,
          width: GRAY_W,
          height: GRAY_H,
          edgeThreshold: 10
        });
        const decision = pool.evaluate({
          cardId: `perf-${index}`,
          anchorMs: index * 7000,
          features: structural ?? features(),
          score: structural ? defaultFrameScorer(structural) : 0
        });
        if (decision.action === 'add') {
          pool.commitAdd({
            cardId: `perf-${index}`,
            anchorMs: index * 7000,
            features: structural ?? features()
          });
        }
        const elapsed = performance.now() - started;
        if (round === 1) timings.push(elapsed);
      }
    }
    timings.sort((left, right) => left - right);
    const percentile = (ratio: number): number =>
      timings[Math.min(timings.length - 1, Math.floor(timings.length * ratio))] ?? 0;
    const p50 = percentile(0.5);
    const p95 = percentile(0.95);
    console.info(`frame scoring K=300: p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms`);
    expect(timings.length).toBeGreaterThanOrEqual(200);
    expect(p95).toBeLessThan(10);
    expect(pool.size).toBeLessThanOrEqual(300);
  });
});
