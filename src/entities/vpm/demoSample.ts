import { PNG } from 'pngjs';

export const SYNTHETIC_DEMO_DAY = '2026-12-24';
export const SYNTHETIC_DEMO_COURSE = 'StudyDesk 合成演示课（内置只读样本）';
export const SYNTHETIC_DEMO_URL = 'https://studydesk.invalid/demo/synthetic-lesson';
export const SYNTHETIC_DEMO_NOTICE =
  '内置合成演示样本（非真实课程）：2 张程序生成的合成帧 + 6 秒合成音频 / 6 段转录；课程时长 10s，转录只覆盖 0:00–0:06（缺口 0:06–0:10）。覆盖不完整，不可当作完整视频备料。';

export interface SyntheticDemoCard {
  id: string;
  anchorSeconds: number;
  created: string;
  note: string;
  png: Buffer;
  audio: Buffer | null;
  transcript: Array<{ time: number; text: string }>;
  audioWindowStart: number | null;
  audioDurationSeconds: number | null;
}

function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let offset = 0; offset < png.data.length; offset += 4) {
    png.data[offset] = rgb[0];
    png.data[offset + 1] = rgb[1];
    png.data[offset + 2] = rgb[2];
    png.data[offset + 3] = 255;
  }
  return PNG.sync.write(png);
}

/** 16-bit mono PCM WAV of near-silent tone/silence; small and deterministic. */
function syntheticWav(seconds: number, sampleRate = 8000): Buffer {
  const samples = Math.max(1, Math.floor(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 220) * 1200);
    buffer.writeInt16LE(value, 44 + index * 2);
  }
  return buffer;
}

export const SYNTHETIC_DEMO_DURATION_SECONDS = 10;

/**
 * Lightweight, deterministic synthetic demo sample embedded in code so a
 * packaged .app can run `--demo` without source-tree fixtures or npm builds.
 * Read-only template: callers copy it into a user-writable demo store.
 */
export function buildSyntheticDemoSample(): SyntheticDemoCard[] {
  const audio = syntheticWav(6);
  const transcript = [
    { time: 0, text: '这是内置合成演示样本，不是真实课程录音。' },
    { time: 0.9, text: '第一帧用于演示采样帧与时间锚点。' },
    { time: 1.8, text: '第二帧带合成音频窗口，窗口起点 0 秒。' },
    { time: 2.8, text: '转录只覆盖前 6 秒，后面 4 秒未捕获。' },
    { time: 3.8, text: '请用 list_packs 与 get_manifest 核对覆盖范围。' },
    { time: 4.8, text: '演示样本不包含任何真实用户数据。' }
  ];
  return [
    {
      id: '20261224-090000-demo',
      anchorSeconds: 1,
      created: '2026-12-24T09:00:00.000+08:00',
      note: '合成演示帧 1（1s）',
      png: solidPng(160, 90, [31, 111, 92]),
      audio: null,
      transcript: [],
      audioWindowStart: null,
      audioDurationSeconds: null
    },
    {
      id: '20261224-090004-demo',
      anchorSeconds: 4,
      created: '2026-12-24T09:00:04.000+08:00',
      note: '合成演示帧 2（4s，带 6 秒合成音频窗口）',
      png: solidPng(160, 90, [240, 198, 116]),
      audio,
      transcript,
      audioWindowStart: 0,
      audioDurationSeconds: 6
    }
  ];
}
