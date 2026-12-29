import type { DistillTaskStatus } from './tasks';

/**
 * Frozen IPC channel names for the StudyDesk 「研习案头」 home refactor.
 * Every channel is registered through the main-process `trustedIpc` registrar
 * with an explicit workbench/module role policy.
 */
export const DESK_IPC_CHANNELS = {
  snapshot: 'desk:snapshot',
  listProjectSummaries: 'desk:list-project-summaries',
  pickLocal: 'desk:pick-local',
  listVaultVideos: 'desk:list-vault-videos',
  addBatch: 'desk:add-batch',
  updateItem: 'desk:update-item',
  hideItem: 'desk:hide-item',
  moveItems: 'desk:move-items',
  refreshTitle: 'desk:refresh-title',
  saveProject: 'desk:save-project',
  archiveProject: 'desk:archive-project',
  startDistill: 'desk:start-distill',
  openSource: 'desk:open-source',
  openNote: 'desk:open-note'
} as const;

export type DeskIpcChannel = (typeof DESK_IPC_CHANNELS)[keyof typeof DESK_IPC_CHANNELS];

export const DESK_IPC_CHANNEL_LIST: readonly DeskIpcChannel[] = Object.values(DESK_IPC_CHANNELS);

export const DESK_ERROR_CODES = {
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_URL: 'INVALID_URL',
  SHORT_LINK_REJECTED: 'SHORT_LINK_REJECTED',
  INVALID_LOCAL_VIDEO: 'INVALID_LOCAL_VIDEO',
  INVALID_PICK_TOKEN: 'INVALID_PICK_TOKEN',
  PICK_TOKEN_EXPIRED: 'PICK_TOKEN_EXPIRED',
  INVALID_VAULT_VIDEO: 'INVALID_VAULT_VIDEO',
  ALREADY_DISTILLED: 'ALREADY_DISTILLED',
  NOTE_MISSING: 'NOTE_MISSING',
  NOTE_CONFLICT: 'NOTE_CONFLICT',
  NO_NOTE: 'NO_NOTE',
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  PROJECT_ARCHIVED: 'PROJECT_ARCHIVED',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  NOT_READY: 'NOT_READY',
  YTDLP_MISSING: 'YTDLP_MISSING',
  INTERNAL_ERROR: 'INTERNAL_ERROR'
} as const;

export type DeskErrorCode = (typeof DESK_ERROR_CODES)[keyof typeof DESK_ERROR_CODES];

export const DESK_LIMITS = {
  MAX_BATCH_ENTRIES: 200,
  MAX_PASTED_LINES: 500,
  MAX_TEXT_BYTES: 1024 * 1024,
  MAX_LINE_CHARS: 10000,
  MAX_TITLE_CHARS: 500,
  MAX_PROJECT_NAME_CHARS: 120,
  MAX_PROJECT_GOAL_CHARS: 1000,
  MAX_ID_CHARS: 200,
  MAX_PICK_PATHS: 32,
  LOCAL_PICK_TOKEN_TTL_MS: 2 * 60 * 1000
} as const;

export type DeskProjectColor = 0 | 1 | 2 | 3 | 4;

