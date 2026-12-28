import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const OCR_ADVISORY =
  'OCR 仅作辅助，公式、坐标、图示与选项字母仍须回原图核对；OCR 为空不代表画面无知识。';

/** Legacy clamp default (kept for backwards compatibility with callers/tests). */
export const DEFAULT_OCR_TIMEOUT_MS = 20_000;
/**
 * Cold-start first OCR invocation: the macOS Vision model can take >20s to
 * warm up on the first frame, so the first successful run gets 60s.
 */
export const OCR_COLD_START_TIMEOUT_MS = 60_000;
/** Once the helper has succeeded once, a warm invocation only needs 30s. */
export const OCR_WARM_TIMEOUT_MS = 30_000;
export const MIN_OCR_TIMEOUT_MS = 1_000;
export const MAX_OCR_TIMEOUT_MS = 60_000;
export const MAX_OCR_STDOUT_BYTES = 2 * 1024 * 1024;
export const OCR_KILL_GRACE_MS = 1_500;

const ENGINE_NONE = 'none';
const ENGINE_MACOS_VISION = 'macos-vision';
const ENGINE_CUSTOM_CLI = 'custom-cli';
const MAX_OCR_STDERR_CHARS = 64 * 1024;
const WINDOWS_REASON =
  'Windows 首版暂未内置本机 OCR，可通过 STUDYDESK_OCR_BIN 配置外部 OCR 工具，或交由 Agent 直接看图核证';
const LINUX_REASON =
  'Linux 暂未内置本机 OCR，可通过 STUDYDESK_OCR_BIN 配置 tesseract 等外部 OCR 工具，或交由 Agent 直接看图核证';
// spawn() with shell quoting handles .cmd/.bat; other extensions are rejected.
const WINDOWS_OCR_EXTENSIONS = new Set(['.exe', '.cmd', '.bat', '.com']);

function builtinOcrUnavailableReason(platform: NodeJS.Platform): string {
  return platform === 'win32' ? WINDOWS_REASON : LINUX_REASON;
}

function windowsExternalOcrExtensionError(platform: NodeJS.Platform, value: string): string | null {
  if (platform !== 'win32') return null;
  const extension = path.extname(value).toLowerCase();
  if (!WINDOWS_OCR_EXTENSIONS.has(extension)) {
    return `Windows 外部 OCR 仅支持 ${[...WINDOWS_OCR_EXTENSIONS].join(' / ')} 可执行文件：${value}`;
  }
  return null;
}

export interface OcrLine {
  text: string;
  confidence: number;
  box: [number, number, number, number];
}

export interface OcrFrameResult {
  configured: boolean;
  ok: boolean;
  provider: 'local' | 'none';
  engine: string;
  model: string | null;
  text: string;
  lines: OcrLine[];
  size: { width: number; height: number } | null;
  elapsed_ms: number;
  advisory: string;
  reason?: string;
}

export interface LocalOcrStatus {
  available: boolean;
  configured: boolean;
  provider: 'local' | 'none';
  engine: string;
  binaryPath: string | null;
  reason?: string;
}

export interface LocalOcrRecognizeOptions {
  fast?: boolean;
  langs?: string[];
  timeoutMs?: number;
}

export interface LocalOcrProvider {
  status(): LocalOcrStatus;
  recognizeFile(imagePath: string, opts?: LocalOcrRecognizeOptions): Promise<OcrFrameResult>;
}

export interface LocalOcrProviderOptions {
  /** Repo/app payload root; `resources/ocr-macos` is resolved relative to it. */
  appRoot?: string;
  /** Electron `process.resourcesPath`, used for packaged candidates. */
  resourcesPath?: string;
  /** Explicit helper path; wins over `STUDYDESK_OCR_BIN` and candidates. */
  binaryPath?: string;
  /** Environment source for `STUDYDESK_OCR_BIN` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Platform override for deterministic tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Optional override for the first-run cold-start timeout (default 60s, clamped to [1s, 60s]). */
  coldStartTimeoutMs?: number;
  /** Optional override for the warm-run timeout (default 30s, clamped to [1s, 60s]). */
  warmTimeoutMs?: number;
}

interface ResolvedBinary {
  configured: boolean;
  binaryPath: string | null;
  engine: string;
  reason?: string;
}

interface ParsedOcrPayload {
  ok: boolean;
  error?: string;
  engine?: string;
  model: string | null;
  text: string;
  lines: OcrLine[];
  size: { width: number; height: number } | null;
  elapsed_ms?: number;
}

