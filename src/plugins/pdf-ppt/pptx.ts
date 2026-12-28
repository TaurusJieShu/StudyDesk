import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** P1-10: independent hard budgets for untrusted PPTX/ZIP input. */
export const MAX_PPTX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 4_096;
export const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_PPTX_SLIDES = 2_000;
export const MAX_PPTX_SLIDE_TEXT_CHARS = 200_000;
export const MAX_PPTX_TOTAL_TEXT_CHARS = 4_000_000;
export const MAX_PPTX_CACHE_ENTRIES = 16;

class ZipLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipLimitError';
  }
}

export interface ZipEntry {
  name: string;
  compression: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface PptxSlide {
  /** 1-based page number in presentation (slide show) order when known. */
  page: number;
  entryName: string;
  text: string;
  /** False when presentation.xml order could not be resolved and numeric order was used as fallback. */
  orderKnown: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) return offset;
    }
  }
  return -1;
}

export function listZipEntries(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22) throw new Error('ZIP 文件过小，无法解析');
  if (buffer.length > MAX_PPTX_FILE_BYTES) {
    throw new ZipLimitError(`PPTX/ZIP 文件超过 ${MAX_PPTX_FILE_BYTES} 字节上限`);
  }
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) throw new Error('不是合法的 ZIP/PPTX 文件（缺少 EOCD 结束标记）');
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || centralOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的 PPTX');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ZipLimitError(`ZIP 条目数超过上限（${MAX_ZIP_ENTRIES}）`);
  }
  if (centralOffset >= buffer.length) throw new Error('ZIP 中央目录偏移越界');
  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP 中央目录损坏');
    }
    const compression = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw new Error('ZIP 文件名越界');
    const name = buffer.toString('utf8', nameStart, nameEnd).replace(/\\/g, '/');
    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
      throw new ZipLimitError(`ZIP 条目解压后超过单项上限：${name}`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipLimitError(
        `ZIP 累计解压大小超过上限（${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES} 字节）`
      );
    }
    if (localHeaderOffset >= buffer.length) {
      throw new Error(`ZIP 本地文件头偏移越界：${name}`);
    }
    entries.push({ name, compression, compressedSize, uncompressedSize, localHeaderOffset });
    offset = nameEnd + extraLength + commentLength;
  }
  return entries;
}

export function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  return readZipEntryBudgeted(
    buffer,
    entry,
    MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
    MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES
  );
}

