import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wavDurationSeconds } from '../plugins/transcriber/audioConvert';
import {
  sanitizeAsrDiagnostic,
  type AsrAttemptDiagnostic,
  type AsrErrorKind,
  type AsrFailure
} from '../plugins/transcriber/diagnostics';
import { whisperModelSize } from '../plugins/transcriber/whisperModelValidation';
import { sanitizeUserErrorSummary } from '../shared/sanitizeError';
import {
  mediaBinaryMissingHint,
  resolveMediaBinary,
  supportsMacOSNativeSpeech,
  windowsExecutableCandidates
} from './pathEnv';
import {
  segmentTranscript,
  type TimedTextUnit,
  type TranscriptSegment
} from '../entities/transcript/segment';
import {
  clampOpenAiAsrTimeoutSeconds,
  DEFAULT_OPENAI_ASR_TIMEOUT_SECONDS,
  type AsrProvider,
  type OpenAiEndpointConfig,
  type StudyDeskSettings
} from '../shared/settings';
import { parseAsrProviderPreference, resolveDispatchAsrProvider } from '../shared/asrProvider';
import { sanitizeAsrCourseText } from '../shared/urlPrivacy';

export { wavDurationSeconds };
export { supportsMacOSNativeSpeech };

export interface TranscribeSuccess {
  ok: true;
  segments: TranscriptSegment[];
  rawUnits: TimedTextUnit[];
  engine: string;
  detail: string;
  /** True when ASR succeeded with zero recognized speech (silent chunk), not a transport failure. */
  silent?: boolean;
}

export type TranscribeResult = TranscribeSuccess | AsrFailure;

/**
 * A13/M03: assigns a deterministic, non-empty `segmentId` to every segment
 * that does not already carry one. The id is derived from the segment's
 * timestamp + text so re-parsing the same ASR output yields the same id.
 */
