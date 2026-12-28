import fs from 'node:fs';
import path from 'node:path';
// Kept in sync with officialWhisperModels.mjs by a regression test.
export const OFFICIAL_WHISPER_MODEL_BYTES = {
  'ggml-base-q5_1.bin': 59707625,
  'ggml-base-q8_0.bin': 81768585,
  'ggml-base.bin': 147951465,
  'ggml-base.en-q5_1.bin': 59721011,
  'ggml-base.en-q8_0.bin': 81781811,
  'ggml-base.en.bin': 147964211,
  'ggml-large-v1.bin': 3094623691,
  'ggml-large-v2-q5_0.bin': 1080732091,
  'ggml-large-v2-q8_0.bin': 1656129691,
  'ggml-large-v2.bin': 3094623691,
  'ggml-large-v3-q5_0.bin': 1081140203,
  'ggml-large-v3-turbo-q5_0.bin': 574041195,
  'ggml-large-v3-turbo-q8_0.bin': 874188075,
  'ggml-large-v3-turbo.bin': 1624555275,
  'ggml-large-v3.bin': 3095033483,
  'ggml-medium-q5_0.bin': 539212467,
  'ggml-medium-q8_0.bin': 823369779,
  'ggml-medium.bin': 1533763059,
  'ggml-medium.en-q5_0.bin': 539225533,
  'ggml-medium.en-q8_0.bin': 823382461,
  'ggml-medium.en.bin': 1533774781,
  'ggml-small-q5_1.bin': 190085487,
  'ggml-small-q8_0.bin': 264464607,
  'ggml-small.bin': 487601967,
  'ggml-small.en-q5_1.bin': 190098681,
  'ggml-small.en-q8_0.bin': 264477561,
  'ggml-small.en.bin': 487614201,
  'ggml-tiny-q5_1.bin': 32152673,
  'ggml-tiny-q8_0.bin': 43537433,
  'ggml-tiny.bin': 77691713,
  'ggml-tiny.en-q5_1.bin': 32166155,
  'ggml-tiny.en-q8_0.bin': 43550795,
  'ggml-tiny.en.bin': 77704715
};

// Keep this module valid JavaScript so setup can also load it on Node 22.5.
// The smallest official quantized Whisper model is over 30 MiB.
// Leave room for other quantizations without accepting header-only fixtures.
export const MIN_WHISPER_MODEL_BYTES = 16 * 1024 * 1024;

export function isWhisperModelName(name = '') {
  const lower = name.toLowerCase();
  return (
    !lower.startsWith('for-tests-') && !lower.includes('vad') && !/\.(?:part|tmp)$/.test(lower)
  );
}

/** Cheap format and file checks shared by discovery and the installer. */
export function whisperModelSize(filePath = '') {
  try {
    if (!isWhisperModelName(path.basename(filePath))) return null;
    const resolved = fs.realpathSync(filePath);
    if (!isWhisperModelName(path.basename(resolved))) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size < MIN_WHISPER_MODEL_BYTES) return null;
    for (const name of [path.basename(filePath), path.basename(resolved)]) {
      const official = Object.entries(OFFICIAL_WHISPER_MODEL_BYTES).find(
        ([key]) => key === name.toLowerCase()
      )?.[1];
      if (official && official !== stat.size) return null;
    }
    const fd = fs.openSync(resolved, 'r');
    try {
      const header = Buffer.alloc(64);
      if (fs.readSync(fd, header, 0, header.length, 0) !== header.length) return null;
      const magic = header.toString('latin1', 0, 4).toLowerCase();
      if (magic === 'gguf' || magic === 'fugg') {
        const version = header.readUInt32LE(4);
        if (![2, 3].includes(version) || header.readBigUInt64LE(8) === 0n) return null;
      } else {
        const plain = magic === 'lmgg' || magic === 'ggml';
        if (!plain && !['tjgg', 'ggjt', 'fmgg', 'ggmf', 'algg', 'ggla'].includes(magic))
          return null;
        const offset = plain ? 4 : 8;
        if (!plain && (header.readUInt32LE(4) < 1 || header.readUInt32LE(4) > 3)) return null;
        const values = Array.from({ length: 11 }, (_, i) => header.readInt32LE(offset + i * 4));
        const limits = [200000, 65536, 16384, 256, 256, 65536, 16384, 256, 256, 512];
        if (limits.some((max, i) => (values[i] ?? 0) < 1 || (values[i] ?? 0) > max)) return null;
        // ftype 0 (F32) is an official GGML type.
        if ((values[10] ?? -1) < 0 || (values[10] ?? -1) > 100000) return null;
      }
      const sample = Buffer.alloc(4096);
      let nonzero = false;
      for (const position of [
        Math.floor(stat.size / 4),
        Math.floor(stat.size / 2),
        stat.size - sample.length
      ]) {
        if (fs.readSync(fd, sample, 0, sample.length, position) !== sample.length) return null;
        if (sample.some((byte) => byte !== 0)) nonzero = true;
      }
      return nonzero ? stat.size : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