type ParseOutcome = { parsed: true; payload: ParsedOcrPayload } | { parsed: false; reason: string };

export function clampOcrTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_OCR_TIMEOUT_MS;
  return Math.min(MAX_OCR_TIMEOUT_MS, Math.max(MIN_OCR_TIMEOUT_MS, Math.floor(value)));
}

/**
 * Effective timeout for one OCR call: an explicit finite value is clamped to
 * [1s, 60s]; otherwise cold-start runs get 60s and warm runs get 30s.
 */
export function resolveOcrTimeoutMs(
  value: number | undefined,
  options: { warmed?: boolean } = {}
): number {
  if (typeof value === 'number' && Number.isFinite(value)) return clampOcrTimeoutMs(value);
  return options.warmed === true ? OCR_WARM_TIMEOUT_MS : OCR_COLD_START_TIMEOUT_MS;
}

function clampDefaultTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_OCR_TIMEOUT_MS, Math.max(MIN_OCR_TIMEOUT_MS, Math.floor(value)));
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function engineForBinary(binaryPath: string): string {
  const name = path.basename(binaryPath);
  if (name === 'ocr-macos' || name === 'ocr-macos.exe') return ENGINE_MACOS_VISION;
  return ENGINE_CUSTOM_CLI;
}

function runtimeResourcesPath(): string | undefined {
  const processWithResources = process as NodeJS.Process & { resourcesPath?: unknown };
  const value = processWithResources.resourcesPath;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function candidateBinaryPaths(
  appRoot: string,
  resourcesPath: string | undefined,
  platform: NodeJS.Platform
): string[] {
  const binaryName = platform === 'win32' ? 'ocr-macos.exe' : 'ocr-macos';
  const candidates = [path.join(appRoot, 'resources', binaryName)];
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, binaryName),
      path.join(resourcesPath, 'resources', binaryName),
      path.join(resourcesPath, 'app', 'resources', binaryName)
    );
  }
  return [...new Set(candidates)];
}

function resolveBinary(options: LocalOcrProviderOptions): ResolvedBinary {
  const platform = options.platform ?? process.platform;
  const explicit = options.binaryPath?.trim();
  if (explicit) {
    if (platform !== 'darwin' && path.basename(explicit).toLowerCase() === 'ocr-macos')
      return {
        configured: false,
        binaryPath: null,
        engine: ENGINE_NONE,
        reason: builtinOcrUnavailableReason(platform)
      };
    const extensionError = windowsExternalOcrExtensionError(platform, explicit);
    if (extensionError)
      return { configured: false, binaryPath: null, engine: ENGINE_NONE, reason: extensionError };
    if (isExecutableFile(explicit, platform)) {
      const binaryPath = path.resolve(explicit);
      return { configured: true, binaryPath, engine: engineForBinary(binaryPath) };
    }
    return {
      configured: false,
      binaryPath: null,
      engine: ENGINE_NONE,
      reason: `指定的本地 OCR 可执行文件不存在或不可执行：${explicit}`
    };
  }

  const env = options.env ?? process.env;
  const fromEnv = env.STUDYDESK_OCR_BIN?.trim();
  if (fromEnv) {
    if (platform !== 'darwin' && path.basename(fromEnv).toLowerCase() === 'ocr-macos')
      return {
        configured: false,
        binaryPath: null,
        engine: ENGINE_NONE,
        reason: builtinOcrUnavailableReason(platform)
      };
    const extensionError = windowsExternalOcrExtensionError(platform, fromEnv);
    if (extensionError)
      return { configured: false, binaryPath: null, engine: ENGINE_NONE, reason: extensionError };
    if (isExecutableFile(fromEnv, platform)) {
      const binaryPath = path.resolve(fromEnv);
      return { configured: true, binaryPath, engine: engineForBinary(binaryPath) };
    }
    return {
      configured: false,
      binaryPath: null,
      engine: ENGINE_NONE,
      reason: `STUDYDESK_OCR_BIN 指向的本地 OCR 可执行文件不存在或不可执行：${fromEnv}`
    };
  }

  if (platform !== 'darwin')
    return {
      configured: false,
      binaryPath: null,
      engine: ENGINE_NONE,
      reason: builtinOcrUnavailableReason(platform)
    };
  const appRoot = path.resolve(options.appRoot ?? process.cwd());
  const resourcesPath = options.resourcesPath ?? runtimeResourcesPath();
  for (const candidate of candidateBinaryPaths(appRoot, resourcesPath, platform)) {
    if (isExecutableFile(candidate, platform)) {
      const binaryPath = path.resolve(candidate);
      return { configured: true, binaryPath, engine: engineForBinary(binaryPath) };
    }
  }

  const platformHint =
    platform === 'darwin'
      ? '请运行 scripts/build-ocr-helper.mjs 生成 resources/ocr-macos，或设置 STUDYDESK_OCR_BIN。'
      : `当前平台（${platform}）没有内置本地 OCR 可执行文件，可设置 STUDYDESK_OCR_BIN 指向兼容 CLI。`;
  return {
    configured: false,
    binaryPath: null,
    engine: ENGINE_NONE,
    reason: `未找到本地 OCR 可执行文件；${platformHint}`
  };
}

