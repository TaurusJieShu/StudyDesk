export interface TimedTextUnit {
  /** Seconds from the start of the captured audio window. */
  start: number;
  end: number;
  text: string;
  /** Marks the end of an ASR phrase segment (used when timestamps have no silence gaps). */
  boundaryAfter?: boolean;
}

export type CaptionSource = 'human' | 'auto-asr' | 'translated' | 'local-whisper' | 'unknown';

export type TranscriptPrecision = 'exact' | 'estimated';

export interface TranscriptSegment {
  /** Whole seconds from the start of the captured audio window. */
  time: number;
  text: string;
  /** Stable immutable segment identifier (for VPM evidence/issue references). */
  segmentId?: string;
  /** Marks segments whose timestamp was estimated (e.g. uniform distribution without word timings). */
  timeEstimated?: boolean;
  /** Exact end time in seconds, preserved when the source provides a real cue end. */
  to?: number;
  /** Provenance of the transcript line when known. */
  source?: CaptionSource;
  /** Whether `to` is a real cue end (`exact`) or an estimate (`estimated`). */
  precision?: TranscriptPrecision;
  /** Local zero-egress fallback engine used when a remote chunk failed deterministically (Issue #34). */
  fallback_engine?: 'local-whisper' | 'macos-speech';
}

export interface CaptionCue {
  from: number;
  text: string;
  /** Optional cue end time in seconds (sub-second precision preserved). */
  to?: number;
  source?: CaptionSource;
  precision?: TranscriptPrecision;
}

export interface CaptionQuoteOptions {
  /** Append a hidden `<!-- studydesk-quote: ... -->` provenance comment (default false). */
  includeSourceComment?: boolean;
  /** Alias for `includeSourceComment`. */
  includeSource?: boolean;
  /** Optional provenance label (pack id, lesson, caption provider) recorded in the comment. */
  sourceLabel?: string;
  /** Maximum number of cues to quote (1–3, default 3). */
  maxCues?: number;
}

export const PAUSE_SPLIT_SECONDS = 0.35;
export const MAX_SEGMENT_CHARS = 80;
export const MIN_PHRASE_CHARS = 6;
export const SOFT_BREAK_MIN_CHARS = 12;

const SENTENCE_FINAL = '。！？!?';
const CLOSERS = '”」』）)]';
const SOFT_BREAK = '，,、；;：:';
const LINE_SOFT_BREAK = '，,；;：:';

function isAsciiWordChar(char: string): boolean {
  return /[A-Za-z0-9]/.test(char);
}

