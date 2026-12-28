import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

export interface CommandRunOptions {
  timeoutMs: number;
  maxBuffer?: number;
  /** Optional cancellation signal: aborts the child (SIGTERM, then SIGKILL after 500ms). */
  signal?: AbortSignal;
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
    let settled = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | null = null;
    let child: ChildProcess | null = null;
    const cleanup = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      try {
        child?.kill('SIGTERM');
      } catch {
        // process already gone
      }
      killTimer = setTimeout(() => {
        try {
          child?.kill('SIGKILL');
        } catch {
          // process already gone
        }
      }, 500);
      killTimer.unref?.();
    };
    const executable =
      process.platform === 'win32' && /^(ffmpeg|ffprobe|yt-dlp)$/i.test(command)
        ? `${command}.exe`
        : command;
    child = execFile(
      executable,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!error) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        if (aborted || signal?.aborted) {
          reject(new CommandError(command, 'aborted', '任务已取消，子进程已终止'));
          return;
        }
        const errno = error as NodeJS.ErrnoException & { killed?: boolean };
        const stderrText = String(stderr ?? '');
        if (errno.code === 'ENOENT') {
          reject(
            new CommandError(command, 'not_found', `系统未找到 ${command}（未安装或不在 PATH 中）`)
          );
          return;
        }
        if (errno.killed) {
          reject(
            new CommandError(
              command,
              'timeout',
              `超过 ${Math.max(1, Math.round(options.timeoutMs / 1000))}s 硬超时被终止`
            )
          );
          return;
        }
        reject(
          new CommandError(
            command,
            'failed',
            tailText(stderrText.trim() || error.message, 500) || '命令以非零状态退出'
          )
        );
      }
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function commandFailureText(prefix: string, error: unknown): string {
  if (error instanceof CommandError) return `${prefix}：${error.detail}`;
  return `${prefix}：${error instanceof Error ? error.message : String(error)}`;
}