function unconfiguredResult(reason: string): OcrFrameResult {
  return {
    configured: false,
    ok: false,
    provider: 'none',
    engine: ENGINE_NONE,
    model: null,
    text: '',
    lines: [],
    size: null,
    elapsed_ms: 0,
    advisory: OCR_ADVISORY,
    reason
  };
}

function failureResult(
  engine: string,
  reason: string,
  extra: Partial<Pick<OcrFrameResult, 'model' | 'size' | 'elapsed_ms'>> = {}
): OcrFrameResult {
  return {
    configured: true,
    ok: false,
    provider: 'local',
    engine,
    model: extra.model ?? null,
    text: '',
    lines: [],
    size: extra.size ?? null,
    elapsed_ms: extra.elapsed_ms ?? 0,
    advisory: OCR_ADVISORY,
    reason
  };
}

function validateImagePath(imagePath: string): string | null {
  if (typeof imagePath !== 'string' || imagePath.trim() === '') return 'OCR 图片路径为空。';
  try {
    const stat = fs.statSync(imagePath);
    if (!stat.isFile()) return `OCR 图片路径不是常规文件：${imagePath}`;
  } catch {
    return `OCR 图片不存在或无法访问：${imagePath}`;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function sanitizeLines(value: unknown): OcrLine[] {
  if (!Array.isArray(value)) return [];
  const lines: OcrLine[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.text !== 'string') continue;
    const confidence = finiteNumber(entry.confidence);
    if (confidence === null) continue;
    const box = entry.box;
    if (!Array.isArray(box) || box.length !== 4) continue;
    const x = finiteNumber(box[0]);
    const y = finiteNumber(box[1]);
    const width = finiteNumber(box[2]);
    const height = finiteNumber(box[3]);
    if (x === null || y === null || width === null || height === null) continue;
    lines.push({
      text: entry.text,
      confidence: clamp01(confidence),
      box: [clamp01(x), clamp01(y), clamp01(width), clamp01(height)]
    });
  }
  return lines;
}

/** Returns the first balanced `{...}` object found in `raw`, if any. */
function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, index + 1);
    }
  }
  return null;
}

function parseOcrStdout(rawStdout: string): ParseOutcome {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { parsed: false, reason: '本地 OCR 未输出任何内容。' };
  const start = trimmed.indexOf('{');
  if (start < 0) return { parsed: false, reason: '本地 OCR 输出中没有 JSON 对象。' };

  const fromBrace = trimmed.slice(start);
  let jsonText: string | null = null;
  try {
    JSON.parse(fromBrace);
    jsonText = fromBrace;
  } catch {
    jsonText = extractJsonObject(fromBrace);
  }
  if (!jsonText) return { parsed: false, reason: '本地 OCR 输出的 JSON 不完整。' };

  let rawValue: unknown;
  try {
    rawValue = JSON.parse(jsonText);
  } catch {
    return { parsed: false, reason: '本地 OCR 输出不是合法 JSON。' };
  }
  if (!isRecord(rawValue)) return { parsed: false, reason: '本地 OCR 输出 JSON 不是对象。' };
  if (typeof rawValue.ok !== 'boolean') {
    return { parsed: false, reason: '本地 OCR 输出缺少布尔 ok 字段。' };
  }

  const lines = sanitizeLines(rawValue.lines);
  const text =
    typeof rawValue.text === 'string' ? rawValue.text : lines.map((line) => line.text).join('\n');
  const width = finiteNumber(rawValue.width);
  const height = finiteNumber(rawValue.height);
  const size =
    width !== null && height !== null && width > 0 && height > 0 ? { width, height } : null;
  const elapsed = finiteNumber(rawValue.elapsed_ms);

  return {
    parsed: true,
    payload: {
      ok: rawValue.ok,
      error: typeof rawValue.error === 'string' ? rawValue.error : undefined,
      engine:
        typeof rawValue.engine === 'string' && rawValue.engine.trim() !== ''
          ? rawValue.engine.trim()
          : undefined,
      model: typeof rawValue.model === 'string' ? rawValue.model : null,
      text,
      lines,
      size,
      elapsed_ms: elapsed !== null && elapsed >= 0 ? elapsed : undefined
    }
  };
}

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return '';
  return line.length > 240 ? `${line.slice(0, 240)}…` : line;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildOcrArgs(imagePath: string, opts: LocalOcrRecognizeOptions): string[] {
  const args = [imagePath];
  if (opts.fast) args.push('--fast');
  const langs = (opts.langs ?? [])
    .map((lang) => (typeof lang === 'string' ? lang.trim() : ''))
    .filter((lang) => lang.length > 0);
  if (langs.length > 0) args.push('--langs', langs.join(','));
  return args;
}

