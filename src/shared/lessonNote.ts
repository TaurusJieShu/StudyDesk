/**
 * Per-lesson foreground Markdown note record.
 *
 * Strictly isolated by `canonicalizeLessonUrl(courseUrl)` so switching lessons
 * opens that lesson's clean Markdown workspace without leaking notes across
 * lessons. Stored in StudyDesk's private SQLite store by default so the Obsidian
 * vault stays clean (finished notes only), with 1-click export to Vault AND
 * automatic inclusion as high-priority user context in the lesson's VPM pack.
 */
export interface LessonNoteRecord {
  lessonKey: string;
  courseUrl: string;
  courseTitle: string;
  day: string;
  markdown: string;
  updatedAt: string;
  vaultRelPath: string | null;
  /** Monotonic optimistic-concurrency revision (v0.7, prevents stale saves overwriting newer edits). */
  revision?: number;
}

export interface SaveLessonNoteInput {
  courseUrl: string;
  courseTitle: string;
  markdown: string;
  day?: string;
  expectedRevision?: number;
  clientSaveSeq?: number;
}

export interface SaveLessonNoteToVaultInput {
  courseUrl: string;
  subject: string;
  course: string;
  lesson: string;
  markdown: string;
  overwrite?: boolean;
  expectedHash?: string;
  /** Safe write strategy: default 'create' refuses silent overwrite if target exists with different content. */
  mode?: 'create' | 'new_copy' | 'overwrite';
}

export interface LessonNoteActionResult {
  ok: boolean;
  note?: LessonNoteRecord;
  relPath?: string;
  absPath?: string;
  conflict?: boolean;
  existingRelPath?: string;
  existingHash?: string;
  staleIgnored?: boolean;
  error?: string;
}
