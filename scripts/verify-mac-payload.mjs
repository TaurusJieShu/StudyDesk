import fs from 'node:fs';
import path from 'node:path';
import { readBuildInfo } from './build-info.mjs';

export function verifyStrictPayload(contentsDir, verifyArm64, options = {}) {
  for (const relative of [
    'Resources/LICENSE',
    'Resources/LICENSES.chromium.html',
    'Resources/THIRD_PARTY_NOTICES.md',
    'Resources/LICENSE.vite.md',
    'MacOS/StudyDesk',
    'Resources/app/resources/ocr-macos',
    'Resources/app/resources/transcribe-macos'
  ]) {
    const file = path.join(contentsDir, relative);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error(`发布包缺少 ${relative}`);
    }
    if (
      !relative.startsWith('Resources/LICENSE') &&
      relative !== 'Resources/THIRD_PARTY_NOTICES.md' &&
      relative !== 'Resources/LICENSE.vite.md'
    ) {
      verifyArm64(file);
    }
  }
  if (options.requireBuildInfo) {
    const buildInfo = readBuildInfo(path.join(contentsDir, 'Resources', 'app'));
    if (!buildInfo) {
      throw new Error('发布包缺少或损坏 Resources/app/dist/build-info.json');
    }
  }
}
