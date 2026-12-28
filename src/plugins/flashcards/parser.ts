import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FlashcardKind, ParsedFlashcard } from '../../shared/flashcards';

export interface ParseFlashcardsOptions {
  /** Force `==cloze==` parsing even when the note has no `#flashcards` tag. */
  clozeMode?: boolean;
  /** Explicit default deck; overrides the deck derived from the Vault path. */
  deck?: string;
}

export interface FlashcardTagMatch {
  raw: string;
  /** Tag suffix after `#flashcards/`, or null for a plain `#flashcards` tag. */
  deck: string | null;
  index: number;
  length: number;
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

interface ClozeMatch {
  index: number;
  length: number;
  content: string;
}

interface QuestionBlock {
  question: string;
  answer: string;
  questionIndexes: number[];
  answerIndexes: number[];
  questionStartIndex: number;
  deck: string | null;
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const CLOZE_RE = /==(.+?)==/g;
const BRACKET_TIME_RE = /\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]/;
const T_EQUALS_TIME_RE = /\bt\s*=\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/i;
const T_EQUALS_SECONDS_RE = /\bt\s*=\s*(\d+(?:\.\d+)?)\b/i;
const TAG_BOUNDARY_RE = /[A-Za-z0-9_-]/;
const FLASHCARD_TAG_RE = /#flashcards(?:\/[^\s#，。、；：！？,.;:!?()[\]{}（）【】《》"']*)?/gu;
const DEFAULT_DECK = '默认牌组';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizeSourceRelPath(relPath: string): string {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '');
}

export function normalizeDeck(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
  return normalized ? normalized : null;
}

/**
 * Default deck derived from `notes/<学科>/<课程>/...`:
 * the first two path segments under `notes/` become `学科/课程`.
 */
export function deriveDeckFromPath(relPath: string): string {
  const normalized = normalizeSourceRelPath(relPath);
  const withoutExtension = normalized.replace(/\.md$/i, '');
  const segments = withoutExtension.split('/').filter((segment) => segment.length > 0);
  const fileName = segments.pop() ?? '';
  if (segments[0] === 'notes') segments.shift();
  const parts = segments.slice(0, 2);
  if (parts.length > 0) return parts.join('/');
  return fileName || DEFAULT_DECK;
}

export function normalizeFront(front: string): string {
  return String(front ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Content-addressed stable id: sourceRelPath + kind + normalizedFront. */
export function stableCardId(
  sourceRelPath: string,
  kind: FlashcardKind,
  normalizedFront: string
): string {
  const rel = normalizeSourceRelPath(sourceRelPath);
  return `fc_${sha256Hex(`${rel}\u0000${kind}\u0000${normalizedFront}`).slice(0, 24)}`;
}

export function contentHashForCard(kind: FlashcardKind, front: string, back: string): string {
  return sha256Hex(`${kind}\u0000${front}\u0000${back}`).slice(0, 32);
}

export function extractFlashcardTags(text: string): FlashcardTagMatch[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const matches: FlashcardTagMatch[] = [];
  const regex = new RegExp(FLASHCARD_TAG_RE.source, FLASHCARD_TAG_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    const nextChar = text[match.index + raw.length];
    if (nextChar !== undefined && TAG_BOUNDARY_RE.test(nextChar)) continue;
    const suffix = raw.slice('#flashcards'.length).replace(/^\/+|\/+$/g, '');
    const deck = suffix ? suffix.split('/').filter(Boolean).join('/') : null;
    matches.push({
      raw,
      deck: deck || null,
      index: match.index,
      length: raw.length
    });
  }
  return matches;
}

export function stripFlashcardTags(text: string): string {
  const tags = extractFlashcardTags(text);
  if (tags.length === 0) return text;
  let output = '';
  let cursor = 0;
  for (const tag of tags) {
    output += text.slice(cursor, tag.index);
    cursor = tag.index + tag.length;
  }
  output += text.slice(cursor);
  return output;
}

function parseClock(match: RegExpExecArray): number | null {
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds;
}

/** Extracts `[12:34]` / `[1:02:03]` / `t=12:34` / `t=95` lesson-time anchors. */
export function extractAnchorSeconds(text: string): number | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  const bracket = BRACKET_TIME_RE.exec(text);
  if (bracket) {
    const value = parseClock(bracket);
    if (value !== null) return value;
  }
  const tClock = T_EQUALS_TIME_RE.exec(text);
  if (tClock) {
    const value = parseClock(tClock);
    if (value !== null) return value;
  }
  const tSeconds = T_EQUALS_SECONDS_RE.exec(text);
  if (tSeconds?.[1]) {
    const value = Number(tSeconds[1]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function findColonSeparator(line: string): { index: number; length: number } | null {
  let inInlineCode = false;
  let runStart = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    if (char === '`') {
      inInlineCode = !inInlineCode;
      runStart = -1;
      continue;
    }
    if (inInlineCode) continue;
    if (char === ':') {
      if (runStart === -1) runStart = index;
      continue;
    }
    if (runStart !== -1) {
      const length = index - runStart;
      if (length >= 2) return { index: runStart, length };
      runStart = -1;
    }
  }
  if (runStart !== -1 && line.length - runStart >= 2) {
    return { index: runStart, length: line.length - runStart };
  }
  return null;
}

function matchFenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN_RE.exec(line);
  const marker = match?.[1];
  if (!marker) return null;
  return { char: marker[0] === '~' ? '~' : '`', length: marker.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  const marker = match?.[1];
  if (!marker) return false;
  const char = marker[0] === '~' ? '~' : '`';
  return char === fence.char && marker.length >= fence.length;
}

function isFenceLine(line: string): boolean {
  return FENCE_OPEN_RE.test(line);
}

function readFrontmatter(lines: string[]): { frontmatterEnd: number; tags: FlashcardTagMatch[] } {
  if ((lines[0] ?? '').trim() !== '---') return { frontmatterEnd: -1, tags: [] };
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed === '---' || trimmed === '...') {
      end = index;
      break;
    }
  }
  if (end === -1) return { frontmatterEnd: -1, tags: [] };
  const tags: FlashcardTagMatch[] = [];
  for (let index = 1; index < end; index += 1) {
    tags.push(...extractFlashcardTags(lines[index] ?? ''));
  }
  return { frontmatterEnd: end, tags };
}

function scanDocumentTags(
  lines: string[],
  startIndex: number
): { hasTag: boolean; deck: string | null } {
  let hasTag = false;
  let deck: string | null = null;
  let fence: FenceState | null = null;
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      continue;
    }
    const tags = extractFlashcardTags(line);
    if (tags.length === 0) continue;
    hasTag = true;
    if (!deck) {
      const deckTag = tags.find((tag) => tag.deck);
      if (deckTag?.deck) deck = deckTag.deck;
    }
  }
  return { hasTag, deck };
}