export function ensureSegmentIds(
  segments: ReadonlyArray<TranscriptSegment>,
  namespace = 'asr'
): TranscriptSegment[] {
  const seen = new Map<string, number>();
  return segments.map((segment) => {
    if (typeof segment.segmentId === 'string' && segment.segmentId.trim()) {
      return { ...segment };
    }
    const base = crypto
      .createHash('sha256')
      .update(`${namespace}\u0000${segment.time}\u0000${segment.text}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const duplicate = seen.get(base) ?? 0;
    seen.set(base, duplicate + 1);
    return {
      ...segment,
      segmentId: duplicate > 0 ? `seg_${base}_${duplicate}` : `seg_${base}`
    };
  });
}

/**
 * A13 compatibility: some existing callers deep-compare raw OpenAI segments
 * against `{ time, text }`. Keep the new `segmentId` / `timeEstimated` flags
 * readable through normal property access but non-enumerable on the raw
 * transcriber result; persistence layers (video-distill) copy them onto plain
 * enumerable TranscriptSegment records before writing to the store.
 */
export function withCompatSegmentFlags(segment: TranscriptSegment): TranscriptSegment {
  const compat: TranscriptSegment = { time: segment.time, text: segment.text };
  if (segment.segmentId !== undefined) {
    Object.defineProperty(compat, 'segmentId', {
      value: segment.segmentId,
      enumerable: false,
      writable: true,
      configurable: true
    });
  }
  if (segment.timeEstimated !== undefined) {
    Object.defineProperty(compat, 'timeEstimated', {
      value: segment.timeEstimated,
      enumerable: false,
      writable: true,
      configurable: true
    });
  }
  return compat;
}

export type TranscriberKind = 'whisper' | 'macos-speech' | 'openai-api' | 'unavailable';

export interface TranscribeContext {
  /** Course title shown on the card; used as ASR context (whisper prompt). */
  course?: string;
  /** Explicit term list; overrides the course-context default. Pass [] to disable terms. */
  terms?: string[];
  /**
   * ASR provider locked when the task was queued (A08). When present the
   * task lock takes priority over global settings and environment defaults.
   * Unavailable macOS Speech may fall back to local Whisper.
   */
  provider?: AsrProvider;
  /** Optional external cancellation signal (e.g. task cancel / capture stop). */
  abortSignal?: AbortSignal;
}

export interface Transcriber {
  readonly name: string;
  readonly kind: TranscriberKind;
  readonly detail: string;
  transcribe(wavPath: string, context?: TranscribeContext): Promise<TranscribeResult>;
}

/**
 * Default decoder terms are intentionally EMPTY: bias must come from the
 * current course title (see `isCsCourseContext`) or from an explicit user
 * override (`STUDYDESK_WHISPER_TERMS=a,b,c`). Hard-coding CS binary-tree terms
 * used to drag math / English / politics decodes toward 「二叉树/递归」.
 *
 * Disable the prompt entirely with STUDYDESK_WHISPER_PROMPT=0.
 */
export const DEFAULT_WHISPER_TERMS: string[] = [];

/**
 * Optional CS vocabulary applied only when the course title clearly points at
 * computer science / data structures (or when terms are passed explicitly).
 */
export const CS_WHISPER_TERMS: readonly string[] = [
  '二叉树',
  '遍历',
  '子树',
  '根节点',
  '递归',
  '时间复杂度',
  '空间复杂度'
];

const CS_COURSE_PATTERN =
  /数据结构|算法|计算机|编程|程序|二叉树|遍历|子树|递归|链表|哈希|图论|操作系统|编译原理|离散数学|软件工程|数据库|网络原理|计网|代码/;

export function isCsCourseContext(course?: string): boolean {
  return CS_COURSE_PATTERN.test(course ?? '');
}

/** Whisper's decoder degrades when the initial prompt gets too long (~>95 chars in our tests). */
export const MAX_WHISPER_PROMPT_CHARS = 90;

export function buildWhisperPrompt(course?: string, terms?: string[]): string {
  let prompt = '以下是中文语音讲解录音，请用简体中文转写并保留标点。';
  const cleanedCourse = sanitizeAsrCourseText(course).slice(0, 36);
  if (cleanedCourse) prompt += `来源：${cleanedCourse}。`;
  const effectiveTerms: readonly string[] =
    terms ?? (isCsCourseContext(cleanedCourse) ? CS_WHISPER_TERMS : DEFAULT_WHISPER_TERMS);
  const picked: string[] = [];
  for (const term of effectiveTerms) {
    const cleaned = sanitizeAsrCourseText(term);
    if (!cleaned) continue;
    const candidate = `${prompt}常见术语参考：${[...picked, cleaned].join('、')}。`;
    if (candidate.length > MAX_WHISPER_PROMPT_CHARS) break;
    picked.push(cleaned);
  }
  if (picked.length > 0) prompt += `常见术语参考：${picked.join('、')}。`;
  return prompt;
}

interface ExecOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  message: string;
  timedOut: boolean;
  errorKind?: AsrErrorKind;
  exitCode?: number;
  signal?: NodeJS.Signals;
}

function asrProcessFailure(
  outcome: ExecOutcome,
  sensitive: readonly string[]
): Pick<AsrFailure, 'timedOut' | 'errorKind' | 'exitCode' | 'signal' | 'stderr'> {
  const stderr = sanitizeAsrDiagnostic(outcome.stderr, sensitive);
  return {
    timedOut: outcome.timedOut,
    errorKind: outcome.errorKind,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    ...(outcome.signal ? { signal: outcome.signal } : {}),
    ...(stderr ? { stderr } : {})
  };
}

export const WHISPER_MIN_TIMEOUT_MS = 45_000;
export const WHISPER_MAX_TIMEOUT_MS = 180_000;
export const WHISPER_TIMEOUT_MS_PER_AUDIO_SECOND = 2500;
export const MAC_SPEECH_TIMEOUT_MS = 45_000;
export const MAC_SPEECH_PREPARE_TIMEOUT_MS = 300_000;
export const SPEECH_PREPARE_MARKER = '[preparing-model]';

function envTimeout(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Whisper-cli hard timeout scaled by the actual WAV duration (A04): 2.5s of
 * budget per audio second, floored at 45s and capped at 180s so a 3x-restored
 * 75s clip is not killed mid-decode. `STUDYDESK_WHISPER_TIMEOUT_MS` overrides.
 */
export function whisperTimeoutMsForWav(
  wavPath: string,
  env: NodeJS.ProcessEnv = process.env
): number {
  const override = envTimeout(env, 'STUDYDESK_WHISPER_TIMEOUT_MS', 0);
  if (override > 0) return Math.max(1000, override);
  const seconds = wavDurationSeconds(wavPath);
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return WHISPER_MIN_TIMEOUT_MS;
  return Math.max(
    WHISPER_MIN_TIMEOUT_MS,
    Math.min(WHISPER_MAX_TIMEOUT_MS, Math.ceil(seconds * WHISPER_TIMEOUT_MS_PER_AUDIO_SECOND))
  );
}

function runExec(command: string, args: string[], timeoutMs: number): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            ok: true,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            message: '',
            timedOut: false
          });
          return;
        }
        const timedOut = error.killed === true && !error.code;
        const exitCode = typeof error.code === 'number' ? error.code : undefined;
        const signal = error.signal ?? undefined;
        const errorKind = timedOut
          ? 'timeout'
          : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? 'invalid-output'
            : exitCode !== undefined || signal
              ? 'process-exit'
              : 'spawn-failed';
        resolve({
          ok: false,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          message: timedOut
            ? `超过 ${Math.round(timeoutMs / 1000)}s 超时`
            : `子进程失败（${signal ?? error.code ?? '未知错误'}）`,
          timedOut,
          errorKind,
          exitCode,
          signal
        });
      }
    );
  });
}

export interface SpeechHelperOutcome extends ExecOutcome {
  /** True when the helper announced model download/prepare before recognition. */
  sawPrepareState: boolean;
}

/**
 * Runs the macOS Speech helper with TWO timeout phases (A14): a short
 * recognition budget (45s) that is paused/extended whenever the helper emits
 * `[preparing-model]` (first-run model download), and a longer preparation
 * budget. When preparation finishes the recognition budget is armed fresh.
 */
export function runSpeechHelper(
  helperPath: string,
  args: string[],
  options: {
    recognitionTimeoutMs?: number;
    prepareTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<SpeechHelperOutcome> {
  const env = options.env ?? process.env;
  const recognitionTimeoutMs =
    options.recognitionTimeoutMs ??
    envTimeout(env, 'STUDYDESK_SPEECH_TIMEOUT_MS', MAC_SPEECH_TIMEOUT_MS);
  const prepareTimeoutMs =
    options.prepareTimeoutMs ??
    envTimeout(env, 'STUDYDESK_SPEECH_PREPARE_TIMEOUT_MS', MAC_SPEECH_PREPARE_TIMEOUT_MS);
  return new Promise<SpeechHelperOutcome>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let activeTimeoutMs = recognitionTimeoutMs;
    let sawPrepareState = false;
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let child: ChildProcess;
    const clearTimers = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const finish = (outcome: SpeechHelperOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(outcome);
    };
    const arm = (ms: number): void => {
      if (settled || timedOut) return;
      if (timer) clearTimeout(timer);
      activeTimeoutMs = ms;
      timer = setTimeout(
        () => {
          timedOut = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // already gone
          }
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // already gone
            }
          }, 500);
          killTimer.unref?.();
        },
        Math.max(1, ms)
      );
      timer.unref?.();
    };
    try {
      child = spawn(helperPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: options.env,
        windowsHide: true
      });
    } catch (error) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        message: error instanceof Error ? error.message : String(error),
        timedOut: false,
        errorKind: 'spawn-failed',
        sawPrepareState: false
      });
      return;
    }
    const inspect = (chunk: string, stream: 'stdout' | 'stderr'): void => {
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.includes(SPEECH_PREPARE_MARKER)) {
          if (/done|ready|finished|complete/i.test(line)) {
            arm(recognitionTimeoutMs);
          } else {
            sawPrepareState = true;
            arm(prepareTimeoutMs);
          }
        }
      }
      if (stream === 'stdout' && chunk.includes('RESULT:')) arm(recognitionTimeoutMs);
    };
    child.stdout?.on('data', (data: Buffer | string) => {
      const text = String(data);
      stdout += text;
      inspect(text, 'stdout');
    });
    child.stderr?.on('data', (data: Buffer | string) => {
      const text = String(data);
      stderr += text;
      inspect(text, 'stderr');
    });
    child.on('error', (error) => {
      finish({
        ok: false,
        stdout,
        stderr,
        message: error.message,
        timedOut,
        errorKind: timedOut ? 'timeout' : 'spawn-failed',
        sawPrepareState
      });
    });
    child.on('close', (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          stdout,
          stderr,
          message: `超过 ${Math.max(1, Math.round(activeTimeoutMs / 1000))}s 超时`,
          timedOut: true,
          errorKind: 'timeout',
          signal: signal ?? undefined,
          exitCode: code ?? undefined,
          sawPrepareState
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, stdout, stderr, message: '', timedOut: false, sawPrepareState });
        return;
      }
      finish({
        ok: false,
        stdout,
        stderr,
        message: `子进程退出码 ${code ?? 'null'}${signal ? `（${signal}）` : ''}`,
        timedOut: false,
        errorKind: 'process-exit',
        signal: signal ?? undefined,
        exitCode: code ?? undefined,
        sawPrepareState
      });
    });
    arm(recognitionTimeoutMs);
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function isMacSpeechHelperAvailable(
  helperPath: string,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = os.release()
): boolean {
  return supportsMacOSNativeSpeech(platform, osRelease) && isExecutableFile(helperPath);
}

export function findOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  options: { platform?: NodeJS.Platform; exists?: (candidate: string) => boolean } = {}
): string | null {
  const exists = options.exists ?? isExecutableFile;
  if (command.includes('/') || command.includes('\\') || path.isAbsolute(command)) {
    return exists(command) ? command : null;
  }
  const platform = options.platform ?? process.platform;
  const delimiter = platform === 'win32' ? ';' : ':';
  const names =
    platform === 'win32' ? windowsExecutableCandidates(command, env.PATHEXT) : [command];
  const join = platform === 'win32' ? path.win32.join : path.join;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = join(trimmed, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function scoreModelName(name: string): number {
  const lower = name.toLowerCase();
  let score = 0;
  if (lower.includes('large-v3-turbo')) score += 60;
  else if (lower.includes('large-v3')) score += 70;
  else if (lower.includes('medium')) score += 40;
  else if (lower.includes('small')) score += 20;
  else if (lower.includes('base')) score += 10;
  else if (lower.includes('tiny')) score += 5;
  if (lower.includes('q5')) score += 4;
  else if (lower.includes('q8')) score += 3;
  return score;
}

export function findWhisperModel(dirs: string[]): string | null {
  const found: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = entry.toLowerCase();
      if (name.endsWith('.gguf') || (name.endsWith('.bin') && name.includes('ggml'))) {
        found.push(path.join(dir, entry));
      }
    }
  }
  found.sort(
    (a, b) =>
      scoreModelName(path.basename(b)) - scoreModelName(path.basename(a)) || a.localeCompare(b)
  );
  return found.find((candidate) => whisperModelSize(candidate) !== null) ?? null;
}

export interface WhisperParseResult {
  units: TimedTextUnit[];
  text: string;
}

function isSpecialToken(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^\[.*\]$/.test(trimmed) || /^<\|.*\|>$/.test(trimmed);
}

/**
 * Parses whisper.cpp `-oj -ojf` JSON. Word/character tokens carry millisecond
 * offsets; when tokens are unavailable we fall back to segment offsets.
 */
export function parseWhisperJson(jsonText: string): WhisperParseResult {
  const parsed: unknown = JSON.parse(jsonText);
  const transcription = (parsed as { transcription?: unknown }).transcription;
  if (!Array.isArray(transcription)) {
    throw new Error('whisper JSON 缺少 transcription');
  }
  const units: TimedTextUnit[] = [];
  const texts: string[] = [];
  for (const item of transcription) {
    if (!item || typeof item !== 'object') continue;
    const segment = item as {
      offsets?: { from?: unknown; to?: unknown };
      text?: unknown;
      tokens?: unknown;
    };
    const segmentText = typeof segment.text === 'string' ? segment.text.trim() : '';
    if (segmentText) texts.push(segmentText);
    const tokens = Array.isArray(segment.tokens) ? segment.tokens : [];
    const tokenUnits: TimedTextUnit[] = [];
    for (const token of tokens) {
      if (!token || typeof token !== 'object') continue;
      const record = token as {
        text?: unknown;
        offsets?: { from?: unknown; to?: unknown };
      };
      if (typeof record.text !== 'string' || isSpecialToken(record.text)) continue;
      const from = Number(record.offsets?.from);
      const to = Number(record.offsets?.to);
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      tokenUnits.push({
        start: Math.max(0, from / 1000),
        end: Math.max(0, to / 1000),
        text: record.text
      });
    }
    if (tokenUnits.length > 0) {
      const last = tokenUnits[tokenUnits.length - 1];
      if (last) last.boundaryAfter = true;
      units.push(...tokenUnits);
      continue;
    }
    const from = Number(segment.offsets?.from);
    const to = Number(segment.offsets?.to);
    if (segmentText && Number.isFinite(from) && Number.isFinite(to)) {
      units.push({
        start: Math.max(0, from / 1000),
        end: Math.max(0, to / 1000),
        text: segmentText,
        boundaryAfter: true
      });
    }
  }
  return { units, text: texts.join(' ').trim() };
}

export interface SpeechHelperParseResult {
  units: TimedTextUnit[];
  text: string;
}

export function parseSpeechHelperOutput(stdout: string): SpeechHelperParseResult {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('RESULT:'));
  if (!line) {
    throw new Error('本机语音转写没有返回结构化结果');
  }
  const data = JSON.parse(line.slice('RESULT:'.length)) as {
    text?: unknown;
    units?: unknown;
  };
  const units: TimedTextUnit[] = [];
  if (Array.isArray(data.units)) {
    for (const entry of data.units) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { start?: unknown; end?: unknown; text?: unknown };
      if (typeof record.text !== 'string' || !record.text.trim()) continue;
      const start = Number(record.start);
      const end = Number(record.end);
      units.push({
        start: Number.isFinite(start) ? Math.max(0, start) : 0,
        end: Number.isFinite(end) ? Math.max(Number.isFinite(start) ? start : 0, end) : 0,
        text: record.text
      });
    }
  }
  const text = typeof data.text === 'string' ? data.text.trim() : '';
  if (units.length === 0 && text) {
    units.push({ start: 0, end: 0, text });
  }
  return { units, text };
}

export class WhisperCliTranscriber implements Transcriber {
  readonly name = 'whisper-cli';
  readonly kind = 'whisper' as const;
  readonly detail: string;

  constructor(
    private readonly cliPath: string,
    private readonly modelPath: string,
    private readonly language = 'zh',
    private readonly promptOptions: {
      terms?: string[];
      promptEnabled?: boolean;
      customTerms?: string[] | (() => string[]);
    } = {},
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.detail = `whisper-cli · ${path.basename(modelPath)}`;
  }

  async transcribe(wavPath: string, context?: TranscribeContext): Promise<TranscribeResult> {
    const outputBase = path.join(
      os.tmpdir(),
      `studydesk-whisper-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    );
    const threads = Math.max(2, Math.min(8, (os.cpus().length || 4) - 2));
    const promptEnabled = this.promptOptions.promptEnabled !== false;
    const baseTerms =
      context?.terms ??
      this.promptOptions.terms ??
      (isCsCourseContext(context?.course) ? CS_WHISPER_TERMS : DEFAULT_WHISPER_TERMS);
    const customTerms =
      typeof this.promptOptions.customTerms === 'function'
        ? this.promptOptions.customTerms()
        : (this.promptOptions.customTerms ?? []);
    const mergedTerms: string[] = [];
    for (const term of [...baseTerms, ...customTerms]) {
      const cleaned = term.trim();
      if (cleaned && !mergedTerms.includes(cleaned)) mergedTerms.push(cleaned);
    }
    const prompt = promptEnabled ? buildWhisperPrompt(context?.course, mergedTerms) : '';
    const buildArgs = (base: string, withPrompt: boolean): string[] => {
      const args = [
        '-m',
        this.modelPath,
        '-f',
        wavPath,
        '-l',
        this.language,
        '-oj',
        '-ojf',
        '-of',
        base,
        '-np',
        '-t',
        String(threads)
      ];
      // --carry-initial-prompt keeps the course vocabulary active on every 30s
      // window; without it whisper sometimes drops the prompt and falls back to
      // a slower, uncorrected decode when the clip starts mid-sentence.
      if (withPrompt && prompt) args.push('--prompt', prompt, '--carry-initial-prompt');
      return args;
    };
    const sensitive = [wavPath, this.modelPath, this.cliPath, outputBase, prompt];
    const runAndParse = async (
      base: string,
      withPrompt: boolean
    ): Promise<{ ok: true; parsed: WhisperParseResult } | AsrFailure> => {
      const timeoutMs = whisperTimeoutMsForWav(wavPath, this.env);
      const outcome = await runExec(this.cliPath, buildArgs(base, withPrompt), timeoutMs);
      const jsonPath = `${base}.json`;
      const failure = asrProcessFailure(outcome, sensitive);
      try {
        if (!outcome.ok) {
          const tail = failure.stderr?.split(/\r?\n/).slice(-2).join(' ');
          return {
            ok: false,
            error: `whisper-cli 运行失败：${outcome.message}${tail ? `（${tail}）` : ''}`,
            ...failure
          };
        }
        if (!fs.existsSync(jsonPath)) {
          return {
            ...failure,
            ok: false,
            error: 'whisper-cli 没有写出 JSON 结果',
            errorKind: 'invalid-output'
          };
        }
        return { ok: true, parsed: parseWhisperJson(fs.readFileSync(jsonPath, 'utf8')) };
      } catch {
        return {
          ...failure,
          ok: false,
          error: 'whisper 结果解析失败',
          errorKind: 'invalid-output'
        };
      } finally {
        try {
          fs.rmSync(jsonPath, { force: true });
        } catch {
          // best effort cleanup
        }
      }
    };
    const lastUnitEnd = (parsed: WhisperParseResult): number =>
      parsed.units.reduce((max, unit) => Math.max(max, unit.end), 0);
    const first = await runAndParse(outputBase, true);
    if (!first.ok) {
      return { ...first, engine: this.name, detail: this.detail };
    }
    let parsed = first.parsed;
    // Prompt-biased decoding occasionally stops a few seconds early. Retry once
    // without the prompt when tail coverage looks short and keep the fuller one.
    const duration = wavDurationSeconds(wavPath);
    if (prompt && duration !== null && duration >= 10 && lastUnitEnd(parsed) < duration - 4) {
      const retry = await runAndParse(`${outputBase}-retry`, false);
      if (retry.ok && lastUnitEnd(retry.parsed) > lastUnitEnd(parsed) + 0.5) {
        parsed = retry.parsed;
      }
    }
    const segments = ensureSegmentIds(segmentTranscript(parsed.units), this.name);
    if (segments.length === 0) {
      return {
        ok: false,
        error: 'whisper-cli 没有识别出语音',
        errorKind: 'no-speech',
        engine: this.name,
        detail: this.detail
      };
    }
    return {
      ok: true,
      segments,
      rawUnits: parsed.units,
      engine: this.name,
      detail: this.detail
    };
  }
}

export class MacSpeechTranscriber implements Transcriber {
  readonly name = 'macos-speech';
  readonly kind = 'macos-speech' as const;
  readonly detail: string;

  constructor(
    private readonly helperPath: string,
    private readonly locale = 'zh-CN',
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.detail = `macos-speech · ${locale}`;
  }

  async transcribe(wavPath: string): Promise<TranscribeResult> {
    const outcome = await runSpeechHelper(this.helperPath, [wavPath, this.locale], {
      env: this.env
    });
    const sensitive = [wavPath, this.helperPath];
    if (!outcome.ok) {
      const failure = asrProcessFailure(outcome, sensitive);
      const declared = sanitizeAsrDiagnostic(
        /^ERR:(.*)$/m.exec(outcome.stdout)?.[1] ?? '',
        sensitive
      );
      const message = sanitizeAsrDiagnostic(outcome.message, sensitive);
      const diagnostic = declared || failure.stderr;
      return {
        ok: false,
        error: diagnostic ? `${message}：${diagnostic}` : message || '本机语音转写失败',
        engine: this.name,
        detail: this.detail,
        ...failure
      };
    }
    try {
      const parsed = parseSpeechHelperOutput(outcome.stdout);
      const segments = ensureSegmentIds(segmentTranscript(parsed.units), this.name);
      if (segments.length === 0) {
        return {
          ...asrProcessFailure(outcome, sensitive),
          ok: false,
          error: '本机语音转写没有识别出语音',
          errorKind: 'no-speech',
          engine: this.name,
          detail: this.detail
        };
      }
      return {
        ok: true,
        segments,
        rawUnits: parsed.units,
        engine: this.name,
        detail: this.detail
      };
    } catch {
      return {
        ...asrProcessFailure(outcome, sensitive),
        ok: false,
        error: '本机语音转写结果解析失败',
        errorKind: 'invalid-output',
        engine: this.name,
        detail: this.detail
      };
    }
  }
}

const OPENAI_ASR_MISSING_CONFIG =
  '未配置 OpenAI 兼容 ASR API 地址或 Key，请在「设置 → ASR 与转写」配置';
const OPENAI_ASR_DEFAULT_TIMEOUT_SECONDS = DEFAULT_OPENAI_ASR_TIMEOUT_SECONDS;
const OPENAI_FORMAT_CACHE_FILENAME = 'asr-format-cache.json';
const OPENAI_FORMAT_CACHE_VERSION = 1;
const OPENAI_FORMAT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OPENAI_FORMAT_CACHE_MAX_BYTES = 128 * 1024;

function resolveOpenAiAsrTimeoutSeconds(config: OpenAiEndpointConfig): number {
  return config.requestTimeoutSeconds === undefined
    ? OPENAI_ASR_DEFAULT_TIMEOUT_SECONDS
    : clampOpenAiAsrTimeoutSeconds(config.requestTimeoutSeconds);
}

/**
 * Normalizes an endpoint base URL to `protocol//host[:nonDefaultPort]/basePath`
 * so concurrent requests targeting the same OpenAI-compatible ASR server share
 * one FIFO serial queue regardless of trailing slashes or default ports.
 */
export function normalizeOpenAiEndpointQueueKey(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol.toLowerCase();
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  const port =
    parsed.port &&
    !((protocol === 'http:' && parsed.port === '80') ||
      (protocol === 'https:' && parsed.port === '443'))
      ? `:${parsed.port}`
      : '';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${protocol}//${host}${port}${basePath}`;
}

interface EndpointQueueEntry {
  running: boolean;
  waiters: Array<() => void>;
}

const openAiEndpointQueues = new Map<string, EndpointQueueEntry>();

async function acquireOpenAiEndpointSlot(
  queueKey: string,
  abortSignal?: AbortSignal
): Promise<(() => void) | null> {
  if (abortSignal?.aborted) return null;
  let entry = openAiEndpointQueues.get(queueKey);
  if (!entry) {
    entry = { running: false, waiters: [] };
    openAiEndpointQueues.set(queueKey, entry);
  }
  const release = (): void => {
    const next = entry!.waiters.shift();
    if (next) {
      next();
      return;
    }
    entry!.running = false;
    if (openAiEndpointQueues.get(queueKey) === entry && entry!.waiters.length === 0) {
      openAiEndpointQueues.delete(queueKey);
    }
  };
  if (!entry.running) {
    entry.running = true;
    return release;
  }
  const acquired = await new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      const idx = entry!.waiters.indexOf(grant);
      if (idx >= 0) entry!.waiters.splice(idx, 1);
      resolve(false);
    };
    const grant = (): void => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (abortSignal?.aborted) {
        // Hand the slot straight to the next waiter without running a cancelled call.
        release();
        resolve(false);
        return;
      }
      resolve(true);
    };
    entry!.waiters.push(grant);
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
  });
  return acquired ? release : null;
}

function parseStrictIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isLoopbackOrPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return false;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Expands a textual IPv6 address (with optional `::` compression and optional
 * trailing dotted IPv4 quad) into its 8 16-bit groups, returning null when the
 * address is not valid IPv6. Used to decode WHATWG-URL normalized IPv4-mapped
 * addresses such as `::ffff:7f00:1` (from `[::ffff:127.0.0.1]`) (Astra R1 P1-5).
 */
function parseIpv6Groups(raw: string): number[] | null {
  let host = raw.trim().toLowerCase();
  if (!host || !host.includes(':')) return null;
  // Convert trailing dotted-decimal IPv4 (e.g. `::ffff:127.0.0.1`) to two 16-bit hex groups.
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseStrictIpv4(tail);
    if (!v4 || v4.length !== 4) return null;
    const [b0, b1, b2, b3] = v4;
    if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return null;
    const hi = ((b0 << 8) | b1).toString(16);
    const lo = ((b2 << 8) | b3).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Item 246 / Astra R1 P1-5: local / LAN self-hosted OpenAI-compatible STT
 * servers (e.g. Ollama, faster-whisper-server, Speaches, vLLM on a LAN box)
 * usually do not require a bearer token. Loopback, private RFC1918, CGNAT
 * (100.64/10), IPv6 loopback (`::1`), and IPv4-mapped IPv6 addresses resolving
 * to those ranges (including WHATWG URL hex form `::ffff:7f00:1`) are allowed
 * without a key; public addresses (including `[::ffff:8.8.8.8]`) always require
 * a non-empty apiKey.
 */
export function isLoopbackOrPrivateBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const rawHost = parsed.hostname.trim().toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    const ipv4 = parseStrictIpv4(host);
    if (ipv4) return isLoopbackOrPrivateIpv4(ipv4);
    const groups = parseIpv6Groups(host);
    if (groups) {
      // ::1 (IPv6 loopback)
      if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
      // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and WHATWG hex forms)
      if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
        const hi = groups[6]!;
        const lo = groups[7]!;
        const mappedV4: [number, number, number, number] = [
          (hi >> 8) & 0xff,
          hi & 0xff,
          (lo >> 8) & 0xff,
          lo & 0xff
        ];
        return isLoopbackOrPrivateIpv4(mappedV4);
      }
    }
    return false;
  } catch {
    return false;
  }
}

