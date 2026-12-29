import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PNG } from 'pngjs';
import { fileURLToPath } from 'node:url';

/** Read and validate PNG chunk structure; optionally inflate/decode all image data. */
export function readPngDimensions(png, options = {}) {
  if (!Buffer.isBuffer(png)) throw new Error('PNG must be a Buffer');
  if (png.length < 8 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error('Invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  const idat = [];
  for (;;) {
    if (offset + 12 > png.length) throw new Error('Truncated PNG chunk');
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.length) throw new Error(`Truncated PNG ${type} chunk`);
    if (!sawIhdr && type !== 'IHDR') throw new Error('PNG must start with IHDR');
    if (type === 'IHDR') {
      if (sawIhdr || length !== 13) throw new Error('Invalid PNG IHDR');
      sawIhdr = true;
      width = png.readUInt32BE(dataStart);
      height = png.readUInt32BE(dataStart + 4);
      bitDepth = png[dataStart + 8];
      colorType = png[dataStart + 9];
      interlace = png[dataStart + 12];
    } else if (type === 'IDAT') {
      sawIdat = true;
      idat.push(png.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error('Invalid PNG IEND');
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || !sawIdat || !sawIend) throw new Error('Incomplete PNG image data');
  if (!width || !height || width > 4096 || height > 4096) throw new Error('Invalid PNG dimensions');
  if (![0, 1].includes(interlace)) throw new Error('Invalid PNG interlace method');
  if (options.strict) {
    const compressed = Buffer.concat(idat);
    let stream;
    try {
      stream = zlib.inflateSync(compressed);
    } catch (error) {
      throw new Error(`PNG image data does not inflate: ${error.message}`);
    }
    const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
    if (!channels) throw new Error('Unsupported PNG color type');
    const bpp = channels * (bitDepth / 8);
    if (!Number.isInteger(bpp) || bpp <= 0) throw new Error('Unsupported PNG bit depth');
    if (interlace === 0) {
      const stride = Math.ceil((width * channels * bitDepth) / 8);
      if (stream.length < height * (stride + 1)) throw new Error('PNG pixel data is truncated');
    } else if (stream.length === 0) {
      throw new Error('PNG pixel data is truncated');
    }
  }
  return { width, height, bitDepth, colorType, interlace };
}

export function buildIcoBuffer(pngBuffers) {
  if (!pngBuffers.length || pngBuffers.length > 65535) throw new Error('ICO requires PNG images');
  const header = Buffer.alloc(6 + pngBuffers.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngBuffers.length, 4);
  let offset = header.length;
  pngBuffers.forEach((png, index) => {
    const dims = readPngDimensions(png);
    const { width, height } = dims;
    if (width > 256 || height > 256) throw new Error('Invalid ICO dimensions');
    const entry = 6 + index * 16;
    header[entry] = width === 256 ? 0 : width;
    header[entry + 1] = height === 256 ? 0 : height;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pngBuffers]);
}
export const WINDOWS_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];

export function validateWindowsIco(ico) {
  if (
    ico.length < 6 ||
    ico.readUInt16LE(0) !== 0 ||
    ico.readUInt16LE(2) !== 1 ||
    ico.readUInt16LE(4) !== WINDOWS_ICON_SIZES.length ||
    ico.length < 6 + WINDOWS_ICON_SIZES.length * 16
  )
    throw new Error('Invalid seven-size ICO header');
  const sizes = [];
  for (let i = 0; i < WINDOWS_ICON_SIZES.length; i++) {
    const at = 6 + i * 16,
      width = ico[at] || 256,
      height = ico[at + 1] || 256;
    const length = ico.readUInt32LE(at + 8),
      offset = ico.readUInt32LE(at + 12);
    if (offset < 6 + WINDOWS_ICON_SIZES.length * 16 || offset + length > ico.length)
      throw new Error('Invalid ICO entry');
    const dims = readPngDimensions(ico.subarray(offset, offset + length), { strict: true });
    if (dims.width !== width || dims.height !== height || width !== height)
      throw new Error('Invalid ICO image dimensions');
    sizes.push(width);
  }
  if (sizes.sort((a, b) => a - b).join(',') !== WINDOWS_ICON_SIZES.join(','))
    throw new Error('ICO must contain all seven standard sizes');
}

// Area averaging gives stable, antialiased downsampling without platform tools.
function resizePng(source, size) {
  const image = PNG.sync.read(source);
  const out = new PNG({ width: size, height: size });
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const x0 = (x * image.width) / size,
        x1 = ((x + 1) * image.width) / size;
      const y0 = (y * image.height) / size,
        y1 = ((y + 1) * image.height) / size;
      let weight = 0,
        alpha = 0,
        r = 0,
        g = 0,
        b = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++)
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const w =
            (Math.min(x1, sx + 1) - Math.max(x0, sx)) * (Math.min(y1, sy + 1) - Math.max(y0, sy));
          const i = (sy * image.width + sx) * 4,
            a = image.data[i + 3] / 255;
          weight += w;
          alpha += w * a;
          r += w * a * image.data[i];
          g += w * a * image.data[i + 1];
          b += w * a * image.data[i + 2];
        }
      const i = (y * size + x) * 4;
      out.data[i] = alpha ? Math.round(r / alpha) : 0;
      out.data[i + 1] = alpha ? Math.round(g / alpha) : 0;
      out.data[i + 2] = alpha ? Math.round(b / alpha) : 0;
      out.data[i + 3] = Math.round((alpha / weight) * 255);
    }
  return PNG.sync.write(out);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const iconDir = path.join(root, 'resources', 'icons');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-win-icon-'));
  try {
    const master = path.join(tempDir, 'master.png');
    let source;
    if (process.platform === 'darwin') {
      const result = spawnSync(
        'sips',
        ['-s', 'format', 'png', path.join(iconDir, 'studydesk-fox.svg'), '--out', master],
        { timeout: 30000 }
      );
      if (result.status === 0 && fs.existsSync(master)) source = fs.readFileSync(master);
    }
    const checkedIn = path.join(iconDir, 'StudyDesk-256.png');
    source ??= fs.readFileSync(
      fs.existsSync(checkedIn) ? checkedIn : path.join(root, 'extension', 'icons', 'icon128.png')
    );
    const pngs = WINDOWS_ICON_SIZES.map((size) => resizePng(source, size));
    fs.writeFileSync(checkedIn, pngs.at(-1));
    fs.writeFileSync(path.join(iconDir, 'StudyDesk.ico'), buildIcoBuffer(pngs));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
