import fs from 'node:fs';
import path from 'node:path';

export interface CrashReport {
  type: string;
  message: string;
  stack: string | null;
  detail: Record<string, unknown> | null;
  at: string;
}

export type CrashLogger = (type: string, data?: object) => void;

export interface CrashGuardOptions {
  /** Path to `studydesk.log`; every crash is appended synchronously as JSONL. */
  logPath: string;
  /** Optional extra sink (host diagnostics). Keep it side-effect free. */
  log?: CrashLogger;
  now?: () => Date;
  /** Keep the most recent N reports in memory for diagnostics / test hooks. */
  maxReports?: number;
  /** Auto-reload throttle for renderer crashes. */
  maxRecoveriesPerWindow?: number;
  recoveryWindowMs?: number;
}

/**
 * Structural view of the pieces of Electron's WebContents we need. The real
 * WebContents satisfies it; unit tests can pass a tiny EventEmitter fake.
 */
export interface GuardableWebContents {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  isDestroyed?(): boolean;
  reload?(): void;
}

export interface GuardableProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type WebContentsGuardKind = 'render-process-gone' | 'unresponsive';

export interface WebContentsGuardEvent {
  label: string;
  kind: WebContentsGuardKind;
  reason: string;
  exitCode: number | null;
  /** 1-based attempt count within the current recovery window. */
  attempt: number;
}

export type WebContentsRecoverHandler = (event: WebContentsGuardEvent) => void;

const DEFAULT_MAX_REPORTS = 50;
const DEFAULT_MAX_RECOVERIES = 3;
const DEFAULT_RECOVERY_WINDOW_MS = 60_000;
const MAX_MESSAGE_CHARS = 2000;
const MAX_STACK_CHARS = 6000;
const guardedProcesses = new WeakSet<GuardableProcess>();

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function errorStack(error: unknown): string | null {
  if (error instanceof Error && typeof error.stack === 'string' && error.stack) {
    return error.stack.slice(0, MAX_STACK_CHARS);
  }
  return null;
}

/**
 * Process-level crash safety net for the Electron main process.
 *
 * - `uncaughtException` / `unhandledRejection` are recorded to `studydesk.log`
 *   and swallowed so a single plugin/async bug never takes the whole app down.
 * - `guardWebContents` watches a renderer (`render-process-gone` / `unresponsive`),
 *   logs the incident, and offers a throttled graceful recovery hook.
 */
export class CrashGuard {
  private readonly logPath: string;
  private readonly log?: CrashLogger;
  private readonly now: () => Date;
  private readonly maxReports: number;
  private readonly maxRecoveries: number;
  private readonly recoveryWindowMs: number;
  private readonly processTarget: GuardableProcess;
  private readonly reports: CrashReport[] = [];
  private readonly recoveryLog = new Map<string, number[]>();
  private installed = false;
  private readonly uncaughtListener = (error: unknown): void => this.handleUncaughtException(error);
  private readonly rejectionListener = (reason: unknown): void =>
    this.handleUnhandledRejection(reason);

  constructor(
    options: CrashGuardOptions,
    processTarget: GuardableProcess = process as unknown as GuardableProcess
  ) {
    this.logPath = options.logPath;
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
    this.maxReports = options.maxReports ?? DEFAULT_MAX_REPORTS;
    this.maxRecoveries = options.maxRecoveriesPerWindow ?? DEFAULT_MAX_RECOVERIES;
    this.recoveryWindowMs = options.recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS;
    this.processTarget = processTarget;
  }

  get isInstalled(): boolean {
    return this.installed;
  }

  install(): void {
    if (guardedProcesses.has(this.processTarget)) return;
    guardedProcesses.add(this.processTarget);
    this.installed = true;
    try {
      this.processTarget.on('uncaughtException', this.uncaughtListener);
      this.processTarget.on('unhandledRejection', this.rejectionListener);
    } catch {
      this.uninstall();
    }
  }

  uninstall(): void {
    if (!this.installed || !this.processTarget.removeListener) return;
    try {
      this.processTarget.removeListener('uncaughtException', this.uncaughtListener);
      this.processTarget.removeListener('unhandledRejection', this.rejectionListener);
    } catch {
      // Keep the reservation if a listener may still be attached.
      return;
    }
    this.installed = false;
    guardedProcesses.delete(this.processTarget);
  }

  /** Public so callers/tests can exercise the exact handler path without emitting on `process`. */
  handleUncaughtException(error: unknown): void {
    this.record('uncaughtException', error);
  }

  handleUnhandledRejection(reason: unknown): void {
    const error = reason instanceof Error ? reason : new Error(errorMessage(reason));
    this.record('unhandledRejection', error);
  }