function readZipEntryBudgeted(
  buffer: Buffer,
  entry: ZipEntry,
  entryLimit: number,
  remainingTotal: number
): Buffer {
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
    throw new ZipLimitError(`ZIP 条目声明解压大小超过单项上限：${entry.name}`);
  }
  if (entry.uncompressedSize > remainingTotal) {
    throw new ZipLimitError(`ZIP 累计解压大小超过上限：${entry.name}`);
  }
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_SIGNATURE) {
    throw new Error(`ZIP 本地文件头损坏：${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) throw new Error(`ZIP 条目越界：${entry.name}`);
  const data = buffer.subarray(dataStart, dataEnd);
  // The central directory's declared size is authoritative for fail-closed
  // budgets: if the actual stream expands beyond it, reject rather than trust
  // attacker-controlled metadata.
  const maxOutput = Math.max(
    0,
    Math.min(entryLimit, remainingTotal, Math.max(0, entry.uncompressedSize))
  );
  let output: Buffer;
  if (entry.compression === 0) {
    if (data.length > maxOutput) {
      throw new ZipLimitError(`ZIP 条目解压后超过上限：${entry.name}`);
    }
    output = Buffer.from(data);
  } else if (entry.compression === 8) {
    if (maxOutput === 0) throw new ZipLimitError(`ZIP 累计解压大小超过上限：${entry.name}`);
    try {
      output = zlib.inflateRawSync(data, { maxOutputLength: maxOutput });
    } catch (error) {
      if (/maxOutputLength|buffer.*large|larger than/i.test(errorMessage(error))) {
        throw new ZipLimitError(`ZIP 条目解压后超过上限：${entry.name}`);
      }
      throw new Error(`ZIP 条目解压失败：${entry.name}（${errorMessage(error)}）`);
    }
  } else {
    throw new Error(`不支持的 ZIP 压缩方式 ${entry.compression}：${entry.name}`);
  }
  if (output.length > entryLimit || output.length > remainingTotal) {
    throw new ZipLimitError(`ZIP 条目实际解压大小超过上限：${entry.name}`);
  }
  return output;
}

function decodeXmlEntities(text: string): string {
  const fromCodePoint = (code: number): string => {
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
    try {
      return String.fromCodePoint(code);
    } catch {
      return '';
    }
  };
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function collectRunText(fragment: string, maxChars = MAX_PPTX_SLIDE_TEXT_CHARS): string {
  const parts: string[] = [];
  let totalChars = 0;
  const runRegex = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
  let match: RegExpExecArray | null;
  while ((match = runRegex.exec(fragment)) !== null) {
    const text = decodeXmlEntities(match[1] ?? '');
    if (text) {
      totalChars += text.length;
      if (totalChars > maxChars) {
        throw new Error(`幻灯片文本超过上限（${maxChars} 字符）`);
      }
      parts.push(text);
    }
  }
  return parts.join('');
}

export function extractTextFromSlideXml(xml: string): string {
  const paragraphs: string[] = [];
  let totalChars = 0;
  const paragraphRegex = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
  let paragraphMatch: RegExpExecArray | null;
  while ((paragraphMatch = paragraphRegex.exec(xml)) !== null) {
    const inner = paragraphMatch[1] ?? '';
    for (const segment of inner.split(/<a:br\s*\/?>/)) {
      const line = collectRunText(segment)
        .replace(/[ \t]+/g, ' ')
        .trim();
      if (line) {
        totalChars += line.length;
        if (totalChars > MAX_PPTX_SLIDE_TEXT_CHARS) {
          throw new Error(`幻灯片文本超过上限（${MAX_PPTX_SLIDE_TEXT_CHARS} 字符）`);
        }
        paragraphs.push(line);
      }
    }
  }
  if (paragraphs.length === 0) {
    const fallback = collectRunText(xml).trim();
    if (fallback) paragraphs.push(fallback);
  }
  return paragraphs.join('\n').trim();
}

interface PptxPresentationOrder {
  orderKnown: boolean;
  orderedEntryNames: string[];
}

function xmlAttribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag);
  return match?.[1] ?? null;
}

function resolvePresentationOrder(
  entries: ZipEntry[],
  buffer: Buffer,
  budget: { remaining: number }
): PptxPresentationOrder {
  const byName = new Map(entries.map((entry) => [entry.name.replace(/\\/g, '/'), entry]));
  const presentation = byName.get('ppt/presentation.xml');
  const rels = byName.get('ppt/_rels/presentation.xml.rels');
  if (!presentation || !rels) return { orderKnown: false, orderedEntryNames: [] };
  try {
    const presentationBytes = readZipEntryBudgeted(
      buffer,
      presentation,
      MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
      budget.remaining
    );
    budget.remaining -= presentationBytes.length;
    const relsBytes = readZipEntryBudgeted(
      buffer,
      rels,
      MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
      budget.remaining
    );
    budget.remaining -= relsBytes.length;
    const presentationXml = presentationBytes.toString('utf8');
    const relsXml = relsBytes.toString('utf8');
    const relIdOrder: string[] = [];
    const sldIdListMatch = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/.exec(presentationXml);
    const sldIdBody = sldIdListMatch?.[1] ?? '';
    const sldIdTagRegex = /<p:sldId\b[^>]*\/?>/g;
    let sldMatch: RegExpExecArray | null;
    while ((sldMatch = sldIdTagRegex.exec(sldIdBody)) !== null) {
      const relId = xmlAttribute(sldMatch[0], 'r:id');
      if (relId) relIdOrder.push(relId);
    }
    if (relIdOrder.length === 0) return { orderKnown: false, orderedEntryNames: [] };
    const relTargets = new Map<string, string>();
    const relTagRegex = /<Relationship\b[^>]*\/?>/g;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relTagRegex.exec(relsXml)) !== null) {
      const id = xmlAttribute(relMatch[0], 'Id');
      const target = xmlAttribute(relMatch[0], 'Target');
      if (id && target) relTargets.set(id, target);
    }
    const orderedEntryNames: string[] = [];
    for (const relId of relIdOrder) {
      const target = relTargets.get(relId);
      if (!target) return { orderKnown: false, orderedEntryNames: [] };
      const normalized = target.startsWith('/')
        ? target.replace(/^\/+/, '')
        : path.posix.normalize(path.posix.join('ppt', target));
      if (!byName.has(normalized)) return { orderKnown: false, orderedEntryNames: [] };
      orderedEntryNames.push(normalized);
    }
    return { orderKnown: true, orderedEntryNames };
  } catch (error) {
    if (error instanceof ZipLimitError) throw error;
    return { orderKnown: false, orderedEntryNames: [] };
  }
}

export function parsePptxSlidesFromBuffer(buffer: Buffer): PptxSlide[] {
  return parsePptxSlidesInternal(buffer).slides;
}

export function parsePptxSlidesWithOrder(buffer: Buffer): {
  slides: PptxSlide[];
  orderKnown: boolean;
} {
  return parsePptxSlidesInternal(buffer);
}

function parsePptxSlidesInternal(buffer: Buffer): {
  slides: PptxSlide[];
  orderKnown: boolean;
} {
  const entries = listZipEntries(buffer);
  const slideEntries = entries
    .map((entry) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entry.name);
      return match?.[1] ? { entry, number: Number(match[1]) } : null;
    })
    .filter((item): item is { entry: ZipEntry; number: number } => item !== null)
    .sort((a, b) => a.number - b.number);
  if (slideEntries.length === 0) {
    throw new Error('PPTX 中未找到 ppt/slides/slideN.xml，可能不是有效的 PowerPoint 文件');
  }
  if (slideEntries.length > MAX_PPTX_SLIDES) {
    throw new ZipLimitError(`PPTX 幻灯片数量超过上限（${MAX_PPTX_SLIDES}）`);
  }
  const budget = { remaining: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES };
  const order = resolvePresentationOrder(entries, buffer, budget);
  const byName = new Map(slideEntries.map((item) => [item.entry.name.toLowerCase(), item]));
  let ordered = order.orderKnown
    ? order.orderedEntryNames
        .map((name) => byName.get(name.toLowerCase()))
        .filter((item): item is { entry: ZipEntry; number: number } => Boolean(item))
    : [];
  let orderKnown = order.orderKnown && ordered.length === slideEntries.length;
  if (!orderKnown) {
    ordered = slideEntries;
  } else {
    // Guard against a valid-order prefix missing some slides (append leftovers deterministically).
    const seen = new Set(ordered.map((item) => item.entry.name.toLowerCase()));
    const leftovers = slideEntries.filter((item) => !seen.has(item.entry.name.toLowerCase()));
    if (leftovers.length > 0) {
      ordered = [...ordered, ...leftovers];
      orderKnown = false;
    }
  }
  let textTotal = 0;
  const slides = ordered.map((item, index) => {
    const bytes = readZipEntryBudgeted(
      buffer,
      item.entry,
      MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
      budget.remaining
    );
    budget.remaining -= bytes.length;
    const xml = bytes.toString('utf8');
    const text = extractTextFromSlideXml(xml);
    textTotal += text.length;
    if (textTotal > MAX_PPTX_TOTAL_TEXT_CHARS) {
      throw new Error(`PPTX 文本总长度超过上限（${MAX_PPTX_TOTAL_TEXT_CHARS} 字符）`);
    }
    return {
      page: index + 1,
      entryName: item.entry.name,
      text,
      orderKnown
    };
  });
  return { slides, orderKnown };
}

export function parsePptxSlides(filePath: string): PptxSlide[] {
  let buffer: Buffer;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PPTX_FILE_BYTES) {
      throw new Error(`PPTX 文件大小超过 ${MAX_PPTX_FILE_BYTES} 字节上限`);
    }
    buffer = fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(`读取 PPTX 文件失败：${errorMessage(error)}`);
  }
  return parsePptxSlidesFromBuffer(buffer);
}
