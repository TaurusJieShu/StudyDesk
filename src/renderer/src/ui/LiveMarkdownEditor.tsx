import type { Root, RootContent } from 'mdast';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type CompositionEvent as ReactCompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type SyntheticEvent as ReactSyntheticEvent
} from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type { CardDto, CardSeekInput } from '../../../shared/ipc';
import { noteShortcutLabels } from '../../../shared/shortcutLabels';
import {
  resolveNoteEditorShortcutCommand,
  resolveEffectiveShortcuts,
  type EffectiveNoteEditorBindings,
  type ShortcutOverrides
} from '../../../shared/shortcutRegistry';
import { getEffectiveShortcuts } from '../features/shortcuts/effectiveShortcuts';
import { isSameLessonUrl } from '../../../shared/url';
import { EditPenIcon } from './Icons';
import {
  buildStudyDeskCardJumpTarget,
  createNoteMarkdownRenderer,
  parseMarkdownHeadingsFromRoot,
  parseMarkdownImageLine,
  parseTimestampFromText,
  renderInlineMarkdown,
  type CardJumpTarget,
  type InlineRenderOptions
} from './MarkdownRenderer';
import { parseNoteMarkdown, resolveSafeMarkdownImage } from './markdownSyntax';
import '../styles/live-markdown.css';

type DocumentLike = {
  caretPositionFromPoint?: (
    x: number,
    y: number
  ) => { offsetNode?: Node | null; offset?: number | null } | null;
  caretRangeFromPoint?: (
    x: number,
    y: number
  ) => { startContainer?: Node | null; startOffset?: number | null } | null;
};

export const INLINE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const INLINE_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp'
] as const;

export type LiveMarkdownBlockKind =
  | 'heading'
  | 'paragraph'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'quote'
  | 'hr'
  | 'image'
  | 'code'
  | 'table'
  | 'math'
  | 'markdown'
  | 'empty';

export interface LiveMarkdownImage {
  alt: string;
  src: string;
  title?: string;
  cardId?: string;
  anchorSeconds: number | null;
}

export interface LiveMarkdownBlock {
  startLine: number;
  endLine: number;
  raw: string;
  kind: LiveMarkdownBlockKind;
  level?: number;
  text?: string;
  indent?: number;
  orderedNumber?: number;
  checked?: boolean;
  lang?: string;
  code?: string;
  closed?: boolean;
  image?: LiveMarkdownImage;
  node?: RootContent;
}

export interface LineEditResult {
  markdown: string;
  line: number;
  column: number;
}

export interface EditorHistorySnapshot {
  markdown: string;
  activeLine: number | null;
  selStart: number;
  selEnd: number;
}

export const MAX_EDITOR_HISTORY = 200;

export interface LiveMarkdownEditorHandle {
  insertSnippet: (
    snippet: string,
    options?: { immediate?: boolean; blockLevel?: boolean }
  ) => boolean;
  focus: () => void;
  setSelection?: (offset: number) => void;
  getScrollTop?: () => number;
  setScrollTop?: (top: number) => void;
  getSelection: () => { start: number; end: number } | null;
  activateLastLine: () => void;
  undo: () => boolean;
  redo: () => boolean;
  /** Astra R2 P0-3/P1-7: rebase pre-load undo history onto the DB-loaded baseline. */
  rebaseHistory: (baseMarkdown: string, mergedMarkdown?: string) => void;
}

export interface LiveMarkdownEditorProps {
  value: string;
  onChange: (next: string, options?: { immediate?: boolean }) => void;
  onSave?: () => void;
  onSeek?: (target: CardSeekInput) => void;
  currentCourseUrl?: string;
  readOnly?: boolean;
  disableTimestampShortcut?: boolean;
  resolveImageSrc?: (rawSrc: string) => string | null;
  onClickWikilink?: (target: string) => void;
  onCompositionStateChange?: (composing: boolean) => void;
  onBlur?: () => void;
  headingIdPrefix?: string;
  ariaLabelPrefix?: string;
  testIdPrefix?: string;
  currentTimeSeconds?: number;
  getCurrentTimeSeconds?: () => number;
  cardsById?: Map<string, CardDto>;
  sourceMode?: boolean;
  shortcutOverrides?: ShortcutOverrides | null;
  onToggleSourceMode?: () => void;
  placeholder?: string;
  resetKey?: string;
  onPasteImageFile?: (file: File) => void | Promise<void>;
  onPasteImagePath?: (filePath: string) => void | Promise<void>;
  className?: string;
}

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/;
const HEADING_RE = /^(#{1,6})(?:\s+(.*)|\s*)$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TASK_RE = /^(\s*)([-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/;
const BULLET_RE = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const QUOTE_RE = /^(\s*)>\s?(.*)$/;
const LIST_LINE_RE = /^(\s*)([-*+]|\d+[.)])\s+/;
const MANUAL_CAPTURE_SOURCE_RE = /(manual|crop|selection|viewport|full-page)/;
const NON_MANUAL_CAPTURE_SOURCE_RE = /(auto|distill|extension|chrome|heartbeat|interval|scene)/;

const LIVE_DOCUMENT_CACHE_LIMIT = 4;
const liveDocumentCache = new Map<string, Root>();
const LIVE_SINGLE_LINE_CACHE_LIMIT = 2000;
const liveSingleLineCache = new Map<string, LiveMarkdownBlock>();

export function parseLiveMarkdownDocument(markdown: string): Root {
  const cached = liveDocumentCache.get(markdown);
  if (cached) {
    liveDocumentCache.delete(markdown);
    liveDocumentCache.set(markdown, cached);
    return cached;
  }
  const parsed = parseNoteMarkdown(markdown);
  liveDocumentCache.set(markdown, parsed);
  while (liveDocumentCache.size > LIVE_DOCUMENT_CACHE_LIMIT) {
    const oldest = liveDocumentCache.keys().next();
    if (oldest.done) break;
    liveDocumentCache.delete(oldest.value);
  }
  return parsed;
}

export function getLiveMarkdownDocumentCacheSize(): number {
  return liveDocumentCache.size;
}

export function resetLiveMarkdownDocumentCache(): void {
  liveDocumentCache.clear();
  liveSingleLineCache.clear();
}

export function reuseLiveMarkdownBlocks(
  previous: readonly LiveMarkdownBlock[],
  next: readonly LiveMarkdownBlock[]
): LiveMarkdownBlock[] {
  if (previous.length === 0) return [...next];
  const previousByKey = new Map(
    previous.map((block) => [
      `${block.startLine}:${block.endLine}:${block.kind}:${block.raw}`,
      block
    ])
  );
  return next.map((block) => {
    const key = `${block.startLine}:${block.endLine}:${block.kind}:${block.raw}`;
    const reused = previousByKey.get(key);
    if (!reused) return block;
    // Rich nodes carry absolute mdast offsets; always keep the freshly parsed node.
    if (block.node || reused.node) return block;
    if (!block.node && !reused.node) return reused;
    return block;
  });
}

function parseSingleLineBlock(line: string, index: number): LiveMarkdownBlock {
  const cached = liveSingleLineCache.get(line);
  if (cached) {
    liveSingleLineCache.delete(line);
    liveSingleLineCache.set(line, cached);
    return { ...cached, startLine: index, endLine: index };
  }
  const parsed = parseSingleLineBlockUncached(line, index);
  liveSingleLineCache.set(line, parsed);
  while (liveSingleLineCache.size > LIVE_SINGLE_LINE_CACHE_LIMIT) {
    const oldest = liveSingleLineCache.keys().next();
    if (oldest.done) break;
    liveSingleLineCache.delete(oldest.value);
  }
  return parsed;
}

function parseSingleLineBlockUncached(line: string, index: number): LiveMarkdownBlock {
  const clean = line.replace(/\r$/, '');
  const trimmed = clean.trim();
  if (!trimmed) {
    return { startLine: index, endLine: index, raw: line, kind: 'empty' };
  }
  if (HR_RE.test(clean)) {
    return { startLine: index, endLine: index, raw: line, kind: 'hr' };
  }
  const heading = HEADING_RE.exec(clean);
  if (heading) {
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'heading',
      level: Math.min(6, heading[1]?.length ?? 1),
      text: heading[2] ?? ''
    };
  }
  const wikiImage = /^!\[\[([^\]|]+)(?:\|(\d+))?\]\]$/.exec(trimmed);
  const image = wikiImage
    ? {
        alt: wikiImage[1] ?? '',
        src: wikiImage[1] ?? '',
        anchorSeconds: null,
        title: undefined,
        cardId: undefined
      }
    : parseMarkdownImageLine(clean);
  if (image) {
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'image',
      text: image.alt,
      image: {
        alt: image.alt,
        src: image.src,
        ...(image.title ? { title: image.title } : {}),
        ...(image.cardId ? { cardId: image.cardId } : {}),
        anchorSeconds: image.anchorSeconds
      }
    };
  }
  const quote = QUOTE_RE.exec(clean);
  if (quote) {
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'quote',
      indent: quote[1]?.length ?? 0,
      text: quote[2] ?? ''
    };
  }
  const task = TASK_RE.exec(clean);
  if (task) {
    const marker = task[2] ?? '-';
    const isOrdered = /^\d/.test(marker);
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'task',
      indent: task[1]?.length ?? 0,
      ...(isOrdered ? { orderedNumber: Number.parseInt(marker, 10) || 1 } : {}),
      checked: task[3]?.toLowerCase() === 'x',
      text: task[4] ?? ''
    };
  }
  const bullet = BULLET_RE.exec(clean);
  if (bullet) {
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'bullet',
      indent: bullet[1]?.length ?? 0,
      text: bullet[3] ?? ''
    };
  }
  const ordered = ORDERED_RE.exec(clean);
  if (ordered) {
    return {
      startLine: index,
      endLine: index,
      raw: line,
      kind: 'ordered',
      indent: ordered[1]?.length ?? 0,
      orderedNumber: Number(ordered[2] ?? '1') || 1,
      text: ordered[3] ?? ''
    };
  }
  return {
    startLine: index,
    endLine: index,
    raw: line,
    kind: 'paragraph',
    text: clean
  };
}

function hasRichBlock(node: RootContent): boolean {
  if (node.type === 'table' || node.type === 'math') return true;
  return (
    (node.type === 'list' || node.type === 'listItem' || node.type === 'blockquote') &&
    node.children.some(hasRichBlock)
  );
}

/** Keep source ranges for the existing line editor and the shared multi-line previews. */
export function parseLiveMarkdownBlocks(markdown: string, document?: Root): LiveMarkdownBlock[] {
  const lines = markdown.split('\n');
  const root =
    document ?? (/\||\$\$/.test(markdown) ? parseLiveMarkdownDocument(markdown) : undefined);
  const richBlocks = new Map<number, LiveMarkdownBlock>();
  for (const node of root?.children ?? []) {
    if (!node.position || !hasRichBlock(node)) continue;
    const startLine = node.position.start.line - 1;
    const endLine = node.position.end.line - 1;
    richBlocks.set(startLine, {
      startLine,
      endLine,
      raw: lines.slice(startLine, endLine + 1).join('\n'),
      kind: node.type === 'table' || node.type === 'math' ? node.type : 'markdown',
      node
    });
  }
  const blocks: LiveMarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const richBlock = richBlocks.get(index);
    if (richBlock) {
      blocks.push(richBlock);
      index = richBlock.endLine + 1;
      continue;
    }
    const line = lines[index] ?? '';
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const marker = fence[2] ?? '```';
      const fenceChar = marker[0] ?? '`';
      const fenceLen = marker.length;
      const lang = (fence[3] ?? '').trim().split(/\s+/)[0] ?? '';
      let cursor = index + 1;
      let closed = false;
      while (cursor < lines.length) {
        const closeMatch = FENCE_CLOSE_RE.exec(lines[cursor] ?? '');
        if (
          closeMatch &&
          closeMatch[1]?.[0] === fenceChar &&
          (closeMatch[1]?.length ?? 0) >= fenceLen
        ) {
          closed = true;
          break;
        }
        cursor += 1;
      }
      const endLine = closed ? cursor : lines.length - 1;
      blocks.push({
        startLine: index,
        endLine,
        raw: lines.slice(index, endLine + 1).join('\n'),
        kind: 'code',
        lang,
        code: lines.slice(index + 1, closed ? cursor : lines.length).join('\n'),
        closed
      });
      index = endLine + 1;
      continue;
    }
    blocks.push(parseSingleLineBlock(line, index));
    index += 1;
  }
  return blocks;
}

function replaceBlockRange(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine'>,
  replacementLines: string[]
): string {
  const lines = markdown.split('\n');
  lines.splice(
    block.startLine,
    block.endLine - block.startLine + 1,
    ...(replacementLines.length > 0 ? replacementLines : [''])
  );
  return lines.join('\n');
}

export function splitActiveLine(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine'>,
  draft: string,
  selectionStart: number,
  selectionEnd: number
): LineEditResult {
  const before = draft.slice(0, selectionStart);
  const after = draft.slice(selectionEnd);
  const next = replaceBlockRange(markdown, block, [before, after]);
  return { markdown: next, line: block.startLine + before.split('\n').length, column: 0 };
}

export function mergeBlockWithPrevious(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine'>,
  draft: string
): LineEditResult | null {
  if (block.startLine <= 0) return null;
  const lines = markdown.split('\n');
  const previous = lines[block.startLine - 1] ?? '';
  const draftLines = draft.split('\n');
  const merged = `${previous}${draftLines[0] ?? ''}`;
  lines.splice(
    block.startLine - 1,
    block.endLine - block.startLine + 2,
    merged,
    ...draftLines.slice(1)
  );
  return { markdown: lines.join('\n'), line: block.startLine - 1, column: previous.length };
}

