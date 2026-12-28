#!/usr/bin/env node
/**
 * Set up whisper.cpp's local model after installing whisper-cli.
 * Usage: npm run setup:whisper [-- --model ggml-medium.bin] [--dir <dir>]
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { OFFICIAL_WHISPER_MODELS } from '../src/plugins/transcriber/officialWhisperModels.mjs';

// Run before the main build and on Node 22.5, which cannot directly load .ts.
const validationSource = fs.readFileSync(
  new URL('../src/plugins/transcriber/whisperModelValidation.ts', import.meta.url)
);
const validatorUrl = `data:text/javascript;base64,${validationSource.toString('base64')}`;
const { isWhisperModelName, whisperModelSize } = await import(/* @vite-ignore */ validatorUrl);

const DEFAULT_MODEL_NAME = 'ggml-large-v3-q5_0.bin';
const DEFAULT_MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';
const RANGE_BYTES = 8 * 1024 * 1024;
const RANGE_WORKERS = 6;

function defaultUserDataDir(env, platform) {
  if (env.STUDYDESK_USER_DATA?.trim()) return env.STUDYDESK_USER_DATA.trim();
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'StudyDesk');
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'StudyDesk');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'StudyDesk');
}

function findWhisperCli(env, platform, userDataDir) {
  const name = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const candidates = [
    env.STUDYDESK_WHISPER_CLI?.trim(),
    path.join(userDataDir, 'tools', name),
    ...(platform === 'darwin'
      ? ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']
      : []),
    ...(env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, name))
  ];
  return candidates.find((candidate) => {
    if (!candidate) return false;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

async function request(url, headers, signal) {
  const visited = new Set();
  let current = new URL(url);
  for (let redirects = 0; redirects <= 6; redirects += 1) {
    if (visited.has(current.href)) throw new Error('model download redirect loop');
    visited.add(current.href);
    const transport =
      current.protocol === 'https:' ? https : current.protocol === 'http:' ? http : null;
    if (!transport) throw new Error('model download requires HTTP or HTTPS');
    const response = await new Promise((resolve, reject) => {
      const req = transport.get(
        current,
        {
          headers: { 'User-Agent': 'studydesk-setup', ...headers },
          signal
        },
        resolve
      );
      req.setTimeout(45_000, () => req.destroy(new Error('model download request timed out')));
      req.on('error', reject);
    });
    const status = response.statusCode ?? 0;
    if (status < 300 || status >= 400) return response;
    response.destroy();
    if (!response.headers.location) throw new Error(`HTTP ${status} redirect missing Location`);
    try {
      current = new URL(response.headers.location, current);
    } catch {
      throw new Error('invalid model download redirect Location');
    }
  }
  throw new Error('too many model download redirects');
}

async function writeResponse(response, partPath, start, end, total, partial) {
  const wanted = end - start + 1;
  try {
    const expectedStatus = partial ? 206 : 200;
    if (response.statusCode !== expectedStatus) {
      throw new Error(
        `model download: expected HTTP ${expectedStatus}, got ${response.statusCode}`
      );
    }
    if (partial) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers['content-range'] ?? '');
      if (
        !range ||
        Number(range[1]) !== start ||
        Number(range[2]) !== end ||
        Number(range[3]) !== total
      ) {
        throw new Error(`invalid Content-Range for bytes ${start}-${end}/${total}`);
      }
    }
    const contentLength = response.headers['content-length'];
    if (contentLength !== undefined && Number(contentLength) !== wanted) {
      throw new Error(`invalid Content-Length (expected ${wanted} bytes)`);
    }
    let received = 0;
    const countBytes = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > wanted) callback(new Error(`model response exceeds ${wanted} bytes`));
        else callback(null, chunk);
      }
    });
    await pipeline(response, countBytes, fs.createWriteStream(partPath, { flags: 'r+', start }));
    if (received !== wanted) throw new Error(`model response had ${received} of ${wanted} bytes`);
  } finally {
    response.destroy();
  }
}

