import type { CardRecord } from '../card/model';
import { formatAnchor } from '../card/time';
import type { TranscriptSegment } from '../transcript/segment';

export type KeyframeTrack = 'manual' | 'distill';

/** Minimal card surface used by the filmstrip; a full `CardRecord` is assignable. */
export type FilmstripCard = Pick<CardRecord, 'id' | 'anchorSeconds' | 'image'> &
  Partial<
    Pick<CardRecord, 'created' | 'track' | 'captureSource' | 'audioOnly' | 'hasImage' | 'anchor'>
  >;

export interface BuildKeyframeFilmstripInput {
  cards: readonly FilmstripCard[];
  /** Lesson-timeline transcript lines (course-absolute seconds) used for nearby speech previews. */
  segments?: readonly TranscriptSegment[];
  /**
   * Include background auto-distill frames (default `true`). Distill tiles are
   * never emphasized and carry an explicit source tag; pass `false` for a
   * manual-only foreground strip.
   */
  includeAutoDistill?: boolean;
}

export interface KeyframeTile {
  cardId: string;
  anchorSeconds: number;
  anchorLabel: string;
  track: KeyframeTrack;
  emphasized: boolean;
  sourceLabel: string;
  imageRelPath: string;
  nearbySpeechPreview: string;
  citationMarkdown: string;
}

export interface ContactSheetOptions {
  columns?: number;
  maxTilesPerSheet?: number;
  tileWidth?: number;
  tileHeight?: number;
}

export interface ContactSheetTile {
  cardId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  anchorLabel: string;
}

export interface ContactSheet {
  sheetIndex: number;
  cols: number;
  rows: number;
  width: number;
  height: number;
  tiles: ContactSheetTile[];
}

export const CONTACT_SHEET_INSPECTION_LEVEL = 'tile_navigation_only' as const;

export const CONTACT_SHEET_ADVISORY =
  '缩略图导航页仅用于快速定位，公式、代码与小字核证必须回看原图或局部裁切。';

export interface ContactSheetPlan {
  inspectionLevel: typeof CONTACT_SHEET_INSPECTION_LEVEL;
  advisory: string;
  sheets: ContactSheet[];
}

export const NEARBY_SPEECH_WINDOW_SECONDS = 12;
export const MAX_SPEECH_PREVIEW_CHARS = 80;

export const DEFAULT_CONTACT_SHEET_COLUMNS = 4;
export const DEFAULT_CONTACT_SHEET_MAX_TILES = 12;
export const DEFAULT_CONTACT_SHEET_TILE_WIDTH = 320;
export const DEFAULT_CONTACT_SHEET_TILE_HEIGHT = 180;

interface SpeechLine {
  time: number;
  text: string;
}

function finiteAnchor(card: FilmstripCard): number {
  return typeof card.anchorSeconds === 'number' && Number.isFinite(card.anchorSeconds)
    ? Math.max(0, card.anchorSeconds)
    : 0;
}

function trackFor(card: FilmstripCard): KeyframeTrack {
  if (card.track === 'distill') return 'distill';
  if (typeof card.captureSource === 'string' && /(auto|distill)/i.test(card.captureSource)) {
    return 'distill';
  }
  return 'manual';
}

function isVisualCard(card: FilmstripCard): boolean {
  if (card.audioOnly === true || card.hasImage === false) return false;
  return typeof card.image === 'string' && card.image.trim().length > 0;
}

