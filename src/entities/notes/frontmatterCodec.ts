import { createHash } from 'node:crypto';
import type { VaultPropertyEntry } from '../../shared/vaultWorkspace';
import type { FrontmatterCodecPort, FrontmatterSplitResult } from './vaultWorkspacePorts';

export interface DocumentParts extends FrontmatterSplitResult {
  sha256: string;
  hasMixedEol: boolean;
  bodyStartOffset: number;
  readOnly: boolean;
  readOnlyReason?: string;
}
const system = new Set([
  'studydesk',
  'distill_task_id',
  'distill_pack_id',
  'distill_task_ids',
  'distill_pack_ids',
  'distill_source_urls'
]);
const COURSE_MOC = 'course_moc';

function decodePropertyKey(key: string): string {
  const token = key.trim();
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      return JSON.parse(token) as string;
    } catch {
      return token;
    }
  }
  if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
  return token;
}

function normalizePropertyKey(key: string): string {
  const trimmed = key.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

function normalizeScalarValue(value: string): string {
  let quote = '';
  let end = value.length;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]!))) {
      end = i;
      break;
    }
  }
  const token = value.slice(0, end).trim();
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1).trim().toLowerCase();
  }
  return token.toLowerCase();
}

function isProtectedCourseMoc(
  key: string,
  rawValue: string,
  valueType: VaultPropertyEntry['valueType'],
  displayValue: string
): boolean {
  if (normalizePropertyKey(key) !== 'type') return false;
  return (
    normalizeScalarValue(rawValue) === COURSE_MOC ||
    (valueType === 'string' && normalizeScalarValue(displayValue) === COURSE_MOC)
  );
}

