import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFICIAL_WHISPER_MODELS } from '../../src/plugins/transcriber/officialWhisperModels.mjs';
import { setupWhisper } from '../../scripts/setup-whisper.mjs';
import type { PluginKernelContext } from '../../src/core/contracts';
import {
  createTranscriber,
  findWhisperModel,
  isMacSpeechHelperAvailable,
  MacSpeechTranscriber,
  WhisperCliTranscriber
} from '../../src/main/transcriber';
import { createTranscriberPlugin } from '../../src/plugins/transcriber';
import {
  MIN_WHISPER_MODEL_BYTES,
  OFFICIAL_WHISPER_MODEL_BYTES,
  whisperModelSize
} from '../../src/plugins/transcriber/whisperModelValidation';
import { transcribeWavChunked } from '../../src/plugins/video-distill/localSplit';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';

let dir: string;
let wavPath: string;
let setupEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-whisper-regression-'));
  wavPath = path.join(dir, 'recording.wav');
  const dataBytes = 32_000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(wavPath, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  setupEnv = {
    PATH: '',
    STUDYDESK_USER_DATA: path.join(dir, 'profile'),
    STUDYDESK_WHISPER_CLI: executable('setup-cli', '')
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

function executable(name: string, script: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
  return filePath;
}

function model(name: string, magic = 'lmgg', bytes = MIN_WHISPER_MODEL_BYTES): string {
  const filePath = path.join(dir, name);
  const header = Buffer.alloc(64);
  header.write(magic);
  if (magic === 'lmgg') {
    [51865, 1500, 384, 6, 4, 448, 384, 6, 4, 80, 1].forEach((v, i) =>
      header.writeInt32LE(v, 4 + i * 4)
    );
  } else if (magic === 'GGUF') {
    header.writeUInt32LE(3, 4);
    header.writeBigUInt64LE(1n, 8);
  }
  fs.writeFileSync(filePath, header);
  fs.truncateSync(filePath, bytes);
  if (bytes >= MIN_WHISPER_MODEL_BYTES && magic) {
    const fd = fs.openSync(filePath, 'r+');
    fs.writeSync(fd, Buffer.from([1]), 0, 1, bytes - 1);
    fs.closeSync(fd);
  }
  return filePath;
}

function remoteSettings() {
  const settings = structuredClone(DEFAULT_STUDYDESK_SETTINGS);
  settings.asr.provider = 'openai-api';
  settings.asr.openai = {
    enabled: true,
    baseUrl: 'https://asr.example.invalid/v1',
    apiKey: 'unit-test-value',
    model: 'unit-model'
  };
  return settings;
}

async function withLocalServer(handler: RequestListener, run: (baseUrl: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}/registry/`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('task-locked ASR', () => {
  it.each([false, true])(
    'keeps Darwin 24 Speech audio local with a remote default (env override: %s)',
    async (override) => {
      const fetch = vi.fn(async () => Response.json({ text: 'mock remote transcript' }));
      vi.stubGlobal('fetch', fetch);
      const settings = remoteSettings();
      const transcriber = createTranscriber({
        helperPath: path.join(dir, 'missing-speech'),
        platform: 'darwin',
        osRelease: '24.6.0',
        env: { PATH: '', ...(override ? { STUDYDESK_TRANSCRIBER: 'openai-api' } : {}) },
        appDataDir: dir,
        resourcesDir: dir,
        getSettings: () => settings
      });
      expect(transcriber.name).toBe('openai-api');
      const local = await transcriber.transcribe(wavPath, { provider: 'macos-speech' });
      expect(local).toMatchObject({
        ok: false,
        engine: 'unavailable',
        error: expect.stringContaining('Darwin ≥ 25')
      });
      expect(fetch).toHaveBeenCalledTimes(0);

      expect(await transcriber.transcribe(wavPath, { provider: 'openai-api' })).toMatchObject({
        ok: true,
        engine: 'openai-api'
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('uses only local Whisper when the Darwin 25 helper is missing', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const cli = executable(
      'whisper-cli',
      `
      const args = process.argv.slice(2);
      require('node:fs').writeFileSync(args[args.indexOf('-of') + 1] + '.json',
        JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: '本地转写' }] }));
    `
    );
    const transcriber = createTranscriber({
      helperPath: path.join(dir, 'missing-speech'),
      platform: 'darwin',
      osRelease: '25.0.0',
      env: { PATH: '' },
      appDataDir: dir,
      resourcesDir: dir,
      config: { whisperCliPath: cli, whisperModelPath: model('ggml-valid.bin') },
      getSettings: remoteSettings
    });
    expect(await transcriber.transcribe(wavPath, { provider: 'macos-speech' })).toMatchObject({
      ok: true,
      engine: 'whisper-cli',
      detail: 'whisper-cli · ggml-valid.bin'
    });
    expect(fetch).toHaveBeenCalledTimes(0);
  });

  it('locks provider-less WAV chunks to the local engine budget', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const transcriber = createTranscriber({
      helperPath: path.join(dir, 'missing-speech'),
      env: { PATH: '' },
      appDataDir: dir,
      resourcesDir: dir,
      getSettings: remoteSettings
    });
    const outcome = await transcribeWavChunked({ transcriber } as PluginKernelContext, wavPath, {
      course: 'fixture'
    });
    expect(outcome.chunks[0]).toMatchObject({ status: 'failed', engine: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(0);
  });
});

describe('shared Whisper model checks', () => {
  it('rejects magic-only fake files for official and custom names in runtime and setup', async () => {
    expect(
      Object.fromEntries([...OFFICIAL_WHISPER_MODELS].map(([name, info]) => [name, info.bytes]))
    ).toEqual(OFFICIAL_WHISPER_MODEL_BYTES);
    for (const name of ['ggml-tiny.bin', 'custom.bin']) {
      const fake = path.join(dir, name);
      fs.writeFileSync(fake, 'lmgg');
      fs.truncateSync(fake, MIN_WHISPER_MODEL_BYTES);
      expect(whisperModelSize(fake)).toBeNull();
      setupEnv.STUDYDESK_WHISPER_MODEL = fake;
      await expect(
        setupWhisper({ env: setupEnv, platform: 'linux', log: vi.fn() })
      ).rejects.toThrow('invalid Whisper model');
    }
    const good = model('custom-valid.bin');
    expect(whisperModelSize(good)).toBe(MIN_WHISPER_MODEL_BYTES);
    setupEnv.STUDYDESK_WHISPER_MODEL = good;
    await expect(setupWhisper({ env: setupEnv, platform: 'linux', log: vi.fn() })).resolves.toBe(
      good
    );
  });

  it('rejects fixtures, zero-filled and truncated files, VAD, temporary and non-regular files', async () => {
    const rejected = [
      model('for-tests-ggml-tiny.bin', '', 0),
      model('for-tests-ggml-header.bin'),
      model('ggml-zero.bin', '', 2 * 1024 * 1024),
      model('ggml-large-zero.bin', '', MIN_WHISPER_MODEL_BYTES),
      model('ggml-truncated.bin', 'lmgg', 4096),
      model('ggml-vad.bin'),
      model('ggml-download.bin.part'),
      model('ggml-download.bin.tmp')
    ];
    const directory = path.join(dir, 'ggml-folder.bin');
    fs.mkdirSync(directory);
    rejected.push(directory);
    const transcriber = createTranscriber({
      helperPath: path.join(dir, 'missing-speech'),
      platform: 'linux',
      appDataDir: dir,
      resourcesDir: dir,
      env: setupEnv,
      modelDirs: [dir]
    });
    expect(findWhisperModel([dir])).toBeNull();
    for (const invalid of rejected) {
      setupEnv.STUDYDESK_WHISPER_MODEL = invalid;
      expect(whisperModelSize(invalid)).toBeNull();
      expect(transcriber.kind).toBe('unavailable');
      await expect(
        setupWhisper({ env: setupEnv, platform: 'linux', log: vi.fn() })
      ).rejects.toThrow('invalid Whisper model');
    }
  });

  it('re-probes added and replaced models and still requires a CLI for explicit paths', async () => {
    const transcriber = createTranscriber({
      helperPath: path.join(dir, 'missing-speech'),
      platform: 'linux',
      appDataDir: dir,
      resourcesDir: dir,
      env: setupEnv,
      modelDirs: [dir]
    });
    expect(transcriber.kind).toBe('unavailable');
    const ggml = model('ggml-tiny-custom.bin');
    expect(whisperModelSize(ggml)).toBe(MIN_WHISPER_MODEL_BYTES);
    expect(transcriber.detail).toContain('ggml-tiny-custom.bin');
    setupEnv.STUDYDESK_WHISPER_MODEL = ggml;
    const setup = () => setupWhisper({ env: setupEnv, platform: 'linux', log: vi.fn() });
    await expect(setup()).resolves.toBe(ggml);
    fs.truncateSync(ggml, 4);
    expect(transcriber.kind).toBe('unavailable');
    const gguf = model('whisper-custom.gguf', 'GGUF');
    expect(transcriber.detail).toContain('whisper-custom.gguf');
    setupEnv.STUDYDESK_WHISPER_MODEL = gguf;
    delete setupEnv.STUDYDESK_WHISPER_CLI;
    expect(transcriber.kind).toBe('unavailable');
    await expect(setup()).rejects.toThrow('whisper-cli not found');
  });
});

describe('Whisper installer downloads', () => {
  const name = 'ggml-offline-fixture.bin';
  const bytes = MIN_WHISPER_MODEL_BYTES + 32;
  const body = Buffer.alloc(bytes, 0x43);
  body.write('lmgg');
  [51865, 1500, 384, 6, 4, 448, 384, 6, 4, 80, 1].forEach((v, i) =>
    body.writeInt32LE(v, 4 + i * 4)
  );
  const manifest = new Map([
    [name, { bytes, sha256: createHash('sha256').update(body).digest('hex') }]
  ]);
  const install = (baseUrl: string) =>
    setupWhisper({
      args: ['--model', name],
      env: { ...setupEnv, STUDYDESK_WHISPER_MODEL_URL: baseUrl },
      platform: 'linux',
      manifest,
      log: vi.fn()
    });
  const modelDir = () => path.join(setupEnv.STUDYDESK_USER_DATA!, 'models');

  it('follows a relative 302 and installs a chunked HTTP 200 body under STUDYDESK_USER_DATA', async () => {
    const requested: string[] = [];
    await withLocalServer(
      (req, res) => {
        requested.push(req.url ?? '');
        if (req.url === `/registry/${name}`) {
          res.writeHead(302, { Location: '../blobs/model' }).end();
        } else if (req.url === '/blobs/model') {
          res.writeHead(200);
          res.write(body.subarray(0, 32));
          res.end(body.subarray(32));
        } else {
          res.writeHead(404).end();
        }
      },
      async (baseUrl) => {
        const dest = path.join(modelDir(), name);
        await expect(install(baseUrl)).resolves.toBe(dest);
        expect(fs.readFileSync(dest).equals(body)).toBe(true);
        expect(fs.readdirSync(modelDir())).toEqual([name]);
        await expect(install(baseUrl)).resolves.toBe(dest);
        expect(requested).toEqual([`/registry/${name}`, '/blobs/model']);
      }
    );
  });

  it('streams and retries exact ranges into a single staged file', async () => {
    const received: string[] = [];
    let failedOnce = false;
    await withLocalServer(
      (req, res) => {
        const range = req.headers.range ?? '';
        received.push(range);
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
        if (!start || !end) return void res.writeHead(400).end();
        if (Number(start) > 0 && !failedOnce) {
          failedOnce = true;
          return void res.writeHead(503).end();
        }
        const chunk = body.subarray(Number(start), Number(end) + 1);
        res
          .writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${bytes}`,
            'Content-Length': chunk.length
          })
          .end(chunk);
      },
      async (baseUrl) => {
        const target = await install(baseUrl);
        expect(received).toHaveLength(4);
        expect(new Set(received).size).toBe(3);
        expect(failedOnce).toBe(true);
        expect(fs.readFileSync(target).equals(body)).toBe(true);
      }
    );
  });

  it('attempts a verified download when the default destination contains a 2 MiB zero file', async () => {
    fs.mkdirSync(modelDir(), { recursive: true });
    const expectedName = 'ggml-large-v3-q5_0.bin';
    const dest = path.join(modelDir(), expectedName);
    fs.writeFileSync(dest, '');
    fs.truncateSync(dest, 2 * 1024 * 1024);
    const paths: (string | undefined)[] = [];
    await withLocalServer(
      (req, res) => {
        paths.push(req.url);
        res.writeHead(404).end();
      },
      async (baseUrl) => {
        await expect(
          setupWhisper({
            env: { ...setupEnv, STUDYDESK_WHISPER_MODEL_URL: baseUrl },
            platform: 'linux',
            log: vi.fn()
          })
        ).rejects.toThrow('got 404');
        expect(paths).toEqual([`/registry/${expectedName}`]);
        expect(fs.readdirSync(modelDir())).toEqual([expectedName]);
      }
    );
  });

  it.each([
    ['redirect cycle', /redirect loop/],
    ['too many redirects', /too many.*redirects/],
    ['out-of-bounds range', /invalid Content-Range/],
    ['short chunked body', /had .* of .* bytes/],
    ['checksum mismatch', /SHA-256 verification/]
  ] as const)(
    'cleans staging after a %s and preserves the previous file',
    async (scenario, message) => {
      fs.mkdirSync(modelDir(), { recursive: true });
      const dest = path.join(modelDir(), name);
      const previous =
        scenario === 'checksum mismatch' ? Buffer.from(body) : Buffer.from('lmgg previous model');
      if (scenario === 'checksum mismatch') previous[4] = 0x7f;
      fs.writeFileSync(dest, previous);
      await withLocalServer(
        (req, res) => {
          if (scenario === 'redirect cycle') {
            res
              .writeHead(302, { Location: req.url === '/cycle' ? `/registry/${name}` : '/cycle' })
              .end();
          } else if (scenario === 'too many redirects') {
            res.writeHead(302, { Location: `${req.url}-next` }).end();
          } else if (scenario === 'out-of-bounds range') {
            res.writeHead(206, { 'Content-Range': `bytes 1-3/${bytes}` }).end('bad');
          } else if (scenario === 'short chunked body') {
            res.writeHead(200);
            res.write(body.subarray(0, 4));
            res.end();
          } else {
            res.writeHead(200, { 'Content-Length': bytes });
            res.write(body.subarray(0, bytes - 1));
            res.end('x');
          }
        },
        async (baseUrl) => {
          await expect(install(baseUrl)).rejects.toThrow(message);
          expect(fs.readFileSync(dest).equals(previous)).toBe(true);
          expect(fs.readdirSync(modelDir())).toEqual([name]);
        }
      );
    }
  );
});

