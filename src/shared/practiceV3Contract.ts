/**
 * Frozen Practice V3 (WQS V1) shared contract.
 *
 * Pure types and constants shared by the main-process backend, preload,
 * renderer and MCP tooling. This module must stay free of Electron, Node,
 * SQLite and plugin implementation imports.
 */

export const PRACTICE_V3_HTTP_PREFIX = '/api/practice/v3' as const;

export const PRACTICE_V3_HTTP_PATHS = {
  overview: '/api/practice/v3/overview',
  images: '/api/practice/v3/images',
  questions: '/api/practice/v3/questions',
  saveQuestions: '/api/practice/v3/questions/save',
  questionContext: '/api/practice/v3/questions/context',
  papers: '/api/practice/v3/papers',
  paper: '/api/practice/v3/papers/:id',
  paperDraft: '/api/practice/v3/papers/:id/draft',
  paperSubmit: '/api/practice/v3/papers/:id/submit',
  gradingQueue: '/api/practice/v3/grading-queue',
  paperResults: '/api/practice/v3/papers/:id/results',
  paperCorrections: '/api/practice/v3/papers/:id/corrections',
  issues: '/api/practice/v3/issues',
  issue: '/api/practice/v3/issues/:id',
  blackboard: '/api/practice/v3/blackboard',
  blackboardManage: '/api/practice/v3/blackboard/manage',
  tags: '/api/practice/v3/tags',
  studySets: '/api/practice/v3/study-sets',
  reviewsManage: '/api/practice/v3/reviews/manage',
  analytics: '/api/practice/v3/analytics',
  preferences: '/api/practice/v3/preferences'
} as const;

export function practiceV3PaperPath(paperId: string): string {
  return `${PRACTICE_V3_HTTP_PATHS.papers}/${encodeURIComponent(paperId)}`;
}

export function practiceV3PaperDraftPath(paperId: string): string {
  return `${practiceV3PaperPath(paperId)}/draft`;
}

export function practiceV3PaperSubmitPath(paperId: string): string {
  return `${practiceV3PaperPath(paperId)}/submit`;
}

export function practiceV3PaperResultsPath(paperId: string): string {
  return `${practiceV3PaperPath(paperId)}/results`;
}

export function practiceV3PaperCorrectionsPath(paperId: string): string {
  return `${practiceV3PaperPath(paperId)}/corrections`;
}

export function practiceV3IssuePath(issueId: string): string {
  return `${PRACTICE_V3_HTTP_PATHS.issues}/${encodeURIComponent(issueId)}`;
}

/** Builds the existing `studydesk-asset://vault/...` URL for a managed V3 image. */
export function buildPracticeV3ImageUrl(relPath: string | null | undefined): string | null {
  if (!relPath) return null;
  const encoded = relPath
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `studydesk-asset://vault/${encoded}`;
}

export const PRACTICE_V3_IPC = {
  overview: 'practice-v3:overview',
  listQuestions: 'practice-v3:list-questions',
  saveQuestions: 'practice-v3:save-questions',
  getQuestionContext: 'practice-v3:get-question-context',
  createPaper: 'practice-v3:create-paper',
  getPaper: 'practice-v3:get-paper',
  saveDraft: 'practice-v3:save-draft',
  uploadAnswerImage: 'practice-v3:upload-answer-image',
  submitPaper: 'practice-v3:submit-paper',
  recordResults: 'practice-v3:record-results',
  correctAttempt: 'practice-v3:correct-attempt',
  listIssues: 'practice-v3:list-issues',
  createIssue: 'practice-v3:create-issue',
  updateIssue: 'practice-v3:update-issue',
  getBlackboard: 'practice-v3:get-blackboard',
  manageBlackboard: 'practice-v3:manage-blackboard',
  listTags: 'practice-v3:list-tags',
  saveTag: 'practice-v3:save-tag',
  listStudySets: 'practice-v3:list-study-sets',
  saveStudySet: 'practice-v3:save-study-set',
  manageReview: 'practice-v3:manage-review',
  analytics: 'practice-v3:analytics',
  getPreferences: 'practice-v3:get-preferences',
  savePreferences: 'practice-v3:save-preferences'
} as const;

export type PracticeV3IpcChannel = (typeof PRACTICE_V3_IPC)[keyof typeof PRACTICE_V3_IPC];

export const PRACTICE_V3_IPC_CHANNELS: readonly PracticeV3IpcChannel[] =
  Object.values(PRACTICE_V3_IPC);

export const PracticeV3ErrorCode = {
  INVALID_INPUT: 'INVALID_INPUT',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  NOT_FOUND: 'NOT_FOUND',
  PAPER_NOT_JUDGED: 'PAPER_NOT_JUDGED',
  PAPER_ALREADY_JUDGED: 'PAPER_ALREADY_JUDGED',
  DRAFT_VERSION_CONFLICT: 'DRAFT_VERSION_CONFLICT',
  STALE_CONTENT: 'STALE_CONTENT',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  CORRECTION_CONFLICT: 'CORRECTION_CONFLICT',
  OPERATION_REUSED: 'OPERATION_REUSED',
  CONFLICT: 'CONFLICT',
  UNSUPPORTED_IMAGE_TYPE: 'UNSUPPORTED_IMAGE_TYPE',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE',
  UNSAFE_IMAGE_PATH: 'UNSAFE_IMAGE_PATH',
  IMAGE_NOT_FOUND: 'IMAGE_NOT_FOUND',
  IMAGE_CORRUPT: 'IMAGE_CORRUPT',
  INTERNAL_ERROR: 'INTERNAL_ERROR'
} as const;

