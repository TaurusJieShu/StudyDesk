import * as frontmatterCodec from './frontmatterCodec';
import type { VaultPropertyEntry } from '../../shared/vaultWorkspace';

export type FrontmatterPatchOp =
  | { op: 'set_scalar'; key: string; value: string | number | boolean | null }
  | { op: 'set_list'; key: string; items: string[] }
  | { op: 'add_property'; key: string; valueType: 'string' | 'list'; value: string | string[] }
  | { op: 'delete_property'; key: string };

export type FrontmatterPatchResult =
  | { ok: true; buffer: Buffer; unchanged: boolean }
  | { ok: false; code: 'unsafe_yaml'; error: string };

type EntryKind = 'scalar' | 'flow_list' | 'block_list' | 'unsafe';

type ScalarValue =
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'boolean'; value: boolean }
  | { type: 'null'; value: null };

interface LineInfo {
  text: string;
  start: number;
  contentEnd: number;
  end: number;
}

interface ParsedEntry {
  rawKey: string;
  key: string;
  kind: EntryKind;
  start: number;
  lineEnd: number;
  ownedEnd: number;
  valueStart: number;
  valueEnd: number;
  hasExplicitValue: boolean;
  hasTrailingComment: boolean;
  rawToken: string;
  indent: string;
  childLines: LineInfo[];
  scalar: ScalarValue | null;
  listValues: ScalarValue[] | null;
}

interface ValueClassification {
  kind: EntryKind;
  indent: string;
  childLines: LineInfo[];
  scalar: ScalarValue | null;
  listValues: ScalarValue[] | null;
}

type ScanResult = { ok: true; entries: ParsedEntry[] } | { ok: false; error: string };

interface Edit {
  start: number;
  end: number;
  text: string;
}

type Expectation =
  { kind: 'present'; value: string | number | boolean | null | string[] } | { kind: 'deleted' };

const SYSTEM_KEYS = new Set([
  'studydesk',
  'distill_task_id',
  'distill_pack_id',
  'distill_task_ids',
  'distill_pack_ids',
  'distill_source_urls'
]);
const COURSE_MOC = 'course_moc';
const NEW_KEY_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const UNSAFE_RESULT_CODES = new Set(['set_scalar', 'set_list', 'add_property', 'delete_property']);

function fail(error: string): FrontmatterPatchResult {
  return { ok: false, code: 'unsafe_yaml', error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSystemKeyName(key: string): boolean {
  return SYSTEM_KEYS.has(key.toLowerCase());
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidRequestedKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key === key.trim() &&
    !hasControlChars(key) &&
    !/['":]/.test(key)
  );
}

function splitLines(raw: string, eol: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const next = raw.indexOf(eol, pos);
    if (next === -1) {
      lines.push({ text: raw.slice(pos), start: pos, contentEnd: raw.length, end: raw.length });
      break;
    }
    lines.push({
      text: raw.slice(pos, next),
      start: pos,
      contentEnd: next,
      end: next + eol.length
    });
    pos = next + eol.length;
  }
  return lines;
}

function isBlank(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

function commentIndex(text: string, from: number): number {
  let quote: "'" | '"' | null = null;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === from || /[ \t]/.test(text[i - 1]!))) return i;
  }
  return -1;
}

