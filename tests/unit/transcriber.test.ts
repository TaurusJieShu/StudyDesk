import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildWhisperPrompt,
  createTranscriber,
  DEFAULT_WHISPER_TERMS,
  ensureSegmentIds,
  findWhisperModel,
  MAX_WHISPER_PROMPT_CHARS,
  OpenAiApiTranscriber,
  parseOpenAiTranscriptionBody,
  parseSpeechHelperOutput,
  parseWhisperJson,
  wavDurationSeconds
} from '../../src/main/transcriber';
import {
  MIN_WHISPER_MODEL_BYTES,
  OFFICIAL_WHISPER_MODEL_BYTES
} from '../../src/plugins/transcriber/whisperModelValidation';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-transcriber-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeExecutable(name: string): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function makeModel(name: string): string {
  const file = path.join(tmp, name);
  const header = Buffer.alloc(64);
  header.write('lmgg');
  [51865, 1500, 384, 6, 4, 448, 384, 6, 4, 80, 1].forEach((v, i) =>
    header.writeInt32LE(v, 4 + i * 4)
  );
  fs.writeFileSync(file, header);
  const bytes =
    Object.entries(OFFICIAL_WHISPER_MODEL_BYTES).find(([key]) => key === name)?.[1] ??
    MIN_WHISPER_MODEL_BYTES;
  fs.truncateSync(file, bytes);
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.from([1]), 0, 1, bytes - 1);
  fs.closeSync(fd);
  return file;
}

describe('parseWhisperJson', () => {
  it('reads token offsets and marks the last token of each segment as a phrase boundary', () => {
    const json = JSON.stringify({
      transcription: [
        {
          offsets: { from: 0, to: 1700 },
          text: ' 先遍历左子树',
          tokens: [
            { text: '[_BEG_]', offsets: { from: 0, to: 0 } },
            { text: '先', offsets: { from: 0, to: 400 } },
            { text: '遍历', offsets: { from: 400, to: 1100 } },
            { text: '左子树', offsets: { from: 1100, to: 1700 } },
            { text: '[_TT_30]', offsets: { from: 1700, to: 1700 } }
          ]
        },
        {
          offsets: { from: 1700, to: 2900 },
          text: ' 再访问根节点',
          tokens: [
            { text: '再', offsets: { from: 1700, to: 1900 } },
            { text: '访问根节点', offsets: { from: 1900, to: 2900 } }
          ]
        }
      ]
    });
    const parsed = parseWhisperJson(json);
    expect(parsed.units.map((unit) => unit.text)).toEqual([
      '先',
      '遍历',
      '左子树',
      '再',
      '访问根节点'
    ]);
    expect(parsed.units.map((unit) => unit.boundaryAfter === true)).toEqual([
      false,
      false,
      true,
      false,
      true
    ]);
    expect(parsed.units[2]?.start).toBeCloseTo(1.1, 3);
    expect(parsed.units[2]?.end).toBeCloseTo(1.7, 3);
  });

  it('falls back to segment offsets when a segment has no tokens', () => {
    const parsed = parseWhisperJson(
      JSON.stringify({
        transcription: [{ offsets: { from: 1000, to: 2500 }, text: '整段文字' }]
      })
    );
    expect(parsed.units).toEqual([{ start: 1, end: 2.5, text: '整段文字', boundaryAfter: true }]);
  });

  it('throws on JSON without transcription', () => {
    expect(() => parseWhisperJson('{"result":{}}')).toThrow(/transcription/);
  });
});

describe('wavDurationSeconds', () => {
  it('reads duration from a canonical RIFF/WAVE header', () => {
    const data = Buffer.alloc(32000);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(data.length, 40);
    const wavPath = path.join(tmp, 'one-second.wav');
    fs.writeFileSync(wavPath, Buffer.concat([header, data]));
    expect(wavDurationSeconds(wavPath)).toBeCloseTo(1, 5);
    expect(wavDurationSeconds(path.join(tmp, 'missing.wav'))).toBeNull();
    fs.writeFileSync(path.join(tmp, 'not-wav.wav'), 'just text');
    expect(wavDurationSeconds(path.join(tmp, 'not-wav.wav'))).toBeNull();
  });
});

