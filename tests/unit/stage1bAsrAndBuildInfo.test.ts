import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { readAppBuildInfo, validateAppBuildInfo } from '../../src/main/buildInfo';
import {
  loadSettings,
  sanitizeSettings,
  saveSettings,
  toPublicSettings
} from '../../src/main/settingsStore';
import { serializeSettingsYaml } from '../../src/main/settingsYaml';
import {
  OpenAiApiTranscriber,
  normalizeOpenAiEndpointQueueKey,
  resetOpenAiResponseFormatCache,
  shouldFallbackOpenAiResponseFormat
} from '../../src/main/transcriber';
import {
  UNLIMITED_FRAMES,
  buildCoverageNote,
  extractSmartFrames,
  localVideoAsrMaxSeconds,
  planAsrWavChunks,
  planFrameAlignedAsrWavChunks,
  planLocalFrameSampling,
  probeVideo,
  transcribeWavChunked
} from '../../src/plugins/video-distill/localSplit';
import { planFrameAlignedAudioChunks } from '../../src/plugins/video-distill/timelineAudio';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  pickPublicSettingsExpectedBase,
  pickSettingsExpectedBase,
  type OpenAiEndpointConfig,
  type StudyDeskSettings
} from '../../src/shared/settings';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { computeBuildInfo, writeBuildInfo } from '../../scripts/build-info.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { exportPublicSource } from '../../scripts/export-public-source.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { windowsFourPartVersion } from '../../scripts/package-win.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { resolveLocalBuildMeta } from '../../scripts/release-lib.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { decorateAppStatus, validateStartVideoMcpArgs } from '../../scripts/video-mcp-tools.mjs';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

let tmp = '';
const closeServers: Array<() => Promise<void>> = [];

function makeWavFile(filePath: string, durationSeconds: number): string {
  const sampleRate = 16_000;
  const bytesPerSample = 2;
  const dataBytes = Math.round(durationSeconds * sampleRate * bytesPerSample);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  return filePath;
}

function multipartField(body: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`name="${escaped}"\\r\\n(?:[^\\r\\n]+\\r\\n)*\\r\\n([^\\r\\n]*)`);
  const match = pattern.exec(body);
  return match ? (match[1] ?? null) : null;
}

async function startDelayedAsrServer(
  handler: (
    req: { responseFormat: string; body: string; index: number },
    signal?: AbortSignal
  ) => Promise<{ status: number; body: string; delayMs?: number; contentType?: string }>
) {
  let count = 0;
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const idx = count++;
      active += 1;
      maxActive = Math.max(maxActive, active);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      const responseFormat = multipartField(body, 'response_format') ?? '';
      events.push(`start:${idx}:${responseFormat}`);
      const ac = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      try {
        const reply = await handler({ responseFormat, body, index: idx }, ac.signal);
        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, reply.delayMs);
            ac.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true }
            );
          });
        }
        if (res.writableEnded || ac.signal.aborted) return;
        res.statusCode = reply.status;
        res.setHeader('content-type', reply.contentType ?? 'application/json');
        res.end(reply.body);
      } finally {
        events.push(`end:${idx}:${responseFormat}`);
        active -= 1;
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  closeServers.push(close);
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getMaxActive: () => maxActive,
    events,
    close
  };
}

