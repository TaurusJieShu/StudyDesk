import { DESK_MCP_TOOL_NAMES, DESK_MCP_GUIDE_SECTION } from './desk-mcp-tools.mjs';
import { PRACTICE_MCP_GUIDE_SECTION } from './practice-mcp-tools.mjs';
import {
  VIDEO_DISTILL_GUIDE_SECTION,
  VIDEO_DISTILL_TOOL_ANNOTATIONS,
  VIDEO_DISTILL_TOOL_NAMES
} from './video-mcp-tools.mjs';

export const STUDYDESK_MCP_PROFILE = 'studydesk-captured-v1';
export const STUDYDESK_GUIDE_URI = 'studydesk://guide';
export const VIDEO_NOTES_URI = 'studydesk://skills/video-notes/';
export const STUDYDESK_SERVER_VERSION = '0.7.11';

export const STUDYDESK_TOOL_NAMES = Object.freeze([
  'read_session_material',
  'write_note',
  'write_note_asset',
  'list_notes',
  'export_material_pack',
  'list_distill_tasks',
  'mark_task_distilled',
  'get_task_coverage',
  'get_flashcards_summary',
  'list_due_flashcards',
  'export_anki_tsv',
  'list_packs',
  'get_manifest',
  'list_scenes',
  'get_transcript',
  'get_frame_at',
  'get_frames',
  'get_frame_region',
  'ocr_frame',
  'record_evidence',
  'list_evidence',
  'report_issue',
  'list_issues',
  'update_issue',
  'export_review_bundle',
  'mark_frame_feedback',
  'get_frame_feedback',
  'search_knowledge_base',
  ...VIDEO_DISTILL_TOOL_NAMES,
  'practice_overview',
  'practice_upload_image',
  'practice_save_questions',
  'practice_find_questions',
  'practice_get_question_context',
  'practice_get_paper',
  'practice_get_grading_queue',
  'practice_record_results',
  'practice_correct_attempt',
  'practice_list_issues',
  'practice_manage_issue',
  'practice_get_blackboard',
  'practice_manage_blackboard',
  'practice_manage_organization',
  ...DESK_MCP_TOOL_NAMES
]);

export const FRAME_FEEDBACK_TOOL_NAMES = Object.freeze([
  'mark_frame_feedback',
  'get_frame_feedback'
]);

export const STUDYDESK_CORE_TOOL_NAMES = Object.freeze(
  STUDYDESK_TOOL_NAMES.filter((name) => !FRAME_FEEDBACK_TOOL_NAMES.includes(name))
);

export const STUDYDESK_NOT_OFFERED_TOOLS = Object.freeze([
  'prepare_video',
  'prepare_videos',
  'get_job',
  'get_queue',
  'cancel_job',
  'list_jobs',
  'analyze_pages',
  'list_videos'
]);

function toolAnnotations(readOnlyHint, idempotentHint, destructiveHint, openWorldHint = false) {
  return Object.freeze({ readOnlyHint, idempotentHint, destructiveHint, openWorldHint });
}

/**
 * MCP ToolAnnotations for every StudyDesk tool.
 *
 * Notes on the non-obvious calls:
 * - Frame reads register content-addressed artifact rows (idempotent, additive)
 *   so record_evidence can cite them; they never mutate Vault/user content.
 * - get_flashcards_summary / list_due_flashcards only refresh the derived FSRS
 *   sidecar when sync=true and remain idempotent reads of Vault state.
 * - write_note / write_note_asset can replace an existing file only via
 *   overwrite=true, so they are destructive but idempotent for identical input.
 * - update_issue appends a history entry per call, and export_material_pack /
 *   export_review_bundle mint a fresh version/export, so they are not idempotent.
 * - export_review_bundle can replace an existing file when save_path is given.
 * - All tools stay on the local receiver except start_video_distill,
 *   retry_task, and control_video_distill (whose stop/finish_preparation can
 *   invoke a user-configured remote ASR when pending audio remains), which
 *   therefore declare openWorldHint=true.
 */