export type OpenAiResponseFormat = 'verbose_json' | 'json' | 'text';

const OPENAI_RESPONSE_FORMAT_CHAIN: readonly OpenAiResponseFormat[] = [
  'verbose_json',
  'json',
  'text'
];

const OPENAI_FORMAT_CACHE_LIMIT = 100;
const OPENAI_VALID_FORMATS: ReadonlySet<string> = new Set(OPENAI_RESPONSE_FORMAT_CHAIN);

interface OpenAiFormatCacheEntry {
  format: OpenAiResponseFormat;
  expiresAt: number;
}

class OpenAiFormatCacheStore {
  private readonly entries = new Map<string, OpenAiFormatCacheEntry>();
  private loaded = false;

  constructor(private readonly filePath: string | null) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const stat = fs.statSync(this.filePath);
      if (!stat.isFile() || stat.size > OPENAI_FORMAT_CACHE_MAX_BYTES) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const record = raw as { version?: unknown; entries?: unknown };
      if (record.version !== OPENAI_FORMAT_CACHE_VERSION || !Array.isArray(record.entries)) return;
      const now = Date.now();
      for (const item of record.entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as { keyDigest?: unknown; format?: unknown; expiresAt?: unknown };
        if (
          typeof entry.keyDigest !== 'string' ||
          !/^[0-9a-f]{64}$/.test(entry.keyDigest) ||
          typeof entry.format !== 'string' ||
          !OPENAI_VALID_FORMATS.has(entry.format) ||
          typeof entry.expiresAt !== 'number' ||
          !Number.isFinite(entry.expiresAt) ||
          entry.expiresAt <= now
        ) {
          continue;
        }
        if (this.entries.has(entry.keyDigest)) this.entries.delete(entry.keyDigest);
        this.entries.set(entry.keyDigest, {
          format: entry.format as OpenAiResponseFormat,
          expiresAt: entry.expiresAt
        });
      }
      this.trimToLimit();
    } catch {
      // Corrupt or unreadable cache file: discard silently and fall back to memory.
      this.entries.clear();
    }
  }

  private trimToLimit(): void {
    while (this.entries.size > OPENAI_FORMAT_CACHE_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const now = Date.now();
    for (const [digest, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(digest);
    }
    this.trimToLimit();
    const payload = JSON.stringify({
      version: OPENAI_FORMAT_CACHE_VERSION,
      entries: Array.from(this.entries.entries()).map(([keyDigest, entry]) => ({
        keyDigest,
        format: entry.format,
        expiresAt: entry.expiresAt
      }))
    });
    const dir = path.dirname(this.filePath);
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best effort cleanup
      }
    }
  }

  get(keyDigest: string): OpenAiResponseFormat | undefined {
    this.ensureLoaded();
    const hit = this.entries.get(keyDigest);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.entries.delete(keyDigest);
      this.persist();
      return undefined;
    }
    // Refresh recency for true LRU eviction.
    this.entries.delete(keyDigest);
    this.entries.set(keyDigest, hit);
    return hit.format;
  }

  set(keyDigest: string, format: OpenAiResponseFormat): void {
    this.ensureLoaded();
    if (this.entries.has(keyDigest)) this.entries.delete(keyDigest);
    this.entries.set(keyDigest, { format, expiresAt: Date.now() + OPENAI_FORMAT_CACHE_TTL_MS });
    this.trimToLimit();
    this.persist();
  }

  delete(keyDigest: string): void {
    this.ensureLoaded();
    if (!this.entries.delete(keyDigest)) return;
    this.persist();
  }

  clearMemoryOnly(): void {
    this.entries.clear();
    this.loaded = false;
  }
}

/**
 * Process-local and optionally disk-persisted LRU memory of accepted
 * `response_format` values. Stores ONLY SHA-256 digests + format + expiry —
 * never API keys, plaintext URLs, IPs, model names, or paths.
 */
const defaultOpenAiFormatCache = new OpenAiFormatCacheStore(null);
const openAiDiskFormatCaches = new Map<string, OpenAiFormatCacheStore>();

function getOpenAiFormatCache(cachePath: string | null): OpenAiFormatCacheStore {
  if (!cachePath) return defaultOpenAiFormatCache;
  const resolved = path.resolve(cachePath);
  let store = openAiDiskFormatCaches.get(resolved);
  if (!store) {
    store = new OpenAiFormatCacheStore(resolved);
    openAiDiskFormatCaches.set(resolved, store);
  }
  return store;
}

function openAiFormatCacheDigest(base: string, model: string, language: string): string {
  return crypto
    .createHash('sha256')
    .update(`${base}\u0000${model}\u0000${language}`, 'utf8')
    .digest('hex');
}

