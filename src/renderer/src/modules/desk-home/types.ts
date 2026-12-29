/**
 * Renderer view-model types for the StudyDesk 「研习案头」 home refactor.
 *
 * Contract types are re-exported from `src/shared/studyDeskHomeContract.ts` so
 * the main process, preload bridge and renderer always share one definition.
 */
export {
  DESK_ERROR_CODES,
  DESK_EVENT_CHANNELS,
  DESK_IPC_CHANNELS,
  DESK_IPC_CHANNEL_LIST,
  DESK_LIMITS
} from '../../../../shared/studyDeskHomeContract';

export type {
  DeskActionEvent,
  DeskActionHookResult,
  DeskArchiveProjectInput,
  DeskArchiveProjectResult,
  DeskBatchAddDetail,
  DeskBatchAddResult,
  DeskBatchEntryInput,
  DeskBatchEntryKind,
  DeskBatchOutcome,
  DeskBridgeApi,
  DeskChangedEvent,
  DeskChangedReason,
  DeskErrorCode,
  DeskErrorResult,
  DeskHideItemInput,
  DeskHideItemResult,
  DeskIpcChannel,
  DeskItemActionResolution,
  DeskItemKind,
  DeskItemStatus,
  DeskOpenNoteTarget,
  DeskOpenSourceTarget,
  DeskPickLocalResult,
  DeskProjectColor,
  DeskProjectSummary,
  DeskSaveProjectInput,
  DeskSaveProjectResult,
  DeskStartDistillResult,
  DeskStartDistillTarget,
  DeskUpdateItemInput,
  DeskUpdateItemResult,
  DeskVaultVideoListResult,
  DeskVaultVideoOption,
  DeskWindowBridge,
  StudyDeskSnapshotCounts,
  StudyProject,
  StudyProjectProgress
} from '../../../../shared/studyDeskHomeContract';

export type DeskFilter = 'open' | 'today' | 'all' | 'video' | 'todo' | 'done';

export type DeskPrimaryActionKind = 'toggle' | 'distill' | 'open-source' | 'open-note';

export interface DeskPrimaryAction {
  kind: DeskPrimaryActionKind;
  label: string;
  disabled: boolean;
  disabledReason: string | null;
}

export type DeskItemStatusTone = 'neutral' | 'positive' | 'warning' | 'danger';

export interface DeskItemStatusDescription {
  label: string;
  tone: DeskItemStatusTone;
}

export interface ProjectTimelineScale {
  startDate: string;
  endDate: string;
  startDay: number;
  endDay: number;
}

export interface ProjectDateRangePercent {
  left: number;
  width: number;
}

export interface IntakeLineClassification {
  kind: 'empty' | 'todo' | 'web_video' | 'invalid';
  text?: string;
  sourceKey?: string;
  sourceUrl?: string;
  canonicalUrl?: string;
  title?: string;
  label?: string;
  reason?: string;
  message?: string;
}

export interface IntakeLineAnalysis extends IntakeLineClassification {
  /** 1-based physical line number in the pasted text. */
  lineNumber: number;
  raw: string;
}

export interface IntakeAnalysis {
  lines: IntakeLineAnalysis[];
  videoCount: number;
  todoCount: number;
  invalidCount: number;
}

import type {
  DeskHomeClient as BaseClient,
  DeskBatchAddInput as BaseBatch,
  StudyDeskItem as BaseItem,
  StudyDeskSnapshot as BaseSnapshot,
  DeskErrorResult
} from '../../../../shared/studyDeskHomeContract';
export type StudyDeskItem = BaseItem & {
  relativeDir?: string | null;
  linkedTaskError?: string | null;
};
export type StudyDeskSnapshot = Omit<BaseSnapshot, 'items'> & { items: StudyDeskItem[] };
export type DeskBatchAddInput = BaseBatch & { newProjectName?: string | null };
export type DeskHomeClient = Omit<BaseClient, 'pickLocal' | 'addBatch' | 'getSnapshot'> & {
  getSnapshot(): Promise<StudyDeskSnapshot>;
  pickLocal(options?: { mode?: 'files' | 'directory' }): ReturnType<BaseClient['pickLocal']>;
  addBatch(input: DeskBatchAddInput): ReturnType<BaseClient['addBatch']>;
  moveItems?(input: {
    itemIds: string[];
    projectId: string | null;
  }): Promise<{ ok: true; moved: number } | DeskErrorResult>;
  refreshTitle?(input: {
    itemId: string;
  }): Promise<{ ok: true; queued: boolean } | DeskErrorResult>;
};