function readKeyToken(text: string): { key: string; colon: number } | null {
  if (!text || /[ \t]/.test(text[0]!)) return null;
  if (text[0] === "'") {
    for (let i = 1; i < text.length; i++) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        const key = text.slice(1, i).replace(/''/g, "'");
        const match = /^[ \t]*:(?=[ \t]|$)/.exec(text.slice(i + 1));
        if (!match || !key) return null;
        return { key, colon: i + match[0].length };
      }
    }
    return null;
  }
  if (text[0] === '"') {
    for (let i = 1; i < text.length; i++) {
      if (text[i] === '\\') {
        i++;
        continue;
      }
      if (text[i] === '"') {
        const raw = text.slice(0, i + 1);
        const match = /^[ \t]*:(?=[ \t]|$)/.exec(text.slice(i + 1));
        if (!match) return null;
        try {
          const key: unknown = JSON.parse(raw);
          if (typeof key !== 'string' || !key) return null;
          return { key, colon: i + match[0].length };
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  if (colon + 1 < text.length && text[colon + 1] !== ' ' && text[colon + 1] !== '\t') {
    return null;
  }
  const key = text.slice(0, colon).trim();
  if (!key || /[:[\]{}&*!|>'"%@`,#]/.test(key)) return null;
  if (/^[-?]/.test(key) || key.includes('<<')) return null;
  if (/\s/.test(key[0]!) || /\s$/.test(key)) return null;
  return { key, colon };
}

function parseSimpleScalar(raw: string): ScalarValue | null {
  if (!raw || raw !== raw.trim()) return null;
  if (raw[0] === "'") {
    if (!/^'(?:[^']|'')*'$/.test(raw)) return null;
    return { type: 'string', value: raw.slice(1, -1).replace(/''/g, "'") };
  }
  if (raw[0] === '"') {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(raw)) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === 'string' ? { type: 'string', value: parsed } : null;
    } catch {
      return null;
    }
  }
  if (/^(?:null|~)$/i.test(raw)) return { type: 'null', value: null };
  if (/^(?:true|false)$/i.test(raw)) {
    return { type: 'boolean', value: raw.toLowerCase() === 'true' };
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
    const num = Number(raw);
    return Number.isFinite(num) ? { type: 'number', value: num } : null;
  }
  if (/^[[\]{}#&*!|>'"%@`,?]/.test(raw)) return null;
  if (/^[-:](?:\s|$)/.test(raw) || raw.endsWith(':')) return null;
  if (/:\s/.test(raw) || /(?:^|\s)#/.test(raw)) return null;
  if (/[[\]{}]/.test(raw) || raw.includes('<<')) return null;
  if (/(?:^|[\s,])[&*!]/.test(raw)) return null;
  if (hasControlChars(raw) || raw.includes('\u2028') || raw.includes('\u2029')) return null;
  return { type: 'string', value: raw };
}

function parseFlowList(raw: string): ScalarValue[] | null {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return null;
  const inner = raw.slice(1, -1);
  if (!inner.trim()) return [];

  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (inner[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return null;
    if (ch === '#' && (i === 0 || /[ \t]/.test(inner[i - 1]!))) return null;
    if (/[&*!|>@`%]/.test(ch)) {
      const prev = i === 0 ? '' : inner[i - 1]!;
      if (i === 0 || /[\s,]/.test(prev)) return null;
    }
    if (ch === ',') {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null) return null;
  parts.push(inner.slice(start));

  if (parts[parts.length - 1]!.trim() === '') parts.pop();
  if (!parts.length) return [];
  const values: ScalarValue[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const scalar = parseSimpleScalar(trimmed);
    if (!scalar) return null;
    values.push(scalar);
  }
  return values;
}

function hasReferenceNodeSyntax(valueText: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < valueText.length; i++) {
    const ch = valueText[i]!;
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (valueText[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '&' || ch === '*' || ch === '!') {
      const prev = i === 0 ? '' : valueText[i - 1]!;
      const next = valueText[i + 1] ?? '';
      if ((i === 0 || prev === '[' || prev === ',') && next && !/[ \t,[\]{}]/.test(next)) {
        return true;
      }
    }
  }
  return false;
}

function unsafeClassification(): ValueClassification {
  return { kind: 'unsafe', indent: '', childLines: [], scalar: null, listValues: null };
}

function classifyValue(valueText: string, continuation: LineInfo[]): ValueClassification {
  if (/^[|>][1-9+-]{0,2}$/.test(valueText)) return unsafeClassification();

  if (valueText === '') {
    if (continuation.length === 0) {
      return {
        kind: 'scalar',
        indent: '',
        childLines: [],
        scalar: { type: 'null', value: null },
        listValues: null
      };
    }
    const firstMatch = /^( +)-[ \t]+(.+)$/.exec(continuation[0]!.text);
    if (continuation.length !== continuation.filter((line) => !isBlank(line.text)).length) {
      return unsafeClassification();
    }
    if (!firstMatch) return unsafeClassification();

    const indent = firstMatch[1]!;
    const items: ScalarValue[] = [];
    for (const line of continuation) {
      const match = /^( +)-[ \t]+(.+)$/.exec(line.text);
      if (!match || match[1] !== indent || commentIndex(match[2]!, 0) !== -1) {
        return unsafeClassification();
      }
      const scalar = parseSimpleScalar(match[2]!.trim());
      if (!scalar) return unsafeClassification();
      items.push(scalar);
    }
    return {
      kind: 'block_list',
      indent,
      childLines: continuation,
      scalar: null,
      listValues: items
    };
  }

  if (continuation.some((line) => !isBlank(line.text))) return unsafeClassification();
  if (valueText.startsWith('[')) {
    const values = parseFlowList(valueText);
    return values
      ? { kind: 'flow_list', indent: '', childLines: [], scalar: null, listValues: values }
      : unsafeClassification();
  }
  const scalar = parseSimpleScalar(valueText);
  return scalar
    ? { kind: 'scalar', indent: '', childLines: [], scalar, listValues: null }
    : unsafeClassification();
}

function scanFrontmatter(raw: string, eol: string): ScanResult {
  const lines = splitLines(raw, eol);
  const entries: ParsedEntry[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line.text) || line.text.startsWith('#')) {
      i++;
      continue;
    }
    if (/^[ \t]/.test(line.text)) {
      return { ok: false, error: 'Unexpected indented line with ambiguous YAML ownership' };
    }
    if (/^-(?:[ \t]|$)/.test(line.text)) {
      return { ok: false, error: 'Unindented block sequence has ambiguous boundaries' };
    }
    if (/^(?:<<|%|@|`|\.{3}(?:\s|$)|-{3}(?:\s|$))/.test(line.text)) {
      return { ok: false, error: 'Unsupported YAML directive, document marker, or merge key' };
    }

    const token = readKeyToken(line.text);
    if (!token) return { ok: false, error: `Unsupported or ambiguous YAML key line: ${line.text}` };
    if (token.key === '<<') {
      return { ok: false, error: 'YAML merge keys (<<) are not supported' };
    }

    let valueStartRel = token.colon + 1;
    while (valueStartRel < line.text.length && /[ \t]/.test(line.text[valueStartRel]!)) {
      valueStartRel++;
    }
    const commentRel = commentIndex(line.text, valueStartRel);
    let valueEndRel = commentRel === -1 ? line.text.length : commentRel;
    while (valueEndRel > valueStartRel && /[ \t]/.test(line.text[valueEndRel - 1]!)) {
      valueEndRel--;
    }
    const valueText = line.text.slice(valueStartRel, valueEndRel);
    const spanStartRel = valueText === '' ? token.colon + 1 : valueStartRel;
    const spanEndRel =
      valueText === '' ? (commentRel === -1 ? line.text.length : commentRel) : valueEndRel;

    const continuation: LineInfo[] = [];
    let nextIndex = i + 1;
    while (nextIndex < lines.length) {
      const candidate = lines[nextIndex]!;
      if (isBlank(candidate.text) || /^[ \t]/.test(candidate.text)) {
        continuation.push(candidate);
        nextIndex++;
      } else {
        break;
      }
    }

    let ownedContinuation = continuation;
    if (valueText === '') {
      let lastNonBlank = -1;
      for (let c = 0; c < continuation.length; c++) {
        if (!isBlank(continuation[c]!.text)) lastNonBlank = c;
      }
      ownedContinuation = lastNonBlank === -1 ? [] : continuation.slice(0, lastNonBlank + 1);
    }
    if (hasReferenceNodeSyntax(valueText)) {
      return { ok: false, error: `YAML anchors, aliases, or tags are not supported: ${token.key}` };
    }

    const classified = classifyValue(valueText, ownedContinuation);
    const lastChild = classified.childLines[classified.childLines.length - 1];
    entries.push({
      rawKey: line.text.slice(0, token.colon).trim(),
      key: token.key,
      kind: classified.kind,
      start: line.start,
      lineEnd: line.end,
      ownedEnd: lastChild ? lastChild.end : line.end,
      valueStart: line.start + spanStartRel,
      valueEnd: line.start + spanEndRel,
      hasExplicitValue: valueText !== '',
      hasTrailingComment: commentRel !== -1,
      rawToken: valueText,
      indent: classified.indent,
      childLines: classified.childLines,
      scalar: classified.scalar,
      listValues: classified.listValues
    });
    i = nextIndex;
  }

  const exactCounts = new Map<string, number>();
  const lowerCounts = new Map<string, number>();
  for (const entry of entries) {
    exactCounts.set(entry.key, (exactCounts.get(entry.key) ?? 0) + 1);
    const lower = entry.key.toLowerCase();
    lowerCounts.set(lower, (lowerCounts.get(lower) ?? 0) + 1);
  }
  for (const entry of entries) {
    if (isSystemKeyName(entry.key) || entry.key.toLowerCase() === 'type') {
      if ((lowerCounts.get(entry.key.toLowerCase()) ?? 0) > 1) {
        return { ok: false, error: `Duplicate or ambiguous protected key: ${entry.key}` };
      }
    }
  }

  return {
    ok: true,
    entries: entries.map((entry) =>
      (exactCounts.get(entry.key) ?? 0) > 1 ? { ...entry, kind: 'unsafe' as const } : entry
    )
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isFiniteScalarValue(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function encodeScalar(value: string | number | boolean | null): string {
  return typeof value === 'string' ? quoteString(value) : String(value);
}

function quoteString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function encodeFlowList(items: string[]): string {
  return `[${items.map((item) => quoteString(item)).join(', ')}]`;
}

function scalarMatches(
  scalar: ScalarValue | null,
  value: string | number | boolean | null
): boolean {
  if (!scalar) return false;
  if (value === null) return scalar.type === 'null';
  if (typeof value === 'string') return scalar.type === 'string' && scalar.value === value;
  if (typeof value === 'number') return scalar.type === 'number' && scalar.value === value;
  return scalar.type === 'boolean' && scalar.value === value;
}

function scalarTokenEquals(entry: ParsedEntry, value: string | number | boolean | null): boolean {
  if (!entry.hasExplicitValue || !scalarMatches(entry.scalar, value)) return false;
  if (typeof value === 'string') {
    if (entry.rawToken.startsWith('"') || entry.rawToken.startsWith("'")) return true;
    return !/^(?:0[xob]|0\d|\d{4}-\d{2}-\d{2})/i.test(entry.rawToken);
  }
  return true;
}

function listMatches(list: ScalarValue[] | null, items: string[]): boolean {
  if (!list || list.length !== items.length) return false;
  return list.every((item, index) => item.type === 'string' && item.value === items[index]);
}

function isCourseMocValue(value: string): boolean {
  return value.trim().toLowerCase() === COURSE_MOC;
}

function entryIsCourseMoc(entry: ParsedEntry): boolean {
  if (entry.key.toLowerCase() !== 'type') return false;
  if (entry.scalar?.type === 'string' && isCourseMocValue(entry.scalar.value)) return true;
  if (entry.kind === 'unsafe') return true;
  return false;
}

function opForgesCourseMocType(op: FrontmatterPatchOp): boolean {
  if (op.key.toLowerCase() !== 'type') return false;
  if (op.op === 'set_scalar') return typeof op.value === 'string' && isCourseMocValue(op.value);
  if (op.op === 'add_property' && op.valueType === 'string' && typeof op.value === 'string') {
    return isCourseMocValue(op.value);
  }
  return false;
}

function comparableUntouchedProperties(properties: VaultPropertyEntry[]) {
  return properties.map((p) => ({
    key: p.key,
    valueType: p.valueType,
    displayValue:
      p.valueType === 'block_scalar' ? p.displayValue.replace(/(?:\r\n|\n)+$/, '') : p.displayValue,
    items: p.items ?? null,
    readonly: p.readonly,
    readonlyReason: p.readonlyReason ?? null,
    isSystemBinding: p.isSystemBinding ?? false
  }));
}

function systemBindingFingerprints(raw: string | null): string {
  if (raw === null) return '[]';
  const rows = frontmatterCodec
    .parseFrontmatterProperties(raw)
    .filter(
      (p) =>
        SYSTEM_KEYS.has(p.key.trim().toLowerCase()) ||
        (p.key === 'type' && p.displayValue === 'course_moc')
    )
    .map((p) => [p.key, p.valueType, p.displayValue]);
  return JSON.stringify(rows);
}

function applyEdits(raw: string, edits: Edit[]): string {
  const ordered = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < ordered.length; i++) {
    const higher = ordered[i - 1]!;
    const lower = ordered[i]!;
    if (lower.end > higher.start) {
      throw new Error('Overlapping frontmatter patch spans');
    }
  }
  let next = raw;
  for (const edit of ordered) {
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  }
  return next;
}

function collectSystemRows(
  raw: string,
  entries: ParsedEntry[]
): Array<{ key: string; text: string }> {
  return entries
    .filter((entry) => isSystemKeyName(entry.key) || entryIsCourseMoc(entry))
    .map((entry) => ({
      key: entry.key.toLowerCase(),
      text: raw.slice(entry.start, entry.lineEnd)
    }));
}

function validateOperation(
  op: unknown,
  original: ReturnType<typeof frontmatterCodec.splitDocument>,
  entries: ParsedEntry[],
  seenTargets: Set<string>
): string | null {
  if (!isRecord(op) || typeof op.op !== 'string') return 'Invalid operation';
  if (!UNSAFE_RESULT_CODES.has(op.op)) return `Unsupported operation: ${op.op}`;
  if (!isValidRequestedKey(op.key)) return 'Invalid operation key';

  if (SYSTEM_KEYS.has(op.key.toLowerCase())) {
    return `System binding property is locked: ${op.key}`;
  }
  if (seenTargets.has(op.key)) return `Duplicate operation target in batch: ${op.key}`;
  seenTargets.add(op.key);

  if (op.op === 'set_scalar' && !isFiniteScalarValue(op.value)) {
    return `Invalid scalar value for ${op.key}`;
  }
  if (op.op === 'set_list' && !isStringArray(op.items)) {
    return `Invalid list items for ${op.key}`;
  }
  if (op.op === 'add_property') {
    if (op.valueType !== 'string' && op.valueType !== 'list')
      return `Invalid valueType for ${op.key}`;
    if (op.valueType === 'string' && typeof op.value !== 'string') {
      return `Invalid string value for ${op.key}`;
    }
    if (op.valueType === 'list' && !isStringArray(op.value)) {
      return `Invalid list value for ${op.key}`;
    }
  }

  const typed = op as unknown as FrontmatterPatchOp;
  if (opForgesCourseMocType(typed)) return 'Cannot forge protected type: course_moc binding';
  if (
    typed.key.toLowerCase() === 'type' &&
    (typed.op === 'set_list' || (typed.op === 'add_property' && typed.valueType !== 'string'))
  ) {
    return 'type property cannot be patched with list values';
  }

  if (!original.hasFrontmatter && typed.op !== 'add_property') {
    return `Cannot ${typed.op} on a document without frontmatter`;
  }

  const exactMatches = entries.filter((entry) => entry.key === typed.key);
  const typeMatches = entries.filter((entry) => entry.key.toLowerCase() === 'type');

  if (typed.op === 'add_property') {
    if (!NEW_KEY_PATTERN.test(typed.key)) return `Unsafe property key: ${typed.key}`;
    if (exactMatches.length > 0) return `Property already exists: ${typed.key}`;
    if (typed.key.toLowerCase() === 'type' && typeMatches.length > 0) {
      return `Type property already exists in another form: ${typed.key}`;
    }
    return null;
  }

  if (exactMatches.length > 1) return `Duplicate property cannot be patched: ${typed.key}`;
  if (exactMatches.length === 0) {
    if (typed.key.toLowerCase() === 'type' && typeMatches.some(entryIsCourseMoc)) {
      return 'Protected type: course_moc property cannot be modified or deleted';
    }
    return `Property does not exist: ${typed.key}`;
  }

  const entry = exactMatches[0]!;
  if (typed.key.toLowerCase() === 'type') {
    if (
      typeMatches.some((candidate) => entryIsCourseMoc(candidate) || candidate.kind === 'unsafe')
    ) {
      return 'Protected type: course_moc property cannot be modified or deleted';
    }
  }
  if (entry.kind === 'unsafe') {
    return `Property has unsafe or complex YAML structure: ${typed.key}`;
  }
  if (typed.op === 'set_scalar' && entry.kind !== 'scalar') {
    return `set_scalar target is not a simple scalar: ${typed.key}`;
  }
  if (typed.op === 'set_list' && entry.kind !== 'flow_list' && entry.kind !== 'block_list') {
    return `set_list target is not a simple flat string list: ${typed.key}`;
  }
  return null;
}

export function patchFrontmatterBytes(
  originalBuffer: Buffer,
  operations: FrontmatterPatchOp[]
): FrontmatterPatchResult {
  try {
    if (!Buffer.isBuffer(originalBuffer)) return fail('Input must be a Buffer');
    if (!Array.isArray(operations)) return fail('Operations must be an array');
    if (operations.length === 0) {
      return { ok: true, buffer: originalBuffer, unchanged: true };
    }

    const original = frontmatterCodec.splitDocument(originalBuffer);
    if (original.readOnly) {
      return fail(original.readOnlyReason ?? 'Document frontmatter is read-only');
    }

    const raw = original.frontmatterRaw ?? '';
    const scanned = scanFrontmatter(raw, original.eol);
    if (!scanned.ok) return fail(scanned.error);
    const entries = scanned.entries;

    const seenTargets = new Set<string>();
    for (const op of operations) {
      const error = validateOperation(op, original, entries, seenTargets);
      if (error) return fail(error);
    }

    const edits: Edit[] = [];
    const appendLines: string[] = [];
    const changedRawKeys = new Set<string>();
    const expected = new Map<string, Expectation>();
    let hasChanges = false;

    for (const op of operations) {
      if (op.op === 'add_property') {
        const encoded =
          op.valueType === 'string'
            ? encodeScalar(op.value as string)
            : encodeFlowList(op.value as string[]);
        const line = `${op.key}: ${encoded}`;
        appendLines.push(line);
        changedRawKeys.add(op.key);
        expected.set(op.key, {
          kind: 'present',
          value: op.valueType === 'string' ? (op.value as string) : [...(op.value as string[])]
        });
        hasChanges = true;
        continue;
      }

      const entry = entries.find((candidate) => candidate.key === op.key)!;
      changedRawKeys.add(entry.rawKey);

      if (op.op === 'delete_property') {
        edits.push({ start: entry.start, end: entry.ownedEnd, text: '' });
        expected.set(op.key, { kind: 'deleted' });
        hasChanges = true;
        continue;
      }

      if (op.op === 'set_scalar') {
        const value = op.value;
        if (scalarTokenEquals(entry, value)) {
          expected.set(op.key, { kind: 'present', value });
          continue;
        }
        const encoded = encodeScalar(value);
        edits.push({
          start: entry.valueStart,
          end: entry.valueEnd,
          text: entry.hasExplicitValue
            ? encoded
            : ` ${encoded}${entry.hasTrailingComment ? ' ' : ''}`
        });
        expected.set(op.key, { kind: 'present', value });
        hasChanges = true;
        continue;
      }

      if (op.op === 'set_list') {
        if (listMatches(entry.listValues, op.items)) {
          expected.set(op.key, { kind: 'present', value: [...op.items] });
          continue;
        }
        if (entry.kind === 'flow_list') {
          edits.push({
            start: entry.valueStart,
            end: entry.valueEnd,
            text: encodeFlowList(op.items)
          });
        } else {
          const firstChild = entry.childLines[0]!;
          const lastChild = entry.childLines[entry.childLines.length - 1]!;
          if (op.items.length > 0) {
            const replacement = op.items
              .map((item) => `${entry.indent}- ${encodeScalar(item)}`)
              .join(original.eol);
            edits.push({ start: firstChild.start, end: lastChild.contentEnd, text: replacement });
          } else {
            edits.push({
              start: entry.valueStart,
              end: entry.valueEnd,
              text: ` []${entry.hasTrailingComment ? ' ' : ''}`
            });
            edits.push({ start: firstChild.start, end: lastChild.end, text: '' });
          }
        }
        expected.set(op.key, { kind: 'present', value: [...op.items] });
        hasChanges = true;
      }
    }

    if (!hasChanges) {
      return { ok: true, buffer: originalBuffer, unchanged: true };
    }
    if (appendLines.length > 0) {
      const text = appendLines.map((line) => `${line}${original.eol}`).join('');
      edits.push({ start: raw.length, end: raw.length, text });
    }

    let result: Buffer;
    if (original.hasFrontmatter) {
      const nextRaw = applyEdits(raw, edits);
      const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        originalBuffer
      );
      const content = original.hasBom ? decoded.slice(1) : decoded;
      const open = /^---[ \t]*(?:\r\n|\n|$)/.exec(content);
      if (!open) return fail('Frontmatter opening delimiter not found');
      const fmCharStart = open[0].length;
      if (content.slice(fmCharStart, fmCharStart + raw.length) !== raw) {
        return fail('Frontmatter byte offset mismatch');
      }

      const prefixLength =
        (original.hasBom ? 3 : 0) + Buffer.byteLength(content.slice(0, fmCharStart), 'utf8');
      const rawByteLength = Buffer.byteLength(raw, 'utf8');
      const prefix = originalBuffer.subarray(0, prefixLength);
      const rawBytes = originalBuffer.subarray(prefixLength, prefixLength + rawByteLength);
      const suffix = originalBuffer.subarray(prefixLength + rawByteLength);
      if (rawBytes.toString('utf8') !== raw) return fail('Frontmatter slice byte mismatch');
      result = Buffer.concat([prefix, Buffer.from(nextRaw, 'utf8'), suffix]);
    } else {
      const eol = original.eol;
      const header = `---${eol}${appendLines.map((line) => `${line}${eol}`).join('')}---${eol}`;
      const bomLength = original.hasBom ? 3 : 0;
      result = Buffer.concat([
        originalBuffer.subarray(0, bomLength),
        Buffer.from(header, 'utf8'),
        originalBuffer.subarray(bomLength)
      ]);
    }

    const check = frontmatterCodec.splitDocument(result);
    if (check.readOnly) {
      return fail(`Post-patch document became read-only: ${check.readOnlyReason ?? ''}`);
    }
    if (!check.hasFrontmatter || check.frontmatterRaw === null) {
      return fail('Post-patch document lost frontmatter');
    }
    if (
      check.hasBom !== original.hasBom ||
      check.eol !== original.eol ||
      check.body !== original.body
    ) {
      return fail('Post-patch validation failed: BOM, EOL, or body changed');
    }

    const nextScanned = scanFrontmatter(check.frontmatterRaw, check.eol);
    if (!nextScanned.ok) return fail(`Post-patch YAML structure unsafe: ${nextScanned.error}`);

    for (const [key, expectation] of expected) {
      const found = nextScanned.entries.filter((candidate) => candidate.key === key);
      if (expectation.kind === 'deleted') {
        if (found.length !== 0) return fail(`Deleted property still present after patch: ${key}`);
        continue;
      }
      if (found.length !== 1) {
        return fail(`Expected one patched property ${key}, found ${found.length}`);
      }
      const target = found[0]!;
      if (Array.isArray(expectation.value)) {
        if (!listMatches(target.listValues, expectation.value)) {
          return fail(`Post-patch list value mismatch for ${key}`);
        }
      } else if (!scalarMatches(target.scalar, expectation.value)) {
        return fail(`Post-patch scalar value mismatch for ${key}`);
      }
    }

    const untouchedBefore = original.properties.filter((p) => !changedRawKeys.has(p.key));
    const untouchedAfter = check.properties.filter((p) => !changedRawKeys.has(p.key));
    if (
      JSON.stringify(comparableUntouchedProperties(untouchedBefore)) !==
      JSON.stringify(comparableUntouchedProperties(untouchedAfter))
    ) {
      return fail('Post-patch validation failed: an untouched property changed');
    }

    if (original.hasFrontmatter) {
      const beforeSegments = entries
        .filter((entry) => !changedRawKeys.has(entry.rawKey))
        .map((entry) => ({
          rawKey: entry.rawKey,
          key: entry.key,
          text: raw.slice(entry.start, entry.ownedEnd)
        }));
      const afterSegments = nextScanned.entries
        .filter((entry) => !changedRawKeys.has(entry.rawKey))
        .map((entry) => ({
          rawKey: entry.rawKey,
          key: entry.key,
          text: check.frontmatterRaw!.slice(entry.start, entry.ownedEnd)
        }));
      if (JSON.stringify(beforeSegments) !== JSON.stringify(afterSegments)) {
        return fail('Post-patch validation failed: untouched property bytes or order changed');
      }
    }

    if (
      JSON.stringify(collectSystemRows(raw, entries)) !==
      JSON.stringify(collectSystemRows(check.frontmatterRaw, nextScanned.entries))
    ) {
      return fail('Post-patch validation failed: system binding field changed');
    }
    if (
      systemBindingFingerprints(original.frontmatterRaw) !==
      systemBindingFingerprints(check.frontmatterRaw)
    ) {
      return fail('Post-patch validation failed: protected system binding changed');
    }

    return { ok: true, buffer: result, unchanged: result.equals(originalBuffer) };
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Unexpected frontmatter patch failure');
  }
}