export type PracticeV3ErrorCode = (typeof PracticeV3ErrorCode)[keyof typeof PracticeV3ErrorCode];

export const PRACTICE_V3_ERROR_STATUS: Readonly<Record<PracticeV3ErrorCode, number>> = {
  INVALID_INPUT: 400,
  LIMIT_EXCEEDED: 413,
  NOT_FOUND: 404,
  PAPER_NOT_JUDGED: 403,
  PAPER_ALREADY_JUDGED: 409,
  DRAFT_VERSION_CONFLICT: 409,
  STALE_CONTENT: 409,
  VERSION_CONFLICT: 409,
  CORRECTION_CONFLICT: 409,
  OPERATION_REUSED: 409,
  CONFLICT: 409,
  UNSUPPORTED_IMAGE_TYPE: 415,
  IMAGE_TOO_LARGE: 413,
  UNSAFE_IMAGE_PATH: 400,
  IMAGE_NOT_FOUND: 404,
  IMAGE_CORRUPT: 400,
  INTERNAL_ERROR: 500
};

export const PRACTICE_V3_ERROR_RETRYABLE: Readonly<Record<PracticeV3ErrorCode, boolean>> = {
  INVALID_INPUT: false,
  LIMIT_EXCEEDED: false,
  NOT_FOUND: false,
  PAPER_NOT_JUDGED: false,
  PAPER_ALREADY_JUDGED: false,
  DRAFT_VERSION_CONFLICT: true,
  STALE_CONTENT: true,
  VERSION_CONFLICT: true,
  CORRECTION_CONFLICT: true,
  OPERATION_REUSED: false,
  CONFLICT: true,
  UNSUPPORTED_IMAGE_TYPE: false,
  IMAGE_TOO_LARGE: false,
  UNSAFE_IMAGE_PATH: false,
  IMAGE_NOT_FOUND: false,
  IMAGE_CORRUPT: false,
  INTERNAL_ERROR: false
};

export function isPracticeV3ErrorCode(value: unknown): value is PracticeV3ErrorCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(PRACTICE_V3_ERROR_STATUS, value)
  );
}

export interface PracticeV3ErrorInfo {
  code: PracticeV3ErrorCode;
  message: string;
  retryable: boolean;
  status: number;
  details?: Record<string, unknown>;
}

export type PracticeV3Envelope<T> =
  { ok: true; data: T } | { ok: false; error: PracticeV3ErrorInfo };

export function practiceV3Success<T>(data: T): PracticeV3Envelope<T> {
  return { ok: true, data };
}

export function practiceV3Failure<T = never>(
  code: PracticeV3ErrorCode,
  message: string,
  details?: Record<string, unknown>
): PracticeV3Envelope<T> {
  const error: PracticeV3ErrorInfo = {
    code,
    message,
    retryable: PRACTICE_V3_ERROR_RETRYABLE[code],
    status: PRACTICE_V3_ERROR_STATUS[code]
  };
  if (details) error.details = details;
  return { ok: false, error };
}

export interface PracticeV3DefaultTagDefinition {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly shortcut: string;
  readonly builtin: true;
}

export const PRACTICE_V3_NO_IDEA_TAG_KEY = 'no_idea' as const;
export const PRACTICE_V3_NO_IDEA_TAG_ID = 'tag_builtin_no_idea' as const;

/** Built-in quick tags seeded once into `practice_v3_tags` (never overwritten). */
export const PRACTICE_V3_DEFAULT_TAGS: readonly PracticeV3DefaultTagDefinition[] = [
  {
    id: 'tag_builtin_review',
    key: 'review',
    label: '需要回顾',
    color: '#f59e0b',
    shortcut: 'r',
    builtin: true
  },
  {
    id: 'tag_builtin_hesitant',
    key: 'hesitant',
    label: '犹豫',
    color: '#f97316',
    shortcut: 'h',
    builtin: true
  },
  {
    id: 'tag_builtin_guessed',
    key: 'guessed',
    label: '蒙的',
    color: '#8b5cf6',
    shortcut: 'g',
    builtin: true
  },
  {
    id: PRACTICE_V3_NO_IDEA_TAG_ID,
    key: PRACTICE_V3_NO_IDEA_TAG_KEY,
    label: '没思路',
    color: '#ef4444',
    shortcut: 'n',
    builtin: true
  },
  {
    id: 'tag_builtin_confused',
    key: 'confused',
    label: '易混淆',
    color: '#3b82f6',
    shortcut: 'c',
    builtin: true
  }
];

