import katex from 'katex';
import type { Definition, Image, PhrasingContent, Root, RootContent, Table } from 'mdast';
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode
} from 'react';
import { formatAnchor } from '../../../entities/card/time';
import type { CardDto } from '../../../shared/ipc';
import {
  extractHeadingPartNumber,
  resolveCrossPartAnchor
} from '../features/studyDesk/distilledNoteMatching';
import {
  isMarkdownRasterImage,
  parseNoteMarkdown,
  resolveSafeMarkdownImage
} from './markdownSyntax';
import 'katex/dist/katex.min.css';
import '../styles/live-markdown.css';

export interface CardJumpTarget {
  seconds: number;
  courseUrl?: string;
  cardId?: string;
}

export interface RenderMarkdownOptions {
  resolveImageSrc?: (rawSrc: string) => string | null;
  onClickWikilink?: (target: string) => void;
  headingIdPrefix?: string;
  /** Reuse a caller's already-parsed heading map for this exact source/prefix. */
  markdownHeadingIds?: Map<number, string>;
  /** Strip leading YAML frontmatter (`---\n...\n---`) before rendering (Vault notes). */
  stripYamlFrontmatter?: boolean;
  /** Legacy click handler for `[m:ss]` course timestamp anchors. */
  onJumpSeconds?: (seconds: number) => void;
  /** v0.7.6: full CardSeek-compatible jump target (supports cross-lesson/cross-day images). */
  onJumpCard?: (target: CardJumpTarget) => void;
  /** Optional CardSeek-compatible alias for `onJumpCard`. */
  onSeek?: (target: CardJumpTarget) => void;
  /** Optional lightbox for read-only finished-note images without a timestamp. */
  onPreviewImage?: (source: { src: string; alt: string }) => void;
  /** Optional card lookup for inline `studydesk-card:<id>` screenshot references. */
  cardsById?: Map<string, CardDto>;
  /** Current lesson URL used when a `data:image` anchor falls back to same-course seeking. */
  currentCourseUrl?: string;
  /** Optional `partNumber -> canonicalUrl` map for shared multi-P notes. */
  partUrlMap?: ReadonlyMap<number, string>;
  /** Render time anchors as static badges without interactive jump arrows (PDF booklet export). */
  staticTimeAnchors?: boolean;
  /** Booklet PDF print mode: omits interactive placeholders and empty default figure captions. */
  exportPdfMode?: boolean;
}

export interface InlineRenderOptions {
  resolveImageSrc?: (rawSrc: string) => string | null;
  onClickWikilink?: (target: string) => void;
  headingIdPrefix?: string;
  /** Caller-owned line→id map from the same AST/source version. */
  markdownHeadingIds?: Map<number, string>;
  onJumpSeconds?: (seconds: number) => void;
  onJumpCard?: (target: CardJumpTarget) => void;
  onPreviewImage?: (source: { src: string; alt: string }) => void;
  currentCourseUrl?: string;
  cardsById?: Map<string, CardDto>;
  partUrlMap?: ReadonlyMap<number, string>;
  staticTimeAnchors?: boolean;
}

export interface ParsedMarkdownImage {
  alt: string;
  src: string;
  title?: string;
  cardId?: string;
  anchorSeconds: number | null;
}

export interface StudyDeskCardCache {
  cards: Map<string, CardDto>;
  pending: Map<string, Promise<CardDto | null>>;
}

export interface StudyDeskCardCompatBridge {
  getCardById?: (cardId: string) => Promise<unknown>;
  insertInlineImageCard?: (input: InsertInlineImageCardInput) => Promise<unknown>;
}

export interface InsertInlineImageCardInput {
  dataUrl?: string;
  filePath?: string;
  courseUrl: string;
  courseTitle?: string;
  anchorSeconds: number;
  note?: string;
}

export interface InlineImageInsertFallback {
  dataUrl: string;
  courseUrl: string;
  courseTitle: string;
  anchorSeconds: number;
  anchorLabel: string;
}

export interface NormalizedInlineImageInsert {
  ok: boolean;
  cardId?: string;
  card?: CardDto;
  error?: string;
}

const CARD_REF_RE = /studydesk-card:([A-Za-z0-9][A-Za-z0-9._-]*)/g;

