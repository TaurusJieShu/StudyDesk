/**
 * Frozen v0.4 Cut-3 contract: Wrong-Question Practice & Unified Spaced Review.
 *
 * Ports the high-value evidence chain from wrong-question-system into the
 * StudyDesk plugin microkernel (clean-room TypeScript, zero AGPL/GPL):
 * - Four mutually-exclusive review buckets: due | upcoming | unpracticed | mastered
 * - Frozen paper snapshots when generating a drill set
 * - Append-only attempt history + append-only judgment corrections (original
 *   verdict is never overwritten)
 * - Dwell-time auto-hesitation tagging (activeSeconds >= hesitateThresholdSeconds)
 * - User note vs Agent analysis separation
 * - Unified source anchors linking back to video cards, PDF/PPT excerpts, or Vault notes
 */

export type QuestionType = 'single' | 'multi' | 'blank' | 'essay';

export type ReviewBucket = 'due' | 'upcoming' | 'unpracticed' | 'mastered';

export type PracticeIntensity = 'smart' | 'light' | 'standard' | 'sprint';

export interface QuestionSourceAnchor {
  kind: 'video_card' | 'pdf_excerpt' | 'vault_note' | 'manual';
  refId?: string;
  label?: string;
  url?: string;
  seconds?: number;
  page?: number;
}

export interface QuestionRecord {
  id: string;
  subject: string;
  module: string;
  chapter: string;
  topic: string;
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  imageRelPath: string | null;
  imageUrl: string | null;
  sourceAnchor: QuestionSourceAnchor | null;
  bucket: ReviewBucket;
  /** Spaced-repetition box 0..5. */
  box: number;
  easeFactor: number;
  intervalDays: number;
  nextReviewAt: string | null;
  attemptCount: number;
  wrongCount: number;
  lastAttemptAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface AttemptRecord {
  id: string;
  questionId: string;
  paperId: string | null;
  userAnswer: string;
  /** Original judgment (immutable; corrections append to CorrectionRecord). */
  isCorrect: boolean | null;
  /** Effective judgment after latest correction, if any. */
  effectiveCorrect: boolean | null;
  activeSeconds: number;
  /** Auto-marked true when activeSeconds >= hesitateThresholdSeconds or user flagged. */
  hesitant: boolean;
  confidence: 'sure' | 'hesitant' | 'guessed';
  userNote: string;
  agentNote: string;
  createdAt: string;
}

export interface CorrectionRecord {
  id: string;
  attemptId: string;
  questionId: string;
  previousCorrect: boolean | null;
  newCorrect: boolean;
  reason: string;
  createdAt: string;
}

export interface PracticePaper {
  id: string;
  title: string;
  intensity: PracticeIntensity;
  status: 'active' | 'completed';
  questionIds: string[];
  /** Frozen snapshots at paper creation time so later edits never distort past exams. */
  frozenQuestions: QuestionRecord[];
  hesitateThresholdSeconds: number;
  createdAt: string;
  completedAt: string | null;
}

export interface PracticeSummary {
  total: number;
  due: number;
  upcoming: number;
  unpracticed: number;
  mastered: number;
  subjects: string[];
  modules: string[];
  chapters: string[];
  topics: string[];
  recentAttempts: number;
  recentAccuracy: number | null;
  hesitateThresholdSeconds: number;
}

export interface QuestionFilter {
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  buckets?: ReviewBucket[];
  types?: QuestionType[];
  search?: string;
}

export interface CreateQuestionInput {
  subject: string;
  module?: string;
  chapter?: string;
  topic?: string;
  type: QuestionType;
  stem: string;
  options?: string[];
  answer: string;
  analysis?: string;
  imageRelPath?: string | null;
  sourceAnchor?: QuestionSourceAnchor | null;
}

export interface UpdateQuestionInput {
  id: string;
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  type?: QuestionType;
  stem?: string;
  options?: string[];
  answer?: string;
  analysis?: string;
}

export interface GeneratePaperInput {
  title?: string;
  intensity: PracticeIntensity;
  count?: number;
  buckets?: ReviewBucket[];
  types?: QuestionType[];
  subject?: string;
  module?: string;
  chapter?: string;
  topic?: string;
  avoidRecentlyCorrect?: boolean;
  examDate?: string | null;
  hesitateThresholdSeconds?: number;
}

export interface SubmitAttemptInput {
  questionId: string;
  paperId?: string | null;
  userAnswer: string;
  isCorrect: boolean;
  activeSeconds: number;
  confidence?: 'sure' | 'hesitant' | 'guessed';
  hesitateThresholdSeconds?: number;
  userNote?: string;
}

export interface CorrectAttemptInput {
  attemptId: string;
  newCorrect: boolean;
  reason: string;
}

export interface PracticeApi {
  getSummary(): Promise<PracticeSummary>;
  listQuestions(filter?: QuestionFilter): Promise<QuestionRecord[]>;
  createQuestion(
    input: CreateQuestionInput
  ): Promise<{ ok: boolean; question?: QuestionRecord; error?: string }>;
  updateQuestion(
    input: UpdateQuestionInput
  ): Promise<{ ok: boolean; question?: QuestionRecord; error?: string }>;
  deleteQuestion(id: string): Promise<{ ok: boolean; error?: string }>;
  generatePaper(
    input: GeneratePaperInput
  ): Promise<{ ok: boolean; paper?: PracticePaper; error?: string }>;
  listPapers(): Promise<PracticePaper[]>;
  getPaper(paperId: string): Promise<PracticePaper | null>;
  submitAttempt(
    input: SubmitAttemptInput
  ): Promise<{ ok: boolean; attempt?: AttemptRecord; question?: QuestionRecord; error?: string }>;
  correctAttempt(input: CorrectAttemptInput): Promise<{
    ok: boolean;
    correction?: CorrectionRecord;
    question?: QuestionRecord;
    error?: string;
  }>;
  listAttempts(
    questionId: string
  ): Promise<{ attempts: AttemptRecord[]; corrections: CorrectionRecord[] }>;
  completePaper(paperId: string): Promise<{ ok: boolean; paper?: PracticePaper; error?: string }>;
  exportPaperMarkdown(
    paperId: string
  ): Promise<{ ok: boolean; path?: string; markdown?: string; error?: string }>;
}