function openAiConfig(
  baseUrl: string,
  extra: Partial<OpenAiEndpointConfig> = {}
): OpenAiEndpointConfig {
  return {
    enabled: true,
    baseUrl,
    apiKey: 'sk-stage1b-secret',
    model: 'whisper-1',
    ...extra
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-s1b-'));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(closeServers.splice(0).map((fn) => fn()));
  resetOpenAiResponseFormatCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Stage 1B · Issue #31 OpenAI ASR timeout, queue, cache & diagnostics', () => {
  it('gives each response_format hop its own full 45s timeout budget (27s 501 + 27s json succeeds)', async () => {
    vi.useFakeTimers();
    const wavPath = makeWavFile(path.join(tmp, 'clip-5s.wav'), 5);
    const formatsSeen: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const form = init?.body as FormData;
      const format = String(form.get('response_format') ?? '');
      formatsSeen.push(format);
      const signal = init?.signal as AbortSignal;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (format === 'verbose_json') {
            resolve(
              new Response('verbose_json not implemented', {
                status: 501,
                headers: { 'content-type': 'text/plain' }
              })
            );
          } else {
            resolve(
              new Response(JSON.stringify({ text: '双跳独立超时成功' }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
              })
            );
          }
        }, 27_000);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });
    });

    const transcriber = new OpenAiApiTranscriber(() => openAiConfig('http://127.0.0.1:19999/v1'));
    const promise = transcriber.transcribe(wavPath);
    await vi.advanceTimersByTimeAsync(27_000);
    await vi.advanceTimersByTimeAsync(27_000);
    const result = await promise;

    expect(formatsSeen).toEqual(['verbose_json', 'json']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.segments[0]?.text).toBe('双跳独立超时成功');
    }
  });

  it('reports configured timeout seconds, chunk duration, attempt chain, and redacted excerpt on timeout', async () => {
    vi.useFakeTimers();
    const wavPath = makeWavFile(path.join(tmp, 'clip-12s.wav'), 12.5);
    const secret = 'sk-leak-check-999';

    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const form = init?.body as FormData;
      const format = String(form.get('response_format') ?? '');
      const signal = init?.signal as AbortSignal;
      if (format === 'verbose_json') {
        return Promise.resolve(
          new Response(`unsupported format with ${secret}`, {
            status: 501,
            headers: { 'content-type': 'text/plain' }
          })
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });
    });

    const transcriber = new OpenAiApiTranscriber(() =>
      openAiConfig('http://127.0.0.1:19998/v1', { apiKey: secret, requestTimeoutSeconds: 15 })
    );
    const promise = transcriber.transcribe(wavPath);
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await promise;

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.timedOut).toBe(true);
    expect(result.errorKind).toBe('timeout');
    expect(result.chunkDurationSeconds).toBeCloseTo(12.5, 1);
    expect(result.attempts?.map((a) => [a.format, a.kind, a.status])).toEqual([
      ['verbose_json', 'http-error', 501],
      ['json', 'timeout', undefined]
    ]);
    expect(result.error).toContain('15s');
    expect(result.error).toContain('12.5s');
    expect(result.error).toContain('verbose_json(501) → json(timeout)');
    expect(result.error).toContain('[redacted]');
    expect(result.error).not.toContain(secret);
  });

  it('serializes concurrent calls to the same normalized endpoint while running distinct endpoints in parallel', async () => {
    const wavPath = makeWavFile(path.join(tmp, 'queue.wav'), 1);
    let totalActive = 0;
    let maxTotalActive = 0;
    const serverA = await startDelayedAsrServer(async ({ responseFormat }) => {
      totalActive += 1;
      maxTotalActive = Math.max(maxTotalActive, totalActive);
      try {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return {
          status: responseFormat === 'verbose_json' ? 501 : 200,
          body:
            responseFormat === 'verbose_json'
              ? 'verbose_json unsupported'
              : JSON.stringify({ text: 'A ok' })
        };
      } finally {
        totalActive -= 1;
      }
    });
    const serverB = await startDelayedAsrServer(async () => {
      totalActive += 1;
      maxTotalActive = Math.max(maxTotalActive, totalActive);
      try {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { status: 200, body: JSON.stringify({ text: 'B ok' }) };
      } finally {
        totalActive -= 1;
      }
    });

    expect(normalizeOpenAiEndpointQueueKey(`${serverA.url}/`)).toBe(
      normalizeOpenAiEndpointQueueKey(serverA.url)
    );
    expect(normalizeOpenAiEndpointQueueKey('https://API.EXAMPLE.COM:443/v1///')).toBe(
      normalizeOpenAiEndpointQueueKey('https://api.example.com/v1')
    );

    const a1 = new OpenAiApiTranscriber(() => openAiConfig(serverA.url));
    const a2 = new OpenAiApiTranscriber(() => openAiConfig(`${serverA.url}/`));
    const b1 = new OpenAiApiTranscriber(() => openAiConfig(serverB.url));

    const cancelQueued = new AbortController();
    const p1 = a1.transcribe(wavPath);
    const pCancelled = a2.transcribe(wavPath, { abortSignal: cancelQueued.signal });
    const p3 = a2.transcribe(wavPath);
    const pB = b1.transcribe(wavPath);

    await new Promise((resolve) => setTimeout(resolve, 25));
    cancelQueued.abort();

    const [r1, rCancelled, r3, rB] = await Promise.all([p1, pCancelled, p3, pB]);
    expect(r1.ok).toBe(true);
    expect(rCancelled.ok).toBe(false);
    if (!rCancelled.ok) {
      expect(rCancelled.errorKind).toBe('cancelled');
      expect(rCancelled.timedOut).toBe(false);
    }
    expect(r3.ok).toBe(true);
    expect(rB.ok).toBe(true);
    // Same normalized endpoint never exceeds concurrency=1 across its full compat chain.
    expect(serverA.getMaxActive()).toBe(1);
    // Distinct endpoints actually overlap in parallel.
    expect(serverB.getMaxActive()).toBe(1);
    expect(maxTotalActive).toBe(2);
  });

  it('persists only sha256 digests in asr-format-cache.json, survives memory reset, and rejects bad files gracefully', async () => {
    const wavPath = makeWavFile(path.join(tmp, 'cache.wav'), 1);
    const appDataDir = path.join(tmp, 'appdata');
    const apiKey = 'sk-never-persist-this';
    const server = await startDelayedAsrServer(async ({ responseFormat }) => {
      if (responseFormat === 'verbose_json') {
        return { status: 501, body: 'verbose_json not implemented' };
      }
      return { status: 200, body: JSON.stringify({ text: 'cached ok' }) };
    });

    const first = new OpenAiApiTranscriber(
      () => openAiConfig(server.url, { apiKey, model: 'secret-model-name', language: 'zh' }),
      () => [],
      { appDataDir }
    );
    const res1 = await first.transcribe(wavPath);
    expect(res1.ok).toBe(true);

    const cacheFile = path.join(appDataDir, 'asr-format-cache.json');
    expect(fs.existsSync(cacheFile)).toBe(true);
    const rawText = fs.readFileSync(cacheFile, 'utf8');
    expect(rawText).not.toContain(apiKey);
    expect(rawText).not.toContain('127.0.0.1');
    expect(rawText).not.toContain('secret-model-name');
    expect(rawText).not.toContain(appDataDir);
    const parsed = JSON.parse(rawText) as {
      version: number;
      entries: Array<{ keyDigest: string; format: string; expiresAt: number }>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0]?.keyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.entries[0]?.format).toBe('json');

    // Reset memory only; disk cache stays intact and is loaded by a fresh instance.
    resetOpenAiResponseFormatCache();
    expect(fs.existsSync(cacheFile)).toBe(true);

    const eventsBeforeSecond = server.events.length;
    const second = new OpenAiApiTranscriber(
      () => openAiConfig(server.url, { apiKey, model: 'secret-model-name', language: 'zh' }),
      () => [],
      { appDataDir }
    );
    const res2 = await second.transcribe(wavPath);
    expect(res2.ok).toBe(true);
    const newStarts = server.events.slice(eventsBeforeSecond).filter((e) => e.startsWith('start:'));
    expect(newStarts).toHaveLength(1);
    expect(newStarts[0]).toContain(':json');

    // Corrupt file falls back cleanly to memory.
    const corruptDir = path.join(tmp, 'corrupt-appdata');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'asr-format-cache.json'), '{broken', 'utf8');
    resetOpenAiResponseFormatCache();
    const third = new OpenAiApiTranscriber(
      () => openAiConfig(server.url, { apiKey, model: 'secret-model-name', language: 'zh' }),
      () => [],
      { appDataDir: corruptDir }
    );
    expect((await third.transcribe(wavPath)).ok).toBe(true);
  });

  it('does not downgrade explicit invalid language 400/422 errors, while keeping 501 and format 400 fallbacks', () => {
    expect(shouldFallbackOpenAiResponseFormat(400, "Invalid language code 'xx'", 'verbose_json')).toBe(
      false
    );
    expect(
      shouldFallbackOpenAiResponseFormat(422, "language parameter is unsupported", 'verbose_json')
    ).toBe(false);
    expect(
      shouldFallbackOpenAiResponseFormat(501, 'verbose_json not implemented', 'verbose_json')
    ).toBe(true);
    expect(
      shouldFallbackOpenAiResponseFormat(
        400,
        'verbose_json requires a language or response_format json',
        'verbose_json'
      )
    ).toBe(true);
  });
});

