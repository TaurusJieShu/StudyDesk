import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mediaBinaryMissingHint, resolveMediaBinary } from '../../main/pathEnv';

/** Hard cap for the ffmpeg conversion (must stay well below the 60s command budget). */
export const AUDIO_CONVERT_TIMEOUT_MS = 30_000;
export const CONVERTIBLE_AUDIO_EXTENSIONS = ['webm', 'ogg', 'm4a', 'mp3'] as const;

const FFMPEG_FALLBACK_PATHS = [
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg'
];

export interface WavInfo {
  durationSeconds: number | null;
  sampleRate: number | null;
  channels: number | null;
  bitsPerSample: number | null;
}

export interface AudioConvertOptions {
  /** Effective timeout is clamped to [1s, 30s]. */
  timeoutMs?: number;
  /** Explicit ffmpeg path; `undefined` = auto-detect, `null` = disable conversion. */
  ffmpegPath?: string | null;
  env?: NodeJS.ProcessEnv;
  log?: (type: string, data?: object) => void;
}

export type AudioConvertErrorKind =
  | 'ffmpeg-disabled'
  | 'ffmpeg-missing'
  | 'input-missing'
  | 'io-error'
  | 'timeout'
  | 'decode-failed'
  | 'invalid-output';

export interface AudioConvertResult {
  ok: boolean;
  inputPath: string;
  outputPath: string;
  converted: boolean;
  ffmpegPath: string | null;
  elapsedMs: number;
  error: string | null;
  /** True when the 30s (or caller-provided) ffmpeg budget expired. */
  timedOut: boolean;
  /** The source recording is never deleted/modified: callers can retry with it. */
  keptRawAudio: boolean;
  /** Machine-readable failure classification (null on success). */
  errorKind: AudioConvertErrorKind | null;
}

export function normalizeAudioExtension(extension: string): string {
  return extension.trim().toLowerCase().replace(/^\.+/, '');
}

/** `wav` needs no conversion; these container/codec formats go through ffmpeg. */
export function isConvertibleAudioExtension(extension: string): boolean {
  return (CONVERTIBLE_AUDIO_EXTENSIONS as readonly string[]).includes(
    normalizeAudioExtension(extension)
  );
}

export function findFfmpeg(
  env: NodeJS.ProcessEnv = process.env,
  extraCandidates: string[] = []
): string | null {
  const platform = process.platform;
  const fallbackPaths = platform === 'win32' ? [] : FFMPEG_FALLBACK_PATHS;
  return resolveMediaBinary('ffmpeg', {
    env,
    platform,
    extraCandidates: [...extraCandidates, ...fallbackPaths]
  });
}