function collectClozeMatches(line: string): ClozeMatch[] {
  const matches: ClozeMatch[] = [];
  const regex = new RegExp(CLOZE_RE.source, CLOZE_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    const content = (match[1] ?? '').trim();
    if (!content) continue;
    matches.push({ index: match.index, length: match[0].length, content });
  }
  return matches;
}

function buildClozeFront(line: string, matches: ClozeMatch[], activeIndex: number): string {
  let output = '';
  let cursor = 0;
  matches.forEach((match, index) => {
    output += line.slice(cursor, match.index);
    output += index === activeIndex ? '[...]' : match.content;
    cursor = match.index + match.length;
  });
  output += line.slice(cursor);
  return output.trim();
}

function readQuestionBlock(
  lines: string[],
  used: boolean[],
  markerIndex: number,
  frontmatterEnd: number
): QuestionBlock | null {
  const questionIndexes: number[] = [];
  let deck: string | null = null;
  let cursor = markerIndex - 1;
  while (cursor > frontmatterEnd) {
    const line = lines[cursor] ?? '';
    const trimmed = line.trim();
    if (!trimmed) break;
    if (used[cursor] || HEADING_RE.test(line) || isFenceLine(line)) break;
    const withoutTags = stripFlashcardTags(trimmed).trim();
    if (!withoutTags || withoutTags === '?') break;
    if (findColonSeparator(withoutTags)) break;
    if (!deck) {
      const tags = extractFlashcardTags(trimmed);
      deck = tags.find((tag) => tag.deck)?.deck ?? null;
    }
    questionIndexes.unshift(cursor);
    cursor -= 1;
  }
  if (questionIndexes.length === 0) return null;

  const answerIndexes: number[] = [];
  cursor = markerIndex + 1;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    const trimmed = line.trim();
    if (!trimmed) break;
    if (used[cursor] || HEADING_RE.test(line) || isFenceLine(line)) break;
    const withoutTags = stripFlashcardTags(trimmed).trim();
    if (!withoutTags || withoutTags === '?') break;
    if (findColonSeparator(withoutTags)) break;
    answerIndexes.push(cursor);
    cursor += 1;
  }
  if (answerIndexes.length === 0) return null;

  const question = questionIndexes
    .map((index) => stripFlashcardTags((lines[index] ?? '').trim()).trim())
    .join('\n')
    .trim();
  const answer = answerIndexes
    .map((index) => stripFlashcardTags((lines[index] ?? '').trim()).trim())
    .join('\n')
    .trim();
  if (!question || !answer) return null;

  return {
    question,
    answer,
    questionIndexes,
    answerIndexes,
    questionStartIndex: questionIndexes[0] ?? markerIndex,
    deck
  };
}

/**
 * Parses Obsidian Spaced-Repetition native card syntax from Markdown:
 * - `front :: back` and bidirectional `front ::: back`
 * - multi-line `question` / `?` / `answer` blocks (terminated by blank line or heading)
 * - `==cloze==` lines (requires a `#flashcards` tag or `clozeMode: true`)
 * YAML frontmatter and fenced code blocks are skipped.
 */