export const TOOL_ANNOTATIONS = Object.freeze({
  read_session_material: toolAnnotations(true, true, false),
  write_note: toolAnnotations(false, true, true),
  write_note_asset: toolAnnotations(false, true, true),
  list_notes: toolAnnotations(true, true, false),
  export_material_pack: toolAnnotations(false, false, false),
  list_distill_tasks: toolAnnotations(true, true, false),
  mark_task_distilled: toolAnnotations(false, true, false),
  get_task_coverage: toolAnnotations(true, true, false),
  get_flashcards_summary: toolAnnotations(true, true, false),
  list_due_flashcards: toolAnnotations(true, true, false),
  export_anki_tsv: toolAnnotations(true, true, false),
  ...VIDEO_DISTILL_TOOL_ANNOTATIONS,
  list_packs: toolAnnotations(true, true, false),
  get_manifest: toolAnnotations(true, true, false),
  list_scenes: toolAnnotations(true, true, false),
  get_transcript: toolAnnotations(true, true, false),
  get_frame_at: toolAnnotations(true, true, false),
  get_frames: toolAnnotations(true, true, false),
  get_frame_region: toolAnnotations(true, true, false),
  ocr_frame: toolAnnotations(true, true, false),
  record_evidence: toolAnnotations(false, true, false),
  list_evidence: toolAnnotations(true, true, false),
  report_issue: toolAnnotations(false, true, false),
  list_issues: toolAnnotations(true, true, false),
  update_issue: toolAnnotations(false, false, false),
  export_review_bundle: toolAnnotations(false, false, true),
  mark_frame_feedback: toolAnnotations(false, true, false),
  get_frame_feedback: toolAnnotations(true, true, false),
  search_knowledge_base: toolAnnotations(true, true, false),
  practice_overview: toolAnnotations(true, true, false),
  practice_upload_image: toolAnnotations(false, true, false),
  practice_save_questions: toolAnnotations(false, true, false),
  practice_find_questions: toolAnnotations(true, true, false),
  practice_get_question_context: toolAnnotations(true, true, false),
  practice_get_paper: toolAnnotations(true, true, false),
  practice_get_grading_queue: toolAnnotations(true, true, false),
  practice_record_results: toolAnnotations(false, true, false),
  practice_correct_attempt: toolAnnotations(false, true, false),
  practice_list_issues: toolAnnotations(true, true, false),
  practice_manage_issue: toolAnnotations(false, true, false),
  practice_get_blackboard: toolAnnotations(true, true, false),
  practice_manage_blackboard: toolAnnotations(false, true, true),
  practice_manage_organization: toolAnnotations(false, true, true),
  desk_list_projects: toolAnnotations(true, true, false),
  desk_upsert_project: toolAnnotations(false, false, false),
  desk_list_items: toolAnnotations(true, true, false),
  desk_upsert_items: toolAnnotations(false, false, false),
  desk_reorder_items: toolAnnotations(false, true, false),
  desk_update_item: toolAnnotations(false, true, false)
});

const OCR_UNCONFIGURED_NOTE =
  'OCR 未配置：ocr_frame 会如实返回 configured:false。请先直接查看 get_frame_at/get_frames/get_frame_region 返回的原生图片。';
const OCR_ADVISORY_NOTE =
  'OCR 仅作辅助，公式、坐标、图示与选项字母仍须回原图核对；请先直接查看原生图片，OCR 为空不代表画面无知识。';
const KB_DEFAULT_NOTE =
  'search_knowledge_base 覆盖跨课程 Vault 成品笔记、每节课前台 Markdown、转录与 PDF/PPT 摘录；用于回忆与引用，不替代 pack 证据核对。';

