import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pngs = [16, 32, 48, 128].map((size) => {
    const png = fs.readFileSync(path.join(root, 'extension', 'icons', `icon${size}.png`));
    const dims = readPngDimensions(png, { strict: true });
    if (dims.width !== size || dims.height !== size) {
      throw new Error(`Icon ${size}.png must be ${size}x${size}`);
    }
    return png;
  });
  fs.writeFileSync(path.join(root, 'resources', 'icons', 'StudyDesk.ico'), buildIcoBuffer(pngs));
}
