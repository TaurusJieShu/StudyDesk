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
  DeskBatchAddInput,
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
  DeskHomeClient,
  DeskIpcChannel,
  DeskItemActionResolution,
  DeskItemKind,
  DeskItemStatus,
  DeskOpenNoteTarget,
  DeskOpenSourceTarget,
  DeskPickLocalResult,
  DeskProjectColor,
  DeskSaveProjectInput,
  DeskSaveProjectResult,
  DeskStartDistillResult,
  DeskStartDistillTarget,
  DeskUpdateItemInput,
  DeskUpdateItemResult,
  DeskVaultVideoListResult,
  DeskVaultVideoOption,
  DeskWindowBridge,
  StudyDeskItem,
  StudyDeskSnapshot,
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
