import crypto from 'node:crypto';

/** A real sampled visual frame (audio-only companion cards never enter here). */
export interface AlignmentFrame {
  cardId: string;
  sampledT: number;
  imageSha256: string;
}

/** One speech segment on the lesson timeline (seconds). */
export interface AlignmentSegment {
  index: number;
  segmentId: string;
  start: number;
  end: number;
  text: string;
}

/** Pure input shared by the timeline alignment and visual outline builders. */
export interface AlignmentPack {
  pack: string;
  durationS: number | null;
  frames: readonly AlignmentFrame[];
  segments: readonly AlignmentSegment[];
}

export interface NearestFrameSelection<T extends { cardId: string; sampledT: number }> {
  frame: T;
  candidateCardIds: string[];
  ties: string[];
  deltaS: number;
}

export interface TimelineAlignmentItem {
  index: number;
  segment_id: string;
  start: number;
  end: number;
  text: string;
  midpoint_s: number;
  matched: boolean;
  card_id: string | null;
  sampled_t: number | null;
  delta_s: number | null;
  candidate_card_ids: string[];
  ties: string[];
}

export interface TimelineAlignment {
  pack: string;
  frame_set_id: string;
  duration_s: number | null;
  frame_count: number;
  segment_count: number;
  matched_count: number;
  unmatched_count: number;
  items: TimelineAlignmentItem[];
  note: string;
}

export interface VisualOutlineSegment {
  index: number;
  segment_id: string;
  start: number;
  end: number;
  text: string;
  midpoint_s: number;
  midpoint_delta_s: number;
  crosses_boundary: boolean;
}

export interface VisualOutlineSpan {
  card_id: string;
  sampled_t: number;
  span_start_s: number;
  /** `next_sampled_t` for non-last frames; duration_s or null (open-ended) for the last. */
  span_end_s: number | null;
  speech_count: number;
  crosses_boundary_count: number;
  speech_seconds: number;
  segments: VisualOutlineSegment[];
}

export type UnframedSpeechReason =
  'no_frames' | 'before_first_frame' | 'after_duration' | 'outside_frame_spans';

export interface UnframedSpeechItem {
  index: number;
  segment_id: string;
  start: number;
  end: number;
  text: string;
  midpoint_s: number;
  reason: UnframedSpeechReason;
}

export interface VisualOutline {
  pack: string;
  frame_set_id: string;
  duration_s: number | null;
  frame_count: number;
  framed_segment_count: number;
  unframed_count: number;
  spans: VisualOutlineSpan[];
  unframed_speech: UnframedSpeechItem[];
  note: string;
}

/** Length (hex chars) of the deterministic `frame_set_id` prefix. */
export const FRAME_SET_ID_HEX_LENGTH = 16;

const BOUNDARY_EPSILON = 1e-9;

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function formatSampledT(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : String(value);
}

