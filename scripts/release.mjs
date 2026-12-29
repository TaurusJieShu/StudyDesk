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
import { fileURLToPath } from 'node:url';
import {
  localUsage,
  publicUsage,
  runReleaseLocal,
  runReleasePublic,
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

async function main() {
  const { mode, argv } = detectMode(process.argv.slice(2));
  if (!mode) {
    printUsage();
    return 1;
  }
  const deps = {
    repoRoot: REPO_ROOT,
    exec: (command, args, options) => spawnSyncCommand(command, args, options),
    env: process.env
  };
  let result;
  if (mode === 'local') {
    result = await runReleaseLocal({ argv, deps });
  } else if (mode === 'public') {
    result = await runReleasePublic({ argv, deps });
  } else if (mode === 'help') {
    printUsage();
    return 0;
  } else {
    process.stderr.write(`[release] 未知模式：${JSON.stringify(mode)}（可选：local | public）\n`);
    return 1;
  }
  return result.ok ? 0 : (result.exitCode ?? 1);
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
