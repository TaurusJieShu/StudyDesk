#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_DIR = path.join(ROOT, 'node_modules', 'electron');

if (!fs.existsSync(ELECTRON_DIR)) {
  process.exit(0);
}

if (fs.existsSync(path.join(ELECTRON_DIR, 'path.txt'))) {
  process.exit(0);
}

console.log('[ensure-electron] Electron binary missing, running install.js');
const result = spawnSync(process.execPath, ['install.js'], {
  cwd: ELECTRON_DIR,
  stdio: 'inherit',
  timeout: 180_000,
  env: {
    ...process.env,
    electron_config_cache:
      process.env.electron_config_cache || path.join(ROOT, '.npm-cache', 'electron-cache')
  }
});
if (result.status !== 0) {
  console.error(
    '[ensure-electron] Electron download failed. Retry with ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install'
  );
}