function finiteOr(value: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function segmentMidpoint(segment: AlignmentSegment): number {
  const start = finiteOr(segment.start, 0);
  const rawEnd = finiteOr(segment.end, start);
  const end = rawEnd < start ? start : rawEnd;
  return round3((start + end) / 2);
}

function segmentDuration(segment: AlignmentSegment): number {
  const start = finiteOr(segment.start, 0);
  const end = finiteOr(segment.end, start);
  return Math.max(0, round3(end - start));
}

/**
 * Deterministic SHA-256 prefix over the ordered `(cardId, sampledT, imageSha256)`
 * tuple of every sampled frame. Re-sampling, deleting, reordering or replacing a
 * frame image immediately changes the id, so callers can detect a stale
 * alignment / outline instead of silently reusing it.
 */
export function computeFrameSetId(frames: readonly AlignmentFrame[]): string {
  const canonical = frames
    .map(
      (frame) => `${frame.cardId}\u001f${formatSampledT(frame.sampledT)}\u001f${frame.imageSha256}`
    )
    .join('\u001e');
  return crypto
    .createHash('sha256')
    .update(canonical, 'utf8')
    .digest('hex')
    .slice(0, FRAME_SET_ID_HEX_LENGTH);
}

/**
 * Nearest sampled frame with the exact tie-breaking rules used by
 * `get_frame_at`: smallest absolute `|sampledT - t|`, ties sorted by
 * `cardId.localeCompare`, first candidate wins, all tied card ids reported.
 */
export function selectNearestFrame<T extends { cardId: string; sampledT: number }>(
  frames: readonly T[],
  t: number
): NearestFrameSelection<T> | null {
  if (frames.length === 0) return null;
  const target = finiteOr(t, 0);
  let minDelta = Number.POSITIVE_INFINITY;
  for (const frame of frames) {
    const delta = Math.abs(frame.sampledT - target);
    if (delta < minDelta) minDelta = delta;
  }
  const candidates = frames
    .filter((frame) => Math.abs(Math.abs(frame.sampledT - target) - minDelta) <= 1e-6)
    .sort((a, b) => a.cardId.localeCompare(b.cardId));
  const frame = candidates[0]!;
  const candidateCardIds = candidates.map((entry) => entry.cardId);
  return {
    frame,
    candidateCardIds,
    ties: candidateCardIds.length > 1 ? candidateCardIds : [],
    deltaS: round3(Math.abs(frame.sampledT - target))
  };
}

/**
 * speech -> nearby real sampled frame. Each speech segment is matched by its
 * midpoint `(start + end) / 2`; `delta_s` is the distance from that midpoint
 * to the frame's `sampled_t`. Honest when the pack has no sampled frames:
 * `matched=false` with null frame fields instead of pretending a visual anchor.
 */
export function buildTimelineAlignment(pack: AlignmentPack): TimelineAlignment {
  const frames = [...pack.frames];
  const items: TimelineAlignmentItem[] = pack.segments.map((segment) => {
    const midpoint = segmentMidpoint(segment);
    const selection = selectNearestFrame(frames, midpoint);
    if (!selection) {
      return {
        index: segment.index,
        segment_id: segment.segmentId,
        start: segment.start,
        end: segment.end,
        text: segment.text,
        midpoint_s: midpoint,
        matched: false,
        card_id: null,
        sampled_t: null,
        delta_s: null,
        candidate_card_ids: [],
        ties: []
      };
    }
    return {
      index: segment.index,
      segment_id: segment.segmentId,
      start: segment.start,
      end: segment.end,
      text: segment.text,
      midpoint_s: midpoint,
      matched: true,
      card_id: selection.frame.cardId,
      sampled_t: round3(selection.frame.sampledT),
      delta_s: selection.deltaS,
      candidate_card_ids: selection.candidateCardIds,
      ties: selection.ties
    };
  });
  const matchedCount = items.filter((item) => item.matched).length;
  return {
    pack: pack.pack,
    frame_set_id: computeFrameSetId(frames),
    duration_s: pack.durationS,
    frame_count: frames.length,
    segment_count: items.length,
    matched_count: matchedCount,
    unmatched_count: items.length - matchedCount,
    items,
    note: 'timeline 是 speech→最近采样帧的预对齐：按每句区间中点 (start+end)/2 匹配，delta_s=|中点−sampled_t|。帧是用户/蒸馏采样点而非连续视频帧，不能当作逐句精确音画同步。'
  };
}

/**
 * frame span `[sampled_t, next_sampled_t)` -> midpoint-attributed speech.
 * `crosses_boundary=true` means the speech segment straddles a sampled-frame
 * boundary (part of the sentence belongs to the neighbouring frame).
 * `unframed_speech` lists speech that no frame span can own (e.g. before the
 * first sampled frame, or a pack with zero sampled frames).
 */
export function buildVisualOutline(pack: AlignmentPack): VisualOutline {
  const frames = [...pack.frames].sort(
    (a, b) => a.sampledT - b.sampledT || a.cardId.localeCompare(b.cardId)
  );
  const duration = pack.durationS;
  const spans: VisualOutlineSpan[] = frames.map((frame, index) => {
    const start = round3(frame.sampledT);
    const next = frames[index + 1]?.sampledT;
    let end: number | null;
    if (typeof next === 'number' && Number.isFinite(next)) {
      end = round3(next);
    } else if (typeof duration === 'number' && Number.isFinite(duration) && duration > start) {
      end = round3(duration);
    } else {
      end = null;
    }
    return {
      card_id: frame.cardId,
      sampled_t: start,
      span_start_s: start,
      span_end_s: end,
      speech_count: 0,
      crosses_boundary_count: 0,
      speech_seconds: 0,
      segments: []
    };
  });
  const boundaries = frames.slice(1).map((frame) => round3(frame.sampledT));
  const lastSpan = spans[spans.length - 1];
  const unframed: UnframedSpeechItem[] = [];
  let framedCount = 0;

  for (const segment of pack.segments) {
    const midpoint = segmentMidpoint(segment);
    const spanIndex = spans.findIndex(
      (span) =>
        midpoint >= span.span_start_s && (span.span_end_s === null || midpoint < span.span_end_s)
    );
    if (spanIndex < 0) {
      let reason: UnframedSpeechReason = 'outside_frame_spans';
      if (spans.length === 0) {
        reason = 'no_frames';
      } else if (midpoint < spans[0]!.span_start_s) {
        reason = 'before_first_frame';
      } else if (lastSpan && lastSpan.span_end_s !== null && midpoint >= lastSpan.span_end_s) {
        reason = 'after_duration';
      }
      unframed.push({
        index: segment.index,
        segment_id: segment.segmentId,
        start: segment.start,
        end: segment.end,
        text: segment.text,
        midpoint_s: midpoint,
        reason
      });
      continue;
    }
    const span = spans[spanIndex]!;
    const crossesBoundary = boundaries.some(
      (boundary) =>
        segment.start < boundary - BOUNDARY_EPSILON && segment.end > boundary + BOUNDARY_EPSILON
    );
    span.segments.push({
      index: segment.index,
      segment_id: segment.segmentId,
      start: segment.start,
      end: segment.end,
      text: segment.text,
      midpoint_s: midpoint,
      midpoint_delta_s: round3(Math.abs(midpoint - span.sampled_t)),
      crosses_boundary: crossesBoundary
    });
    span.speech_count += 1;
    if (crossesBoundary) span.crosses_boundary_count += 1;
    span.speech_seconds = round3(span.speech_seconds + segmentDuration(segment));
    framedCount += 1;
  }

  return {
    pack: pack.pack,
    frame_set_id: computeFrameSetId(pack.frames),
    duration_s: duration,
    frame_count: frames.length,
    framed_segment_count: framedCount,
    unframed_count: unframed.length,
    spans,
    unframed_speech: unframed,
    note: 'visual_outline 把每个采样帧映射到区间 [sampled_t, next_sampled_t)（末帧到 duration_s 或时间轴结束），口述按区间中点归属；crosses_boundary=true 表示该句跨越采样帧边界；unframed_speech 是无法归属到任何采样帧的口述（如首帧之前）。这是预对齐参考，不是逐句精确音画同步。'
  };
}
