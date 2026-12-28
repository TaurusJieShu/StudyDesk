import { formatClockSeconds } from '../transcript/segment';

export type OutlineSource = 'author_chapters' | 'agent_semantic_draft' | 'scene_candidates';

export interface OutlineChapter {
  /** Start time in seconds on the video timeline. */
  start: number;
  /** End time in seconds when the source provides one. */
  end?: number;
  title: string;
  source: OutlineSource;
  draft?: boolean;
  requiresUserConfirm?: boolean;
  /** True when a boundary was derived rather than supplied by the author. */
  derived?: boolean;
  children?: OutlineChapter[];
}

export interface CourseOutline {
  source: OutlineSource | null;
  chapters: OutlineChapter[];
  requiresUserConfirm: boolean;
  disclaimer?: string;
}

export interface CourseOutlineInput {
  /** Raw author chapter data: YouTube/Bilibili chapter arrays or a timestamped description. */
  authorChapters?: unknown;
  /** Alias for `authorChapters`. */
  chapters?: unknown;
  /** Agent-proposed sections; accepted only when marked `draft` / `requiresUserConfirm`. */
  agentDraft?: unknown;
  /** Alias for `agentDraft`. */
  draftSections?: unknown;
  /** Sampled scene spans used only as descriptive fallback candidates. */
  scenes?: unknown;
  /** Alias for `scenes`. */
  sceneSpans?: unknown;
}

export interface RenderOutlineOptions {
  /** Emit a hidden provenance/disclaimer comment for non-author outlines (default true). */
  includeSourceComment?: boolean;
}

export const AGENT_DRAFT_DISCLAIMER =
  'Agent 语义草稿：仅作待确认提纲，未经用户确认不得当作已核实章节。';
export const SCENE_CANDIDATE_DISCLAIMER =
  '画面候选：只描述采样帧覆盖区间，不代表语义章节或知识点；需用户人工命名并确认。';

type UnknownRecord = Record<string, unknown>;

interface ParsedChapterDraft {
  start: number;
  end?: number;
  title: string;
  children?: ParsedChapterDraft[];
}

const START_KEYS = [
  'start',
  'from',
  'time',
  'timestamp',
  't',
  'startTime',
  'start_time',
  'startSeconds',
  'start_seconds',
  'offset'
] as const;
const END_KEYS = ['end', 'to', 'endTime', 'end_time', 'endSeconds', 'end_seconds'] as const;
const TITLE_KEYS = ['title', 'label', 'name', 'content', 'text', 'part'] as const;
const SCENE_START_KEYS = ['t0', 'start', 'from', 'sampled_at'] as const;
const SCENE_END_KEYS = ['t1', 'end', 'to'] as const;

const BOGUS_CHAPTER_LABELS: ReadonlySet<string> = new Set([
  'transcript',
  'transcripts',
  'subtitle',
  'subtitles',
  'caption',
  'captions',
  'cc',
  'comment',
  'comments',
  'recommend',
  'recommended',
  'recommended for you',
  'recommendation',
  'recommendations',
  'related',
  'related videos',
  'up next',
  'show more',
  'show less',
  'more',
  'share',
  'save',
  'report',
  'description',
  'chapters',
  'video chapters',
  '评论',
  '评论区',
  '推荐',
  '相关推荐',
  '相關推薦',
  '字幕',
  '文字稿',
  '转录',
  '轉錄',
  '弹幕',
  '彈幕',
  '简介',
  '簡介',
  '展开',
  '展開',
  '收起',
  '分享',
  '收藏',
  '接下来播放'
]);

const BOGUS_CHAPTER_LABEL_PATTERN =
  /^(?:transcripts?|comments?|subtitles?|captions?|评论|推荐|相关推荐|推薦|字幕)\s*[（(]?\s*\d*\s*[）)]?$/i;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeTitleKey(title: string): string {
  return title
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.。!！?？…]+$/g, '')
    .trim()
    .toLowerCase();
}

function isBogusChapterTitle(title: string): boolean {
  const key = normalizeTitleKey(title);
  if (!key) return true;
  return BOGUS_CHAPTER_LABELS.has(key) || BOGUS_CHAPTER_LABEL_PATTERN.test(key);
}

function cleanChapterTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const title = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s\-–—:：|·•\]）】)]+/, '')
    .replace(/[\s\-–—:：|·•]+$/, '')
    .trim();
  if (!title || isBogusChapterTitle(title)) return null;
  return title;
}