export const STUDYDESK_GUIDE_HINTS = Object.freeze([
  'Discover tools from the live tools/list schema (names, descriptions, inputSchema, annotations); never hardcode the tool count or assume a fixed catalog.',
  'Start a single-video distillation with get_app_status(include_player?) → start_video_distill({url}|{desk_item_id}, optional mode:"download_url"|"auto_capture"|"local_video", pre_sample:true, max_frames:0) → inspect preview via get_task(include_preview:true) and call control_video_distill(action:"continue_capture", strategy) when pre-sampled → poll get_task → retry_task(mode:"asr") once when pending audio remains (including local_video offline ASR) → read all material (list_scenes supports offset/limit) → optionally grab missed frames via control_study_player(capture_frame, append_to_task_id?) → write_note → read_note → mark_task_distilled. Use remove_task / manage_vault strictly within user-configured policy guardrails. Never substitute prepare_video or batch tasks.',
  'Paginate get_transcript from offset=0 (limit=200) until next_offset=null; pass cursor/transcript_version back on every page and restart at offset=0 when stale_cursor=true.',
  'Inspect images directly first: call get_frame_at/get_frames/get_frame_region and view the returned native image content. OCR is advisory-only and may return configured:false.',
  'While inspecting frames for distillation, call mark_frame_feedback (pack + items[{card_id|scene_index|t, verdict:"unnecessary"|"useful", reason?, duplicate_of?}]) to batch-label redundant or useful frames into the local training sample store; get_frame_feedback(pack) reads back existing labels. Both tools are hidden from tools/list unless frameFeedbackEnabled is on; they never delete original frames and never override human labels.',
  'Retry task note writes with the same taskId and Markdown body. Reuse idempotency_key when retrying evidence or issue writes.',
  'On a task note conflict, use the returned existingRelPath to review the finished note.',
  'Keep the Vault pure: only finished lesson notes and referenced assets belong there; packs, transcripts, evidence ledgers and drafts stay in StudyDesk private storage.',
  'M01 privacy boundary: foreground_note is user-private; export_material_pack and export_review_bundle exclude it by default — include it only with explicit consent (include_foreground_note=true).',
  'Disclose coverage honestly: distinguish partial vs full notes from manifest state, coverage and limitations; never fill uncaptured gaps.'
]);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeToolName(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (isRecord(value) && typeof value.name === 'string') {
    const trimmed = value.name.trim();
    return trimmed || null;
  }
  return null;
}

