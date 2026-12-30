import { spawn } from 'node:child_process';
import { resolveMediaBinary } from '../../main/pathEnv';
import { sanitizeUserErrorSummary } from '../../shared/sanitizeError';

export interface CommandRunOptions {
  timeoutMs: number;
  maxBuffer?: number;
  /** Optional cancellation signal: aborts the child (SIGTERM, then SIGKILL after 500ms). */
  signal?: AbortSignal;
  /** Optional extra environment overrides (merged with process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type CommandFailureKind = 'not_found' | 'timeout' | 'aborted' | 'failed';

export class CommandError extends Error {
  constructor(
    readonly command: string,
    readonly kind: CommandFailureKind,
    readonly detail: string
  ) {
    super(`${command} ${kind}: ${detail}`);
    this.name = 'CommandError';
  }
}

export function tailText(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `…${cleaned.slice(cleaned.length - maxLength)}`;
}

/**
 * Runs an external media command with a hard timeout. Never uses a shell, so
 * file paths and URLs are passed as literal argv entries.
 */
export function runCommand(
  command: string,
  args: string[],
  options: CommandRunOptions
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted) {
      reject(new CommandError(command, 'aborted', '任务已取消，未启动子进程'));
      return;
    }
    // Issue #23: ffmpeg/ffprobe execution must use the same resolved binary
    // that the preflight checked (resources/bin, app-data tools, explicit env).
    const executable = executableForCommand(command);
    const child = spawn(executable, args, {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.env ? { env: { ...process.env, ...options.env } } : {})
    });
    const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let failure: CommandFailureKind | null = null;
    let detail = '';
    let killTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const kill = (sig: NodeJS.Signals): void => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        /* Already exited. */
      }
    };
    const stop = (kind: CommandFailureKind, message: string): void => {
      if (failure || settled) return;
      failure = kind;
      detail = message;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 500);
      killTimer.unref?.();
    };
    const onAbort = (): void => stop('aborted', '任务已取消，子进程已终止');
    const timeout = setTimeout(
      () =>
        stop('timeout', `超过 ${Math.max(1, Math.round(options.timeoutMs / 1000))}s 硬超时被终止`),
      options.timeoutMs
    );
    const append = (target: Buffer[], chunk: Buffer, isStdout: boolean): void => {
      if (isStdout) stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if ((isStdout ? stdoutBytes : stderrBytes) > maxBuffer) {
        stop('failed', '命令输出超过缓冲区上限');
      } else target.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => append(stdout, chunk, true));
    child.stderr.on('data', (chunk: Buffer) => append(stderr, chunk, false));
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure = error.code === 'ENOENT' ? 'not_found' : 'failed';
      detail =
        error.code === 'ENOENT' ? `系统未找到 ${command}（未安装或不在 PATH 中）` : error.message;
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (failure) reject(new CommandError(command, failure, detail));
      else if (code !== 0)
        reject(new CommandError(command, 'failed', tailText(err.trim() || `退出码 ${code}`, 500)));
      else resolve({ stdout: out, stderr: err });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function executableForCommand(command: string): string {
  const WINDOWS_COMMAND_EXE = /^(ffmpeg|ffprobe|yt-dlp)$/i;
  const windows = process.platform === 'win32';
  if (/^ffmpeg$/i.test(command)) {
    return resolveMediaBinary('ffmpeg') ?? (windows ? 'ffmpeg.exe' : 'ffmpeg');
  }
  if (/^ffprobe$/i.test(command)) {
    return resolveMediaBinary('ffprobe') ?? (windows ? 'ffprobe.exe' : 'ffprobe');
  }
  return windows && WINDOWS_COMMAND_EXE.test(command) ? `${command}.exe` : command;
}

export function commandFailureText(prefix: string, error: unknown): string {
  if (error instanceof CommandError) return `${prefix}：${error.detail}`;
  return `${prefix}：${error instanceof Error ? error.message : String(error)}`;
}

export interface MediaProbeState {
  state: 'ready' | 'missing' | 'error';
  /** Executable actually probed, null when resolution failed before spawn. */
  executable: string | null;
  detail?: string;
}

export interface MediaProbeOptions {
  resolve?: (name: 'ffmpeg' | 'ffprobe') => string | null;
  run?: typeof runCommand;
}

/**
 * Issue #23 fix #1: one shared ready/missing/error probe for ffmpeg/ffprobe.
 * Resolution failures are "missing"; spawn, timeout, permission and non-zero
 * exits are "error" and are never silently treated as installed.
 */
export async function probeMediaBinary(
  name: 'ffmpeg' | 'ffprobe',
  options: MediaProbeOptions = {}
): Promise<MediaProbeState> {
  const executable = (options.resolve ?? resolveMediaBinary)(name);
  if (!executable) return { state: 'missing', executable: null };
  const run = options.run ?? runCommand;
  try {
    await run(executable, ['-version'], { timeoutMs: 3000 });
    return { state: 'ready', executable };
  } catch (error) {
    const rawDetail =
      error instanceof CommandError
        ? error.detail
        : error instanceof Error
          ? error.message
          : String(error);
    // Probe details surface in /api/app/status hints; never ship raw stderr
    // (it can contain absolute paths, credentials or partial request data).
    const detail = sanitizeUserErrorSummary(rawDetail, 240);
    if (error instanceof CommandError && error.kind === 'not_found') {
      return { state: 'missing', executable, detail };
    }
    return { state: 'error', executable, detail };
  }
}