function resolveElectronUserDataDirFallback(): string | null {
  if (typeof process.versions?.electron !== 'string') return null;
  try {
    // Dynamically read Electron's userData path only inside an actual Electron runtime.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as {
      app?: { isReady?: () => boolean; getPath?: (name: string) => string };
    };
    const userData = electronMod?.app?.getPath?.('userData');
    return typeof userData === 'string' && userData.trim() ? userData.trim() : null;
  } catch {
    return null;
  }
}

/** Test helper: drops in-memory response_format caches without touching disk files. */
export function resetOpenAiResponseFormatCache(): void {
  defaultOpenAiFormatCache.clearMemoryOnly();
  for (const store of openAiDiskFormatCaches.values()) {
    store.clearMemoryOnly();
  }
  openAiDiskFormatCaches.clear();
}

/** Empty for unset or `auto`; otherwise the explicit language to forward. */
export function normalizeOpenAiLanguage(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '';
  return trimmed;
}

const OPENAI_FORMAT_CAPABILITY_ERROR =
  /\b(?:verbose[_\s-]?json|response[_\s-]?format)\b|\b(?:unsupported|invalid|unknown|unrecognized|not\s+implemented|not\s+supported)\s+(?:output\s+)?format\b|\b(?:output\s+)?format\b[^.\n]{0,40}\b(?:unsupported|invalid|unknown|unrecognized|not\s+implemented|not\s+supported)\b/i;

const OPENAI_INVALID_LANGUAGE_ERROR =
  /\b(?:invalid|unsupported|unrecognized|unknown|illegal|bad|malformed)\s+language(?:\s+(?:code|value|parameter|param|tag))?\b|\blanguage(?:\s+(?:code|value|parameter|param|tag))?\s+(?:is\s+)?(?:invalid|not\s+valid|not\s+supported|unsupported|unrecognized|unknown|must\s+be|should\s+be)\b|\blanguage\b[^.\n]{0,40}\b(?:invalid|not\s+valid|not\s+supported|unsupported|unrecognized|unknown|must\s+be|should\s+be)\b/i;

function extractStructuredOpenAiErrorInfo(body: string): {
  params: string[];
  messages: string[];
} | null {
  const trimmed = String(body ?? '').trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const params: string[] = [];
  const messages: string[] = [];
  const pushParam = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const normalized = value.trim().toLowerCase();
    if (normalized) params.push(normalized);
  };
  const pushMessage = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const normalized = value.trim();
    if (normalized) messages.push(normalized);
  };
  const inspectEntry = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const rec = entry as Record<string, unknown>;
    pushParam(rec.param);
    pushParam(rec.field);
    if (Array.isArray(rec.loc)) {
      for (const seg of rec.loc) {
        if (typeof seg === 'string') pushParam(seg);
      }
    }
    pushMessage(rec.message);
    pushMessage(rec.msg);
    pushMessage(rec.error);
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed) inspectEntry(item);
    return { params, messages };
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const root = parsed as Record<string, unknown>;
  inspectEntry(root);
  if (root.error && typeof root.error === 'object' && !Array.isArray(root.error)) {
    const errObj = root.error as Record<string, unknown>;
    inspectEntry(errObj);
    if (Array.isArray(errObj.details)) {
      for (const item of errObj.details) inspectEntry(item);
    }
  }
  if (Array.isArray(root.detail)) {
    for (const item of root.detail) inspectEntry(item);
  }
  if (Array.isArray(root.details)) {
    for (const item of root.details) inspectEntry(item);
  }
  if (Array.isArray(root.errors)) {
    for (const item of root.errors) inspectEntry(item);
  }
  return { params, messages };
}

function paramTargetsName(param: string, name: 'language' | 'response_format'): boolean {
  if (param === name) return true;
  if (name === 'language') {
    return param === 'lang' || param.endsWith('.language') || param.endsWith('[language]');
  }
  return param.endsWith('.response_format') || param.endsWith('[response_format]');
}

/**
 * 501 is always treated as a format-capability signal. 400/422 inspect
 * structured JSON `error.param` / `detail[].loc` first, immediately stop when
 * pointing at `language` (or another non-format parameter), and only downgrade
 * when there is explicit `response_format` / `verbose_json` / format capability
 * evidence. Auth, routing, quota, rate-limit and server failures never downgrade.
 */
export function shouldFallbackOpenAiResponseFormat(
  status: number,
  body: string,
  current: OpenAiResponseFormat
): boolean {
  if (current === 'text') return false;
  if (status === 501) return true;
  if (status !== 400 && status !== 422) return false;
  const structured = extractStructuredOpenAiErrorInfo(body);
  if (structured) {
    if (structured.params.some((p) => paramTargetsName(p, 'language'))) {
      return false;
    }
    if (structured.params.some((p) => paramTargetsName(p, 'response_format'))) {
      return true;
    }
    const combinedText = structured.messages.join('\n');
    if (combinedText && OPENAI_INVALID_LANGUAGE_ERROR.test(combinedText)) {
      return false;
    }
    if (combinedText && OPENAI_FORMAT_CAPABILITY_ERROR.test(combinedText)) {
      return true;
    }
    if (structured.params.length > 0) {
      return false;
    }
  }
  if (OPENAI_INVALID_LANGUAGE_ERROR.test(body)) return false;
  return OPENAI_FORMAT_CAPABILITY_ERROR.test(body);
}

function formatAttemptChain(attempts: ReadonlyArray<AsrAttemptDiagnostic>): string {
  return attempts
    .map((attempt) => {
      if (attempt.kind === 'redirect') return `${attempt.format}(redirect ${attempt.status ?? '?'})`;
      if (attempt.status !== undefined && attempt.kind === 'http-error') {
        return `${attempt.format}(${attempt.status})`;
      }
      return `${attempt.format}(${attempt.kind})`;
    })
    .join(' → ');
}

/** Redacts the API key and any `Bearer ...` token from error/diagnostic text (A13). */
export function redactApiSecrets(text: string, apiKey: string): string {
  let out = String(text ?? '');
  const key = (apiKey ?? '').trim();
  if (key) out = out.split(key).join('[redacted]');
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
}

export interface ParsedOpenAiTranscript {
  segments: TranscriptSegment[];
  /** True when the endpoint did not return usable per-segment timestamps. */
  timingUnknown: boolean;
  /** True when sequential timestamps were estimated from text length. */
  timingEstimated: boolean;
}

function estimateSpokenSeconds(text: string): number {
  const chars = Math.max(1, text.trim().length);
  return Math.max(1, Math.min(60, Math.round((chars / 5) * 10) / 10));
}

function parseExplicitTimeValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

/**
 * Distinguishes an omitted `start` (compatible sequential estimation) from an
 * explicitly supplied invalid timestamp. Malformed entries or non-array
 * `segments` never fall back to estimated text or fake silence.
 */
function findInvalidOpenAiTimestampError(record: Record<string, unknown>): string | null {
  const invalidMessage = 'ASR API 返回的分段时间戳无效';
  if ('segments' in record && record.segments !== undefined && record.segments !== null) {
    if (!Array.isArray(record.segments)) return invalidMessage;
    for (const entry of record.segments) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return invalidMessage;
      const seg = entry as Record<string, unknown>;
      const text = typeof seg.text === 'string' ? seg.text.trim() : '';
      let startValue: number | null = null;
      if ('start' in seg && seg.start !== undefined) {
        startValue = parseExplicitTimeValue(seg.start);
        if (startValue === null) return invalidMessage;
        if (startValue < 0 && !text) return invalidMessage;
      }
      if ('end' in seg && seg.end !== undefined && seg.end !== null) {
        const endValue = parseExplicitTimeValue(seg.end);
        if (endValue === null || endValue < 0) return invalidMessage;
        if (startValue !== null && endValue < startValue) return invalidMessage;
      }
    }
  }
  return null;
}

/**
 * Parses an OpenAI-compatible `/audio/transcriptions` response (A13).
 * Non-standard endpoints may omit `start`, return plain `text`, or return
 * segments out of order. Instead of stacking every missing start at `time: 0`
 * (pretending precise timestamps), missing values are filled sequentially and
 * flagged `timingUnknown` / `timingEstimated` for the caller.
 * Explicitly invalid timestamps are rejected (returns null) rather than estimated.
 */