export interface StudyProject {
  id: string;
  name: string;
  goal: string | null;
  color: DeskProjectColor;
  /** Local calendar date `YYYY-MM-DD`. */
  startDate: string | null;
  /** Local calendar date `YYYY-MM-DD`, never earlier than `startDate`. */
  targetDate: string | null;
  sortOrder: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StudyProjectProgress extends StudyProject {
  /** Every visible desk item assigned to this project (hidden items excluded). */
  totalCount: number;
  /** Checked Todo items + videos confirmed by a verified finished note. */
  doneCount: number;
  /** `doneCount / totalCount`, or 0 when the project has no visible items. */
  progress: number;
}

export type DeskItemKind = 'web_video' | 'local_video' | 'todo';

export type DeskItemStatus =
  | 'todo_open'
  | 'todo_done'
  | 'video_waiting'
  | 'video_queued'
  | 'video_preparing'
  | 'video_ready_for_agent'
  | 'video_distilled'
  | 'video_distilled_note_missing'
  | 'video_distilled_conflict'
  | 'video_failed'
  | 'video_cancelled';

export interface StudyDeskItem {
  id: string;
  kind: DeskItemKind;
  title: string;
  projectId: string | null;
  projectName: string | null;
  projectColor: DeskProjectColor | null;
  projectArchived: boolean;
  sourceKey: string | null;
  sourceUrl: string | null;
  localPath: string | null;
  vaultRelPath: string | null;
  relativeDir: string | null;
  sha256: string | null;
  bytes: number | null;
  taskId: string | null;
  packId: string | null;
  /** Only a Vault-scan-verified binding is exposed; stale stored paths are hidden. */
  noteRelPath: string | null;
  distilledAt: string | null;
  todoDoneAt: string | null;
  dueDate: string | null;
  sortOrder: number;
  hidden: boolean;
  claimId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Derived from linked task / distilled credential / verified note. */
  status: DeskItemStatus;
  linkedTaskStatus: DistillTaskStatus | null;
  linkedTaskError: string | null;
  /** Todo checked or video confirmed by a verified finished note. */
  completed: boolean;
  /** Distilled but no verified note binding could be found. */
  noteMissing: boolean;
  /** Finished note binding is ambiguous, mismatched, or duplicated. */
  noteConflict: boolean;
}

export interface StudyDeskSnapshotCounts {
  visibleItems: number;
  openTodos: number;
  confirmedVideos: number;
  missingNotes: number;
  noteConflicts: number;
  unprojected: number;
}

export interface StudyDeskSnapshot {
  generatedAt: string;
  /** Active (non-archived) projects with denominator/numerator progress. */
  projects: StudyProjectProgress[];
  archivedProjects: StudyProject[];
  /** All visible (`hidden = 0`) desk items. */
  items: StudyDeskItem[];
  counts: StudyDeskSnapshotCounts;
  warnings: string[];
}

/** Minimal read-only project metadata for project pickers, including archived names. */
export interface DeskProjectSummary {
  id: string;
  name: string;
  archivedAt: string | null;
}

export type DeskBatchEntryKind = 'auto' | 'todo' | 'web_video' | 'local_video' | 'vault_video';

export interface DeskBatchEntryInput {
  kind?: DeskBatchEntryKind;
  /** Pasted text or URL for auto/todo/web_video entries. */
  text?: string;
  /** Explicit URL for web_video entries. */
  url?: string;
  title?: string;
  dueDate?: string | null;
  /** Opaque managed Vault video id returned by `desk:list-vault-videos`. */
  vaultVideoId?: string;
  /** Short-lived one-time token returned by `desk:pick-local`. */
  localPickToken?: string;
}

export interface DeskBatchAddInput {
  entries?: DeskBatchEntryInput[];
  /** Multi-line paste: each non-empty line becomes a web video, Todo, or invalid link. */
  text?: string;
  lines?: string[];
  /** `null` means 未归类. */
  projectId?: string | null;
  newProjectName?: string | null;
  dueDate?: string | null;
  vaultVideoId?: string | null;
  vaultVideoIds?: string[];
  /** Token(s) from `desk:pick-local`; raw paths and hashes are never accepted. */
  localPickToken?: string | null;
  localPickTokens?: string[];
}

export type DeskBatchOutcome =
  | 'added'
  | 'skippedDistilled'
  | 'skippedDuplicate'
  | 'linkedExisting'
  | 'invalid'
  | 'needsVerification';

export interface DeskBatchAddDetail {
  index: number;
  outcome: DeskBatchOutcome;
  kind: DeskItemKind | null;
  title: string | null;
  /** Sanitized display label (never a credential-bearing URL or raw local path). */
  label: string | null;
  itemId?: string;
  taskId?: string;
  candidateTaskIds?: string[];
  sourceKey?: string;
  noteRelPath?: string;
  noteMissing?: boolean;
  noteConflict?: boolean;
  retryable?: boolean;
  reason: string;
  message: string;
}

export interface DeskBatchAddResult {
  ok: boolean;
  code?: DeskErrorCode;
  error?: string;
  added: number;
  skippedDistilled: number;
  skippedDuplicate: number;
  linkedExisting: number;
  invalid: number;
  needsVerification: number;
  details: DeskBatchAddDetail[];
  createdProjectId?: string | null;
}

export interface DeskUpdateItemInput {
  id: string;
  title?: string;
  projectId?: string | null;
  dueDate?: string | null;
  sortOrder?: number;
  todoDone?: boolean;
}

export interface DeskHideItemInput {
  itemId: string;
}

export interface DeskSaveProjectInput {
  id?: string;
  name: string;
  goal?: string | null;
  color?: DeskProjectColor;
  startDate?: string | null;
  targetDate?: string | null;
  sortOrder?: number;
}

export interface DeskArchiveProjectInput {
  projectId: string;
}

export interface DeskErrorResult {
  ok: false;
  code: DeskErrorCode;
  error: string;
}

export type DeskUpdateItemResult = { ok: true; item: StudyDeskItem } | DeskErrorResult;

export type DeskHideItemResult = { ok: true; itemId: string } | DeskErrorResult;

export type DeskSaveProjectResult = { ok: true; project: StudyProject } | DeskErrorResult;

export type DeskArchiveProjectResult = { ok: true; project: StudyProject } | DeskErrorResult;

export interface DeskPickLocalResult {
  ok: boolean;
  canceled?: boolean;
  token?: string;
  fileCount?: number;
  expiresAt?: string;
  error?: string;
  code?: DeskErrorCode;
}

export interface DeskVaultVideoOption {
  /** Opaque managed id; never a path or filesystem hash. */
  id: string;
  /** POSIX display name relative to `<vault>/media/videos`. */
  displayName: string;
}

export type DeskVaultVideoListResult =
  { ok: true; videos: DeskVaultVideoOption[] } | DeskErrorResult;

export interface DeskOpenSourceTarget {
  itemId: string;
  kind: 'web_video' | 'local_video';
  title: string;
  sourceKey: string | null;
  sourceUrl: string | null;
  /** Main-process only; resolved from STORED item data, never renderer input. */
  localPath: string | null;
  vaultRelPath: string | null;
}

export interface DeskOpenNoteTarget {
  itemId: string;
  taskId: string;
  packId: string;
  relPath: string;
  vaultRoot: string;
  title: string;
}

export interface DeskStartDistillTarget {
  itemId: string;
  kind: 'web_video' | 'local_video';
  title: string;
  projectId: string | null;
  sourceKey: string;
  sourceUrl: string | null;
  localPath: string | null;
  vaultRelPath: string | null;
  sha256: string | null;
  bytes: number | null;
  /** Existing active/retryable task to reuse instead of creating a duplicate. */
  relativeDir?: string | null;
  existingTaskId: string | null;
  activeTaskIds?: string[];
  retryable: boolean;
}

export type DeskActionHookResult =
  | { ok: true; itemId?: string; taskId?: string; packId?: string | null }
  | { ok: false; error: string; code?: DeskErrorCode };

export interface DeskStartDistillResult {
  ok: boolean;
  itemId?: string;
  taskId?: string;
  packId?: string | null;
  reused?: boolean;
  warning?: string;
  noteRelPath?: string;
  noteMissing?: boolean;
  error?: string;
  code?: DeskErrorCode;
}

export type DeskItemActionResolution =
  | { ok: true; target: DeskOpenSourceTarget | DeskOpenNoteTarget | DeskStartDistillTarget }
  | DeskErrorResult;

/**
 * Main -> renderer notification channels for the home desk. These are one-way
 * events (never registered as request handlers), so they stay outside the
 * frozen `DESK_IPC_CHANNELS` above.
 */
export const DESK_EVENT_CHANNELS = {
  changed: 'study-desk:changed',
  action: 'study-desk:action'
} as const;

export type DeskChangedReason = 'tasks' | 'notes' | 'desk';

export interface DeskChangedEvent {
  reason: DeskChangedReason;
}

export type DeskActionEvent =
  | {
      type: 'open-source';
      kind: 'web_video';
      itemId: string;
      url: string;
    }
  | {
      type: 'open-note';
      itemId: string;
      relPath: string;
      title?: string;
    };

/**
 * Renderer-facing client. Every method maps 1:1 to a `desk:*` channel; the
 * component never touches raw paths, hashes, or completion state.
 */
export interface DeskHomeClient {
  getSnapshot(): Promise<StudyDeskSnapshot>;
  listProjectSummaries(): Promise<DeskProjectSummary[]>;
  pickLocal(options?: { mode?: 'files' | 'directory' }): Promise<DeskPickLocalResult>;
  listVaultVideos(): Promise<DeskVaultVideoListResult>;
  addBatch(input: DeskBatchAddInput): Promise<DeskBatchAddResult>;
  updateItem(input: DeskUpdateItemInput): Promise<DeskUpdateItemResult>;
  hideItem(itemId: string): Promise<DeskHideItemResult>;
  moveItems(input: {
    itemIds: string[];
    projectId: string | null;
  }): Promise<{ ok: true; moved: number } | DeskErrorResult>;
  refreshTitle(input: { itemId: string }): Promise<{ ok: true; queued: boolean } | DeskErrorResult>;
  saveProject(input: DeskSaveProjectInput): Promise<DeskSaveProjectResult>;
  archiveProject(projectId: string): Promise<DeskArchiveProjectResult>;
  startDistill(itemId: string): Promise<DeskStartDistillResult>;
  openSource(itemId: string): Promise<DeskActionHookResult>;
  openNote(itemId: string): Promise<DeskActionHookResult>;
}

export interface DeskBridgeApi extends DeskHomeClient {
  onChanged(listener: (event: DeskChangedEvent) => void): () => void;
  onAction(listener: (event: DeskActionEvent) => void): () => void;
}

/**
 * Structural shape of `window.studyDesk.desk` (also accepts the current
 * `window.studydesk.desk` bridge). A bridge may expose named methods or a
 * single `invoke(channel, ...args)` function.
 */
export interface DeskWindowBridge {
  snapshot?: () => Promise<unknown> | unknown;
  getSnapshot?: () => Promise<unknown> | unknown;
  listProjectSummaries?: () => Promise<unknown> | unknown;
  pickLocal?: (options?: { mode?: 'files' | 'directory' }) => Promise<unknown> | unknown;
  listVaultVideos?: () => Promise<unknown> | unknown;
  addBatch?: (input: DeskBatchAddInput) => Promise<unknown> | unknown;
  updateItem?: (input: DeskUpdateItemInput) => Promise<unknown> | unknown;
  hideItem?: (itemId: string) => Promise<unknown> | unknown;
  moveItems?: (input: {
    itemIds: string[];
    projectId: string | null;
  }) => Promise<unknown> | unknown;
  refreshTitle?: (input: { itemId: string }) => Promise<unknown> | unknown;
  saveProject?: (input: DeskSaveProjectInput) => Promise<unknown> | unknown;
  archiveProject?: (projectId: string) => Promise<unknown> | unknown;
  startDistill?: (itemId: string) => Promise<unknown> | unknown;
  openSource?: (itemId: string) => Promise<unknown> | unknown;
  openNote?: (itemId: string) => Promise<unknown> | unknown;
  onChanged?: (listener: (event: DeskChangedEvent) => void) => () => void;
  onAction?: (listener: (event: DeskActionEvent) => void) => () => void;
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown> | unknown;
}
