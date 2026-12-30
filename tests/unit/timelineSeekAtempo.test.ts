import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CardWithMeta } from '../../src/entities/store/studyStore';
import { buildPack } from '../../src/entities/vpm/pack';
import {
  DEFAULT_REVISIT_WINDOW_SECONDS,
  SENSITIVITY_PRESETS,
  evaluateFrameJump,
  extractVisualSignature,
  isRevisitDuplicate,
  type FrameJumpContext,
  type VisualSignature
} from '../../src/plugins/video-distill/sceneDetector';
import {
  buildAtempoFilterChain,
  clampPlaybackRate,
  computeMissingRanges,
  computeRangeOverlapRatio,
  mapTranscriptSegmentsToVideoTime,
  mergeTimeRanges,
  normalizeAudioSpeedTo1x,
  shouldSkipRevisitAudio
} from '../../src/plugins/video-distill/timelineAudio';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-timeline-seek-atempo-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Synthetic slide fixtures (same layout family as sceneDetector test) */
/* ------------------------------------------------------------------ */

const SLIDE_WIDTH = 320;
const SLIDE_HEIGHT = 180;

type Rgb = [number, number, number];

function fillRect(
  image: PNG,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Rgb
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(image.width, Math.ceil(x + width));
  const y1 = Math.min(image.height, Math.ceil(y + height));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const offset = (py * image.width + px) * 4;
      image.data[offset] = color[0];
      image.data[offset + 1] = color[1];
      image.data[offset + 2] = color[2];
      image.data[offset + 3] = 255;
    }
  }
}

function blankSlide(background: Rgb): PNG {
  const image = new PNG({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT });
  fillRect(image, 0, 0, SLIDE_WIDTH, SLIDE_HEIGHT, background);
  return image;
}

function baseSlidePng(): Buffer {
  const image = blankSlide([246, 246, 242]);
  fillRect(image, 18, 14, 200, 18, [28, 34, 48]);
  fillRect(image, 18, 46, 284, 3, [130, 136, 148]);
  fillRect(image, 26, 62, 170, 9, [52, 58, 70]);
  fillRect(image, 26, 82, 214, 9, [52, 58, 70]);
  fillRect(image, 26, 102, 140, 9, [52, 58, 70]);
  return PNG.sync.write(image);
}

function flippedSlidePng(): Buffer {
  const image = blankSlide([18, 24, 58]);
  fillRect(image, 20, 18, 280, 30, [244, 244, 244]);
  fillRect(image, 32, 66, 110, 92, [232, 178, 54]);
  fillRect(image, 164, 66, 130, 40, [82, 196, 236]);
  fillRect(image, 164, 118, 130, 40, [240, 92, 118]);
  return PNG.sync.write(image);
}

function signatureOf(png: Buffer): VisualSignature {
  const signature = extractVisualSignature(png);
  if (!signature) throw new Error('failed to extract visual signature');
  return signature;
}

const PNG_BASE = baseSlidePng();
const PNG_FLIP = flippedSlidePng();
const SIG_BASE = signatureOf(PNG_BASE);
const SIG_FLIP = signatureOf(PNG_FLIP);

function jumpContext(overrides: Partial<FrameJumpContext> = {}): FrameJumpContext {
  return {
    anchorSeconds: 10,
    paused: false,
    prevCheckedAnchor: 6,
    lastCaptureAnchor: 2,
    mode: 'scene',
    sensitivity: 'medium',
    ...overrides
  };
}

/* ------------------------------------------------------------------ */
/* Rate-aware frame jump detection / seek settle / revisit dedup       */
/* ------------------------------------------------------------------ */

