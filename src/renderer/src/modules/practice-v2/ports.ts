import type { ModuleSurfaceMode } from '../../../../shared/modules';
import type { PracticeV2UiVersion } from '../../../../shared/practiceV2';
import type {
  DashboardV2,
  EvidenceNavigationReceiptV2,
  EvidenceResolutionV2,
  ExportSheetPreviewV2,
  ExportSheetV2Input,
  ExportSheetV2Result,
  OpenEvidenceV2Input,
  PaperProgressV2,
  PaperReviewV2,
  PracticeV2Api,
  PracticeV2Capabilities,
  PracticeV2Error,
  PracticeV2Page,
  PracticeV2Prefs,
  PracticeV2Result,
  QuestionDetailV2,
  QuestionListItemV2,
  ResolveEvidenceV2Input,
  RevealExportV2Input,
  RevealExportV2Result,
  SubmitAttemptV2Result
} from '../../../../shared/practiceV2';

/**
 * Frozen renderer-side ports for Track B (overview/focus) and Track C
 * (library/drawer/capture/export/host).
 *
 * The client is injected so both tracks can run against either the real IPC
 * preload bridge or the shared in-memory fixtures without touching `window`.
 */

export interface PracticeV2Client extends PracticeV2Api {
  readonly transport?: 'ipc' | 'mock';
  openEvidenceV2?: (input: OpenEvidenceV2Input) => Promise<EvidenceNavigationReceiptV2>;
  revealExportV2?: (input: RevealExportV2Input) => Promise<RevealExportV2Result>;
}

export interface PracticeV2ClientPorts {
  readonly client: PracticeV2Client;
  readonly capabilities: PracticeV2Capabilities;
}

export type PracticeV2MainView = 'overview' | 'library';

export type PracticeV2ViewRoute =
  | { name: 'overview' }
  | { name: 'library'; selectedQuestionId?: string | null }
  | { name: 'focus'; paperId: string }
  | { name: 'summary'; paperId: string };

export type PracticeV2OverlayKind = 'none' | 'capture' | 'export' | 'settings';
export type PracticeV2ConfirmKind = 'discard-focus' | 'switch-legacy' | null;
export type PracticeV2Layer = 'base' | 'drawer' | 'focus' | 'overlay' | 'confirm';

export type PracticeV2ShortcutScope =
  | 'overview'
  | 'library'
  | 'drawer'
  | 'focus-prompt'
  | 'focus-revealed'
  | 'summary'
  | 'capture'
  | 'export'
  | 'settings'
  | 'confirm';

export type PracticeV2ShortcutId =
  | 'view-overview'
  | 'view-library'
  | 'capture'
  | 'search'
  | 'select-toggle'
  | 'open-detail'
  | 'move-next'
  | 'move-prev'
  | 'confirm-answer'
  | 'score-1'
  | 'score-2'
  | 'score-3'
  | 'score-4'
  | 'pause'
  | 'scratchpad'
  | 'note'
  | 'evidence'
  | 'close-layer';

export const PRACTICE_V2_SHORTCUT_KEYS: Readonly<
  Partial<Record<PracticeV2ShortcutId, readonly string[]>>
> = {
  'view-overview': ['1'],
  'view-library': ['2'],
  capture: ['c'],
  search: ['/'],
  'select-toggle': ['x'],
  'open-detail': ['Enter'],
  'move-next': ['j'],
  'move-prev': ['k'],
  'confirm-answer': [' '],
  'score-1': ['1'],
  'score-2': ['2'],
  'score-3': ['3'],
  'score-4': ['4'],
  pause: ['p'],
  scratchpad: ['t'],
  note: ['n'],
  evidence: ['o'],
  'close-layer': ['Escape']
};

export interface PracticeV2ShortcutContext {
  scope: PracticeV2ShortcutScope;
  editableTarget: boolean;
  imeComposing: boolean;
  repeat: boolean;
  modifierPressed: boolean;
  nativeControlTarget: boolean;
  shortcutsSuspended: boolean;
}