export const PRACTICE_V3_MAX_QUESTIONS_PER_SAVE = 200;
export const PRACTICE_V3_MAX_PAPER_ITEMS = 200;
export const PRACTICE_V3_MAX_CONTEXT_QUESTIONS = 20;
export const PRACTICE_V3_MAX_IMAGES_PER_QUESTION = 20;
export const PRACTICE_V3_MAX_ANSWER_IMAGES = 3;
export const PRACTICE_V3_MAX_STUDY_SET_MEMBERS = 500;
export const PRACTICE_V3_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const PRACTICE_V3_RECEIPT_RETENTION_DAYS = 30;
export const PRACTICE_V3_REVIEW_BASE_DAYS = 3;
export const PRACTICE_V3_SPRINT_WINDOW_DAYS = 40;
export const PRACTICE_V3_WEAK_MIN_JUDGED_ATTEMPTS = 5;
export const PRACTICE_V3_WEAK_MIN_DISTINCT_QUESTIONS = 3;
export const PRACTICE_V3_WEAK_FAILURE_RATE = 0.6;

export const PRACTICE_V3_TIME_ESTIMATE_SECONDS: Readonly<Record<PracticeV3QuestionType, number>> = {
  single: 45,
  multi: 75,
  fill: 90,
  essay: 180
};

export const PRACTICE_V3_DEFAULT_PREFERENCES: Readonly<PracticeV3Preferences> = {
  sprintMode: false,
  examDate: null,
  autoAdvance: true,
  autoAdvanceDelayMs: 350,
  defaultPaperCount: 20,
  defaultBudgetSeconds: null,
  defaultSource: 'due',
  updatedAt: null
};

export const PRACTICE_V3_SIMILARITY_THRESHOLD = 0.72;
export const PRACTICE_V3_SIMILARITY_LIMIT = 3;

export type PracticeV3QuestionType = 'single' | 'multi' | 'fill' | 'essay';
export type PracticeV3QuestionStatus = 'pending' | 'reviewed' | 'archived';
export type PracticeV3Verdict = 'correct' | 'incorrect' | 'partial' | 'pending' | 'skipped';
export type PracticeV3DecidedVerdict = 'correct' | 'incorrect' | 'partial';
export type PracticeV3PaperMode = 'practice' | 'blackboard_batch' | 'study_set';
export type PracticeV3PaperSource =
  'due' | 'scheduled' | 'fresh' | 'mastered' | 'all' | 'blackboard_batch' | 'study_set' | 'custom';
export type PracticeV3TagSource = 'user' | 'agent' | 'auto_dwell';
export type PracticeV3NoteKind = 'note' | 'summary' | 'selection';
export type PracticeV3Actor = 'user' | 'agent';
export type PracticeV3TimingCoverage = 'full' | 'partial';
export type PracticeV3ReviewEventType =
  'created' | 'reset' | 'graduated' | 'rescheduled' | 'removed';
export type PracticeV3ReviewLastResult = PracticeV3Verdict | 'manual' | null;
export type PracticeV3IssueStatus = 'pending' | 'answered' | 'resolved';
export type PracticeV3IssueSourceKind = 'auto_wrong' | 'user_note' | 'manual' | 'agent';
export type PracticeV3BlackboardBatchStatus = 'active' | 'archived';
export type PracticeV3BlackboardAction =
  | 'create_batch'
  | 'update_batch'
  | 'archive_batch'
  | 'pin'
  | 'unpin'
  | 'resolve_cards'
  | 'clear_resolved'
  | 'reorder';
export type PracticeV3ReviewAction = 'reschedule' | 'reset' | 'remove';
export type PracticeV3ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export const PRACTICE_V3_QUESTION_TYPES: readonly PracticeV3QuestionType[] = [
  'single',
  'multi',
  'fill',
  'essay'
];

export const PRACTICE_V3_QUESTION_STATUSES: readonly PracticeV3QuestionStatus[] = [
  'pending',
  'reviewed',
  'archived'
];

export const PRACTICE_V3_VERDICTS: readonly PracticeV3Verdict[] = [
  'correct',
  'incorrect',
  'partial',
  'pending',
  'skipped'
];

export const PRACTICE_V3_DECIDED_VERDICTS: readonly PracticeV3DecidedVerdict[] = [
  'correct',
  'incorrect',
  'partial'
];

export const PRACTICE_V3_PAPER_SOURCES: readonly PracticeV3PaperSource[] = [
  'due',
  'scheduled',
  'fresh',
  'mastered',
  'all',
  'blackboard_batch',
  'study_set',
  'custom'
];

export const PRACTICE_V3_ISSUE_STATUSES: readonly PracticeV3IssueStatus[] = [
  'pending',
  'answered',
  'resolved'
];

export const PRACTICE_V3_ISSUE_SOURCE_KINDS: readonly PracticeV3IssueSourceKind[] = [
  'auto_wrong',
  'user_note',
  'manual',
  'agent'
];

export const PRACTICE_V3_BLACKBOARD_ACTIONS: readonly PracticeV3BlackboardAction[] = [
  'create_batch',
  'update_batch',
  'archive_batch',
  'pin',
  'unpin',
  'resolve_cards',
  'clear_resolved',
  'reorder'
];

