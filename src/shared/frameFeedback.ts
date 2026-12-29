export const FRAME_FEEDBACK_MAX_MB_OPTIONS = [300, 500, 1000, 2000] as const;
export type FrameFeedbackMaxMb = (typeof FRAME_FEEDBACK_MAX_MB_OPTIONS)[number];
export const FRAME_FEEDBACK_DEFAULT_MAX_MB: FrameFeedbackMaxMb = 500;

export function isFrameFeedbackMaxMb(value: unknown): value is FrameFeedbackMaxMb {
  return FRAME_FEEDBACK_MAX_MB_OPTIONS.some((limit) => limit === value);
}

export type FrameFeedbackLabelKind =
  | 'deleted_frame'
  | 'note_cited'
  | 'evidence_used'
  | 'manual_capture'
  | 'agent_unnecessary'
  | 'agent_useful'
  | 'reviewed_kept'
  | 'unreviewed_kept';

export type FrameFeedbackCaptureAction =
  | 'manual_selection'
  | 'manual_add_frame'
  | 'extension_capture'
  | 'mcp_agent_label'
  | 'automatic'
  | 'unknown';

export const FRAME_FEEDBACK_REASONS = [
  'talking_head',
  'subtitle_only',
  'duplicate',
  'blurry',
  'off_topic',
  'key_content',
  'other'
] as const;

export type FrameFeedbackReason = (typeof FRAME_FEEDBACK_REASONS)[number];

export function isFrameFeedbackReason(value: unknown): value is FrameFeedbackReason {
  return typeof value === 'string' && (FRAME_FEEDBACK_REASONS as readonly string[]).includes(value);
}

export function isHumanPriorityFrameFeedbackKind(
  kind: string | null | undefined
): kind is 'deleted_frame' | 'note_cited' | 'evidence_used' | 'manual_capture' {
  return (
    kind === 'deleted_frame' ||
    kind === 'note_cited' ||
    kind === 'evidence_used' ||
    kind === 'manual_capture'
  );
}

export type FrameFeedbackPlatformKind = 'bilibili' | 'mooc' | 'douyin' | 'local' | 'web_other';

export const FRAME_FEEDBACK_DUPLICATE_OF_MAX_LENGTH = 128;

export interface FrameFeedbackReadItem {
  card_id: string;
  frame_value: 'useful' | 'unnecessary';
  label_kind: FrameFeedbackLabelKind;
  marked_by: 'human' | 'agent';
  reason?: string | null;
  duplicate_of?: string | null;
  updated_at: string;
}

export interface FrameFeedbackReadSummary {
  total: number;
  humanUseful: number;
  humanDeleted: number;
  agentUseful: number;
  agentUnnecessary: number;
  labelKinds: Partial<Record<FrameFeedbackLabelKind, number>>;
}

export interface FrameFeedbackReadResult {
  ok: true;
  enabled: boolean;
  pack: string;
  summary: FrameFeedbackReadSummary;
  items: FrameFeedbackReadItem[];
  hint?: string;
}

export interface FrameFeedbackStats {
  total: number;
  strongPositive: number;
  weakPositive: number;
  strongNegative: number;
  unreviewed: number;
  agentUsefulCount: number;
  agentUnnecessaryCount: number;
  videos: number;
  imageBytes: number;
  skippedCount: number;
}

export interface FrameFeedbackExportResult {
  canceled?: boolean;
  count?: number;
  directory?: string;
  error?: string;
}