export function parseOpenAiTranscriptionBody(body: unknown): ParsedOpenAiTranscript | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (findInvalidOpenAiTimestampError(body as Record<string, unknown>)) return null;
  const record = body as { text?: unknown; segments?: unknown };
  const rawSegments = Array.isArray(record.segments) ? record.segments : [];
  const parsed: Array<{ time: number | null; text: string }> = [];
  for (const entry of rawSegments) {
    if (!entry || typeof entry !== 'object') return null;
    const rec = entry as { start?: unknown; text?: unknown };
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (!text) continue;
    const hasStart = 'start' in rec && rec.start !== undefined;
    const start = hasStart ? parseExplicitTimeValue(rec.start) : null;
    if (hasStart && start === null) return null;
    parsed.push({ time: start, text });
  }
  if (parsed.length === 0) {
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    if (!text) return null;
    const lines = text
      .split(/\r?\n+/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length <= 1) {
      return {
        segments: ensureSegmentIds([{ time: 0, text, timeEstimated: true }], 'openai-api-plain'),
        timingUnknown: true,
        timingEstimated: false
      };
    }
    let cursor = 0;
    const segments: TranscriptSegment[] = [];
    for (const line of lines) {
      segments.push({
        time: Math.round(cursor * 100) / 100,
        text: line,
        timeEstimated: true
      });
      cursor += estimateSpokenSeconds(line);
    }
    return {
      segments: ensureSegmentIds(segments, 'openai-api-text'),
      timingUnknown: true,
      timingEstimated: true
    };
  }
  const hasMissing = parsed.some((entry) => entry.time === null);
  if (!hasMissing) {
    const sorted = parsed
      .map((entry, index) => ({ ...entry, index, time: entry.time as number }))
      .sort((a, b) => a.time - b.time || a.index - b.index);
    return {
      segments: ensureSegmentIds(
        sorted.map((entry) => ({ time: entry.time, text: entry.text })),
        'openai-api'
      ),
      timingUnknown: false,
      timingEstimated: false
    };
  }
  const segments: TranscriptSegment[] = [];
  let cursor = 0;
  for (const entry of parsed) {
    const time = entry.time ?? cursor;
    segments.push({
      time,
      text: entry.text,
      ...(entry.time === null ? { timeEstimated: true } : {})
    });
    cursor = Math.round((Math.max(cursor, time) + estimateSpokenSeconds(entry.text)) * 100) / 100;
  }
  return {
    segments: ensureSegmentIds(segments, 'openai-api'),
    timingUnknown: true,
    timingEstimated: true
  };
}

type OpenAiAttemptParse =
  { ok: true; parsed: ParsedOpenAiTranscript } | { ok: false; error: string };