export function parseFlashcardsFromMarkdown(
  markdown: string,
  sourceRelPath: string,
  options: ParseFlashcardsOptions = {}
): ParsedFlashcard[] {
  const relPath = normalizeSourceRelPath(sourceRelPath);
  const pathDeck = deriveDeckFromPath(relPath);
  const defaultDeck = normalizeDeck(options.deck) ?? pathDeck;
  const lines = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const { frontmatterEnd, tags: frontmatterTags } = readFrontmatter(lines);
  const frontmatterDeck = frontmatterTags.find((tag) => tag.deck)?.deck ?? null;
  const docScan = scanDocumentTags(lines, frontmatterEnd + 1);
  const docDeck = frontmatterDeck ?? docScan.deck ?? defaultDeck;
  const clozeEnabled = Boolean(options.clozeMode) || frontmatterTags.length > 0 || docScan.hasTag;

  const cards: ParsedFlashcard[] = [];
  const used: boolean[] = new Array<boolean>(lines.length).fill(false);
  const idCounts = new Map<string, number>();
  let sectionDeck = docDeck;
  let fence: FenceState | null = null;

  const pushCard = (draft: {
    kind: FlashcardKind;
    front: string;
    back: string;
    sourceLine: number;
    deck: string;
    anchorSource: string;
  }): void => {
    const front = draft.front.trim();
    const back = draft.back.trim();
    if (!front || !back) return;
    const baseId = stableCardId(relPath, draft.kind, normalizeFront(front));
    const occurrence = (idCounts.get(baseId) ?? 0) + 1;
    idCounts.set(baseId, occurrence);
    cards.push({
      id: occurrence === 1 ? baseId : `${baseId}~${occurrence}`,
      deck: normalizeDeck(draft.deck) ?? DEFAULT_DECK,
      kind: draft.kind,
      front,
      back,
      sourceRelPath: relPath,
      sourceLine: draft.sourceLine,
      anchorSeconds: extractAnchorSeconds(draft.anchorSource),
      contentHash: contentHashForCard(draft.kind, front, back)
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    if (index <= frontmatterEnd) continue;
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      fence = fenceOpen;
      continue;
    }
    if (!trimmed || used[index]) continue;

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const tags = extractFlashcardTags(heading[2] ?? '');
      if (tags.length > 0) {
        sectionDeck = tags.find((tag) => tag.deck)?.deck ?? defaultDeck;
      } else {
        sectionDeck = docDeck;
      }
      continue;
    }

    const lineTags = extractFlashcardTags(trimmed);
    const lineDeck = lineTags.find((tag) => tag.deck)?.deck ?? null;
    const content = stripFlashcardTags(trimmed).trim();
    if (!content) {
      if (lineTags.length > 0) sectionDeck = lineDeck ?? defaultDeck;
      continue;
    }
    const deck = lineDeck ?? sectionDeck;

    if (content === '?') {
      const block = readQuestionBlock(lines, used, index, frontmatterEnd);
      if (block) {
        for (const questionIndex of block.questionIndexes) used[questionIndex] = true;
        for (const answerIndex of block.answerIndexes) used[answerIndex] = true;
        used[index] = true;
        pushCard({
          kind: 'basic',
          front: block.question,
          back: block.answer,
          sourceLine: block.questionStartIndex + 1,
          deck: block.deck ?? deck,
          anchorSource: `${block.question}\n${block.answer}`
        });
      }
      continue;
    }

    const separator = findColonSeparator(content);
    if (separator) {
      const front = content.slice(0, separator.index).trim();
      const back = content.slice(separator.index + separator.length).trim();
      if (front && back) {
        const anchorSource = `${front}\n${back}`;
        pushCard({
          kind: 'basic',
          front,
          back,
          sourceLine: index + 1,
          deck,
          anchorSource
        });
        if (separator.length >= 3) {
          pushCard({
            kind: 'reversed',
            front: back,
            back: front,
            sourceLine: index + 1,
            deck,
            anchorSource
          });
        }
        used[index] = true;
        continue;
      }
    }

    if (clozeEnabled) {
      const clozeMatches = collectClozeMatches(content);
      if (clozeMatches.length > 0) {
        clozeMatches.forEach((match, clozeIndex) => {
          pushCard({
            kind: 'cloze',
            front: buildClozeFront(content, clozeMatches, clozeIndex),
            back: match.content,
            sourceLine: index + 1,
            deck,
            anchorSource: content
          });
        });
        used[index] = true;
      }
    }
  }

  return cards;
}

/** Reads a Vault Markdown file (read-only) and parses its flashcards. */
export function parseFlashcardsFromFile(
  vaultRoot: string,
  relPath: string,
  options: ParseFlashcardsOptions = {}
): ParsedFlashcard[] {
  const normalizedRel = normalizeSourceRelPath(relPath);
  const absolutePath = path.join(vaultRoot, ...normalizedRel.split('/'));
  const markdown = fs.readFileSync(absolutePath, 'utf8');
  return parseFlashcardsFromMarkdown(markdown, normalizedRel, options);
}
