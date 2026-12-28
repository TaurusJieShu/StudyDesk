import { describe, expect, it } from 'vitest';
import { AudioRingBuffer } from '../../src/renderer/src/features/audio/ringBuffer';
import { downsampleTo16k, encodeWav16Bit } from '../../src/renderer/src/features/audio/wav';

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

describe('encodeWav16Bit', () => {
  it('writes a valid mono 16-bit PCM WAV header and clamped samples', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
    const wav = encodeWav16Bit(samples, 16000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

    expect(wav.byteLength).toBe(44 + samples.length * 2);
    expect(readAscii(view, 0, 4)).toBe('RIFF');
    expect(readAscii(view, 8, 4)).toBe('WAVE');
    expect(readAscii(view, 12, 4)).toBe('fmt ');
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(readAscii(view, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(46, true)).toBeGreaterThan(16000);
    expect(view.getInt16(48, true)).toBeLessThan(-16000);
    expect(view.getInt16(50, true)).toBe(32767);
    expect(view.getInt16(52, true)).toBe(-32768);
  });
});

describe('downsampleTo16k', () => {
  it('averages each group of three 48k samples into one 16k sample', () => {
    const input = new Float32Array([0, 0, 3, 3, 3, 0, 1.5, 1.5, 1.5]);
    const output = downsampleTo16k(input, 48000);
    expect(Array.from(output)).toEqual([1, 2, 1.5]);
  });

  it('returns a copy when already at 16k', () => {
    const input = new Float32Array([0.1, 0.2]);
    const output = downsampleTo16k(input, 16000);
    expect(output).not.toBe(input);
    expect(Array.from(output)).toEqual(Array.from(input));
  });
});

describe('AudioRingBuffer', () => {
  it('keeps the latest samples across wraparound', () => {
    const ring = new AudioRingBuffer(10, 2.5);
    expect(ring.capacitySamples).toBe(25);
    ring.push(new Float32Array([...Array(20).keys()].map((n) => n)));
    expect(ring.availableSeconds).toBe(2);
    ring.push(new Float32Array([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]));
    expect(ring.availableSeconds).toBe(2.5);
    expect(Array.from(ring.latestSamples(0.5))).toEqual([25, 26, 27, 28, 29]);
    expect(Array.from(ring.latestSamples(2.5))).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 5)
    );
    expect(Array.from(ring.latestSamples(10))).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 5)
    );
  });

  it('returns an empty buffer before any audio arrives', () => {
    const ring = new AudioRingBuffer(16000, 34);
    expect(ring.availableSeconds).toBe(0);
    expect(ring.latestSamples(30).length).toBe(0);
  });
});