describe('sceneDetector rate-aware seek + revisit handling', () => {
  it('does not false-trigger seek_jump for 3.0x playback (1.5s wall, 4.5s video)', () => {
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 14.5,
        prevCheckedAnchor: 10,
        lastCaptureAnchor: 0,
        elapsedWallSeconds: 1.5,
        playbackRate: 3
      })
    );
    expect(decision.action).toBe('skip');
    expect(decision.reason).toBe('duplicate_skip');
    expect(decision.metrics).not.toBeNull();
  });

  it('still captures a genuine scene change during 3.0x playback without calling it a seek', () => {
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_FLIP,
      jumpContext({
        anchorSeconds: 14.5,
        prevCheckedAnchor: 10,
        lastCaptureAnchor: 0,
        elapsedWallSeconds: 1.5,
        playbackRate: 3
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('scene_jump');
  });

  it('classifies a true +20s jump at 3.0x as seek_forward', () => {
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 30,
        prevCheckedAnchor: 10,
        lastCaptureAnchor: 9.5,
        elapsedWallSeconds: 1.5,
        playbackRate: 3
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_forward');
    expect(decision.metrics).not.toBeNull();
  });

  it('classifies a -15s rewind as seek_backward', () => {
    const decision = evaluateFrameJump(
      SIG_FLIP,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 20,
        prevCheckedAnchor: 35,
        lastCaptureAnchor: 35,
        elapsedWallSeconds: 1.5,
        playbackRate: 1
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_backward');
  });

  it('skips frames while scrubbing (seeking) or buffering (readyState < 2)', () => {
    const seeking = evaluateFrameJump(
      SIG_BASE,
      SIG_FLIP,
      jumpContext({
        anchorSeconds: 30,
        prevCheckedAnchor: 10,
        elapsedWallSeconds: 1.5,
        playbackRate: 3,
        seeking: true
      })
    );
    expect(seeking).toMatchObject({ action: 'skip', reason: 'seeking_settle_skip' });

    const buffering = evaluateFrameJump(
      SIG_BASE,
      SIG_FLIP,
      jumpContext({
        anchorSeconds: 30,
        prevCheckedAnchor: 10,
        elapsedWallSeconds: 1.5,
        playbackRate: 3,
        readyState: 1
      })
    );
    expect(buffering).toMatchObject({ action: 'skip', reason: 'seeking_settle_skip' });

    const bufferingLow = evaluateFrameJump(SIG_BASE, SIG_FLIP, jumpContext({ readyState: 0 }));
    expect(bufferingLow.reason).toBe('seeking_settle_skip');
  });

  it('holds the settle guard even before the first frame, then proceeds once readyState >= 2', () => {
    const pending = evaluateFrameJump(
      null,
      SIG_BASE,
      jumpContext({ prevCheckedAnchor: null, lastCaptureAnchor: null, readyState: 1 })
    );
    expect(pending).toMatchObject({
      action: 'skip',
      reason: 'seeking_settle_skip',
      metrics: null
    });

    const ready = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 30,
        prevCheckedAnchor: 10,
        lastCaptureAnchor: 0,
        elapsedWallSeconds: 1.5,
        playbackRate: 3,
        readyState: 4
      })
    );
    expect(ready).toMatchObject({ action: 'capture', reason: 'seek_forward' });
  });

  it('keeps the legacy seek_jump path when elapsedWallSeconds is not supplied', () => {
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 30,
        prevCheckedAnchor: 10,
        lastCaptureAnchor: 29.5
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_jump');
  });

  it('returns revisit_skip when rewinding onto a previously captured slide within ±4s', () => {
    const capturedFrames = [{ anchorSeconds: 100, signature: SIG_BASE }];
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 102,
        prevCheckedAnchor: 120,
        lastCaptureAnchor: 120,
        elapsedWallSeconds: 1.5,
        playbackRate: 1,
        capturedFrames
      })
    );
    expect(decision.action).toBe('skip');
    expect(decision.reason).toBe('revisit_skip');
    expect(decision.metrics).not.toBeNull();
  });

  it('captures a clean seek_backward when rewinding into a previously skipped gap', () => {
    const capturedFrames = [{ anchorSeconds: 100, signature: SIG_BASE }];
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 60,
        prevCheckedAnchor: 120,
        lastCaptureAnchor: 120,
        elapsedWallSeconds: 1.5,
        playbackRate: 1,
        capturedFrames
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_backward');
  });

  it('captures a clean seek_backward when the rewound timestamp shows a changed slide', () => {
    const capturedFrames = [{ anchorSeconds: 100, signature: SIG_BASE }];
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_FLIP,
      jumpContext({
        anchorSeconds: 102,
        prevCheckedAnchor: 120,
        lastCaptureAnchor: 120,
        elapsedWallSeconds: 1.5,
        playbackRate: 1,
        capturedFrames
      })
    );
    expect(decision.action).toBe('capture');
    expect(decision.reason).toBe('seek_backward');
  });

  it('does not apply revisit dedup during normal forward playback', () => {
    const capturedFrames = [{ anchorSeconds: 100, signature: SIG_BASE }];
    const decision = evaluateFrameJump(
      SIG_BASE,
      SIG_BASE,
      jumpContext({
        anchorSeconds: 101.5,
        prevCheckedAnchor: 100,
        lastCaptureAnchor: 90,
        elapsedWallSeconds: 1.5,
        playbackRate: 1,
        capturedFrames
      })
    );
    expect(decision.action).toBe('skip');
    expect(decision.reason).toBe('duplicate_skip');
  });

  it('isRevisitDuplicate honours the revisit window and visual-change check', () => {
    const medium = SENSITIVITY_PRESETS.medium;
    const captured = [{ anchorSeconds: 100, signature: SIG_BASE }];
    expect(
      isRevisitDuplicate(104, SIG_BASE, captured, medium, DEFAULT_REVISIT_WINDOW_SECONDS)
    ).toBe(true);
    expect(
      isRevisitDuplicate(104.5, SIG_BASE, captured, medium, DEFAULT_REVISIT_WINDOW_SECONDS)
    ).toBe(false);
    expect(isRevisitDuplicate(100, SIG_FLIP, captured, medium)).toBe(false);
    expect(isRevisitDuplicate(100, SIG_BASE, captured, medium, 0)).toBe(true);
    expect(isRevisitDuplicate(100.1, SIG_BASE, captured, medium, 0)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* atempo filter chain                                                 */
/* ------------------------------------------------------------------ */

describe('buildAtempoFilterChain', () => {
  it('maps standard rates to FFmpeg atempo chains that restore 1.0x', () => {
    expect(buildAtempoFilterChain(0.5)).toBe('atempo=2');
    expect(buildAtempoFilterChain(0.75)).toBe('atempo=1.3333');
    expect(buildAtempoFilterChain(1.0)).toBeNull();
    expect(buildAtempoFilterChain(1.5)).toBe('atempo=0.6667');
    expect(buildAtempoFilterChain(2.0)).toBe('atempo=0.5');
    expect(buildAtempoFilterChain(3.0)).toBe('atempo=0.5,atempo=0.6667');
  });

  it('returns null inside the ±5% no-op band and for invalid rates', () => {
    expect(buildAtempoFilterChain(1.04)).toBeNull();
    expect(buildAtempoFilterChain(0.96)).toBeNull();
    expect(buildAtempoFilterChain(0)).toBeNull();
    expect(buildAtempoFilterChain(Number.NaN)).toBeNull();
    expect(buildAtempoFilterChain(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('clamps extreme playback rates to 0.25x–4.0x before decomposing', () => {
    expect(clampPlaybackRate(0.01)).toBe(0.25);
    expect(clampPlaybackRate(99)).toBe(4);
    expect(clampPlaybackRate(-3)).toBe(1);
    expect(clampPlaybackRate('3')).toBe(1);
    expect(buildAtempoFilterChain(4.0)).toBe('atempo=0.5,atempo=0.5');
    expect(buildAtempoFilterChain(0.25)).toBe('atempo=2,atempo=2');
    expect(buildAtempoFilterChain(10)).toBe('atempo=0.5,atempo=0.5');
  });

  it('keeps every atempo stage inside [0.5, 2.0] and the product near 1/rate', () => {
    const rates = [0.25, 0.3, 0.5, 0.75, 0.9, 1.1, 1.25, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0];
    for (const rate of rates) {
      const chain = buildAtempoFilterChain(rate);
      expect(chain).not.toBeNull();
      const stages = (chain ?? '').split(',').map((part) => {
        expect(part.startsWith('atempo=')).toBe(true);
        return Number(part.slice('atempo='.length));
      });
      expect(stages.length).toBeGreaterThan(0);
      for (const stage of stages) {
        expect(stage).toBeGreaterThanOrEqual(0.5);
        expect(stage).toBeLessThanOrEqual(2.0);
      }
      const product = stages.reduce((accumulator, stage) => accumulator * stage, 1);
      expect(product).toBeCloseTo(1 / clampPlaybackRate(rate), 3);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Real ffmpeg normalization + graceful fallback                       */
/* ------------------------------------------------------------------ */

function writeToneWav(filePath: string, seconds: number, sampleRate = 16000): void {
  const sampleCount = Math.round(seconds * sampleRate);
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 12000);
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  fs.writeFileSync(filePath, buffer);
}

function readWavDurationSeconds(wavPath: string): number {
  const buffer = fs.readFileSync(wavPath);
  expect(buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(buffer.subarray(8, 12).toString('ascii')).toBe('WAVE');
  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let channels = 0;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      byteRate = buffer.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  expect(channels).toBe(1);
  expect(sampleRate).toBe(16000);
  expect(byteRate).toBeGreaterThan(0);
  return dataSize / byteRate;
}

describe('normalizeAudioSpeedTo1x', () => {
  it('is a no-op at 1.0x and never spawns ffmpeg', async () => {
    const input = path.join(tmpRoot, 'noop-in.wav');
    const output = path.join(tmpRoot, 'noop-out.wav');
    writeToneWav(input, 1);
    const result = await normalizeAudioSpeedTo1x(input, output, 1.0, {
      ffmpegBin: path.join(tmpRoot, 'definitely-missing-ffmpeg')
    });
    expect(result).toEqual({
      wavPath: input,
      normalized: false,
      timeScale: 1,
      filterChain: null
    });
    expect(fs.existsSync(output)).toBe(false);
  });

  it('normalizes a synthetic 2s WAV recorded at 3.0x into a ~6s 1.0x WAV with real ffmpeg', async () => {
    const input = path.join(tmpRoot, 'speed3x.wav');
    const output = path.join(tmpRoot, 'speed1x.wav');
    writeToneWav(input, 2);
    expect(readWavDurationSeconds(input)).toBeCloseTo(2, 2);

    const result = await normalizeAudioSpeedTo1x(input, output, 3.0);
    expect(result.normalized).toBe(true);
    expect(result.wavPath).toBe(output);
    expect(result.timeScale).toBe(1);
    expect(result.filterChain).toBe('atempo=0.5,atempo=0.6667');
    expect(result.error).toBeUndefined();
    expect(fs.statSync(output).size).toBeGreaterThan(44);

    const durationSeconds = readWavDurationSeconds(output);
    expect(durationSeconds).toBeGreaterThan(5.7);
    expect(durationSeconds).toBeLessThan(6.3);
  });

  it('falls back to the original WAV when ffmpegBin is missing', async () => {
    const input = path.join(tmpRoot, 'fallback-in.wav');
    const output = path.join(tmpRoot, 'fallback-out.wav');
    writeToneWav(input, 1);
    const result = await normalizeAudioSpeedTo1x(input, output, 3.0, {
      ffmpegBin: path.join(tmpRoot, 'missing-ffmpeg-bin')
    });
    expect(result.wavPath).toBe(input);
    expect(result.normalized).toBe(false);
    expect(result.timeScale).toBe(3);
    expect(result.filterChain).toBe('atempo=0.5,atempo=0.6667');
    expect(typeof result.error).toBe('string');
    expect(result.error?.length ?? 0).toBeGreaterThan(0);
    expect(fs.existsSync(output)).toBe(false);
  });

  it('falls back gracefully on invalid input and clamps the fallback timeScale', async () => {
    const missingInput = path.join(tmpRoot, 'does-not-exist.wav');
    const output = path.join(tmpRoot, 'invalid-out.wav');
    const result = await normalizeAudioSpeedTo1x(missingInput, output, 99);
    expect(result.wavPath).toBe(missingInput);
    expect(result.normalized).toBe(false);
    expect(result.timeScale).toBe(4);
    expect(result.filterChain).toBe('atempo=0.5,atempo=0.5');
    expect(result.error).toBeTruthy();
  });
});

describe('mapTranscriptSegmentsToVideoTime', () => {
  it('keeps normalized timestamps as video seconds', () => {
    const segments = [
      { time: 0, text: 'a' },
      { time: 1.25, text: 'b' }
    ];
    expect(
      mapTranscriptSegmentsToVideoTime(segments, { playbackRate: 3, normalizedTo1x: true })
    ).toEqual(segments);
  });

  it('multiplies by the clamped playback rate (rounded to 2 decimals) without ffmpeg', () => {
    const segments = [
      { time: 0, text: 'a' },
      { time: 1.25, text: 'b' },
      { time: 2.5, text: 'c' }
    ];
    expect(
      mapTranscriptSegmentsToVideoTime(segments, { playbackRate: 3, normalizedTo1x: false })
    ).toEqual([
      { time: 0, text: 'a' },
      { time: 3.75, text: 'b' },
      { time: 7.5, text: 'c' }
    ]);
    expect(
      mapTranscriptSegmentsToVideoTime([{ time: 1.234, text: 'x' }], {
        playbackRate: Number.NaN,
        normalizedTo1x: false
      })
    ).toEqual([{ time: 1.23, text: 'x' }]);
    expect(
      mapTranscriptSegmentsToVideoTime([{ time: 1, text: 'x' }], {
        playbackRate: 0.1,
        normalizedTo1x: false
      })
    ).toEqual([{ time: 0.25, text: 'x' }]);
  });
});

/* ------------------------------------------------------------------ */
/* Time range algebra                                                  */
/* ------------------------------------------------------------------ */

describe('timeline range algebra', () => {
  it('mergeTimeRanges filters empty ranges, sorts, and merges overlap/touch within tolerance', () => {
    const input: Array<[number, number]> = [
      [5, 10],
      [1, 3],
      [9, 12],
      [3, 4],
      [20, 20],
      [25, 10],
      [Number.NaN, 3]
    ];
    const snapshot = input.map((range) => [...range]);
    expect(mergeTimeRanges(input)).toEqual([
      [1, 4],
      [5, 12]
    ]);
    expect(input).toEqual(snapshot);
    expect(mergeTimeRanges([])).toEqual([]);
    expect(
      mergeTimeRanges([
        [0, 10],
        [10, 20]
      ])
    ).toEqual([[0, 20]]);
  });

  it('mergeTimeRanges honours the gap tolerance and near-touching coverage', () => {
    expect(
      mergeTimeRanges([
        [0, 10],
        [10.04, 20]
      ])
    ).toEqual([[0, 20]]);
    expect(
      mergeTimeRanges([
        [0, 10],
        [10.06, 20]
      ])
    ).toEqual([
      [0, 10],
      [10.06, 20]
    ]);
    expect(
      mergeTimeRanges(
        [
          [0, 10],
          [10.04, 20]
        ],
        0
      )
    ).toEqual([
      [0, 10],
      [10.04, 20]
    ]);
    expect(
      mergeTimeRanges(
        [
          [0, 5],
          [6, 10],
          [20, 30]
        ],
        1.5
      )
    ).toEqual([
      [0, 10],
      [20, 30]
    ]);
  });

  it('computeRangeOverlapRatio never double-counts overlapping covered ranges', () => {
    expect(
      computeRangeOverlapRatio(0, 20, [
        [0, 10],
        [8, 20]
      ])
    ).toBe(1);
    expect(
      computeRangeOverlapRatio(0, 30, [
        [0, 10],
        [20, 30]
      ])
    ).toBeCloseTo(20 / 30, 5);
    expect(
      computeRangeOverlapRatio(100, 120, [
        [90, 108],
        [110, 130]
      ])
    ).toBeCloseTo(0.9, 5);
    expect(computeRangeOverlapRatio(120, 130, [[100, 125]])).toBeCloseTo(0.5, 5);
    expect(computeRangeOverlapRatio(10, 14, [[11, 13]])).toBeCloseTo(0.5, 5);
    expect(
      computeRangeOverlapRatio(10, 14, [
        [13, 11],
        [13, 13]
      ])
    ).toBe(0);
  });

  it('computeRangeOverlapRatio handles invalid, unsorted and out-of-range coverage', () => {
    expect(computeRangeOverlapRatio(10, 10, [[0, 20]])).toBe(0);
    expect(computeRangeOverlapRatio(12, 10, [[0, 20]])).toBe(0);
    expect(computeRangeOverlapRatio(Number.NaN, 10, [[0, 20]])).toBe(0);
    expect(computeRangeOverlapRatio(30, 40, [[0, 20]])).toBe(0);
    expect(
      computeRangeOverlapRatio(15, 25, [
        [20, 30],
        [0, 10],
        [5, 12]
      ])
    ).toBeCloseTo(0.5, 5);
    expect(computeRangeOverlapRatio(0, 10, [])).toBe(0);
  });

  it('shouldSkipRevisitAudio skips only when the uncovered tail is below tolerance', () => {
    // 100–118 covered, 2s new tail: keep the whole chunk (P0-2) so the tail
    // is never silently lost.
    expect(shouldSkipRevisitAudio(100, 120, [[100, 118]])).toEqual({
      skip: false,
      overlapRatio: 0.9,
      uncoveredSeconds: 2
    });
    expect(shouldSkipRevisitAudio(100, 120, [[100, 110]])).toEqual({
      skip: false,
      overlapRatio: 0.5,
      uncoveredSeconds: 10
    });
    expect(shouldSkipRevisitAudio(0, 10, [[0, 8]])).toEqual({
      skip: false,
      overlapRatio: 0.8,
      uncoveredSeconds: 2
    });
    // A full repeat (only sample-error residue) is skipped.
    const residue = shouldSkipRevisitAudio(0, 10, [[0, 9.8]]);
    expect(residue.skip).toBe(true);
    expect(residue.overlapRatio).toBeCloseTo(0.98, 5);
    expect(residue.uncoveredSeconds).toBeCloseTo(0.2, 5);
    // Custom tail tolerance (1s) applies to the uncovered remainder.
    const tolerant = shouldSkipRevisitAudio(100, 120, [[100, 119.5]], 1);
    expect(tolerant.skip).toBe(true);
    expect(tolerant.overlapRatio).toBeCloseTo(0.975, 5);
    expect(tolerant.uncoveredSeconds).toBeCloseTo(0.5, 5);
    expect(
      shouldSkipRevisitAudio(
        100,
        120,
        [
          [90, 110],
          [110, 125]
        ]
      )
    ).toEqual({
      skip: true,
      overlapRatio: 1,
      uncoveredSeconds: 0
    });
  });

  it('shouldSkipRevisitAudio never skips short or invalid ranges', () => {
    expect(shouldSkipRevisitAudio(10, 10, [[0, 20]])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: 0
    });
    expect(shouldSkipRevisitAudio(12, 10, [[0, 20]])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: 0
    });
    expect(shouldSkipRevisitAudio(Number.NaN, 10, [[0, 20]])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: 0
    });
    expect(shouldSkipRevisitAudio(10, 20, [])).toEqual({
      skip: false,
      overlapRatio: 0,
      uncoveredSeconds: 10
    });
  });

  it('computeMissingRanges finds gaps for continuous, skipped-gap and rewind-revisit coverage', () => {
    expect(
      computeMissingRanges(
        [
          [0, 20],
          [20, 40]
        ],
        40
      )
    ).toEqual([]);
    expect(
      computeMissingRanges(
        [
          [0, 10],
          [20, 30]
        ],
        40
      )
    ).toEqual([
      [10, 20],
      [30, 40]
    ]);
    expect(
      computeMissingRanges(
        [
          [0, 10],
          [5, 15],
          [10, 20]
        ],
        30
      )
    ).toEqual([[20, 30]]);
    expect(computeMissingRanges([], 25)).toEqual([[0, 25]]);
    expect(computeMissingRanges([[15, 25]], 30)).toEqual([
      [0, 15],
      [25, 30]
    ]);
  });

  it('computeMissingRanges clamps coverage to the duration and coalesces tiny gaps', () => {
    expect(computeMissingRanges([[0, 60]], 30)).toEqual([]);
    expect(computeMissingRanges([[-10, 5]], 10)).toEqual([[5, 10]]);
    expect(
      computeMissingRanges(
        [
          [0, 9.98],
          [10, 20]
        ],
        20
      )
    ).toEqual([]);
    expect(computeMissingRanges([[0, 10]], 10.02)).toEqual([]);
    expect(computeMissingRanges([[0, 10]], 0)).toEqual([]);
    expect(computeMissingRanges([[0, 10]], null)).toEqual([]);
    expect(computeMissingRanges([[0, 10]], Number.NaN)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* VPM buildPack chronological ordering + overlapping transcript dedup */
/* ------------------------------------------------------------------ */

function makeCard(
  overrides: Partial<CardWithMeta> & { id: string; anchorSeconds: number }
): CardWithMeta {
  const anchor = Math.max(0, Math.floor(overrides.anchorSeconds));
  return {
    day: '2026-12-25',
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: '算法基础',
    courseUrl: 'https://example.test/course',
    anchor: `${Math.floor(anchor / 60)}:${String(anchor % 60).padStart(2, '0')}`,
    anchorSeconds: anchor,
    image: `assets/2026-12-25/${overrides.id}.png`,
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

describe('VPM buildPack timeline alignment', () => {
  it('orders cards, scenes and frame coverage chronologically after a rewind capture', () => {
    const lateCard = makeCard({
      id: 'card-300',
      anchorSeconds: 300,
      created: '2026-12-25T10:05:00.000+08:00'
    });
    const rewindCard = makeCard({
      id: 'card-120',
      anchorSeconds: 120,
      created: '2026-12-25T10:06:00.000+08:00'
    });
    const pack = buildPack([lateCard, rewindCard]);

    expect(pack.cards.map((card) => card.id)).toEqual(['card-120', 'card-300']);
    expect(pack.scenes.map((scene) => scene.sampled_at)).toEqual([120, 300]);
    expect(pack.scenes.map((scene) => scene.card_id)).toEqual(['card-120', 'card-300']);
    expect(pack.scenes.map((scene) => scene.index)).toEqual([0, 1]);
    expect(pack.manifest.coverage.frames.sampled_at).toEqual([120, 300]);
    expect(pack.manifest.capture.card_ids).toEqual(['card-120', 'card-300']);
  });

  it('breaks equal-timestamp ties deterministically by card_id', () => {
    const second = makeCard({
      id: 'card-b',
      anchorSeconds: 120,
      created: '2026-12-25T10:00:01.000+08:00'
    });
    const first = makeCard({
      id: 'card-a',
      anchorSeconds: 120,
      created: '2026-12-25T10:00:02.000+08:00'
    });
    const pack = buildPack([second, first]);
    expect(pack.scenes.map((scene) => scene.card_id)).toEqual(['card-a', 'card-b']);
  });

  it('sorts transcript segments by video time and dedups overlapping rewind duplicates', () => {
    const lateCard = makeCard({
      id: 'late-card',
      anchorSeconds: 300,
      created: '2026-12-25T10:05:00.000+08:00',
      audioWindowStart: 300,
      audioDurationSeconds: 12,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: '第三段：后序遍历' },
        { time: 4, text: '同一句重复出现' },
        { time: 8, text: '第四段：层序遍历' }
      ]
    });
    const rewindCard = makeCard({
      id: 'rewind-card',
      anchorSeconds: 120,
      created: '2026-12-25T10:06:00.000+08:00',
      audioWindowStart: 120,
      audioDurationSeconds: 11,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: '第一段：前序遍历' },
        { time: 3, text: '第二段：中序遍历' },
        { time: 6, text: '同一句重复出现' },
        { time: 9.5, text: '第二段：中序遍历' }
      ]
    });
    const overlapCard = makeCard({
      id: 'overlap-card',
      anchorSeconds: 301,
      created: '2026-12-25T10:07:00.000+08:00',
      audioWindowStart: 301,
      audioDurationSeconds: 8,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: '相邻但不重复' },
        { time: 3.5, text: ' 同一句重复出现 ' },
        { time: 7.8, text: '第四段：层序遍历' }
      ]
    });

    const pack = buildPack([lateCard, overlapCard, rewindCard]);
    expect(pack.segments.map((segment) => segment.start)).toEqual([
      120, 123, 126, 129.5, 300, 301, 304, 308
    ]);
    expect(pack.segments.map((segment) => segment.text)).toEqual([
      '第一段：前序遍历',
      '第二段：中序遍历',
      '同一句重复出现',
      '第二段：中序遍历',
      '第三段：后序遍历',
      '相邻但不重复',
      '同一句重复出现',
      '第四段：层序遍历'
    ]);
    expect(pack.segments.map((segment) => segment.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(pack.segments.map((segment) => segment.card_id)).toEqual([
      'rewind-card',
      'rewind-card',
      'rewind-card',
      'rewind-card',
      'late-card',
      'overlap-card',
      'late-card',
      'late-card'
    ]);
    expect(pack.manifest.counts.segments).toBe(8);
    expect(pack.segments.every((segment, index) => segment.id.endsWith(`:${index}`))).toBe(true);

    const starts = pack.segments.map((segment) => segment.start);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('tie-breaks equal transcript starts by end then card_id', () => {
    const cardA = makeCard({
      id: 'card-a',
      anchorSeconds: 50,
      audioWindowStart: 50,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: 'B 文本' },
        { time: 4, text: '短句' }
      ]
    });
    const cardB = makeCard({
      id: 'card-b',
      anchorSeconds: 50,
      audioWindowStart: 50,
      audioDurationSeconds: 10,
      transcriptSource: 'whisper-cli · test',
      transcript: [
        { time: 0, text: 'A 文本' },
        { time: 2, text: '另一句' }
      ]
    });
    const pack = buildPack([cardA, cardB]);
    const atFifty = pack.segments.filter((segment) => segment.start === 50);
    expect(atFifty.map((segment) => segment.end)).toEqual([52, 54]);
    expect(atFifty.map((segment) => segment.card_id)).toEqual(['card-b', 'card-a']);
    expect(pack.segments.map((segment) => segment.index)).toEqual([0, 1, 2, 3]);
  });
});