function normalizeToolNames(value, fallback) {
  const source = Array.isArray(value) ? value : fallback;
  const names = [];
  const seen = new Set();
  for (const item of source) {
    const name = normalizeToolName(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function buildOcrStatus(value) {
  const input = isRecord(value) ? value : {};
  const configured = input.configured === true;
  const status = {
    configured,
    provider:
      typeof input.provider === 'string' && input.provider.trim()
        ? input.provider.trim()
        : configured
          ? 'local'
          : 'none',
    advisoryOnly: true,
    directImageInspectionRequired: true,
    note:
      typeof input.note === 'string' && input.note.trim()
        ? input.note.trim()
        : configured
          ? OCR_ADVISORY_NOTE
          : OCR_UNCONFIGURED_NOTE
  };
  if (typeof input.engine === 'string' && input.engine.trim()) status.engine = input.engine.trim();
  if (input.model === null || typeof input.model === 'string') status.model = input.model;
  if (typeof input.reason === 'string' && input.reason.trim()) status.reason = input.reason.trim();
  return status;
}

function countOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

function buildKbStatus(value) {
  const input = isRecord(value) ? value : {};
  const ftsEnabled = input.ftsEnabled !== false;
  const embeddingConfigured = input.embeddingConfigured === true;
  return {
    available: input.available !== false,
    mode: embeddingConfigured ? 'hybrid' : ftsEnabled ? 'fts5' : 'keyword-fallback',
    ftsEnabled,
    embeddingConfigured,
    embeddingModel: typeof input.embeddingModel === 'string' ? input.embeddingModel : '',
    embeddedChunkCount: countOr(input.embeddedChunkCount, 0),
    chunkCount: countOr(input.chunkCount, 0),
    noteCount: countOr(input.noteCount, 0),
    lessonNoteCount: countOr(input.lessonNoteCount, 0),
    transcriptCount: countOr(input.transcriptCount, 0),
    pdfExcerptCount: countOr(input.pdfExcerptCount, 0),
    lastIndexedAt: typeof input.lastIndexedAt === 'string' ? input.lastIndexedAt : null,
    dimensionMismatch: input.dimensionMismatch === true,
    note: typeof input.note === 'string' && input.note.trim() ? input.note.trim() : KB_DEFAULT_NOTE
  };
}

export function buildCapabilitiesSnapshot(options = {}) {
  const input = isRecord(options) ? options : {};
  const availableTools = normalizeToolNames(
    input.availableTools ?? input.tools ?? input.toolNames,
    input.frameFeedbackEnabled === true ? STUDYDESK_TOOL_NAMES : STUDYDESK_CORE_TOOL_NAMES
  );
  const available = new Set(availableTools);
  const notOfferedTools = normalizeToolNames(
    input.notOfferedTools ?? input.unavailableTools,
    STUDYDESK_NOT_OFFERED_TOOLS
  ).filter((name) => !available.has(name));
  const serverVersion =
    typeof input.serverVersion === 'string' && input.serverVersion.trim()
      ? input.serverVersion.trim()
      : typeof input.version === 'string' && input.version.trim()
        ? input.version.trim()
        : STUDYDESK_SERVER_VERSION;
  const extraHints = Array.isArray(input.hints)
    ? input.hints
        .filter((hint) => typeof hint === 'string' && hint.trim())
        .map((hint) => hint.trim())
    : [];
  const hints = [];
  for (const hint of [...STUDYDESK_GUIDE_HINTS, ...extraHints]) {
    if (!hints.includes(hint)) hints.push(hint);
  }
  return {
    profile: STUDYDESK_MCP_PROFILE,
    serverVersion,
    toolCount: availableTools.length,
    availableTools,
    notOfferedTools,
    ocrStatus: buildOcrStatus(input.ocrStatus ?? input.ocr),
    kbStatus: buildKbStatus(input.kbStatus ?? input.kb),
    hints
  };
}

export function renderStudyDeskGuideMarkdown(options = {}) {
  const input = isRecord(options) ? options : {};
  const snapshot = isRecord(input.capabilities)
    ? input.capabilities
    : buildCapabilitiesSnapshot(input);
  const toolCount =
    typeof snapshot.toolCount === 'number' ? snapshot.toolCount : STUDYDESK_TOOL_NAMES.length;
  const serverVersion =
    typeof snapshot.serverVersion === 'string' && snapshot.serverVersion
      ? snapshot.serverVersion
      : STUDYDESK_SERVER_VERSION;
  const ocr = isRecord(snapshot.ocrStatus) ? snapshot.ocrStatus : buildOcrStatus({});
  const kb = isRecord(snapshot.kbStatus) ? snapshot.kbStatus : buildKbStatus({});
  const notOffered = Array.isArray(snapshot.notOfferedTools)
    ? snapshot.notOfferedTools.filter((name) => typeof name === 'string' && name)
    : [...STUDYDESK_NOT_OFFERED_TOOLS];
  const notOfferedList =
    notOffered.length > 0 ? notOffered.map((name) => `\`${name}\``).join(', ') : '(none)';

  return `# StudyDesk MCP Agent Guide

Resource: \`${STUDYDESK_GUIDE_URI}\` · Profile: \`${STUDYDESK_MCP_PROFILE}\` · Server: \`${serverVersion}\` · Tools currently exposed: ${toolCount}

StudyDesk is a local-first captured-material provider (sampled frames + captured audio windows), a finished-note write-back surface for the user's Obsidian Vault, and a bounded single-video distillation starter. It does not expose a general VPM prepare_video surface, batch queue, or arbitrary whole-library downloader.

## 1. Discover tools by schema, not by hardcoded count
- Call \`tools/list\` and read each tool's \`description\`, \`inputSchema\`, and \`ToolAnnotations\` before use.
- The catalog may grow; the current count (${toolCount}) is informational only. Never hardcode the count or assume a tool exists just because a guide mentions it.
- \`mark_frame_feedback\` and \`get_frame_feedback\` are present only while \`frameFeedbackEnabled\` is on: tools/list exposes ${STUDYDESK_CORE_TOOL_NAMES.length} core tools by default and ${STUDYDESK_TOOL_NAMES.length} when the local sample store is enabled. If a cached client calls either while disabled, it receives \`enabled:false\` plus an actionable hint and no sample-store writes.
- The ten single-video, player-control, and management tools (\`get_app_status\`, \`start_video_distill\`, \`get_task\`, \`retry_task\`, \`cancel_task\`, \`read_note\`, \`control_video_distill\`, \`control_study_player\`, \`remove_task\`, \`manage_vault\`) are always part of the core surface. \`start_video_distill\`, \`retry_task\`, \`control_video_distill\` (\`stop\` / \`finish_preparation\` / \`continue_capture\` when remote ASR is configured and pending audio chunks exist), and \`control_study_player\` (\`open\` navigates to http(s) URLs) carry \`openWorldHint: true\`; \`remove_task\` carries \`destructiveHint: true\`; the rest are local-only.
- Do not call tools that are not offered: ${notOfferedList}.

## 2. Captured-material evidence workflow
1. \`list_packs\` returns directory summaries only; call \`get_manifest(pack)\` for coverage, limitations, provenance, \`exact_image_groups\` (same-byte duplicate card_ids), and the lesson's \`foreground_note\` when present.
2. \`list_scenes\` lists sampled-frame spans, not semantic chapters or a complete knowledge-point list (supports optional \`offset\`/\`limit\` pagination preserving global \`index\`). \`user_frame_value\` is the user's main-store mark; when the local sample store is enabled, read-only \`frame_value\`/\`label_kind\` may coexist with it and must not be treated as overwriting it.
3. Paginate \`get_transcript\` from \`offset=0\` with \`limit=200\` until \`next_offset=null\`. Pass the returned \`cursor\` (or \`transcript_version\`) back on every page; when \`stale_cursor=true\`, restart from \`offset=0\`. \`segment_refs[].index\` is the global 0-based index; \`segment_id\` is the stable content-addressed identifier.
4. Inspect images directly first: call \`get_frame_at\`, \`get_frames\`, or \`get_frame_region\` and actually view the returned native image content. OCR is advisory-only: \`ocr_frame\` may return \`configured:false\`, and empty OCR never proves that a frame has no content.
5. While inspecting frames for distillation, you can batch-label redundant or useful frames with \`mark_frame_feedback\` (\`pack\` plus \`items[{card_id|scene_index|t, verdict:"unnecessary"|"useful", reason?, duplicate_of?}]\`, max 200 per call) and read them back with \`get_frame_feedback(pack)\`: they are exposed in \`tools/list\` only when \`frameFeedbackEnabled\` is on, only touch the local opt-in sample store (never in demo mode), never delete original frames, and never override human labels. \`duplicate_of\` is recorded as-is without pHash/Δ clustering.
6. Record checked key claims with \`record_evidence\`; leave unresolved gaps or conflicts via \`report_issue\` for review.

If your client exposes only frame metadata and you can run commands on the StudyDesk desktop machine, use \`node /path/to/scripts/mcp.mjs --read-artifact <artifact.id> <artifact.sha256>\` (or, in a packaged install without host Node.js, run the StudyDesk executable with \`ELECTRON_RUN_AS_NODE=1\` and the same script path). Redirect stdout to a private temporary JPEG or PNG file and open it with an image viewer. Use the same StudyDesk user-data directory as the MCP launcher. The launcher authenticates to the local receiver and verifies the bytes. If you cannot actually view them, leave the visual claim unverified.

## 3. One Markdown note per lesson
- Load the StudyDesk edition of video-notes at \`${VIDEO_NOTES_URI}SKILL.md\` using resources/read. Read its linked references through the same resource prefix.
- Organize the material for learning in one Markdown note. Use headings, figures, examples, formulas, tables and timestamps as the lesson calls for. Keep evidence IDs and process records in the pack. Explain consequential gaps or uncertainty in the note itself.
- For a queued lesson, use \`write_note\` with its \`taskId\` and \`packId\`, omit \`kind\`, and call \`mark_task_distilled\` with the same IDs after a successful write. The app verifies the saved note belongs to the task.
- Multi-part videos (N:1 vs 1:1): keep one note per part when each part is a separate lesson (e.g., an 80-part course). When multiple parts belong to a single lesson (e.g., P1 theory + P2 code + P3 QA), read every part's pack, organize sections under \`## P1 …\` / \`## P2 …\` / \`## P3 …\`, keep each \`studydesk-card:<id>\` reference, qualify text anchors with \`P<N>\` (or place them under the matching \`## P<N>\` heading), then pass \`additional_sources: [{ task_id, pack_id }, ...]\` to both \`write_note\` and \`mark_task_distilled\` (which writes \`distill_task_ids\`, \`distill_pack_ids\`, and \`distill_source_urls\` while preserving primary scalar fields).
- An identical task write returns the existing note. On conflict, review the saved note at the returned path.

## 4. Idempotent retries and conflict recovery
- For evidence/issues reuse the same \`idempotency_key\` (same key with different content is rejected).
- For a task note conflict, open the existing note shown in \`existingRelPath\`. The desktop editor uses \`expectedHash\` and \`existingHash\` when the user explicitly confirms replacing a document.

## 5. Vault purity and M01 privacy boundary
- Keep the Vault pure: only finished lesson notes and referenced assets belong there. Material packs, transcripts, evidence ledgers, and drafts stay in StudyDesk's private store.
- M01 privacy: \`foreground_note\` is the user's private in-class Markdown. \`list_packs\` never returns its body; \`export_material_pack\` (\`session.json\` and \`transcript.md\`) and \`export_review_bundle\` exclude it by default. Include it only with explicit user consent (\`include_foreground_note=true\`) and mark the result as containing private text.

## 6. Partial vs full note disclosure
- Read \`manifest.state\`, \`coverage\`, and \`limitations\` before writing. Captures are partial by design (sampled frames + a recent audio window).
- For a linked task, \`get_task_coverage\` exposes \`audioUncoveredRanges\`, including short gaps. Its \`gaps\` are candidates for gap backfill. Read \`manifest.coverage.transcript\` for transcript coverage.
- A partial note must state which ranges are covered and which are missing; never fill uncaptured gaps with invented content. Claim a full note only when the manifest supports full coverage.

## 7. Current capability status
- OCR: configured=${ocr.configured === true}; advisory-only; direct image inspection is required before visual claims.
- Knowledge base: mode=${kb.mode ?? 'unknown'}; FTS5=${kb.ftsEnabled === true}; embedding=${kb.embeddingConfigured === true}. \`search_knowledge_base\` supports recall and citations across Vault notes, foreground lesson notes, transcripts, and PDF/PPT excerpts; it does not replace pack evidence.
- Tools not offered: ${notOfferedList}.

${PRACTICE_MCP_GUIDE_SECTION}

${DESK_MCP_GUIDE_SECTION}

${VIDEO_DISTILL_GUIDE_SECTION}
`;
}