async function downloadModel(url, partPath, total) {
  const abort = new AbortController();
  const fetchRange = (start, end) => request(url, { Range: `bytes=${start}-${end}` }, abort.signal);
  const firstEnd = Math.min(total, RANGE_BYTES) - 1;
  const first = await fetchRange(0, firstEnd);
  if (first.statusCode === 200) {
    await writeResponse(first, partPath, 0, total - 1, total, false);
    return;
  }
  await writeResponse(first, partPath, 0, firstEnd, total, true);
  let nextStart = firstEnd + 1;
  let failure;
  const worker = async () => {
    try {
      while (!abort.signal.aborted && nextStart < total) {
        const start = nextStart;
        const end = Math.min(start + RANGE_BYTES, total) - 1;
        nextStart = end + 1;
        for (let attempt = 1; ; attempt += 1) {
          try {
            const response = await fetchRange(start, end);
            await writeResponse(response, partPath, start, end, total, true);
            break;
          } catch (error) {
            if (attempt >= 3 || abort.signal.aborted) throw error;
          }
        }
      }
    } catch (error) {
      failure ??= error;
      abort.abort();
    }
  };
  await Promise.all(Array.from({ length: RANGE_WORKERS }, () => worker()));
  if (failure) throw failure;
}

async function validModel(filePath, expected) {
  const bytes = whisperModelSize(filePath);
  if (bytes === null) return false;
  if (!expected) return true;
  if (bytes !== expected.bytes) return false;
  const sha256 = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) sha256.update(chunk);
  return sha256.digest('hex') === expected.sha256;
}

export async function setupWhisper({
  args = [],
  env = process.env,
  platform = process.platform,
  manifest = OFFICIAL_WHISPER_MODELS,
  log = console.log
} = {}) {
  const argValue = (name, fallback) => {
    const index = args.indexOf(name);
    return index < 0 ? fallback : args[index + 1] || fallback;
  };
  const userDataDir = defaultUserDataDir(env, platform);
  const cli = findWhisperCli(env, platform, userDataDir);
  if (!cli) {
    throw new Error(
      'whisper-cli not found. Install whisper-cpp (macOS: brew, Windows: scoop) or set STUDYDESK_WHISPER_CLI.'
    );
  }
  log(`[setup:whisper] whisper-cli: ${cli}`);

  const explicit = env.STUDYDESK_WHISPER_MODEL?.trim();
  if (explicit) {
    if (!(await validModel(explicit, manifest.get(path.basename(explicit))))) {
      throw new Error('STUDYDESK_WHISPER_MODEL points to an invalid Whisper model');
    }
    log(`[setup:whisper] model already configured: ${explicit}`);
    return explicit;
  }

  const name = argValue('--model', env.STUDYDESK_WHISPER_MODEL_NAME || DEFAULT_MODEL_NAME);
  const expected = manifest.get(name);
  if (
    !expected ||
    !isWhisperModelName(name) ||
    path.basename(name) !== name ||
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes <= 0 ||
    !/^[a-f0-9]{64}$/.test(expected.sha256)
  ) {
    throw new Error(`no trusted size and SHA-256 for model: ${name}`);
  }
  const modelDir = path.resolve(argValue('--dir', path.join(userDataDir, 'models')));
  const dest = path.join(modelDir, name);
  if (await validModel(dest, expected)) {
    log(`[setup:whisper] model already present: ${dest}`);
    return dest;
  }

  const base = (env.STUDYDESK_WHISPER_MODEL_URL || DEFAULT_MODEL_URL).replace(/\/?$/, '/');
  const url = new URL(encodeURIComponent(name), base);
  fs.mkdirSync(modelDir, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(modelDir, '.setup-whisper-'));
  const partPath = path.join(stagingDir, name);
  try {
    fs.closeSync(fs.openSync(partPath, 'wx'));
    log(
      `[setup:whisper] downloading ${name} (${(expected.bytes / 1048576).toFixed(0)} MiB) -> ${dest}`
    );
    await downloadModel(url, partPath, expected.bytes);
    if (!(await validModel(partPath, expected))) {
      throw new Error('downloaded model failed format, byte count or SHA-256 verification');
    }
    fs.renameSync(partPath, dest);
    log(`[setup:whisper] done: ${dest}`);
    return dest;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

const entry = process.argv[1];
const isMain =
  entry && fs.existsSync(entry) && pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
if (isMain) {
  try {
    await setupWhisper({ args: process.argv.slice(2) });
  } catch (error) {
    console.error(`[setup:whisper] ${error.message}`);
    process.exitCode = 1;
  }
}