export function isPracticeV2ShortcutAllowed(
  shortcut: PracticeV2ShortcutId,
  context: PracticeV2ShortcutContext
): boolean {
  if (
    context.shortcutsSuspended ||
    context.imeComposing ||
    context.repeat ||
    context.modifierPressed
  ) {
    return false;
  }
  if (shortcut === 'close-layer') return true;
  if (context.nativeControlTarget) return false;
  if (context.editableTarget) {
    return context.scope === 'focus-revealed' && shortcut === 'note';
  }
  if (context.scope === 'overview') {
    return (
      shortcut === 'view-overview' ||
      shortcut === 'view-library' ||
      shortcut === 'capture' ||
      shortcut === 'open-detail'
    );
  }
  if (context.scope === 'library' || context.scope === 'drawer') {
    return (
      shortcut === 'view-overview' ||
      shortcut === 'view-library' ||
      shortcut === 'capture' ||
      shortcut === 'search' ||
      shortcut === 'select-toggle' ||
      shortcut === 'open-detail' ||
      shortcut === 'move-next' ||
      shortcut === 'move-prev'
    );
  }
  if (context.scope === 'focus-prompt') {
    return (
      shortcut === 'confirm-answer' ||
      shortcut === 'pause' ||
      shortcut === 'scratchpad' ||
      shortcut === 'evidence'
    );
  }
  if (context.scope === 'focus-revealed') {
    return (
      shortcut === 'score-1' ||
      shortcut === 'score-2' ||
      shortcut === 'score-3' ||
      shortcut === 'score-4' ||
      shortcut === 'pause' ||
      shortcut === 'note' ||
      shortcut === 'evidence'
    );
  }
  if (context.scope === 'summary') {
    return shortcut === 'move-next' || shortcut === 'move-prev';
  }
  return false;
}

export interface PracticeV2LayerSnapshot {
  route: PracticeV2ViewRoute;
  overlay: PracticeV2OverlayKind;
  confirm: PracticeV2ConfirmKind;
  drawerOpen: boolean;
}

export const PRACTICE_V2_LAYER_PRIORITY: readonly PracticeV2Layer[] = [
  'confirm',
  'overlay',
  'drawer',
  'focus',
  'base'
];

export function resolvePracticeV2TopLayer(snapshot: PracticeV2LayerSnapshot): PracticeV2Layer {
  if (snapshot.confirm) return 'confirm';
  if (snapshot.overlay !== 'none') return 'overlay';
  if (snapshot.route.name === 'focus') return 'focus';
  if (snapshot.drawerOpen) return 'drawer';
  return 'base';
}

export function resolvePracticeV2ShortcutScope(
  snapshot: PracticeV2LayerSnapshot,
  focusPhase: 'prompt' | 'revealed'
): PracticeV2ShortcutScope {
  const topLayer = resolvePracticeV2TopLayer(snapshot);
  if (topLayer === 'confirm') return 'confirm';
  if (snapshot.overlay === 'capture') return 'capture';
  if (snapshot.overlay === 'export') return 'export';
  if (snapshot.overlay === 'settings') return 'settings';
  if (topLayer === 'focus') {
    return focusPhase === 'revealed' ? 'focus-revealed' : 'focus-prompt';
  }
  if (topLayer === 'drawer') return 'drawer';
  if (snapshot.route.name === 'summary') return 'summary';
  if (snapshot.route.name === 'library') return 'library';
  return 'overview';
}

export function canOpenPracticeV2Overlay(
  snapshot: PracticeV2LayerSnapshot,
  overlay: Exclude<PracticeV2OverlayKind, 'none'>
): boolean {
  if (snapshot.confirm) return false;
  if (snapshot.route.name === 'focus' || snapshot.route.name === 'summary') return false;
  if (snapshot.overlay !== 'none') return snapshot.overlay === overlay;
  return true;
}