export function parseTimestampSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/：/g, ':');
  if (!text) return null;
  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?$/.exec(text);
  if (clock) {
    const first = Number(clock[1]);
    const second = Number(clock[2]);
    const third = clock[3] === undefined ? null : Number(clock[3]);
    const fraction = clock[4] === undefined ? 0 : Number(`0.${clock[4]}`);
    if (!Number.isFinite(first) || !Number.isFinite(second) || !Number.isFinite(fraction)) {
      return null;
    }
    if (third === null) {
      if (second >= 60) return null;
      return first * 60 + second + fraction;
    }
    if (!Number.isFinite(third) || second >= 60 || third >= 60) return null;
    return first * 3600 + second * 60 + third + fraction;
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  return null;
}

interface TimestampMarker {
  index: number;
  end: number;
  seconds: number;
}

function findTimestampMarkers(line: string): TimestampMarker[] {
  const markers: TimestampMarker[] = [];
  const pattern = /(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    const index = match.index;
    const end = index + match[0].length;
    const previous = index > 0 ? (line[index - 1] ?? '') : '';
    const next = end < line.length ? (line[end] ?? '') : '';
    if (previous && !/[\s([{【|·•\-–—]/.test(previous)) continue;
    if (next && !/[\s)\]}|·•\-–—:：,，;；]/.test(next)) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] === undefined ? null : Number(match[3]);
    if (!Number.isFinite(first) || !Number.isFinite(second)) continue;
    let seconds: number;
    if (third === null) {
      if (second >= 60) continue;
      seconds = first * 60 + second;
    } else {
      if (!Number.isFinite(third) || second >= 60 || third >= 60) continue;
      seconds = first * 3600 + second * 60 + third;
    }
    if (match[4]) seconds += Number(`0.${match[4]}`);
    markers.push({ index, end, seconds });
  }
  return markers;
}

