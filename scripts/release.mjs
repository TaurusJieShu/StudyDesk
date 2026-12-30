#!/usr/bin/env node
/**
 * StudyDesk one-click release CLI.
 *
 *   npm run release:local  -- [--dry-run] [--skip-tests] [--allow-dirty] [--local-tag v0.7.9.1]
 *   npm run release:public -- --version <x.y.z> [--draft] [--win-mode ci|local|skip] ...
 *
 * Safety defaults:
 *   - release:local supports --dry-run to skip writing /Applications.
 *   - release:public is dry-run by default; remote pushes and `gh release`
 *     only run with an explicit --execute.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  localUsage,
  publicUsage,
  runReleaseLocal,
  runReleasePublic,
  formatTimedOutCommand,
  spawnSyncCommand
} from './release-lib.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function detectMode(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    const modeIndex = argv.findIndex((arg) => arg === 'local' || arg === 'public');
    if (modeIndex >= 0) return { mode: argv[modeIndex], argv: argv.slice(modeIndex + 1) };
    return { mode: 'help', argv: [] };
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === 'local' || arg === 'public') {
      return { mode: arg, argv: [...argv.slice(0, index), ...argv.slice(index + 1)] };
    }
    if (arg.startsWith('--mode=')) {
      return {
        mode: arg.slice('--mode='.length),
        argv: [...argv.slice(0, index), ...argv.slice(index + 1)]
      };
    }
    if (arg === '--mode') {
      return {
        mode: argv[index + 1] ?? '',
        argv: [...argv.slice(0, index), ...argv.slice(index + 2)]
      };
    }
  }
  return { mode: '', argv };
}

function printUsage() {
  process.stdout.write(
    'StudyDesk 一键上线脚本\n\n' +
      '  npm run release:local  本机快速迭代刷新（v0.x.x.x）\n' +
      '  npm run release:public 公开 GitHub 双端正式发版（v0.x.x）\n\n' +
      '也可以直接运行：node scripts/release.mjs local|public [options]\n\n' +
      `${localUsage()}\n${publicUsage()}`
  );
}

export function createReleaseDeps(overrides = {}) {
  return {
    repoRoot: REPO_ROOT,
    execShort: (command, args, options) => spawnSyncCommand(command, args, options),
    execAsync: (command, args, options) => spawnCommand(command, args, options),
    env: process.env,
    ...overrides
  };
}

export async function runReleaseCli(argv = process.argv.slice(2), { deps: depsOverride } = {}) {
  const { mode, argv: modeArgv } = detectMode(argv);
  if (!mode) {
    printUsage();
    return 1;
  }
  const deps = depsOverride ?? createReleaseDeps();
  let result;
  if (mode === 'local') {
    result = await runReleaseLocal({ argv: modeArgv, deps });
  } else if (mode === 'public') {
    result = await runReleasePublic({ argv: modeArgv, deps });
  } else if (mode === 'help') {
    printUsage();
    return 0;
  } else {
    process.stderr.write(`[release] 未知模式：${JSON.stringify(mode)}（可选：local | public）\n`);
    return 1;
  }
  return result.ok ? 0 : (result.exitCode ?? 1);
}

async function main() {
  return runReleaseCli(process.argv.slice(2));
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

/**
 * Run one command with a total hard deadline. On Unix each command gets its
 * own process group so a timeout terminates the whole tree, not just npm.
 */
export function spawnCommand(command, args = [], options = {}) {
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 120_000, 1_800_000));
  return new Promise((resolve) => {
    if (!command || typeof command !== 'string' || !Array.isArray(args)) {
      resolve({
        status: 1,
        stdout: '',
        stderr: '',
        signal: null,
        error: new Error('spawnCommand 需要合法的 command/args')
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killSent = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;
    let hardTimer = null;
    let exitInfo = null;
    let closeInfo = null;
    let spawnError = null;
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (error) {
      resolve({ status: 1, stdout: '', stderr: '', signal: null, error });
      return;
    }
    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve({
        status: typeof status === 'number' ? status : 1,
        stdout,
        stderr,
        signal: signal ?? null,
        error: error ?? null
      });
    };
    const timeoutError = () =>
      formatTimedOutCommand(
        command,
        args,
        timeoutMs,
        exitInfo?.signal ?? closeInfo?.signal ?? 'SIGTERM'
      );
    const settleAfterTimeout = () => {
      if (!closeInfo) return;
      finish(1, closeInfo.signal ?? exitInfo?.signal ?? 'SIGTERM', timeoutError());
    };
    const ensureKillPass = () => {
      if (killSent) return;
      killSent = true;
      if (graceTimer) clearTimeout(graceTimer);
      killProcessGroup(child.pid, 'SIGKILL');
    };
    const terminalError = () => {
      if (timedOut) return timeoutError();
      return spawnError ?? null;
    };
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      spawnError = error;
      if (closeInfo) finish(1, closeInfo.signal ?? null, terminalError());
    });
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal: signal ? String(signal) : null };
      if (timedOut) {
        // Do not resolve on leader exit: descendants may still hold the pipes
        // and may have ignored SIGTERM. The KILL pass below always runs.
        if (closeInfo) settleAfterTimeout();
        return;
      }
      if (closeInfo) finish(code, signal, terminalError());
    });
    child.on('close', (code, signal) => {
      closeInfo = { code, signal: signal ? String(signal) : null };
      if (timedOut) {
        // Streams closed; still perform the KILL pass once so no descendant
        // that ignored SIGTERM survives, then return the collected output.
        ensureKillPass();
        settleAfterTimeout();
        return;
      }
      finish(code, signal, terminalError());
    });
    timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGTERM');
      graceTimer = setTimeout(() => {
        killSent = true;
        killProcessGroup(child.pid, 'SIGKILL');
        hardTimer = setTimeout(() => {
          finish(1, closeInfo?.signal ?? exitInfo?.signal ?? 'SIGKILL', timeoutError());
        }, 5_000);
      }, 2_000);
    }, timeoutMs);
  });
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.existsSync(process.argv[1]) &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(
        `[release] 未捕获错误：${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    }
  );
}