  /**
   * Appends a crash report to `studydesk.log` and memory. Never throws, even
   * when the log file is read-only or the disk is full.
   */
  record(type: string, error: unknown, detail: Record<string, unknown> | null = null): CrashReport {
    const report: CrashReport = {
      type,
      message: errorMessage(error).slice(0, MAX_MESSAGE_CHARS),
      stack: errorStack(error),
      detail,
      at: this.now().toISOString()
    };
    this.reports.push(report);
    if (this.reports.length > this.maxReports) {
      this.reports.splice(0, this.reports.length - this.maxReports);
    }
    try {
      const line = JSON.stringify({
        at: report.at,
        type: `crash:${type}`,
        message: report.message,
        ...(report.stack ? { stack: report.stack } : {}),
        ...(detail ?? {})
      });
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      fs.appendFileSync(this.logPath, `${line}\n`);
    } catch {
      // Diagnostics are best-effort.
    }
    try {
      this.log?.(`crash:${type}`, { message: report.message, ...(detail ?? {}) });
    } catch {
      // ignore
    }
    return report;
  }

  recentReports(): CrashReport[] {
    return this.reports.map((report) => ({ ...report }));
  }

  /**
   * Watches `render-process-gone` / `unresponsive` on a WebContents-like
   * object. Returns an unsubscribe function.
   *
   * When `onRecover` is provided it decides what to do; when omitted, renderer
   * crashes are auto-reloaded (throttled to avoid crash loops) and unresponsive
   * events are only logged.
   */
  guardWebContents(
    wc: GuardableWebContents,
    label: string,
    onRecover?: WebContentsRecoverHandler
  ): () => void {
    const goneListener = (...args: unknown[]): void => {
      const details = (args[1] && typeof args[1] === 'object' ? args[1] : args[0]) as
        { reason?: unknown; exitCode?: unknown } | undefined;
      const reason = typeof details?.reason === 'string' ? details.reason : 'unknown';
      const exitCode = typeof details?.exitCode === 'number' ? details.exitCode : null;
      this.handleRenderProcessGone(wc, label, reason, exitCode, onRecover);
    };
    const unresponsiveListener = (): void => {
      this.handleUnresponsive(label, onRecover);
    };
    try {
      wc.on('render-process-gone', goneListener);
      wc.on('unresponsive', unresponsiveListener);
    } catch {
      return () => undefined;
    }
    return () => {
      try {
        wc.removeListener?.('render-process-gone', goneListener);
        wc.removeListener?.('unresponsive', unresponsiveListener);
      } catch {
        // ignore
      }
    };
  }

  private handleRenderProcessGone(
    wc: GuardableWebContents,
    label: string,
    reason: string,
    exitCode: number | null,
    onRecover?: WebContentsRecoverHandler
  ): void {
    const attempt = this.noteRecoveryAttempt(`${label}:render-process-gone`);
    this.record(
      'webcontents-render-process-gone',
      new Error(`webContents[${label}] renderer exited: ${reason}`),
      { label, reason, exitCode, attempt }
    );
    const event: WebContentsGuardEvent = {
      label,
      kind: 'render-process-gone',
      reason,
      exitCode,
      attempt
    };
    if (onRecover) {
      try {
        onRecover(event);
      } catch (error) {
        this.record('webcontents-recover-error', error, { label });
      }
      return;
    }
    if (attempt > this.maxRecoveries) return;
    const delayMs = Math.min(2000, 300 * attempt);
    try {
      const timer = setTimeout(() => {
        try {
          if (wc.isDestroyed?.() === true) return;
          wc.reload?.();
        } catch {
          // ignore
        }
      }, delayMs);
      timer.unref?.();
    } catch {
      // ignore
    }
  }

  private handleUnresponsive(label: string, onRecover?: WebContentsRecoverHandler): void {
    const attempt = this.noteRecoveryAttempt(`${label}:unresponsive`);
    this.record('webcontents-unresponsive', new Error(`webContents[${label}] is unresponsive`), {
      label,
      attempt
    });
    if (!onRecover) return;
    try {
      onRecover({ label, kind: 'unresponsive', reason: 'unresponsive', exitCode: null, attempt });
    } catch (error) {
      this.record('webcontents-recover-error', error, { label });
    }
  }

  private noteRecoveryAttempt(key: string): number {
    const nowMs = this.now().getTime();
    const cutoff = nowMs - this.recoveryWindowMs;
    const entries = (this.recoveryLog.get(key) ?? []).filter((at) => at > cutoff);
    entries.push(nowMs);
    this.recoveryLog.set(key, entries);
    return entries.length;
  }
}