describe('Stage 1B · Issue #31 60s cap, empty WAV guard & timeout auto-bisection', () => {
  it('caps openai-api physical chunks at 60s across standard, audio_only, and single-frame plans', () => {
    expect(localVideoAsrMaxSeconds('openai-api')).toBe(60);
    const wavPath = makeWavFile(path.join(tmp, 'long-150s.wav'), 150);

    const plainChunks = planAsrWavChunks(wavPath, { provider: 'openai-api' });
    expect(plainChunks.length).toBe(3);
    for (const chunk of plainChunks) {
      expect(chunk.endSeconds - chunk.startSeconds).toBeLessThanOrEqual(60);
    }

    const audioOnlyChunks = planFrameAlignedAsrWavChunks(wavPath, [], { provider: 'openai-api' });
    expect(audioOnlyChunks.length).toBe(3);
    for (const chunk of audioOnlyChunks) {
      expect(chunk.durationSec).toBeLessThanOrEqual(60);
    }

    const singleFrameChunks = planFrameAlignedAsrWavChunks(wavPath, [0], {
      provider: 'openai-api'
    });
    expect(singleFrameChunks.length).toBe(3);
    for (const chunk of singleFrameChunks) {
      expect(chunk.durationSec).toBeLessThanOrEqual(60);
    }

    const explicitTargetFallback = planFrameAlignedAudioChunks(250, [], {
      maxSeconds: 120,
      targetMaxSeconds: 60
    });
    expect(explicitTargetFallback.every((chunk) => chunk.durationSec <= 60)).toBe(true);
  });

  it('rejects malformed empty WAV instead of sending whole file to the endpoint', async () => {
    const badWav = path.join(tmp, 'bad.wav');
    fs.writeFileSync(badWav, Buffer.alloc(0));
    const spy = vi.fn();
    const outcome = await transcribeWavChunked(
      { transcriber: { name: 'openai-api', detail: 'openai-api', transcribe: spy } } as unknown as PluginKernelContext,
      badWav,
      { course: 'test', provider: 'openai-api' }
    );
    expect(spy).not.toHaveBeenCalled();
    expect(outcome.failedChunks).toBe(1);
    expect(outcome.chunks[0]?.errorKind).toBe('input-error');
  });

  it('bisects a timed-out 60s chunk up to depth 2 (60 -> 30+30 -> 15+15) and skips succeeded leaves on resume', async () => {
    const wavPath = makeWavFile(path.join(tmp, 'sixty.wav'), 60);
    const seenDurations: number[] = [];
    let attemptPass = 1;

    const transcriber = {
      name: 'openai-api',
      detail: 'openai-api · whisper-1',
      transcribe: async (audioPath: string) => {
        const size = fs.statSync(audioPath).size;
        const dur = Math.round(((size - 44) / 32_000) * 10) / 10;
        seenDurations.push(dur);
        if (dur >= 29) {
          return {
            ok: false as const,
            error: `timeout ${dur}s`,
            errorKind: 'timeout' as const,
            timedOut: true,
            engine: 'openai-api',
            detail: 'openai-api · whisper-1'
          };
        }
        // On pass 1, the last 15s leaf [45, 60] times out and stops at max depth 2.
        if (attemptPass === 1 && seenDurations.length === 7) {
          return {
            ok: false as const,
            error: 'timeout 15s',
            errorKind: 'timeout' as const,
            timedOut: true,
            engine: 'openai-api',
            detail: 'openai-api · whisper-1'
          };
        }
        return {
          ok: true as const,
          segments: [{ time: 2, text: `ok-${seenDurations.length}` }],
          engine: 'openai-api',
          detail: 'openai-api · whisper-1'
        };
      }
    };

    const ctx = { transcriber } as unknown as PluginKernelContext;
    const first = await transcribeWavChunked(ctx, wavPath, {
      course: '课程',
      provider: 'openai-api',
      workDir: path.join(tmp, 'work1')
    });

    // 60s -> 30s + 30s -> 15s + 15s + 15s + 15s; 15s leaf at [45, 60] stops at max depth 2.
    expect(seenDurations).toEqual([60, 30, 15, 15, 30, 15, 15]);
    expect(first.failedChunks).toBe(1);
    expect(first.partCheckpoints).toHaveLength(4);
    expect(first.partCheckpoints?.[0]).toMatchObject({ startSec: 0, endSec: 15, status: 'ok' });
    expect(first.partCheckpoints?.[1]).toMatchObject({ startSec: 15, endSec: 30, status: 'ok' });
    expect(first.partCheckpoints?.[2]).toMatchObject({ startSec: 30, endSec: 45, status: 'ok' });
    expect(first.partCheckpoints?.[3]).toMatchObject({
      startSec: 45,
      endSec: 60,
      status: 'failed',
      timedOut: true
    });

    attemptPass = 2;
    seenDurations.length = 0;
    const resumed = await transcribeWavChunked(ctx, wavPath, {
      course: '课程',
      provider: 'openai-api',
      workDir: path.join(tmp, 'work2'),
      resumePartCheckpoints: first.partCheckpoints
    });
    // Only the failed right-most leaf [45, 60] is retried!
    expect(seenDurations).toEqual([15]);
    expect(resumed.failedChunks).toBe(0);
    expect(resumed.segments.map((s) => s.time)).toEqual([2, 17, 32, 47]);
  });
});