function joinPieces(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  const last = left[left.length - 1] ?? '';
  const first = right[0] ?? '';
  if (isAsciiWordChar(last) && isAsciiWordChar(first)) return `${left} ${right}`;
  return `${left}${right}`;
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function endsSentence(text: string): boolean {
  let index = text.length - 1;
  while (index >= 0 && CLOSERS.includes(text[index] ?? '')) index -= 1;
  return index >= 0 && SENTENCE_FINAL.includes(text[index] ?? '');
}

function endsSoftBreak(text: string): boolean {
  const last = text.trimEnd().slice(-1);
  return LINE_SOFT_BREAK.includes(last);
}

/**
 * If the accumulated line grew past MAX_SEGMENT_CHARS, cut it at the last
 * comma/semicolon, interpolating the timestamp for the remaining tail.
 */
function splitOverflowLine(
  current: TimedTextUnit
): { head: TranscriptSegment; tail: TimedTextUnit | null } | null {
  if (current.text.length < MAX_SEGMENT_CHARS) return null;
  const text = current.text;
  let cut = -1;
  for (let index = Math.min(text.length - 1, MAX_SEGMENT_CHARS - 1); index > 12; index -= 1) {
    if (SOFT_BREAK.includes(text[index] ?? '')) {
      cut = index + 1;
      break;
    }
  }
  if (cut < 0) cut = MAX_SEGMENT_CHARS;
  const headText = text.slice(0, cut).trim();
  const tailText = text.slice(cut).trim();
  if (!headText) return null;
  const total = Math.max(1, text.length);
  const span = Math.max(0, current.end - current.start);
  const tailStart = current.start + (span * cut) / total;
  return {
    head: { time: Math.floor(current.start), text: headText },
    tail: tailText
      ? { start: tailStart, end: current.end, text: tailText, boundaryAfter: current.boundaryAfter }
      : null
  };
}

/**
 * Splits one ASR unit that may contain several sentences ("A。B？") into
 * sub-units, interpolating timestamps by character position. This keeps the
 * original text untouched while making punctuation-based line breaks possible
 * for engines that only return coarse segment timestamps.
 */
function splitBySentencePunctuation(unit: TimedTextUnit): TimedTextUnit[] {
  const text = unit.text;
  if (!SENTENCE_FINAL.split('').some((mark) => text.includes(mark))) return [unit];
  const pieces: TimedTextUnit[] = [];
  const span = Math.max(0, unit.end - unit.start);
  const total = Math.max(1, text.length);
  let cursor = 0;
  const pushPiece = (from: number, to: number): void => {
    const piece = text.slice(from, to);
    const trimmed = cleanText(piece);
    if (!trimmed) return;
    const start = unit.start + (span * from) / total;
    const end = unit.start + (span * to) / total;
    pieces.push({ start, end: Math.max(start, end), text: trimmed });
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (!SENTENCE_FINAL.includes(char)) continue;
    let end = index + 1;
    while (end < text.length && CLOSERS.includes(text[end] ?? '')) end += 1;
    pushPiece(cursor, end);
    cursor = end;
    index = end - 1;
  }
  if (cursor < text.length) pushPiece(cursor, text.length);
  return pieces.length > 0 ? pieces : [unit];
}

function splitLongPiece(piece: TimedTextUnit): TimedTextUnit[] {
  const text = piece.text;
  if (text.length < MAX_SEGMENT_CHARS) return [piece];
  const pieces: TimedTextUnit[] = [];
  const span = Math.max(0, piece.end - piece.start);
  const total = Math.max(1, text.length);
  let cursor = 0;
  while (text.length - cursor >= MAX_SEGMENT_CHARS) {
    const windowEnd = Math.min(text.length, cursor + MAX_SEGMENT_CHARS);
    let cut = -1;
    for (let index = windowEnd - 1; index > cursor + 12; index -= 1) {
      if (SOFT_BREAK.includes(text[index] ?? '')) {
        cut = index + 1;
        break;
      }
    }
    if (cut < 0) cut = windowEnd;
    const chunk = cleanText(text.slice(cursor, cut));
    if (chunk) {
      const start = piece.start + (span * cursor) / total;
      const end = piece.start + (span * cut) / total;
      pieces.push({ start, end: Math.max(start, end), text: chunk });
    }
    cursor = cut;
  }
  if (cursor < text.length) {
    const tail = cleanText(text.slice(cursor));
    if (tail) {
      const start = piece.start + (span * cursor) / total;
      pieces.push({ start, end: piece.end, text: tail });
    }
  }
  return pieces;
}

/**
 * Groups timed ASR units (characters, tokens or segments) into readable lines:
 *  - a silence longer than `pauseSeconds` between two units starts a new line
 *  - sentence-final punctuation also closes the current line
 *  - very long lines are split at the last soft punctuation
 * The returned text is never rewritten; it is only re-chunked.
 */
export function segmentTranscript(
  units: TimedTextUnit[],
  pauseSeconds = PAUSE_SPLIT_SECONDS
): TranscriptSegment[] {
  const expanded: TimedTextUnit[] = [];
  for (const unit of units) {
    const cleaned = cleanText(unit.text);
    if (!cleaned) continue;
    const start = Number.isFinite(unit.start) ? Math.max(0, unit.start) : 0;
    const end = Number.isFinite(unit.end) ? Math.max(start, unit.end) : start;
    const sentences = splitBySentencePunctuation({ start, end, text: cleaned });
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
      const sentence = sentences[sentenceIndex];
      if (!sentence) continue;
      const pieces = splitLongPiece(sentence);
      for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex += 1) {
        const piece = pieces[pieceIndex];
        if (!piece) continue;
        expanded.push({
          ...piece,
          boundaryAfter:
            unit.boundaryAfter === true &&
            sentenceIndex === sentences.length - 1 &&
            pieceIndex === pieces.length - 1
        });
      }
    }
  }
  expanded.sort((a, b) => a.start - b.start || a.end - b.end);

  const segments: TranscriptSegment[] = [];
  let current: TimedTextUnit | null = null;
  const flush = (): void => {
    if (!current) return;
    const text = cleanText(current.text);
    if (text) segments.push({ time: Math.floor(current.start), text });
    current = null;
  };

  for (const unit of expanded) {
    if (current && unit.start - current.end > pauseSeconds) {
      flush();
    }
    if (!current) {
      current = { ...unit };
    } else {
      current.text = joinPieces(current.text, unit.text);
      current.end = Math.max(current.end, unit.end);
    }
    if (
      endsSentence(current.text) ||
      (unit.boundaryAfter === true && current.text.length >= MIN_PHRASE_CHARS) ||
      (endsSoftBreak(current.text) && current.text.length >= SOFT_BREAK_MIN_CHARS)
    ) {
      flush();
      continue;
    }
    if (current.text.length >= MAX_SEGMENT_CHARS) {
      const overflow = splitOverflowLine(current);
      if (overflow) {
        segments.push(overflow.head);
        current = overflow.tail;
      }
    }
  }
  flush();
  return segments;
}

