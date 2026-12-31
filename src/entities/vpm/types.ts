import type { CardWithMeta } from '../store/studyStore';
import type { FrameFeedbackLabelKind } from '../../shared/frameFeedback';

/**
 * `local` only when every non-caption source is a locally running engine
 * (whisper.cpp / macOS Speech). Self-configured remote/API ASR is `remote`,
 * captions are `srt`, mixed sources are `mixed`.
 */
export type VpmAsrSource = 'local' | 'remote' | 'srt' | 'mixed' | 'other' | 'none';

export interface VpmAsrInfo {
  source: VpmAsrSource;
  ok: boolean;
  reason: string;
  engine: string | null;
  full_transcript: boolean;
  source_note: string;
}

export interface VpmFrameCoverage {
  mode: 'sampled';
  continuous: false;
  count: number;
  sampled_at: number[];
  note: string;
}

export interface VpmTranscriptWindow {
  card_id: string;
  start: number | null;
  end: number | null;
  duration_s: number | null;
  start_estimated: boolean;
  source: string | null;
  playback_rate?: number;
  normalized?: boolean;
  asr_normalized_to_1x?: boolean;
  audio_duration_s?: number;
  video_span_s?: number;
}

export interface VpmTranscriptCoverage {
  covered_ranges: Array<[number, number]>;
  missing_ranges: Array<[number, number]>;
  covered_seconds: number;
  full: boolean;
  duration_s: number | null;
  timebase: string;
  windows: VpmTranscriptWindow[];
  playback_rates?: Record<string, number>;
  has_speedup_chunks?: boolean;
  recorded_audio_s?: number;
  note: string;
}

export interface VpmScenesCoverage {
  kind: 'sampled_frames_not_semantic_chapters';
  count: number;
  note: string;
}

export interface VpmCoverage {
  frames: VpmFrameCoverage;
  transcript: VpmTranscriptCoverage;
  scenes: VpmScenesCoverage;
}

export interface PackManifest {
  pack: string;
  /** true 仅用于 `npm run demo:pack` 的独立演示 store；真实捕获不设置。 */
  demo?: boolean;
  video: string;
  video_url: string;
  video_note: string;
  duration_s: number | null;
  source_id: string;
  created: number;
  updated: number;
  state: 'partial' | 'ready';
  state_reason: string;
  counts: { scenes: number; segments: number; previews: number };
  asr: VpmAsrInfo;
  files: string[];
  coverage: VpmCoverage;
  limitations: string[];
  capture: {
    day: string;
    course: string;
    course_url: string;
    card_ids: string[];
  };
  capabilities: {
    prepare: false;
    continuous_frames: false;
    full_transcript: boolean;
    ocr: boolean;
    evidence: true;
    issues: true;
    review_bundle: true;
  };
  /** User's foreground Markdown note for this lesson (source of truth, higher priority than frames). */
  foreground_note?: {
    lesson_key: string;
    markdown: string;
    updated_at: string;
    chars: number;
  };
}

export interface VpmScene {
  user_frame_value?: 'useful' | 'unnecessary';
  index: number;
  t0: number;
  t1: number;
  mmss: string;
  preview: string;
  sampled_at: number;
  sampled: true;
  card_id: string;
  note: string;
  /** Where this frame came from: manual user capture vs background distill. */
  track?: 'manual' | 'distill';
  /** Actual capture provenance when the card recorded one. */
  capture_source?: string | null;
  frame_origin?: 'manual_crop' | 'auto_distill';
  /** Read-only feedback annotation (only attached when frameFeedbackEnabled is on). */
  frame_value?: 'useful' | 'unnecessary';
  label_kind?: FrameFeedbackLabelKind;
}

export interface VpmSegment {
  index: number;
  /** Legacy id (`<cardId>:<globalIndex>`); changes when earlier segments are inserted. */
  id: string;
  /** Stable id based on `cardId + localIdx`; safe to quote across transcript revisions. */
  segment_id: string;
  start: number;
  end: number;
  text: string;
  timing: 'chunk';
  card_id: string;
  timebase: string;
  timebase_estimated: boolean;
  /** True when this line's timestamp had to be estimated (unknown ASR time field). */
  time_estimated?: boolean;
}

export interface VpmSegmentRef {
  index: number;
  id: string;
  segment_id: string;
  start: number;
  end: number;
}

export type VpmTranscriptStatus = 'complete' | 'partial' | 'empty' | 'unavailable';

export interface PackBuild {
  manifest: PackManifest;
  cards: CardWithMeta[];
  scenes: VpmScene[];
  segments: VpmSegment[];
  /** Content hash of the assembled transcript; used as the paging cursor version. */
  transcript_version: string;
  transcript_status: VpmTranscriptStatus;
  transcript_note: string;
}

export interface VpmArtifact {
  id: string;
  pack: string;
  t: number;
  kind: 'frame' | 'region';
  width: number;
  height: number;
  mime_type: 'image/jpeg' | 'image/png';
  sha256: string;
  url: string;
  sampled_t: number;
  sampled_delta_s: number;
  card_id: string;
  source_image: string;
  requested_width?: number;
  upscaled?: boolean;
  region?: { x: number; y: number; width: number; height: number };
  pixel_box?: { x: number; y: number; width: number; height: number };
  source_size?: { width: number; height: number };
  output_size?: { width: number; height: number };
}