export function pasteMultilineText(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine'>,
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  pasted: string
): LineEditResult {
  const before = draft.slice(0, selectionStart);
  const after = draft.slice(selectionEnd);
  const pastedLines = pasted.replace(/\r\n?/g, '\n').split('\n');
  const merged = [...pastedLines];
  merged[0] = `${before}${merged[0] ?? ''}`;
  merged[merged.length - 1] = `${merged[merged.length - 1] ?? ''}${after}`;
  const next = replaceBlockRange(markdown, block, merged);
  return {
    markdown: next,
    line: block.startLine + merged.length - 1,
    column: (merged[merged.length - 1] ?? '').length - after.length
  };
}

export function indentActiveLine(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine' | 'kind' | 'node'>,
  draft: string,
  selectionStart: number,
  selectionEnd: number
): LineEditResult {
  if (block.kind === 'code' || block.node) {
    const nextDraft = `${draft.slice(0, selectionStart)}  ${draft.slice(selectionEnd)}`;
    const replacement = nextDraft.split('\n');
    const beforeLines = draft.slice(0, selectionStart).split('\n');
    return {
      markdown: replaceBlockRange(markdown, block, replacement),
      line: block.startLine + beforeLines.length - 1,
      column: (beforeLines[beforeLines.length - 1] ?? '').length + 2
    };
  }
  if (LIST_LINE_RE.test(draft)) {
    const nextDraft = `  ${draft}`;
    return {
      markdown: replaceBlockRange(markdown, block, [nextDraft]),
      line: block.startLine,
      column: Math.min(nextDraft.length, selectionStart + 2)
    };
  }
  const nextDraft = `${draft.slice(0, selectionStart)}  ${draft.slice(selectionEnd)}`;
  return {
    markdown: replaceBlockRange(markdown, block, [nextDraft]),
    line: block.startLine,
    column: selectionStart + 2
  };
}

export function outdentActiveLine(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine' | 'kind' | 'node'>,
  draft: string,
  selectionStart: number,
  selectionEnd: number
): LineEditResult | null {
  if (block.kind === 'code' || block.node) {
    const beforeCaret = draft.slice(0, selectionStart);
    const lineStart = beforeCaret.lastIndexOf('\n') + 1;
    const currentLine = draft.slice(lineStart);
    const leading = /^(\s*)/.exec(currentLine)?.[1] ?? '';
    if (!leading) return null;
    const remove = leading.startsWith('\t') ? 1 : Math.min(2, leading.length);
    const nextDraft = `${draft.slice(0, lineStart)}${draft.slice(lineStart + remove)}`;
    const nextSelection = Math.max(lineStart, selectionStart - remove);
    const beforeLines = nextDraft.slice(0, nextSelection).split('\n');
    return {
      markdown: replaceBlockRange(markdown, block, nextDraft.split('\n')),
      line: block.startLine + beforeLines.length - 1,
      column: (beforeLines[beforeLines.length - 1] ?? '').length
    };
  }
  if (!LIST_LINE_RE.test(draft)) return null;
  const leading = /^(\s*)/.exec(draft)?.[1] ?? '';
  if (!leading) return null;
  const remove = leading.startsWith('\t') ? 1 : Math.min(2, leading.length);
  const nextDraft = draft.slice(remove);
  const covered = Math.min(remove, Math.max(selectionStart, selectionEnd));
  return {
    markdown: replaceBlockRange(markdown, block, [nextDraft]),
    line: block.startLine,
    column: Math.max(0, selectionStart - covered)
  };
}

export function toggleTaskCheckboxLine(line: string): string {
  return line.replace(
    /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/,
    (_match: string, prefix: string, mark: string, close: string) =>
      `${prefix}${mark === ' ' ? 'x' : ' '}${close}`
  );
}

export function toggleTaskBlockInMarkdown(
  markdown: string,
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine'>
): string {
  const lines = markdown.split('\n');
  if (block.startLine < 0 || block.startLine >= lines.length) return markdown;
  lines[block.startLine] = toggleTaskCheckboxLine(lines[block.startLine] ?? '');
  return lines.join('\n');
}

export function offsetForLineColumn(raw: string, lineOffset: number, column: number): number {
  const lines = raw.split('\n');
  const safeLine = Math.max(0, Math.min(lineOffset, lines.length - 1));
  let offset = 0;
  for (let index = 0; index < safeLine; index += 1) {
    offset += (lines[index] ?? '').length + 1;
  }
  return offset + Math.max(0, Math.min(column, (lines[safeLine] ?? '').length));
}

export function lineColumnToDocOffset(markdown: string, line: number, column: number): number {
  return offsetForLineColumn(markdown, line, column);
}

export function docOffsetToLineColumn(
  markdown: string,
  offset: number
): { line: number; column: number } {
  const safe = Math.max(0, Math.min(offset, markdown.length));
  const before = markdown.slice(0, safe);
  const lines = before.split('\n');
  return {
    line: lines.length - 1,
    column: (lines[lines.length - 1] ?? '').length
  };
}

function blockStartDocOffset(markdown: string, startLine: number): number {
  if (startLine <= 0) return 0;
  const lines = markdown.split('\n').slice(0, startLine);
  return lines.join('\n').length + 1;
}

/**
 * Translate a clicked rich/Live block into a document line/column. Prefer an
 * exact DOM caret range; otherwise fall back to the source line containing the
 * click, not the block's trailing line/content.
 */
export function resolveBlockClickPosition(params: {
  block: Pick<LiveMarkdownBlock, 'startLine' | 'endLine' | 'raw' | 'kind'>;
  clickY?: number;
  blockTop?: number;
  lineHeight?: number;
  lineOffsets?: number[];
  caretOffset?: number | null;
  tableCellLine?: number | null;
  tableCellColumn?: number | null;
  tableCellCaretOffset?: number | null;
}): { line: number; column: number } {
  const {
    block,
    clickY,
    blockTop,
    lineHeight,
    lineOffsets,
    caretOffset,
    tableCellLine,
    tableCellColumn,
    tableCellCaretOffset
  } = params;
  const lines = block.raw.split('\n');
  const hasClosingFence =
    block.kind === 'code' &&
    lines.length >= 2 &&
    /^\s*(?:```|~~~)/.test(lines[lines.length - 1] ?? '');
  const codeBodyStart = block.kind === 'code' && lines.length > 1 ? 1 : 0;
  const codeBodyEnd =
    block.kind === 'code' && hasClosingFence
      ? lines.length - 2
      : lines.length - 1;
  const codeBodyStartOffset =
    block.kind === 'code' && lines.length > 1 ? (lines[0]?.length ?? 0) + 1 : 0;
  const rawCodeBodyEndOffset =
    block.kind === 'code' && hasClosingFence
      ? block.raw.length - (lines[lines.length - 1]?.length ?? 0) - 1
      : block.raw.length;
  const codeBodyEndOffset =
    rawCodeBodyEndOffset < codeBodyStartOffset ? codeBodyStartOffset : rawCodeBodyEndOffset;
  const clampLine = (relative: number): number => {
    if (block.kind === 'code') {
      if (codeBodyEnd < codeBodyStart) return block.startLine;
      return block.startLine + Math.max(codeBodyStart, Math.min(codeBodyEnd, relative));
    }
    return block.startLine + Math.max(0, Math.min(lines.length - 1, relative));
  };
  if (tableCellLine !== null && tableCellLine !== undefined) {
    const relative = Math.max(0, Math.min(lines.length - 1, tableCellLine - block.startLine));
    const lineText = lines[relative] ?? '';
    const baseColumn = tableCellSourceColumn(lineText, tableCellColumn ?? 0);
    if (typeof tableCellCaretOffset === 'number' && Number.isFinite(tableCellCaretOffset)) {
      const bounds = tableCellSourceBounds(lineText, tableCellColumn ?? 0);
      const rawCellText = bounds ? lineText.slice(bounds.contentStart, bounds.contentEnd) : '';
      const mapped = mapInlineVisibleOffsetToRaw(
        rawCellText,
        Math.max(0, Math.floor(tableCellCaretOffset))
      );
      return {
        line: block.startLine + relative,
        column: baseColumn + mapped
      };
    }
    return {
      line: block.startLine + relative,
      column: baseColumn
    };
  }
  if (typeof caretOffset === 'number' && Number.isFinite(caretOffset)) {
    if (block.kind === 'code') {
      if (codeBodyEnd < codeBodyStart || rawCodeBodyEndOffset < codeBodyStartOffset) {
        return { line: block.startLine, column: 0 };
      }
      const offset = Math.max(
        codeBodyStartOffset,
        Math.min(codeBodyEndOffset, Math.floor(caretOffset))
      );
      const within = docOffsetToLineColumn(block.raw, offset);
      return { line: block.startLine + within.line, column: within.column };
    }
    const offset = Math.max(0, Math.min(block.raw.length, Math.floor(caretOffset)));
    const within = docOffsetToLineColumn(block.raw, offset);
    return {
      line: block.startLine + within.line,
      column: within.column
    };
  }
  if (
    typeof clickY === 'number' &&
    typeof blockTop === 'number' &&
    typeof lineHeight === 'number' &&
    lineHeight > 0
  ) {
    const relative = Math.max(0, Math.floor((clickY - blockTop) / lineHeight));
    const line = clampLine(relative);
    const widths = lineOffsets ?? [];
    const relativeClamped = line - block.startLine;
    const column = widths.length
      ? Math.max(0, Math.min(lines[relativeClamped]?.length ?? 0, widths[relativeClamped] ?? 0))
      : 0;
    return { line, column };
  }
  return {
    line: block.startLine,
    column: 0
  };
}

/** Convert a DOM caret inside a rendered rich block into a block-relative offset. */
export function resolveDomCaretOffset(input: {
  node: Node | null | undefined;
  offset?: number | null;
  container: Node | null | undefined;
  fallback?: number | null;
}): number | null {
  const { node, container } = input;
  const offset = input.offset ?? 0;
  if (!node || !container || typeof document === 'undefined' || typeof Range === 'undefined')
    return input.fallback ?? null;
  try {
    if (!container.contains(node)) return input.fallback ?? null;
    const range = document.createRange();
    range.selectNodeContents(container);
    range.setEnd(node, Math.max(0, offset));
    return range.toString().length;
  } catch {
    return input.fallback ?? null;
  }
}

/** Resolve a DOM click point into a caret inside the rendered block. */
export function resolveDomClickCaretOffset(input: {
  block: Node | null;
  x?: number | null;
  y?: number | null;
  caretPositionFromPoint?: (x: number, y: number) => {
    offsetNode?: Node | null;
    offset?: number | null;
  } | null;
  caretRangeFromPoint?: (x: number, y: number) => {
    startContainer?: Node | null;
    startOffset?: number | null;
  } | null;
}): number | null {
  const { block } = input;
  if (!block || typeof input.x !== 'number' || typeof input.y !== 'number') return null;
  try {
    const position = input.caretPositionFromPoint?.(input.x, input.y);
    if (position?.offsetNode) {
      return resolveDomCaretOffset({
        node: position.offsetNode,
        offset: position.offset,
        container: block
      });
    }
    const range = input.caretRangeFromPoint?.(input.x, input.y);
    if (range?.startContainer) {
      return resolveDomCaretOffset({
        node: range.startContainer,
        offset: range.startOffset,
        container: block
      });
    }
  } catch {
    return null;
  }
  return null;
}

export function headingSourcePrefixLength(rawLine: string): number {
  const clean = rawLine.replace(/\r$/, '');
  const match = /^(#{1,6}(?:[ \t]+|$))/.exec(clean);
  return match ? (match[1]?.length ?? 0) : 0;
}

export function codeBlockBodyStartOffset(rawBlock: string): number {
  const newlineIndex = rawBlock.indexOf('\n');
  return newlineIndex >= 0 ? newlineIndex + 1 : 0;
}

/**
 * Maps a visible character offset inside rendered inline Markdown text back to
 * the corresponding character offset in the raw Markdown source segment.
 */
export function mapInlineVisibleOffsetToRaw(source: string, visibleOffset: number): number {
  const target = Math.max(0, Math.floor(visibleOffset));
  if (target === 0 || !source) return 0;
  let rawIndex = 0;
  let visible = 0;
  const finish = (): number => Math.min(source.length, rawIndex);

  while (rawIndex < source.length && visible < target) {
    const ch = source[rawIndex] ?? '';
    // Backslash escape: skip the backslash and consume the escaped character.
    if (ch === '\\' && rawIndex + 1 < source.length) {
      rawIndex += 2;
      visible += 1;
      continue;
    }
    // Inline code span: skip matching opening/closing backticks.
    if (ch === '`') {
      let tickLen = 1;
      while (source[rawIndex + tickLen] === '`') tickLen += 1;
      const closeIndex = source.indexOf('`'.repeat(tickLen), rawIndex + tickLen);
      if (closeIndex >= 0) {
        const innerStart = rawIndex + tickLen;
        const innerLen = closeIndex - innerStart;
        const remaining = target - visible;
        if (remaining <= innerLen) return innerStart + remaining;
        visible += innerLen;
        rawIndex = closeIndex + tickLen;
        continue;
      }
    }
    // Markdown link [label](url): count only the visible label text.
    if (ch === '[') {
      const labelClose = source.indexOf('](', rawIndex + 1);
      if (labelClose >= 0) {
        const urlClose = source.indexOf(')', labelClose + 2);
        if (urlClose >= 0) {
          const innerSource = source.slice(rawIndex + 1, labelClose);
          const innerVisible = mapInlineVisibleLength(innerSource);
          if (target <= visible + innerVisible) {
            return rawIndex + 1 + mapInlineVisibleOffsetToRaw(innerSource, target - visible);
          }
          visible += innerVisible;
          rawIndex = urlClose + 1;
          continue;
        }
      }
    }
    // Paired inline emphasis / strikethrough markers: **, __, ~~, *, _.
    const doubleMarker = source.slice(rawIndex, rawIndex + 2);
    if (doubleMarker === '**' || doubleMarker === '__' || doubleMarker === '~~') {
      const closeIndex = source.indexOf(doubleMarker, rawIndex + 2);
      if (closeIndex > rawIndex + 2) {
        const innerSource = source.slice(rawIndex + 2, closeIndex);
        const innerVisible = mapInlineVisibleLength(innerSource);
        if (target <= visible + innerVisible) {
          return rawIndex + 2 + mapInlineVisibleOffsetToRaw(innerSource, target - visible);
        }
        visible += innerVisible;
        rawIndex = closeIndex + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const closeIndex = source.indexOf(ch, rawIndex + 1);
      if (closeIndex > rawIndex + 1) {
        const innerSource = source.slice(rawIndex + 1, closeIndex);
        const innerVisible = mapInlineVisibleLength(innerSource);
        if (target <= visible + innerVisible) {
          return rawIndex + 1 + mapInlineVisibleOffsetToRaw(innerSource, target - visible);
        }
        visible += innerVisible;
        rawIndex = closeIndex + 1;
        continue;
      }
    }
    rawIndex += 1;
    visible += 1;
  }
  return finish();
}