describe('Stage 1B · settings plumbing for requestTimeoutSeconds & defaultMaxFrames', () => {
  it('round-trips requestTimeoutSeconds as YAML integer and clears with null without polluting LLM/Embedding', () => {
    const base = JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
    const userData = path.join(tmp, 'settings-ud');
    fs.mkdirSync(userData, { recursive: true });
    const opts = { env: {}, homeDir: tmp };

    const saved = saveSettings(
      userData,
      {
        asr: { openai: { requestTimeoutSeconds: 90 } },
        distill: { defaultMaxFrames: 0 }
      },
      opts
    );
    expect(saved.asr.openai.requestTimeoutSeconds).toBe(90);
    expect(saved.distill.defaultMaxFrames).toBe(0);

    const yaml = serializeSettingsYaml(saved);
    expect(yaml).toMatch(/requestTimeoutSeconds:\s*90\b/);
    expect(yaml).not.toMatch(/requestTimeoutSeconds:\s*"90"/);
    expect(yaml).toMatch(/defaultMaxFrames:\s*0\b/);

    const reloaded = loadSettings(userData, opts);
    expect(reloaded.asr.openai.requestTimeoutSeconds).toBe(90);
    expect(reloaded.distill.defaultMaxFrames).toBe(0);
    const pub = toPublicSettings(reloaded, '/vault');
    expect(pub.asr.openai.requestTimeoutSeconds).toBe(90);
    expect(pub.llm.requestTimeoutSeconds).toBeUndefined();
    expect(pickSettingsExpectedBase(reloaded).asr?.openai?.requestTimeoutSeconds).toBe(90);
    expect(pickPublicSettingsExpectedBase(pub).asr?.openai?.requestTimeoutSeconds).toBe(90);

    const cleared = saveSettings(userData, { asr: { openai: { requestTimeoutSeconds: null } } }, opts);
    expect(cleared.asr.openai.requestTimeoutSeconds).toBeUndefined();

    const invalid = sanitizeSettings({
      ...base,
      asr: { ...base.asr, openai: { ...base.asr.openai, requestTimeoutSeconds: 10 } }
    });
    expect(invalid.asr.openai.requestTimeoutSeconds).toBeUndefined();
  });
});

