import { buildAnchorUrl, formatAnchor } from './time';
import { transcriptPlainText, type TranscriptSegment } from '../transcript/segment';

export type CardSource = 'webview' | 'extension';

/**
 * Dual-track separation:
 * - `manual`: Foreground user captures (manual `S` crop, Chrome extension manual capture).
 * - `distill`: Background auto-distill frames & rolling audio companion cards (hidden from foreground notes).
 */
export type CardTrack = 'manual' | 'distill';

export interface CardRecord {
  id: string;
  day: string;
  created: string;
  source: CardSource;
  track?: CardTrack;
  course: string;
  courseUrl: string;
  anchor: string;
  anchorSeconds: number;
  image: string;
  audio: string | null;
  captions: string[];
  /** 老师原话（证据层）：按语音停顿分行，原文不改写。 */
  transcript: TranscriptSegment[];
  width: number;
  height: number;
  note: string;
  /** True when soft-archived so drafts citing `studydesk-card:<id>` keep working (D13). */
  archived?: boolean;
  /** True when this record is an audio-only companion chunk without a real visual frame (A02). */
  audioOnly?: boolean;
  /** True when a real screenshot/frame image exists for this card. */
  hasImage?: boolean;
  /** Capture provenance (`manual-crop`, `video-canvas`, `video-rect`, `viewport`, `extension-auto`, `pdf-excerpt`, etc.). */
  captureSource?: string;
  /** Asynchronous transcription status for user-visible retry/diagnostics (A01/A05/A15). */
  transcriptStatus?: 'ok' | 'pending' | 'failed';
  transcriptError?: string | null;
  /** Owning distill task ID for task-scoped audio retry isolation (N02). */
  taskId?: string | null;
  /** Persistent idempotency key from Chrome extension/receiver captures (M08). */
  operationId?: string | null;
  /** Explicit coordinate frame for `transcript[i].time` to prevent double-offset (R4/M14). */
  transcriptTimeBase?: 'window_relative' | 'course_absolute';
}

export interface NewCardInput {
  id: string;
  day: string;
  created: string;
  source?: CardSource;
  track?: CardTrack;
  course: string;
  courseUrl: string;
  anchorSeconds: number;
  image: string;
  audio?: string | null;
  captions?: string[];
  transcript?: TranscriptSegment[];
  note?: string;
  width: number;
  height: number;
  archived?: boolean;
  audioOnly?: boolean;
  hasImage?: boolean;
  captureSource?: string;
  transcriptStatus?: 'ok' | 'pending' | 'failed';
  transcriptError?: string | null;
  taskId?: string | null;
  operationId?: string | null;
  transcriptTimeBase?: 'window_relative' | 'course_absolute';
}

export const TRANSCRIPT_PREFIX = '老师原话：';
export const CAPTIONS_PREFIX = '字幕：';
export const NIGHTLY_INDEX_KIND = 'nightly';
export const CARD_KIND = 'card';

export function createCardRecord(input: NewCardInput): CardRecord {
  return {
    id: input.id,
    day: input.day,
    created: input.created,
    source: input.source ?? 'webview',
    track: input.track ?? 'manual',
    course: input.course,
    courseUrl: input.courseUrl,
    anchor: formatAnchor(input.anchorSeconds),
    anchorSeconds: Math.max(0, Math.floor(input.anchorSeconds)),
    image: input.image,
    audio: input.audio ?? null,
    captions: input.captions ? [...input.captions] : [],
    transcript: input.transcript ? input.transcript.map((segment) => ({ ...segment })) : [],
    width: input.width,
    height: input.height,
    note: input.note ?? '',
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
    ...(input.audioOnly !== undefined ? { audioOnly: input.audioOnly } : {}),
    ...(input.hasImage !== undefined ? { hasImage: input.hasImage } : {}),
    ...(input.captureSource !== undefined ? { captureSource: input.captureSource } : {}),
    ...(input.transcriptStatus !== undefined ? { transcriptStatus: input.transcriptStatus } : {}),
    ...(input.transcriptError !== undefined ? { transcriptError: input.transcriptError } : {}),
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
    ...(input.transcriptTimeBase !== undefined
      ? { transcriptTimeBase: input.transcriptTimeBase }
      : {})
  };
}

export function relativeImagePath(day: string, id: string, extension = 'png'): string {
  return `../../assets/${day}/${id}.${extension}`;
}

export function relativeAudioPath(day: string, id: string, extension = 'wav'): string {
  return `../../audio/${day}/${id}.${extension}`;
}

export function nightlyIndexPath(day: string): string {
  return `${day}.md`;
}

export function cardVaultRelativePath(day: string, id: string): string {
  return `cards/${day}/${id}.md`;
}

function yamlScalarString(value: string): string {
  return JSON.stringify(value);
}