/** Parses RIFF/WAVE header info from the first few KB of a WAV file. */
export function readWavInfo(wavPath: string): WavInfo | null {
  try {
    const fd = fs.openSync(wavPath, 'r');
    let header: Buffer;
    let fileSize = 0;
    try {
      fileSize = fs.fstatSync(fd).size;
      const size = Math.min(fileSize, 4096);
      header = Buffer.alloc(size);
      const read = fs.readSync(fd, header, 0, size, 0);
      if (
        read < 44 ||
        header.toString('ascii', 0, 4) !== 'RIFF' ||
        header.toString('ascii', 8, 12) !== 'WAVE'
      ) {
        return null;
      }
      const limit = read;
      let offset = 12;
      let byteRate = 0;
      let sampleRate: number | null = null;
      let channels: number | null = null;
      let bitsPerSample: number | null = null;
      let dataSize = 0;
      while (offset + 8 <= limit) {
        const id = header.toString('ascii', offset, offset + 4);
        const chunkSize = header.readUInt32LE(offset + 4);
        if (id === 'fmt ' && offset + 24 <= limit) {
          channels = header.readUInt16LE(offset + 10);
          sampleRate = header.readUInt32LE(offset + 12);
          byteRate = header.readUInt32LE(offset + 16);
          bitsPerSample = header.readUInt16LE(offset + 22);
        } else if (id === 'data') {
          dataSize = chunkSize;
          break;
        }
        offset += 8 + chunkSize + (chunkSize % 2);
      }
      if (dataSize <= 0 || dataSize === 0xffffffff || dataSize > fileSize) {
        dataSize = Math.max(0, fileSize - 44);
      }
      const durationSeconds =
        byteRate > 0 && dataSize > 0 ? Math.round((dataSize / byteRate) * 1000) / 1000 : null;
      return { durationSeconds, sampleRate, channels, bitsPerSample };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Reads duration from a RIFF/WAVE header (used to detect truncated whisper output). */
export function wavDurationSeconds(wavPath: string): number | null {
  return readWavInfo(wavPath)?.durationSeconds ?? null;
}

function cleanupOutput(outputPath: string): void {
  try {
    fs.rmSync(outputPath, { force: true });
  } catch {
    // best effort
  }
}

function tail(text: string, maxChars = 240): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxChars ? compact.slice(-maxChars) : compact;
}

/**
 * Converts `.webm / .ogg / .m4a / .mp3` (or anything ffmpeg can decode) to a
 * 16kHz mono 16-bit WAV for whisper.cpp. Hard timeout is capped at 30s.
 *
 * On any failure the caller keeps the original audio file untouched; this
 * function never throws and never touches network / keychain / browser data.
 */
export function convertToWav16kMono(
  inputPath: string,
  outputPath: string,
  options: AudioConvertOptions = {}
): Promise<AudioConvertResult> {
  const started = performance.now();
  const timeoutMs = Math.max(
    1000,
    Math.min(AUDIO_CONVERT_TIMEOUT_MS, options.timeoutMs ?? AUDIO_CONVERT_TIMEOUT_MS)
  );
  const finish = (
    partial: Pick<AudioConvertResult, 'ok' | 'converted' | 'ffmpegPath' | 'error'> &
      Partial<Pick<AudioConvertResult, 'timedOut' | 'keptRawAudio' | 'errorKind'>>
  ): AudioConvertResult => ({
    inputPath,
    outputPath,
    ok: partial.ok,
    converted: partial.converted,
    ffmpegPath: partial.ffmpegPath,
    error: partial.error,
    timedOut: partial.timedOut ?? false,
    keptRawAudio: partial.keptRawAudio ?? true,
    errorKind: partial.errorKind ?? null,
    elapsedMs: Math.round((performance.now() - started) * 10) / 10
  });
  const log = (type: string, data?: object): void => {
    try {
      options.log?.(type, data);
    } catch {
      // ignore
    }
  };

  if (options.ffmpegPath === null) {
    log('audio-convert-unavailable', { reason: 'ffmpeg disabled' });
    return Promise.resolve(
      finish({
        ok: false,
        converted: false,
        ffmpegPath: null,
        error: '未启用 ffmpeg 转码',
        errorKind: 'ffmpeg-disabled'
      })
    );
  }

  const ffmpegPath = options.ffmpegPath ?? findFfmpeg(options.env ?? process.env);
  if (!ffmpegPath) {
    log('audio-convert-unavailable', { reason: 'ffmpeg not found' });
    const missingHint = mediaBinaryMissingHint('ffmpeg', process.platform);
    return Promise.resolve(
      finish({
        ok: false,
        converted: false,
        ffmpegPath: null,
        error: missingHint,
        errorKind: 'ffmpeg-missing'
      })
    );
  }

  try {
    if (!fs.existsSync(inputPath)) {
      return Promise.resolve(
        finish({
          ok: false,
          converted: false,
          ffmpegPath,
          error: '音频文件不存在',
          errorKind: 'input-missing'
        })
      );
    }
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  } catch (error) {
    return Promise.resolve(
      finish({
        ok: false,
        converted: false,
        ffmpegPath,
        error: error instanceof Error ? error.message : String(error),
        errorKind: 'io-error'
      })
    );
  }

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-vn',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    outputPath
  ];

  return new Promise<AudioConvertResult>((resolve) => {
    execFile(
      ffmpegPath,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, _stdout, stderr) => {
        if (!error) {
          const info = readWavInfo(outputPath);
          if (info) {
            log('audio-converted', {
              durationSeconds: info.durationSeconds,
              sampleRate: info.sampleRate,
              channels: info.channels,
              elapsedMs: Math.round((performance.now() - started) * 10) / 10
            });
            resolve(finish({ ok: true, converted: true, ffmpegPath, error: null }));
            return;
          }
          cleanupOutput(outputPath);
          log('audio-convert-invalid-output', { reason: 'not a WAV file' });
          resolve(
            finish({
              ok: false,
              converted: false,
              ffmpegPath,
              error: 'ffmpeg 输出不是有效的 WAV（原音频已保留）',
              errorKind: 'invalid-output'
            })
          );
          return;
        }
        cleanupOutput(outputPath);
        const errno = error as NodeJS.ErrnoException & { killed?: boolean };
        if (errno.code === 'ENOENT') {
          log('audio-convert-unavailable', { reason: 'ffmpeg not found at runtime' });
          const missingHint = mediaBinaryMissingHint('ffmpeg', process.platform);
          resolve(
            finish({
              ok: false,
              converted: false,
              ffmpegPath,
              error: missingHint,
              errorKind: 'ffmpeg-missing'
            })
          );
          return;
        }
        const killed = Boolean(errno.killed);
        const detail = tail(String(stderr ?? ''));
        const message = killed
          ? `ffmpeg 转码超时（${Math.round(timeoutMs / 1000)}s，原音频已保留）`
          : `ffmpeg 转码失败：${error.message}${detail ? `（${detail}）` : ''}`;
        log('audio-convert-failed', { message });
        resolve(
          finish({
            ok: false,
            converted: false,
            ffmpegPath,
            error: message,
            timedOut: killed,
            errorKind: killed ? 'timeout' : 'decode-failed'
          })
        );
      }
    );
  });
}