describe('Stage 1B · localSplit unlimited frames (maxFrames === 0)', () => {
  it('plans unlimited budget without stretching step and extracts all distinct scenes via sliding windows', async () => {
    const sampling = planLocalFrameSampling(7200, 10, 'scene', UNLIMITED_FRAMES);
    expect(sampling.budget).toBe(0);
    expect(sampling.effectiveIntervalSeconds).toBe(10);
    expect(sampling.resourceLimited).toBe(false);

    const note = buildCoverageNote({
      filePath: 'lecture.mp4',
      frameMode: 'scene',
      intervalSeconds: 1.5,
      effectiveInterval: 1.5,
      frameCount: 4,
      probe: { durationSeconds: 20, width: 320, height: 180, hasAudio: false, audioDurationSeconds: null },
      wavBuffer: null,
      audioSeconds: null,
      captureAudio: false,
      asrMode: 'offline',
      runAsr: false,
      segmentCount: 0,
      transcriptSource: null,
      chunkCount: 0,
      failedChunks: 0,
      transcriptErrors: [],
      estimatedTimestamps: false,
      frameBudget: 0
    });
    expect(note).toContain('上限不限（仅靠视觉去重控量）');

    const videoPath = path.join(tmp, 'unlimited-scenes.mp4');
    const ff = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=0x1e40af:s=320x180:r=5:d=12',
        '-vf',
        [
          "drawbox=x=0:y=0:w=iw:h=ih:color=0xc82828:t=fill:enable='lt(t,4)'",
          "drawbox=x=0:y=0:w=iw:h=ih:color=0x28963c:t=fill:enable='between(t,4,8)'",
          "drawbox=x=0:y=0:w=iw:h=ih:color=0x2850c8:t=fill:enable='gte(t,8)'"
        ].join(','),
        '-c:v',
        'mpeg4',
        '-q:v',
        '5',
        '-pix_fmt',
        'yuv420p',
        videoPath
      ],
      { encoding: 'utf8', timeout: 20_000 }
    );
    expect(ff.status).toBe(0);
    const probe = await probeVideo(videoPath);
    const workDir = path.join(tmp, 'work-unlimited');
    fs.mkdirSync(workDir, { recursive: true });
    const out = await extractSmartFrames(videoPath, {
      probe,
      workDir,
      frameMode: 'scene',
      intervalSeconds: 1.5,
      budget: UNLIMITED_FRAMES,
      contentProfile: 'slides'
    });
    expect(out).not.toBeNull();
    expect(out?.capacity).toBe(0);
    expect(out?.unknownDurationCapReached).toBe(false);
    expect(out?.frames.length).toBeGreaterThanOrEqual(3);
  });
});

