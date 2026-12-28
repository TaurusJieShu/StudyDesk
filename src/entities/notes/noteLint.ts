import { hasNoteContent } from './notesVault';

export type NoteDraftKind = 'preview' | 'review' | 'other';

export interface LintFinding {
  /** Stable machine-readable finding code, e.g. `preview.raw_timestamp`. */
  code: string;
  severity: 'error' | 'warning';
  message: string;
  /** 1-based line number in the draft body when the finding is line-scoped. */
  line?: number;
  excerpt?: string;
}

export interface NoteLintInput {
  kind: NoteDraftKind;
  body: string;
  /** Relative paths (relative to the note file) that exist for this note, e.g. `assets/树.png`. */
  availableAssets?: string[];
  /** Open issue ids from the pack; each one must still be mentioned in a review note. */
  openIssueIds?: string[];
  /** Preview only: allow clearly-identified concept diagrams (never raw video frames). */
  allowConceptDiagrams?: boolean;
}

export interface NoteLintResult {
  ok: boolean;
  errors: LintFinding[];
  warnings: LintFinding[];
}

interface ClassifiedLine {
  lineNumber: number;
  text: string;
  inFence: boolean;
}

interface AssetReference {
  kind: 'image' | 'link';
  target: string;
  label: string;
  line: number;
  excerpt: string;
}

interface OutlineHeading {
  line: number;
  level: number;
  text: string;
}

