import type { StudyDeskSettings } from '../shared/settings';

const YAML_HEADER = [
  '# StudyDesk user configuration (auto-synced with in-app Settings)',
  '# File permissions are restricted to 0600 when API keys are saved.',
  "# Browser login cookies are NEVER stored here; they remain in Chromium's native persist:course partition."
] as const;

const YAML_INDICATOR_CHARS = new Set([
  '-',
  '?',
  ':',
  ',',
  '[',
  ']',
  '{',
  '}',
  '#',
  '&',
  '*',
  '!',
  '|',
  '>',
  "'",
  '"',
  '%',
  '@',
  '`'
]);

const YAML_RESERVED_WORDS = new Set([
  'true',
  'false',
  'null',
  '~',
  'yes',
  'no',
  'on',
  'off',
  'y',
  'n'
]);

const YAML_SPECIAL_CHAR_SET = new Set([
  ':',
  '#',
  '"',
  "'",
  '\\',
  '[',
  ']',
  '{',
  '}',
  ',',
  '&',
  '*',
  '!',
  '|',
  '>',
  '%',
  '@',
  '`'
]);

const NUMERIC_PATTERN =
  /^[-+]?(?:(?:(?:\d[\d_]*)(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+|\.inf|\.nan)$/i;

const SIMPLE_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

type UnknownRecord = Record<string, unknown>;

interface YamlLine {
  indent: number;
  text: string;
  /** 1-based physical line number in the original document. */
  line: number;
}

export type SettingsYamlIssueCode =
  | 'tab-indent'
  | 'indent'
  | 'duplicate-key'
  | 'unrecognized-line'
  | 'unterminated-quote'
  | 'unterminated-flow'
  | 'endpoint-damaged';

export interface SettingsYamlIssue {
  line: number;
  code: SettingsYamlIssueCode;
  message: string;
}

export type SettingsEndpointPath = 'asr.openai' | 'llm' | 'embedding';

export interface SettingsEndpointDamage {
  line: number;
  field: string;
}

export interface SettingsEndpointScan {
  damaged: Map<SettingsEndpointPath, SettingsEndpointDamage>;
  fieldLines: Map<SettingsEndpointPath, Map<string, number>>;
}

export interface SettingsYamlStrictResult {
  value: Record<string, unknown>;
  issues: SettingsYamlIssue[];
}

interface ParseContext {
  issues: SettingsYamlIssue[];
}

/**
 * Keys whose values are always strings in StudyDesk settings. Bare numeric or
 * boolean-looking text (e.g. an all-digit `apiKey` or `model`) is kept verbatim
 * instead of being coerced to a number and silently dropped back to defaults.
 */
const STRING_VALUE_KEYS = new Set([
  'vaultDir',
  'mode',
  'provider',
  'baseUrl',
  'apiKey',
  'model',
  'language',
  'brandLogo',
  'defaultSplitOrientation',
  'contentProfile',
  'defaultDetectionMode',
  'defaultSensitivity',
  'localVideoHostingMode',
  'hiddenModules'
]);

const STRING_SEQUENCE_KEYS = new Set(['customTerms', 'hiddenModules']);

/**
 * Optional defaults stay in memory when omitted from YAML. Auto-serializing
 * them would make an old file round-trip into a different settings object.
 */
const OMITTED_DEFAULT_KEYS = new Set(['contentUseAdvanced', 'frameFeedbackEnabled']);

function isNonEmptyShortcutsRecord(key: string, value: UnknownRecord): boolean {
  return key === 'shortcuts' && Object.keys(value).length > 0;
}

function reportIssue(
  ctx: ParseContext | null,
  line: number,
  code: SettingsYamlIssueCode,
  message: string
): void {
  if (!ctx) return;
  if (ctx.issues.some((issue) => issue.line === line && issue.code === code)) return;
  ctx.issues.push({ line, code, message });
}

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasSerializableEntries(record: UnknownRecord): boolean {
  return Object.values(record).some((value) => value !== undefined);
}

function hasSpecialChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (YAML_SPECIAL_CHAR_SET.has(char)) return true;
  }
  return false;
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function needsQuotes(value: string): boolean {
  if (value.length === 0) return true;
  if (value !== value.trim()) return true;
  if (YAML_INDICATOR_CHARS.has(value.charAt(0))) return true;
  if (value === '---' || value === '...') return true;
  if (hasControlChar(value)) return true;
  if (hasSpecialChar(value)) return true;
  if (YAML_RESERVED_WORDS.has(value.toLowerCase())) return true;
  if (NUMERIC_PATTERN.test(value)) return true;
  return false;
}

function formatString(value: string): string {
  return needsQuotes(value) ? JSON.stringify(value) : value;
}

function formatKey(key: string): string {
  if (
    SIMPLE_KEY_PATTERN.test(key) &&
    !YAML_RESERVED_WORDS.has(key.toLowerCase()) &&
    !NUMERIC_PATTERN.test(key)
  ) {
    return key;
  }
  return JSON.stringify(key);
}

function formatScalar(value: unknown): string {
  if (typeof value === 'string') return formatString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'bigint') return String(value);
  return 'null';
}