function draftsFromTimestampedText(text: string): ParsedChapterDraft[] {
  const drafts: ParsedChapterDraft[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const markers = findTimestampMarkers(line);
    const first = markers[0];
    if (!first) continue;
    const prefix = line.slice(0, first.index);
    if (!/^[\s\-–—*•·([{【]*$/.test(prefix)) continue;
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index];
      if (!marker) continue;
      const next = markers[index + 1];
      const title = cleanChapterTitle(line.slice(marker.end, next ? next.index : line.length));
      if (!title) continue;
      drafts.push({ start: marker.seconds, title });
    }
  }
  return drafts;
}

function titleFromRaw(rawTitle: string): string | null {
  const direct = cleanChapterTitle(rawTitle);
  if (direct === null) return null;
  const inline = draftsFromTimestampedText(direct);
  if (inline.length === 1 && inline[0]) return inline[0].title;
  return direct;
}

function firstTimestamp(record: UnknownRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    if (!(key in record)) continue;
    const parsed = parseTimestampSeconds(record[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function firstTitleString(record: UnknownRecord): string | null {
  for (const key of TITLE_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

function draftFromTuple(entry: readonly unknown[]): ParsedChapterDraft | null {
  if (entry.length < 2) return null;
  const [first, second, third] = entry;
  if (entry.length >= 3 && typeof third === 'string') {
    const start = parseTimestampSeconds(first);
    const end = parseTimestampSeconds(second);
    const title = titleFromRaw(third);
    if (start !== null && end !== null && end > start && title) return { start, end, title };
  }
  if (typeof second === 'string') {
    const start = parseTimestampSeconds(first);
    const title = titleFromRaw(second);
    if (start !== null && title) {
      const endRaw = third === undefined ? null : parseTimestampSeconds(third);
      const end = endRaw !== null && endRaw > start ? endRaw : undefined;
      return { start, ...(end !== undefined ? { end } : {}), title };
    }
  }
  if (typeof first === 'string') {
    const start = parseTimestampSeconds(second);
    const title = titleFromRaw(first);
    if (start !== null && title) {
      const endRaw = third === undefined ? null : parseTimestampSeconds(third);
      const end = endRaw !== null && endRaw > start ? endRaw : undefined;
      return { start, ...(end !== undefined ? { end } : {}), title };
    }
  }
  return null;
}

function draftsFromEntry(entry: unknown): ParsedChapterDraft[] {
  if (typeof entry === 'string') return draftsFromTimestampedText(entry);
  if (Array.isArray(entry)) {
    const tuple = draftFromTuple(entry);
    return tuple ? [tuple] : [];
  }
  if (!isRecord(entry)) return [];
  const start = firstTimestamp(entry, START_KEYS);
  const titleRaw = firstTitleString(entry);
  if (start === null) {
    return titleRaw === null ? [] : draftsFromTimestampedText(titleRaw);
  }
  const title = titleRaw === null ? null : titleFromRaw(titleRaw);
  if (title === null) return [];
  const endRaw = firstTimestamp(entry, END_KEYS);
  const end = endRaw !== null && endRaw > start ? endRaw : undefined;
  return [{ start, ...(end !== undefined ? { end } : {}), title }];
}

function unwrapList(raw: unknown, keys: readonly string[]): unknown {
  let current = raw;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!isRecord(current)) return current;
    let next: unknown;
    for (const key of keys) {
      if (!(key in current)) continue;
      const candidate = current[key];
      if (Array.isArray(candidate) || typeof candidate === 'string' || isRecord(candidate)) {
        next = candidate;
        break;
      }
    }
    if (next === undefined) return current;
    current = next;
  }
  return current;
}

function finalizeAuthorDrafts(drafts: ParsedChapterDraft[]): OutlineChapter[] {
  if (drafts.length === 0) return [];
  for (let index = 1; index < drafts.length; index += 1) {
    const current = drafts[index];
    const previous = drafts[index - 1];
    if (!current || !previous || !(current.start > previous.start)) return [];
  }
  const chapters: OutlineChapter[] = drafts.map((draft) => ({
    start: draft.start,
    ...(draft.end !== undefined ? { end: draft.end } : {}),
    title: draft.title,
    source: 'author_chapters'
  }));
  const first = chapters[0];
  if (!first) return [];
  if (first.start < 1) {
    first.start = 0;
  } else if (first.start > 0) {
    chapters.unshift({
      start: 0,
      end: first.start,
      title: '开场',
      source: 'author_chapters',
      derived: true
    });
  }
  return chapters;
}

/**
 * Parse author-provided chapter data (YouTube/Bilibili arrays, tuples, or a
 * timestamped description). Bogus UI labels are dropped; non-monotonic or
 * duplicate timestamps reject the whole list instead of inventing an order.
 */
export function parseAuthorChapters(raw: unknown): OutlineChapter[] {
  const unwrapped = unwrapList(raw, ['chapters', 'view_points', 'viewPoints', 'items', 'data']);
  if (typeof unwrapped === 'string') {
    return finalizeAuthorDrafts(draftsFromTimestampedText(unwrapped));
  }
  if (!Array.isArray(unwrapped)) return [];
  const drafts: ParsedChapterDraft[] = [];
  for (const entry of unwrapped) drafts.push(...draftsFromEntry(entry));
  return finalizeAuthorDrafts(drafts);
}

export function parseTimestampedDescription(description: string): OutlineChapter[] {
  return finalizeAuthorDrafts(draftsFromTimestampedText(description));
}

function agentChapterFromEntry(entry: unknown, parentStart: number | null): OutlineChapter | null {
  if (!isRecord(entry)) return null;
  if (entry.draft === false && entry.requiresUserConfirm === false) return null;
  const titleRaw = firstTitleString(entry);
  const title = titleRaw === null ? null : titleFromRaw(titleRaw);
  if (title === null) return null;
  const explicitStart = firstTimestamp(entry, START_KEYS);
  const start = explicitStart ?? parentStart;
  if (start === null) return null;
  const alignedStart = parentStart !== null ? Math.max(parentStart, start) : start;
  const endRaw = firstTimestamp(entry, END_KEYS);
  const end = endRaw !== null && endRaw > alignedStart ? endRaw : undefined;
  const childrenRaw = entry.children ?? entry.sections ?? entry.subsections;
  const children: OutlineChapter[] = [];
  if (Array.isArray(childrenRaw)) {
    for (const child of childrenRaw) {
      const parsedChild = agentChapterFromEntry(child, alignedStart);
      if (parsedChild) children.push(parsedChild);
    }
  }
  return {
    start: alignedStart,
    ...(end !== undefined ? { end } : {}),
    title,
    source: 'agent_semantic_draft',
    draft: true,
    requiresUserConfirm: true,
    ...(children.length > 0 ? { children } : {})
  };
}

/**
 * Accept Agent-proposed draft sections only when each top-level section is
 * explicitly marked `draft: true` or `requiresUserConfirm: true`.
 */
export function parseAgentDraftSections(raw: unknown): OutlineChapter[] {
  const unwrapped = unwrapList(raw, ['sections', 'chapters', 'items', 'data']);
  if (!Array.isArray(unwrapped)) return [];
  const chapters: OutlineChapter[] = [];
  for (const entry of unwrapped) {
    if (!isRecord(entry)) continue;
    if (entry.draft !== true && entry.requiresUserConfirm !== true) continue;
    const chapter = agentChapterFromEntry(entry, null);
    if (chapter) chapters.push(chapter);
  }
  if (chapters.length === 0) return [];
  for (let index = 1; index < chapters.length; index += 1) {
    const current = chapters[index];
    const previous = chapters[index - 1];
    if (!current || !previous || !(current.start > previous.start)) return [];
  }
  const first = chapters[0];
  if (first && first.start < 1) first.start = 0;
  return chapters;
}

function sceneSpanFromEntry(entry: unknown): { start: number; end: number } | null {
  if (Array.isArray(entry)) {
    const start = parseTimestampSeconds(entry[0]);
    const end = parseTimestampSeconds(entry[1]);
    if (start === null || end === null || end <= start) return null;
    return { start, end };
  }
  if (!isRecord(entry)) return null;
  const start = firstTimestamp(entry, SCENE_START_KEYS);
  const end = firstTimestamp(entry, SCENE_END_KEYS);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

/**
 * Build descriptive fallback candidates from sampled scene spans. Titles are
 * always `画面候选 MM:SS–MM:SS` and never claim semantic chapter meaning.
 */
export function parseSceneCandidateChapters(raw: unknown): OutlineChapter[] {
  const unwrapped = unwrapList(raw, ['scenes', 'items', 'spans', 'data']);
  if (!Array.isArray(unwrapped)) return [];
  const spans: Array<{ start: number; end: number }> = [];
  for (const entry of unwrapped) {
    const span = sceneSpanFromEntry(entry);
    if (span) spans.push(span);
  }
  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  const chapters: OutlineChapter[] = [];
  const seen = new Set<string>();
  for (const span of spans) {
    const key = `${span.start}:${span.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chapters.push({
      start: span.start,
      end: span.end,
      title: `画面候选 ${formatClockSeconds(span.start)}–${formatClockSeconds(span.end)}`,
      source: 'scene_candidates',
      draft: true,
      requiresUserConfirm: true
    });
  }
  return chapters;
}

export function buildAgentDraftOutline(raw: unknown): CourseOutline | null {
  const chapters = parseAgentDraftSections(raw);
  if (chapters.length === 0) return null;
  return {
    source: 'agent_semantic_draft',
    chapters,
    requiresUserConfirm: true,
    disclaimer: AGENT_DRAFT_DISCLAIMER
  };
}

export function buildSceneCandidateOutline(raw: unknown): CourseOutline | null {
  const chapters = parseSceneCandidateChapters(raw);
  if (chapters.length === 0) return null;
  return {
    source: 'scene_candidates',
    chapters,
    requiresUserConfirm: true,
    disclaimer: SCENE_CANDIDATE_DISCLAIMER
  };
}

/**
 * Author chapters win first, then explicitly marked Agent drafts, then purely
 * descriptive scene candidates. No source yields an empty `source: null` outline.
 */
export function buildCourseOutline(input: CourseOutlineInput = {}): CourseOutline {
  const authorChapters = parseAuthorChapters(input.authorChapters ?? input.chapters);
  if (authorChapters.length > 0) {
    return {
      source: 'author_chapters',
      chapters: authorChapters,
      requiresUserConfirm: false
    };
  }
  const agentOutline = buildAgentDraftOutline(input.agentDraft ?? input.draftSections);
  if (agentOutline) return agentOutline;
  const sceneOutline = buildSceneCandidateOutline(input.scenes ?? input.sceneSpans);
  if (sceneOutline) return sceneOutline;
  return { source: null, chapters: [], requiresUserConfirm: true };
}

export { buildCourseOutline as buildOutline };

function sanitizeCommentText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/--+/g, (match) => match.split('').join(' '))
    .trim();
}

function defaultOutlineDisclaimer(source: OutlineSource): string {
  if (source === 'agent_semantic_draft') return AGENT_DRAFT_DISCLAIMER;
  if (source === 'scene_candidates') return SCENE_CANDIDATE_DISCLAIMER;
  return '';
}

function appendChapterBlocks(chapter: OutlineChapter, level: number, blocks: string[]): void {
  const heading = '#'.repeat(Math.min(6, Math.max(2, level)));
  blocks.push(`${heading} [${formatClockSeconds(chapter.start)}] ${chapter.title}\n- `);
  for (const child of chapter.children ?? []) appendChapterBlocks(child, level + 1, blocks);
}

/**
 * Render a clean editable `##` / `###` Markdown skeleton with `[mm:ss]` jump
 * anchors and blank bullet slots ready to paste into foreground lesson notes.
 */
export function renderOutlineMarkdownSkeleton(
  outline: CourseOutline,
  options: RenderOutlineOptions = {}
): string {
  if (!outline || !Array.isArray(outline.chapters) || outline.chapters.length === 0) return '';
  const blocks: string[] = [];
  if (
    outline.source &&
    outline.source !== 'author_chapters' &&
    options.includeSourceComment !== false
  ) {
    const note = outline.disclaimer ?? defaultOutlineDisclaimer(outline.source);
    blocks.push(
      `<!-- studydesk-outline: source=${outline.source}; ${sanitizeCommentText(note)} -->`
    );
  }
  for (const chapter of outline.chapters) appendChapterBlocks(chapter, 2, blocks);
  return blocks.join('\n\n');
}