interface ProcessOutcomeInput {
  rawStdout: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  engine: string;
  startedAt: number;
}

function interpretProcessOutput(input: ProcessOutcomeInput): OcrFrameResult {
  const wallElapsed = Math.max(0, Date.now() - input.startedAt);
  const outcome = parseOcrStdout(input.rawStdout);

  if (!outcome.parsed) {
    const exitDetail =
      input.code === 0
        ? ''
        : `（退出码 ${input.code ?? 'null'}${input.signal ? `，信号 ${input.signal}` : ''}）`;
    const stderrDetail = firstLine(input.stderr);
    const reason = `${outcome.reason}${exitDetail}${stderrDetail ? `：${stderrDetail}` : ''}`;
    return failureResult(input.engine, reason, { elapsed_ms: wallElapsed });
  }

  const payload = outcome.payload;
  const elapsed = payload.elapsed_ms !== undefined ? Math.round(payload.elapsed_ms) : wallElapsed;

  if (!payload.ok) {
    const reason = payload.error?.trim() ? payload.error.trim() : '本地 OCR 返回失败。';
    return failureResult(input.engine, reason, {
      model: payload.model,
      size: payload.size,
      elapsed_ms: elapsed
    });
  }

  if (input.code !== 0) {
    const exitDetail = `（退出码 ${input.code ?? 'null'}${input.signal ? `，信号 ${input.signal}` : ''}）`;
    return failureResult(input.engine, `本地 OCR 进程异常退出${exitDetail}`, {
      model: payload.model,
      size: payload.size,
      elapsed_ms: elapsed
    });
  }

  return {
    configured: true,
    ok: true,
    provider: 'local',
    engine: payload.engine ?? input.engine,
    model: payload.model,
    text: payload.text,
    lines: payload.lines,
    size: payload.size,
    elapsed_ms: elapsed,
    advisory: OCR_ADVISORY
  };
}