export interface PracticeV3SourceAnchor {
  kind?: string;
  refId?: string;
  label?: string;
  url?: string;
  seconds?: number;
  page?: number;
  [key: string]: unknown;
}

export interface PracticeV3Question {
  id: string;
  subject: string;
  type: PracticeV3QuestionType;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  module: string;
  chapter: string;
  topic: string;
  source: string;
  sourceAnchor: PracticeV3SourceAnchor | null;
  images: string[];
  difficulty: number;
  status: PracticeV3QuestionStatus;
  contentRevision: number;
  dedupeKey: string;
  createdAt: string;
  updatedAt: string;
}

/** Projection used whenever a paper/question may be returned without answers. */
export type PracticeV3QuestionProjection = Omit<PracticeV3Question, 'answer' | 'analysis'> & {
  answer?: string;
  analysis?: string;
};

export interface PracticeV3QuestionRevision {
  id: string;
  questionId: string;
  revision: number;
  snapshot: PracticeV3Question;
  changedFields: string[];
  reason: string;
  createdAt: string;
}

export interface PracticeV3QuestionInput {
  id?: string;
  subject?: string;
  type?: PracticeV3QuestionType;
  stem?: string;
  options?: string[];
  answer?: string;
  analysis?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  source?: string;
  sourceAnchor?: PracticeV3SourceAnchor | null;
  images?: string[];
  difficulty?: number;
  status?: PracticeV3QuestionStatus;
  /** Expected `content_revision` for optimistic locking on update. */
  contentRevision?: number;
  /** Revision reason stored with the new `practice_v3_question_revisions` row. */
  reason?: string;
}

export interface PracticeV3SaveQuestionsInput {
  operationId?: string;
  dryRun?: boolean;
  questions: PracticeV3QuestionInput[];
}

export type PracticeV3SaveQuestionAction =
  'create' | 'update' | 'archive' | 'duplicate' | 'unchanged' | 'error';

export interface PracticeV3SaveQuestionItemResult {
  index: number;
  id: string | null;
  action: PracticeV3SaveQuestionAction;
  revision: number | null;
  dedupeKey: string | null;
  duplicateOf: string | null;
  duplicateOfIndex: number | null;
  duplicates: string[];
  similar: Array<{ id: string; score: number; stem: string }>;
  issues: string[];
  archived: boolean;
}

export interface PracticeV3SaveQuestionsSummary {
  total: number;
  created: number;
  updated: number;
  archived: number;
  unchanged: number;
  duplicates: number;
  errors: number;
  similar: number;
}

export interface PracticeV3SaveQuestionsResult {
  dryRun: boolean;
  valid: boolean;
  operationId: string | null;
  items: PracticeV3SaveQuestionItemResult[];
  summary: PracticeV3SaveQuestionsSummary;
  replayed: boolean;
}

export interface PracticeV3QuestionFilter {
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  type?: PracticeV3QuestionType;
  types?: PracticeV3QuestionType[];
  status?: PracticeV3QuestionStatus | 'active' | 'all';
  tag?: string;
  mistakes?: boolean;
  studySetId?: string;
  q?: string;
  page?: number;
  pageSize?: number;
  includeArchived?: boolean;
}

export interface PracticeV3ReviewScheduleEntry {
  questionId: string;
  dueAt: string;
  lastResult: PracticeV3ReviewLastResult;
  wrongCount: number;
  updatedAt: string;
}

export interface PracticeV3ReviewEvent {
  id: string;
  questionId: string;
  event: PracticeV3ReviewEventType;
  dueAt: string | null;
  paperId: string | null;
  reason: string;
  createdAt: string;
}

export interface PracticeV3Tag {
  id: string;
  key: string;
  label: string;
  color: string;
  shortcut: string;
  builtin: boolean;
  archived: boolean;
  createdAt: string;
}

export interface PracticeV3AttemptTag extends PracticeV3Tag {
  source: PracticeV3TagSource;
}

export interface PracticeV3ListTagsFilter {
  includeArchived?: boolean;
}

export interface PracticeV3ListTagsResult {
  items: PracticeV3Tag[];
  total: number;
}

export interface PracticeV3SaveTagInput {
  operationId?: string;
  id?: string;
  key?: string;
  label?: string;
  color?: string;
  shortcut?: string;
  archived?: boolean;
}

export interface PracticeV3QuestionListItem extends PracticeV3Question {
  review: PracticeV3ReviewScheduleEntry | null;
  tags: PracticeV3Tag[];
}