const CAPTION_SOURCES: ReadonlySet<string> = new Set<CaptionSource>([
  'human',
  'auto-asr',
  'translated',
  'local-whisper',
  'unknown'
]);

/**
 * Captions (e.g. from the Chrome extension path) already carry human/subtitle
 * punctuation and line breaks, so they win over ASR segmentation when present.
 */
export function cuesToTranscriptSegments(cues: CaptionCue[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  for (const cue of cues) {
    const text = cleanText(cue.text);
    if (!text) continue;
    const start = Number.isFinite(cue.from) ? Math.max(0, cue.from) : 0;
    const time = Math.floor(start);
    const rawTo = typeof cue.to === 'number' ? cue.to : Number.NaN;
    const hasExactEnd = Number.isFinite(rawTo) && rawTo > start;
    const hasExtendedMeta =
      cue.to !== undefined || cue.source !== undefined || cue.precision !== undefined;
    const segment: TranscriptSegment = { time, text };
    if (hasExactEnd) {
      segment.to = rawTo;
      segment.precision = cue.precision === 'estimated' ? 'estimated' : 'exact';
    } else if (hasExtendedMeta) {
      segment.precision = 'estimated';
    } else {
      // Keep legacy `{ time, text }` deep equality while exposing the default
      // precision through normal property access.
      Object.defineProperty(segment, 'precision', {
        value: 'estimated',
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
    if (cue.source !== undefined) {
      segment.source =
        typeof cue.source === 'string' && CAPTION_SOURCES.has(cue.source)
          ? (cue.source as CaptionSource)
          : 'unknown';
    }
    segments.push(segment);
  }
  return segments;
}

const MAX_QUOTE_CUES = 3;
const QUOTE_ESTIMATE_MIN_SECONDS = 1.5;
const QUOTE_ESTIMATE_MAX_SECONDS = 8;
const QUOTE_CHARS_PER_SECOND = 5;

export function formatClockSeconds(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function estimateCueDuration(text: string): number {
  return Math.max(
    QUOTE_ESTIMATE_MIN_SECONDS,
    Math.min(QUOTE_ESTIMATE_MAX_SECONDS, text.length / QUOTE_CHARS_PER_SECOND)
  );
}

function sanitizeQuoteCommentText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/--+/g, (match) => match.split('').join(' '))
    .trim();
}

function quoteSourceSummary(cues: ReadonlyArray<CaptionCue>): string {
  const sources = new Set<string>();
  for (const cue of cues) {
    if (typeof cue.source === 'string' && CAPTION_SOURCES.has(cue.source)) sources.add(cue.source);
    else sources.add('unknown');
  }
  if (sources.size === 0) return 'unknown';
  if (sources.size === 1) return Array.from(sources)[0] ?? 'unknown';
  return 'mixed';
}

/**
 * Format 1–3 selected caption cues as an Obsidian-ready blockquote:
 * `> [01:24–01:31] 原话内容`. Cues without a real `to` fall back to the next
 * cue start or a bounded reading-speed estimate; the visible text is untouched.
 */
export function formatCaptionQuoteMarkdown(
  cues: ReadonlyArray<CaptionCue>,
  options: CaptionQuoteOptions = {}
): string {
  const maxCuesRaw =
    typeof options.maxCues === 'number' ? Math.trunc(options.maxCues) : MAX_QUOTE_CUES;
  const maxCues = Math.min(MAX_QUOTE_CUES, Math.max(1, maxCuesRaw || MAX_QUOTE_CUES));
  const selected: CaptionCue[] = [];
  for (const cue of cues) {
    const text = cleanText(cue.text);
    if (!text) continue;
    selected.push({ ...cue, text });
    if (selected.length >= maxCues) break;
  }
  if (selected.length === 0) return '';
  const includeComment = options.includeSourceComment ?? options.includeSource ?? false;
  const starts = selected.map((cue) => (Number.isFinite(cue.from) ? Math.max(0, cue.from) : 0));
  const ends: number[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    const cue = selected[index];
    const start = starts[index];
    if (!cue || start === undefined) continue;
    const rawTo = typeof cue.to === 'number' ? cue.to : Number.NaN;
    if (Number.isFinite(rawTo) && rawTo > start) {
      ends.push(rawTo);
      continue;
    }
    const nextStart = index + 1 < selected.length ? starts[index + 1] : undefined;
    if (nextStart !== undefined && nextStart > start) {
      ends.push(nextStart);
      continue;
    }
    ends.push(start + estimateCueDuration(cue.text));
  }
  const lines = selected.map((cue, index) => {
    const start = starts[index] ?? 0;
    const end = ends[index] ?? start + estimateCueDuration(cue.text);
    return `> [${formatClockSeconds(start)}–${formatClockSeconds(end)}] ${cue.text}`;
  });
  const blockquote = lines.join('\n');
  if (!includeComment) return blockquote;
  const allExact = selected.every((cue, index) => {
    const start = starts[index] ?? 0;
    return typeof cue.to === 'number' && Number.isFinite(cue.to) && cue.to > start;
  });
  const firstStart = starts[0] ?? 0;
  const lastEnd = ends[ends.length - 1] ?? firstStart;
  const label =
    typeof options.sourceLabel === 'string' && options.sourceLabel.trim()
      ? `; label=${sanitizeQuoteCommentText(options.sourceLabel)}`
      : '';
  const comment =
    `<!-- studydesk-quote: source=${quoteSourceSummary(selected)}; ` +
    `precision=${allExact ? 'exact' : 'estimated'}; cues=${selected.length}; ` +
    `range=${firstStart.toFixed(3)}-${lastEnd.toFixed(3)}s${label} -->`;
  return `${blockquote}\n${comment}`;
}

export function transcriptPlainText(segments: TranscriptSegment[]): string {
  return segments
    .map((segment) => cleanText(segment.text))
    .filter(Boolean)
    .join(' ');
}