function runOcrProcess(
  binaryPath: string,
  engine: string,
  imagePath: string,
  opts: LocalOcrRecognizeOptions,
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
  defaultTimeoutMs: number,
  coldStart: boolean
): Promise<OcrFrameResult> {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
      ? clampOcrTimeoutMs(opts.timeoutMs)
      : defaultTimeoutMs;
  const timeoutReason = `OCR 超时（超过 ${timeoutMs}ms 未返回结果，已终止本地 OCR 进程${
    coldStart ? '；首次冷启动上限 60s，成功暖机后为 30s' : ''
  }）。`;
  const args = buildOcrArgs(imagePath, opts);
  const startedAt = Date.now();

  return new Promise<OcrFrameResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutOverflow = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let timeoutTimer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let finalizeTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (finalizeTimer) {
        clearTimeout(finalizeTimer);
        finalizeTimer = null;
      }
    };

    const finish = (result: OcrFrameResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    let child: ChildProcess;
    try {
      const isCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
      if (isCmd && [binaryPath, ...args].some((value) => /["%！!&|<>^\r\n]/.test(value))) {
        throw new Error('批处理 OCR 的路径和参数不能包含命令行特殊字符。');
      }
      const command = isCmd ? (env?.ComSpec ?? process.env.ComSpec ?? 'cmd.exe') : binaryPath;
      const commandArgs = isCmd
        ? ['/d', '/s', '/c', `"${[binaryPath, ...args].map((value) => `"${value}"`).join(' ')}"`]
        : args;
      child = spawn(command, commandArgs, {
        ...(isCmd ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(env ? { env } : {})
      });
    } catch (error) {
      finish(
        failureResult(engine, `无法启动本地 OCR 进程：${errorMessage(error)}`, {
          elapsed_ms: Date.now() - startedAt
        })
      );
      return;
    }

    const terminate = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // already gone
          }
          killTimer = null;
        }, OCR_KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
      finalizeTimer = setTimeout(() => {
        finish(failureResult(engine, timeoutReason, { elapsed_ms: Date.now() - startedAt }));
      }, OCR_KILL_GRACE_MS + 500);
      finalizeTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (stdoutBytes + buffer.length > MAX_OCR_STDOUT_BYTES) {
        stdoutOverflow = true;
        const remaining = MAX_OCR_STDOUT_BYTES - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(buffer.subarray(0, remaining));
          stdoutBytes = MAX_OCR_STDOUT_BYTES;
        }
        terminate();
        return;
      }
      stdoutChunks.push(buffer);
      stdoutBytes += buffer.length;
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_OCR_STDERR_CHARS) return;
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length > MAX_OCR_STDERR_CHARS) stderr = stderr.slice(0, MAX_OCR_STDERR_CHARS);
    });

    child.on('error', (error) => {
      if (timedOut) {
        finish(failureResult(engine, timeoutReason, { elapsed_ms: Date.now() - startedAt }));
        return;
      }
      finish(
        failureResult(engine, `无法启动本地 OCR 进程：${error.message}`, {
          elapsed_ms: Date.now() - startedAt
        })
      );
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      const elapsed = Math.max(0, Date.now() - startedAt);
      if (timedOut) {
        finish(failureResult(engine, timeoutReason, { elapsed_ms: elapsed }));
        return;
      }
      if (stdoutOverflow) {
        finish(
          failureResult(
            engine,
            `本地 OCR 输出超过 ${Math.round(MAX_OCR_STDOUT_BYTES / (1024 * 1024))} MiB 上限，已终止进程。`,
            { elapsed_ms: elapsed }
          )
        );
        return;
      }
      finish(
        interpretProcessOutput({
          rawStdout: Buffer.concat(stdoutChunks).toString('utf8'),
          code,
          signal,
          stderr,
          engine,
          startedAt
        })
      );
    });
  });
}

export function createLocalOcrProvider(options: LocalOcrProviderOptions = {}): LocalOcrProvider {
  const env = options.env;
  // Capture the payload root once so a changing process.cwd() can never make
  // the verified binary probe flip between local and none across calls.
  const stableOptions: LocalOcrProviderOptions = {
    ...options,
    appRoot: path.resolve(options.appRoot ?? process.cwd())
  };
  let cachedBinary: ResolvedBinary | null = null;
  let warmedUp = false;
  const coldStartTimeoutMs = clampDefaultTimeoutMs(
    options.coldStartTimeoutMs,
    OCR_COLD_START_TIMEOUT_MS
  );
  const warmTimeoutMs = clampDefaultTimeoutMs(options.warmTimeoutMs, OCR_WARM_TIMEOUT_MS);
  let queueTail: Promise<void> = Promise.resolve();

  const binary = (): ResolvedBinary => {
    if (!cachedBinary) cachedBinary = resolveBinary(stableOptions);
    return cachedBinary;
  };

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queueTail.then(task, task);
    queueTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const status = (): LocalOcrStatus => {
    const resolved = binary();
    if (!resolved.configured || !resolved.binaryPath) {
      return {
        available: false,
        configured: false,
        provider: 'none',
        engine: ENGINE_NONE,
        binaryPath: null,
        reason: resolved.reason ?? '本地 OCR 不可用。'
      };
    }
    return {
      available: true,
      configured: true,
      provider: 'local',
      engine: resolved.engine,
      binaryPath: resolved.binaryPath
    };
  };

  const recognizeFile = (
    imagePath: string,
    opts: LocalOcrRecognizeOptions = {}
  ): Promise<OcrFrameResult> =>
    enqueue(async (): Promise<OcrFrameResult> => {
      const resolved = binary();
      if (!resolved.configured || !resolved.binaryPath) {
        return unconfiguredResult(resolved.reason ?? '本地 OCR 不可用。');
      }
      const imageError = validateImagePath(imagePath);
      if (imageError) return failureResult(resolved.engine, imageError);
      const result = await runOcrProcess(
        resolved.binaryPath,
        resolved.engine,
        path.resolve(imagePath),
        opts,
        env,
        stableOptions.platform ?? process.platform,
        warmedUp ? warmTimeoutMs : coldStartTimeoutMs,
        !warmedUp
      );
      if (result.ok) warmedUp = true;
      return result;
    }).catch((error: unknown) => unconfiguredResult(`本地 OCR 执行失败：${errorMessage(error)}`));

  return { status, recognizeFile };
}