function scalar(raw: string): { type: VaultPropertyEntry['valueType']; value: string } {
  const s = raw.trim();
  if (/^(?:null|~)$/i.test(s)) return { type: 'null', value: s };
  if (/^(?:true|false)$/i.test(s)) return { type: 'boolean', value: s };
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return { type: 'number', value: s };
  if (/^"(?:[^"\\]|\\.)*"$/.test(s)) {
    try {
      return { type: 'string', value: JSON.parse(s) as string };
    } catch {
      return { type: 'opaque', value: s };
    }
  }
  if (/^'(?:[^']|'')*'$/.test(s))
    return { type: 'string', value: s.slice(1, -1).replace(/''/g, "'") };
  if (/^[{[&*!]|(?:^|\s)[#]|:\s/.test(s)) return { type: 'opaque', value: s };
  return { type: 'string', value: s };
}
function stripBlockListItemComment(raw: string): string {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function parseFrontmatterProperties(raw: string | null): VaultPropertyEntry[] {
  if (raw === null) return [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const entries: VaultPropertyEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^([^\s:#][^:#]*):(?:\s*(.*))?$/.exec(lines[i]!);
    if (!match) continue;
    const key = match[1]!.trim(),
      value = match[2] ?? '';
    const continuation: string[] = [];
    while (
      i + 1 < lines.length &&
      (/^\s+/.test(lines[i + 1]!) ||
        /^\s*$/.test(lines[i + 1]!) ||
        (!value && /^[ \t]*#/.test(lines[i + 1]!)))
    )
      continuation.push(lines[++i]!);
    const meaningful = continuation.filter((x) => x.trim() && !/^[ \t]*#/.test(x));
    let type: VaultPropertyEntry['valueType'];
    let displayValue = value;
    let items: string[] | undefined;
    if (/^[|>][1-9+-]{0,2}(?:\s*#.*)?$/.test(value)) {
      type = 'block_scalar';
      displayValue = [value, ...continuation].join('\n');
    } else if (
      !value &&
      meaningful.length &&
      meaningful.every((x) => {
        const match = /^( +)-[ \t]+(.+)$/.exec(x);
        const first = /^( +)-[ \t]+(.+)$/.exec(meaningful[0]!);
        if (!match || !first || match[1] !== first[1]) return false;
        const item = stripBlockListItemComment(match[2]!);
        return (
          item.length > 0 &&
          !item.includes('[') &&
          !item.includes(']') &&
          !item.includes('{') &&
          !item.includes('}') &&
          !item.includes('&') &&
          !item.includes('*') &&
          !item.includes('!')
        );
      })
    ) {
      type = 'list';
      items = meaningful.map((x) => scalar(stripBlockListItemComment(x.replace(/^\s+-\s+/, ''))).value);
      displayValue = items.join(', ');
    } else if (/^\[.*\]$/.test(value) && !meaningful.length) {
      const parts = value.slice(1, -1).match(/(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,])+/g) ?? [];
      const parsed = parts.map(scalar);
      type = parsed.some((p) => p.type === 'opaque') ? 'opaque' : 'list';
      items = parsed.map((p) => p.value);
      displayValue = items.join(', ');
    } else if (meaningful.length) {
      type = 'opaque';
      displayValue = [value, ...continuation].join('\n');
    } else {
      const parsed = scalar(value);
      type = parsed.type;
      displayValue = parsed.value;
    }
    const isSystemKey = system.has(normalizePropertyKey(key));
    const isCourseMoc = isProtectedCourseMoc(key, value, type, displayValue);
    const isSystemBinding = isSystemKey || isCourseMoc;
    const isComplex = type === 'opaque' || type === 'block_scalar';
    const unsupportedTypeList = decodePropertyKey(key).toLowerCase() === 'type' && type === 'list';
    entries.push({
      key,
      valueType: type,
      displayValue,
      ...(items && type === 'list' ? { items } : {}),
      readonly: isSystemBinding || isComplex || unsupportedTypeList,
      ...(isSystemBinding ? { isSystemBinding: true } : {}),
      ...(isComplex ? { readonlyReason: 'Complex value' } : {}),
      ...(unsupportedTypeList ? { readonlyReason: 'Unsupported list value for type' } : {})
    });
  }
  const counts = new Map<string, number>();
  for (const e of entries)
    counts.set(decodePropertyKey(e.key), (counts.get(decodePropertyKey(e.key)) ?? 0) + 1);
  for (const e of entries)
    if ((counts.get(decodePropertyKey(e.key)) ?? 0) > 1) {
      e.valueType = 'opaque';
      e.readonly = true;
      e.readonlyReason = 'Duplicate key';
      delete e.items;
    }
  return entries;
}
function dissect(buffer: Buffer): { parts: DocumentParts; prefix: Buffer } {
  let text: string, reason: string | undefined;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    text = buffer.toString('utf8');
    reason = 'Invalid UTF-8';
  }
  const hasBom = text.startsWith('\ufeff');
  const content = hasBom ? text.slice(1) : text;
  const crlf = /\r\n/.test(content),
    lone = /(^|[^\r])\n|\r(?!\n)/.test(content);
  const hasMixedEol = (crlf && lone) || /\r(?!\n)/.test(content);
  if (hasMixedEol) reason = reason ?? 'Mixed or unsupported line endings';
  const eol = crlf ? '\r\n' : '\n';
  let frontmatterRaw: string | null = null;
  let body = content;
  let prefixText = hasBom ? '\ufeff' : '';
  const open = /^---[ \t]*(?:\r\n|\n|$)/.exec(content);
  if (open) {
    const rest = content.slice(open[0].length);
    const close = /^---[ \t]*(?:\r\n|\n|$)/m.exec(rest);
    if (!close) reason = reason ?? 'Unclosed frontmatter';
    else {
      frontmatterRaw = rest.slice(0, close.index);
      const end = open[0].length + close.index + close[0].length;
      prefixText += content.slice(0, end);
      body = content.slice(end);
    }
  }
  const parts: DocumentParts = {
    body: body.replace(/\r\n/g, '\n'),
    frontmatterRaw,
    hasFrontmatter: frontmatterRaw !== null,
    properties: parseFrontmatterProperties(frontmatterRaw),
    eol,
    hasBom,
    hasMixedEol,
    bodyStartOffset: prefixText.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    readOnly: !!reason,
    ...(reason ? { readOnlyReason: reason } : {})
  };
  return { parts, prefix: Buffer.from(prefixText) };
}
export function splitDocument(rawBuffer: Buffer): DocumentParts {
  return dissect(rawBuffer).parts;
}
export function hasProtectedSystemBinding(raw: string | null): boolean {
  return parseFrontmatterProperties(raw).some((p) => p.isSystemBinding === true);
}
/** Detect bindings under both the current codec and the legacy NotesVault parser. */
export function containsForgedSystemBinding(fullRawText: string): boolean {
  const parts = splitDocument(Buffer.from(fullRawText));
  if (hasProtectedSystemBinding(parts.frontmatterRaw)) return true;
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(fullRawText);
  if (!match || match.index !== 0) return false;
  return match[1]!.split(/\r?\n/).some((line) => {
    const field = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!field) return false;
    let value = field[2]!.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = String(JSON.parse(value));
      } catch {
        value = value.slice(1, -1);
      }
    }
    const key = field[1]!.toLowerCase();
    return system.has(key) || (key === 'type' && normalizeScalarValue(value) === COURSE_MOC);
  });
}
export function reassembleDocument(
  originalBuffer: Buffer,
  nextBody: string
): { buffer: Buffer; unchanged: boolean } {
  const { parts, prefix } = dissect(originalBuffer);
  if (parts.readOnly) throw new Error(parts.readOnlyReason);
  if (!parts.hasFrontmatter) {
    const introduced = splitDocument(Buffer.from(nextBody));
    if (introduced.hasFrontmatter && containsForgedSystemBinding(nextBody))
      throw new Error('Protected system binding cannot be introduced');
  }
  const buffer = Buffer.concat([
    prefix,
    ...(parts.hasFrontmatter && nextBody && !prefix.toString('utf8').endsWith('\n')
      ? [Buffer.from(parts.eol)]
      : []),
    Buffer.from(nextBody.replace(/\r\n/g, '\n').replace(/\n/g, parts.eol))
  ]);
  return { buffer, unchanged: buffer.equals(originalBuffer) };
}
export const frontmatterCodec: FrontmatterCodecPort = {
  splitDocument,
  hasProtectedSystemBinding,
  reassembleDocument: (original, body) => reassembleDocument(original, body).buffer
};