const INLINE_IMAGE_RE =
  /!\[([^\]]*)\]\(\s*(?:<([^>]*)>|((?:\\.|[^()\s]|\([^()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const INLINE_LINK_RE =
  /(?<!!)\[([^\]]*)\]\(\s*(?:<([^>]*)>|((?:\\.|[^()\s]|\([^()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REF_IMAGE_RE = /!\[([^\]]*)\]\[([^\]]*)\]/g;
const REF_LINK_RE = /(?<!!)\[([^\]]*)\]\[([^\]]*)\]/g;
const HTML_IMAGE_RE = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
const REF_DEFINITION_RE = /^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]*)>|(\S+))/;

const PREVIEW_TIMESTAMP_PATTERNS: RegExp[] = [/\bt\s*=\s*\d{1,3}:\d{2}\b/i, /\[\d{1,3}:\d{2}\]/];

const CARD_ID_FILE_RE = /\b\d{8}-\d{6}-[0-9a-f]{4,}\.(?:png|jpe?g|webp|gif|bmp)\b/i;
const TIMESTAMP_FRAME_PATH_RE =
  /(?:^|\/)(?:frame|frames|shot|screenshot|capture|video)[-_ ]?(?:t[-_=]?)?\d{1,3}[-_:.]\d{2}\.(?:png|jpe?g|webp|gif|bmp)\b/i;
const RAW_FRAME_TEXT_RE =
  /studydesk-card:|视频帧|原始帧|视频截图|原始截图|录屏|screenshot|screen ?shot|video ?frame/i;
const NOT_CONCEPT_RE =
  /studydesk-card:|视频帧|原始帧|视频截图|原始截图|录屏|screenshot|screen ?shot|video ?frame/i;
const CONCEPT_HINT_RE =
  /概念图|示意图|结构图|流程图|思维导图|导图|树图|示例图|diagram|concept|flowchart|mindmap|tree|graph|chart|schema|示例|结构|图示/i;
const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ASSET_EXTENSION_RE = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|pdf|mp4|webm|mov|wav|mp3|m4a)$/i;

function excerptOf(text: string, index: number): string {
  const start = Math.max(0, index);
  const slice = text.slice(start, start + 120).trim();
  return slice.length > 100 ? `${slice.slice(0, 100)}…` : slice;
}

function classifyLines(body: string): {
  lines: ClassifiedLine[];
  unclosedFenceLine: number | null;
} {
  const rawLines = body.replace(/\r\n?/g, '\n').split('\n');
  const lines: ClassifiedLine[] = [];
  let fenceChar = '';
  let fenceLength = 0;
  let fenceStartLine: number | null = null;
  for (let index = 0; index < rawLines.length; index += 1) {
    const text = rawLines[index] ?? '';
    const lineNumber = index + 1;
    const trimmedStart = text.trimStart();
    if (fenceChar === '') {
      const open = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (open) {
        fenceChar = open[1]![0]!;
        fenceLength = open[1]!.length;
        fenceStartLine = lineNumber;
        lines.push({ lineNumber, text, inFence: true });
        continue;
      }
      lines.push({ lineNumber, text, inFence: false });
      continue;
    }
    lines.push({ lineNumber, text, inFence: true });
    let count = 0;
    while (count < trimmedStart.length && trimmedStart[count] === fenceChar) count += 1;
    if (count >= fenceLength && trimmedStart.slice(count).trim() === '') {
      fenceChar = '';
      fenceLength = 0;
      fenceStartLine = null;
    }
  }
  return { lines, unclosedFenceLine: fenceStartLine };
}

/** Replaces inline code spans with spaces (keeps offsets stable) so backticked syntax is not a link. */
function maskInlineCode(line: string): string {
  let output = '';
  let index = 0;
  while (index < line.length) {
    if (line[index] === '`') {
      let run = 0;
      while (index + run < line.length && line[index + run] === '`') run += 1;
      const marker = '`'.repeat(run);
      const close = line.indexOf(marker, index + run);
      if (close >= 0) {
        output += ' '.repeat(close + run - index);
        index = close + run;
        continue;
      }
      output += marker;
      index += run;
      continue;
    }
    output += line[index] ?? '';
    index += 1;
  }
  return output;
}

function collectReferenceDefinitions(lines: ClassifiedLine[]): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const line of lines) {
    if (line.inFence) continue;
    const match = REF_DEFINITION_RE.exec(line.text);
    if (!match) continue;
    const label = (match[1] ?? '').trim().toLowerCase();
    const target = (match[2] ?? match[3] ?? '').trim();
    if (label && target && !definitions.has(label)) definitions.set(label, target);
  }
  return definitions;
}

function collectAssetReferences(lines: ClassifiedLine[]): AssetReference[] {
  const definitions = collectReferenceDefinitions(lines);
  const references: AssetReference[] = [];
  const push = (
    kind: AssetReference['kind'],
    target: string | undefined,
    label: string,
    line: ClassifiedLine,
    matchIndex: number
  ): void => {
    const trimmed = (target ?? '').trim();
    if (!trimmed) return;
    references.push({
      kind,
      target: trimmed,
      label: (label ?? '').trim(),
      line: line.lineNumber,
      excerpt: excerptOf(line.text, matchIndex)
    });
  };

  for (const line of lines) {
    if (line.inFence) continue;
    const masked = maskInlineCode(line.text);

    INLINE_IMAGE_RE.lastIndex = 0;
    for (let match = INLINE_IMAGE_RE.exec(masked); match; match = INLINE_IMAGE_RE.exec(masked)) {
      push('image', match[2] ?? match[3], match[1] ?? '', line, match.index);
    }
    INLINE_LINK_RE.lastIndex = 0;
    for (let match = INLINE_LINK_RE.exec(masked); match; match = INLINE_LINK_RE.exec(masked)) {
      push('link', match[2] ?? match[3], match[1] ?? '', line, match.index);
    }
    REF_IMAGE_RE.lastIndex = 0;
    for (let match = REF_IMAGE_RE.exec(masked); match; match = REF_IMAGE_RE.exec(masked)) {
      const alt = match[1] ?? '';
      const ref = (match[2] ?? '').trim().toLowerCase() || alt.trim().toLowerCase();
      push('image', definitions.get(ref), alt, line, match.index);
    }
    REF_LINK_RE.lastIndex = 0;
    for (let match = REF_LINK_RE.exec(masked); match; match = REF_LINK_RE.exec(masked)) {
      const text = match[1] ?? '';
      const ref = (match[2] ?? '').trim().toLowerCase() || text.trim().toLowerCase();
      push('link', definitions.get(ref), text, line, match.index);
    }
    HTML_IMAGE_RE.lastIndex = 0;
    for (let match = HTML_IMAGE_RE.exec(masked); match; match = HTML_IMAGE_RE.exec(masked)) {
      push('image', match[1] ?? match[2] ?? match[3], '', line, match.index);
    }
  }
  return references;
}

function looksLikeAssetTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('assets/')) return true;
  const withoutSuffix = trimmed.split('#')[0]!.split('?')[0]!;
  return ASSET_EXTENSION_RE.test(withoutSuffix);
}

function isRelativeAssetTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('~')) return false;
  if (trimmed.startsWith('\\')) return false;
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return false;
  return true;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeAssetPath(value: string): string {
  let decoded = decodeSafe(value.trim()).replace(/\\/g, '/');
  if (decoded.startsWith('<') && decoded.endsWith('>')) decoded = decoded.slice(1, -1);
  const hashIndex = decoded.indexOf('#');
  if (hashIndex >= 0) decoded = decoded.slice(0, hashIndex);
  const queryIndex = decoded.indexOf('?');
  if (queryIndex >= 0) decoded = decoded.slice(0, queryIndex);
  const parts: string[] = [];
  for (const rawPart of decoded.split('/')) {
    if (rawPart === '' || rawPart === '.') continue;
    if (rawPart === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push('..');
      continue;
    }
    parts.push(rawPart.normalize('NFC'));
  }
  return parts.join('/');
}

function normalizeAvailableAssets(availableAssets: string[] | undefined): Set<string> | null {
  if (availableAssets === undefined) return null;
  const set = new Set<string>();
  for (const asset of availableAssets) {
    if (typeof asset !== 'string') continue;
    const normalized = normalizeAssetPath(asset);
    if (normalized) set.add(normalized);
  }
  return set;
}

function isRawFrameReference(target: string, label: string): boolean {
  const haystack = `${target} ${label}`;
  if (RAW_FRAME_TEXT_RE.test(haystack)) return true;
  if (CARD_ID_FILE_RE.test(haystack)) return true;
  if (TIMESTAMP_FRAME_PATH_RE.test(target)) return true;
  if (/\bt\s*=\s*\d{1,3}:\d{2}\b/i.test(haystack)) return true;
  if (/\[\d{1,3}:\d{2}\]/.test(haystack)) return true;
  return false;
}

function looksLikeConceptDiagram(target: string, label: string): boolean {
  if (isRawFrameReference(target, label)) return false;
  const haystack = `${label} ${target}`;
  if (NOT_CONCEPT_RE.test(haystack)) return false;
  if (CONCEPT_HINT_RE.test(haystack)) return true;
  const cleanedAlt = label.replace(/[!！?？.。\s]/g, '');
  if (
    cleanedAlt.length >= 4 &&
    !/^(?:image|img|picture|photo|untitled|图片|图)$/i.test(cleanedAlt)
  ) {
    return true;
  }
  return false;
}

function lintPreviewTimestamps(lines: ClassifiedLine[], errors: LintFinding[]): void {
  for (const line of lines) {
    if (line.inFence) continue;
    const withoutUrls = line.text.replace(/https?:\/\/\S+/gi, ' ');
    for (const pattern of PREVIEW_TIMESTAMP_PATTERNS) {
      const match = pattern.exec(withoutUrls);
      if (!match) continue;
      errors.push({
        code: 'preview.raw_timestamp',
        severity: 'error',
        line: line.lineNumber,
        excerpt: excerptOf(line.text, match.index),
        message: `预习笔记不应包含时间戳锚点（t=mm:ss / [mm:ss]）：${match[0]}；时间锚点只属于复习笔记。`
      });
      break;
    }
  }
}