function formatDiagnosticField(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '(未知字段)';
  return trimAscii(trimmed, 80) || '(未知字段)';
}

function trimAscii(value: string, max: number): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    out += char;
    if (out.length >= max) break;
  }
  return out;
}

function appendSequence(lines: string[], items: unknown[], indent: number): void {
  const pad = ' '.repeat(indent);
  for (const item of items) {
    if (typeof item === 'string') {
      lines.push(`${pad}- ${JSON.stringify(item)}`);
      continue;
    }
    if (Array.isArray(item)) {
      if (item.length === 0) {
        lines.push(`${pad}- []`);
      } else {
        lines.push(`${pad}-`);
        appendSequence(lines, item, indent + 2);
      }
      continue;
    }
    if (isRecord(item)) {
      if (hasSerializableEntries(item)) {
        lines.push(`${pad}-`);
        appendMapping(lines, item, indent + 2);
      } else {
        lines.push(`${pad}- {}`);
      }
      continue;
    }
    lines.push(`${pad}- ${formatScalar(item)}`);
  }
}

function appendMapping(lines: string[], record: UnknownRecord, indent: number): void {
  const pad = ' '.repeat(indent);
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || (OMITTED_DEFAULT_KEYS.has(key) && value === false)) continue;
    const head = `${pad}${formatKey(key)}:`;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${head} []`);
      } else {
        lines.push(head);
        appendSequence(lines, value, indent + 2);
      }
      continue;
    }
    if (isRecord(value)) {
      if (key === 'shortcuts' && !isNonEmptyShortcutsRecord(key, value)) continue;
      if (hasSerializableEntries(value)) {
        lines.push(head);
        appendMapping(lines, value, indent + 2);
      } else {
        lines.push(`${head} {}`);
      }
      continue;
    }
    lines.push(`${head} ${formatScalar(value)}`);
  }
}

export function serializeSettingsYaml(settings: StudyDeskSettings): string {
  const lines: string[] = [...YAML_HEADER, ''];
  appendMapping(lines, settings as unknown as UnknownRecord, 0);
  const body = lines.join('\n').replace(/\n+$/, '');
  return `${body}\n`;
}

function expandLeadingTabs(line: string): string {
  let index = 0;
  let spaces = 0;
  while (index < line.length) {
    const char = line.charAt(index);
    if (char === ' ') {
      spaces += 1;
    } else if (char === '\t') {
      spaces += 2;
    } else {
      break;
    }
    index += 1;
  }
  return `${' '.repeat(spaces)}${line.slice(index)}`;
}

function stripInlineComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (char === "'") {
        if (text.charAt(index + 1) === "'") {
          index += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (char === '"') {
      inDouble = true;
    } else if (char === "'") {
      inSingle = true;
    } else if (char === '#' && (index === 0 || /\s/.test(text.charAt(index - 1)))) {
      return text.slice(0, index);
    }
  }
  return text;
}

function tokenizeYaml(content: string, ctx: ParseContext | null = null): YamlLine[] {
  const lines: YamlLine[] = [];
  const rawLines = content.split('\n');
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index] ?? '';
    const lineNumber = index + 1;
    const leading = /^[ \t]*/.exec(rawLine)?.[0] ?? '';
    if (leading.includes('\t')) {
      reportIssue(ctx, lineNumber, 'tab-indent', '缩进不能使用 Tab，请改用空格');
    }
    const expanded = expandLeadingTabs(rawLine);
    let indent = 0;
    while (indent < expanded.length && expanded.charAt(indent) === ' ') indent += 1;
    const body = expanded.slice(indent);
    if (!body) continue;
    const stripped = stripInlineComment(body).replace(/[ \t]+$/, '');
    if (!stripped.trim()) continue;
    lines.push({ indent, text: stripped, line: lineNumber });
  }
  return lines;
}

function isSequenceLine(text: string): boolean {
  return text === '-' || /^-\s/.test(text);
}

function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (char === "'") {
        if (text.charAt(index + 1) === "'") {
          index += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (char === '"') {
      inDouble = true;
    } else if (char === "'") {
      inSingle = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
    } else if (char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
    } else if (char === ':' && depth === 0) {
      const next = text.charAt(index + 1);
      if (next === '' || /\s/.test(next)) return index;
    }
  }
  return -1;
}

function splitFlowItems(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (char === "'") {
        if (text.charAt(index + 1) === "'") {
          index += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (char === '"') {
      inDouble = true;
    } else if (char === "'") {
      inSingle = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
    } else if (char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

function decodeDoubleQuoted(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // Fall through to a lenient decoder for hand-edited escapes JSON rejects.
  }
  return text
    .slice(1, -1)
    .replace(
      /\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|\\(.)/g,
      (_match: string, hex4?: string, hex2?: string, escapedChar?: string): string => {
        if (hex4) return String.fromCharCode(Number.parseInt(hex4, 16));
        if (hex2) return String.fromCharCode(Number.parseInt(hex2, 16));
        switch (escapedChar) {
          case 'b':
            return '\b';
          case 'f':
            return '\f';
          case 'n':
            return '\n';
          case 'r':
            return '\r';
          case 't':
            return '\t';
          case '0':
            return '\0';
          default:
            return escapedChar ?? '';
        }
      }
    );
}

function parseKey(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeDoubleQuoted(text);
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === '') return null;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeDoubleQuoted(text);
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  const lower = text.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (lower === 'null' || text === '~') return null;
  if (NUMERIC_PATTERN.test(text)) {
    const parsed = Number(text.replace(/_/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return text;
}

function parseInlineValue(
  raw: string,
  line = 1,
  ctx: ParseContext | null = null,
  expectsString = false
): unknown {
  const text = raw.trim();
  if (text === '') return null;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeDoubleQuoted(text);
  }
  if (text.startsWith('"')) {
    reportIssue(ctx, line, 'unterminated-quote', '双引号字符串没有闭合');
    return text.slice(1);
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith("'")) {
    reportIssue(ctx, line, 'unterminated-quote', '单引号字符串没有闭合');
    return text.slice(1);
  }
  if (expectsString) {
    if (text === 'null' || text === '~') return null;
    if (text === '[]') return [];
    if (text === '{}') return {};
    return text;
  }
  if (text === '[]') return [];
  if (text === '{}') return {};
  if (text.startsWith('[') || text.startsWith('{')) {
    const isArray = text.startsWith('[');
    const closer = isArray ? ']' : '}';
    try {
      const parsed: unknown = JSON.parse(text);
      if (isArray && Array.isArray(parsed)) return parsed;
      if (!isArray && isRecord(parsed)) return parsed;
    } catch {
      // Fall through to the lenient flow parser.
    }
    if (!text.endsWith(closer)) {
      reportIssue(ctx, line, 'unterminated-flow', `流式集合缺少闭合的 ${closer}`);
      return text;
    }
    if (isArray) {
      const inner = text.slice(1, -1).trim();
      if (!inner) return [];
      return splitFlowItems(inner).map((item) => parseInlineValue(item, line, ctx));
    }
    const inner = text.slice(1, -1).trim();
    if (!inner) return {};
    const record: UnknownRecord = {};
    for (const item of splitFlowItems(inner)) {
      const colon = findMappingColon(item);
      if (colon < 0) {
        reportIssue(ctx, line, 'unrecognized-line', '无法解析该流式映射项');
        continue;
      }
      const key = parseKey(item.slice(0, colon));
      if (!key || key === '__proto__') continue;
      record[key] = parseInlineValue(item.slice(colon + 1), line, ctx, STRING_VALUE_KEYS.has(key));
    }
    return record;
  }
  return parseScalar(text);
}

function parseMapping(
  lines: YamlLine[],
  start: number,
  indent: number,
  ctx: ParseContext | null = null
): { value: UnknownRecord; next: number } {
  const result: UnknownRecord = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line) break;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      reportIssue(ctx, line.line, 'indent', `缩进不一致：第 ${line.line} 行缩进过深或缺少上级键`);
      index += 1;
      continue;
    }
    if (isSequenceLine(line.text)) {
      reportIssue(ctx, line.line, 'unrecognized-line', '列表项出现在映射位置');
      index += 1;
      continue;
    }
    const colon = findMappingColon(line.text);
    if (colon < 0) {
      reportIssue(ctx, line.line, 'unrecognized-line', '无法识别该行');
      index += 1;
      continue;
    }
    const rawKey = line.text.slice(0, colon);
    const key = parseKey(rawKey);
    if (!key) {
      reportIssue(ctx, line.line, 'unrecognized-line', '无法识别映射键');
      index += 1;
      continue;
    }
    if (key === '__proto__') {
      reportIssue(ctx, line.line, 'unrecognized-line', '拒绝不安全的键名 "__proto__"');
      index += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      reportIssue(ctx, line.line, 'duplicate-key', `重复的键 "${key}"（后出现的值会覆盖前值）`);
    }
    const rest = line.text.slice(colon + 1).trim();
    index += 1;
    if (rest !== '') {
      let value = parseInlineValue(rest, line.line, ctx, STRING_VALUE_KEYS.has(key));
      if (STRING_SEQUENCE_KEYS.has(key) && Array.isArray(value)) {
        value = value.map((item) =>
          typeof item === 'string' ? item : item === null || item === undefined ? '' : String(item)
        );
      }
      result[key] = value;
      continue;
    }
    const next = lines[index];
    if (next && next.indent > indent) {
      const child = parseBlock(lines, index, next.indent, ctx, STRING_SEQUENCE_KEYS.has(key));
      result[key] = child.value;
      index = child.next;
    } else if (next && next.indent === indent && isSequenceLine(next.text)) {
      const child = parseSequence(lines, index, indent, ctx, STRING_SEQUENCE_KEYS.has(key));
      result[key] = child.value;
      index = child.next;
    } else {
      result[key] = null;
    }
  }
  return { value: result, next: index };
}

function parseSequence(
  lines: YamlLine[],
  start: number,
  indent: number,
  ctx: ParseContext | null = null,
  itemsAsString = false
): { value: unknown[]; next: number } {
  const items: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line) break;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      reportIssue(ctx, line.line, 'indent', `缩进不一致：第 ${line.line} 行列表项缩进异常`);
      index += 1;
      continue;
    }
    if (!isSequenceLine(line.text)) break;
    const rest = line.text.slice(1).trim();
    index += 1;
    if (rest === '') {
      const next = lines[index];
      if (next && next.indent > indent) {
        const child = parseBlock(lines, index, next.indent, ctx, itemsAsString);
        items.push(child.value);
        index = child.next;
      } else {
        items.push(null);
      }
      continue;
    }
    items.push(parseInlineValue(rest, line.line, ctx, itemsAsString));
  }
  return { value: items, next: index };
}

function parseBlock(
  lines: YamlLine[],
  start: number,
  indent: number,
  ctx: ParseContext | null = null,
  itemsAsString = false
): { value: unknown; next: number } {
  const first = lines[start];
  if (!first) return { value: null, next: start };
  if (isSequenceLine(first.text)) {
    return parseSequence(lines, start, indent, ctx, itemsAsString);
  }
  return parseMapping(lines, start, indent, ctx);
}

export function parseSettingsYamlStrict(content: string): SettingsYamlStrictResult {
  if (typeof content !== 'string') return { value: {}, issues: [] };
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const trimmed = normalized.trim();
  const ctx: ParseContext = { issues: [] };
  if (!trimmed) return { value: {}, issues: [] };
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) return { value: parsed, issues: [] };
    } catch {
      // Not strict JSON; parse as YAML below.
    }
    if (trimmed.endsWith('}')) {
      const flow = parseInlineValue(trimmed, 1, ctx);
      if (isRecord(flow)) return { value: flow, issues: ctx.issues };
    }
  }
  const lines = tokenizeYaml(normalized, ctx);
  const first = lines[0];
  if (!first) return { value: {}, issues: ctx.issues };
  if (first.indent > 0) {
    reportIssue(ctx, first.line, 'indent', '文档顶层键不应缩进');
  }
  const { value } = parseBlock(lines, 0, first.indent, ctx);
  return { value: isRecord(value) ? value : {}, issues: ctx.issues };
}

const ENDPOINT_PATH_BY_NAME = new Map<string, SettingsEndpointPath>([
  ['llm', 'llm'],
  ['embedding', 'embedding']
]);

/**
 * Finds endpoint mapping sections touched by parser diagnostics. Diagnostics
 * intentionally carry no raw source text; a syntax error inside an endpoint
 * therefore invalidates that endpoint as a unit.
 */
export function inspectSettingsYamlEndpoints(
  content: string,
  issues: readonly SettingsYamlIssue[]
): SettingsEndpointScan {
  const damaged = new Map<SettingsEndpointPath, SettingsEndpointDamage>();
  const fieldLines = new Map<SettingsEndpointPath, Map<string, number>>();
  const addFieldLine = (path: SettingsEndpointPath, field: string, line: number): void => {
    const fields = fieldLines.get(path) ?? new Map<string, number>();
    if (!fields.has(field)) fields.set(field, line);
    fieldLines.set(path, fields);
  };
  if (typeof content !== 'string') return { damaged, fieldLines };
  const lines = tokenizeYaml(content, null);
  const issueLines = new Set(issues.map((issue) => issue.line));
  interface Section {
    path: SettingsEndpointPath | null;
    indent: number;
    lastLine: number;
  }
  const stack: Section[] = [];
  let topKey = '';
  const nearestEndpoint = (indent: number): Section | null => {
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      const section = stack[index]!;
      if (section.path && indent >= section.indent) return section;
    }
    return null;
  };
  for (const line of lines) {
    while (stack.length > 0 && line.indent <= stack[stack.length - 1]!.indent) stack.pop();
    const colon = findMappingColon(line.text);
    const section = nearestEndpoint(line.indent);
    if (section) section.lastLine = line.line;
    if (issueLines.has(line.line) && section?.path) {
      const field =
        colon >= 0 ? formatDiagnosticField(parseKey(line.text.slice(0, colon)) || '') : '(syntax)';
      damaged.set(section.path, { line: line.line, field });
      continue;
    }
    if (colon < 0) continue;
    const key = parseKey(line.text.slice(0, colon));
    if (!key) continue;
    let endpoint: SettingsEndpointPath | null = null;
    const direct = ENDPOINT_PATH_BY_NAME.get(key);
    if (direct && line.indent === 0) endpoint = direct;
    if (key === 'openai' && line.indent > 0) {
      if (topKey === 'asr') endpoint = 'asr.openai';
    }
    if (line.indent === 0) {
      topKey = key;
    }
    if (endpoint) addFieldLine(endpoint, '(block)', line.line);
    if (section?.path && !endpoint) addFieldLine(section.path, key, line.line);
    stack.push({ path: endpoint, indent: line.indent, lastLine: line.line });
  }
  return { damaged, fieldLines };
}

export function parseSettingsYaml(content: string): Record<string, unknown> {
  return parseSettingsYamlStrict(content).value;
}

export function formatSettingsYamlIssues(issues: SettingsYamlIssue[]): string {
  return issues.map((issue) => `第 ${issue.line} 行 · ${issue.code}：${issue.message}`).join('；');
}