function oneLine(value: string): string {
  return value.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export function serializeCardMarkdown(card: CardRecord): string {
  const anchorUrl = buildAnchorUrl(card.courseUrl, card.anchorSeconds);
  const frontmatter = [
    '---',
    `studydesk: ${CARD_KIND}`,
    `id: ${yamlScalarString(card.id)}`,
    `day: ${yamlScalarString(card.day)}`,
    `created: ${yamlScalarString(card.created)}`,
    `source: ${yamlScalarString(card.source)}`,
    `track: ${yamlScalarString(card.track ?? 'manual')}`,
    `course: ${yamlScalarString(card.course)}`,
    `course_url: ${yamlScalarString(card.courseUrl)}`,
    `anchor: ${yamlScalarString(card.anchor)}`,
    `anchor_seconds: ${card.anchorSeconds}`,
    `width: ${card.width}`,
    `height: ${card.height}`,
    `image: ${yamlScalarString(card.image)}`,
    `audio: ${card.audio ? yamlScalarString(card.audio) : 'null'}`,
    '---'
  ];

  const body: string[] = [
    `![${card.anchor} 课程截图](${card.image})`,
    '',
    `[${card.anchor}](${anchorUrl}) · [课程页](${card.courseUrl})`
  ];

  const note = card.note.trim();
  if (note) {
    body.push('', note);
  }

  if (card.transcript.length > 0) {
    body.push('', `> ${TRANSCRIPT_PREFIX}`);
    for (const segment of card.transcript) {
      body.push(`> [${formatAnchor(segment.time)}] ${oneLine(segment.text)}`);
    }
  }

  if (card.captions.length > 0) {
    body.push('', `> ${CAPTIONS_PREFIX}`);
    for (const caption of card.captions) {
      body.push(`> - ${oneLine(caption)}`);
    }
  }

  return `${frontmatter.join('\n')}\n\n${body.join('\n')}\n`;
}

type FrontmatterValue = string | number | boolean | null;

function parseScalar(raw: string): FrontmatterValue {
  const value = raw.trim();
  if (value === '' || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function parseFrontmatter(block: string): Record<string, FrontmatterValue> {
  const data: Record<string, FrontmatterValue> = {};
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const raw = match[2];
    if (key === undefined || raw === undefined) continue;
    data[key] = parseScalar(raw);
  }
  return data;
}

function asString(value: FrontmatterValue | undefined, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function asNumber(value: FrontmatterValue | undefined, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return fallback;
}

function parseTimedLine(quoted: string): TranscriptSegment | null {
  const match = /^\[(\d+):(\d{2})\]\s*(.*)$/.exec(quoted);
  if (!match) return null;
  const text = (match[3] ?? '').trim();
  if (!text) return null;
  return { time: Number(match[1]) * 60 + Number(match[2]), text };
}

export function parseCardMarkdown(markdown: string): CardRecord | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) return null;
  const meta = parseFrontmatter(match[1] ?? '');
  if (meta.studydesk !== CARD_KIND) return null;

  const id = asString(meta.id);
  const day = asString(meta.day);
  const image = asString(meta.image);
  if (!id || !day || !image) return null;

  const body = markdown.slice(match[0].length);
  const lines = body.split(/\r?\n/);
  const anchorLineIndex = lines.findIndex((line) => /^\[[^\]]+\]\(.+\)/.test(line.trim()));

  let note = '';
  const transcript: TranscriptSegment[] = [];
  const captions: string[] = [];
  if (anchorLineIndex >= 0) {
    const afterAnchor = lines.slice(anchorLineIndex + 1);
    const noteLines: string[] = [];
    let seenQuote = false;
    let quoteMode: 'transcript' | 'captions' | null = null;
    for (const line of afterAnchor) {
      const trimmed = line.trim();
      if (trimmed.startsWith('>')) {
        seenQuote = true;
        const quoted = trimmed.replace(/^>\s?/, '');
        if (quoted.startsWith(TRANSCRIPT_PREFIX)) {
          quoteMode = 'transcript';
          const legacy = quoted.slice(TRANSCRIPT_PREFIX.length).trim();
          if (legacy) transcript.push({ time: 0, text: legacy });
          continue;
        }
        if (quoted.startsWith(CAPTIONS_PREFIX)) {
          quoteMode = 'captions';
          continue;
        }
        if (quoteMode === 'captions') {
          const item = /^-\s*(.+)$/.exec(quoted);
          if (item?.[1]) captions.push(item[1].trim());
          continue;
        }
        if (quoteMode === 'transcript') {
          const timed = parseTimedLine(quoted);
          if (timed) {
            transcript.push(timed);
          } else if (quoted.trim()) {
            const previous = transcript[transcript.length - 1];
            if (previous) {
              previous.text = `${previous.text} ${quoted.trim()}`.trim();
            } else {
              transcript.push({ time: 0, text: quoted.trim() });
            }
          }
        }
        continue;
      }
      if (!seenQuote) {
        noteLines.push(line);
      }
    }
    note = noteLines.join('\n').trim();
  }

  const audioRaw = meta.audio;
  const audio = typeof audioRaw === 'string' && audioRaw.trim() ? audioRaw : null;
  const anchorSeconds = asNumber(meta.anchor_seconds, 0);

  return {
    id,
    day,
    created: asString(meta.created),
    source: meta.source === 'extension' ? 'extension' : 'webview',
    track: meta.track === 'distill' ? 'distill' : 'manual',
    course: asString(meta.course),
    courseUrl: asString(meta.course_url || meta.courseUrl),
    anchor: asString(meta.anchor) || formatAnchor(anchorSeconds),
    anchorSeconds,
    image,
    audio,
    captions,
    transcript,
    width: asNumber(meta.width, 0),
    height: asNumber(meta.height, 0),
    note
  };
}

export function nightlyIndexMarkdown(day: string, cards: CardRecord[]): string {
  const lines = [
    '---',
    `studydesk: ${NIGHTLY_INDEX_KIND}`,
    `date: ${yamlScalarString(day)}`,
    `count: ${cards.length}`,
    '---',
    '',
    `# ${day} 速记`,
    ''
  ];
  for (const card of cards) {
    lines.push(`![[${cardVaultRelativePath(card.day, card.id)}]]`, '');
  }
  return lines.join('\n');
}

export function cardTranscriptText(card: CardRecord): string {
  return transcriptPlainText(card.transcript);
}
