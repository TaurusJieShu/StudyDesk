/**
 * Frozen v0.4 Cut-2 contract: PDF / PPT reading & normalized bbox excerpting.
 * Excerpts live in StudyDesk's private store (SQLite + assets) and can be
 * promoted into the unified "用户区待蒸馏任务" queue or converted into a
 * wrong question with full page + bbox anchor traceability.
 */

export type DocumentKind = 'pdf' | 'ppt' | 'pptx';

export interface NormalizedBBox {
  /** 0..1 normalized coordinates relative to rendered page dimensions. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DocumentRecord {
  id: string;
  kind: DocumentKind;
  title: string;
  subject: string;
  filePath: string;
  /** Converted PDF path if PPT/PPTX was rendered via soffice/qlmanage, else null. */
  convertedPdfPath: string | null;
  pageCount: number;
  lastPage: number;
  excerptCount: number;
  createdAt: string;
  updatedAt: string;
  /** Size+mtime fingerprint to detect replaced files at the same path. */
  sourceFingerprint?: string;
  /** True when only a cover preview (e.g. Quick Look) was rendered instead of full document conversion. */
  previewOnly?: boolean;
  /** True when total page count could not be determined accurately. */
  pageCountUnknown?: boolean;
  /** Revision of the converted PDF artifact (drives full-render cache keys). */
  conversionRevision?: string;
}

export interface DocumentPageRender {
  ok: boolean;
  docId: string;
  page: number;
  pageCount: number;
  width: number;
  height: number;
  /** Data URL or studydesk-asset:// URL of the rendered page PNG/JPEG. */
  imageUrl: string;
  /** Extracted plain text on this slide/page (best-effort, empty if scanned). */
  pageText: string;
  engine: string;
  /**
   * Immutable source snapshot used for this render. Pass it back as
   * `expectedSourceVersion` when saving an excerpt; older clients may omit it,
   * in which case the backend re-validates before saving.
   */
  sourceVersion?: string;
  previewOnly?: boolean;
  /**
   * Whether this exact page image can back a pixel crop. SVG/text-card
   * fallbacks and failed/non-PNG pages must return false so the reader never
   * collects a box that can only fail at save time (D08).
   */
  canCrop?: boolean;
  /** Human-readable reason shown in place when canCrop is false. */
  canCropReason?: string;
  /** Copy-paste setup hint (e.g. LibreOffice / rsvg-convert / PyMuPDF). */
  dependencyHint?: string;
  /** True when the document snapshot changed and the page must be reloaded. */
  reloadRequired?: boolean;
  errorKind?: 'password' | 'corrupt' | 'missing_tool' | 'other';
  error?: string;
}

export interface DocumentExcerpt {
  id: string;
  docId: string;
  docTitle: string;
  subject: string;
  page: number;
  bbox: NormalizedBBox;
  imageRelPath: string;
  imageUrl: string;
  note: string;
  quoteText: string;
  tags: string[];
  createdAt: string;
  sourceVersion?: string;
  /** Frozen page text associated with sourceVersion (absent for legacy excerpts). */
  sourcePageText?: string;
}

export interface PickDocumentResult {
  filePaths?: string[];
  canceled: boolean;
  filePath: string | null;
  fileName: string | null;
}

export interface ImportDocumentInput {
  filePath: string;
  subject?: string;
  title?: string;
}

export interface SaveDocumentExcerptInput {
  docId: string;
  page: number;
  bbox: NormalizedBBox;
  /**
   * Version captured from DocumentPageRender.sourceVersion. Optional for
   * backward compatibility, but once supplied it is strictly enforced.
   */
  expectedSourceVersion?: string;
  note?: string;
  quoteText?: string;
  tags?: string[];
}

export interface DocumentActionResult {
  ok: boolean;
  document?: DocumentRecord;
  error?: string;
}

export interface ExcerptActionResult {
  ok: boolean;
  excerpt?: DocumentExcerpt;
  error?: string;
  /** True when the document changed and the user must reload before saving. */
  reloadRequired?: boolean;
}

/** Narrow excerpt→Practice V3 conversion result (D02). */
export interface PromoteExcerptToPracticeV3Result {
  ok: boolean;
  /** Actual Practice V3 question id (new or existing duplicate). */
  questionId?: string;
  /** True when the question content already existed and was reused. */
  duplicate?: boolean;
  error?: string;
}

export interface PdfPptApi {
  pickDocument(): Promise<PickDocumentResult>;
  importDocument(input: ImportDocumentInput): Promise<DocumentActionResult>;
  listDocuments(): Promise<DocumentRecord[]>;
  deleteDocument(docId: string): Promise<{ ok: boolean; error?: string }>;
  renderPage(docId: string, page: number): Promise<DocumentPageRender>;
  saveExcerpt(input: SaveDocumentExcerptInput): Promise<ExcerptActionResult>;
  listExcerpts(docId?: string): Promise<DocumentExcerpt[]>;
  deleteExcerpt(excerptId: string): Promise<{ ok: boolean; error?: string }>;
  promoteToDistillTask(docId: string): Promise<{ ok: boolean; taskId?: string; error?: string }>;
  /**
   * Converts one saved excerpt into a default Practice V3 question. Only the
   * excerpt id crosses the IPC boundary; the main process resolves the page
   * image, uploads it to the V3 asset store and saves the question itself.
   */
  promoteExcerptToPracticeV3(excerptId: string): Promise<PromoteExcerptToPracticeV3Result>;
}