function mapInlineVisibleLength(source: string): number {
  let rawIndex = 0;
  let visible = 0;
  while (rawIndex < source.length) {
    const ch = source[rawIndex] ?? '';
    if (ch === '\\' && rawIndex + 1 < source.length) {
      rawIndex += 2;
      visible += 1;
      continue;
    }
    if (ch === '`') {
      let tickLen = 1;
      while (source[rawIndex + tickLen] === '`') tickLen += 1;
      const closeIndex = source.indexOf('`'.repeat(tickLen), rawIndex + tickLen);
      if (closeIndex >= 0) {
        visible += closeIndex - (rawIndex + tickLen);
        rawIndex = closeIndex + tickLen;
        continue;
      }
    }
    if (ch === '[') {
      const labelClose = source.indexOf('](', rawIndex + 1);
      if (labelClose >= 0) {
        const urlClose = source.indexOf(')', labelClose + 2);
        if (urlClose >= 0) {
          visible += mapInlineVisibleLength(source.slice(rawIndex + 1, labelClose));
          rawIndex = urlClose + 1;
          continue;
        }
      }
    }
    const doubleMarker = source.slice(rawIndex, rawIndex + 2);
    if (doubleMarker === '**' || doubleMarker === '__' || doubleMarker === '~~') {
      const closeIndex = source.indexOf(doubleMarker, rawIndex + 2);
      if (closeIndex > rawIndex + 2) {
        visible += mapInlineVisibleLength(source.slice(rawIndex + 2, closeIndex));
        rawIndex = closeIndex + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const closeIndex = source.indexOf(ch, rawIndex + 1);
      if (closeIndex > rawIndex + 1) {
        visible += mapInlineVisibleLength(source.slice(rawIndex + 1, closeIndex));
        rawIndex = closeIndex + 1;
        continue;
      }
    }
    rawIndex += 1;
    visible += 1;
  }
  return visible;
}

export function tableCellSourceBounds(
  line: string,
  cellIndex: number
): { start: number; end: number; contentStart: number; contentEnd: number } | null {
  const cells: Array<{ start: number; end: number }> = [];
  let start = 0;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char !== '|') continue;
    if (start === 0 && index === 0) {
      start = 1;
      continue;
    }
    cells.push({ start, end: index });
    start = index + 1;
  }
  if (start < line.length) cells.push({ start, end: line.length });
  const cell = cells[Math.max(0, Math.min(cells.length - 1, cellIndex))];
  if (!cell) return null;
  let contentStart = cell.start;
  while (
    contentStart < cell.end &&
    (line[contentStart] === ' ' || line[contentStart] === '\t')
  ) {
    contentStart += 1;
  }
  let contentEnd = cell.end;
  while (
    contentEnd > contentStart &&
    (line[contentEnd - 1] === ' ' || line[contentEnd - 1] === '\t')
  ) {
    contentEnd -= 1;
  }
  return { start: cell.start, end: cell.end, contentStart, contentEnd };
}

/** Map a table cell index to the source column at the start of that cell's text. */
export function tableCellSourceColumn(line: string, cellIndex: number): number {
  const bounds = tableCellSourceBounds(line, cellIndex);
  return bounds ? bounds.contentStart : 0;
}
export function navigateBlockCaret(params: {
  blocks: LiveMarkdownBlock[];
  activeLine: number;
  draft: string;
  selectionStart: number;
  direction: -1 | 1;
}): { line: number; column: number } | null {
  const { blocks, activeLine, draft, selectionStart, direction } = params;
  const blockIndex = blocks.findIndex(
    (block) => activeLine >= block.startLine && activeLine <= block.endLine
  );
  if (blockIndex < 0) return null;
  const block = blocks[blockIndex];
  if (!block) return null;
  const beforeCaret = draft.slice(0, selectionStart);
  const caretLineInDraft = beforeCaret.split('\n').length - 1;
  const caretColumn = selectionStart - (beforeCaret.lastIndexOf('\n') + 1);
  const draftLines = draft.split('\n');
  if (block.kind === 'code' || block.node) {
    if (direction === -1 && caretLineInDraft > 0) return null;
    if (direction === 1 && caretLineInDraft < draftLines.length - 1) return null;
  }
  const targetBlock = blocks[blockIndex + direction];
  if (!targetBlock) return null;
  if (direction === -1) {
    const targetLines = targetBlock.raw.split('\n');
    const lastLine = targetLines[targetLines.length - 1] ?? '';
    return { line: targetBlock.endLine, column: Math.min(caretColumn, lastLine.length) };
  }
  const firstLine = targetBlock.raw.split('\n')[0] ?? '';
  return { line: targetBlock.startLine, column: Math.min(caretColumn, firstLine.length) };
}

/** IME-safe commit gate: never commit/reflow while composing, and ignore duplicate values. */
export function shouldCommitLiveText(params: {
  composing: boolean;
  lastCommitted: string;
  next: string;
}): boolean {
  if (params.composing) return false;
  return params.next !== params.lastCommitted;
}

export function insertSnippetAtOffset(
  markdown: string,
  start: number,
  end: number,
  snippet: string,
  options?: { blockLevel?: boolean }
): { markdown: string; cursor: number } {
  const safeStart = Math.max(0, Math.min(start, markdown.length));
  const safeEnd = Math.max(safeStart, Math.min(end, markdown.length));
  const cleanSnippet = snippet.replace(/\r\n?/g, '\n');
  let prefix = '';
  let suffix = '';
  if (options?.blockLevel) {
    if (safeStart > 0 && markdown[safeStart - 1] !== '\n') prefix = '\n';
    if (safeEnd < markdown.length && markdown[safeEnd] !== '\n') suffix = '\n';
  }
  const next = `${markdown.slice(0, safeStart)}${prefix}${cleanSnippet}${suffix}${markdown.slice(safeEnd)}`;
  return { markdown: next, cursor: safeStart + prefix.length + cleanSnippet.length };
}

export function isManualCropCaptureSource(captureSource?: string): boolean {
  const normalized = (captureSource ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (NON_MANUAL_CAPTURE_SOURCE_RE.test(normalized)) return false;
  return MANUAL_CAPTURE_SOURCE_RE.test(normalized);
}

export function buildInlineImageMarkdown(
  card: Pick<CardDto, 'id' | 'anchor' | 'anchorSeconds'>
): string {
  const anchor = card.anchor || formatAnchor(card.anchorSeconds);
  return `![${anchor} 截图](studydesk-card:${card.id})`;
}

/**
 * Astra R2 P2-3: strip the auto-generated leading timestamp prefix from the
 * visible caption label when the right-hand meta badge already renders the
 * timestamp, while keeping the full `<img alt>` intact for accessibility.
 */
export function formatVisibleFigureCaption(
  alt: string,
  anchorLabel: string,
  fallbackLabel = '截图'
): string {
  const trimmed = alt.trim();
  if (!trimmed) return fallbackLabel;
  if (!anchorLabel.trim()) return trimmed;
  const stripped = trimmed.replace(/^\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*(?:[-·—:]\s*)?/, '').trim();
  if (!stripped || stripped === anchorLabel.trim()) return fallbackLabel;
  return stripped;
}

export function markdownReferencesCard(markdown: string, cardId: string): boolean {
  const escaped = cardId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`studydesk-card:${escaped}(?![A-Za-z0-9._-])`).test(markdown);
}

export function isEligibleAutoInsertCaptureCard(card: CardDto, currentCourseUrl: string): boolean {
  if (card.track === 'distill') return false;
  if (card.source === 'extension') return false;
  if (!card.imageUrl) return false;
  const captureSource = (card.captureSource ?? '').trim();
  if (captureSource) {
    if (!isManualCropCaptureSource(captureSource)) return false;
  } else if (card.source !== 'webview') {
    // Legacy webview manual `S` captures may predate captureSource tagging.
    return false;
  }
  if (!currentCourseUrl || !card.courseUrl) return false;
  return isSameLessonUrl(card.courseUrl, currentCourseUrl);
}

/**
 * Item #244 / Astra R1 P1-8: returns ALL eligible newly-arrived S-capture cards
 * in deterministic order so a burst snapshot with multiple captures never drops
 * any card.
 */
export function pickEligibleAutoInsertCaptureCards(params: {
  cards: CardDto[];
  newCardIds?: ReadonlySet<string> | ReadonlyArray<string>;
  currentCourseUrl: string;
  insertedCardIds: ReadonlySet<string>;
  markdown?: string;
}): CardDto[] {
  const newIds = params.newCardIds ? new Set(params.newCardIds) : null;
  const candidates: CardDto[] = [];
  const seen = new Set<string>();
  for (const card of params.cards) {
    if (seen.has(card.id)) continue;
    if (newIds && !newIds.has(card.id)) continue;
    if (params.insertedCardIds.has(card.id)) continue;
    if (params.markdown && markdownReferencesCard(params.markdown, card.id)) continue;
    if (!isEligibleAutoInsertCaptureCard(card, params.currentCourseUrl)) continue;
    seen.add(card.id);
    candidates.push(card);
  }
  return candidates;
}

export function pickAutoInsertCaptureCard(params: {
  cards: CardDto[];
  newCardIds?: ReadonlySet<string> | ReadonlyArray<string>;
  focusedCardId?: string | null;
  currentCardId?: string | null;
  currentCourseUrl: string;
  insertedCardIds: ReadonlySet<string>;
  markdown?: string;
}): CardDto | null {
  const newIds = params.newCardIds ? new Set(params.newCardIds) : null;
  const candidates = pickEligibleAutoInsertCaptureCards(params);
  if (candidates.length === 0) return null;
  const preferredIds = [params.focusedCardId, params.currentCardId].filter((id): id is string =>
    Boolean(id)
  );
  for (const preferredId of preferredIds) {
    const knownCard = params.cards.find((card) => card.id === preferredId);
    if (!knownCard) continue;
    if (newIds && !newIds.has(knownCard.id)) continue;
    return candidates.find((card) => card.id === preferredId) ?? null;
  }
  return candidates[candidates.length - 1] ?? null;
}

export interface CaptureAutoInsertPlan {
  inserted: boolean;
  card: CardDto | null;
  snippet: string;
  markdown: string;
  cursor: number;
  insertedCardId?: string;
}

export function planCaptureAutoInsert(params: {
  markdown: string;
  cards: CardDto[];
  newCardIds?: ReadonlySet<string> | ReadonlyArray<string>;
  focusedCardId?: string | null;
  currentCardId?: string | null;
  currentCourseUrl: string;
  insertedCardIds: ReadonlySet<string>;
  selection?: { start: number; end: number } | null;
}): CaptureAutoInsertPlan {
  const card = pickAutoInsertCaptureCard(params);
  if (!card) {
    return {
      inserted: false,
      card: null,
      snippet: '',
      markdown: params.markdown,
      cursor: params.markdown.length
    };
  }
  const snippet = buildInlineImageMarkdown(card);
  const selection = params.selection ?? {
    start: params.markdown.length,
    end: params.markdown.length
  };
  const inserted = insertSnippetAtOffset(params.markdown, selection.start, selection.end, snippet, {
    blockLevel: true
  });
  return {
    inserted: true,
    card,
    snippet,
    markdown: inserted.markdown,
    cursor: inserted.cursor,
    insertedCardId: card.id
  };
}

export function validateInlineImageFile(file: { type?: string; size?: number }): {
  ok: boolean;
  error?: string;
} {
  const type = (file.type ?? '').toLowerCase();
  if (!(INLINE_IMAGE_MIME_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: '仅支持 PNG / JPG / WebP 图片' };
  }
  if (typeof file.size === 'number' && file.size > INLINE_IMAGE_MAX_BYTES) {
    return { ok: false, error: '图片不能超过 10 MiB' };
  }
  return { ok: true };
}

