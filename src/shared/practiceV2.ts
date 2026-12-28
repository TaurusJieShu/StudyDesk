import type {
  AttemptRecord,
  CorrectionRecord,
  PracticePaper,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType,
  ReviewBucket
} from './practice';

export type {
  AttemptRecord,
  CorrectionRecord,
  PracticePaper,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType,
  ReviewBucket
};

/**
 * Frozen Practice V2 shared contract.
 *
 * This module is intentionally free of Electron, React, SQLite and plugin
 * implementation imports so the main process, preload, renderer and tests can
 * share one source of truth.
 */

export const PRACTICE_V2_IPC = {
  dashboard: 'practice-v2:dashboard',
  startSession: 'practice-v2:start-session',
  getPaperProgress: 'practice-v2:get-paper-progress',
  getPaperReview: 'practice-v2:get-paper-review',
  saveItemProgress: 'practice-v2:save-item-progress',
  skipItem: 'practice-v2:skip-item',
  finishPaper: 'practice-v2:finish-paper',
  submitAttempt: 'practice-v2:submit-attempt',
  correctAttempt: 'practice-v2:correct-attempt',
  listQuestions: 'practice-v2:list-questions',
  getQuestionDetail: 'practice-v2:get-question-detail',
  createQuestion: 'practice-v2:create-question',
  updateQuestion: 'practice-v2:update-question',
  appendQuestionNote: 'practice-v2:append-question-note',
  archiveQuestion: 'practice-v2:archive-question',
  getPrefs: 'practice-v2:get-prefs',
  setPrefs: 'practice-v2:set-prefs',
  resolveEvidence: 'practice-v2:resolve-evidence',
  stagePrivateImage: 'practice-v2:stage-private-image',
  commitPrivateImage: 'practice-v2:commit-private-image',
  previewSheet: 'practice-v2:preview-sheet',
  exportSheet: 'practice-v2:export-sheet',
  openEvidence: 'practice-v2:open-evidence',
  revealExport: 'practice-v2:reveal-export',
  navigate: 'practice-v2:navigate'
} as const;

export type PracticeV2Channel = (typeof PRACTICE_V2_IPC)[keyof typeof PRACTICE_V2_IPC];

export const PRACTICE_V2_IPC_CHANNELS: readonly PracticeV2Channel[] =
  Object.values(PRACTICE_V2_IPC);

export const PRACTICE_V2_PRELOAD_KEY = 'practiceV2' as const;

export const PracticeV2ErrorCode = {
  STALE_VERSION: 'STALE_VERSION',
  ALREADY_ANSWERED: 'ALREADY_ANSWERED',
  PAPER_COMPLETED: 'PAPER_COMPLETED',
  QUESTION_UNAVAILABLE: 'QUESTION_UNAVAILABLE',
  EVIDENCE_CHANGED: 'EVIDENCE_CHANGED',
  UNSAFE_ASSET: 'UNSAFE_ASSET',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  NOT_READY: 'NOT_READY',
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT'
} as const;

export type PracticeV2ErrorCode = (typeof PracticeV2ErrorCode)[keyof typeof PracticeV2ErrorCode];

export const PRACTICE_V2_ERROR_RETRYABLE: Readonly<Record<PracticeV2ErrorCode, boolean>> = {
  STALE_VERSION: true,
  ALREADY_ANSWERED: false,
  PAPER_COMPLETED: false,
  QUESTION_UNAVAILABLE: false,
  EVIDENCE_CHANGED: true,
  UNSAFE_ASSET: false,
  LIMIT_EXCEEDED: false,
  NOT_READY: true,
  INVALID_INPUT: false,
  NOT_FOUND: false,
  CONFLICT: false
};

export function isPracticeV2ErrorRetryable(code: PracticeV2ErrorCode): boolean {
  return PRACTICE_V2_ERROR_RETRYABLE[code];
}