export function parseTimestampSeconds(token: string): number | null {
  const cleaned = token.trim().replace(/^\[|\]$/g, '');
  if (!/^\d+:\d{2}(?::\d{2})?$/.test(cleaned)) return null;
  const parts = cleaned.split(':').map((part) => Number(part));
  if (parts.some((value) => !Number.isFinite(value) || value < 0)) return null;
  if (parts.length === 2) {
    const minutes = parts[0] ?? 0;
    const seconds = parts[1] ?? 0;
    if (seconds >= 60) return null;
    return minutes * 60 + seconds;
  }
  if (parts.length === 3) {
    const hours = parts[0] ?? 0;
    const minutes = parts[1] ?? 0;
    const seconds = parts[2] ?? 0;
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  return null;
}

/** Extract the first `m:ss` / `mm:ss` / `h:mm:ss` timestamp embedded in arbitrary text. */
export function parseTimestampFromText(text: string | null | undefined): number | null {
  if (!text) return null;
  const match = /(\d{1,3}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (!match) return null;
  if (match[3] !== undefined) {
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (seconds >= 60) return null;
  return minutes * 60 + seconds;
}

function stripFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  return match?.[1] && /^[\w-]+[ \t]*:/m.test(match[1])
    ? normalized.slice(match[0].length)
    : normalized;
}

export interface MarkdownHeading {
  level: number;
  text: string;
  id: string;
  line: number;
}

interface MarkdownHeadingCacheEntry {
  headings: MarkdownHeading[];
  lineToId: Map<number, string>;
}

export const MARKDOWN_HEADING_CACHE_LIMIT = 16;

const markdownHeadingCache = new Map<string, MarkdownHeadingCacheEntry>();
const markdownHeadingCacheStats = { parses: 0, hits: 0, misses: 0 };

function markdownHeadingCacheKey(markdown: string, idPrefix: string): string {
  return `${idPrefix.length}:${idPrefix}:${markdown}`;
}

function readMarkdownHeadingCache(key: string): MarkdownHeadingCacheEntry | null {
  const entry = markdownHeadingCache.get(key);
  if (!entry) {
    markdownHeadingCacheStats.misses += 1;
    return null;
  }
  // Refresh recency: Map preserves insertion order, so re-insert the hit last.
  markdownHeadingCache.delete(key);
  markdownHeadingCache.set(key, entry);
  markdownHeadingCacheStats.hits += 1;
  return entry;
}

function writeMarkdownHeadingCache(key: string, entry: MarkdownHeadingCacheEntry): void {
  markdownHeadingCache.delete(key);
  markdownHeadingCache.set(key, entry);
  while (markdownHeadingCache.size > MARKDOWN_HEADING_CACHE_LIMIT) {
    const oldest = markdownHeadingCache.keys().next();
    if (oldest.done) break;
    markdownHeadingCache.delete(oldest.value);
  }
}

export function getMarkdownHeadingCacheStats(): {
  parses: number;
  hits: number;
  misses: number;
  size: number;
} {
  return {
    parses: markdownHeadingCacheStats.parses,
    hits: markdownHeadingCacheStats.hits,
    misses: markdownHeadingCacheStats.misses,
    size: markdownHeadingCache.size
  };
}

export function resetMarkdownHeadingCache(): void {
  markdownHeadingCache.clear();
  markdownHeadingCacheStats.parses = 0;
  markdownHeadingCacheStats.hits = 0;
  markdownHeadingCacheStats.misses = 0;
}

function parseMarkdownHeadings(markdown: string, idPrefix: string): MarkdownHeading[] {
  return parseMarkdownHeadingsFromRoot(parseNoteMarkdown(markdown), idPrefix);
}

/** Reuse an existing AST for the same source instead of re-parsing the whole note. */
export function parseMarkdownHeadingsFromRoot(root: Root, idPrefix: string): MarkdownHeading[] {
  markdownHeadingCacheStats.parses += 1;
  const result: MarkdownHeading[] = [];
  const used = new Set<string>();
  type HeadingTreeNode = {
    type: string;
    value?: unknown;
    children?: HeadingTreeNode[];
    depth?: number;
    position?: { start: { line: number } };
  };
  const nodeText = (node: HeadingTreeNode): string =>
    typeof node.value === 'string' ? node.value : (node.children ?? []).map(nodeText).join('');
  const visit = (node: HeadingTreeNode): void => {
    if (node.type === 'heading') {
      const text = nodeText(node).trim();
      const slug =
        text
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s_-]/gu, '')
          .trim()
          .replace(/\s+/g, '-') || 'heading';
      const base = idPrefix + slug;
      let id = base;
      let suffix = 2;
      while (used.has(id)) id = `${base}-${suffix++}`;
      used.add(id);
      result.push({ level: node.depth ?? 1, text, id, line: node.position?.start.line ?? 1 });
    }
    if (node.children) node.children.forEach(visit);
  };
  visit(root);
  return result;
}

/**
 * Parses markdown headings once per (markdown, idPrefix) pair and keeps the
 * latest 16 documents in an LRU cache. Vault/live editors resolve heading ids
 * per rendered heading; without this cache a 40-heading note re-parsed the
 * whole document 40 times per render (Astra C03).
 */
export function extractMarkdownHeadings(markdown: string, idPrefix = ''): MarkdownHeading[] {
  const key = markdownHeadingCacheKey(markdown, idPrefix);
  const cached = readMarkdownHeadingCache(key);
  if (cached) return cached.headings;
  const headings = parseMarkdownHeadings(markdown, idPrefix);
  const lineToId = new Map<number, string>();
  for (const heading of headings) lineToId.set(heading.line, heading.id);
  writeMarkdownHeadingCache(key, { headings, lineToId });
  return headings;
}

function markdownHeadingLineMap(markdown: string, idPrefix: string): Map<number, string> {
  const key = markdownHeadingCacheKey(markdown, idPrefix);
  if (!markdownHeadingCache.has(key)) {
    extractMarkdownHeadings(markdown, idPrefix);
    return markdownHeadingCache.get(key)?.lineToId ?? new Map<number, string>();
  }
  return readMarkdownHeadingCache(key)?.lineToId ?? new Map<number, string>();
}

export function extractStudyDeskCardIds(markdown: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const pattern = new RegExp(CARD_REF_RE.source, 'g');
  let match: RegExpExecArray | null = pattern.exec(markdown);
  while (match !== null) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
    match = pattern.exec(markdown);
  }
  return ids;
}