describe('ASR diagnostics and native Speech gating', () => {
  it('requires Darwin 25 and an executable helper', () => {
    const helper = executable('speech', '');
    expect(isMacSpeechHelperAvailable(helper, 'darwin', '24.9.0')).toBe(false);
    expect(isMacSpeechHelperAvailable(helper, 'darwin', '25.0.0')).toBe(true);
    expect(isMacSpeechHelperAvailable(helper, 'linux', '25.0.0')).toBe(false);
    fs.chmodSync(helper, 0o644);
    expect(isMacSpeechHelperAvailable(helper, 'darwin', '25.0.0')).toBe(false);
  });

  it('preserves the selected engine, timeout, exit signal and redacted stderr through the plugin and chunk pipeline', async () => {
    const helper = executable(
      'speech',
      `
      process.stderr.write('recognition stalled for ' + process.argv[2] + '\\nBearer fake-token\\n');
      setInterval(() => {}, 1000);
    `
    );
    const speech = new MacSpeechTranscriber(helper, 'zh-CN', {
      STUDYDESK_SPEECH_TIMEOUT_MS: '450'
    });
    const plugin = createTranscriberPlugin({ transcriber: speech });
    const failure = {
      engine: 'macos-speech',
      detail: 'macos-speech · zh-CN',
      timedOut: true,
      signal: 'SIGTERM',
      errorKind: 'timeout',
      stderr: 'recognition stalled for [redacted]\nBearer [redacted]'
    };
    const outcome = await plugin.service.transcribeAudioFile({
      audioPath: wavPath,
      wavPath,
      extension: 'wav'
    });
    expect(outcome).toMatchObject({
      ...failure,
      ok: false,
      error: expect.stringContaining('超时')
    });
    expect(outcome.error).not.toContain('fake-token');
    expect(outcome.error).not.toContain(wavPath);
    const chunked = await transcribeWavChunked(
      { transcriber: plugin.service } as PluginKernelContext,
      wavPath,
      { course: 'fixture', provider: 'macos-speech' }
    );
    expect(chunked.source).toBe('macos-speech');
    expect(chunked.chunks[0]).toMatchObject({ ...failure, status: 'failed' });
  });

  it('reports a Whisper process exit code with redacted stderr', async () => {
    const cli = executable(
      'whisper-cli',
      `
      process.stderr.write('decode failed\\napi_key=mock-exposed-value\\n');
      process.exitCode = 7;
    `
    );
    const plugin = createTranscriberPlugin({
      transcriber: new WhisperCliTranscriber(cli, model('ggml-local.bin'))
    });
    expect(
      await plugin.service.transcribeAudioFile({ audioPath: wavPath, wavPath, extension: 'wav' })
    ).toMatchObject({
      ok: false,
      engine: 'whisper-cli',
      detail: 'whisper-cli · ggml-local.bin',
      timedOut: false,
      errorKind: 'process-exit',
      exitCode: 7,
      stderr: 'decode failed\n[redacted]'
    });
  });

  it('preserves a Whisper hard timeout and the termination signal', async () => {
    const cli = executable('whisper-cli', 'setInterval(() => {}, 1000);');
    const whisper = new WhisperCliTranscriber(
      cli,
      model('ggml-local.bin'),
      'zh',
      {},
      {
        STUDYDESK_WHISPER_TIMEOUT_MS: '1000'
      }
    );
    expect(await whisper.transcribe(wavPath)).toMatchObject({
      ok: false,
      engine: 'whisper-cli',
      timedOut: true,
      signal: 'SIGTERM',
      errorKind: 'timeout'
    });
  });

  it('uses live engine getters and reports an aborted remote request as a timeout', async () => {
    const settings = remoteSettings();
    settings.asr.provider = 'local-whisper';
    const transcriber = createTranscriber({
      helperPath: path.join(dir, 'missing-speech'),
      env: { PATH: '' },
      appDataDir: dir,
      resourcesDir: dir,
      getSettings: () => settings
    });
    const plugin = createTranscriberPlugin({ transcriber });
    expect(plugin.service.name).toBe('unavailable');
    settings.asr.provider = 'openai-api';
    expect(plugin.service.name).toBe('openai-api');
    expect(plugin.service.detail).toBe('openai-api · unit-model');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')));
    const outcome = await plugin.service.transcribeAudioFile({
      audioPath: wavPath,
      wavPath,
      extension: 'wav'
    });
    expect(outcome).toMatchObject({
      ok: false,
      engine: 'openai-api',
      detail: 'openai-api · unit-model',
      errorKind: 'timeout',
      timedOut: true
    });
  });
});