describe('A13 timeEstimated + stable segmentId', () => {
  it('flags estimated timestamps per affected segment and leaves real timestamps unflagged', () => {
    const plain = parseOpenAiTranscriptionBody({ text: '只有纯文本' });
    expect(plain?.segments).toHaveLength(1);
    expect(plain?.segments[0]).toMatchObject({ time: 0, timeEstimated: true });
    expect(plain?.segments[0]?.segmentId).toBeTruthy();

    const missing = parseOpenAiTranscriptionBody({
      segments: [{ text: '缺起点一' }, { text: '缺起点二' }, { start: 8, text: '真实起点' }]
    });
    expect(missing?.segments[0]?.timeEstimated).toBe(true);
    expect(missing?.segments[1]?.timeEstimated).toBe(true);
    expect(missing?.segments[2]?.timeEstimated).not.toBe(true);
    expect(missing?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);

    const verbose = parseOpenAiTranscriptionBody({
      segments: [
        { start: 0, text: '第一句' },
        { start: 2.5, text: '第二句' }
      ]
    });
    expect(verbose?.segments.every((segment) => segment.timeEstimated !== true)).toBe(true);
    expect(verbose?.segments.every((segment) => Boolean(segment.segmentId))).toBe(true);
  });

  it('assigns deterministic non-empty segmentIds and preserves existing ones', () => {
    const first = ensureSegmentIds([
      { time: 1, text: '你好' },
      { time: 1, text: '你好' },
      { time: 2, text: '保留', segmentId: 'existing-id' }
    ]);
    expect(first[2]?.segmentId).toBe('existing-id');
    expect(first[0]?.segmentId).toBeTruthy();
    expect(first[0]?.segmentId).not.toBe(first[1]?.segmentId);
    const again = ensureSegmentIds([
      { time: 1, text: '你好' },
      { time: 1, text: '你好' }
    ]);
    expect(again.map((segment) => segment.segmentId)).toEqual(
      first.slice(0, 2).map((segment) => segment.segmentId)
    );
  });
});