function imageMetadata(src: string, alt: string, title?: string): ParsedMarkdownImage {
  return {
    alt,
    src,
    title,
    cardId: /^studydesk-card:([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(src)?.[1],
    anchorSeconds: parseTimestampFromText(alt) ?? parseTimestampFromText(title)
  };
}

export function parseMarkdownImageLine(line: string): ParsedMarkdownImage | null {
  const source = line.trim();
  if (!source.startsWith('![')) return null;
  const [paragraph, ...rest] = parseNoteMarkdown(source).children;
  if (paragraph?.type !== 'paragraph' || rest.length) return null;
  const [image, ...following] = paragraph.children;
  if (image?.type !== 'image' || following.length) return null;
  return imageMetadata(image.url, image.alt?.trim() ?? '', image.title?.trim() || undefined);
}

export function buildStudyDeskCardJumpTarget(card: CardDto): CardJumpTarget {
  return {
    seconds: card.anchorSeconds,
    courseUrl: card.courseUrl || undefined,
    cardId: card.id
  };
}

export function resolveMarkdownImageJumpTarget(params: {
  src: string;
  alt?: string;
  title?: string;
  cardsById?: Map<string, CardDto>;
  currentCourseUrl?: string;
}): CardJumpTarget | null {
  const src = params.src.trim();
  const altSeconds =
    parseTimestampFromText(params.alt) ??
    (params.title ? parseTimestampFromText(params.title) : null);
  if (src.startsWith('studydesk-card:')) {
    const cardId = src.slice('studydesk-card:'.length).trim();
    const card = params.cardsById?.get(cardId);
    if (card) return buildStudyDeskCardJumpTarget(card);
    if (altSeconds === null) return null;
    return {
      seconds: altSeconds,
      ...(params.currentCourseUrl ? { courseUrl: params.currentCourseUrl } : {}),
      ...(cardId ? { cardId } : {})
    };
  }
  if (isMarkdownRasterImage(src)) {
    if (altSeconds === null) return null;
    return {
      seconds: altSeconds,
      ...(params.currentCourseUrl ? { courseUrl: params.currentCourseUrl } : {})
    };
  }
  return null;
}

function emitJump(options: {
  onJumpSeconds?: (seconds: number) => void;
  onJumpCard?: (target: CardJumpTarget) => void;
  target: CardJumpTarget;
}): void {
  if (options.onJumpCard) {
    options.onJumpCard(options.target);
    return;
  }
  options.onJumpSeconds?.(options.target.seconds);
}

function renderTimeAnchors(
  text: string,
  raw: string,
  options: InlineRenderOptions,
  sectionPartNumber: number | null = null
): ReactNode[] {
  const parts: ReactNode[] = [];
  const hasMultiPartMap = Boolean(options.partUrlMap && options.partUrlMap.size >= 2);
  const parsePartTokens = hasMultiPartMap || options.staticTimeAnchors === true;
  const rawPartBracket = parsePartTokens
    ? [...raw.matchAll(/(\\*)\[\s*[pP]\s*[1-9]\d*\s+(?:t=)?(?:\d+:)?\d+:\d{2}\s*\]/gi)]
    : [];
  const rawPartBare = parsePartTokens
    ? [...raw.matchAll(/(?<!\[)(\\*)\b[pP]\s*[1-9]\d*\s+(?:t=)?(?:\d+:)?\d+:\d{2}\b/gi)]
    : [];
  const rawAnchors = [...raw.matchAll(/(\\*)\[(?:t=)?(?:\d+:)?\d+:\d{2}\]/gi)];
  const rawTBare = [...raw.matchAll(/(?<!\[)(\\*)t=(\d+):(\d{2})(?::(\d{2}))?\b/gi)];
  let rawPartBracketIndex = 0;
  let rawPartBareIndex = 0;
  let rawIndex = 0;
  let rawTIndex = 0;
  let offset = 0;
  const patterns: Array<{ re: RegExp; kind: 'part_bracket' | 'part_bare' | 'bracket' | 't' }> = [
    ...(parsePartTokens
      ? [
          {
            re: /\[\s*[pP]\s*[1-9]\d*\s+(?:t=)?(?:\d+:)?\d+:\d{2}\s*\]/gi,
            kind: 'part_bracket' as const
          },
          {
            re: /(?<!\[)\b[pP]\s*[1-9]\d*\s+(?:t=)?(?:\d+:)?\d+:\d{2}\b/gi,
            kind: 'part_bare' as const
          }
        ]
      : []),
    { re: /\[(?:t=)?(?:\d+:)?\d+:\d{2}\]/gi, kind: 'bracket' as const },
    { re: /(?<!\[)\bt=(\d+):(\d{2})(?::(\d{2}))?\b/gi, kind: 't' as const }
  ];
  const allMatches: Array<{
    index: number;
    token: string;
    kind: 'part_bracket' | 'part_bare' | 'bracket' | 't';
  }> = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern.re)) {
      allMatches.push({
        index: match.index ?? 0,
        token: match[0],
        kind: pattern.kind
      });
    }
  }
  allMatches.sort((left, right) => left.index - right.index || right.token.length - left.token.length);
  for (const match of allMatches) {
    const token = match.token;
    let isEscaped = false;
    let hasSourceMarker = false;
    if (match.kind === 'part_bracket') {
      const original = rawPartBracket[rawPartBracketIndex];
      hasSourceMarker = Boolean(original?.[0].endsWith(token));
      if (hasSourceMarker) rawPartBracketIndex += 1;
      isEscaped = (original?.[1]?.length ?? 0) % 2 !== 0;
    } else if (match.kind === 'part_bare') {
      const original = rawPartBare[rawPartBareIndex];
      hasSourceMarker = Boolean(original?.[0].endsWith(token));
      if (hasSourceMarker) rawPartBareIndex += 1;
      isEscaped = (original?.[1]?.length ?? 0) % 2 !== 0;
    } else if (match.kind === 'bracket') {
      const original = rawAnchors[rawIndex];
      hasSourceMarker = Boolean(original?.[0].endsWith(token));
      if (hasSourceMarker) rawIndex += 1;
      isEscaped = (original?.[1]?.length ?? 0) % 2 !== 0;
    } else {
      const original = rawTBare[rawTIndex];
      hasSourceMarker = Boolean(original?.[0].endsWith(token));
      if (hasSourceMarker) rawTIndex += 1;
      isEscaped = (original?.[1]?.length ?? 0) % 2 !== 0;
    }
    const index = match.index;
    if (index < offset) continue;
    if (!hasSourceMarker || isEscaped) continue;
    const explicitPart = match.kind === 'part_bracket' || match.kind === 'part_bare';
    let staticPartNumber: number | null = null;
    let seconds: number;
    let targetUrl: string | undefined;
    if (options.staticTimeAnchors && explicitPart) {
      const partMatch = /[pP]\s*([1-9]\d*)\s+(?:t=)?((?:\d+:)?\d+:\d{2})/.exec(token);
      const parsedSec = partMatch?.[2] ? parseTimestampSeconds(partMatch[2]) : null;
      if (!partMatch?.[1] || parsedSec === null) {
        parts.push(text.slice(offset, index + token.length));
        offset = index + token.length;
        continue;
      }
      staticPartNumber = Number(partMatch[1]);
      seconds = parsedSec;
    } else {
      const resolved = resolveCrossPartAnchor({
        token,
        currentCourseUrl: options.currentCourseUrl,
        partUrlMap: options.partUrlMap,
        sectionPartNumber
      });
      if (!resolved) {
        // Unmapped explicit part tokens (e.g. `P3 t=04:15` on a P1/P2-only note)
        // must stay verbatim plain text and not let the inner `t=04:15` match.
        if (explicitPart) {
          parts.push(text.slice(offset, index + token.length));
          offset = index + token.length;
        }
        continue;
      }
      staticPartNumber = resolved.partNumber;
      seconds = resolved.seconds;
      targetUrl = resolved.courseUrl;
    }
    parts.push(text.slice(offset, index));
    offset = index + token.length;
    const arrowSuffix = options.staticTimeAnchors ? '' : ' ↗';
    const label =
      explicitPart && staticPartNumber !== null
        ? `P${staticPartNumber} ${formatAnchor(seconds)}${arrowSuffix}`
        : `${formatAnchor(seconds)}${arrowSuffix}`;
    const titleLabel =
      staticPartNumber !== null && options.partUrlMap?.has(staticPartNumber)
        ? `跳回 P${staticPartNumber} ${formatAnchor(seconds)}`
        : `跳回 ${formatAnchor(seconds)}`;
    const { onJumpCard, onJumpSeconds } = options;
    parts.push(
      !options.staticTimeAnchors && (onJumpCard || onJumpSeconds) ? (
        <button
          key={index}
          type="button"
          className="md-time-anchor"
          data-anchor-seconds={seconds}
          data-anchor-part={
            staticPartNumber !== null && options.partUrlMap?.has(staticPartNumber)
              ? staticPartNumber
              : undefined
          }
          data-anchor-url={
            staticPartNumber !== null && options.partUrlMap?.has(staticPartNumber)
              ? targetUrl
              : undefined
          }
          title={titleLabel}
          onClick={(event) => {
            event.stopPropagation();
            emitJump({
              onJumpCard,
              onJumpSeconds,
              target: { seconds, ...(targetUrl ? { courseUrl: targetUrl } : {}) }
            });
          }}
        >
          {label}
        </button>
      ) : (
        <span key={index} className="md-time-anchor is-static">
          {label}
        </span>
      )
    );
  }
  parts.push(text.slice(offset));
  return parts;
}

function renderImageBlock(
  image: ParsedMarkdownImage,
  key: string,
  options: RenderMarkdownOptions
): ReactElement {
  const { cardsById, onJumpCard, onJumpSeconds, currentCourseUrl, onPreviewImage } = options;
  const alt = image.alt;
  const src = image.src;
  if (src.startsWith('studydesk-card:')) {
    const cardId = src.slice('studydesk-card:'.length).trim();
    const card = cardsById?.get(cardId);
    if (card?.imageUrl) {
      const target = buildStudyDeskCardJumpTarget(card);
      const canJump = Boolean(onJumpCard || onJumpSeconds);
      return (
        <figure
          key={key}
          className="md-inline-figure"
          data-testid="md-inline-card-image"
          data-card-id={card.id}
        >
          {canJump ? (
            <button
              type="button"
              className="md-inline-figure-btn"
              onClick={() => emitJump({ onJumpCard, onJumpSeconds, target })}
              title={`点击跳回视频 ${card.anchor}`}
              data-testid="md-inline-card-image-btn"
            >
              <img src={card.imageUrl} alt={alt || `${card.anchor} 截图`} draggable={false} />
            </button>
          ) : (
            <img src={card.imageUrl} alt={alt || `${card.anchor} 截图`} draggable={false} />
          )}
          <figcaption className="md-inline-figcaption">
            <span>{alt || '课程截图'}</span>
            <span className="mono">{card.anchor} ↗</span>
          </figcaption>
        </figure>
      );
    }
    return (
      <div
        key={key}
        className="md-inline-figure-missing"
        data-card-id={cardId}
        data-testid="md-inline-card-missing"
      >
        截图引用：{alt || cardId}（存入 Vault 时自动导出原图）
      </div>
    );
  }
  const displaySrc = resolveSafeMarkdownImage(src, options.resolveImageSrc);
  if (displaySrc) {
    const seconds =
      image.anchorSeconds ?? parseTimestampFromText(image.title) ?? parseTimestampFromText(alt);
    const target: CardJumpTarget | null =
      seconds === null
        ? null
        : {
            seconds,
            ...(currentCourseUrl ? { courseUrl: currentCourseUrl } : {})
          };
    const canJump = target !== null && Boolean(onJumpCard || onJumpSeconds);
    return (
      <figure
        key={key}
        className="md-inline-figure"
        data-testid="md-inline-data-image"
        data-anchor-seconds={seconds ?? undefined}
      >
        {canJump && target ? (
          <button
            type="button"
            className="md-inline-figure-btn"
            onClick={() => emitJump({ onJumpCard, onJumpSeconds, target })}
            title={`点击跳回视频 ${formatAnchor(target.seconds)}`}
            data-testid="md-inline-data-image-btn"
          >
            <img src={displaySrc} alt={alt || '附图'} draggable={false} />
          </button>
        ) : onPreviewImage ? (
          <button
            type="button"
            className="md-inline-figure-btn"
            onClick={() => onPreviewImage({ src: displaySrc, alt: alt || '附图' })}
            title="点击放大预览"
            data-testid="md-inline-figure-preview"
          >
            <img src={displaySrc} alt={alt || '附图'} draggable={false} />
          </button>
        ) : (
          <img src={displaySrc} alt={alt || '附图'} draggable={false} />
        )}
        {options.exportPdfMode && !alt && seconds === null ? null : (
          <figcaption className="md-inline-figcaption">
            <span>{alt || '附图'}</span>
            {seconds !== null ? (
              <span className="mono">
                {formatAnchor(seconds)}
                {options.staticTimeAnchors ? '' : ' ↗'}
              </span>
            ) : null}
          </figcaption>
        )}
      </figure>
    );
  }
  if (/^https?:\/\//i.test(src)) {
    // Offline privacy CSP intentionally blocks remote images in the renderer; display a clear placeholder.
    return (
      <div key={key} className="md-inline-figure-missing">
        远程附图（已按离线隐私策略拦截加载）：{alt || src}
      </div>
    );
  }
  return (
    <div key={key} className="md-inline-figure-missing">
      附图：{alt || src}（可在 Obsidian 中查看 Vault 相对路径原图）
    </div>
  );
}

function renderMath(value: string, display: boolean, key: number, raw: string): ReactElement {
  const Tag = display ? 'div' : 'span';
  try {
    if (!value.trim() || value.length > 16_000) throw new Error('Unsupported formula length');
    // KaTeX is the only HTML producer. Markdown HTML is always rendered as React text.
    const html = katex.renderToString(value, {
      displayMode: display,
      trust: false,
      throwOnError: true,
      strict: 'error',
      maxExpand: 200,
      maxSize: 30
    });
    return (
      <Tag
        key={key}
        className={display ? 'md-math-block' : 'md-math-inline'}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return (
      <Tag key={key} className={display ? 'md-math-block' : 'md-math-inline'}>
        <code className="md-math-error">{raw}</code>
      </Tag>
    );
  }
}

function safeLinkUrl(src: string): string | undefined {
  if (!/^https?:\/\//i.test(src)) return undefined;
  try {
    const url = new URL(src);
    return url.username || url.password ? undefined : url.href;
  } catch {
    return undefined;
  }
}

function markdownDefinitions(root: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  const visit = (node: Root | RootContent): void => {
    if (node.type === 'definition' && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
    if ('children' in node) node.children.forEach(visit);
  };
  visit(root);
  return definitions;
}

export function createNoteMarkdownRenderer(
  source: string,
  root: Root,
  options: RenderMarkdownOptions
) {
  const jumpOptions = { ...options, onJumpCard: options.onJumpCard ?? options.onSeek };
  const definitions = markdownDefinitions(root);
  const headingIds =
    options.markdownHeadingIds ??
    (options.headingIdPrefix !== undefined
      ? markdownHeadingLineMap(source, options.headingIdPrefix)
      : null);
  const raw = (node: RootContent): string =>
    source.slice(node.position?.start.offset, node.position?.end.offset);
  const headingPlainText = (node: PhrasingContent | { children?: PhrasingContent[]; value?: string }): string =>
    'value' in node && typeof node.value === 'string'
      ? node.value
      : ('children' in node && Array.isArray(node.children)
          ? node.children.map((child) => headingPlainText(child as PhrasingContent)).join('')
          : '');
  const sectionPartByDepth = new Map<number, number | null>();
  let currentSectionPart: number | null = null;

  function renderText(text: string, rawText: string): ReactNode[] {
    const result: ReactNode[] = [];
    let offset = 0;
    for (const match of text.matchAll(/(!?)\[\[([^\]\n]+)\]\]/g)) {
      const start = match.index;
      result.push(
        ...renderTimeAnchors(text.slice(offset, start), rawText, jumpOptions, currentSectionPart)
      );
      const [target = '', label] = (match[2] ?? '').split('|', 2);
      if (match[1]) {
        const src = resolveSafeMarkdownImage(
          target.replace(/%/g, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F'),
          jumpOptions.resolveImageSrc
        );
        const width = label && /^\d+$/.test(label) ? Number(label) : undefined;
        result.push(
          src ? (
            <img
              key={start}
              className="md-inline-image"
              src={src}
              alt={target}
              width={width}
              draggable={false}
            />
          ) : (
            <span key={start} className="md-inline-figure-missing">
              附图：{target}
            </span>
          )
        );
      } else {
        const content = label || target;
        result.push(
          jumpOptions.onClickWikilink ? (
            <button
              key={start}
              type="button"
              className="md-wikilink"
              onClick={(event) => {
                event.stopPropagation();
                jumpOptions.onClickWikilink?.(target);
              }}
            >
              {content}
            </button>
          ) : (
            <span key={start} className="md-wikilink">
              {content}
            </span>
          )
        );
      }
      offset = start + match[0].length;
    }
    result.push(
      ...renderTimeAnchors(text.slice(offset), rawText, jumpOptions, currentSectionPart)
    );
    return result;
  }

  function phrasing(nodes: PhrasingContent[], insideLink = false): ReactNode[] {
    return nodes.map((node, index) => {
      switch (node.type) {
        case 'text':
          return insideLink ? (
            node.value
          ) : (
            <Fragment key={index}>{renderText(node.value, raw(node))}</Fragment>
          );
        case 'inlineCode':
          return (
            <code key={index} className="md-inline-code">
              {node.value}
            </code>
          );
        case 'inlineMath':
          return renderMath(node.value, false, index, raw(node));
        case 'strong':
        case 'emphasis':
        case 'delete': {
          const Tag = { strong: 'strong', emphasis: 'em', delete: 'del' }[node.type] as
            'strong' | 'em' | 'del';
          return <Tag key={index}>{phrasing(node.children, insideLink)}</Tag>;
        }
        case 'break':
          return <br key={index} />;
        case 'html':
          return node.value;
        case 'link':
        case 'linkReference': {
          const definition = node.type === 'link' ? node : definitions.get(node.identifier);
          const url = definition ? safeLinkUrl(definition.url) : undefined;
          const children = phrasing(node.children, true);
          return url ? (
            <a
              key={index}
              className="md-link"
              href={url}
              title={definition?.title ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => event.stopPropagation()}
            >
              {children}
            </a>
          ) : (
            <Fragment key={index}>{children}</Fragment>
          );
        }
        case 'image':
        case 'imageReference': {
          const image = asImage(node);
          if (!image) return raw(node);
          const card = jumpOptions.cardsById?.get(image.cardId ?? '');
          const src =
            card?.imageUrl ?? resolveSafeMarkdownImage(image.src, jumpOptions.resolveImageSrc);
          if (!src)
            return (
              <span key={index} className="md-inline-figure-missing">
                {image.alt || image.src}
              </span>
            );
          const img = <img src={src} alt={image.alt} title={image.title} draggable={false} />;
          const target = resolveMarkdownImageJumpTarget({
            ...image,
            cardsById: jumpOptions.cardsById,
            currentCourseUrl: jumpOptions.currentCourseUrl
          });
          if (!target || insideLink || !(jumpOptions.onJumpCard || jumpOptions.onJumpSeconds)) {
            if (!insideLink && jumpOptions.onPreviewImage) {
              return (
                <button
                  key={index}
                  type="button"
                  className="md-inline-image"
                  title="点击放大预览"
                  data-testid="md-inline-image-preview"
                  onClick={(event) => {
                    event.stopPropagation();
                    jumpOptions.onPreviewImage?.({ src, alt: image.alt });
                  }}
                >
                  {img}
                </button>
              );
            }
            return (
              <span key={index} className="md-inline-image">
                {img}
              </span>
            );
          }
          return (
            <button
              key={index}
              type="button"
              className="md-inline-image"
              title={'点击跳回视频 ' + formatAnchor(target.seconds)}
              onClick={(event) => {
                event.stopPropagation();
                emitJump({ ...jumpOptions, target });
              }}
            >
              {img}
            </button>
          );
        }
        default:
          return raw(node);
      }
    });
  }

  function asImage(
    node: Image | Extract<PhrasingContent, { type: 'imageReference' }>
  ): ParsedMarkdownImage | null {
    const definition = node.type === 'image' ? node : definitions.get(node.identifier);
    if (!definition) return null;
    return imageMetadata(definition.url, node.alt ?? '', definition.title ?? undefined);
  }

  function table(node: Table, key: string): ReactElement {
    const [head, ...body] = node.children;
    const columns = head?.children.length ?? 0;
    const renderRow = (row: Table['children'][number], index: number, header: boolean) => {
      const Cell = header ? 'th' : 'td';
      return (
        <tr key={index} data-md-source-line={row.position?.start.line}>
          {Array.from({ length: columns }, (_, column) => (
            <Cell
              key={column}
              scope={header ? 'col' : undefined}
              style={{ textAlign: node.align?.[column] ?? undefined }}
            >
              {phrasing(row.children[column]?.children ?? [])}
            </Cell>
          ))}
        </tr>
      );
    };
    return (
      <div
        key={key}
        className="md-table-scroll"
        tabIndex={0}
        role="region"
        aria-label="Markdown 表格"
      >
        <table className="md-table">
          {head ? <thead>{renderRow(head, 0, true)}</thead> : null}
          {body.length ? (
            <tbody>{body.map((row, index) => renderRow(row, index, false))}</tbody>
          ) : null}
        </table>
      </div>
    );
  }

  function paragraph(
    node: Extract<RootContent, { type: 'paragraph' }>,
    key: string
  ): ReactElement[] {
    // StudyDesk writes consecutive standalone screenshot images without blank separators.
    const parts: ReactElement[] = [];
    let text: PhrasingContent[] = [];
    const flush = (): void => {
      if (text.some((part) => part.type !== 'text' || part.value.trim())) {
        parts.push(
          <p key={key + '-' + parts.length} className="md-paragraph">
            {phrasing(text)}
          </p>
        );
      }
      text = [];
    };
    for (const child of node.children) {
      if (child.type === 'image' || child.type === 'imageReference') {
        const pos = child.position;
        const start = pos?.start.offset ?? 0;
        const end = pos?.end.offset ?? source.length;
        const nextLine = source.indexOf('\n', end);
        const ownLine =
          pos?.start.line === pos?.end.line &&
          !source.slice(source.lastIndexOf('\n', start - 1) + 1, start).trim() &&
          !source.slice(end, nextLine === -1 ? source.length : nextLine).trim();
        const image = ownLine || node.children.length === 1 ? asImage(child) : null;
        if (image) {
          flush();
          parts.push(renderImageBlock(image, key + '-' + parts.length, jumpOptions));
          continue;
        }
      }
      text.push(child);
    }
    flush();
    return parts;
  }

  function blocks(nodes: RootContent[]): ReactElement[] {
    return nodes.flatMap((node, index): ReactElement[] => {
      const key = node.type + '-' + index;
      switch (node.type) {
        case 'heading': {
          const Tag = ('h' + node.depth) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
          if (jumpOptions.partUrlMap && jumpOptions.partUrlMap.size >= 2) {
            for (const depth of [...sectionPartByDepth.keys()]) {
              if (depth >= node.depth) sectionPartByDepth.delete(depth);
            }
            sectionPartByDepth.set(node.depth, extractHeadingPartNumber(headingPlainText(node)));
            currentSectionPart = null;
            for (const depth of [...sectionPartByDepth.keys()].sort((a, b) => a - b)) {
              const foundPart = sectionPartByDepth.get(depth);
              if (foundPart !== null && foundPart !== undefined) currentSectionPart = foundPart;
            }
          }
          return [
            <Tag
              key={key}
              className={'md-heading md-h' + node.depth}
              data-level={node.depth}
              id={
                options.headingIdPrefix !== undefined && node.depth <= 4
                  ? headingIds?.get(node.position?.start.line ?? 0)
                  : undefined
              }
            >
              {phrasing(node.children)}
            </Tag>
          ];
        }
        case 'paragraph':
          return paragraph(node, key);
        case 'blockquote':
          return [
            <blockquote key={key} className="md-quote">
              {blocks(node.children)}
            </blockquote>
          ];
        case 'list': {
          const Tag = node.ordered ? 'ol' : 'ul';
          return [
            <Tag
              key={key}
              className={node.ordered ? 'md-list md-ordered-list' : 'md-list'}
              start={node.start ?? undefined}
            >
              {node.children.map((item, itemIndex) => (
                <li
                  key={itemIndex}
                  className={item.checked == null ? undefined : 'md-task-item'}
                  data-checked={item.checked ?? undefined}
                >
                  {item.checked == null ? null : (
                    <span
                      role="checkbox"
                      aria-checked={item.checked}
                      className={'md-task-check' + (item.checked ? ' is-checked' : '')}
                    >
                      {item.checked ? '✓' : ''}
                    </span>
                  )}
                  {blocks(item.children)}
                </li>
              ))}
            </Tag>
          ];
        }
        case 'code':
          return [
            <pre key={key} className="md-code" data-lang={node.lang ?? undefined}>
              <code>{node.value}</code>
            </pre>
          ];
        case 'math':
          return [renderMath(node.value, true, index, raw(node))];
        case 'table':
          return [table(node, key)];
        case 'thematicBreak':
          return [<hr key={key} className="md-hr" />];
        case 'html':
        case 'footnoteDefinition':
          return [
            <p key={key} className="md-paragraph">
              {raw(node)}
            </p>
          ];
        default:
          return [];
      }
    });
  }

  return { blocks, phrasing };
}

export function renderInlineMarkdown(text: string, options: InlineRenderOptions = {}): ReactNode[] {
  if (!text) return [];
  const root = parseNoteMarkdown(text);
  const first = root.children[0];
  return first?.type === 'paragraph' && root.children.length === 1
    ? createNoteMarkdownRenderer(text, root, options).phrasing(first.children)
    : [text];
}

export function renderPaperMarkdown(
  markdown: string,
  options: RenderMarkdownOptions = {}
): ReactElement[] {
  const source = options.stripYamlFrontmatter ? stripFrontmatter(markdown) : markdown;
  const root = parseNoteMarkdown(source);
  return createNoteMarkdownRenderer(source, root, options).blocks(root.children);
}

export function createStudyDeskCardCache(): StudyDeskCardCache {
  return { cards: new Map(), pending: new Map() };
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Tolerant CardDto normalizer for cross-day lookups / inline image inserts.
 * Accepts `CardDto`, `{ card: CardDto }`, or `{ ok: true, cardId, card? }` responses.
 */
export function asCardDto(raw: unknown): CardDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.ok === false) return null;
  const nested = record.card;
  const candidate =
    nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : record;
  const id =
    optionalString(candidate, 'id') ??
    optionalString(candidate, 'cardId') ??
    optionalString(record, 'cardId') ??
    '';
  if (!id) return null;
  const anchorSeconds =
    optionalNumber(candidate, 'anchorSeconds') ??
    parseTimestampFromText(optionalString(candidate, 'anchor')) ??
    0;
  const anchor = optionalString(candidate, 'anchor') ?? formatAnchor(anchorSeconds);
  const captions = Array.isArray(candidate.captions)
    ? candidate.captions.filter((item): item is string => typeof item === 'string')
    : [];
  const transcript = Array.isArray(candidate.transcript)
    ? (candidate.transcript as CardDto['transcript'])
    : [];
  const captureSource = optionalString(candidate, 'captureSource');
  const hasImage = typeof candidate.hasImage === 'boolean' ? candidate.hasImage : undefined;
  const archived = typeof candidate.archived === 'boolean' ? candidate.archived : undefined;
  return {
    id,
    day: optionalString(candidate, 'day') ?? '',
    created: optionalString(candidate, 'created') ?? '',
    source: candidate.source === 'extension' ? 'extension' : 'webview',
    track: candidate.track === 'distill' ? 'distill' : 'manual',
    course: optionalString(candidate, 'course') ?? '',
    courseUrl: optionalString(candidate, 'courseUrl') ?? '',
    anchor,
    anchorSeconds: Math.max(0, Math.floor(anchorSeconds)),
    image: optionalString(candidate, 'image') ?? '',
    imageUrl: optionalString(candidate, 'imageUrl') ?? '',
    audio: optionalString(candidate, 'audio') ?? null,
    audioUrl: optionalString(candidate, 'audioUrl') ?? null,
    captions,
    transcript,
    width: Math.max(0, Math.round(optionalNumber(candidate, 'width') ?? 0)),
    height: Math.max(0, Math.round(optionalNumber(candidate, 'height') ?? 0)),
    note: optionalString(candidate, 'note') ?? '',
    ...(captureSource !== undefined ? { captureSource } : {}),
    ...(hasImage !== undefined ? { hasImage } : {}),
    ...(archived !== undefined ? { archived } : {})
  };
}

export function normalizeInlineImageInsertResult(
  raw: unknown,
  fallback: InlineImageInsertFallback
): NormalizedInlineImageInsert {
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (record.ok === false) {
      return {
        ok: false,
        error: typeof record.error === 'string' ? record.error : '图片卡片写入失败'
      };
    }
  }
  const parsed = asCardDto(raw);
  if (!parsed) return { ok: false, error: '图片卡片接口未返回卡片 ID' };
  const rawRecord = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const rawCard =
    rawRecord?.card && typeof rawRecord.card === 'object'
      ? (rawRecord.card as Record<string, unknown>)
      : rawRecord;
  const hasExplicitAnchor =
    Boolean(rawCard) &&
    (typeof rawCard?.anchorSeconds === 'number' || typeof rawCard?.anchor === 'string');
  const card: CardDto = {
    ...parsed,
    course: parsed.course || fallback.courseTitle,
    courseUrl: parsed.courseUrl || fallback.courseUrl,
    anchorSeconds: hasExplicitAnchor ? parsed.anchorSeconds : fallback.anchorSeconds,
    anchor: hasExplicitAnchor ? parsed.anchor : fallback.anchorLabel,
    imageUrl: parsed.imageUrl || fallback.dataUrl,
    hasImage: parsed.hasImage ?? true
  };
  return { ok: true, cardId: card.id, card };
}

export function resolveStudyDeskCardById(
  cardId: string,
  cache: StudyDeskCardCache,
  getCardById?: (cardId: string) => Promise<unknown>
): Promise<CardDto | null> {
  const cached = cache.cards.get(cardId);
  if (cached) return Promise.resolve(cached);
  const inFlight = cache.pending.get(cardId);
  if (inFlight) return inFlight;
  if (!getCardById) return Promise.resolve(null);
  let rawPromise: Promise<unknown>;
  try {
    rawPromise = Promise.resolve(getCardById(cardId));
  } catch (error) {
    rawPromise = Promise.reject(error);
  }
  const request = rawPromise
    .then((raw) => asCardDto(raw))
    .catch(() => null)
    .then((card) => {
      cache.pending.delete(cardId);
      if (card) cache.cards.set(cardId, card);
      return card;
    });
  cache.pending.set(cardId, request);
  return request;
}

/**
 * One-shot asynchronous resolver: merges local cards with every `studydesk-card:<id>`
 * referenced in `markdown`, fetching cross-day cards through `getCardById` and caching them.
 */
export async function resolveStudyDeskCardsForMarkdown(params: {
  markdown: string;
  cardsById?: Map<string, CardDto>;
  cache?: StudyDeskCardCache;
  getCardById?: (cardId: string) => Promise<unknown>;
}): Promise<Map<string, CardDto>> {
  const cache = params.cache ?? createStudyDeskCardCache();
  const merged = new Map<string, CardDto>();
  if (params.cardsById) {
    for (const [id, card] of params.cardsById) merged.set(id, card);
  }
  const ids = extractStudyDeskCardIds(params.markdown);
  await Promise.all(
    ids.map(async (id) => {
      if (merged.has(id)) return;
      const card = await resolveStudyDeskCardById(id, cache, params.getCardById);
      if (card && !merged.has(card.id)) merged.set(card.id, card);
    })
  );
  return merged;
}

export function getStudyDeskCompat(): StudyDeskCardCompatBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const api = window.studydesk as unknown as StudyDeskCardCompatBridge | undefined;
  return api ?? undefined;
}

/**
 * Resolves every `studydesk-card:<id>` reference in the Markdown, asynchronously
 * filling cross-day / cross-lesson cards through the optional `getCardById` bridge.
 */
export function useResolvedStudyDeskCards(
  markdown: string,
  cardsById?: Map<string, CardDto>,
  getCardById?: (cardId: string) => Promise<unknown>
): Map<string, CardDto> {
  const cacheRef = useRef<StudyDeskCardCache>(createStudyDeskCardCache());
  const getterRef = useRef(getCardById);
  getterRef.current = getCardById;
  const attemptedRef = useRef<Set<string>>(new Set());
  const [resolved, setResolved] = useState<Map<string, CardDto>>(() => new Map());
  const ids = useMemo(() => extractStudyDeskCardIds(markdown), [markdown]);
  const idsKey = ids.join('|');
  const getterReady = Boolean(getCardById);

  useEffect(() => {
    const missing: string[] = [];
    for (const id of ids) {
      if (cardsById?.has(id) || resolved.has(id)) continue;
      const cached = cacheRef.current.cards.get(id);
      if (cached) {
        setResolved((prev) => {
          if (prev.has(cached.id)) return prev;
          const next = new Map(prev);
          next.set(cached.id, cached);
          return next;
        });
      } else if (!attemptedRef.current.has(id)) {
        missing.push(id);
      }
    }
    if (missing.length === 0 || !getterRef.current) return;
    for (const id of missing) {
      attemptedRef.current.add(id);
      void resolveStudyDeskCardById(id, cacheRef.current, getterRef.current).then((card) => {
        if (!card) {
          attemptedRef.current.delete(id);
          return;
        }
        setResolved((prev) => {
          if (prev.has(card.id)) return prev;
          const next = new Map(prev);
          next.set(card.id, card);
          return next;
        });
      });
    }
  }, [idsKey, cardsById, resolved, getterReady]);

  return useMemo(() => {
    const merged = new Map<string, CardDto>();
    for (const [id, card] of resolved) merged.set(id, card);
    if (cardsById) {
      for (const [id, card] of cardsById) merged.set(id, card);
    }
    return merged;
  }, [resolved, cardsById]);
}