function lintPreviewRawFrames(
  lines: ClassifiedLine[],
  references: AssetReference[],
  errors: LintFinding[]
): void {
  const flaggedLines = new Set<number>();
  for (const ref of references) {
    if (ref.kind === 'link' && /^(?:https?:|mailto:|data:)/i.test(ref.target)) continue;
    const raw =
      ref.kind === 'image'
        ? isRawFrameReference(ref.target, ref.label)
        : isRawFrameReference(ref.target, '');
    if (!raw) continue;
    flaggedLines.add(ref.line);
    errors.push({
      code: 'preview.raw_frame_dump',
      severity: 'error',
      line: ref.line,
      excerpt: ref.excerpt,
      message: `预习笔记不应塞入原始视频帧/截图（studydesk-card:、时间戳帧或卡号截图）：${ref.target}`
    });
  }
  for (const line of lines) {
    if (line.inFence) continue;
    if (flaggedLines.has(line.lineNumber)) continue;
    const match = /studydesk-card:/i.exec(line.text);
    if (!match) continue;
    errors.push({
      code: 'preview.raw_frame_dump',
      severity: 'error',
      line: line.lineNumber,
      excerpt: excerptOf(line.text, match.index),
      message: '预习笔记不应包含 studydesk-card: 原始帧引用。'
    });
  }
}

function lintPreviewImages(
  references: AssetReference[],
  allowConceptDiagrams: boolean,
  errors: LintFinding[]
): void {
  for (const ref of references) {
    if (ref.kind !== 'image') continue;
    if (isRawFrameReference(ref.target, ref.label)) continue;
    if (!allowConceptDiagrams) {
      errors.push({
        code: 'preview.image_not_allowed',
        severity: 'error',
        line: ref.line,
        excerpt: ref.excerpt,
        message: `预习笔记默认不引用图片（allowConceptDiagrams 未开启）；只有知识本身需要的概念图才允许：${ref.target}`
      });
      continue;
    }
    if (!looksLikeConceptDiagram(ref.target, ref.label)) {
      errors.push({
        code: 'preview.image_not_concept_diagram',
        severity: 'error',
        line: ref.line,
        excerpt: ref.excerpt,
        message: `allowConceptDiagrams=true 时图片仍必须是清晰的概念图（描述性 alt 或概念图文件名），不能是无法辨识的图片：${ref.target}`
      });
    }
  }
}

function collectHeadings(lines: ClassifiedLine[]): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index]!;
    if (current.inFence) continue;
    const atx = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(current.text.trimStart());
    if (atx) {
      const raw = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      headings.push({ line: current.lineNumber, level: atx[1]!.length, text: raw });
      continue;
    }
    const next = lines[index + 1];
    if (
      next &&
      !next.inFence &&
      /^\s{0,3}(=+|-+)\s*$/.test(next.text) &&
      current.text.trim() !== '' &&
      !/^\s*(?:[-*+]\s|\d+[.)]\s|>|#|\|)/.test(current.text)
    ) {
      headings.push({
        line: current.lineNumber,
        level: next.text.trim().startsWith('=') ? 1 : 2,
        text: current.text.trim()
      });
      index += 1;
    }
  }
  return headings;
}

function lintReviewHeadings(
  lines: ClassifiedLine[],
  errors: LintFinding[],
  warnings: LintFinding[]
): void {
  const headings = collectHeadings(lines);
  if (headings.length === 0) {
    errors.push({
      code: 'review.missing_heading',
      severity: 'error',
      message: '复习笔记缺少 Markdown 标题结构（至少一个 # 标题或 Setext 标题）。'
    });
    return;
  }
  let previousLevel = headings[0]!.level;
  for (const heading of headings) {
    if (heading.text === '') {
      warnings.push({
        code: 'review.empty_heading',
        severity: 'warning',
        line: heading.line,
        message: '标题没有文字内容。'
      });
    }
    if (heading.level > previousLevel + 1) {
      warnings.push({
        code: 'review.heading_level_jump',
        severity: 'warning',
        line: heading.line,
        message: `标题层级跳跃（h${previousLevel} → h${heading.level}），检查是否是漏写了上一级标题。`
      });
    }
    previousLevel = heading.level;
  }
}

