import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizeSettings, saveSettings, toPublicSettings } from '../../src/main/settingsStore';
import { OpenAiApiTranscriber, resetOpenAiResponseFormatCache } from '../../src/main/transcriber';
import {
  DEFAULT_STUDYDESK_SETTINGS,
  type OpenAiEndpointConfig,
  type StudyDeskSettings
} from '../../src/shared/settings';

let tmp: string;
let wavPath: string;
const closeServers: Array<() => Promise<void>> = [];

function makeWav(payloadBytes = 1024): Buffer {
  const data = Buffer.alloc(payloadBytes);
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
  return Buffer.concat([header, data]);
}

interface RecordedAsrRequest {
  responseFormat: string;
  language: string | null;
  authorization: string;
  body: string;
}

interface MockReply {
  status: number;
  body: string;
  contentType?: string;
}

function multipartField(body: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`name="${escaped}"\\r\\n(?:[^\\r\\n]+\\r\\n)*\\r\\n([^\\r\\n]*)`);
  const match = pattern.exec(body);
  return match ? (match[1] ?? null) : null;
}

async function startAsrServer(
  handler: (request: RecordedAsrRequest, index: number) => MockReply
): Promise<{ url: string; requests: RecordedAsrRequest[]; close: () => Promise<void> }> {
  const requests: RecordedAsrRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      const recorded: RecordedAsrRequest = {
        responseFormat: multipartField(body, 'response_format') ?? '',
        language: multipartField(body, 'language'),
        authorization: String(req.headers.authorization ?? ''),
        body
      };
      requests.push(recorded);
      const reply = handler(recorded, requests.length - 1);
      res.statusCode = reply.status;
      res.setHeader('content-type', reply.contentType ?? 'application/json');
      res.end(reply.body);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const handle = {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
  closeServers.push(handle.close);
  return handle;
}

function openAiConfig(
  baseUrl: string,
  extra: Partial<OpenAiEndpointConfig> = {}
): OpenAiEndpointConfig {
  return {
    enabled: true,
    baseUrl,
    apiKey: 'sk-test-secret',
    model: 'whisper-1',
    ...extra
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v075-asr-'));
  wavPath = path.join(tmp, 'sample.wav');
  fs.writeFileSync(wavPath, makeWav());
});

afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
  resetOpenAiResponseFormatCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('v0.7.5 OpenAI-compatible ASR response_format fallback', () => {
  it('reproduces the local-engine 501 error and succeeds via json with estimated timing', async () => {
    const userError =
      "501 Not Implemented: verbose_json reports the language of the audio and the local STT engine does not detect one. Send the 'language' parameter, or use response_format 'json' or 'text'.";
    const server = await startAsrServer(({ responseFormat }) => {
      if (responseFormat === 'verbose_json') return { status: 501, body: userError };
      if (responseFormat === 'json') {
        return { status: 200, body: JSON.stringify({ text: '今天学习梯度下降与反向传播。' }) };
      }
      return { status: 500, body: JSON.stringify({ error: 'text should not be requested' }) };
    });
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const result = await transcriber.transcribe(wavPath, { course: '机器学习' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]?.text).toBe('今天学习梯度下降与反向传播。');
    expect(result.segments[0]?.timeEstimated).toBe(true);
    expect(result.detail).toContain('response_format=json');
    expect(result.detail).toContain('timingUnknown');
    expect(server.requests.map((request) => request.responseFormat)).toEqual([
      'verbose_json',
      'json'
    ]);
    expect(server.requests.every((request) => request.language === null)).toBe(true);
  });

  it('downgrades verbose_json 501 to json 501 to plain-text 200', async () => {
    const server = await startAsrServer(({ responseFormat }) => {
      if (responseFormat === 'verbose_json') {
        return { status: 501, body: 'verbose_json is not implemented' };
      }
      if (responseFormat === 'json') {
        return { status: 501, body: 'json response_format is not supported' };
      }
      return {
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: '  今天学习梯度下降。\n反向传播很重要。  \n'
      };
    });
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const result = await transcriber.transcribe(wavPath);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments.map((segment) => segment.text)).toEqual([
      '今天学习梯度下降。',
      '反向传播很重要。'
    ]);
    expect(result.segments.every((segment) => segment.timeEstimated === true)).toBe(true);
    expect(result.detail).toContain('response_format=text');
    expect(server.requests.map((request) => request.responseFormat)).toEqual([
      'verbose_json',
      'json',
      'text'
    ]);
  });

  it.each([
    ['empty body', ''],
    ['whitespace body', '  \n '],
    ['missing fields', '{}'],
    ['invalid segment shape', '{"segments":[{}]}'],
    ['malformed JSON', '{"text":'],
    ['JSON array', '[]'],
    ['error object with text', '{"error":{"message":"failed"},"text":""}']
  ])('rejects %s when the compatible endpoint falls back to text', async (_name, body) => {
    const server = await startAsrServer(({ responseFormat }) =>
      responseFormat === 'text'
        ? { status: 200, contentType: 'text/plain', body }
        : { status: 501, body: 'unsupported format' }
    );
    const result = await new OpenAiApiTranscriber(() => openAiConfig(server.url)).transcribe(
      wavPath
    );
    expect(result).toMatchObject({ ok: false, engine: 'openai-api' });
    expect(result.silent).toBeUndefined();
    expect(server.requests.map((request) => request.responseFormat)).toEqual([
      'verbose_json',
      'json',
      'text'
    ]);
  });

  it.each(['{"text":""}', '{"text":"  "}', '{"segments":[]}'])(
    'recognizes explicit silence %s after format fallback',
    async (body) => {
      const server = await startAsrServer(({ responseFormat }) =>
        responseFormat === 'text'
          ? { status: 200, contentType: 'text/plain', body }
          : { status: 501, body: 'unsupported format' }
      );
      const engine = new OpenAiApiTranscriber(() => openAiConfig(server.url));
      await expect(engine.transcribe(wavPath)).resolves.toMatchObject({
        ok: true,
        silent: true,
        segments: []
      });
    }
  );

  it('keeps explicit offsets at full precision when other offsets are estimated', async () => {
    const server = await startAsrServer(() => ({
      status: 200,
      body: JSON.stringify({
        segments: [
          { text: 'estimated' },
          { start: 0.005, text: 'timed' },
          { start: -0.01, text: 'negative' }
        ]
      })
    }));
    const result = await new OpenAiApiTranscriber(() => openAiConfig(server.url)).transcribe(
      wavPath
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      result.segments.map(({ time, text, timeEstimated }) => [time, text, timeEstimated])
    ).toEqual([
      [0, 'estimated', true],
      [0.005, 'timed', undefined],
      [-0.01, 'negative', undefined]
    ]);
  });

  it('forwards an explicit language on the first request and omits auto/empty values', async () => {
    const apiKey = '{{SECRET_zq4p7m2n}}';
    const server = await startAsrServer(() => ({
      status: 200,
      body: JSON.stringify({ text: '你好', segments: [{ start: 0, text: '你好' }] })
    }));
    let language: string | undefined = ' zh ';
    const transcriber = new OpenAiApiTranscriber(() =>
      openAiConfig(server.url, { apiKey, language })
    );

    const explicit = await transcriber.transcribe(wavPath);
    expect(explicit.ok).toBe(true);
    language = 'auto';
    const auto = await transcriber.transcribe(wavPath);
    expect(auto.ok).toBe(true);

    expect(server.requests.map((request) => request.language)).toEqual(['zh', null]);
    expect(server.requests[0]?.responseFormat).toBe('verbose_json');
    expect(server.requests[0]?.authorization).toBe(`Bearer ${apiKey}`);
  });

  it.each([400, 422])(
    'falls back to json on HTTP %i when the body points at the response format',
    async (status) => {
      const server = await startAsrServer(({ responseFormat }) => {
        if (responseFormat === 'verbose_json') {
          return {
            status,
            body: JSON.stringify({
              error: 'verbose_json requires a language or response_format json'
            })
          };
        }
        return { status: 200, body: JSON.stringify({ text: '降级成功' }) };
      });
      const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

      const result = await transcriber.transcribe(wavPath);

      expect(result.ok).toBe(true);
      if (result.ok) expect(result.segments[0]?.text).toBe('降级成功');
      expect(server.requests.map((request) => request.responseFormat)).toEqual([
        'verbose_json',
        'json'
      ]);
    }
  );

  it('does not retry a 400 that is unrelated to response_format', async () => {
    const server = await startAsrServer(() => ({
      status: 400,
      body: JSON.stringify({ error: 'invalid audio file' })
    }));
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const result = await transcriber.transcribe(wavPath);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('HTTP 400');
    expect(result.error).toContain('invalid audio file');
    expect(server.requests).toHaveLength(1);
  });

  it.each([401, 403, 404, 429, 500, 502, 503])(
    'never downgrades HTTP %i and redacts API key and Bearer tokens',
    async (status) => {
      const apiKey = `sk-secret-${status}`;
      const leakedToken = 'leaked.token.value';
      const server = await startAsrServer(() => ({
        status,
        body: JSON.stringify({
          error: `bad key ${apiKey} Authorization: Bearer ${leakedToken}`
        })
      }));
      const transcriber = new OpenAiApiTranscriber(() =>
        openAiConfig(server.url, { apiKey, language: 'zh' })
      );

      const result = await transcriber.transcribe(wavPath);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(server.requests).toHaveLength(1);
      expect(result.error).toContain(`HTTP ${status}`);
      expect(result.error).toContain('[redacted]');
      expect(result.error).not.toContain(apiKey);
      expect(result.error).not.toContain(leakedToken);
      expect(result.error).not.toContain('Bearer leaked');
    }
  );

  it('preserves real verbose_json segments and timestamps with zero degradation', async () => {
    const server = await startAsrServer(() => ({
      status: 200,
      body: JSON.stringify({
        text: '第一句 第二句',
        segments: [
          { start: 0, text: '第一句' },
          { start: 2.5, text: '第二句' }
        ]
      })
    }));
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const result = await transcriber.transcribe(wavPath);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments).toEqual([
      { time: 0, text: '第一句' },
      { time: 2.5, text: '第二句' }
    ]);
    expect(result.segments.every((segment) => segment.timeEstimated !== true)).toBe(true);
    expect(result.detail).toContain('openai-api · whisper-1');
    expect(result.detail).not.toContain('兼容降级');
    expect(server.requests.map((request) => request.responseFormat)).toEqual(['verbose_json']);
  });

  it('splits multiline json text without segments and marks estimated timestamps', async () => {
    const server = await startAsrServer(() => ({
      status: 200,
      body: JSON.stringify({ text: '第一行\n第二行' })
    }));
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const result = await transcriber.transcribe(wavPath);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments.map((segment) => segment.text)).toEqual(['第一行', '第二行']);
    expect(result.segments.every((segment) => segment.timeEstimated === true)).toBe(true);
    expect(result.segments[1]?.time).toBeGreaterThan(0);
  });

  it('remembers the downgraded format for the same baseUrl/model in-process', async () => {
    const server = await startAsrServer(({ responseFormat }) => {
      if (responseFormat === 'verbose_json') {
        return { status: 501, body: 'verbose_json is not implemented' };
      }
      return { status: 200, body: JSON.stringify({ text: '兼容正文' }) };
    });
    const transcriber = new OpenAiApiTranscriber(() => openAiConfig(server.url));

    const first = await transcriber.transcribe(wavPath);
    const second = await transcriber.transcribe(wavPath);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(server.requests.map((request) => request.responseFormat)).toEqual([
      'verbose_json',
      'json',
      'json'
    ]);
  });
});

describe('v0.7.5 OpenAI-compatible ASR language settings plumbing', () => {
  it('keeps language optional, sanitizes it, and clears it with an empty update', () => {
    const base = JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
    expect(base.asr.openai.language).toBeUndefined();
    expect(toPublicSettings(base, '/vault').asr.openai.language).toBeUndefined();

    const sanitized = sanitizeSettings({
      ...base,
      asr: { ...base.asr, openai: { ...base.asr.openai, language: '  zh  ' } }
    });
    expect(sanitized.asr.openai.language).toBe('zh');
    expect(toPublicSettings(sanitized, '/vault').asr.openai.language).toBe('zh');
    expect(toPublicSettings(sanitized, '/vault').llm.language).toBeUndefined();

    const userData = path.join(tmp, 'user-data');
    fs.mkdirSync(userData, { recursive: true });
    const options = { env: {}, homeDir: tmp };
    const saved = saveSettings(userData, { asr: { openai: { language: 'en' } } }, options);
    expect(saved.asr.openai.language).toBe('en');
    const cleared = saveSettings(userData, { asr: { openai: { language: '' } } }, options);
    expect(cleared.asr.openai.language).toBeUndefined();
  });
});