export function validateInlineImageDataUrl(dataUrl: string): {
  ok: boolean;
  error?: string;
  mime?: string;
  bytes?: number;
} {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    dataUrl.trim()
  );
  if (!match) return { ok: false, error: '仅支持 PNG / JPG / WebP 图片' };
  const base64 = (match[2] ?? '').replace(/\s+/g, '');
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - padding;
  if (bytes > INLINE_IMAGE_MAX_BYTES) return { ok: false, error: '图片不能超过 10 MiB' };
  return { ok: true, mime: (match[1] ?? '').toLowerCase(), bytes };
}

function findBlockContaining(blocks: LiveMarkdownBlock[], line: number): LiveMarkdownBlock | null {
  return blocks.find((block) => line >= block.startLine && line <= block.endLine) ?? null;
}

export const LiveMarkdownEditor = forwardRef<LiveMarkdownEditorHandle, LiveMarkdownEditorProps>(
  function LiveMarkdownEditor(
    {
      value,
      onChange,
      onSave,
      onSeek,
      currentCourseUrl = '',
      readOnly = false,
      disableTimestampShortcut = false,
      resolveImageSrc,
      onClickWikilink,
      onCompositionStateChange,
      onBlur,
      headingIdPrefix,
      currentTimeSeconds = 0,
      getCurrentTimeSeconds,
      cardsById,
      sourceMode = false,
      shortcutOverrides,
      onToggleSourceMode,
      placeholder = noteShortcutLabels().placeholder,
      resetKey,
      onPasteImageFile,
      onPasteImagePath,
      className
    },
    ref
  ): ReactElement {
    const editorRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);
    const valueRef = useRef(value);
    const lastEmittedRef = useRef<string | null>(null);
    const activeLineRef = useRef<number | null>(null);
    const draftRef = useRef('');
    const composingRef = useRef(false);
    const caretRestoreRef = useRef<number | null>(null);
    const sourceSelectionRef = useRef<{ start: number; end: number } | null>(null);
    const sourceCaretRequestRef = useRef<{ start: number; end: number } | null>(null);
    const lastDocSelectionRef = useRef<{ start: number; end: number }>({
      start: value.length,
      end: value.length
    });
    const historyRef = useRef<{
      past: EditorHistorySnapshot[];
      future: EditorHistorySnapshot[];
      lastTypingAt: number;
      lastKind: 'typing' | 'structural' | null;
    }>({ past: [], future: [], lastTypingAt: 0, lastKind: null });
    const compositionStartSnapshotRef = useRef<EditorHistorySnapshot | null>(null);
    const suppressHistoryRef = useRef(false);
    const previousSourceModeRef = useRef(sourceMode);
    const savedScrollRef = useRef(0);
    useLayoutEffect(() => {
      const scrollElement = sourceMode ? sourceTextareaRef.current : editorRef.current;
      if (scrollElement) scrollElement.scrollTop = savedScrollRef.current;
      return () => {
        if (scrollElement) savedScrollRef.current = scrollElement.scrollTop;
      };
    }, [sourceMode]);
    const [activeLine, setActiveLine] = useState<number | null>(null);
    const [draft, setDraft] = useState('');
    const [sourceDraft, setSourceDraft] = useState(value);
    const [caretRequest, setCaretRequest] = useState<{
      line: number;
      columnStart: number;
      columnEnd: number;
      id: number;
    } | null>(null);
    const caretRequestIdRef = useRef(0);
    const previousBlocksRef = useRef<LiveMarkdownBlock[]>([]);
    valueRef.current = value;
    activeLineRef.current = activeLine;
    draftRef.current = draft;

    const markdownDocument = useMemo(
      () => (sourceMode ? null : parseLiveMarkdownDocument(value)),
      [value, sourceMode]
    );
    const headingLineIds = useMemo(
      () =>
        headingIdPrefix !== undefined && !sourceMode && markdownDocument
          ? new Map(
              parseMarkdownHeadingsFromRoot(markdownDocument, headingIdPrefix).map((heading) => [
                heading.line,
                heading.id
              ])
            )
          : null,
      [markdownDocument, headingIdPrefix, sourceMode]
    );
    const parsedBlocks = useMemo(
      () => (sourceMode ? [] : parseLiveMarkdownBlocks(value, markdownDocument ?? undefined)),
      [value, markdownDocument, sourceMode]
    );
    const blocksRef = useRef<LiveMarkdownBlock[]>([]);
    blocksRef.current = parsedBlocks;
    const blocks = useMemo(() => {
      const next = reuseLiveMarkdownBlocks(previousBlocksRef.current, parsedBlocks);
      previousBlocksRef.current = next;
      return next;
    }, [parsedBlocks]);
    const isDocumentBlank = sourceMode
      ? value.trim().length === 0
      : blocks.every((block) => block.kind === 'empty');
    const activeBlockIndex =
      activeLine === null
        ? -1
        : blocks.findIndex((block) => activeLine >= block.startLine && activeLine <= block.endLine);
    const activeBlock = activeBlockIndex >= 0 ? (blocks[activeBlockIndex] ?? null) : null;

    const resolveImageSrcRef = useRef(resolveImageSrc);
    resolveImageSrcRef.current = resolveImageSrc;
    const onClickWikilinkRef = useRef(onClickWikilink);
    onClickWikilinkRef.current = onClickWikilink;
    const inlineOptions = useMemo<InlineRenderOptions>(
      () => ({
        onJumpCard: onSeek ? (target: CardJumpTarget) => onSeek(target) : undefined,
        currentCourseUrl,
        cardsById,
        resolveImageSrc: (src: string) => resolveImageSrcRef.current?.(src) ?? null,
        onClickWikilink: (target: string) => onClickWikilinkRef.current?.(target),
        headingIdPrefix,
        ...(headingLineIds ? { markdownHeadingIds: headingLineIds } : {})
      }),
      [onSeek, currentCourseUrl, cardsById, headingIdPrefix, headingLineIds]
    );
    const markdownRenderer = useMemo(
      () =>
        sourceMode || !markdownDocument
          ? null
          : createNoteMarkdownRenderer(value, markdownDocument, inlineOptions),
      [value, markdownDocument, inlineOptions, sourceMode]
    );

    const captureCurrentSnapshot = useCallback(
      (explicitSelection?: { start: number; end: number } | null): EditorHistorySnapshot => {
        const base = valueRef.current;
        if (explicitSelection) {
          return {
            markdown: base,
            activeLine: activeLineRef.current,
            selStart: Math.max(0, Math.min(explicitSelection.start, base.length)),
            selEnd: Math.max(0, Math.min(explicitSelection.end, base.length))
          };
        }
        if (sourceMode) {
          const el = sourceTextareaRef.current;
          const start = el?.selectionStart ?? sourceSelectionRef.current?.start ?? base.length;
          const end = el?.selectionEnd ?? sourceSelectionRef.current?.end ?? start;
          return {
            markdown: base,
            activeLine: null,
            selStart: Math.max(0, Math.min(start, base.length)),
            selEnd: Math.max(0, Math.min(end, base.length))
          };
        }
        const line = activeLineRef.current;
        const el = textareaRef.current;
        if (line !== null && el) {
          const block = findBlockContaining(parseLiveMarkdownBlocks(base), line);
          if (block) {
            const blockStart = blockStartDocOffset(base, block.startLine);
            const start = Math.max(0, Math.min(blockStart + (el.selectionStart ?? 0), base.length));
            const end = Math.max(0, Math.min(blockStart + (el.selectionEnd ?? 0), base.length));
            return { markdown: base, activeLine: line, selStart: start, selEnd: end };
          }
        }
        const fallbackStart = Math.max(0, Math.min(lastDocSelectionRef.current.start, base.length));
        const fallbackEnd = Math.max(0, Math.min(lastDocSelectionRef.current.end, base.length));
        return {
          markdown: base,
          activeLine: line,
          selStart: fallbackStart,
          selEnd: fallbackEnd
        };
      },
      [sourceMode]
    );

    const pushHistoryBefore = useCallback(
      (before: EditorHistorySnapshot, kind: 'typing' | 'structural'): void => {
        if (suppressHistoryRef.current) return;
        const history = historyRef.current;
        const now = Date.now();
        history.future = [];
        if (
          kind === 'typing' &&
          history.lastKind === 'typing' &&
          now - history.lastTypingAt < 700 &&
          history.past.length > 0
        ) {
          history.lastTypingAt = now;
          return;
        }
        const top = history.past[history.past.length - 1];
        if (
          kind === 'typing' &&
          top &&
          top.markdown === before.markdown &&
          top.selStart === before.selStart &&
          top.selEnd === before.selEnd
        ) {
          history.lastTypingAt = now;
          return;
        }
        history.past.push(before);
        if (history.past.length > MAX_EDITOR_HISTORY) {
          history.past.splice(0, history.past.length - MAX_EDITOR_HISTORY);
        }
        history.lastKind = kind;
        history.lastTypingAt = now;
      },
      []
    );

    const emitMarkdown = useCallback(
      (next: string, options?: { immediate?: boolean }): boolean => {
        if (readOnly || next === valueRef.current) return false;
        valueRef.current = next;
        lastEmittedRef.current = next;
        onChange(next, options);
        return true;
      },
      [onChange, readOnly]
    );

    const applyStructuralEdit = useCallback(
      (
        nextMarkdown: string,
        targetLine: number,
        column: number,
        options?: {
          immediate?: boolean;
          columnEnd?: number;
          beforeSnapshot?: EditorHistorySnapshot;
          recordHistory?: boolean;
        }
      ): void => {
        if (options?.recordHistory !== false && nextMarkdown !== valueRef.current) {
          pushHistoryBefore(options?.beforeSnapshot ?? captureCurrentSnapshot(), 'structural');
        }
        emitMarkdown(nextMarkdown, options);
        const nextBlocks = parseLiveMarkdownBlocks(nextMarkdown);
        const lineCount = nextMarkdown.split('\n').length;
        const safeLine = Math.max(0, Math.min(targetLine, lineCount - 1));
        const targetBlock =
          findBlockContaining(nextBlocks, safeLine) ?? nextBlocks[nextBlocks.length - 1] ?? null;
        if (targetBlock) {
          const targetLines = targetBlock.raw.split('\n');
          const lineOffset = Math.max(
            0,
            Math.min(safeLine - targetBlock.startLine, targetLines.length - 1)
          );
          const lineLen = (targetLines[lineOffset] ?? '').length;
          const nextColumnStart = Math.max(0, Math.min(column, lineLen));
          const nextColumnEnd =
            options?.columnEnd !== undefined
              ? Math.max(nextColumnStart, Math.min(options.columnEnd, lineLen))
              : nextColumnStart;
          const docStart = lineColumnToDocOffset(nextMarkdown, safeLine, nextColumnStart);
          const docEnd = lineColumnToDocOffset(nextMarkdown, safeLine, nextColumnEnd);
          lastDocSelectionRef.current = { start: docStart, end: docEnd };
          setActiveLine(safeLine);
          activeLineRef.current = safeLine;
          setDraft(targetBlock.raw);
          draftRef.current = targetBlock.raw;
          caretRequestIdRef.current += 1;
          setCaretRequest({
            line: safeLine,
            columnStart: nextColumnStart,
            columnEnd: nextColumnEnd,
            id: caretRequestIdRef.current
          });
        } else {
          lastDocSelectionRef.current = { start: nextMarkdown.length, end: nextMarkdown.length };
          setActiveLine(null);
          activeLineRef.current = null;
          setDraft('');
          draftRef.current = '';
        }
      },
      [captureCurrentSnapshot, emitMarkdown, pushHistoryBefore]
    );

    const restoreHistorySnapshot = useCallback(
      (snapshot: EditorHistorySnapshot): void => {
        suppressHistoryRef.current = true;
        try {
          const nextMd = snapshot.markdown;
          const safeStart = Math.max(0, Math.min(snapshot.selStart, nextMd.length));
          const safeEnd = Math.max(safeStart, Math.min(snapshot.selEnd, nextMd.length));
          lastDocSelectionRef.current = { start: safeStart, end: safeEnd };
          if (sourceMode) {
            setSourceDraft(nextMd);
            sourceSelectionRef.current = { start: safeStart, end: safeEnd };
            emitMarkdown(nextMd);
            window.requestAnimationFrame(() => {
              const target = sourceTextareaRef.current;
              if (!target) return;
              target.focus();
              target.setSelectionRange(
                Math.min(safeStart, target.value.length),
                Math.min(safeEnd, target.value.length)
              );
            });
            return;
          }
          if (snapshot.activeLine === null) {
            setActiveLine(null);
            activeLineRef.current = null;
            setDraft('');
            draftRef.current = '';
            setCaretRequest(null);
            emitMarkdown(nextMd);
            return;
          }
          const nextBlocks = parseLiveMarkdownBlocks(nextMd);
          const startPos = docOffsetToLineColumn(nextMd, safeStart);
          const targetLine = Math.max(
            0,
            Math.min(snapshot.activeLine, Math.max(0, nextMd.split('\n').length - 1))
          );
          const targetBlock =
            findBlockContaining(nextBlocks, targetLine) ??
            findBlockContaining(nextBlocks, startPos.line) ??
            nextBlocks[nextBlocks.length - 1] ??
            null;
          emitMarkdown(nextMd);
          if (targetBlock) {
            const blockStart = blockStartDocOffset(nextMd, targetBlock.startLine);
            const localStart = Math.max(
              0,
              Math.min(safeStart - blockStart, targetBlock.raw.length)
            );
            const localEnd = Math.max(
              localStart,
              Math.min(safeEnd - blockStart, targetBlock.raw.length)
            );
            const localStartPos = docOffsetToLineColumn(targetBlock.raw, localStart);
            const restoreLine = targetBlock.startLine + localStartPos.line;
            setActiveLine(restoreLine);
            activeLineRef.current = restoreLine;
            setDraft(targetBlock.raw);
            draftRef.current = targetBlock.raw;
            caretRequestIdRef.current += 1;
            setCaretRequest({
              line: restoreLine,
              columnStart: localStartPos.column,
              columnEnd: localStartPos.column + (localEnd - localStart),
              id: caretRequestIdRef.current
            });
          } else {
            setActiveLine(null);
            activeLineRef.current = null;
            setDraft('');
            draftRef.current = '';
          }
        } finally {
          suppressHistoryRef.current = false;
        }
      },
      [emitMarkdown, sourceMode]
    );

    const performUndo = useCallback((): boolean => {
      if (readOnly || composingRef.current) return false;
      const history = historyRef.current;
      const previous = history.past.pop();
      if (!previous) return false;
      history.future.push(captureCurrentSnapshot());
      if (history.future.length > MAX_EDITOR_HISTORY) {
        history.future.splice(0, history.future.length - MAX_EDITOR_HISTORY);
      }
      history.lastKind = null;
      restoreHistorySnapshot(previous);
      return true;
    }, [captureCurrentSnapshot, restoreHistorySnapshot, readOnly]);

    const performRedo = useCallback((): boolean => {
      if (readOnly || composingRef.current) return false;
      const history = historyRef.current;
      const next = history.future.pop();
      if (!next) return false;
      history.past.push(captureCurrentSnapshot());
      if (history.past.length > MAX_EDITOR_HISTORY) {
        history.past.splice(0, history.past.length - MAX_EDITOR_HISTORY);
      }
      history.lastKind = null;
      restoreHistorySnapshot(next);
      return true;
    }, [captureCurrentSnapshot, restoreHistorySnapshot, readOnly]);

    const rebaseHistory = useCallback((baseMarkdown: string, mergedMarkdown?: string): void => {
      const history = historyRef.current;
      const targetMd = mergedMarkdown ?? baseMarkdown;
      if (targetMd === baseMarkdown) {
        history.past = [];
        history.future = [];
        history.lastKind = null;
        history.lastTypingAt = 0;
        lastDocSelectionRef.current = { start: baseMarkdown.length, end: baseMarkdown.length };
        return;
      }
      const combineBase = (staged: string): string => {
        if (baseMarkdown.trim().length === 0) return staged;
        if (staged.trim().length === 0) return baseMarkdown;
        return `${baseMarkdown.replace(/\n+$/, '')}\n\n${staged}`;
      };
      const rebasedPast: EditorHistorySnapshot[] = [];
      for (const snap of history.past) {
        const nextMd = combineBase(snap.markdown);
        if (rebasedPast.length > 0 && rebasedPast[rebasedPast.length - 1]?.markdown === nextMd) {
          continue;
        }
        const prefixLen = Math.max(0, nextMd.length - snap.markdown.length);
        const selStart =
          nextMd === baseMarkdown
            ? baseMarkdown.length
            : Math.max(0, Math.min(prefixLen + snap.selStart, nextMd.length));
        const selEnd =
          nextMd === baseMarkdown
            ? baseMarkdown.length
            : Math.max(selStart, Math.min(prefixLen + snap.selEnd, nextMd.length));
        rebasedPast.push({
          markdown: nextMd,
          activeLine: null,
          selStart,
          selEnd
        });
      }
      if (rebasedPast.length === 0 || rebasedPast[0]?.markdown !== baseMarkdown) {
        rebasedPast.unshift({
          markdown: baseMarkdown,
          activeLine: null,
          selStart: baseMarkdown.length,
          selEnd: baseMarkdown.length
        });
      }
      history.past = rebasedPast.slice(-MAX_EDITOR_HISTORY);
      history.future = [];
      history.lastKind = null;
      history.lastTypingAt = 0;
      const prevStaged = valueRef.current;
      if (activeLineRef.current !== null && targetMd.endsWith(prevStaged)) {
        const addedPrefix = targetMd.slice(0, targetMd.length - prevStaged.length);
        const addedLines = addedPrefix ? addedPrefix.split('\n').length - 1 : 0;
        if (addedLines > 0) {
          const shiftedLine = activeLineRef.current + addedLines;
          activeLineRef.current = shiftedLine;
          setActiveLine(shiftedLine);
        }
      }
      lastDocSelectionRef.current = { start: targetMd.length, end: targetMd.length };
    }, []);

    const activateBlock = useCallback(
      (block: LiveMarkdownBlock, line: number, column: number) => {
        if (readOnly) return;
        setActiveLine(line);
        activeLineRef.current = line;
        setDraft(block.raw);
        draftRef.current = block.raw;
        const docOffset = lineColumnToDocOffset(valueRef.current, line, column);
        lastDocSelectionRef.current = { start: docOffset, end: docOffset };
        caretRequestIdRef.current += 1;
        setCaretRequest({
          line,
          columnStart: column,
          columnEnd: column,
          id: caretRequestIdRef.current
        });
      },
      [readOnly]
    );

    const commitDraftValue = useCallback(
      (nextDraft: string): void => {
        if (readOnly || composingRef.current) return;
        const line = activeLineRef.current;
        if (line === null) return;
        const baseMarkdown = valueRef.current;
        const block = findBlockContaining(blocksRef.current, line);
        if (!block) return;
        const nextMarkdown = replaceBlockRange(baseMarkdown, block, nextDraft.split('\n'));
        draftRef.current = nextDraft;
        emitMarkdown(nextMarkdown);
      },
      [emitMarkdown, readOnly]
    );

    useEffect(() => {
      if (sourceMode) {
        if (!composingRef.current) setSourceDraft(value);
        return;
      }
      if (lastEmittedRef.current === value) {
        lastEmittedRef.current = null;
      } else if (!composingRef.current && activeLineRef.current !== null) {
        const line = activeLineRef.current;
        const nextBlock = findBlockContaining(parseLiveMarkdownBlocks(value), line);
        if (nextBlock) {
          setDraft(nextBlock.raw);
          draftRef.current = nextBlock.raw;
        } else {
          setActiveLine(null);
          activeLineRef.current = null;
          setDraft('');
          draftRef.current = '';
        }
      }
    }, [value, sourceMode]);

    useEffect(() => {
      if (previousSourceModeRef.current === sourceMode) return;
      previousSourceModeRef.current = sourceMode;
      sourceCaretRequestRef.current = sourceMode ? { ...lastDocSelectionRef.current } : null;
      if (sourceMode) {
        setActiveLine(null);
        activeLineRef.current = null;
        setDraft('');
        draftRef.current = '';
        setSourceDraft(valueRef.current);
      } else if (!readOnly) {
        const caret = docOffsetToLineColumn(valueRef.current, lastDocSelectionRef.current.start);
        const block = findBlockContaining(parseLiveMarkdownBlocks(valueRef.current), caret.line);
        if (block) activateBlock(block, caret.line, caret.column);
      }
    }, [sourceMode, readOnly, activateBlock]);

    useEffect(() => {
      const el = sourceTextareaRef.current;
      const selection = sourceCaretRequestRef.current;
      if (!sourceMode || !selection || !el || sourceDraft !== value) return;
      // A controlled textarea resets its selection when it receives newer source text.
      sourceCaretRequestRef.current = null;
      el.focus();
      el.setSelectionRange(selection.start, selection.end);
      sourceSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd };
    }, [sourceMode, sourceDraft, value]);

    useEffect(() => {
      if (resetKey === undefined) return;
      composingRef.current = false;
      compositionStartSnapshotRef.current = null;
      historyRef.current = { past: [], future: [], lastTypingAt: 0, lastKind: null };
      lastDocSelectionRef.current = { start: 0, end: 0 };
      sourceSelectionRef.current = null;
      sourceCaretRequestRef.current = null;
      setActiveLine(null);
      activeLineRef.current = null;
      setDraft('');
      draftRef.current = '';
      setCaretRequest(null);
    }, [resetKey]);

    useEffect(() => {
      if (sourceMode || activeLine === null || composingRef.current) return;
      if (value !== valueRef.current) return;
      if (!activeBlock) {
        setActiveLine(null);
        activeLineRef.current = null;
        setDraft('');
        draftRef.current = '';
        return;
      }
      if (activeBlock.raw !== draft) {
        const el = textareaRef.current;
        const previousCaret = el ? el.selectionStart : 0;
        setDraft(activeBlock.raw);
        draftRef.current = activeBlock.raw;
        caretRestoreRef.current = Math.min(previousCaret, activeBlock.raw.length);
      }
    }, [blocks, activeBlock, activeLine, draft, sourceMode]);

    useEffect(() => {
      if (sourceMode) return;
      const el = textareaRef.current;
      if (!el || !activeBlock) return;
      if (caretRequest) {
        const startOffset = offsetForLineColumn(
          activeBlock.raw,
          caretRequest.line - activeBlock.startLine,
          caretRequest.columnStart
        );
        const endOffset = Math.max(
          startOffset,
          Math.min(
            startOffset + Math.max(0, caretRequest.columnEnd - caretRequest.columnStart),
            el.value.length
          )
        );
        el.focus();
        el.setSelectionRange(startOffset, endOffset);
        const blockStart = blockStartDocOffset(valueRef.current, activeBlock.startLine);
        lastDocSelectionRef.current = {
          start: blockStart + startOffset,
          end: blockStart + endOffset
        };
        setCaretRequest(null);
        return;
      }
      if (caretRestoreRef.current !== null) {
        const position = Math.max(0, Math.min(caretRestoreRef.current, el.value.length));
        el.focus();
        el.setSelectionRange(position, position);
        caretRestoreRef.current = null;
      }
    }, [activeBlock, caretRequest, draft, sourceMode]);

    useEffect(() => {
      if (sourceMode) return;
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.max(el.scrollHeight, 24)}px`;
    }, [draft, activeBlock, sourceMode]);

    const handleTextareaChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
      if (readOnly) return;
      const nextDraft = event.currentTarget.value;
      const shouldCommit = shouldCommitLiveText({
        composing: composingRef.current,
        lastCommitted: draftRef.current,
        next: nextDraft
      });
      const beforeSnapshot = shouldCommit
        ? captureCurrentSnapshot(lastDocSelectionRef.current)
        : null;
      setDraft(nextDraft);
      draftRef.current = nextDraft;
      if (shouldCommit) {
        if (beforeSnapshot) pushHistoryBefore(beforeSnapshot, 'typing');
        const line = activeLineRef.current;
        const block = line === null ? undefined : findBlockContaining(blocks, line);
        const blockStart = block ? blockStartDocOffset(valueRef.current, block.startLine) : 0;
        const start = blockStart + event.currentTarget.selectionStart;
        const end = blockStart + event.currentTarget.selectionEnd;
        commitDraftValue(nextDraft);
        if (!block) return;
        lastDocSelectionRef.current = { start, end };
        const next = valueRef.current;
        const caret = docOffsetToLineColumn(next, start);
        const updated = findBlockContaining(parseLiveMarkdownBlocks(next), caret.line);
        // Editing a delimiter can merge or split the active source range.
        if (updated && (updated.startLine !== block.startLine || updated.raw !== nextDraft)) {
          const endCaret = docOffsetToLineColumn(next, end);
          applyStructuralEdit(next, caret.line, caret.column, {
            recordHistory: false,
            columnEnd: endCaret.line === caret.line ? endCaret.column : undefined
          });
        } else if (caret.line !== line && updated) {
          activeLineRef.current = caret.line;
          setActiveLine(caret.line);
        }
      }
    };

    const handleCompositionStart = (): void => {
      if (readOnly) return;
      if (!composingRef.current) {
        onCompositionStateChange?.(true);
        compositionStartSnapshotRef.current = captureCurrentSnapshot();
      }
      composingRef.current = true;
    };

    const handleCompositionEnd = (event: ReactCompositionEvent<HTMLTextAreaElement>): void => {
      composingRef.current = false;
      onCompositionStateChange?.(false);
      if (readOnly) return;
      const before = compositionStartSnapshotRef.current;
      compositionStartSnapshotRef.current = null;
      const nextDraft = event.currentTarget.value;
      const line = activeLineRef.current;
      const baseMarkdown = valueRef.current;
      const block =
        line !== null ? findBlockContaining(parseLiveMarkdownBlocks(baseMarkdown), line) : null;
      const nextMarkdown = block
        ? replaceBlockRange(baseMarkdown, block, nextDraft.split('\n'))
        : baseMarkdown;
      if (before && nextMarkdown !== before.markdown) {
        pushHistoryBefore(before, 'structural');
      }
      setDraft(nextDraft);
      draftRef.current = nextDraft;
      commitDraftValue(nextDraft);
      if (block) {
        const blockStart = blockStartDocOffset(valueRef.current, block.startLine);
        const selStart = event.currentTarget.selectionStart ?? nextDraft.length;
        const selEnd = event.currentTarget.selectionEnd ?? selStart;
        lastDocSelectionRef.current = { start: blockStart + selStart, end: blockStart + selEnd };
      }
    };

    const handleTextareaSelect = (event: ReactSyntheticEvent<HTMLTextAreaElement>): void => {
      if (composingRef.current) return;
      const line = activeLineRef.current;
      if (line === null) return;
      const block = findBlockContaining(blocks, line);
      if (!block) return;
      const selectionStart = event.currentTarget.selectionStart ?? 0;
      const selectionEnd = event.currentTarget.selectionEnd ?? selectionStart;
      const blockStart = blockStartDocOffset(valueRef.current, block.startLine);
      lastDocSelectionRef.current = {
        start: blockStart + selectionStart,
        end: blockStart + selectionEnd
      };
      const caretLineInDraft = draftRef.current.slice(0, selectionStart).split('\n').length - 1;
      const nextLine = block.startLine + caretLineInDraft;
      if (nextLine !== line && nextLine >= block.startLine && nextLine <= block.endLine) {
        setActiveLine(nextLine);
        activeLineRef.current = nextLine;
      }
    };

    const handleTextareaBlur = (event: React.FocusEvent<HTMLTextAreaElement>): void => {
      const nextTarget = event.relatedTarget;
      if (nextTarget) {
        const editorEl = event.currentTarget.closest('.live-md-editor');
        if (editorEl && editorEl.contains(nextTarget)) return;
      }
      if (!composingRef.current) {
        commitDraftValue(draftRef.current);
      }
      activeLineRef.current = null;
      setActiveLine(null);
      setDraft('');
      draftRef.current = '';
      onBlur?.();
    };

    const handleSourceBlur = (): void => {
      if (!composingRef.current) return;
      composingRef.current = false;
      onCompositionStateChange?.(false);
      if (readOnly) return;
      const next = sourceDraft;
      valueRef.current = next;
      lastEmittedRef.current = next;
      onChange(next);
    };

    const readSourceSelection = useCallback((): { start: number; end: number } => {
      const base = valueRef.current;
      const el = sourceTextareaRef.current;
      const focused =
        typeof document !== 'undefined' && el !== null && document.activeElement === el;
      if (el && focused) {
        return {
          start: el.selectionStart ?? base.length,
          end: el.selectionEnd ?? base.length
        };
      }
      if (sourceSelectionRef.current) return sourceSelectionRef.current;
      return { start: base.length, end: base.length };
    }, []);

    const insertCurrentTimestampAtCaret = useCallback((): void => {
      const resolvedSeconds = getCurrentTimeSeconds ? getCurrentTimeSeconds() : currentTimeSeconds;
      const snippet = `[${formatAnchor(resolvedSeconds)}] `;
      if (sourceMode) {
        const base = valueRef.current;
        const { start, end } = readSourceSelection();
        pushHistoryBefore(
          { markdown: base, activeLine: null, selStart: start, selEnd: end },
          'structural'
        );
        const inserted = insertSnippetAtOffset(base, start, end, snippet);
        setSourceDraft(inserted.markdown);
        emitMarkdown(inserted.markdown);
        sourceSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
        lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
        window.requestAnimationFrame(() => {
          const target = sourceTextareaRef.current;
          if (!target) return;
          target.focus();
          const pos = Math.min(inserted.cursor, target.value.length);
          target.setSelectionRange(pos, pos);
        });
        return;
      }
      const line = activeLineRef.current;
      const el = textareaRef.current;
      if (line === null || !el) {
        const base = valueRef.current;
        pushHistoryBefore(captureCurrentSnapshot(), 'structural');
        const inserted = insertSnippetAtOffset(base, base.length, base.length, snippet);
        lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
        emitMarkdown(inserted.markdown);
        return;
      }
      const base = valueRef.current;
      const block = findBlockContaining(parseLiveMarkdownBlocks(base), line);
      if (!block) return;
      const currentDraft = draftRef.current;
      const start = el.selectionStart ?? currentDraft.length;
      const end = el.selectionEnd ?? currentDraft.length;
      const nextDraft = `${currentDraft.slice(0, start)}${snippet}${currentDraft.slice(end)}`;
      const nextMarkdown = replaceBlockRange(base, block, nextDraft.split('\n'));
      const beforeLines = nextDraft.slice(0, start + snippet.length).split('\n');
      const targetLine = block.startLine + beforeLines.length - 1;
      const column = (beforeLines[beforeLines.length - 1] ?? '').length;
      applyStructuralEdit(nextMarkdown, targetLine, column);
    }, [
      currentTimeSeconds,
      getCurrentTimeSeconds,
      sourceMode,
      emitMarkdown,
      applyStructuralEdit,
      readSourceSelection
    ]);

    const resolveCurrentNoteBindings = useCallback((): EffectiveNoteEditorBindings => {
      const map =
        shortcutOverrides !== undefined
          ? resolveEffectiveShortcuts(shortcutOverrides)
          : getEffectiveShortcuts();
      return {
        save: map['notes.saveNote'],
        timestamp: map['notes.insertTimestamp'],
        toggleSource: map['notes.toggleSourceMode']
      };
    }, [shortcutOverrides]);

    const handleNoteCommandShortcut = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
      const command = resolveNoteEditorShortcutCommand(
        event.nativeEvent,
        resolveCurrentNoteBindings(),
        { disableTimestamp: disableTimestampShortcut }
      );
      if (!command) return false;
      event.preventDefault();
      event.stopPropagation();
      if (command === 'save') onSave?.();
      else if (command === 'timestamp') insertCurrentTimestampAtCaret();
      else onToggleSourceMode?.();
      return true;
    };

    const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if (
        readOnly ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        composingRef.current
      )
        return;
      const el = event.currentTarget;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (!event.shiftKey && lower === 'z') {
          event.preventDefault();
          performUndo();
          return;
        }
        if ((event.shiftKey && lower === 'z') || (!event.shiftKey && lower === 'y')) {
          event.preventDefault();
          performRedo();
          return;
        }
      }
      if (handleNoteCommandShortcut(event)) return;
      if (mod) return;
      if (event.altKey) return;
      const line = activeLineRef.current;
      if (line === null) return;
      const currentDraft = draftRef.current;
      const block = findBlockContaining(blocks, line);
      if (!block) return;
      const selectionStart = el.selectionStart ?? 0;
      const selectionEnd = el.selectionEnd ?? 0;
      if (event.key === 'Escape') {
        event.preventDefault();
        setActiveLine(null);
        activeLineRef.current = null;
        setDraft('');
        draftRef.current = '';
        return;
      }
      if (event.key === 'Enter' && block.kind !== 'code') {
        event.preventDefault();
        const result = splitActiveLine(
          valueRef.current,
          block,
          currentDraft,
          selectionStart,
          selectionEnd
        );
        applyStructuralEdit(result.markdown, result.line, result.column);
        return;
      }
      if (event.key === 'Backspace' && selectionStart === 0 && selectionEnd === 0) {
        const result = mergeBlockWithPrevious(valueRef.current, block, currentDraft);
        if (result) {
          event.preventDefault();
          applyStructuralEdit(result.markdown, result.line, result.column);
        }
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (event.shiftKey) return;
        const target = navigateBlockCaret({
          blocks,
          activeLine: line,
          draft: currentDraft,
          selectionStart,
          direction: event.key === 'ArrowUp' ? -1 : 1
        });
        if (!target) return;
        event.preventDefault();
        const targetBlock = findBlockContaining(blocks, target.line);
        if (targetBlock) activateBlock(targetBlock, target.line, target.column);
        return;
      }
      if (event.key === 'ArrowLeft' && selectionStart === 0 && selectionEnd === 0) {
        const index = blocks.indexOf(block);
        const previous = index > 0 ? blocks[index - 1] : undefined;
        if (previous) {
          event.preventDefault();
          const previousLines = previous.raw.split('\n');
          const lastLine = previousLines[previousLines.length - 1] ?? '';
          activateBlock(previous, previous.endLine, lastLine.length);
        }
        return;
      }
      if (
        event.key === 'ArrowRight' &&
        selectionStart === currentDraft.length &&
        selectionEnd === currentDraft.length
      ) {
        const index = blocks.indexOf(block);
        const next = index >= 0 ? blocks[index + 1] : undefined;
        if (next) {
          event.preventDefault();
          activateBlock(next, next.startLine, 0);
        }
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const result = event.shiftKey
          ? outdentActiveLine(valueRef.current, block, currentDraft, selectionStart, selectionEnd)
          : indentActiveLine(valueRef.current, block, currentDraft, selectionStart, selectionEnd);
        if (result) applyStructuralEdit(result.markdown, result.line, result.column);
      }
    };

    const handleTextareaPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
      if (readOnly) {
        event.preventDefault();
        return;
      }
      if (composingRef.current) return;
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      let imageFile: File | null = null;
      if (clipboard.items) {
        for (let index = 0; index < clipboard.items.length; index += 1) {
          const item = clipboard.items[index];
          if (item && item.kind === 'file' && item.type.startsWith('image/')) {
            imageFile = item.getAsFile();
            if (imageFile) break;
          }
        }
      }
      if (!imageFile && clipboard.files) {
        for (let index = 0; index < clipboard.files.length; index += 1) {
          const file = clipboard.files[index];
          if (file && file.type.startsWith('image/')) {
            imageFile = file;
            break;
          }
        }
      }
      if (imageFile) {
        event.preventDefault();
        void onPasteImageFile?.(imageFile);
        return;
      }
      const text = clipboard.getData('text/plain');
      if (!text) return;
      if (handleImagePathPasteText(text)) {
        event.preventDefault();
        return;
      }
      const line = activeLineRef.current;
      if (line === null) return;
      const currentDraft = draftRef.current;
      const block = findBlockContaining(blocks, line);
      if (!block || block.kind === 'code') return;
      event.preventDefault();
      const el = event.currentTarget;
      const start = el.selectionStart ?? currentDraft.length;
      const end = el.selectionEnd ?? currentDraft.length;
      const result = pasteMultilineText(valueRef.current, block, currentDraft, start, end, text);
      applyStructuralEdit(result.markdown, result.line, result.column);
    };

    const handleSourceChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
      if (readOnly) return;
      const next = event.currentTarget.value;
      const prevSel = sourceSelectionRef.current ?? lastDocSelectionRef.current;
      sourceSelectionRef.current = {
        start: event.currentTarget.selectionStart ?? next.length,
        end: event.currentTarget.selectionEnd ?? next.length
      };
      const shouldCommit = shouldCommitLiveText({
        composing: composingRef.current,
        lastCommitted: valueRef.current,
        next
      });
      if (shouldCommit) {
        pushHistoryBefore(
          {
            markdown: valueRef.current,
            activeLine: null,
            selStart: prevSel.start,
            selEnd: prevSel.end
          },
          'typing'
        );
      }
      setSourceDraft(next);
      if (shouldCommit) {
        lastDocSelectionRef.current = { ...sourceSelectionRef.current };
        valueRef.current = next;
        lastEmittedRef.current = next;
        onChange(next);
      }
    };

    const handleSourceCompositionEnd = (
      event: ReactCompositionEvent<HTMLTextAreaElement>
    ): void => {
      composingRef.current = false;
      onCompositionStateChange?.(false);
      if (readOnly) return;
      const before = compositionStartSnapshotRef.current;
      compositionStartSnapshotRef.current = null;
      const next = event.currentTarget.value;
      setSourceDraft(next);
      if (next !== valueRef.current) {
        if (before && next !== before.markdown) {
          pushHistoryBefore(before, 'structural');
        }
        const selStart = event.currentTarget.selectionStart ?? next.length;
        const selEnd = event.currentTarget.selectionEnd ?? selStart;
        sourceSelectionRef.current = { start: selStart, end: selEnd };
        lastDocSelectionRef.current = { start: selStart, end: selEnd };
        valueRef.current = next;
        lastEmittedRef.current = next;
        onChange(next);
      }
    };

    const handleSourceKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if (
        readOnly ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        composingRef.current
      )
        return;
      const mod = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();
      if (mod && !event.altKey && !event.shiftKey && lower === 'z') {
        event.preventDefault();
        performUndo();
        return;
      }
      if (
        mod &&
        !event.altKey &&
        ((event.shiftKey && lower === 'z') || (!event.shiftKey && lower === 'y'))
      ) {
        event.preventDefault();
        performRedo();
        return;
      }
      if (handleNoteCommandShortcut(event)) return;
      if (mod) return;
      if (event.key === 'Tab') {
        event.preventDefault();
        const el = event.currentTarget;
        const base = valueRef.current;
        const start = el.selectionStart ?? base.length;
        const end = el.selectionEnd ?? base.length;
        pushHistoryBefore(
          { markdown: base, activeLine: null, selStart: start, selEnd: end },
          'structural'
        );
        const inserted = insertSnippetAtOffset(base, start, end, '  ');
        setSourceDraft(inserted.markdown);
        emitMarkdown(inserted.markdown);
        sourceSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
        lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
        window.requestAnimationFrame(() => {
          const target = sourceTextareaRef.current;
          if (!target) return;
          target.focus();
          const pos = Math.min(inserted.cursor, target.value.length);
          target.setSelectionRange(pos, pos);
        });
      }
    };

    const handleSourcePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
      if (readOnly) {
        event.preventDefault();
        return;
      }
      if (composingRef.current) return;
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      if (clipboard.items) {
        for (let index = 0; index < clipboard.items.length; index += 1) {
          const item = clipboard.items[index];
          if (item && item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              event.preventDefault();
              void onPasteImageFile?.(file);
              return;
            }
          }
        }
      }
      if (clipboard.files) {
        for (let index = 0; index < clipboard.files.length; index += 1) {
          const file = clipboard.files[index];
          if (file && file.type.startsWith('image/')) {
            event.preventDefault();
            void onPasteImageFile?.(file);
            return;
          }
        }
      }
      const text = clipboard.getData('text/plain');
      if (text && handleImagePathPasteText(text)) {
        event.preventDefault();
      }
    };

    const insertIntoActiveBlock = useCallback(
      (snippet: string, options?: { immediate?: boolean; blockLevel?: boolean }): boolean => {
        const base = valueRef.current;
        const line = activeLineRef.current;
        const el = textareaRef.current;
        if (line === null || !el) {
          pushHistoryBefore(captureCurrentSnapshot(), 'structural');
          const inserted = insertSnippetAtOffset(base, base.length, base.length, snippet, {
            blockLevel: options?.blockLevel ?? true
          });
          lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
          emitMarkdown(inserted.markdown, options);
          return true;
        }
        const block = findBlockContaining(parseLiveMarkdownBlocks(base), line);
        if (!block) {
          // Astra R2 P1-8: never silently drop an insertion when activeLine drifted
          // out of sync with blocks; fall back to appending cleanly at doc end.
          pushHistoryBefore(captureCurrentSnapshot(), 'structural');
          const inserted = insertSnippetAtOffset(base, base.length, base.length, snippet, {
            blockLevel: options?.blockLevel ?? true
          });
          lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
          setActiveLine(null);
          activeLineRef.current = null;
          setDraft('');
          draftRef.current = '';
          emitMarkdown(inserted.markdown, options);
          return true;
        }
        const currentDraft = draftRef.current;
        const start = el.selectionStart ?? currentDraft.length;
        const end = el.selectionEnd ?? currentDraft.length;
        const before = currentDraft.slice(0, start);
        const after = currentDraft.slice(end);
        let insertion = snippet.replace(/\r\n?/g, '\n');
        let prefix = '';
        let suffix = '';
        if (options?.blockLevel) {
          if (before.length > 0 && !before.endsWith('\n')) prefix = '\n';
          if (after.length > 0 && !after.startsWith('\n')) suffix = '\n';
        }
        if (!options?.blockLevel) insertion = insertion.replace(/\n/g, ' ');
        const nextDraft = `${before}${prefix}${insertion}${suffix}${after}`;
        const nextMarkdown = replaceBlockRange(base, block, nextDraft.split('\n'));
        const isStandaloneImageSnippet = snippet
          .split('\n')
          .every((item) => !item.trim() || /^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(item));
        const trimmedCurrentDraft = currentDraft.trim();
        if (isStandaloneImageSnippet && options?.blockLevel) {
          pushHistoryBefore(captureCurrentSnapshot(), 'structural');
          const afterLine = block.endLine + (trimmedCurrentDraft.length === 0 ? 1 : 2);
          emitMarkdown(nextMarkdown, options);
          activeLineRef.current = null;
          setActiveLine(null);
          setDraft('');
          draftRef.current = '';
          const safeAfterLine = Math.min(afterLine, Math.max(0, nextMarkdown.split('\n').length - 1));
          lastDocSelectionRef.current = {
            start: lineColumnToDocOffset(nextMarkdown, safeAfterLine, 0),
            end: lineColumnToDocOffset(nextMarkdown, safeAfterLine, 0)
          };
          return true;
        }
        const caretDraft = `${before}${prefix}${insertion}`;
        const caretLines = caretDraft.split('\n');
        const targetLine = block.startLine + caretLines.length - 1;
        const targetColumn = (caretLines[caretLines.length - 1] ?? '').length;
        applyStructuralEdit(nextMarkdown, targetLine, targetColumn, options);
        return true;
      },
      [applyStructuralEdit, captureCurrentSnapshot, emitMarkdown, pushHistoryBefore]
    );

    const handleImagePathPasteText = (text: string): boolean => {
      if (!onPasteImagePath) return false;
      const trimmed = text.trim().replace(/^['"]|['"]$/g, '');
      const looksImage = /\.(png|jpe?g|webp)$/i.test(trimmed);
      const isPath =
        /^file:\/\//i.test(trimmed) || trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
      if (!looksImage || !isPath) return false;
      void onPasteImagePath(trimmed);
      return true;
    };

    const insertSnippet = useCallback(
      (snippet: string, options?: { immediate?: boolean; blockLevel?: boolean }): boolean => {
        if (readOnly) return false;
        if (sourceMode) {
          const base = valueRef.current;
          const { start, end } = readSourceSelection();
          pushHistoryBefore(
            { markdown: base, activeLine: null, selStart: start, selEnd: end },
            'structural'
          );
          const inserted = insertSnippetAtOffset(base, start, end, snippet, {
            blockLevel: options?.blockLevel
          });
          setSourceDraft(inserted.markdown);
          emitMarkdown(inserted.markdown, options);
          sourceSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
          lastDocSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
          window.requestAnimationFrame(() => {
            const target = sourceTextareaRef.current;
            if (!target) return;
            target.focus();
            const pos = Math.min(inserted.cursor, target.value.length);
            target.setSelectionRange(pos, pos);
          });
          return true;
        }
        return insertIntoActiveBlock(snippet, options);
      },
      [
        sourceMode,
        emitMarkdown,
        insertIntoActiveBlock,
        pushHistoryBefore,
        readSourceSelection,
        readOnly
      ]
    );

    const focusEditor = useCallback((): void => {
      if (sourceMode) {
        sourceTextareaRef.current?.focus();
        return;
      }
      if (activeLineRef.current !== null) {
        textareaRef.current?.focus();
        return;
      }
      const currentBlocks = parseLiveMarkdownBlocks(valueRef.current);
      const lastBlock = currentBlocks[currentBlocks.length - 1];
      if (lastBlock && lastBlock.kind === 'image') {
        // Keep freshly inserted standalone images visually rendered instead of
        // immediately reopening them as raw Markdown source text.
        editorRef.current?.focus?.();
        return;
      }
      if (lastBlock) {
        const lastLines = lastBlock.raw.split('\n');
        activateBlock(lastBlock, lastBlock.endLine, (lastLines[lastLines.length - 1] ?? '').length);
      }
    }, [sourceMode, activateBlock]);

    const getSelection = useCallback((): { start: number; end: number } | null => {
      if (sourceMode) {
        return readSourceSelection();
      }
      const line = activeLineRef.current;
      const el = textareaRef.current;
      if (line === null || !el) return null;
      const base = valueRef.current;
      const block = findBlockContaining(parseLiveMarkdownBlocks(base), line);
      if (!block) return null;
      const linesBefore = base.split('\n').slice(0, block.startLine);
      const blockStartOffset = block.startLine === 0 ? 0 : linesBefore.join('\n').length + 1;
      return {
        start: blockStartOffset + (el.selectionStart ?? 0),
        end: blockStartOffset + (el.selectionEnd ?? 0)
      };
    }, [sourceMode, readSourceSelection]);

    useImperativeHandle(
      ref,
      () => ({
        insertSnippet,
        focus: focusEditor,
        getSelection,
        setSelection: (offset: number) => {
          const pos = Math.max(0, Math.min(offset, valueRef.current.length));
          lastDocSelectionRef.current = { start: pos, end: pos };
          if (sourceMode) {
            sourceSelectionRef.current = { start: pos, end: pos };
            sourceTextareaRef.current?.setSelectionRange(pos, pos);
          } else if (!readOnly) {
            const caret = docOffsetToLineColumn(valueRef.current, pos);
            const block = findBlockContaining(
              parseLiveMarkdownBlocks(valueRef.current),
              caret.line
            );
            if (block) activateBlock(block, caret.line, caret.column);
          }
        },
        getScrollTop: () =>
          (sourceMode ? sourceTextareaRef.current : editorRef.current)?.scrollTop ?? 0,
        setScrollTop: (top: number) => {
          const el = sourceMode ? sourceTextareaRef.current : editorRef.current;
          if (el) el.scrollTop = top;
          savedScrollRef.current = top;
        },
        activateLastLine: focusEditor,
        undo: performUndo,
        redo: performRedo,
        rebaseHistory
      }),
      [
        insertSnippet,
        focusEditor,
        getSelection,
        performUndo,
        performRedo,
        rebaseHistory,
        sourceMode,
        readOnly,
        activateBlock
      ]
    );

    const handleBlankClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
      if (readOnly || event.target !== event.currentTarget) return;
      if (composingRef.current) return;
      const base = valueRef.current;
      const currentBlocks = parseLiveMarkdownBlocks(base);
      const lastBlock = currentBlocks[currentBlocks.length - 1];
      if (lastBlock && lastBlock.kind === 'empty') {
        activateBlock(lastBlock, lastBlock.startLine, 0);
        return;
      }
      const nextMarkdown = `${base}\n`;
      const newLineIndex = base.split('\n').length;
      applyStructuralEdit(nextMarkdown, newLineIndex, 0);
    };

    const activateRenderedBlock = (
      event: ReactMouseEvent<HTMLElement> | undefined,
      block: LiveMarkdownBlock
    ): void => {
      if (readOnly || composingRef.current) return;
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) return;
      }
      type ClickTarget = EventTarget & {
        closest?: (selector: string) => ClickTarget | null;
        innerText?: string;
        dataset?: DOMStringMap;
        getBoundingClientRect?: () => { top: number };
      };
      const target = event?.target as ClickTarget | null | undefined;
      const closest = (selector: string): ClickTarget | null =>
        target && typeof target.closest === 'function' ? target.closest(selector) : null;
      if (
        closest('button, a, input, select, textarea, img, [role="button"], [data-md-interactive]')
      ) {
        return;
      }
      const row = closest('tr[data-md-source-line]');
      if (closest('.md-table-scroll') && !row) return;
      let tableCellColumn: number | undefined;
      let cellContainer: Node | null = null;
      if (row) {
        const cell = closest('th, td');
        cellContainer = (cell as unknown as Node | null) ?? null;
        const cellRow = cell?.closest?.('tr') as HTMLElement | null;
        tableCellColumn =
          cellRow && typeof (cellRow as HTMLTableRowElement).cells !== 'undefined'
            ? Array.prototype.indexOf.call(
                (cellRow as HTMLTableRowElement).cells,
                cell
              )
            : cell && (cell as HTMLElement).parentElement
              ? Array.from((cell as HTMLElement).parentElement!.children).indexOf(
                  cell as Element
                )
              : 0;
      }
      const blockContainer =
        (closest('.live-md-block') as Node | null) ??
        (event?.currentTarget as unknown as Node | undefined);
      const codeContainer =
        block.kind === 'code'
          ? ((closest('code') ??
              closest('pre') ??
              (blockContainer as { querySelector?: (selector: string) => Node | null } | null)?.querySelector?.('code') ??
              null) as Node | null)
          : null;
      const caretContainer = row && cellContainer
        ? cellContainer
        : block.kind === 'code'
          ? codeContainer
          : blockContainer;
      const selection =
        typeof window !== 'undefined' && typeof window.getSelection === 'function'
          ? window.getSelection()
          : null;
      const selectionCaret =
        selection && selection.isCollapsed
          ? resolveDomCaretOffset({
              node: selection.anchorNode,
              offset: selection.anchorOffset,
              container: caretContainer ?? null
            })
          : null;
      const dom = typeof document !== 'undefined' ? (document as DocumentLike) : null;
      const pointCaret = resolveDomClickCaretOffset({
        block: caretContainer ?? null,
        x: event?.clientX,
        y: event?.clientY,
        ...(dom?.caretPositionFromPoint
          ? {
              caretPositionFromPoint: (x: number, y: number) =>
                dom.caretPositionFromPoint?.(x, y) as
                  | { offsetNode?: Node | null; offset?: number | null }
                  | null
            }
          : {}),
        ...(dom?.caretRangeFromPoint
          ? {
              caretRangeFromPoint: (x: number, y: number) =>
                dom.caretRangeFromPoint?.(x, y) as
                  | { startContainer?: Node | null; startOffset?: number | null }
                  | null
            }
          : {})
      });
      const rawDomCaret = pointCaret ?? selectionCaret;
      let mappedCaretOffset: number | null = rawDomCaret;
      let tableCellCaretOffset: number | undefined;
      if (row && cellContainer) {
        tableCellCaretOffset = rawDomCaret !== null ? rawDomCaret : undefined;
      } else if (rawDomCaret !== null) {
        if (block.kind === 'heading') {
          const prefixLen = headingSourcePrefixLength(block.raw);
          mappedCaretOffset =
            prefixLen + mapInlineVisibleOffsetToRaw(block.raw.slice(prefixLen), rawDomCaret);
        } else if (block.kind === 'code') {
          mappedCaretOffset = codeBlockBodyStartOffset(block.raw) + rawDomCaret;
        }
      }
      const position = resolveBlockClickPosition({
        block,
        ...(row?.dataset?.mdSourceLine
          ? { tableCellLine: Number(row.dataset.mdSourceLine) - 1 }
          : {}),
        ...(tableCellColumn !== undefined ? { tableCellColumn } : {}),
        ...(tableCellCaretOffset !== undefined ? { tableCellCaretOffset } : {}),
        ...(mappedCaretOffset !== null ? { caretOffset: mappedCaretOffset } : {})
      });
      if (block.kind === 'code' && rawDomCaret === null) {
        const inner = closest('code, pre');
        const codeLines = (block.code ?? '').split('\n');
        const codeRect = inner?.getBoundingClientRect?.();
        const compute = inner && codeLines.some((line) => line.length > 0)
          ? (() => {
              const style = window.getComputedStyle(inner as unknown as Element);
              const lineHeight =
                Number.parseFloat(style.lineHeight) ||
                (Number.parseFloat(style.fontSize) || 14) * 1.5;
              const clickY = (event?.clientY ?? 0) - (codeRect?.top ?? 0);
              const relative = Math.max(
                0,
                Math.min(codeLines.length - 1, Math.floor(clickY / Math.max(1, lineHeight)))
              );
              return {
                line: Math.max(
                  block.startLine + 1,
                  Math.min(block.startLine + codeLines.length, block.startLine + 1 + relative)
                ),
                column: 0
              };
            })()
          : position;
        activateBlock(block, compute.line, compute.column);
        return;
      }
      activateBlock(block, position.line, position.column);
    };

    const jumpToTarget = useCallback(
      (target: CardJumpTarget | null): void => {
        if (!target || !onSeek) return;
        onSeek(target);
      },
      [onSeek]
    );

    const renderLiveImage = (block: LiveMarkdownBlock, key: string): ReactElement => {
      const image = block.image;
      if (!image) return <div key={key} className="live-md-block live-md-empty" />;
      const editSourceButton = readOnly ? null : (
        <button
          type="button"
          className="live-md-figure-edit"
          onClick={(event) => {
            event.stopPropagation();
            activateBlock(block, block.startLine, 0);
          }}
          title="编辑源码"
          aria-label="编辑源码"
          data-testid="live-md-figure-edit"
        >
          <EditPenIcon size={12} />
        </button>
      );
      if (image.cardId) {
        const card = cardsById?.get(image.cardId);
        if (card?.imageUrl) {
          const target = buildStudyDeskCardJumpTarget(card);
          const anchorLabel = card.anchor || formatAnchor(card.anchorSeconds);
          return (
            <figure
              key={key}
              className="live-md-block live-md-figure"
              data-testid="live-md-card-image"
              data-card-id={card.id}
              data-kind="image"
            >
              <div className="live-md-figure-media">
                <button
                  type="button"
                  className="live-md-figure-img-btn"
                  onClick={() => jumpToTarget(target)}
                  title={`点击跳回 ${anchorLabel}（${card.course || '原课程'}）`}
                  data-testid="live-md-card-image-btn"
                >
                  <img
                    src={card.imageUrl}
                    alt={image.alt || `${anchorLabel} 截图`}
                    draggable={false}
                  />
                </button>
                {editSourceButton}
              </div>
              <figcaption className="live-md-figure-caption">
                <span className="live-md-figure-alt">
                  {formatVisibleFigureCaption(
                    image.alt || `${anchorLabel} 截图`,
                    anchorLabel,
                    '截图'
                  )}
                </span>
                <span className="live-md-figure-meta mono">{anchorLabel} ↗</span>
              </figcaption>
            </figure>
          );
        }
        return (
          <figure
            key={key}
            className="live-md-block live-md-figure is-missing"
            data-testid="live-md-card-missing"
            data-card-id={image.cardId}
            data-kind="image"
            onClick={() => activateBlock(block, block.startLine, 0)}
          >
            <div className="live-md-figure-missing-body">
              <span>截图引用：{image.alt || image.cardId}</span>
              <span className="live-md-figure-missing-hint">
                跨日原图加载中，或点击「编辑源码」检查引用
              </span>
            </div>
            {editSourceButton}
          </figure>
        );
      }
      const displaySrc = resolveSafeMarkdownImage(image.src, resolveImageSrc);
      if (displaySrc) {
        const seconds =
          image.anchorSeconds ??
          parseTimestampFromText(image.title) ??
          parseTimestampFromText(image.alt);
        const anchorLabel = seconds !== null ? formatAnchor(seconds) : '';
        const target: CardJumpTarget | null =
          seconds === null
            ? null
            : {
                seconds,
                ...(currentCourseUrl ? { courseUrl: currentCourseUrl } : {})
              };
        return (
          <figure
            key={key}
            className="live-md-block live-md-figure"
            data-testid="live-md-data-image"
            data-anchor-seconds={seconds ?? undefined}
            data-kind="image"
          >
            <div className="live-md-figure-media">
              {target ? (
                <button
                  type="button"
                  className="live-md-figure-img-btn"
                  onClick={() => jumpToTarget(target)}
                  title={`点击跳回 ${anchorLabel}`}
                  data-testid="live-md-data-image-btn"
                >
                  <img src={displaySrc} alt={image.alt || '附图'} draggable={false} />
                </button>
              ) : (
                <img
                  className="live-md-figure-static-img"
                  width={
                    Number(/^!\[\[[^\]|]+\|(\d+)\]\]$/.exec(block.raw.trim())?.[1]) || undefined
                  }
                  src={displaySrc}
                  alt={image.alt || '附图'}
                  draggable={false}
                />
              )}
              {editSourceButton}
            </div>
            {image.alt || seconds !== null ? (
              <figcaption className="live-md-figure-caption">
                <span className="live-md-figure-alt">
                  {seconds !== null
                    ? formatVisibleFigureCaption(image.alt || '附图', anchorLabel, '附图')
                    : image.alt || '附图'}
                </span>
                {seconds !== null ? (
                  <span className="live-md-figure-meta mono">{anchorLabel} ↗</span>
                ) : null}
              </figcaption>
            ) : null}
          </figure>
        );
      }
      if (/^https?:\/\//i.test(image.src)) {
        return (
          <div
            key={key}
            className="live-md-block live-md-figure is-missing"
            data-kind="image"
            onClick={() => activateBlock(block, block.startLine, 0)}
          >
            <div className="live-md-figure-missing-body">
              <span>远程附图（已按离线隐私策略拦截加载）：{image.alt || image.src}</span>
            </div>
            {editSourceButton}
          </div>
        );
      }
      return (
        <div
          key={key}
          className="live-md-block live-md-figure is-missing"
          data-kind="image"
          onClick={() => activateBlock(block, block.startLine, 0)}
        >
          <div className="live-md-figure-missing-body">
            <span>附图：{image.alt || image.src}</span>
          </div>
          {editSourceButton}
        </div>
      );
    };

    const renderBlock = (block: LiveMarkdownBlock): ReactElement => {
      const key = `block-${block.startLine}-${block.kind}`;
      if (block.node) {
        return (
          <div
            key={key}
            className="live-md-block live-md-rich-block"
            data-kind={block.kind}
            onClick={(event) => activateRenderedBlock(event, block)}
            onKeyDown={(event) => {
              if (
                event.key !== 'Enter' ||
                !(event.target instanceof HTMLElement) ||
                !event.target.matches('.md-table-scroll')
              )
                return;
              event.preventDefault();
              activateBlock(block, block.startLine, 0);
            }}
          >
            {markdownRenderer?.blocks([block.node])}
          </div>
        );
      }
      const inline = renderInlineMarkdown(block.text ?? '', inlineOptions);
      if (block.kind === 'empty') {
        if (isDocumentBlank && activeBlockIndex < 0 && block.startLine === 0) {
          return (
            <div
              key={key}
              className="live-md-empty-placeholder"
              data-testid="live-md-empty-placeholder"
              onClick={(event) => activateRenderedBlock(event, block)}
            >
              <span>{placeholder}</span>
            </div>
          );
        }
        return (
          <div
            key={key}
            className="live-md-block live-md-empty"
            data-kind="empty"
            onClick={(event) => activateRenderedBlock(event, block)}
          />
        );
      }
      if (block.kind === 'image') return renderLiveImage(block, key);
      if (block.kind === 'hr') {
        return <hr key={key} className="live-md-hr" data-kind="hr" />;
      }
      if (block.kind === 'code') {
        return (
          <div
            key={key}
            className="live-md-code-wrap"
            data-kind="code"
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            {block.lang ? <span className="live-md-code-lang mono">{block.lang}</span> : null}
            <pre className="live-md-block live-md-code">
              <code>{block.code ?? ''}</code>
            </pre>
          </div>
        );
      }
      if (block.kind === 'heading') {
        const level = Math.max(1, Math.min(6, block.level ?? 1));
        const HeadingTag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' =
          level === 1
            ? 'h1'
            : level === 2
              ? 'h2'
              : level === 3
                ? 'h3'
                : level === 4
                  ? 'h4'
                  : level === 5
                    ? 'h5'
                    : 'h6';
        return (
          <HeadingTag
            key={key}
            className={`live-md-block live-md-heading live-md-h${level}`}
            data-kind="heading"
            data-level={level}
            id={
              headingIdPrefix !== undefined && level <= 4
                ? inlineOptions.markdownHeadingIds?.get(block.startLine + 1)
                : undefined
            }
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            {inline}
          </HeadingTag>
        );
      }
      if (block.kind === 'quote') {
        return (
          <blockquote
            key={key}
            className="live-md-block live-md-quote"
            data-kind="quote"
            style={{ marginLeft: (block.indent ?? 0) * 6 }}
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            {inline}
          </blockquote>
        );
      }
      if (block.kind === 'bullet') {
        return (
          <div
            key={key}
            className="live-md-block live-md-list-item"
            data-kind="bullet"
            style={{ paddingLeft: (block.indent ?? 0) * 16 }}
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            <span className="live-md-bullet" aria-hidden="true">
              •
            </span>
            <span className="live-md-list-text">{inline}</span>
          </div>
        );
      }
      if (block.kind === 'ordered') {
        return (
          <div
            key={key}
            className="live-md-block live-md-list-item live-md-ordered-item"
            data-kind="ordered"
            style={{ paddingLeft: (block.indent ?? 0) * 16 }}
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            <span className="live-md-ordinal mono">{block.orderedNumber ?? 1}.</span>
            <span className="live-md-list-text">{inline}</span>
          </div>
        );
      }
      if (block.kind === 'task') {
        const checked = Boolean(block.checked);
        return (
          <div
            key={key}
            className={`live-md-block live-md-task-item${checked ? ' is-checked' : ''}`}
            data-kind="task"
            data-checked={checked ? 'true' : 'false'}
            style={{ paddingLeft: (block.indent ?? 0) * 16 }}
            onClick={(event) => activateRenderedBlock(event, block)}
          >
            <button
              type="button"
              role="checkbox"
              disabled={readOnly}
              aria-checked={checked}
              className={`live-md-checkbox${checked ? ' is-checked' : ''}`}
              onClick={(event) => {
                event.stopPropagation();
                if (readOnly) return;
                pushHistoryBefore(captureCurrentSnapshot(), 'structural');
                emitMarkdown(toggleTaskBlockInMarkdown(valueRef.current, block));
              }}
              data-testid="live-md-task-checkbox"
            >
              {checked ? '✓' : ''}
            </button>
            <span className={`live-md-list-text${checked ? ' is-done' : ''}`}>{inline}</span>
          </div>
        );
      }
      return (
        <p
          key={key}
          className="live-md-block live-md-paragraph"
          data-kind="paragraph"
          onClick={(event) => activateRenderedBlock(event, block)}
        >
          {inline}
        </p>
      );
    };

    const renderActiveEditor = (block: LiveMarkdownBlock): ReactElement => {
      const draftLineCount = Math.max(1, draft.split('\n').length);
      const key = `active-${block.startLine}`;
      return (
        <div
          key={key}
          className={`live-md-active-block live-md-active-${block.kind}`}
          data-kind={block.kind}
          data-testid="live-md-active-block"
        >
          {block.kind === 'code' && block.lang ? (
            <span className="live-md-code-lang mono">{block.lang}</span>
          ) : null}
          <textarea
            ref={textareaRef}
            className={`live-md-input live-md-input-${block.kind}${
              block.kind === 'heading' ? ` live-md-h${block.level ?? 1}` : ''
            }${isDocumentBlank && draft.length === 0 ? ' is-placeholder-only' : ''}`}
            value={draft}
            readOnly={readOnly}
            rows={block.kind === 'code' || block.kind === 'math' ? draftLineCount : 1}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder={isDocumentBlank ? placeholder : undefined}
            aria-label="随堂 Markdown 实时编辑"
            data-testid="lesson-markdown-input"
            onChange={handleTextareaChange}
            onKeyDown={handleTextareaKeyDown}
            onPaste={handleTextareaPaste}
            onBlur={handleTextareaBlur}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onSelect={handleTextareaSelect}
          />
        </div>
      );
    };

    const handleEditorContainerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (
        readOnly ||
        event.defaultPrevented ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        composingRef.current
      )
        return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      const lower = event.key.toLowerCase();
      if (!event.shiftKey && lower === 'z') {
        event.preventDefault();
        performUndo();
      } else if ((event.shiftKey && lower === 'z') || (!event.shiftKey && lower === 'y')) {
        event.preventDefault();
        performRedo();
      }
    };

    return (
      <div
        ref={editorRef}
        className={`live-md-editor${sourceMode ? ' is-source' : ''}${
          className ? ` ${className}` : ''
        }`}
        data-testid="live-md-editor"
        onKeyDown={handleEditorContainerKeyDown}
      >
        {sourceMode ? (
          <textarea
            ref={sourceTextareaRef}
            className={`live-md-source-area${isDocumentBlank && sourceDraft.length === 0 ? ' is-placeholder-only' : ''}`}
            value={sourceDraft}
            readOnly={readOnly}
            spellCheck={false}
            placeholder={isDocumentBlank ? placeholder : undefined}
            aria-label="本课随堂 Markdown 源码"
            data-testid="lesson-markdown-source"
            onChange={handleSourceChange}
            onKeyDown={handleSourceKeyDown}
            onPaste={handleSourcePaste}
            onBlur={handleSourceBlur}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleSourceCompositionEnd}
            onSelect={(event) => {
              const selection = {
                start: event.currentTarget.selectionStart ?? 0,
                end: event.currentTarget.selectionEnd ?? 0
              };
              sourceSelectionRef.current = selection;
              if (!sourceCaretRequestRef.current) lastDocSelectionRef.current = selection;
            }}
          />
        ) : (
          <>
            <div className="live-md-blocks" role="document" aria-label="本课随堂 Markdown 实时渲染">
              {blocks.map((block, index) =>
                index === activeBlockIndex ? renderActiveEditor(block) : renderBlock(block)
              )}
            </div>
            <div
              className="live-md-blank"
              data-testid="live-md-blank"
              aria-hidden="true"
              onClick={handleBlankClick}
            />
          </>
        )}
      </div>
    );
  }
);