function lintOpenIssues(
  lines: ClassifiedLine[],
  openIssueIds: string[] | undefined,
  warnings: LintFinding[]
): void {
  if (!openIssueIds || openIssueIds.length === 0) return;
  const visibleText = lines
    .filter((line) => !line.inFence)
    .map((line) => line.text)
    .join('\n');
  const seen = new Set<string>();
  for (const rawId of openIssueIds) {
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (visibleText.includes(id)) continue;
    warnings.push({
      code: 'review.dropped_open_issue',
      severity: 'warning',
      message: `复习笔记未提及 pack 中仍未解决的 issue：${id}；不要把 [待证] 未决项静默丢掉（写清在哪、还差什么）。`
    });
  }
}

function lintAssets(
  references: AssetReference[],
  availableAssets: Set<string> | null,
  errors: LintFinding[]
): void {
  if (availableAssets === null) return;
  for (const ref of references) {
    if (ref.kind === 'link' && !looksLikeAssetTarget(ref.target)) continue;
    if (!isRelativeAssetTarget(ref.target)) continue;
    const normalized = normalizeAssetPath(ref.target);
    if (!normalized) continue;
    if (availableAssets.has(normalized)) continue;
    errors.push({
      code: 'asset.missing',
      severity: 'error',
      line: ref.line,
      excerpt: ref.excerpt,
      message: `相对资源链接未在 availableAssets 中找到：${ref.target}（需要先把图片写入 assets/ 再引用）`
    });
  }
}

function lintInto(input: NoteLintInput, errors: LintFinding[], warnings: LintFinding[]): void {
  const kind: NoteDraftKind =
    input?.kind === 'preview' || input?.kind === 'review' ? input.kind : 'other';
  const body = typeof input?.body === 'string' ? input.body : '';
  const { lines, unclosedFenceLine } = classifyLines(body);
  const visibleLines = lines.filter((line) => !line.inFence);

  if (!hasNoteContent(body)) {
    errors.push({
      code: 'body.empty',
      severity: 'error',
      message: '笔记正文为空。'
    });
  }
  if (unclosedFenceLine !== null) {
    warnings.push({
      code: 'markdown.unclosed_code_fence',
      severity: 'warning',
      line: unclosedFenceLine,
      message:
        '代码块围栏未闭合（``` / ~~~）；从该行起的内容被当作代码块，链接/时间戳/标题扫描会跳过它们。'
    });
  }

  const references = collectAssetReferences(visibleLines);
  const availableAssets = normalizeAvailableAssets(input?.availableAssets);

  if (kind === 'preview') {
    lintPreviewTimestamps(visibleLines, errors);
    lintPreviewRawFrames(visibleLines, references, errors);
    lintPreviewImages(references, input?.allowConceptDiagrams === true, errors);
  } else if (kind === 'review') {
    lintReviewHeadings(visibleLines, errors, warnings);
    lintOpenIssues(visibleLines, input?.openIssueIds, warnings);
  }

  lintAssets(references, availableAssets, errors);
}

/**
 * Validates the Markdown and its local asset references. Explicit legacy kinds retain their original diagnostics. Never touches the
 * filesystem, never throws on malformed Markdown, and skips fenced code blocks
 * when scanning timestamps, links and headings.
 */
export function lintNoteDraft(input: NoteLintInput): NoteLintResult {
  const errors: LintFinding[] = [];
  const warnings: LintFinding[] = [];
  try {
    lintInto(input, errors, warnings);
  } catch (error) {
    errors.push({
      code: 'lint.internal_error',
      severity: 'error',
      message: `笔记 Markdown 解析失败（按不通过处理）：${error instanceof Error ? error.message : String(error)}`
    });
  }
  return { ok: errors.length === 0, errors, warnings };
}