export interface PracticeV3QuestionListResult {
  items: PracticeV3QuestionListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PracticeV3AttemptNote {
  id: string;
  paperId: string;
  questionId: string;
  kind: PracticeV3NoteKind;
  quoteText: string;
  body: string;
  issueId: string | null;
  actor: PracticeV3Actor;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PracticeV3Correction {
  id: string;
  paperId: string;
  questionId: string;
  revision: number;
  expectedResult: PracticeV3DecidedVerdict;
  correctedResult: PracticeV3DecidedVerdict;
  reason: string;
  operator: string;
  createdAt: string;
}

export interface PracticeV3AttemptContext {
  paperId: string;
  paperTitle: string;
  paperMode: PracticeV3PaperMode;
  paperFinishedAt: string | null;
  questionId: string;
  position: number;
  snapshot: PracticeV3QuestionProjection;
  userAnswer: string;
  excludedOptions: number[];
  answerImages: string[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  activeSeconds: number;
  timingCoverage: PracticeV3TimingCoverage;
  tags: PracticeV3AttemptTag[];
  notes: PracticeV3AttemptNote[];
  corrections: PracticeV3Correction[];
  updatedAt: string;
}

export interface PracticeV3QuestionContextInput {
  questionIds: Array<string | number>;
  attemptLimit?: number;
}

export interface PracticeV3Issue {
  id: string;
  questionId: string;
  paperId: string | null;
  questionText: string;
  quoteText: string;
  sourceKind: PracticeV3IssueSourceKind;
  status: PracticeV3IssueStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PracticeV3IssueReply {
  id: string;
  issueId: string;
  body: string;
  actor: PracticeV3Actor;
  createdAt: string;
}

export interface PracticeV3IssueStudyContext {
  question: PracticeV3QuestionProjection | null;
  paper: PracticeV3Paper | null;
  attempt: PracticeV3AttemptContext | null;
  replies: PracticeV3IssueReply[];
}

export interface PracticeV3IssueWithContext extends PracticeV3Issue {
  studyContext: PracticeV3IssueStudyContext;
}

export interface PracticeV3QuestionContextItem {
  question: PracticeV3Question;
  review: PracticeV3ReviewScheduleEntry | null;
  attempts: PracticeV3AttemptContext[];
  issues: PracticeV3IssueWithContext[];
}

export interface PracticeV3QuestionContextResult {
  items: PracticeV3QuestionContextItem[];
}

export interface PracticeV3SourceFilter {
  source: PracticeV3PaperSource;
  count?: number;
  budgetSeconds?: number;
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  types?: PracticeV3QuestionType[];
  studySetId?: string;
  blackboardBatchId?: string;
  questionIds?: string[];
  shuffle?: boolean;
  title?: string;
}

export interface PracticeV3Paper {
  id: string;
  title: string;
  mode: PracticeV3PaperMode;
  sourceFilter: PracticeV3SourceFilter;
  blackboardBatchId: string | null;
  judged: boolean;
  draftVersion: number;
  score: number;
  totalScore: number;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PracticeV3CreatePaperInput {
  operationId?: string;
  source: PracticeV3PaperSource;
  count?: number;
  budgetSeconds?: number;
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  types?: PracticeV3QuestionType[];
  studySetId?: string;
  blackboardBatchId?: string;
  questionIds?: string[];
  shuffle?: boolean;
  title?: string;
}

export interface PracticeV3PaperItemView {
  flaggedForIssue?: boolean;
  id: string;
  paperId: string;
  questionId: string;
  position: number;
  snapshot: PracticeV3QuestionProjection;
  userAnswer: string;
  excludedOptions: number[];
  answerImages: string[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  activeSeconds: number;
  timingCoverage: PracticeV3TimingCoverage;
  tags: PracticeV3AttemptTag[];
  notes: PracticeV3AttemptNote[];
  corrections: PracticeV3Correction[];
  updatedAt: string;
}

export interface PracticeV3PaperCounts {
  total: number;
  correct: number;
  incorrect: number;
  partial: number;
  pending: number;
  skipped: number;
  unanswered: number;
}

export interface PracticeV3PaperDetail {
  paper: PracticeV3Paper;
  items: PracticeV3PaperItemView[];
  counts: PracticeV3PaperCounts;
  answersIncluded: boolean;
  replayed?: boolean;
}

export interface PracticeV3GetPaperOptions {
  /**
   * true  -> require answers (throws PAPER_NOT_JUDGED while judged = 0)
   * false -> always strip answers/analysis
   * omit  -> include only after the paper has been judged (safe default)
   */
  includeAnswers?: boolean;
}

export interface PracticeV3DraftNoteInput {
  id?: string;
  kind?: PracticeV3NoteKind;
  quoteText?: string;
  body?: string;
  toIssue?: boolean;
}

export interface PracticeV3DraftItemInput {
  flaggedForIssue?: boolean;
  questionId: string;
  userAnswer?: string | string[];
  excludedOptions?: Array<number | string>;
  tagIds?: string[];
  notes?: PracticeV3DraftNoteInput[];
  note?: string;
  summaryNote?: string;
  answerImages?: string[];
  activeSeconds?: number;
  timingCoverage?: PracticeV3TimingCoverage;
}

export interface PracticeV3SaveDraftInput {
  expectedDraftVersion?: number;
  items: PracticeV3DraftItemInput[];
}

export interface PracticeV3DraftSaveResult {
  paperId: string;
  draftVersion: number;
  updatedAt: string;
  answersIncluded: false;
  items: PracticeV3PaperItemView[];
}

export interface PracticeV3SubmitPaperInput {
  operationId?: string;
  expectedDraftVersion?: number;
  sprintMode?: boolean;
  examDate?: string | null;
}

export interface PracticeV3SubmitSummary {
  total: number;
  correct: number;
  incorrect: number;
  partial: number;
  pending: number;
  skipped: number;
  score: number;
  totalScore: number;
  issuesCreated: number;
  issuesReused: number;
  scheduled: number;
  graduated: number;
}

export interface PracticeV3SubmitResult extends PracticeV3PaperDetail {
  summary: PracticeV3SubmitSummary;
}

export interface PracticeV3ImageUploadInput {
  imageBase64?: string;
  dataUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  filename?: string;
}

export interface PracticeV3ImageAsset {
  assetId: string;
  relPath: string;
  mimeType: PracticeV3ImageMimeType;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  deduped: boolean;
  createdAt: string;
}

export interface PracticeV3ResolvedAnswerImage {
  relPath: string;
  absPath: string;
  assetId: string;
  mimeType: PracticeV3ImageMimeType;
  bytes: number;
  width: number;
  height: number;
  sha256: string;
}

export interface PracticeV3GradingQueueFilter {
  subject?: string;
  limit?: number;
}

export interface PracticeV3GradingQueueItem {
  paperId: string;
  paperTitle: string;
  paperFinishedAt: string | null;
  questionId: string;
  position: number;
  snapshot: PracticeV3QuestionProjection;
  userAnswer: string;
  excludedOptions: number[];
  answerImages: PracticeV3ResolvedAnswerImage[];
  missingImages: string[];
  tags: PracticeV3AttemptTag[];
  notes: PracticeV3AttemptNote[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  activeSeconds: number;
  timingCoverage: PracticeV3TimingCoverage;
  updatedAt: string;
}

export interface PracticeV3GradingQueueResult {
  items: PracticeV3GradingQueueItem[];
  total: number;
}

export interface PracticeV3RecordResultItem {
  questionId: string;
  result?: PracticeV3DecidedVerdict;
  /** Alias accepted for integrations that use `verdict`. */
  verdict?: PracticeV3DecidedVerdict;
  comment?: string;
  operator?: string;
}

export interface PracticeV3RecordResultsInput {
  operationId?: string;
  results: PracticeV3RecordResultItem[];
}

export interface PracticeV3RecordResultsResult {
  paperId: string;
  updated: Array<{ questionId: string; result: PracticeV3DecidedVerdict }>;
  unchanged: Array<{ questionId: string; result: PracticeV3DecidedVerdict }>;
  skipped: Array<{
    questionId: string;
    reason: string;
    current: PracticeV3Verdict | null;
    requested: PracticeV3DecidedVerdict;
  }>;
  errors: Array<{ questionId: string; message: string }>;
  paper: PracticeV3Paper;
  items: PracticeV3PaperItemView[];
  replayed: boolean;
}

export interface PracticeV3CorrectAttemptInput {
  operationId?: string;
  questionId: string;
  expectedResult: PracticeV3DecidedVerdict;
  correctedResult: PracticeV3DecidedVerdict;
  reason: string;
  operator?: string;
}

export interface PracticeV3CorrectAttemptResult {
  paperId: string;
  correction: PracticeV3Correction;
  item: PracticeV3PaperItemView;
  paper: PracticeV3Paper;
  scheduleUpdated: boolean;
  review: PracticeV3ReviewScheduleEntry | null;
  replayed?: boolean;
}

export interface PracticeV3CreateIssueInput {
  operationId?: string;
  questionId: string;
  paperId?: string | null;
  sourceKind?: PracticeV3IssueSourceKind;
  questionText?: string;
  quoteText?: string;
  noteId?: string;
}

export interface PracticeV3UpdateIssueInput {
  operationId?: string;
  expectedVersion: number;
  status?: PracticeV3IssueStatus;
  reply?: string | { body: string; actor?: PracticeV3Actor };
  body?: string;
  actor?: PracticeV3Actor;
}

export interface PracticeV3IssueFilter {
  status?: PracticeV3IssueStatus | 'all';
  subject?: string;
  tag?: string;
  paperId?: string;
  questionId?: string;
  hasNote?: boolean;
  page?: number;
  pageSize?: number;
  limit?: number;
}

export interface PracticeV3IssueListResult {
  items: PracticeV3IssueWithContext[];
  total: number;
  page: number;
  pageSize: number;
}

export interface PracticeV3BlackboardBatch {
  id: string;
  title: string;
  summary: string;
  category: string;
  sortOrder: number;
  status: PracticeV3BlackboardBatchStatus;
  createdBy: PracticeV3Actor;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PracticeV3BlackboardCard {
  id: string;
  batchId: string;
  issueId: string | null;
  questionId: string;
  position: number;
  compareNote: string;
  pinnedBy: PracticeV3Actor;
  resolvedAt: string | null;
  createdAt: string;
}

export interface PracticeV3BlackboardAttempt {
  answerImages?: string[];
  paperId: string;
  paperTitle: string;
  paperFinishedAt: string | null;
  snapshot: PracticeV3QuestionProjection;
  userAnswer: string;
  excludedOptions: number[];
  tags: PracticeV3AttemptTag[];
  notes: PracticeV3AttemptNote[];
  autoVerdict: PracticeV3Verdict | null;
  effectiveVerdict: PracticeV3Verdict | null;
  gradingComment: string;
  updatedAt: string;
}

export interface PracticeV3BlackboardCardView extends PracticeV3BlackboardCard {
  question: PracticeV3Question | null;
  attempt: PracticeV3BlackboardAttempt | null;
  issue: PracticeV3Issue | null;
  latestReply: PracticeV3IssueReply | null;
  replyCount: number;
}

export interface PracticeV3BlackboardView {
  batches: PracticeV3BlackboardBatch[];
  currentBatchId: string | null;
  cards: PracticeV3BlackboardCardView[];
}

export interface PracticeV3BlackboardQuery {
  batchId?: string;
  includeArchived?: boolean;
}

export interface PracticeV3PinItem {
  questionId?: string;
  issueId?: string;
  position?: number;
  /** Alias for `compareNote` (kept for agent batch payloads). */
  summary?: string;
  compareNote?: string;
  pinnedBy?: PracticeV3Actor;
}

export interface PracticeV3ManageBlackboardInput {
  action: PracticeV3BlackboardAction;
  operationId?: string;
  batchId?: string;
  expectedVersion?: number;
  title?: string;
  summary?: string;
  category?: string;
  sortOrder?: number;
  createdBy?: PracticeV3Actor;
  status?: PracticeV3BlackboardBatchStatus;
  items?: PracticeV3PinItem[];
  cardIds?: string[];
  questionIds?: string[];
  issueIds?: string[];
  orders?: Array<{ cardId: string; position: number }>;
  pinnedBy?: PracticeV3Actor;
}

export interface PracticeV3ManageBlackboardResult {
  view: PracticeV3BlackboardView;
  batch: PracticeV3BlackboardBatch;
  affected: number;
  replayed: boolean;
}

export interface PracticeV3StudySet {
  id: string;
  slug: string;
  title: string;
  description: string;
  archived: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PracticeV3StudySetMember {
  studySetId: string;
  questionId: string;
  position: number;
  reason: string;
}

export interface PracticeV3StudySetView extends PracticeV3StudySet {
  memberCount: number;
  members: PracticeV3StudySetMember[];
}

export interface PracticeV3StudySetListResult {
  items: PracticeV3StudySetView[];
  total: number;
}

export interface PracticeV3SaveStudySetInput {
  operationId?: string;
  id?: string;
  slug?: string;
  title?: string;
  description?: string;
  archived?: boolean;
  expectedVersion?: number;
  questionIds?: string[];
  members?: Array<{ questionId: string; reason?: string }>;
}

export interface PracticeV3ManageReviewInput {
  operationId?: string;
  action: PracticeV3ReviewAction;
  questionId?: string;
  questionIds?: string[];
  dueAt?: string;
  reason?: string;
  sprintMode?: boolean;
  examDate?: string | null;
}

export interface PracticeV3ManageReviewItemResult {
  questionId: string;
  dueAt: string | null;
  review: PracticeV3ReviewScheduleEntry | null;
  event: PracticeV3ReviewEventType | null;
}

export interface PracticeV3ManageReviewResult {
  action: PracticeV3ReviewAction;
  affected: number;
  items: PracticeV3ManageReviewItemResult[];
  replayed: boolean;
}

export interface PracticeV3Overview {
  questions: {
    total: number;
    active: number;
    archived: number;
    due: number;
    scheduled: number;
    fresh: number;
    mastered: number;
  };
  gradingQueue: number;
  issues: {
    total: number;
    pending: number;
    answered: number;
    resolved: number;
  };
  blackboard: {
    activeBatchCount: number;
    currentBatch: PracticeV3BlackboardBatch | null;
    currentBatchCardCount: number;
    currentBatchUnresolvedCount: number;
  };
  studies: {
    studySetCount: number;
    tagCount: number;
  };
  recent: {
    attempts: number;
    graded: number;
    correct: number;
    accuracy: number | null;
  };
  generatedAt: string;
}

export interface PracticeV3AnalyticsFilter {
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  since?: string;
  until?: string;
}

export interface PracticeV3AnalyticsGroup {
  dimension: 'subject' | 'topic' | 'tag';
  key: string;
  label: string;
  id?: string;
  judgedAttempts: number;
  distinctQuestions: number;
  correct: number;
  incorrect: number;
  partial: number;
  failed: number;
  failureRate: number | null;
  sampleSufficient: boolean;
  weakness: 'weak' | 'stable' | 'insufficient_sample';
}

export interface PracticeV3AnalyticsOverall {
  totalQuestions: number;
  activeQuestions: number;
  archivedQuestions: number;
  judgedAttempts: number;
  correct: number;
  incorrect: number;
  partial: number;
  failed: number;
  failureRate: number | null;
  pending: number;
  skipped: number;
}

export interface PracticeV3AnalyticsResult {
  generatedAt: string;
  overall: PracticeV3AnalyticsOverall;
  bySubject: PracticeV3AnalyticsGroup[];
  byTopic: PracticeV3AnalyticsGroup[];
  byTag: PracticeV3AnalyticsGroup[];
  weakDiagnostics: PracticeV3AnalyticsGroup[];
  sampleThresholds: {
    minJudgedAttempts: number;
    minDistinctQuestions: number;
    weakFailureRate: number;
  };
}

export interface PracticeV3Preferences {
  sprintMode: boolean;
  examDate: string | null;
  autoAdvance: boolean;
  autoAdvanceDelayMs: number;
  defaultPaperCount: number | null;
  defaultBudgetSeconds: number | null;
  defaultSource: PracticeV3PaperSource;
  updatedAt: string | null;
}

export interface PracticeV3SavePreferencesInput {
  sprintMode?: boolean;
  examDate?: string | null;
  autoAdvance?: boolean;
  autoAdvanceDelayMs?: number;
  defaultPaperCount?: number | null;
  defaultBudgetSeconds?: number | null;
  defaultSource?: PracticeV3PaperSource;
}

/**
 * Preload-facing Practice V3 bridge (`window.studyDesk.practiceV3` and the
 * legacy lowercase `window.studydesk.practiceV3` alias). Mirrors the 24
 * frozen `practice-v3:*` IPC channels one-to-one.
 */
export interface PracticeV3Bridge {
  onChanged?(listener: (event: { path: string }) => void): () => void;
  getOverview(): Promise<PracticeV3Envelope<PracticeV3Overview>>;
  listQuestions(
    filter?: PracticeV3QuestionFilter
  ): Promise<PracticeV3Envelope<PracticeV3QuestionListResult>>;
  saveQuestions(
    input: PracticeV3SaveQuestionsInput
  ): Promise<PracticeV3Envelope<PracticeV3SaveQuestionsResult>>;
  getQuestionContext(
    input: PracticeV3QuestionContextInput
  ): Promise<PracticeV3Envelope<PracticeV3QuestionContextResult>>;
  createPaper(
    input: PracticeV3CreatePaperInput
  ): Promise<PracticeV3Envelope<PracticeV3PaperDetail>>;
  getPaper(
    paperId: string,
    options?: PracticeV3GetPaperOptions
  ): Promise<PracticeV3Envelope<PracticeV3PaperDetail>>;
  saveDraft(
    paperId: string,
    input: PracticeV3SaveDraftInput
  ): Promise<PracticeV3Envelope<PracticeV3DraftSaveResult>>;
  uploadAnswerImage(
    input: PracticeV3ImageUploadInput
  ): Promise<PracticeV3Envelope<PracticeV3ImageAsset>>;
  submitPaper(
    paperId: string,
    input?: PracticeV3SubmitPaperInput
  ): Promise<PracticeV3Envelope<PracticeV3SubmitResult>>;
  recordResults(
    paperId: string,
    input: PracticeV3RecordResultsInput
  ): Promise<PracticeV3Envelope<PracticeV3RecordResultsResult>>;
  correctAttempt(
    paperId: string,
    input: PracticeV3CorrectAttemptInput
  ): Promise<PracticeV3Envelope<PracticeV3CorrectAttemptResult>>;
  listIssues(
    filter?: PracticeV3IssueFilter
  ): Promise<PracticeV3Envelope<PracticeV3IssueListResult>>;
  createIssue(
    input: PracticeV3CreateIssueInput
  ): Promise<PracticeV3Envelope<PracticeV3IssueWithContext>>;
  updateIssue(
    issueId: string,
    input: PracticeV3UpdateIssueInput
  ): Promise<PracticeV3Envelope<PracticeV3IssueWithContext>>;
  getBlackboard(
    query?: PracticeV3BlackboardQuery
  ): Promise<PracticeV3Envelope<PracticeV3BlackboardView>>;
  manageBlackboard(
    input: PracticeV3ManageBlackboardInput
  ): Promise<PracticeV3Envelope<PracticeV3ManageBlackboardResult>>;
  listTags(
    filter?: PracticeV3ListTagsFilter
  ): Promise<PracticeV3Envelope<PracticeV3ListTagsResult>>;
  saveTag(input: PracticeV3SaveTagInput): Promise<PracticeV3Envelope<PracticeV3Tag>>;
  listStudySets(filter?: {
    includeArchived?: boolean;
  }): Promise<PracticeV3Envelope<PracticeV3StudySetListResult>>;
  saveStudySet(
    input: PracticeV3SaveStudySetInput
  ): Promise<PracticeV3Envelope<PracticeV3StudySetView>>;
  manageReview(
    input: PracticeV3ManageReviewInput
  ): Promise<PracticeV3Envelope<PracticeV3ManageReviewResult>>;
  getAnalytics(
    filter?: PracticeV3AnalyticsFilter
  ): Promise<PracticeV3Envelope<PracticeV3AnalyticsResult>>;
  getPreferences(): Promise<PracticeV3Envelope<PracticeV3Preferences>>;
  savePreferences(
    input: PracticeV3SavePreferencesInput
  ): Promise<PracticeV3Envelope<PracticeV3Preferences>>;
}
