/**
 * Local Knowledge Base & optional OpenAI-compatible Embedding index contract.
 * Indexed chunks come from Vault finished notes, per-lesson foreground Markdown
 * notes, captured course transcripts, and PDF/PPT excerpts. Exposed via local
 * HTTP + MCP tool `search_knowledge_base` so external Agents can query across
 * lessons.
 */
export interface KbStatus {
  chunkCount: number;
  noteCount: number;
  lessonNoteCount: number;
  transcriptCount: number;
  embeddingConfigured: boolean;
  embeddingModel: string;
  embeddedChunkCount: number;
  lastIndexedAt: string | null;
  embeddingDimensions?: number | null;
  embeddingEndpointKey?: string | null;
  dimensionMismatch?: boolean;
  pdfExcerptCount?: number;
  ftsEnabled?: boolean;
}

export interface KbSearchHit {
  id: string;
  kind: 'vault_note' | 'lesson_note' | 'transcript' | 'pdf_excerpt';
  title: string;
  snippet: string;
  score: number;
  sourcePath: string;
  lessonKey: string | null;
  courseUrl: string | null;
  mode: 'embedding' | 'keyword';
  docId?: string | null;
  page?: number | null;
  anchorSeconds?: number | null;
  matchedTerms?: string[];
}

export interface KbSearchResult {
  ok: boolean;
  mode: 'embedding' | 'keyword';
  hits: KbSearchHit[];
  error?: string;
}

export interface KbReindexResult {
  ok: boolean;
  status: KbStatus;
  embeddedNew: number;
  warning?: string;
  error?: string;
}