export function canOpenPracticeV2Drawer(snapshot: PracticeV2LayerSnapshot): boolean {
  if (snapshot.confirm) return false;
  if (snapshot.overlay !== 'none') return false;
  return snapshot.route.name === 'library';
}

export type PracticeV2PauseReason = 'manual' | 'blur' | 'hidden' | 'overlay' | 'evidence';

export interface PracticeV2SelectionState {
  ids: string[];
  anchorId: string | null;
}

export interface PracticeV2DrawerState {
  open: boolean;
  questionId: string | null;
  returnFocusKey: string | null;
  loading: boolean;
  detail: QuestionDetailV2 | null;
}

export interface PracticeV2OverlayState {
  kind: PracticeV2OverlayKind;
  returnFocusKey: string | null;
}

export interface PracticeV2ConfirmState {
  kind: PracticeV2ConfirmKind;
  returnFocusKey: string | null;
}

export interface PracticeV2FocusState {
  paper: PaperProgressV2 | null;
  currentQuestionId: string | null;
  phase: 'prompt' | 'revealed';
  paused: boolean;
  pauseReasons: PracticeV2PauseReason[];
  activeElapsedMs: number;
  draftAnswer: string;
  draftScratchpad: string;
  selectedOptions: string[];
  autoHesitationVisible: boolean;
  userDismissedHesitation: boolean;
  saveState: 'idle' | 'saving' | 'error';
  pendingSubmitRequestId: string | null;
  lastSubmit: SubmitAttemptV2Result | null;
}

export interface PracticeV2LoadingState {
  dashboard: boolean;
  library: boolean;
  detail: boolean;
  focus: boolean;
  exportPreview: boolean;
  exportWrite: boolean;
}

export interface PracticeV2AppState {
  mainView: PracticeV2MainView;
  route: PracticeV2ViewRoute;
  dashboard: DashboardV2 | null;
  libraryPage: PracticeV2Page<QuestionListItemV2> | null;
  selection: PracticeV2SelectionState;
  drawer: PracticeV2DrawerState;
  overlay: PracticeV2OverlayState;
  confirm: PracticeV2ConfirmState;
  focus: PracticeV2FocusState;
  prefs: PracticeV2Prefs;
  exportPreview: ExportSheetPreviewV2 | null;
  loading: PracticeV2LoadingState;
  error: PracticeV2Error | null;
  revision: number;
}

export interface PracticeV2NavigationPort {
  resumePaper(paperId: string): Promise<PracticeV2Result<PaperProgressV2>>;
  pauseAndExitFocus(): Promise<void>;
  openEvidence(input: ResolveEvidenceV2Input): Promise<PracticeV2Result<EvidenceResolutionV2>>;
  requestExport(input: ExportSheetV2Input): Promise<PracticeV2Result<ExportSheetV2Result>>;
}

export interface PracticeV2HostProps {
  client: PracticeV2Client;
  surfaceMode: ModuleSurfaceMode;
  uiVersion?: PracticeV2UiVersion;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
  onRevealPath?: (targetPath: string) => void;
  onDetachWindow?: () => void;
}

export const PRACTICE_V2_TEST_IDS = {
  root: 'practice-v2-module',
  overview: 'practice-v2-overview',
  library: 'practice-v2-library',
  focus: 'practice-v2-focus',
  summary: 'practice-v2-summary',
  drawer: 'practice-v2-drawer',
  captureModal: 'practice-v2-capture-modal',
  exportModal: 'practice-v2-export-modal',
  settingsPopover: 'practice-v2-settings-popover'
} as const;

export const PRACTICE_V2_ROOT_CLASS = 'practice-v2';
export const PRACTICE_V2_HOST_SWITCH_CLASS = 'practice-host__switch';

export interface PracticeV2SummaryViewData {
  review: PaperReviewV2;
  continueLabel: string | null;
}