function parseOpenAiResponseBody(
  format: OpenAiResponseFormat,
  raw: string,
  contentType: string | null
): OpenAiAttemptParse {
  const missingText = { ok: false, error: 'ASR API 没有返回转写文本' } as const;
  const trimmed = raw.trim();
  if (!trimmed) return missingText;

  // Some compatible endpoints send JSON with a text/plain content type.
  const expectsJson =
    format !== 'text' || /[/+]json(?:\s*;|$)/i.test(contentType ?? '') || /^[{[]/.test(trimmed);
  let body: unknown = { text: trimmed };
  if (expectsJson) {
    try {
      body = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'ASR API 返回的不是 JSON' };
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'error' in body) {
    return missingText;
  }

  const timestampError = findInvalidOpenAiTimestampError(body as Record<string, unknown>);
  if (timestampError) return { ok: false, error: timestampError };

  const parsed = parseOpenAiTranscriptionBody(body);
  if (parsed) return { ok: true, parsed };

  const record = body as Record<string, unknown>;
  const hasText = 'text' in record;
  const hasSegments = 'segments' in record;
  const explicitSilence =
    (hasText || hasSegments) &&
    (!hasText || (typeof record.text === 'string' && !record.text.trim())) &&
    (!hasSegments ||
      (hasText && record.segments === null) ||
      (Array.isArray(record.segments) &&
        record.segments.every(
          (entry) =>
            Boolean(entry) &&
            typeof entry === 'object' &&
            !Array.isArray(entry) &&
            typeof (entry as { text?: unknown }).text === 'string' &&
            !(entry as { text: string }).text.trim()
        )));
  return explicitSilence
    ? { ok: true, parsed: { segments: [], timingUnknown: true, timingEstimated: false } }
    : missingText;
}

export interface OpenAiApiTranscriberOptions {
  /** Optional app userData directory where `asr-format-cache.json` is persisted. */
  appDataDir?: string;
  /** Explicit cache file path (overrides `appDataDir` when provided). */
  cachePath?: string | null;
}

/**
 * OpenAI-compatible `/audio/transcriptions` provider. The endpoint config is
 * read lazily so settings changes apply without rebuilding the app graph.
 */
export class OpenAiApiTranscriber implements Transcriber {
  readonly name = 'openai-api';
  readonly kind = 'openai-api' as const;
  private readonly cachePath: string | null;

  constructor(
    private readonly getConfig: () => OpenAiEndpointConfig,
    private readonly getCustomTerms: () => string[] = () => [],
    options: OpenAiApiTranscriberOptions = {}
  ) {
    if (options.cachePath !== undefined) {
      this.cachePath = options.cachePath;
    } else if (typeof options.appDataDir === 'string' && options.appDataDir.trim()) {
      this.cachePath = path.join(options.appDataDir.trim(), OPENAI_FORMAT_CACHE_FILENAME);
    } else {
      this.cachePath = null;
    }
  }

  get detail(): string {
    try {
      const config = this.getConfig();
      return `openai-api · ${config.model || 'whisper-1'}`;
    } catch {
      return 'openai-api';
    }
  }

  async transcribe(wavPath: string, context?: TranscribeContext): Promise<TranscribeResult> {
    let detail = this.name;
    let chunkDurationSeconds: number | undefined;
    const attempts: AsrAttemptDiagnostic[] = [];
    const fail = (error: string, errorKind: AsrErrorKind, timedOut = false): AsrFailure => ({
      ok: false,
      error,
      errorKind,
      timedOut,
      engine: this.name,
      detail,
      ...(chunkDurationSeconds !== undefined ? { chunkDurationSeconds } : {}),
      ...(attempts.length > 0 ? { attempts: attempts.map((item) => ({ ...item })) } : {})
    });
    // Keep the legacy configuration-error shape for direct callers that
    // compare it by value. Adapters can still read the structured fields.
    const invalidConfig = (error: string): AsrFailure =>
      Object.defineProperties(
        { ok: false, error },
        {
          errorKind: { value: 'invalid-config' },
          engine: { value: this.name },
          detail: { value: detail },
          timedOut: { value: false }
        }
      );
    let config: OpenAiEndpointConfig;
    try {
      config = this.getConfig();
    } catch {
      return invalidConfig(OPENAI_ASR_MISSING_CONFIG);
    }
    const model = config.model.trim() || 'whisper-1';
    detail = `openai-api · ${model}`;
    const baseRaw = config.baseUrl.trim().replace(/\/+$/, '');
    if (!baseRaw) return invalidConfig(OPENAI_ASR_MISSING_CONFIG);
    const apiKey = config.apiKey.trim();
    let base: string;
    let queueKey: string;
    let allowKeyless = false;
    try {
      const parsed = new URL(baseRaw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return invalidConfig('OpenAI 兼容 ASR API 地址必须是 http/https');
      }
      allowKeyless = isLoopbackOrPrivateBaseUrl(baseRaw);
      base = parsed.toString().replace(/\/+$/, '');
      queueKey = normalizeOpenAiEndpointQueueKey(base);
    } catch {
      return invalidConfig('OpenAI 兼容 ASR API 地址无效');
    }
    if (!apiKey && !allowKeyless) return invalidConfig(OPENAI_ASR_MISSING_CONFIG);
    const timeoutSeconds = resolveOpenAiAsrTimeoutSeconds(config);
    const timeoutMs = timeoutSeconds * 1000;
    const externalSignal = context?.abortSignal;
    if (externalSignal?.aborted) {
      return fail('OpenAI 兼容 ASR 请求已取消', 'cancelled', false);
    }
    let wav: Buffer;
    try {
      wav = fs.readFileSync(wavPath);
    } catch (error) {
      return fail(
        `读取音频失败：${sanitizeAsrDiagnostic(error instanceof Error ? error.message : String(error), [wavPath])}`,
        'input-error'
      );
    }
    if (wav.length === 0) return fail('音频文件为空', 'input-error');
    const parsedDuration = wavDurationSeconds(wavPath);
    if (parsedDuration !== null && Number.isFinite(parsedDuration) && parsedDuration > 0) {
      chunkDurationSeconds = parsedDuration;
    }
    const durationLabel =
      chunkDurationSeconds !== undefined ? `${chunkDurationSeconds.toFixed(1)}s` : '未知';
    const formatMeta = (): string => {
      const chain = attempts.length > 0 ? `；已尝试 ${formatAttemptChain(attempts)}` : '';
      return `块时长 ${durationLabel}；超时上限 ${timeoutSeconds}s${chain}`;
    };

    let customTerms: string[] = [];
    try {
      customTerms = this.getCustomTerms().filter((term) => term.trim().length > 0);
    } catch {
      customTerms = [];
    }
    const prompt = buildWhisperPrompt(context?.course, [...(context?.terms ?? []), ...customTerms]);
    const language = normalizeOpenAiLanguage(config.language);
    const formatCache = getOpenAiFormatCache(this.cachePath);
    const cacheDigest = openAiFormatCacheDigest(base, model, language);

    // Queue wait time is excluded from the per-request timeout budget; each
    // normalized endpoint processes one chunk's full compatibility chain at a time.
    const releaseSlot = await acquireOpenAiEndpointSlot(queueKey, externalSignal);
    if (!releaseSlot) {
      return fail(`OpenAI 兼容 ASR 请求已取消（${formatMeta()}）`, 'cancelled', false);
    }
    try {
      const remembered = formatCache.get(cacheDigest);
      const startIndex = remembered ? OPENAI_RESPONSE_FORMAT_CHAIN.indexOf(remembered) : 0;
      let lastSafeExcerpt = '';

      for (
        let index = Math.max(0, startIndex);
        index < OPENAI_RESPONSE_FORMAT_CHAIN.length;
        index += 1
      ) {
        const format = OPENAI_RESPONSE_FORMAT_CHAIN[index];
        if (!format) break;
        if (externalSignal?.aborted) {
          return fail(`OpenAI 兼容 ASR 请求已取消（${formatMeta()}）`, 'cancelled', false);
        }
        const form = new FormData();
        form.append(
          'file',
          new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
          path.basename(wavPath) || 'audio.wav'
        );
        form.append('model', model);
        form.append('response_format', format);
        if (language) form.append('language', language);
        if (prompt.trim()) form.append('prompt', prompt);

        // Issue #31: give each response_format hop its own independent timeout
        // budget while honoring external cancellation immediately.
        const controller = new AbortController();
        let hopTimedOut = false;
        let externalAborted = false;
        const onExternalAbort = (): void => {
          externalAborted = true;
          controller.abort();
        };
        if (externalSignal) {
          if (externalSignal.aborted) {
            return fail(`OpenAI 兼容 ASR 请求已取消（${formatMeta()}）`, 'cancelled', false);
          }
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        const timer = setTimeout(() => {
          hopTimedOut = true;
          controller.abort();
        }, timeoutMs);
        const hopStartedAt = Date.now();
        try {
          // Astra R1 P0-4: disable automatic redirect following so a local
          // keyless server can never 307/308-redirect POST audio to an unvalidated
          // public origin without passing the API key / host boundary check.
          const response = await fetch(`${base}/audio/transcriptions`, {
            method: 'POST',
            ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
            body: form,
            redirect: 'manual',
            signal: controller.signal
          });
          if (response.status >= 300 && response.status < 400) {
            attempts.push({
              format,
              status: response.status,
              elapsedMs: Math.max(0, Date.now() - hopStartedAt),
              kind: 'redirect'
            });
            if (remembered) formatCache.delete(cacheDigest);
            return fail(
              `OpenAI 兼容 ASR 端点返回重定向（HTTP ${response.status}），为防音频或密钥外泄已拒绝自动跳转（${formatMeta()}）`,
              'http-error'
            );
          }
          const raw = await response.text();
          if (!response.ok) {
            const safeRaw = redactApiSecrets(raw, apiKey).slice(0, 300);
            if (safeRaw) lastSafeExcerpt = safeRaw;
            attempts.push({
              format,
              status: response.status,
              elapsedMs: Math.max(0, Date.now() - hopStartedAt),
              kind: 'http-error'
            });
            const nextFormat = OPENAI_RESPONSE_FORMAT_CHAIN[index + 1];
            if (nextFormat && shouldFallbackOpenAiResponseFormat(response.status, raw, format)) {
              continue;
            }
            if (remembered) formatCache.delete(cacheDigest);
            const httpErrorKind: AsrErrorKind =
              response.status >= 500 && response.status <= 599
                ? 'http-5xx'
                : response.status >= 400 && response.status <= 499
                  ? 'http-4xx'
                  : 'http-error';
            return fail(
              `ASR API 返回 HTTP ${response.status}${safeRaw ? `：${safeRaw}` : ''}（${formatMeta()}）`,
              httpErrorKind
            );
          }
          const parsedAttempt = parseOpenAiResponseBody(
            format,
            raw,
            response.headers.get('content-type')
          );
          if (!parsedAttempt.ok) {
            attempts.push({
              format,
              status: response.status,
              elapsedMs: Math.max(0, Date.now() - hopStartedAt),
              kind: 'invalid-output'
            });
            if (remembered) formatCache.delete(cacheDigest);
            return fail(`${parsedAttempt.error}（${formatMeta()}）`, 'invalid-output');
          }
          attempts.push({
            format,
            status: response.status,
            elapsedMs: Math.max(0, Date.now() - hopStartedAt),
            kind: 'ok'
          });
          if (format !== 'verbose_json') formatCache.set(cacheDigest, format);
          const parsedTranscript = parsedAttempt.parsed;
          const formatNote =
            format === 'verbose_json' ? '' : ` · response_format=${format}（兼容降级）`;
          const timingNote = parsedTranscript.timingUnknown
            ? parsedTranscript.timingEstimated
              ? ' · timingUnknown（时间戳按顺序估算）'
              : ' · timingUnknown'
            : '';
          const segments = parsedTranscript.segments.map(withCompatSegmentFlags);
          return {
            ok: true,
            segments,
            rawUnits: segments.map((segment) => ({
              start: segment.time,
              end: segment.time + 1,
              text: segment.text
            })),
            engine: this.name,
            detail: `${detail}${formatNote}${timingNote}`,
            ...(segments.length === 0 ? { silent: true } : {})
          };
        } catch (error) {
          const elapsedMs = Math.max(0, Date.now() - hopStartedAt);
          if (externalAborted || externalSignal?.aborted) {
            attempts.push({ format, elapsedMs, kind: 'cancelled' });
            return fail(`OpenAI 兼容 ASR 请求已取消（${formatMeta()}）`, 'cancelled', false);
          }
          const aborted =
            hopTimedOut ||
            controller.signal.aborted ||
            (error instanceof Error && error.name === 'AbortError');
          if (aborted) {
            attempts.push({ format, elapsedMs, kind: 'timeout' });
            const excerpt = lastSafeExcerpt ? `；末次端点响应：${lastSafeExcerpt}` : '';
            return fail(
              `OpenAI 兼容 ASR 请求超时（${timeoutSeconds}s；${formatMeta()}${excerpt}）`,
              'timeout',
              true
            );
          }
          attempts.push({ format, elapsedMs, kind: 'request-failed' });
          const safeMessage = redactApiSecrets(
            error instanceof Error ? error.message : String(error),
            apiKey
          ).slice(0, 300);
          return fail(
            `OpenAI 兼容 ASR 请求失败：${safeMessage}（${formatMeta()}）`,
            'request-failed',
            false
          );
        } finally {
          clearTimeout(timer);
          if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
      return fail(`ASR API 没有返回转写文本（${formatMeta()}）`, 'no-speech');
    } finally {
      releaseSlot();
    }
  }
}

export class UnavailableTranscriber implements Transcriber {
  readonly name = 'unavailable';
  readonly kind = 'unavailable' as const;
  readonly detail: string;

  constructor(private readonly reason: string) {
    this.detail = reason;
  }

  async transcribe(): Promise<TranscribeResult> {
    return {
      ok: false,
      error: this.reason,
      engine: this.name,
      detail: this.detail,
      errorKind: 'unavailable'
    };
  }
}

export type TranscriberPreference = 'whisper' | 'macos-speech' | 'openai-api' | 'auto';

export interface TranscriberConfig {
  transcriber?: string;
  whisperCliPath?: string;
  whisperModelPath?: string;
}

export interface TranscriberOptions {
  helperPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override for `os.release()` (tests / runtime diagnostics). */
  osRelease?: string;
  resourcesDir?: string;
  appDataDir?: string;
  config?: TranscriberConfig;
  modelDirs?: string[];
  extraCliPaths?: string[];
  /**
   * Dynamic settings accessor. Task locks and explicit environment
   * preferences take precedence over settings.asr.provider.
   */
  getSettings?: () => StudyDeskSettings;
}

export interface AsrEffectiveDiagnostic {
  provider: AsrProvider | 'auto';
  effectiveProvider: AsrProvider | null;
  state: 'configured' | 'unavailable';
  hint: string;
}

/**
 * Issue #23 read-only ASR diagnosis. It reuses the same active() provider
 * resolution as createTranscriber but never sends audio, probes a remote
 * endpoint or persists anything. OpenAI-compatible config is checked with the
 * same public-base/key rule as OpenAiApiTranscriber.transcribe.
 */
export function resolveAsrEffectiveDiagnostic(
  options: TranscriberOptions,
  targetProvider?: AsrProvider
): AsrEffectiveDiagnostic {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let requested: AsrProvider | 'auto';
  if (targetProvider) {
    requested = targetProvider;
  } else {
    const rawEnv =
      typeof env.STUDYDESK_TRANSCRIBER === 'string' ? env.STUDYDESK_TRANSCRIBER.trim() : '';
    const rawConfig =
      typeof options.config?.transcriber === 'string' ? options.config.transcriber.trim() : '';
    if (options.getSettings) {
      requested = resolveDispatchAsrProvider({
        settingsProvider: options.getSettings().asr.provider,
        envPreference: rawEnv || rawConfig
      });
    } else {
      const pref = parseAsrProviderPreference(rawEnv || rawConfig);
      requested = pref ?? 'local-whisper';
    }
  }
  if (requested === 'openai-api') {
    let valid = false;
    let hint = 'OpenAI 兼容 ASR 配置缺失：请设置有效的 API 地址、模型；公网地址还需要 API Key';
    try {
      const configOpenAi = options.getSettings?.().asr.openai;
      if (!configOpenAi?.baseUrl?.trim()) {
        hint = 'OpenAI 兼容 ASR 地址为空：请在设置 → 转写引擎中填写 http(s) 地址';
      } else if (!configOpenAi.model.trim()) {
        hint = 'OpenAI 兼容 ASR 模型为空（默认 whisper-1）';
      } else {
        let parsed: URL;
        try {
          parsed = new URL(configOpenAi.baseUrl.trim());
        } catch {
          hint = 'OpenAI 兼容 ASR 地址无效';
          parsed = null as unknown as URL;
        }
        if (parsed && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          hint = 'OpenAI 兼容 ASR 地址必须是 http/https';
        } else if (parsed) {
          const allowKeyless = isLoopbackOrPrivateBaseUrl(configOpenAi.baseUrl.trim());
          if (configOpenAi.apiKey.trim() || allowKeyless) {
            valid = true;
            hint = 'OpenAI 兼容 ASR 已配置；未探测远端连通性，转写时会发送音频';
          } else {
            hint = 'OpenAI 公网 ASR 需要 API Key（本机/私网地址可免 Key）';
          }
        }
      }
    } catch {
      hint = '读取 OpenAI 兼容 ASR 设置失败';
    }
    return {
      provider: requested,
      effectiveProvider: valid ? 'openai-api' : null,
      state: valid ? 'configured' : 'unavailable',
      hint
    };
  }
  const delegate =
    requested !== 'local-whisper' && requested !== 'macos-speech' && requested !== 'auto'
      ? createTranscriber(options)
      : targetProvider
        ? createTranscriber({ ...options, env: { ...env, STUDYDESK_TRANSCRIBER: requested } })
        : createTranscriber(options);
  const effective =
    delegate.kind === 'whisper'
      ? 'local-whisper'
      : delegate.kind === 'macos-speech'
        ? 'macos-speech'
        : delegate.kind === 'openai-api'
          ? 'openai-api'
          : null;
  const speechReady = isMacSpeechHelperAvailable(
    options.helperPath,
    platform,
    options.osRelease ?? os.release()
  );
  const requestedSpeech = requested === 'macos-speech';
  if (requestedSpeech && speechReady) {
    return {
      provider: requested,
      effectiveProvider: 'macos-speech',
      state: 'configured',
      hint: 'macOS Speech 已就绪；未探测远端连通性'
    };
  }
  if (effective === 'local-whisper') {
    return {
      provider: requested,
      effectiveProvider: 'local-whisper',
      state: 'configured',
      hint: `本机 Whisper 已就绪：${delegate.detail}`
    };
  }
  if (effective === 'macos-speech') {
    return {
      provider: requested,
      effectiveProvider: 'macos-speech',
      state: 'configured',
      hint: 'macOS Speech 已就绪'
    };
  }
  return {
    provider: requested,
    effectiveProvider: null,
    state: 'unavailable',
    hint: sanitizeUserErrorSummary(delegate.detail || '转写引擎不可用', 300)
  };
}

export function resolveEffectiveWhisperModelPath(options: {
  env?: NodeJS.ProcessEnv;
  config?: { whisperModelPath?: string };
  modelDirs?: string[];
}): string | null {
  const env = options.env ?? process.env;
  const config = options.config ?? {};
  return (
    [env.STUDYDESK_WHISPER_MODEL, config.whisperModelPath]
      .map((candidate) => candidate?.trim())
      .find((candidate) => candidate && whisperModelSize(candidate) !== null) ??
    findWhisperModel(options.modelDirs ?? [])
  );
}

/**
 * Cross-platform baseline is whisper.cpp. macOS SpeechAnalyzer is an optional
 * accelerator: off by default, enabled with STUDYDESK_TRANSCRIBER=macos-speech
 * (or config.transcriber), and one env change switches back to the baseline.
 */
export function createTranscriber(options: TranscriberOptions): Transcriber {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const config = options.config ?? {};

  const rawPreference = (env.STUDYDESK_TRANSCRIBER ?? config.transcriber ?? '')
    .trim()
    .toLowerCase();
  const envPreference = (env.STUDYDESK_TRANSCRIBER ?? '').trim().toLowerCase();
  const preference: TranscriberPreference =
    rawPreference === 'macos-speech' || rawPreference === 'speech'
      ? 'macos-speech'
      : rawPreference === 'auto'
        ? 'auto'
        : rawPreference === 'openai-api'
          ? 'openai-api'
          : 'whisper';

  const osRelease = options.osRelease ?? os.release();
  const language = (env.STUDYDESK_WHISPER_LANG ?? 'zh').trim() || 'zh';
  const locale = (env.STUDYDESK_SPEECH_LOCALE ?? 'zh-CN').trim() || 'zh-CN';
  const rawTerms = env.STUDYDESK_WHISPER_TERMS;
  const terms: string[] | undefined =
    rawTerms === undefined
      ? undefined
      : rawTerms
          .split(/[,，、]/)
          .map((term) => term.trim())
          .filter(Boolean);
  const promptEnabled = (env.STUDYDESK_WHISPER_PROMPT ?? '1').trim() !== '0';

  const customTerms = options.getSettings
    ? (): string[] => {
        try {
          return options.getSettings?.().asr.customTerms ?? [];
        } catch {
          return [];
        }
      }
    : undefined;
  const speech = new MacSpeechTranscriber(options.helperPath, locale, env);
  const getSettings = options.getSettings;
  const effectiveOpenAiAppDataDir =
    options.appDataDir?.trim() || resolveElectronUserDataDirFallback() || undefined;
  const openai = getSettings
    ? new OpenAiApiTranscriber(() => getSettings().asr.openai, customTerms, {
        appDataDir: effectiveOpenAiAppDataDir
      })
    : new UnavailableTranscriber(OPENAI_ASR_MISSING_CONFIG);

  // Re-probe local assets on selection so installing or replacing a model
  // takes effect in the running app. Only the selected engine scans its assets.
  const resolveWhisper = (speechReady: boolean, speechFailure?: string): Transcriber => {
    const cli = resolveMediaBinary('whisper-cli', {
      configuredPath: config.whisperCliPath,
      env,
      platform,
      resourcesDir: options.resourcesDir,
      appDataDir: options.appDataDir,
      extraCandidates: options.extraCliPaths ?? []
    });
    const model = resolveEffectiveWhisperModelPath({
      env,
      config,
      modelDirs: options.modelDirs
    });
    if (cli && model) {
      return new WhisperCliTranscriber(
        cli,
        model,
        language,
        { terms, promptEnabled, customTerms },
        env
      );
    }
    const missing: string[] = [];
    if (speechFailure) missing.push(speechFailure);
    if (!cli) missing.push(mediaBinaryMissingHint('whisper-cli', platform));
    if (!model) {
      missing.push(
        '未找到有效 whisper 模型（运行 npm run setup:whisper，或设置 STUDYDESK_WHISPER_MODEL）'
      );
    }
    if (speechReady) {
      missing.push('可切换到 macOS SpeechAnalyzer：STUDYDESK_TRANSCRIBER=macos-speech');
    }
    return new UnavailableTranscriber(`转写不可用：${missing.join('；')}`);
  };

  const defaultProvider = (): AsrProvider | 'auto' => {
    if (!envPreference && getSettings) {
      try {
        return getSettings().asr.provider;
      } catch {
        return 'local-whisper';
      }
    }
    return preference === 'whisper' ? 'local-whisper' : preference;
  };
  const active = (context?: TranscribeContext): Transcriber => {
    const provider = context?.provider ?? defaultProvider();
    if (provider === 'openai-api') return openai;

    const speechReady = isMacSpeechHelperAvailable(options.helperPath, platform, osRelease);
    if (provider === 'macos-speech') {
      if (speechReady) return speech;
      const reason = supportsMacOSNativeSpeech(platform, osRelease)
        ? 'macOS Speech 助手缺失或不可执行'
        : 'macOS Speech 需要 macOS 26 或更高版本（Darwin ≥ 25）';
      return resolveWhisper(false, reason);
    }
    const whisper = resolveWhisper(speechReady);
    return provider === 'auto' && whisper.kind === 'unavailable' && speechReady ? speech : whisper;
  };

  return {
    get name() {
      return active().name;
    },
    get kind() {
      return active().kind;
    },
    get detail() {
      return active().detail;
    },
    transcribe(wavPath, context) {
      return active(context).transcribe(wavPath, context);
    }
  };
}
