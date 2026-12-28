import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode
} from 'react';
import type {
  DashboardV2,
  EvidenceResolutionV2,
  ExportSheetSourceV2,
  OpenEvidenceV2Input,
  PaperReviewItemV2,
  PaperReviewV2,
  PracticeV2Error,
  QuestionListItemV2,
  ResolveEvidenceV2Input
} from '../../../../shared/practiceV2';
import { PopoutIcon } from '../../ui/Icons';
import {
  PRACTICE_V2_TEST_IDS,
  canOpenPracticeV2Overlay,
  isPracticeV2ShortcutAllowed,
  resolvePracticeV2ShortcutScope,
  type PracticeV2Client,
  type PracticeV2HostProps,
  type PracticeV2LayerSnapshot,
  type PracticeV2OverlayKind,
  type PracticeV2ShortcutContext,
  type PracticeV2ShortcutId,
  type PracticeV2ViewRoute
} from './ports';
import {
  LibraryView,
  type LibraryViewHandle,
  type PracticeV2LibrarySelectionInfo
} from './components/LibraryView';
import { FastCaptureModal } from './components/FastCaptureModal';
import { ExportSheetModal, type ExportSheetScopeOption } from './components/ExportSheetModal';
import { FocusPracticeView as DefaultFocusPracticeView } from './components/FocusPracticeView';
import { OverviewView as DefaultOverviewView } from './components/OverviewView';
import { SessionSummaryView as DefaultSessionSummaryView } from './components/SessionSummaryView';
import { usePracticeV2, type UsePracticeV2Result } from './state/usePracticeV2';

type SurfaceMode = PracticeV2HostProps['surfaceMode'];
type ToastHandler = NonNullable<PracticeV2HostProps['onToast']>;

export interface PracticeV2OverviewViewProps {
  client: PracticeV2Client;
  surfaceMode: SurfaceMode;
  revision: number;
  dashboard: DashboardV2 | null;
  loading: boolean;
  error: PracticeV2Error | null;
  busy: boolean;
  practice: UsePracticeV2Result;
  onOpenLibrary: () => void;
  onOpenCapture: () => void;
  onOpenExport: () => void;
  onStartFocus: (paperId: string) => void;
  onOpenSummary: (paperId: string) => void;
  onToast?: ToastHandler;
}

export interface PracticeV2FocusPracticeViewProps {
  client: PracticeV2Client;
  surfaceMode: SurfaceMode;
  paperId: string;
  revision: number;
  practice: UsePracticeV2Result;
  onExit: () => void;
  onOpenSummary: (paperId: string) => void;
  onOpenEvidence: (resolution: EvidenceResolutionV2) => void | Promise<unknown>;
  onToast?: ToastHandler;
}

export interface PracticeV2SessionSummaryViewProps {
  client: PracticeV2Client;
  surfaceMode: SurfaceMode;
  paperId: string;
  revision: number;
  review: PaperReviewV2 | null;
  loading: boolean;
  error: PracticeV2Error | null;
  busy: boolean;
  onBackToOverview: () => void;
  onOpenLibrary: () => void;
  onOpenFocus: (paperId: string) => void;
  onOpenExport: (paperId: string) => void;
  onOpenEvidence: (item: PaperReviewItemV2) => void | Promise<unknown>;
  onToast?: ToastHandler;
}

export interface PracticeV2ViewComponents {
  OverviewView?: ComponentType<PracticeV2OverviewViewProps>;
  FocusPracticeView?: ComponentType<PracticeV2FocusPracticeViewProps>;
  SessionSummaryView?: ComponentType<PracticeV2SessionSummaryViewProps>;
}

export interface PracticeV2ViewSlots {
  overview?: ReactNode;
  focus?: ReactNode;
  summary?: ReactNode;
}

export interface PracticeV2ModuleProps extends PracticeV2HostProps {
  components?: PracticeV2ViewComponents;
  slots?: PracticeV2ViewSlots;
  initialRoute?: PracticeV2ViewRoute;
  onOpenEvidence?: (input: OpenEvidenceV2Input | ResolveEvidenceV2Input) => void | Promise<void>;
  onNavigateEvidence?: (resolution: EvidenceResolutionV2) => void | Promise<unknown>;
}

interface ExportRequestState {
  initialSource: ExportSheetSourceV2;
  scopeOptions: ExportSheetScopeOption[];
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return (
    tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(element.isContentEditable)
  );
}

function isNativeControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as Partial<HTMLElement>;
  const tag = element.tagName?.toLowerCase();
  return isEditableTarget(target) || tag === 'button' || tag === 'a';
}

export function PracticeV2Module({
  client,
  surfaceMode,
  onToast,
  onRevealPath,
  onDetachWindow,
  components,
  slots,
  initialRoute,
  onOpenEvidence,
  onNavigateEvidence
}: PracticeV2ModuleProps): ReactElement {
  const practice = usePracticeV2(client, {
    surfaceMode,
    autoLoadDashboard: true
  });
  const [route, setRoute] = useState<PracticeV2ViewRoute>(initialRoute ?? { name: 'overview' });
  const [overlay, setOverlay] = useState<PracticeV2OverlayKind>('none');
  const [exportRequest, setExportRequest] = useState<ExportRequestState | null>(null);
  const [libraryItems, setLibraryItems] = useState<QuestionListItemV2[]>([]);
  const [librarySelectedIds, setLibrarySelectedIds] = useState<string[]>([]);
  const [libraryDrawerOpen, setLibraryDrawerOpen] = useState(false);
  const [libraryEditing, setLibraryEditing] = useState(false);
  const [revision, setRevision] = useState(0);

  const libraryRef = useRef<LibraryViewHandle | null>(null);
  const overlayReturnFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const routeRef = useRef(route);
  routeRef.current = route;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (restoreFocusTimerRef.current !== null) {
        clearTimeout(restoreFocusTimerRef.current);
        restoreFocusTimerRef.current = null;
      }
    };
  }, []);

  const controllerRouteRef = useRef<PracticeV2ViewRoute>(practice.route);
  useEffect(() => {
    if (practice.route === controllerRouteRef.current) return;
    controllerRouteRef.current = practice.route;
    if (practice.route.name === 'focus' || practice.route.name === 'summary') {
      libraryRef.current?.closeDrawer();
      setRoute(practice.route);
      return;
    }
    const shellRoute = routeRef.current.name;
    if (shellRoute === 'focus' || shellRoute === 'summary') {
      setRoute({ name: 'overview' });
    }
  }, [practice.route, practice.revision]);

  useEffect(() => {
    if (practice.dashboardError && routeRef.current.name === 'overview') {
      onToast?.('error', practice.dashboardError.message);
    }
  }, [practice.dashboardError, onToast]);

  const snapshot = useMemo<PracticeV2LayerSnapshot>(
    () => ({
      route,
      overlay,
      confirm: null,
      drawerOpen: libraryDrawerOpen
    }),
    [route, overlay, libraryDrawerOpen]
  );
  const canCapture = canOpenPracticeV2Overlay(snapshot, 'capture');
  const canExport = canOpenPracticeV2Overlay(snapshot, 'export');

  const rememberOverlayFocus = useCallback((): void => {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    overlayReturnFocusRef.current = active instanceof HTMLElement ? active : null;
  }, []);

  const restoreOverlayFocus = useCallback((): void => {
    const target = overlayReturnFocusRef.current;
    overlayReturnFocusRef.current = null;
    if (!target || typeof target.focus !== 'function') return;
    if (restoreFocusTimerRef.current !== null) {
      clearTimeout(restoreFocusTimerRef.current);
    }
    restoreFocusTimerRef.current = globalThis.setTimeout(() => {
      restoreFocusTimerRef.current = null;
      if (target.isConnected !== false) target.focus();
    }, 0);
  }, []);

  const goOverview = useCallback((): void => {
    libraryRef.current?.closeDrawer();
    const currentRoute = routeRef.current;
    if (currentRoute.name === 'focus' || currentRoute.name === 'summary') {
      void practice.returnToOverview().then((ok) => {
        if (ok) setRoute({ name: 'overview' });
      });
      return;
    }
    setRoute({ name: 'overview' });
    void practice.refreshAfterMutation();
  }, [practice]);

  const goLibrary = useCallback(
    (questionId?: string | null): void => {
      if (routeRef.current.name === 'library' && questionId) {
        libraryRef.current?.openQuestion(questionId);
        return;
      }
      if (routeRef.current.name === 'focus' || routeRef.current.name === 'summary') {
        void practice.returnToOverview();
      }
      setRoute({ name: 'library', selectedQuestionId: questionId ?? null });
    },
    [practice]
  );

  const goFocus = useCallback(
    async (paperId: string): Promise<void> => {
      libraryRef.current?.closeDrawer();
      setRoute({ name: 'focus', paperId });
      const resumed = await practice.resumePaper(paperId);
      if (!resumed) {
        onToast?.('error', practice.focusLoadError?.message ?? '练习卷载入失败');
        setRoute({ name: 'overview' });
      }
    },
    [onToast, practice]
  );

  const goSummary = useCallback(
    (paperId: string): void => {
      setRoute({ name: 'summary', paperId });
      void practice.loadSummary(paperId);
    },
    [practice]
  );

  const openCapture = useCallback((): void => {
    const current: PracticeV2LayerSnapshot = {
      route: routeRef.current,
      overlay,
      confirm: null,
      drawerOpen: libraryDrawerOpen
    };
    if (!canOpenPracticeV2Overlay(current, 'capture')) return;
    rememberOverlayFocus();
    setOverlay('capture');
  }, [overlay, libraryDrawerOpen, rememberOverlayFocus]);

  const openExportModal = useCallback(
    (source: ExportSheetSourceV2, scopeOptions: ExportSheetScopeOption[]): void => {
      const current: PracticeV2LayerSnapshot = {
        route: routeRef.current,
        overlay,
        confirm: null,
        drawerOpen: libraryDrawerOpen
      };
      if (!canOpenPracticeV2Overlay(current, 'export')) return;
      rememberOverlayFocus();
      setExportRequest({ initialSource: source, scopeOptions });
      setOverlay('export');
    },
    [overlay, libraryDrawerOpen, rememberOverlayFocus]
  );

  const closeOverlay = useCallback((): void => {
    setOverlay('none');
    setExportRequest(null);
    restoreOverlayFocus();
  }, [restoreOverlayFocus]);

  const handleLibraryRequestExport = useCallback(
    (questionIds: string[], scopeOptions: ExportSheetScopeOption[]): void => {
      openExportModal({ kind: 'questions', questionIds: [...questionIds] }, scopeOptions);
    },
    [openExportModal]
  );

  const handleTopbarExport = useCallback(async (): Promise<void> => {
    if (routeRef.current.name === 'library' && libraryItems.length > 0) {
      const allIds = libraryItems.map((item) => item.question.id);
      const scopeOptions: ExportSheetScopeOption[] = [];
      if (librarySelectedIds.length > 0) {
        scopeOptions.push({
          id: 'selected',
          label: `已选 ${librarySelectedIds.length} 题`,
          source: { kind: 'questions', questionIds: [...librarySelectedIds] }
        });
      }
      scopeOptions.push({
        id: 'filtered',
        label: `当前筛选 ${allIds.length} 题`,
        source: { kind: 'questions', questionIds: allIds }
      });
      const sourceIds = librarySelectedIds.length > 0 ? [...librarySelectedIds] : [...allIds];
      openExportModal({ kind: 'questions', questionIds: sourceIds }, scopeOptions);
      return;
    }
    if (!canOpenPracticeV2Overlay(snapshot, 'export')) return;
    try {
      const result = await client.listQuestionsV2({ archiveStatus: 'active', limit: 100 });
      if (!mountedRef.current) return;
      if (!result.ok) {
        onToast?.('error', result.error.message);
        return;
      }
      const ids = result.data.items.map((item) => item.question.id);
      const scopeOptions: ExportSheetScopeOption[] =
        ids.length > 0
          ? [
              {
                id: 'active',
                label: `活跃题目 ${ids.length} 题`,
                source: { kind: 'questions', questionIds: ids }
              }
            ]
          : [];
      openExportModal({ kind: 'questions', questionIds: ids }, scopeOptions);
    } catch (caught) {
      if (!mountedRef.current) return;
      onToast?.('error', caught instanceof Error ? caught.message : '无法准备导出范围');
    }
  }, [client, libraryItems, librarySelectedIds, onToast, openExportModal, snapshot]);

  const handleCaptureSaved = useCallback((): void => {
    setRevision((current) => current + 1);
    void practice.refreshAfterMutation();
  }, [practice]);

  const handleLibraryStateChange = useCallback((info: PracticeV2LibrarySelectionInfo): void => {
    setLibraryItems(info.items);
    setLibrarySelectedIds(info.selectedIds);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (key === 'Escape') {
        if (overlay !== 'none') {
          event.preventDefault();
          closeOverlay();
          return;
        }
        if (route.name === 'library' && libraryDrawerOpen) {
          event.preventDefault();
          libraryRef.current?.closeDrawer();
        }
        return;
      }
      const currentSnapshot: PracticeV2LayerSnapshot = {
        route,
        overlay,
        confirm: null,
        drawerOpen: libraryDrawerOpen
      };
      const scope = resolvePracticeV2ShortcutScope(currentSnapshot, 'prompt');
      if (
        scope === 'capture' ||
        scope === 'export' ||
        scope === 'settings' ||
        scope === 'confirm' ||
        scope === 'focus-prompt' ||
        scope === 'focus-revealed' ||
        scope === 'summary'
      ) {
        return;
      }
      const editable = isEditableTarget(event.target);
      const context: PracticeV2ShortcutContext = {
        scope,
        editableTarget: editable,
        imeComposing: event.isComposing || event.keyCode === 229,
        repeat: event.repeat,
        modifierPressed: event.metaKey || event.ctrlKey || event.altKey,
        nativeControlTarget: isNativeControlTarget(event.target),
        shortcutsSuspended: libraryEditing
      };
      if (key === '1') {
        if (!isPracticeV2ShortcutAllowed('view-overview', context)) return;
        event.preventDefault();
        goOverview();
        return;
      }
      if (key === '2') {
        if (!isPracticeV2ShortcutAllowed('view-library', context)) return;
        event.preventDefault();
        goLibrary();
        return;
      }
      if (key === 'c') {
        if (!isPracticeV2ShortcutAllowed('capture', context)) return;
        event.preventDefault();
        openCapture();
        return;
      }
      if (scope !== 'library' && scope !== 'drawer') return;
      if (key === 'f' && scope === 'library') {
        if (
          editable ||
          context.nativeControlTarget ||
          context.imeComposing ||
          context.repeat ||
          context.modifierPressed ||
          context.shortcutsSuspended
        ) {
          return;
        }
        event.preventDefault();
        libraryRef.current?.openFilterMenu();
        return;
      }
      const shortcutByKey: Readonly<Record<string, PracticeV2ShortcutId>> = {
        '/': 'search',
        x: 'select-toggle',
        Enter: 'open-detail',
        j: 'move-next',
        k: 'move-prev'
      };
      const shortcut = shortcutByKey[key];
      if (!shortcut || !isPracticeV2ShortcutAllowed(shortcut, context)) return;
      event.preventDefault();
      if (shortcut === 'search') libraryRef.current?.focusSearch();
      else if (shortcut === 'select-toggle') libraryRef.current?.toggleSelected();
      else if (shortcut === 'open-detail') libraryRef.current?.openDetail();
      else if (shortcut === 'move-next') libraryRef.current?.moveCursor(1);
      else if (shortcut === 'move-prev') libraryRef.current?.moveCursor(-1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    route,
    overlay,
    libraryDrawerOpen,
    libraryEditing,
    closeOverlay,
    goOverview,
    goLibrary,
    openCapture
  ]);

  const handleOpenEvidenceRequest = useCallback(
    async (input: OpenEvidenceV2Input | ResolveEvidenceV2Input): Promise<void> => {
      if (onOpenEvidence) {
        await onOpenEvidence(input);
        return;
      }
      const open = client.openEvidenceV2;
      if (open) {
        const requestId = `open_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
        try {
          const receipt = await open({ ...input, requestId });
          if (receipt.status === 'blocked' || receipt.status === 'unavailable') {
            onToast?.('info', receipt.message);
          } else if (receipt.status === 'located') {
            onToast?.('success', receipt.message);
          } else {
            onToast?.('info', receipt.message);
          }
        } catch (caught) {
          onToast?.('error', caught instanceof Error ? caught.message : '来源定位失败');
        }
        return;
      }
      const resolution = await practice.openEvidence(input.questionId);
      if (!resolution?.ok) {
        onToast?.('error', resolution?.error.message ?? '来源定位失败');
        return;
      }
      onToast?.(
        'info',
        `${resolution.data.displayLabel}${
          resolution.data.displayDetail ? ` · ${resolution.data.displayDetail}` : ''
        }`
      );
    },
    [client, onOpenEvidence, onToast, practice]
  );

  const handleNavigateEvidence = useCallback(
    async (resolution: EvidenceResolutionV2): Promise<void> => {
      if (onNavigateEvidence) {
        await onNavigateEvidence(resolution);
        return;
      }
      if (
        client.transport === 'ipc' &&
        client.openEvidenceV2 &&
        resolution.status !== 'ready' &&
        resolution.status !== 'partial'
      ) {
        onToast?.('info', resolution.reason || resolution.displayDetail || '来源暂时不可用');
        return;
      }
      await handleOpenEvidenceRequest({
        questionId: resolution.questionId,
        paperId: resolution.paperId ?? null
      });
    },
    [client, handleOpenEvidenceRequest, onNavigateEvidence, onToast]
  );

  const renderOverview = (): ReactNode => {
    if (slots?.overview !== undefined) return slots.overview;
    const overviewProps: PracticeV2OverviewViewProps = {
      client,
      surfaceMode,
      revision: revision + practice.revision,
      dashboard: practice.dashboard,
      loading: practice.dashboardLoading,
      error: practice.dashboardError,
      busy: practice.starting,
      practice,
      onOpenLibrary: () => goLibrary(),
      onOpenCapture: openCapture,
      onOpenExport: () => void handleTopbarExport(),
      onStartFocus: (paperId) => void goFocus(paperId),
      onOpenSummary: goSummary,
      onToast
    };
    const OverviewView = components?.OverviewView;
    if (OverviewView) return <OverviewView {...overviewProps} />;
    return (
      <DefaultOverviewView
        dashboard={practice.dashboard}
        loading={practice.dashboardLoading}
        error={practice.dashboardError}
        busy={practice.starting}
        onResumePaper={async (paperId) => {
          await goFocus(paperId);
        }}
        onStartSession={async (input) => {
          const result = await practice.startSession(input);
          if (!result) return;
          if (!result.ok) {
            onToast?.('error', result.error.message);
            return;
          }
          setRoute({ name: 'focus', paperId: result.data.paper.id });
        }}
        onSavePrefs={async (input) => {
          const result = await client.setPrefsV2(input);
          if (!result.ok) {
            onToast?.('error', result.error.message);
            return;
          }
          await practice.loadDashboard(true);
          onToast?.('success', '练习偏好已保存');
        }}
        onRetryLoad={() => void practice.loadDashboard(true)}
      />
    );
  };

  const renderFocus = (paperId: string): ReactNode => {
    if (slots?.focus !== undefined) return slots.focus;
    const focusProps: PracticeV2FocusPracticeViewProps = {
      client,
      surfaceMode,
      paperId,
      revision: revision + practice.revision,
      practice,
      onExit: goOverview,
      onOpenSummary: goSummary,
      onOpenEvidence: (resolution) => void handleNavigateEvidence(resolution),
      onToast
    };
    const FocusPracticeView = components?.FocusPracticeView;
    if (FocusPracticeView) return <FocusPracticeView {...focusProps} />;
    return (
      <DefaultFocusPracticeView
        practice={practice}
        onNavigateEvidence={(resolution) => handleNavigateEvidence(resolution)}
      />
    );
  };

  const renderSummary = (paperId: string): ReactNode => {
    if (slots?.summary !== undefined) return slots.summary;
    const summaryProps: PracticeV2SessionSummaryViewProps = {
      client,
      surfaceMode,
      paperId,
      revision: revision + practice.revision,
      review: practice.summary,
      loading: practice.summaryLoading,
      error: practice.summaryError,
      busy: practice.summaryLoading,
      onBackToOverview: goOverview,
      onOpenLibrary: () => goLibrary(),
      onOpenFocus: (nextPaperId) => void goFocus(nextPaperId),
      onOpenExport: (nextPaperId) => {
        openExportModal({ kind: 'paper', paperId: nextPaperId }, []);
      },
      onOpenEvidence: (item) => handleOpenEvidenceRequest({ questionId: item.questionId, paperId }),
      onToast
    };
    const SessionSummaryView = components?.SessionSummaryView;
    if (SessionSummaryView) return <SessionSummaryView {...summaryProps} />;
    if (!practice.summary) {
      return (
        <section className="practice-v2__placeholder" data-testid={PRACTICE_V2_TEST_IDS.summary}>
          <div className="practice-v2__placeholder-card">
            <h1 className="practice-v2__placeholder-title">本卷复盘</h1>
            <p className="practice-v2__placeholder-text">
              {practice.summaryLoading ? '正在载入本卷复盘…' : '暂无本卷复盘数据。'}
            </p>
            {practice.summaryError ? (
              <p className="practice-v2__placeholder-text" role="alert">
                {practice.summaryError.message}
              </p>
            ) : null}
            <div className="practice-v2__placeholder-actions">
              <button
                className="practice-v2__btn"
                type="button"
                onClick={() => void practice.loadSummary(paperId)}
              >
                重新载入
              </button>
              <button
                className="practice-v2__btn practice-v2__btn--primary"
                type="button"
                onClick={goOverview}
              >
                返回概览
              </button>
            </div>
          </div>
        </section>
      );
    }
    return (
      <DefaultSessionSummaryView
        review={practice.summary}
        loading={practice.summaryLoading}
        error={practice.summaryError}
        busy={practice.summaryLoading}
        onRetryStuck={(questionIds) => {
          void practice
            .startSession({
              mode: 'custom',
              questionIds: [...questionIds]
            })
            .then((result) => {
              if (!result) return;
              if (!result.ok) {
                onToast?.('error', result.error.message);
                return;
              }
              setRoute({ name: 'focus', paperId: result.data.paper.id });
            });
        }}
        onExport={(nextPaperId) => {
          openExportModal({ kind: 'paper', paperId: nextPaperId }, []);
        }}
        onBackOverview={goOverview}
        onOpenEvidence={(item) =>
          handleOpenEvidenceRequest({ questionId: item.questionId, paperId })
        }
      />
    );
  };

  return (
    <section
      className="practice-v2"
      data-testid={PRACTICE_V2_TEST_IDS.root}
      data-surface-mode={surfaceMode}
      data-practice-root="practice-v2"
      aria-label="错题复练"
    >
      {route.name !== 'focus' ? (
        <header className="practice-v2__topbar" data-testid="practice-v2-topbar">
          <div className="practice-v2__view-switch" role="tablist" aria-label="错题主视图">
            <button
              className="practice-v2__view-tab"
              type="button"
              role="tab"
              aria-selected={route.name === 'overview'}
              onClick={goOverview}
              data-testid="practice-v2-tab-overview"
            >
              概览
              <kbd className="practice-v2__kbd">1</kbd>
            </button>
            <button
              className="practice-v2__view-tab"
              type="button"
              role="tab"
              aria-selected={route.name === 'library'}
              onClick={() => goLibrary()}
              data-testid="practice-v2-tab-library"
            >
              错题库
              <kbd className="practice-v2__kbd">2</kbd>
            </button>
          </div>
          <div className="practice-v2__topbar-actions">
            <button
              className="practice-v2__btn practice-v2__btn--small"
              type="button"
              onClick={openCapture}
              disabled={!canCapture}
              data-testid="practice-v2-open-capture"
              aria-label="快速录入错题"
            >
              <span>+ 录入错题</span>
              <kbd className="practice-v2__kbd">C</kbd>
            </button>
            <button
              className="practice-v2__btn practice-v2__btn--small"
              type="button"
              onClick={() => void handleTopbarExport()}
              disabled={!canExport}
              data-testid="practice-v2-open-export"
            >
              导出练习纸
            </button>
            {onDetachWindow && surfaceMode !== 'detached' ? (
              <button
                className="practice-v2__icon-btn"
                type="button"
                aria-label="在独立窗口中打开"
                onClick={onDetachWindow}
                data-testid="practice-v2-detach"
              >
                <PopoutIcon size={14} />
              </button>
            ) : null}
          </div>
        </header>
      ) : null}

      <div className="practice-v2__main">
        {route.name === 'overview' ? renderOverview() : null}
        {route.name === 'library' ? (
          <LibraryView
            ref={libraryRef}
            client={client}
            keyboardDispatch="external"
            overlayOpen={overlay !== 'none'}
            revision={revision}
            initialQuestionId={route.selectedQuestionId ?? null}
            initialDrawerOpen={Boolean(route.selectedQuestionId)}
            onOpenFocus={goFocus}
            onRequestCapture={openCapture}
            onRequestExport={handleLibraryRequestExport}
            onStateChange={handleLibraryStateChange}
            onDrawerOpenChange={setLibraryDrawerOpen}
            onEditingChange={setLibraryEditing}
            onOpenEvidence={onOpenEvidence}
            onToast={onToast}
          />
        ) : null}
        {route.name === 'focus' ? renderFocus(route.paperId) : null}
        {route.name === 'summary' ? renderSummary(route.paperId) : null}
      </div>

      {overlay === 'capture' ? (
        <FastCaptureModal
          client={client}
          open
          onClose={closeOverlay}
          onSaved={handleCaptureSaved}
          onToast={onToast}
        />
      ) : null}

      {overlay === 'export' && exportRequest ? (
        <ExportSheetModal
          client={client}
          open
          initialSource={exportRequest.initialSource}
          scopeOptions={exportRequest.scopeOptions}
          onClose={closeOverlay}
          onRevealPath={onRevealPath}
          onToast={onToast}
        />
      ) : null}
    </section>
  );
}
