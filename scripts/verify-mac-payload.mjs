import fs from 'node:fs';
import path from 'node:path';

export function verifyStrictPayload(contentsDir, verifyArm64) {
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
}
