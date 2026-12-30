import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface CommandRunOptions {
  timeoutMs: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type CommandFailureKind = 'not_found' | 'timeout' | 'failed';

export const DEFAULT_TOOL_CONCURRENCY = 2;

interface ToolBudgetWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

let activeTools = 0;
let toolLimit = DEFAULT_TOOL_CONCURRENCY;
const toolWaiters: ToolBudgetWaiter[] = [];

/** Test/diagnostic hooks for the unified external-tool budget (P1-08). */
export function commandBudgetStats(): {
  active: number;
  pending: number;
  limit: number;
} {
  return { active: activeTools, pending: toolWaiters.length, limit: toolLimit };
}

export function setCommandBudgetLimit(limit: number): void {
  toolLimit = Math.max(1, Math.floor(limit));
  drainToolWaiters();
}

function drainToolWaiters(): void {
  while (activeTools < toolLimit && toolWaiters.length > 0) {
    const waiter = toolWaiters.shift()!;
    if (waiter.signal?.aborted) {
      if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new CommandError('tool', 'timeout', '外部工具排队任务已取消'));
      continue;
    }
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    activeTools += 1;
    waiter.resolve();
  }
}

function acquireToolSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new CommandError('tool', 'timeout', '外部工具排队任务已取消'));
  }
  if (activeTools < toolLimit) {
    activeTools += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: ToolBudgetWaiter = { resolve, reject, signal };
    if (signal) {
      waiter.onAbort = () => {
        const index = toolWaiters.indexOf(waiter);
        if (index >= 0) {
          toolWaiters.splice(index, 1);
          reject(new CommandError('tool', 'timeout', '外部工具排队任务已取消'));
        }
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    toolWaiters.push(waiter);
  });
}

function releaseToolSlot(): void {
  activeTools = Math.max(0, activeTools - 1);
  drainToolWaiters();
}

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

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function tailText(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `…${cleaned.slice(cleaned.length - maxLength)}`;
}

const EXTRA_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/snap/bin',
  '/usr/local/sbin',
  '/usr/sbin',
  '/sbin'
];

/**
 * GUI Electron apps on macOS often inherit a minimal PATH; augment it with
 * common package-manager locations so pdfinfo / pdftoppm / pdftotext resolve
 * just like they do from a terminal.
 */
function augmentedPath(): string {
  const parts = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of EXTRA_BIN_DIRS) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) {
    for (const dir of [path.join(home, '.local', 'bin'), path.join(home, 'bin')]) {
      if (!parts.includes(dir)) parts.push(dir);
    }
  }
  return parts.join(path.delimiter);
}

function commandEnv(): NodeJS.ProcessEnv {
  if (process.platform === 'win32') return process.env;
  return { ...process.env, PATH: augmentedPath() };
}

/**
 * Runs an external command with a hard timeout. Never uses a shell, so file
 * paths and arguments are passed as literal argv entries.
 */
export function runCommand(
  command: string,
  args: string[],
  options: CommandRunOptions
): Promise<CommandResult> {
  return acquireToolSlot(options.signal).then(() =>
    new Promise<CommandResult>((resolve, reject) => {
      execFile(
        command,
        args,
        {
          timeout: options.timeoutMs,
          maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
          env: commandEnv(),
          killSignal: 'SIGKILL',
          signal: options.signal
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
            return;
          }
          if (options.signal?.aborted) {
            reject(new CommandError(command, 'timeout', '外部工具任务已取消'));
            return;
          }
          const errno = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
          };
          const stderrText = String(stderr ?? '');
          if (errno.code === 'ENOENT') {
            reject(
              new CommandError(
                command,
                'not_found',
                `系统未找到 ${path.basename(command)}（未安装或不在 PATH 中）`
              )
            );
            return;
          }
          if (errno.killed || errno.signal === 'SIGKILL' || errno.signal === 'SIGTERM') {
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
    }).finally(releaseToolSlot)
  );
}

export function commandFailureText(prefix: string, error: unknown): string {
  if (error instanceof CommandError) return `${prefix}：${error.detail}`;
  return `${prefix}：${messageOf(error)}`;
}

function executableNames(name: string): string[] {
  if (process.platform !== 'win32') return [name];
  if (path.extname(name)) return [name];
  const pathext = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const variants = new Set<string>([name]);
  for (const ext of pathext) {
    variants.add(`${name}${ext.toLowerCase()}`);
    variants.add(`${name}${ext.toUpperCase()}`);
  }
  return Array.from(variants);
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a binary across PATH plus common install locations (GUI Electron
 * apps on macOS often start with a minimal PATH that misses Homebrew).
 */
export function resolveExecutable(name: string, extraCandidates: string[] = []): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return isExecutableFile(trimmed) ? trimmed : null;
  }
  const dirs: string[] = [];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.trim()) dirs.push(dir);
  }
  for (const dir of EXTRA_BIN_DIRS) dirs.push(dir);
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) {
    dirs.push(path.join(home, '.local', 'bin'));
    dirs.push(path.join(home, 'bin'));
  }
  const names = executableNames(trimmed);
  for (const dir of dirs) {
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  for (const extra of extraCandidates) {
    if (isExecutableFile(extra)) return extra;
  }
  return null;
}

export interface PythonCommand {
  command: string;
  prefixArgs: string[];
}

export function resolvePython(): PythonCommand | null {
  const python3 = resolveExecutable('python3');
  if (python3) return { command: python3, prefixArgs: [] };
  const python = resolveExecutable('python');
  if (python) return { command: python, prefixArgs: [] };
  const py = resolveExecutable('py');
  if (py) return { command: py, prefixArgs: ['-3'] };
  return null;
}

/** User-facing launcher label: Windows `py -3`, otherwise python3/python. */
export function pythonCommandLabel(): string {
  const python = resolvePython();
  if (!python) return process.platform === 'win32' ? 'py -3' : 'python3';
  const base = path.basename(python.command).replace(/\.exe$/i, '');
  return [base, ...python.prefixArgs].join(' ');
}

export function resolveSoffice(): string | null {
  return (
    resolveExecutable('soffice', [
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'
    ]) ?? resolveExecutable('libreoffice')
  );
}