describe('buildWhisperPrompt', () => {
  it('omits URL credentials from a simulated remote transcription form', async () => {
    const wav = path.join(tmp, 'test.wav');
    fs.writeFileSync(wav, 'synthetic wav');
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const prompt = (init.body as FormData).get('prompt');
      expect(String(prompt)).not.toContain('DEMO_MARKER');
      expect(String(prompt)).not.toContain('token=');
      return new Response(JSON.stringify({ text: '测试' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const transcriber = new OpenAiApiTranscriber(() => ({ enabled: true, baseUrl: 'https://example.test', apiKey: 'synthetic-key', model: 'whisper-1' }));
      await transcriber.transcribe(wav, { course: 'https://example.test/v?token=DEMO_MARKER' });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
  it('strips URL credentials from course and custom terms before building the ASR prompt', () => {
    const prompt = buildWhisperPrompt('https://example.test/video?token=DEMO_MARKER', ['https://example.test/v?token=DEMO_MARKER']);
    expect(prompt).not.toContain('DEMO_MARKER');
    expect(prompt).not.toContain('token=');
  });
  it('includes the course title and default study terms', () => {
    const prompt = buildWhisperPrompt('12.2 二叉树的中序遍历 · 数据结构');
    expect(prompt).toContain('简体中文');
    expect(prompt).toContain('来源：12.2 二叉树的中序遍历 · 数据结构。');
    expect(prompt).toContain('常见术语参考：');
    for (const term of DEFAULT_WHISPER_TERMS) {
      expect(prompt).toContain(term);
    }
  });

  it('supports custom terms and omits empty parts', () => {
    expect(buildWhisperPrompt('', [])).not.toContain('来源：');
    expect(buildWhisperPrompt('', [])).not.toContain('常见术语参考');
    expect(buildWhisperPrompt('英语听力', ['听力', '单词'])).toContain(
      '常见术语参考：听力、单词。'
    );
  });

  it('keeps the prompt within the decoder-safe length budget', () => {
    const prompt = buildWhisperPrompt('12.2 二叉树的中序遍历 · 数据结构（第 3 版）');
    expect(prompt.length).toBeLessThanOrEqual(MAX_WHISPER_PROMPT_CHARS);
    expect(prompt).toContain('二叉树');
    const long = buildWhisperPrompt('数据结构与算法', [
      '二叉树',
      '遍历',
      '子树',
      '根节点',
      '递归',
      '时间复杂度',
      '空间复杂度',
      '指针',
      '数组',
      '链表',
      '栈',
      '队列',
      '哈希表',
      '图'
    ]);
    expect(long.length).toBeLessThanOrEqual(MAX_WHISPER_PROMPT_CHARS);
    expect(long).not.toContain('哈希表');
  });
});

describe('parseSpeechHelperOutput', () => {
  it('reads per-character audio time ranges from the RESULT line', () => {
    const line = `noise\nRESULT:${JSON.stringify({
      text: '你好',
      units: [
        { start: 0.1, end: 0.3, text: '你' },
        { start: 0.3, end: 0.6, text: '好' }
      ]
    })}`;
    const parsed = parseSpeechHelperOutput(line);
    expect(parsed.text).toBe('你好');
    expect(parsed.units).toHaveLength(2);
    expect(parsed.units[1]?.end).toBeCloseTo(0.6, 3);
  });

  it('falls back to a single unit built from text when units are missing', () => {
    const parsed = parseSpeechHelperOutput(`RESULT:${JSON.stringify({ text: '整句', units: [] })}`);
    expect(parsed.units).toEqual([{ start: 0, end: 0, text: '整句' }]);
  });

  it('throws when the helper printed only legacy TEXT output', () => {
    expect(() => parseSpeechHelperOutput('TEXT:旧格式')).toThrow(/结构化/);
  });
});

describe('findWhisperModel', () => {
  it('prefers large-v3 over turbo, medium and small', () => {
    for (const name of [
      'ggml-small.bin',
      'ggml-large-v3-turbo-q5_0.bin',
      'ggml-medium.bin',
      'ggml-large-v3-q5_0.bin'
    ]) {
      makeModel(name);
    }
    expect(findWhisperModel([tmp])).toBe(path.join(tmp, 'ggml-large-v3-q5_0.bin'));
  });

  it('returns null when no whisper model exists', () => {
    expect(findWhisperModel([tmp, path.join(tmp, 'missing')])).toBeNull();
  });
});

describe('createTranscriber preference (cross-platform baseline + optional macOS accelerator)', () => {
  it('defaults to whisper-cli when both whisper and the macOS helper are available', () => {
    const helper = makeExecutable('transcribe-macos');
    const cli = makeExecutable('whisper-cli');
    const model = makeModel('ggml-large-v3-q5_0.bin');
    const transcriber = createTranscriber({
      helperPath: helper,
      platform: 'darwin',
      osRelease: '25.0.0',
      env: { PATH: '' },
      config: { whisperCliPath: cli, whisperModelPath: model }
    });
    expect(transcriber.name).toBe('whisper-cli');
    expect(transcriber.kind).toBe('whisper');
    expect(transcriber.detail).toContain('ggml-large-v3-q5_0.bin');
  });

  it('uses macOS Speech only when explicitly switched on', () => {
    const helper = makeExecutable('transcribe-macos');
    const cli = makeExecutable('whisper-cli');
    const model = makeModel('ggml-medium.bin');
    const transcriber = createTranscriber({
      helperPath: helper,
      platform: 'darwin',
      osRelease: '25.0.0',
      env: { PATH: '', STUDYDESK_TRANSCRIBER: 'macos-speech' },
      config: { whisperCliPath: cli, whisperModelPath: model }
    });
    expect(transcriber.name).toBe('macos-speech');
    expect(transcriber.detail).toContain('zh-CN');
  });

  it('does not fall back to macOS Speech by default when whisper is missing', () => {
    const helper = makeExecutable('transcribe-macos');
    const transcriber = createTranscriber({
      helperPath: helper,
      platform: 'darwin',
      osRelease: '25.0.0',
      env: { PATH: '' }
    });
    expect(transcriber.kind).toBe('unavailable');
    expect(transcriber.detail).toContain('whisper-cli');
    expect(transcriber.detail).toContain('STUDYDESK_TRANSCRIBER=macos-speech');
  });

  it('auto mode may use macOS Speech when whisper is missing', () => {
    const helper = makeExecutable('transcribe-macos');
    const transcriber = createTranscriber({
      helperPath: helper,
      platform: 'darwin',
      osRelease: '25.0.0',
      env: { PATH: '', STUDYDESK_TRANSCRIBER: 'auto' }
    });
    expect(transcriber.name).toBe('macos-speech');
  });

  it('on non-darwin platforms it never reports macos-speech', () => {
    const helper = makeExecutable('transcribe-macos');
    const transcriber = createTranscriber({
      helperPath: helper,
      platform: 'win32',
      env: { PATH: '', STUDYDESK_TRANSCRIBER: 'macos-speech' }
    });
    expect(transcriber.kind).toBe('unavailable');
  });
});