function collapseSpeech(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateSpeech(text: string): string {
  const collapsed = collapseSpeech(text);
  if (collapsed.length <= MAX_SPEECH_PREVIEW_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SPEECH_PREVIEW_CHARS - 1).trimEnd()}…`;
}

function normalizeSpeechSegments(segments: readonly TranscriptSegment[] | undefined): SpeechLine[] {
  if (!Array.isArray(segments)) return [];
  const lines: SpeechLine[] = [];
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object') continue;
    if (typeof segment.time !== 'number' || !Number.isFinite(segment.time) || segment.time < 0) {
      continue;
    }
    if (typeof segment.text !== 'string') continue;
    const text = truncateSpeech(segment.text);
    if (!text) continue;
    lines.push({ time: segment.time, text });
  }
  lines.sort((a, b) => a.time - b.time || a.text.localeCompare(b.text));
  return lines;
}

function nearbySpeechPreview(anchorSeconds: number, lines: readonly SpeechLine[]): string {
  let best: { index: number; distance: number; before: boolean } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const distance = Math.abs(line.time - anchorSeconds);
    if (distance > NEARBY_SPEECH_WINDOW_SECONDS) continue;
    const before = line.time <= anchorSeconds;
    if (
      best === null ||
      distance < best.distance - 1e-9 ||
      (Math.abs(distance - best.distance) <= 1e-9 && before && !best.before)
    ) {
      best = { index, distance, before };
    }
  }
  return best === null ? '' : lines[best.index]!.text;
}

function compareCardsChronologically(a: FilmstripCard, b: FilmstripCard): number {
  const anchorA = finiteAnchor(a);
  const anchorB = finiteAnchor(b);
  if (anchorA !== anchorB) return anchorA - anchorB;
  const createdA = typeof a.created === 'string' ? a.created : '';
  const createdB = typeof b.created === 'string' ? b.created : '';
  if (createdA !== createdB) return createdA.localeCompare(createdB);
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Builds a chronological keyframe navigation strip. Manual `S` captures are
 * emphasized; auto-distill frames are included by default but stay
 * non-emphasized and explicitly tagged via `sourceLabel` so foreground notes
 * can prefer intentional captures. Each tile carries a ready-to-paste
 * `![mm:ss 截图](studydesk-card:<id>)` citation.
 */
export function buildKeyframeFilmstrip(input: BuildKeyframeFilmstripInput): KeyframeTile[] {
  if (!input || !Array.isArray(input.cards)) return [];
  const includeAutoDistill = input.includeAutoDistill !== false;
  const speech = normalizeSpeechSegments(input.segments);
  const cards = input.cards
    .filter((card): card is FilmstripCard => Boolean(card) && isVisualCard(card))
    .filter((card) => includeAutoDistill || trackFor(card) === 'manual')
    .slice()
    .sort(compareCardsChronologically);

  return cards.map((card) => {
    const cardId = String(card.id);
    const anchorSeconds = finiteAnchor(card);
    const anchorLabel = formatAnchor(anchorSeconds);
    const track = trackFor(card);
    const emphasized = track === 'manual';
    const captureSource = typeof card.captureSource === 'string' ? card.captureSource.trim() : '';
    const baseLabel = track === 'manual' ? '手动截图' : '自动蒸馏';
    const sourceLabel = captureSource ? `${baseLabel} · ${captureSource}` : baseLabel;
    return {
      cardId,
      anchorSeconds,
      anchorLabel,
      track,
      emphasized,
      sourceLabel,
      imageRelPath: card.image.trim(),
      nearbySpeechPreview: nearbySpeechPreview(anchorSeconds, speech),
      citationMarkdown: `![${anchorLabel} 截图](studydesk-card:${cardId})`
    };
  });
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

/**
 * Lays tiles out in deterministic row-major contact sheets (zero gutter,
 * top-left origin) paginated at `maxTilesPerSheet`. The returned plan always
 * stamps `inspectionLevel: 'tile_navigation_only'` and the honesty advisory:
 * thumbnails are for navigation only; formulas, code and small text must be
 * verified against the original image or a cropped region.
 */
export function planContactSheet(
  tiles: readonly KeyframeTile[],
  opts: ContactSheetOptions = {}
): ContactSheetPlan {
  const requestedColumns = positiveInt(opts.columns, DEFAULT_CONTACT_SHEET_COLUMNS);
  const maxTilesPerSheet = positiveInt(opts.maxTilesPerSheet, DEFAULT_CONTACT_SHEET_MAX_TILES);
  const tileWidth = positiveInt(opts.tileWidth, DEFAULT_CONTACT_SHEET_TILE_WIDTH);
  const tileHeight = positiveInt(opts.tileHeight, DEFAULT_CONTACT_SHEET_TILE_HEIGHT);
  const cols = Math.min(requestedColumns, maxTilesPerSheet);
  const list = Array.isArray(tiles) ? tiles : [];
  const sheets: ContactSheet[] = [];

  for (
    let offset = 0, sheetIndex = 0;
    offset < list.length;
    offset += maxTilesPerSheet, sheetIndex += 1
  ) {
    const chunk = list.slice(offset, offset + maxTilesPerSheet);
    const rows = Math.ceil(chunk.length / cols);
    const sheetTiles: ContactSheetTile[] = chunk.map((tile, index) => {
      const column = index % cols;
      const row = Math.floor(index / cols);
      return {
        cardId: tile.cardId,
        x: column * tileWidth,
        y: row * tileHeight,
        width: tileWidth,
        height: tileHeight,
        anchorLabel: tile.anchorLabel
      };
    });
    sheets.push({
      sheetIndex,
      cols,
      rows,
      width: cols * tileWidth,
      height: rows * tileHeight,
      tiles: sheetTiles
    });
  }

  return {
    inspectionLevel: CONTACT_SHEET_INSPECTION_LEVEL,
    advisory: CONTACT_SHEET_ADVISORY,
    sheets
  };
}
