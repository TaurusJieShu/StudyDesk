import type { PluginKernelContext, StudyDeskPlugin, TranscriberLike } from '../../core/contracts';
import type { TranscriptSegment } from '../../entities/transcript/segment';
import { supportsMacOSNativeSpeech } from '../../main/pathEnv';
import type { TranscribeContext } from '../../main/transcriber';
import {
  convertToWav16kMono,
  findFfmpeg,
  isConvertibleAudioExtension,
  normalizeAudioExtension,
  wavDurationSeconds
} from './audioConvert';
import type { AudioConvertErrorKind } from './audioConvert';
import {
  sanitizeAsrDiagnostic,
  type AsrAttemptDiagnostic,
  type AsrErrorKind,
  type AsrFailure
} from './diagnostics';

export type { AsrAttemptDiagnostic, AsrErrorKind, AsrFailure } from './diagnostics';

export {
  AUDIO_CONVERT_TIMEOUT_MS,
  CONVERTIBLE_AUDIO_EXTENSIONS,
  convertToWav16kMono,
  findFfmpeg,
  isConvertibleAudioExtension,
  normalizeAudioExtension,
  readWavInfo,
  wavDurationSeconds,
  type AudioConvertOptions,
  type AudioConvertResult,
  type AudioConvertErrorKind,
  type WavInfo
} from './audioConvert';

export interface TranscribeAudioFileInput {
  /** Original uploaded/recorded audio (`.wav`, `.webm`, `.ogg`, `.m4a`, `.mp3`). */
  audioPath: string;
  /** Destination for the converted 16k mono WAV (only used when conversion is needed). */
  wavPath: string;
  extension: string;
  context?: TranscribeContext;
}

export interface TranscribeAudioFileOutcome {
  ok: boolean;
  /** True when ffmpeg converted the original format to 16k mono WAV. */
  converted: boolean;
  wavPath: string | null;
  /** Absolute path the card should reference (converted WAV, or original on fallback). */
  audioPathUsed: string | null;
  segments: TranscriptSegment[];
  durationSeconds: number | null;
  engine: string | null;
  detail: string | null;
  error: string | null;
  /** True when audio conversion or the selected ASR engine timed out. */
  timedOut: boolean;
  /** The original uploaded audio is always kept intact so the user can retry without re-recording. */
  keptRawAudio: boolean;
  errorKind: AudioConvertErrorKind | AsrErrorKind | null;
  attempts?: AsrAttemptDiagnostic[];
  chunkDurationSeconds?: number;
  exitCode?: number;
  signal?: NodeJS.Signals;
  stderr?: string;
}

type PluginTranscribeResult =
  { ok: true; segments: TranscriptSegment[]; engine: string; detail: string } | AsrFailure;

export interface TranscriberPluginService {
  readonly name: string;
  readonly detail: string;
  transcribe(wavPath: string, context?: TranscribeContext): Promise<PluginTranscribeResult>;
  transcribeAudioFile(input: TranscribeAudioFileInput): Promise<TranscribeAudioFileOutcome>;
  ffmpegAvailable(): boolean;
}

export interface TranscriberPluginOptions {
  transcriber: TranscriberLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override for `os.release()` when gating macOS 26+ Speech support. */
  osRelease?: string;
  /** Explicit ffmpeg path; `undefined` = auto-detect, `null` = disable ffmpeg. */
  ffmpegPath?: string | null;
  /** Optional override for the ffmpeg conversion timeout (clamped to [1s, 30s]). */
  convertTimeoutMs?: number;
  log?: (type: string, data?: object) => void;
}

export interface TranscriberPlugin extends StudyDeskPlugin {
  readonly service: TranscriberPluginService;
}

const EMPTY_SEGMENTS: TranscriptSegment[] = [];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Local transcription plugin wrapping whisper.cpp / macOS Speech plus the
 * ffmpeg `.webm/.ogg/.m4a/.mp3 -> 16k mono WAV` bridge used by extension
 * uploads. Every failure degrades gracefully: the original audio file stays
 * untouched and the reason is written to the app log.
 */