describe('Stage 1B · Issue #30 build-info, packaging, public export & MCP build_match', () => {
  it('writes strictly zero-privacy build-info.json and validates whitelisted schema', () => {
    const fakeRepo = path.join(tmp, 'repo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ version: '0.7.10' }));
    const { info, targetPath } = writeBuildInfo(fakeRepo, {
      channel: 'local',
      localNumber: 2,
      buildNumber: 120,
      gitCommit: '5a65bc3aa280c14be65844a958466ecc34b3658f'
    });
    expect(info).toEqual({
      schema: 1,
      version: '0.7.10',
      channel: 'local',
      localNumber: 2,
      buildNumber: 120,
      displayVersion: '0.7.10.2',
      gitCommit: '5a65bc3a',
      buildId: '0.7.10+local.120.5a65bc3a'
    });
    expect(Object.keys(info).sort()).toEqual([
      'buildId',
      'buildNumber',
      'channel',
      'displayVersion',
      'gitCommit',
      'localNumber',
      'schema',
      'version'
    ]);
    expect(readAppBuildInfo(fakeRepo)).toEqual(info);
    expect(fs.readFileSync(targetPath, 'utf8')).not.toContain(fakeRepo);
    expect(validateAppBuildInfo({ ...info, buildId: 'tampered' })).toBeNull();
    expect(validateAppBuildInfo({ ...info, extraSecret: 'leak' })).toEqual(info);

    // release:local auto-increment & --local-tag override
    const autoMeta = resolveLocalBuildMeta({
      pkgVersion: '0.7.10',
      localTag: '',
      commit: '5a65bc3a',
      gitCommitCount: 120,
      installedBuildInfo: info
    });
    expect(autoMeta.localNumber).toBe(3);
    expect(autoMeta.buildNumber).toBe(121);
    expect(autoMeta.displayVersion).toBe('0.7.10.3');

    const taggedMeta = resolveLocalBuildMeta({
      pkgVersion: '0.7.10',
      localTag: 'v0.7.10.9',
      commit: '5a65bc3a',
      gitCommitCount: 120,
      installedBuildInfo: info
    });
    expect(taggedMeta.localNumber).toBe(9);
    expect(taggedMeta.displayVersion).toBe('0.7.10.9');

    // Windows 4-part version helper
    expect(windowsFourPartVersion('0.7.10', 3)).toBe('0.7.10.3');
    expect(() => windowsFourPartVersion('0.7.10', 65536)).toThrow();
    expect(() => windowsFourPartVersion('0.7.10', -1)).toThrow();
  });

  it('decorates get_app_status with mcp_build and build_match without changing version_match/compatible', () => {
    const buildA = computeBuildInfo({
      version: '0.7.10',
      channel: 'local',
      localNumber: 1,
      buildNumber: 100,
      gitCommit: 'aaaaaaaa'
    });
    const buildB = computeBuildInfo({
      version: '0.7.10',
      channel: 'local',
      localNumber: 2,
      buildNumber: 101,
      gitCommit: 'bbbbbbbb'
    });
    const basePayload = {
      ok: true,
      app_version: '0.7.10',
      protocol: 'studydesk-receiver-v1',
      video_api: 1,
      capabilities: [
        'start_video_distill',
        'get_task',
        'retry_task',
        'cancel_task',
        'read_note',
        'control_video_distill',
        'get_task_coverage',
        'write_note',
        'mark_task_distilled',
        'vpm_pack'
      ]
    };

    const matched = decorateAppStatus({ ...basePayload, build: buildA }, '0.7.10', buildA);
    expect(matched.build_match).toBe(true);
    expect(matched.mcp_build).toEqual(buildA);
    expect(matched.version_match).toBe(true);
    expect(matched.compatible).toBe(true);

    const mismatched = decorateAppStatus({ ...basePayload, build: buildA }, '0.7.10', buildB);
    expect(mismatched.build_match).toBe(false);
    expect(mismatched.version_match).toBe(true);
    expect(mismatched.compatible).toBe(true);

    const missing = decorateAppStatus(basePayload, '0.7.10', buildA);
    expect(missing.build_match).toBeNull();
    expect(missing.version_match).toBe(true);
    expect(missing.compatible).toBe(true);
  });

  it('allows max_frames: 0 and v.douyin.com in start_video_distill validation', () => {
    expect(
      validateStartVideoMcpArgs({
        url: 'https://v.douyin.com/abcDEF12/',
        max_frames: 0
      })
    ).toEqual({
      url: 'https://v.douyin.com/abcDEF12/',
      max_frames: 0
    });
    expect(() =>
      validateStartVideoMcpArgs({ url: 'https://v.douyin.com/abcDEF12/', max_frames: -1 })
    ).toThrow();
    expect(() =>
      validateStartVideoMcpArgs({ url: 'https://v.douyin.com/abcDEF12/', max_frames: 1.5 })
    ).toThrow();
  });

  it('never exports runtime dist/build-info.json or asr-format-cache.json in public snapshot', () => {
    const outDir = path.join(tmp, 'public-snap');
    const result = exportPublicSource({
      repoRoot: REPO_ROOT,
      outDir,
      mode: 'worktree'
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(fs.existsSync(path.join(outDir, 'dist', 'build-info.json'))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'asr-format-cache.json'))).toBe(false);
  }, 30_000);
});