export interface PracticeV2Error {
  code: PracticeV2ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface PracticeV2RecoveryAction {
  label: string;
  action: 'reload' | 'retry' | 'finish' | 'reselect' | 'reenter' | 'dismiss';
}

export type PracticeV2Result<T> = { ok: true; data: T } | { ok: false; error: PracticeV2Error };

export function practiceV2Success<T>(data: T): PracticeV2Result<T> {
  return { ok: true, data };
}

export function practiceV2Failure<T = never>(
  code: PracticeV2ErrorCode,
  message: string,
  details?: Record<string, unknown>
): PracticeV2Result<T> {
  const error: PracticeV2Error = {
    code,
    message,
    retryable: PRACTICE_V2_ERROR_RETRYABLE[code]
  };
  if (details) error.details = details;
  return { ok: false, error };
}

export function recoverPracticeV2Error(
  code: PracticeV2ErrorCode
): readonly PracticeV2RecoveryAction[] {
  const actions = ((): PracticeV2RecoveryAction[] => {
    switch (code) {
      case PracticeV2ErrorCode.STALE_VERSION:
        return [
          { label: '重新载入', action: 'reload' },
          { label: '重试保存', action: 'retry' }
        ];
      case PracticeV2ErrorCode.ALREADY_ANSWERED:
        return [
          { label: '查看已提交记录', action: 'reload' },
          { label: '继续下一题', action: 'dismiss' }
        ];
      case PracticeV2ErrorCode.PAPER_COMPLETED:
        return [
          { label: '查看本卷复盘', action: 'reload' },
          { label: '开新练习', action: 'dismiss' }
        ];
      case PracticeV2ErrorCode.QUESTION_UNAVAILABLE:
        return [
          { label: '移除失效题', action: 'reselect' },
          { label: '结束本卷', action: 'finish' }
        ];
      case PracticeV2ErrorCode.EVIDENCE_CHANGED:
        return [
          { label: '重新关联来源', action: 'reenter' },
          { label: '仅保留文字', action: 'dismiss' }
        ];
      case PracticeV2ErrorCode.UNSAFE_ASSET:
        return [{ label: '重新选择图片', action: 'reenter' }];
      case PracticeV2ErrorCode.LIMIT_EXCEEDED:
        return [{ label: '缩小批次', action: 'reselect' }];
      case PracticeV2ErrorCode.NOT_READY:
        return [{ label: '稍后重试', action: 'retry' }];
      case PracticeV2ErrorCode.INVALID_INPUT:
        return [{ label: '检查输入', action: 'reenter' }];
      case PracticeV2ErrorCode.NOT_FOUND:
        return [{ label: '重新载入', action: 'reload' }];
      case PracticeV2ErrorCode.CONFLICT:
        return [{ label: '重新载入', action: 'reload' }];
    }
  })();
  return actions;
}

export const RECALL_GRADES_V2 = [1, 2, 3, 4] as const;
export type RecallGradeV2 = (typeof RECALL_GRADES_V2)[number];

export const ROOT_CAUSES_V2 = [
  'concept_confusion',
  'approach_blocked',
  'misread',
  'calculation',
  'memory_fade'
] as const;
export type RootCauseV2 = (typeof ROOT_CAUSES_V2)[number];

export const ROOT_CAUSE_LABELS_V2: Readonly<Record<RootCauseV2, string>> = {
  concept_confusion: '概念混淆',
  approach_blocked: '思路卡壳',
  misread: '审题粗心',
  calculation: '计算失误',
  memory_fade: '记忆模糊'
};

export const PROCESS_TAGS_V2 = ['auto_hesitated', 'guessed', 'no_idea', 'revisit'] as const;
export type ProcessTagV2 = (typeof PROCESS_TAGS_V2)[number];
export type ClientProcessTagV2 = Exclude<ProcessTagV2, 'auto_hesitated'>;

export const HESITATE_THRESHOLDS_V2 = [0, 30, 45, 60, 90] as const;
export type HesitateThresholdSecondsV2 = (typeof HESITATE_THRESHOLDS_V2)[number];

export const DEFAULT_BATCH_SIZES_V2 = [10, 15, 'allDue'] as const;
export type DefaultBatchSizeV2 = (typeof DEFAULT_BATCH_SIZES_V2)[number];

export const PRACTICE_V2_DEFAULT_PREFS: Readonly<PracticeV2Prefs> = {
  hesitateThresholdSeconds: 45,
  defaultBatchSize: 10
};

export interface PracticeV2Prefs {
  hesitateThresholdSeconds: HesitateThresholdSecondsV2;
  defaultBatchSize: DefaultBatchSizeV2;
}

export interface PracticeV2Settings {
  /** Preferences meant to persist for future sessions. */
  prefs: PracticeV2Prefs;
  /** Per-session overrides; never mutate the frozen paper policy. */
  session: {
    batch: DefaultBatchSizeV2;
    examDate: string | null;
    hesitateThresholdSeconds: HesitateThresholdSecondsV2;
  };
}

export const PRACTICE_V2_UI_VERSION_STORAGE_KEY = 'studydesk.practice.uiVersion';
export type PracticeV2UiVersion = 'v2' | 'legacy';

export function normalizePracticeV2UiVersion(value: unknown): PracticeV2UiVersion {
  return value === 'legacy' ? 'legacy' : 'v2';
}

export type PracticeV2SessionMode =
  'daily' | 'hesitant' | 'root_cause' | 'unpracticed' | 'custom' | 'single';

export interface StartSessionV2CommonInput {
  title?: string;
  examDate?: string | null;
  hesitateThresholdSeconds?: HesitateThresholdSecondsV2;
  /** Optional idempotency key for starting a session. */
  requestId?: string;
}

export type StartSessionV2Input =
  | (StartSessionV2CommonInput & { mode: 'daily'; batch?: DefaultBatchSizeV2 })
  | (StartSessionV2CommonInput & { mode: 'hesitant' })
  | (StartSessionV2CommonInput & { mode: 'root_cause'; rootCause: RootCauseV2 })
  | (StartSessionV2CommonInput & { mode: 'unpracticed' })
  | (StartSessionV2CommonInput & { mode: 'custom'; questionIds: string[] })
  | (StartSessionV2CommonInput & { mode: 'single'; questionId: string });

export interface PdfExcerptEvidenceV2 {
  kind: 'pdf_excerpt';
  refId: string;
  docId?: string;
  page?: number;
  bboxJson?: string;
  quoteText?: string;
  relPath?: string;
  label?: string;
}

export interface VideoCardEvidenceV2 {
  kind: 'video_card';
  refId: string;
  label?: string;
  url?: string;
  seconds?: number;
  durationSeconds?: number;
  courseId?: string;
}

export interface VaultNoteEvidenceV2 {
  kind: 'vault_note';
  relPath: string;
  heading?: string;
  vaultId?: string;
  label?: string;
}

export interface ManualEvidenceV2 {
  kind: 'manual';
  label?: string;
}

export type EvidenceTargetV2 =
  PdfExcerptEvidenceV2 | VideoCardEvidenceV2 | VaultNoteEvidenceV2 | ManualEvidenceV2;

export type EvidenceKindV2 = EvidenceTargetV2['kind'];

export type EvidenceResolutionStatusV2 =
  'ready' | 'partial' | 'missing' | 'changed' | 'disabled' | 'invalid' | 'unknown';

export interface EvidenceResolutionV2 {
  questionId: string;
  paperId: string | null;
  status: EvidenceResolutionStatusV2;
  source: 'v2' | 'legacy' | 'none';
  evidenceRevision: number;
  target: EvidenceTargetV2 | null;
  displayLabel: string;
  displayDetail: string;
  safeUrl: string | null;
  reason: string | null;
  /** Binds late navigation receipts to this exact resolution check. */
  resolveToken: string;
  checkedAt: string;
}

export interface ResolveEvidenceV2Input {
  questionId: string;
  paperId?: string | null;
}

export interface OpenEvidenceV2Input extends ResolveEvidenceV2Input {
  requestId: string;
  resolveToken?: string;
}

export type EvidenceNavigationReceiptStatusV2 =
  'located' | 'openedOnly' | 'unavailable' | 'blocked' | 'superseded';

export interface EvidenceNavigationReceiptV2 {
  requestId: string;
  questionId: string;
  status: EvidenceNavigationReceiptStatusV2;
  reason: string | null;
  message: string;
  target: EvidenceTargetV2 | null;
  checkedAt: string;
}

export interface RevealExportV2Input {
  exportId: string;
}

export type RevealExportV2Result =
  { ok: true; path: string } | { ok: false; blocked: boolean; error: string };

export interface QuestionMetaV2 {
  questionId: string;
  archivedAt: string | null;
  initialRootCause: RootCauseV2 | null;
  evidence: EvidenceTargetV2 | null;
  evidenceRevision: number;
  updatedAt: string | null;
}

export interface QuestionNoteV2 {
  id: string;
  questionId: string;
  attemptId: string | null;
  note: string;
  createdAt: string;
}

export interface AttemptReflectionV2 {
  attemptId: string;
  questionId: string;
  paperId: string | null;
  examCutoffIso: string | null;
  recallGrade: RecallGradeV2;
  rootCauses: RootCauseV2[];
  processTags: ProcessTagV2[];
  autoHesitated: boolean;
  userDismissedHesitation: boolean;
  manualHesitant: boolean;
  scratchpadText: string;
  reflectionNote: string;
  createdAt: string;
  updatedAt: string;
  /** Deterministic effective hesitation for this attempt. */
  effectiveHesitant: boolean;
}

export interface AttemptTimelineEntryV2 {
  attempt: AttemptRecord;
  reflection: AttemptReflectionV2 | null;
  corrections: CorrectionRecord[];
}

export type PaperItemStatusV2 = 'pending' | 'skipped' | 'answered' | 'unavailable';
export type PaperDraftStageV2 = 'prompt' | 'revealed' | 'review';
export type PaperStatusDetailV2 = 'in_progress' | 'paused' | 'completed' | 'finished';

export interface PaperMetaV2 {
  paperId: string;
  sessionMode: PracticeV2SessionMode;
  examDate: string | null;
  /** UTC offset (minutes east of UTC) captured when the exam cutoff was frozen. */
  examTimezoneOffsetMinutes?: number | null;
  examCutoffIso: string | null;
  thresholdSeconds: HesitateThresholdSecondsV2;
  currentIndex: number;
  version: number;
  statusDetail: PaperStatusDetailV2;
  updatedAt: string;
}

export interface PaperItemV2 {
  paperId: string;
  questionId: string;
  orderIndex: number;
  status: PaperItemStatusV2;
  attemptId: string | null;
  draftAnswer: string;
  draftScratchpad: string;
  draftStage: PaperDraftStageV2;
  elapsedMs: number;
  version: number;
  updatedAt: string;
}

export interface PaperProgressItemV2 extends PaperItemV2 {
  question: QuestionRecord;
  reflection: AttemptReflectionV2 | null;
  questionAvailable: boolean;
}

export interface PaperProgressV2 {
  paper: PracticePaper;
  meta: PaperMetaV2;
  items: PaperProgressItemV2[];
  answeredCount: number;
  skippedCount: number;
  pendingCount: number;
  unavailableCount: number;
  nextQuestionId: string | null;
  completed: boolean;
  isLegacy: boolean;
}

export interface PaperReviewItemV2 extends PaperProgressItemV2 {
  attempts: AttemptRecord[];
  /** Every attempt on the question, including attempts from other papers. */
  questionAttempts: AttemptRecord[];
  corrections: CorrectionRecord[];
  timeline: AttemptTimelineEntryV2[];
  evidence: EvidenceResolutionV2;
}

export interface PaperReviewV2 {
  paper: PracticePaper;
  meta: PaperMetaV2;
  items: PaperReviewItemV2[];
  answeredCount: number;
  correctCount: number;
  wrongCount: number;
  totalElapsedMs: number;
  hesitantCount: number;
  gradeDistribution: Record<RecallGradeV2, number>;
  primaryRootCause: RootCauseV2 | null;
  retryQuestionIds: string[];
  completed: boolean;
  isLegacy: boolean;
}

export interface ActivePaperSummaryV2 {
  paperId: string;
  title: string;
  mode: PracticeV2SessionMode;
  answeredCount: number;
  totalCount: number;
  currentIndex: number;
  nextQuestionId: string | null;
  updatedAt: string;
  statusDetail: PaperStatusDetailV2;
}

export interface DashboardV2 {
  daily: {
    due: number;
    recentHesitant: number;
    unpracticed: number;
    suggestedCount: number;
    suggestedQuestionIds: string[];
  };
  activePapers: ActivePaperSummaryV2[];
  weakPoints: {
    hesitant: number;
    rootCauses: Record<RootCauseV2, number>;
    unpracticed: number;
  };
  recent: {
    attempts: number;
    judged: number;
    correct: number;
    stableRate: number | null;
    primaryRootCause: RootCauseV2 | null;
  };
  prefs: PracticeV2Prefs;
}

export interface SaveItemProgressV2Input {
  paperId: string;
  questionId: string;
  expectedVersion: number;
  draftAnswer?: string;
  draftScratchpad?: string;
  draftStage?: PaperDraftStageV2;
  elapsedMs?: number;
  currentIndex?: number;
}

export interface SkipPaperItemV2Input {
  paperId: string;
  questionId: string;
  expectedVersion: number;
  currentIndex?: number;
}

export interface FinishPaperV2Input {
  paperId: string;
  expectedVersion?: number;
}

export interface PaperItemUpdateV2 {
  item: PaperItemV2;
  currentIndex: number;
  paperVersion: number;
}

export interface SubmitAttemptV2Input {
  requestId: string;
  paperId: string;
  questionId: string;
  expectedVersion: number;
  userAnswer: string;
  activeMs: number;
  recallGrade: RecallGradeV2;
  manualHesitant: boolean;
  userDismissedHesitation: boolean;
  processTags: ClientProcessTagV2[];
  rootCauses: RootCauseV2[];
  scratchpadText: string;
  reflectionNote: string;
}

export interface SubmitAttemptV2Result {
  attemptId: string;
  paperId: string;
  questionId: string;
  userAnswer: string;
  createdAt: string;
  originalCorrect: boolean;
  effectiveCorrect: boolean;
  recallGrade: RecallGradeV2;
  effectiveHesitant: boolean;
  autoHesitated: boolean;
  userDismissedHesitation: boolean;
  manualHesitant: boolean;
  thresholdSeconds: HesitateThresholdSecondsV2;
  confidence: AttemptRecord['confidence'];
  processTags: ProcessTagV2[];
  rootCauses: RootCauseV2[];
  itemVersion: number;
  paperVersion: number;
  nextQuestionId: string | null;
  completed: boolean;
  reflection: AttemptReflectionV2;
}

export interface CorrectAttemptV2Input {
  requestId?: string;
  attemptId: string;
  newCorrect: boolean;
  reason: string;
}

export interface CorrectAttemptV2Result {
  correction: CorrectionRecord;
  question: QuestionRecord;
  reflection: AttemptReflectionV2 | null;
}

export interface CreateQuestionV2Input {
  subject: string;
  module?: string;
  chapter?: string;
  topic?: string;
  type: QuestionType;
  stem: string;
  options?: string[];
  answer?: string;
  analysis?: string;
  initialRootCause?: RootCauseV2 | null;
  evidence?: EvidenceTargetV2 | null;
  requestId?: string;
}

export interface UpdateQuestionV2Input {
  id: string;
  expectedRevision: number;
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  type?: QuestionType;
  stem?: string;
  options?: string[];
  answer?: string;
  analysis?: string;
  initialRootCause?: RootCauseV2 | null;
  evidence?: EvidenceTargetV2 | null;
  requestId?: string;
}

export interface QuestionMutationV2Result {
  question: QuestionRecord;
  meta: QuestionMetaV2;
}

export type QuestionMutationResultV2 = QuestionMutationV2Result;

export type QuestionSortV2 = 'recent_review' | 'recent_added' | 'most_hesitant' | 'most_wrong';

export type QuestionArchiveFilterV2 = 'active' | 'archived' | 'all';

export interface ListQuestionsV2Filter {
  search?: string;
  sourceKind?: EvidenceKindV2 | 'none';
  rootCause?: RootCauseV2;
  archiveStatus?: QuestionArchiveFilterV2;
  buckets?: ReviewBucket[];
  types?: QuestionType[];
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  sort?: QuestionSortV2;
  limit?: number;
  offset?: number;
}

export interface QuestionListItemV2 {
  question: QuestionRecord;
  archivedAt: string | null;
  initialRootCause: RootCauseV2 | null;
  /** Causes attached to the latest attempt (when one exists). */
  latestRootCauses: RootCauseV2[];
  /** Union of the question-level initial cause and the latest attempt causes. */
  effectiveRootCauses: RootCauseV2[];
  hesitantCount: number;
  evidence: EvidenceTargetV2 | null;
  evidenceKind: EvidenceKindV2 | null;
  evidenceRevision: number;
  noteCount: number;
}

export interface PracticeV2Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface QuestionRevisionV2 {
  id: string;
  questionId: string;
  revision: number;
  changedFields: string[];
  snapshot: QuestionRecord | null;
  createdAt: string;
}

export interface QuestionDetailV2 {
  question: QuestionRecord;
  meta: QuestionMetaV2;
  evidence: EvidenceResolutionV2;
  attempts: AttemptRecord[];
  corrections: CorrectionRecord[];
  reflections: AttemptReflectionV2[];
  notes: QuestionNoteV2[];
  revisions: QuestionRevisionV2[];
  timeline: AttemptTimelineEntryV2[];
}

export interface AppendQuestionNoteV2Input {
  questionId: string;
  attemptId?: string | null;
  note: string;
  requestId?: string;
}

export interface ArchiveQuestionV2Input {
  questionId: string;
  archived: boolean;
}

export interface ArchiveQuestionV2Result {
  questionId: string;
  archived: boolean;
  archivedAt: string | null;
  updatedPaperItems: number;
}

export interface SetPrefsV2Input {
  hesitateThresholdSeconds?: HesitateThresholdSecondsV2;
  defaultBatchSize?: DefaultBatchSizeV2;
}

export type QuestionAssetSlotV2 = 'stem' | 'answer' | 'analysis' | 'evidence';

export interface StagePrivateImageV2Input {
  imageBase64: string;
  mimeType: 'image/png' | 'image/jpeg';
}

export interface StagedPrivateImageV2 {
  uploadId: string;
  mimeType: 'image/png';
  sourceMimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  expiresAt: string;
}

export interface CommitPrivateImageV2Input {
  uploadId: string;
  questionId: string;
  slot: QuestionAssetSlotV2;
}

export interface PrivateImageAssetV2 {
  assetId: string;
  questionId: string;
  slot: QuestionAssetSlotV2;
  relPath: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  createdAt: string;
}

export type ExportSheetFormatV2 = 'markdown' | 'pdf';
export type ExportSheetTemplateV2 = 'blank' | 'split' | 'review';
export type ExportWhitespaceV2 = 'compact' | 'medium' | 'generous';

export type ExportSheetSourceV2 =
  { kind: 'paper'; paperId: string } | { kind: 'questions'; questionIds: string[] };

export interface ExportSheetV2BaseInput {
  source: ExportSheetSourceV2;
  template: ExportSheetTemplateV2;
  whitespace?: ExportWhitespaceV2;
  includeSourceFootnotes?: boolean;
  includeRootCauses?: boolean;
  includeReflections?: boolean;
  expectedSnapshotId?: string;
  title?: string;
}

export interface PreviewSheetV2Input extends ExportSheetV2BaseInput {
  format?: ExportSheetFormatV2;
}

export interface ExportSheetV2Input extends ExportSheetV2BaseInput {
  format: ExportSheetFormatV2;
}

export interface ExportSheetWarningV2 {
  code: 'missing_image' | 'unverified_image' | 'blank_ignored_metadata';
  message: string;
  questionNumbers: number[];
}

export interface ExportSheetPreviewQuestionV2 {
  number: number;
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string | null;
  analysis: string | null;
  sourceFootnote: string | null;
  rootCauses: RootCauseV2[];
  attemptLines: string[];
  reflectionLines: string[];
  promptImageCount: number;
  answerImageCount: number;
}

export interface ExportSheetPreviewModelV2 {
  title: string;
  template: ExportSheetTemplateV2;
  whitespace: ExportWhitespaceV2;
  includeSourceFootnotes: boolean;
  includeRootCauses: boolean;
  includeReflections: boolean;
  createdAt: string;
  questions: ExportSheetPreviewQuestionV2[];
}

export interface ExportSheetPreviewV2 {
  snapshotId: string;
  template: ExportSheetTemplateV2;
  title: string;
  questionCount: number;
  assetCount: number;
  totalAssetBytes: number;
  markdown: string;
  printHtml: string;
  warnings: ExportSheetWarningV2[];
  previewModel: ExportSheetPreviewModelV2;
}

export interface ExportSheetV2Result extends ExportSheetPreviewV2 {
  exportId: string;
  format: ExportSheetFormatV2;
  directoryPath: string;
  markdownPath: string | null;
  htmlPath: string | null;
  pdfPath: string | null;
  files: string[];
}

export interface PracticeV2Api {
  getDashboardV2(): Promise<PracticeV2Result<DashboardV2>>;
  startSessionV2(input: StartSessionV2Input): Promise<PracticeV2Result<PaperProgressV2>>;
  getPaperProgressV2(paperId: string): Promise<PracticeV2Result<PaperProgressV2>>;
  getPaperReviewV2(paperId: string): Promise<PracticeV2Result<PaperReviewV2>>;
  saveItemProgressV2(input: SaveItemProgressV2Input): Promise<PracticeV2Result<PaperItemUpdateV2>>;
  skipItemV2(input: SkipPaperItemV2Input): Promise<PracticeV2Result<PaperItemUpdateV2>>;
  finishPaperV2(input: FinishPaperV2Input): Promise<PracticeV2Result<PaperProgressV2>>;
  submitAttemptV2(input: SubmitAttemptV2Input): Promise<PracticeV2Result<SubmitAttemptV2Result>>;
  correctAttemptV2(input: CorrectAttemptV2Input): Promise<PracticeV2Result<CorrectAttemptV2Result>>;
  listQuestionsV2(
    filter?: ListQuestionsV2Filter
  ): Promise<PracticeV2Result<PracticeV2Page<QuestionListItemV2>>>;
  getQuestionDetailV2(questionId: string): Promise<PracticeV2Result<QuestionDetailV2>>;
  createQuestionV2(
    input: CreateQuestionV2Input
  ): Promise<PracticeV2Result<QuestionMutationV2Result>>;
  updateQuestionV2(
    input: UpdateQuestionV2Input
  ): Promise<PracticeV2Result<QuestionMutationV2Result>>;
  appendQuestionNoteV2(input: AppendQuestionNoteV2Input): Promise<PracticeV2Result<QuestionNoteV2>>;
  archiveQuestionV2(
    input: ArchiveQuestionV2Input
  ): Promise<PracticeV2Result<ArchiveQuestionV2Result>>;
  getPrefsV2(): Promise<PracticeV2Result<PracticeV2Prefs>>;
  setPrefsV2(input: SetPrefsV2Input): Promise<PracticeV2Result<PracticeV2Prefs>>;
  resolveEvidenceV2(input: ResolveEvidenceV2Input): Promise<PracticeV2Result<EvidenceResolutionV2>>;
  stagePrivateImageV2(
    input: StagePrivateImageV2Input
  ): Promise<PracticeV2Result<StagedPrivateImageV2>>;
  commitPrivateImageV2(
    input: CommitPrivateImageV2Input
  ): Promise<PracticeV2Result<PrivateImageAssetV2>>;
  /** Non-mutating capability probe for B/C hosts (never throws). */
  getPracticeV2Capabilities?(): PracticeV2Capabilities;
  previewSheetV2(input: PreviewSheetV2Input): Promise<PracticeV2Result<ExportSheetPreviewV2>>;
  exportSheetV2(input: ExportSheetV2Input): Promise<PracticeV2Result<ExportSheetV2Result>>;
}

export interface PracticeV2Capabilities {
  ready: boolean;
  ipcOnly: true;
  httpRoutesMounted: false;
  aiDiagnosis: false;
  autoEvidenceLookup: false;
  pdfPrinting: boolean;
  mainProcessDrive: true;
  supportsOffline: true;
  supportsAiDiagnosis: false;
  supportedSessionModes: PracticeV2SessionMode[];
}

/**
 * Minimal preload-facing bridge shape for `window.studydesk.practiceV2`.
 * The integration step can assign a concrete transport while B/C continue to
 * depend only on `PracticeV2Client`.
 */
export interface PracticeV2Bridge {
  getDashboardV2(): ReturnType<PracticeV2Api['getDashboardV2']>;
  startSessionV2(input: StartSessionV2Input): ReturnType<PracticeV2Api['startSessionV2']>;
  getPaperProgressV2(paperId: string): ReturnType<PracticeV2Api['getPaperProgressV2']>;
  getPaperReviewV2(paperId: string): ReturnType<PracticeV2Api['getPaperReviewV2']>;
  saveItemProgressV2(
    input: SaveItemProgressV2Input
  ): ReturnType<PracticeV2Api['saveItemProgressV2']>;
  skipItemV2(input: SkipPaperItemV2Input): ReturnType<PracticeV2Api['skipItemV2']>;
  finishPaperV2(input: FinishPaperV2Input): ReturnType<PracticeV2Api['finishPaperV2']>;
  submitAttemptV2(input: SubmitAttemptV2Input): ReturnType<PracticeV2Api['submitAttemptV2']>;
  correctAttemptV2(input: CorrectAttemptV2Input): ReturnType<PracticeV2Api['correctAttemptV2']>;
  listQuestionsV2(filter?: ListQuestionsV2Filter): ReturnType<PracticeV2Api['listQuestionsV2']>;
  getQuestionDetailV2(questionId: string): ReturnType<PracticeV2Api['getQuestionDetailV2']>;
  createQuestionV2(input: CreateQuestionV2Input): ReturnType<PracticeV2Api['createQuestionV2']>;
  updateQuestionV2(input: UpdateQuestionV2Input): ReturnType<PracticeV2Api['updateQuestionV2']>;
  appendQuestionNoteV2(
    input: AppendQuestionNoteV2Input
  ): ReturnType<PracticeV2Api['appendQuestionNoteV2']>;
  archiveQuestionV2(input: ArchiveQuestionV2Input): ReturnType<PracticeV2Api['archiveQuestionV2']>;
  getPrefsV2(): ReturnType<PracticeV2Api['getPrefsV2']>;
  setPrefsV2(input: SetPrefsV2Input): ReturnType<PracticeV2Api['setPrefsV2']>;
  resolveEvidenceV2(input: ResolveEvidenceV2Input): ReturnType<PracticeV2Api['resolveEvidenceV2']>;
  stagePrivateImageV2(
    input: StagePrivateImageV2Input
  ): ReturnType<PracticeV2Api['stagePrivateImageV2']>;
  commitPrivateImageV2(
    input: CommitPrivateImageV2Input
  ): ReturnType<PracticeV2Api['commitPrivateImageV2']>;
  previewSheetV2(input: PreviewSheetV2Input): ReturnType<PracticeV2Api['previewSheetV2']>;
  exportSheetV2(input: ExportSheetV2Input): ReturnType<PracticeV2Api['exportSheetV2']>;
  openEvidenceV2(input: OpenEvidenceV2Input): Promise<EvidenceNavigationReceiptV2>;
  revealExportV2(input: RevealExportV2Input): Promise<RevealExportV2Result>;
  onNavigate?(listener: (payload: PracticeV2NavigatePayloadV2) => void): () => void;
}

export interface PracticeV2NavigatePayloadV2 {
  requestId: string;
  receipt: EvidenceNavigationReceiptV2;
}