export function createTranscriberPlugin(options: TranscriberPluginOptions): TranscriberPlugin {
  let ctx: PluginKernelContext | null = null;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const macSpeechSupported = supportsMacOSNativeSpeech(platform, options.osRelease);
  const capabilities = [
    'local-asr',
    'whisper-cli',
    ...(macSpeechSupported ? ['macos-speech'] : []),
    'ffmpeg-audio-convert'
  ];
  const log = (type: string, data?: object): void => {
    try {
      options.log?.(type, data);
    } catch {
      // ignore
    }
  };

  const transcribe: TranscriberPluginService['transcribe'] = (wavPath, context) =>
    options.transcriber.transcribe(wavPath, context);

  const transcribeAudioFile = async (
    input: TranscribeAudioFileInput
  ): Promise<TranscribeAudioFileOutcome> => {
    const extension = normalizeAudioExtension(input.extension);
    if (input.context?.abortSignal?.aborted) {
      return {
        ok: false,
        converted: false,
        wavPath: null,
        audioPathUsed: input.audioPath,
        segments: EMPTY_SEGMENTS,
        durationSeconds: null,
        engine: options.transcriber.name,
        detail: options.transcriber.detail,
        error: '转写已取消',
        timedOut: false,
        keptRawAudio: true,
        errorKind: 'cancelled'
      };
    }
    let wavPath: string | null = null;
    let audioPathUsed: string | null = input.audioPath;
    let converted = false;

    if (extension === 'wav') {
      wavPath = input.audioPath;
    } else if (isConvertibleAudioExtension(extension)) {
      const conversion = await convertToWav16kMono(input.audioPath, input.wavPath, {
        env,
        ffmpegPath: options.ffmpegPath,
        timeoutMs: options.convertTimeoutMs,
        log
      });
      if (!conversion.ok) {
        log('extension-audio-convert-failed', { extension, error: conversion.error });
        return {
          ok: false,
          converted: false,
          wavPath: null,
          audioPathUsed: input.audioPath,
          segments: EMPTY_SEGMENTS,
          durationSeconds: null,
          engine: null,
          detail: null,
          error: conversion.error,
          timedOut: conversion.timedOut,
          keptRawAudio: conversion.keptRawAudio,
          errorKind: conversion.errorKind
        };
      }
      wavPath = input.wavPath;
      audioPathUsed = input.wavPath;
      converted = true;
    } else {
      return {
        ok: false,
        converted: false,
        wavPath: null,
        audioPathUsed: input.audioPath,
        segments: EMPTY_SEGMENTS,
        durationSeconds: null,
        engine: null,
        detail: null,
        error: `不支持的音频格式：${extension || '未知'}（支持 wav/webm/ogg/m4a/mp3）`,
        timedOut: false,
        keptRawAudio: true,
        errorKind: null
      };
    }

    const durationSeconds = wavDurationSeconds(wavPath);
    try {
      const result = await transcribe(wavPath, input.context);
      if (!result.ok) {
        const engine = result.engine ?? options.transcriber.name;
        const detail = result.detail ?? options.transcriber.detail;
        const stderr =
          result.stderr && sanitizeAsrDiagnostic(result.stderr, [input.audioPath, wavPath]);
        const error = sanitizeAsrDiagnostic(result.error, [input.audioPath, wavPath]);
        const diagnostics = {
          engine,
          detail,
          error,
          timedOut: result.timedOut ?? false,
          errorKind: result.errorKind ?? null,
          ...(result.attempts ? { attempts: result.attempts } : {}),
          ...(result.chunkDurationSeconds !== undefined
            ? { chunkDurationSeconds: result.chunkDurationSeconds }
            : {}),
          ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
          ...(result.signal ? { signal: result.signal } : {}),
          ...(stderr ? { stderr } : {})
        };
        log('extension-audio-transcribe-failed', { extension, ...diagnostics });
        return {
          ok: false,
          converted,
          wavPath,
          audioPathUsed,
          segments: EMPTY_SEGMENTS,
          durationSeconds,
          ...diagnostics,
          keptRawAudio: true
        };
      }
      return {
        ok: true,
        converted,
        wavPath,
        audioPathUsed,
        segments: result.segments,
        durationSeconds,
        engine: result.engine,
        detail: result.detail,
        error: null,
        timedOut: false,
        keptRawAudio: true,
        errorKind: null
      };
    } catch (error) {
      const message = sanitizeAsrDiagnostic(errorMessage(error), [input.audioPath, wavPath]);
      log('extension-audio-transcribe-error', { extension, message });
      return {
        ok: false,
        converted,
        wavPath,
        audioPathUsed,
        segments: EMPTY_SEGMENTS,
        durationSeconds,
        engine: options.transcriber.name,
        detail: options.transcriber.detail,
        error: message,
        timedOut: false,
        keptRawAudio: true,
        errorKind: 'unexpected'
      };
    }
  };

  const service: TranscriberPluginService = {
    get name() {
      return options.transcriber.name;
    },
    get detail() {
      return options.transcriber.detail;
    },
    transcribe,
    transcribeAudioFile,
    ffmpegAvailable: () => Boolean(options.ffmpegPath ?? findFfmpeg(env))
  };

  return {
    manifest: {
      id: 'transcriber',
      name: '本地语音转写',
      version: '0.4.0',
      description:
        '本机 whisper.cpp / macOS Speech 转写与 ffmpeg 16k 单声道 WAV 转码，供速记与蒸馏共用',
      optional: false,
      capabilities
    },
    service,
    init(kernelCtx) {
      ctx = kernelCtx;
      ctx.log('plugin-init', {
        id: 'transcriber',
        transcriber: options.transcriber.name,
        detail: options.transcriber.detail
      });
    },
    start() {
      if (!ctx) return;
      if (options.transcriber.name === 'unavailable') {
        ctx.log('transcriber-unavailable', { detail: options.transcriber.detail });
      }
    },
    dispose() {
      ctx = null;
    }
  };
}
