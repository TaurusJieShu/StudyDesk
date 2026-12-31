import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react';
import {
  CORE_MODULES,
  isModuleVisible,
  isOptionalModuleId,
  type ModuleId,
  type OptionalModuleId
} from '../../../shared/modules';
import { resolveLessonDedupeKey } from '../../../shared/mediaIdentity';
import type { ViewportBounds } from '../../../shared/modules';
import {
  matchesShortcutEvent,
  validateShortcutRecording,
  type ShortcutCommandId
} from '../../../shared/shortcutRegistry';
import {
  checkShortcutCommandGate,
  type ShortcutTriggerSource
} from '../../../shared/mainShortcutDispatch';
import {
  setShortcutOverrides,
  useEffectiveShortcuts
} from '../features/shortcuts/effectiveShortcuts';
import { runBackgroundDistillToggle } from '../features/shortcuts/toggleBackgroundDistill';
import { isSameLessonUrl } from '../../../shared/url';
import { useCourseAudio } from '../features/audio/useCourseAudio';
import {
  createCourseOpenFlow,
  isLegacyCourseOpenHandled,
  updateHiddenModuleIntent,
  useStudyDesk,
  VAULT_SWITCH_BLOCK_MESSAGE,
  type CourseOpenFlow
} from '../features/studyDesk/useStudyDesk';
import { hasVisibleModalOverlay } from '../features/studyDesk/modalOverlayPresence';
import type { CourseBoundsEnvelope } from '../features/studyDesk/courseBoundsDeduper';
import {
  computeNativeViewSafeArea,
  sameSafeAreaRect,
  toSafeAreaRect,
  type SafeAreaRect
} from '../features/studyDesk/nativeViewSafeArea';
import { createRafLatestConsumer } from '../features/studyDesk/rafThrottler';
import {
  createWorkbenchModuleSessionCache,
  type WorkbenchModuleSessionCache
} from '../features/studyDesk/moduleSessionCache';
import { getTopModalCount } from '../ui/topModalStack';
import { DistillQueueModule } from '../modules/DistillQueueModule';
import { ModuleErrorBoundary } from '../modules/ModuleErrorBoundary';
import {
  courseSplitRatioBounds,
  loadCourseSplitRatios,
  resetCourseSplitRatioAndSave,
  saveCourseSplitRatios,
  setCourseSplitRatio,
  type CourseSplitOrientation,
  type CourseSplitRatios
} from '../modules/courseSplitState';
import { parseStandaloneModule, resolveStandaloneRoute } from '../modules/parseStandaloneModule';
import { HomeModule } from '../modules/HomeModule';
import { PdfPptModule } from '../modules/PdfPptModule';
import { PracticeModuleHost } from '../modules/PracticeModuleHost';
import type { PracticeV3FlushHandle } from '../modules/practice-v3/PracticeV3Root';
import { SettingsModule } from '../modules/SettingsModule';
import { VaultNotesModule } from '../modules/VaultNotesModule';
import { useVaultWorkspaceHost } from '../modules/vault/useVaultWorkspaceHost';
import { VideoCourseModule } from '../modules/VideoCourseModule';
import { CommandPalette } from '../ui/CommandPalette';
import { BrandLogo } from '../ui/BrandLogo';
import { DistillStrategyModal } from '../ui/DistillStrategyModal';
import { NotesPanel } from '../ui/NotesPanel';
import { ShortcutHelpModal } from '../ui/ShortcutHelpModal';
import { SidebarNav } from '../ui/SidebarNav';
import { ToastStack } from '../ui/ToastStack';
import { TopBar } from '../ui/TopBar';
import { useResizablePane } from '../ui/useResizablePane';
import { ZoomHud } from '../ui/ZoomHud';

const MAIN_SIDEBAR_STORAGE_KEY = 'studydesk.sidebarWidth';
const MAIN_SIDEBAR_DEFAULT_WIDTH = 216;
const MAIN_SIDEBAR_MIN_WIDTH = 176;
const MAIN_SIDEBAR_MAX_WIDTH = 320;

function readStoredSplitMode(): CourseSplitOrientation {
  try {
    const saved = window.localStorage.getItem('studydesk.splitMode');
    if (saved === 'vertical' || saved === 'horizontal') return saved;
  } catch {
    // ignore storage errors
  }
  return 'horizontal';
}

export function WorkbenchPage(): ReactElement {
  const standaloneModule = parseStandaloneModule();
  const moduleSessionCacheRef = useRef<WorkbenchModuleSessionCache | null>(null);
  if (!moduleSessionCacheRef.current) {
    moduleSessionCacheRef.current = createWorkbenchModuleSessionCache();
  }
  const moduleSessionCache = moduleSessionCacheRef.current;
  const [activeModule, setActiveModuleState] = useState<ModuleId>(standaloneModule ?? 'home');
  const lastNonSettingsModuleRef = useRef<ModuleId>(standaloneModule ?? 'home');
  useEffect(() => {
    if (activeModule !== 'settings') lastNonSettingsModuleRef.current = activeModule;
  }, [activeModule]);
  const [sidebarManual, setSidebarManual] = useState<boolean | null>(null);
  const [narrowWindow, setNarrowWindow] = useState<boolean>(() => window.innerWidth < 1160);
  const [splitMode, setSplitMode] = useState<CourseSplitOrientation>(readStoredSplitMode);
  const [splitRatios, setSplitRatios] = useState<CourseSplitRatios>(() => loadCourseSplitRatios());
  const splitRatiosRef = useRef(splitRatios);
  splitRatiosRef.current = splitRatios;
  const splitRatio = splitRatios.horizontal;
  const verticalRatio = splitRatios.vertical;
  const [focusAddressNonce, setFocusAddressNonce] = useState(0);
  const appRootRef = useRef<HTMLDivElement>(null);
  const mainSidebar = useResizablePane({
    storageKey: MAIN_SIDEBAR_STORAGE_KEY,
    defaultWidth: MAIN_SIDEBAR_DEFAULT_WIDTH,
    minWidth: MAIN_SIDEBAR_MIN_WIDTH,
    maxWidth: MAIN_SIDEBAR_MAX_WIDTH,
    label: '调整主侧栏宽度',
    cssVariable: '--sidebar-width',
    targetRef: appRootRef
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [openLocalRequested, setOpenLocalRequested] = useState(false);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [strategyModalOpen, setStrategyModalOpen] = useState(false);
  const [domOverlayOpen, setDomOverlayOpen] = useState(false);
  const [courseSlotRect, setCourseSlotRect] = useState<SafeAreaRect | null>(null);
  const [notesPaneRect, setNotesPaneRect] = useState<SafeAreaRect | null>(null);
  const [sidebarRect, setSidebarRect] = useState<SafeAreaRect | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() =>
    typeof window !== 'undefined'
      ? { width: window.innerWidth, height: window.innerHeight }
      : { width: 1280, height: 800 }
  );
  const [vaultOpenRequest, setVaultOpenRequest] = useState<{
    relPath: string;
    nonce: number;
  } | null>(null);
  const [vaultNewNoteRequest, setVaultNewNoteRequest] = useState<{ nonce: number } | null>(null);
  const vaultNewNoteSeqRef = useRef(0);
  const [pdfOpenRequest, setPdfOpenRequest] = useState<{
    docId: string;
    page?: number | null;
    nonce: number;
  } | null>(null);
  const [pdfZoomCommand, setPdfZoomCommand] = useState<{
    action: 'in' | 'out' | 'reset';
    nonce: number;
  } | null>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const dividerCleanupRef = useRef<(() => void) | null>(null);
  const applySplitRatio = useCallback(
    (orientation: CourseSplitOrientation, value: number): void => {
      const next = setCourseSplitRatio(splitRatiosRef.current, orientation, value);
      splitRatiosRef.current = next;
      setSplitRatios(next);
      saveCourseSplitRatios(next);
    },
    []
  );
  const resetSplitRatio = useCallback((orientation: CourseSplitOrientation): void => {
    const next = resetCourseSplitRatioAndSave(splitRatiosRef.current, orientation);
    splitRatiosRef.current = next;
    setSplitRatios(next);
  }, []);

  const videoMounted = activeModule === 'workbench' || activeModule === 'video';
  useEffect(() => {
    if (activeModule !== 'tasks' || !openLocalRequested) return;
    const button = document.querySelector<HTMLButtonElement>(
      '[data-testid="open-local-video-drawer"]'
    );
    if (button) {
      button.click();
      setOpenLocalRequested(false);
    }
  }, [activeModule, openLocalRequested]);
  // Temporarily hide Electron's native courseView while modal overlays are open.
  const nativeViewVisible =
    videoMounted && !paletteOpen && !shortcutHelpOpen && !strategyModalOpen && !domOverlayOpen;

  // Live modal/lock check at event time (MutationObserver + rAF updates `domOverlayOpen`
  // asynchronously, so native/DOM shortcut dispatch must also query DOM and modal stack now).
  const isModalBlockingNow = useCallback((): boolean => {
    if (paletteOpen || shortcutHelpOpen || strategyModalOpen || domOverlayOpen) return true;
    if (typeof window !== 'undefined') {
      if ((window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture) {
        return true;
      }
      if (getTopModalCount() > 0) return true;
      if (typeof document !== 'undefined' && hasVisibleModalOverlay(document)) return true;
    }
    return false;
  }, [domOverlayOpen, paletteOpen, shortcutHelpOpen, strategyModalOpen]);

  const isCaptureLockActiveNow = useCallback((): boolean => {
    return Boolean(
      typeof window !== 'undefined' &&
        (window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture
    );
  }, []);

  const desk = useStudyDesk({ courseShortcutsEnabled: nativeViewVisible });
  const effectiveShortcuts = useEffectiveShortcuts();
  const effectiveShortcutsRef = useRef(effectiveShortcuts);
  effectiveShortcutsRef.current = effectiveShortcuts;
  useEffect(() => {
    setShortcutOverrides(desk.state?.settingsSummary?.shortcuts);
  }, [desk.state?.settingsSummary?.shortcuts]);
  const vaultHost = useVaultWorkspaceHost({
    vaultPath: desk.state?.vaultPath ?? '',
    onToast: desk.pushToast
  });
  const vaultHostRef = useRef(vaultHost);
  vaultHostRef.current = vaultHost;
  const practiceFlushRef = useRef<PracticeV3FlushHandle | null>(null);
  const registerPracticeFlush = useCallback((handle: PracticeV3FlushHandle | null) => {
    practiceFlushRef.current = handle;
  }, []);
  const activeModuleRef = useRef(activeModule);
  activeModuleRef.current = activeModule;
  const hiddenModules = useMemo(
    () => desk.state?.settingsSummary?.hiddenModules ?? [],
    [desk.state?.settingsSummary?.hiddenModules]
  );
  const plugins = useMemo(() => desk.state?.plugins ?? [], [desk.state?.plugins]);
  const setActiveModule = useCallback(
    (next: ModuleId) => {
      const target: ModuleId = isModuleVisible(next, hiddenModules, plugins)
        ? next
        : standaloneModule === 'vault'
          ? 'vault'
          : 'workbench';
      const current = activeModuleRef.current;
      if (current === 'vault' && target !== 'vault') {
        void vaultHostRef.current.flushAll().then((ok) => {
          if (ok) setActiveModuleState(target);
          else desk.pushToast('error', VAULT_SWITCH_BLOCK_MESSAGE);
        });
        return;
      }
      if (current === 'practice' && target !== 'practice' && practiceFlushRef.current) {
        void practiceFlushRef.current.flush().then((ok) => {
          if (ok) setActiveModuleState(target);
          else desk.pushToast('error', '错题草稿尚未保存，已留在当前页面，请重试');
        });
        return;
      }
      setActiveModuleState(target);
    },
    [desk.pushToast, hiddenModules, plugins, standaloneModule]
  );

  const hiddenModulesRef = useRef(hiddenModules);
  hiddenModulesRef.current = hiddenModules;
  const pluginsRef = useRef(plugins);
  pluginsRef.current = plugins;
  const pushToastRef = useRef(desk.pushToast);
  pushToastRef.current = desk.pushToast;
  const openCourseAtRef = useRef(desk.openCourseAt);
  openCourseAtRef.current = desk.openCourseAt;
  const courseOpenFlowRef = useRef<CourseOpenFlow | null>(null);
  if (!courseOpenFlowRef.current) {
    courseOpenFlowRef.current = createCourseOpenFlow({
      standalone: Boolean(standaloneModule),
      getActiveModule: () => activeModuleRef.current,
      flushVault: () => vaultHostRef.current.flushAll(),
      showWorkbench: () => {
        if (!isModuleVisible('workbench', hiddenModulesRef.current, pluginsRef.current)) {
          return false;
        }
        activeModuleRef.current = 'workbench';
        setPaletteOpen(false);
        setShortcutHelpOpen(false);
        setStrategyModalOpen(false);
        setActiveModuleState('workbench');
        return true;
      },
      openCourseAt: (request) => openCourseAtRef.current(request),
      notify: (tone, text) => pushToastRef.current(tone, text)
    });
  }

  useEffect(() => {
    if (activeModule === 'workbench') return;
    if (!isModuleVisible(activeModule, hiddenModules, plugins)) {
      setActiveModuleState(standaloneModule === 'vault' ? 'vault' : 'workbench');
    }
  }, [activeModule, hiddenModules, plugins, standaloneModule]);

  useEffect(() => {
    const host = window as unknown as {
      __studyDeskFlushVault?: () => Promise<boolean>;
      __studyDeskReleaseVault?: () => void;
      __studyDeskEnsureWorkbench?: () => Promise<{
        ok: boolean;
        activeModule: string;
        reason?: string;
        error?: string;
      }>;
    };
    const release = () => {
      document.documentElement.inert = false;
    };
    const flush = async () => {
      document.documentElement.inert = true;
      try {
        const vaultOk = await vaultHostRef.current.flushAll();
        const practiceOk = practiceFlushRef.current
          ? await practiceFlushRef.current.flush()
          : true;
        const ok = vaultOk && practiceOk;
        if (!ok) release();
        return ok;
      } catch {
        release();
        return false;
      }
    };
    const ensureWorkbench = async () => {
      if (standaloneModule) {
        return {
          ok: false,
          activeModule: activeModuleRef.current,
          reason: 'standalone_window',
          error: '当前窗口为独立模块窗口，无法切换到学习台'
        };
      }
      const current = activeModuleRef.current;
      if (current === 'vault') {
        const ok = await vaultHostRef.current.flushAll();
        if (!ok) {
          pushToastRef.current('error', VAULT_SWITCH_BLOCK_MESSAGE);
          return {
            ok: false,
            activeModule: current,
            reason: 'vault_flush_blocked',
            error: VAULT_SWITCH_BLOCK_MESSAGE
          };
        }
      } else if (current === 'practice' && practiceFlushRef.current) {
        const ok = await practiceFlushRef.current.flush();
        if (!ok) {
          const message = '错题草稿尚未保存，已留在当前页面，请重试';
          pushToastRef.current('error', message);
          return {
            ok: false,
            activeModule: current,
            reason: 'practice_flush_blocked',
            error: message
          };
        }
      }
      if (!isModuleVisible('workbench', hiddenModulesRef.current, pluginsRef.current)) {
        return {
          ok: false,
          activeModule: current,
          reason: 'workbench_hidden',
          error: '学习台模块当前不可见，无法启动前台采集'
        };
      }
      setPaletteOpen(false);
      setShortcutHelpOpen(false);
      setStrategyModalOpen(false);
      activeModuleRef.current = 'workbench';
      setActiveModuleState('workbench');
      return { ok: true, activeModule: 'workbench' };
    };
    host.__studyDeskFlushVault = flush;
    host.__studyDeskReleaseVault = release;
    host.__studyDeskEnsureWorkbench = ensureWorkbench;
    return () => {
      if (host.__studyDeskFlushVault === flush) delete host.__studyDeskFlushVault;
      if (host.__studyDeskReleaseVault === release) delete host.__studyDeskReleaseVault;
      if (host.__studyDeskEnsureWorkbench === ensureWorkbench) {
        delete host.__studyDeskEnsureWorkbench;
      }
      release();
    };
  }, [standaloneModule]);

  useEffect(() => {
    const flushDrafts = () => {
      void vaultHostRef.current.flushAll();
      void practiceFlushRef.current?.flush();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (vaultHostRef.current.hasPending() || practiceFlushRef.current?.hasPending()) {
        event.preventDefault();
        event.returnValue = '';
      }
      flushDrafts();
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', flushDrafts);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', flushDrafts);
      void vaultHostRef.current.flushAll();
      void practiceFlushRef.current?.flush();
    };
  }, []);

  // Watch DOM modals rendered by children (notes, queue, settings, cards, drawers)
  // so any full-screen overlay hides Electron's native WebContentsView.
  useLayoutEffect(() => {
    if (standaloneModule || typeof document === 'undefined') return undefined;
    let raf = 0;
    const syncOverlayPresence = (): void => {
      raf = 0;
      const present = hasVisibleModalOverlay(document);
      setDomOverlayOpen((prev) => (prev === present ? prev : present));
    };
    const scheduleSync = (): void => {
      if (raf) return;
      raf = window.requestAnimationFrame(syncOverlayPresence);
    };
    syncOverlayPresence();
    const observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
    });
    window.addEventListener('resize', scheduleSync);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleSync);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [standaloneModule]);

  // Synchronously tell main to hide the native courseView before DOM paints or
  // VideoCourseModule unmounts. Never send `visible: true` from the parent:
  // VideoCourseModule reports its measured slot bounds when it is actually visible.
  const setCourseBounds = desk.setCourseBounds;
  useLayoutEffect(() => {
    if (standaloneModule || nativeViewVisible) return;
    setCourseBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
  }, [nativeViewVisible, setCourseBounds, standaloneModule]);

  // Keep main's modal-open and active-module flags current even when the native view is
  // already hidden or unmounted (e.g. settings page, vault modals, shortcut recording).
  useLayoutEffect(() => {
    const envelope: CourseBoundsEnvelope = {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      visible: false,
      modalOpen:
        paletteOpen ||
        shortcutHelpOpen ||
        strategyModalOpen ||
        domOverlayOpen ||
        (typeof document !== 'undefined' && hasVisibleModalOverlay(document)),
      activeModule,
      modalOnly: true
    };
    setCourseBounds(envelope);
  }, [activeModule, domOverlayOpen, paletteOpen, shortcutHelpOpen, strategyModalOpen, setCourseBounds]);

  // Post-commit, pre-paint guard for child-owned modals on the same React commit.
  useLayoutEffect(() => {
    if (standaloneModule) return;
    if (!nativeViewVisible || hasVisibleModalOverlay(document)) {
      sendWorkbenchBoundsNow({ x: 0, y: 0, width: 0, height: 0, visible: false });
    }
  });

  // Only the main workbench window owns course audio display-media capture (W01).
  useCourseAudio({
    enabled: !standaloneModule,
    autoCapture: desk.state?.autoCapture,
    playback: desk.state?.playback,
    playbackSeconds: desk.state?.playback.currentTime ?? 0,
    playbackRate: desk.state?.browserNav.playbackRate ?? 1,
    courseUrl: desk.state?.course.url
  });

  // Track lessons where the user explicitly stopped background distill so opt-in
  // `autoStartOnPlay` never fights a manual stop on the same lesson.
  const manualStoppedLessonRef = useRef<string | null>(null);
  const autoStartedLessonRef = useRef<string | null>(null);
  const deskCourseRef = useRef<{ url: string; media: NonNullable<typeof desk.state>['playback']['media'] }>({
    url: desk.state?.course.url ?? '',
    media: desk.state?.playback?.media ?? null
  });
  deskCourseRef.current = {
    url: desk.state?.course.url ?? '',
    media: desk.state?.playback?.media ?? null
  };

  useEffect(() => {
    if (standaloneModule) return undefined;
    const unsubscribe = window.studydesk?.onDistillManualStop?.((payload) => {
      const mediaHint =
        payload.mediaKey || payload.videoId
          ? {
              ...(payload.mediaKey ? { mediaKey: payload.mediaKey } : {}),
              videoId: payload.videoId ?? null
            }
          : null;
      const key = resolveLessonDedupeKey(payload.url, mediaHint);
      const liveUrl = deskCourseRef.current.url;
      const liveKey = liveUrl
        ? resolveLessonDedupeKey(liveUrl, deskCourseRef.current.media ?? null)
        : null;
      if (payload.stopped) {
        const chosen =
          key ?? (liveUrl && isSameLessonUrl(liveUrl, payload.url) ? liveKey : null);
        if (chosen) manualStoppedLessonRef.current = chosen;
      } else if (
        (key && manualStoppedLessonRef.current === key) ||
        (liveUrl && isSameLessonUrl(liveUrl, payload.url) && liveKey && manualStoppedLessonRef.current === liveKey)
      ) {
        manualStoppedLessonRef.current = null;
      }
    });
    return unsubscribe;
  }, [standaloneModule]);

  const handleStopWebDistill = useCallback(async () => {
    const key = resolveLessonDedupeKey(
      desk.state?.course.url ?? '',
      desk.state?.playback?.media ?? null
    );
    if (key) manualStoppedLessonRef.current = key;
    return desk.stopWebDistill();
  }, [standaloneModule, desk]);

  const handleStartWebDistill = useCallback(
    async (input: Parameters<typeof desk.startWebDistill>[0]) => {
      const key = resolveLessonDedupeKey(
        input.url || desk.state?.course.url || '',
        input.mediaKey
          ? {
              mediaKey: input.mediaKey,
              videoId: input.videoId ?? null,
              title: input.mediaTitle ?? null
            }
          : (desk.state?.playback?.media ?? null)
      );
      if (key && manualStoppedLessonRef.current === key) {
        manualStoppedLessonRef.current = null;
      }
      return desk.startWebDistill(input);
    },
    [desk]
  );

  // Opt-in default background distill when a real HTTP(S) course begins playing (main window only).
  useEffect(() => {
    if (standaloneModule) return;
    const summary = desk.state?.settingsSummary;
    if (!summary?.autoStartOnPlay) return;
    const url = desk.state?.course.url ?? '';
    if (!/^https?:\/\//i.test(url)) return;
    const playback = desk.state?.playback;
    const media = playback?.media ?? null;
    const lessonKey = resolveLessonDedupeKey(url, media);
    if (!lessonKey) return;
    if (!playback?.found || playback.paused || playback.ended) return;
    if (desk.state?.autoCapture?.active || desk.distillTransition !== null) return;
    if (manualStoppedLessonRef.current === lessonKey) return;
    if (autoStartedLessonRef.current === lessonKey) return;
    autoStartedLessonRef.current = lessonKey;
    void desk.startWebDistill({
      mode: 'auto_capture',
      contentProfile: summary.contentProfile,
      contentUseAdvanced: summary.contentUseAdvanced,
      detectionMode: summary.defaultDetectionMode,
      sensitivity: summary.defaultSensitivity,
      intervalSeconds: summary.defaultIntervalSeconds,
      captureAudio: summary.captureAudio,
      asrMode: summary.asrMode,
      url,
      title: playback.mediaTitle || media?.title || desk.state?.course.title || '网页课程自动蒸馏',
      mediaKey: playback.mediaKey ?? media?.mediaKey ?? undefined,
      videoId: playback.videoId ?? media?.videoId ?? undefined,
      mediaTitle: playback.mediaTitle ?? media?.title ?? undefined,
      mediaAuthor: playback.mediaAuthor ?? media?.author ?? undefined,
      singleVideoUrl: playback.singleVideoUrl ?? media?.singleVideoUrl ?? undefined,
      durationSeconds: playback.duration ?? undefined,
      pageUrl: url
    });
  }, [standaloneModule, desk]);

  const lessonCardCount = useMemo(() => {
    const manualCards = desk.cardsState.cards.filter((card) => card.track !== 'distill');
    const activeUrl = desk.state?.course.url;
    if (!activeUrl) return manualCards.length;
    return manualCards.filter((card) => isSameLessonUrl(card.courseUrl, activeUrl)).length;
  }, [desk.cardsState.cards, desk.state?.course.url]);

  useEffect(() => {
    const onResize = (): void => {
      setNarrowWindow(window.innerWidth < 1160);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const { adjustZoom } = desk;

  const openDistillStrategy = useCallback(() => {
    setPaletteOpen(false);
    setShortcutHelpOpen(false);
    setStrategyModalOpen(true);
  }, []);

  const openVaultNoteFromNotes = useCallback(
    (relPath: string) => {
      if (!isModuleVisible('vault', hiddenModules, plugins)) {
        desk.pushToast('info', '笔记库模块已隐藏，无法打开成品笔记');
        return;
      }
      setActiveModule('vault');
      setVaultOpenRequest({ relPath, nonce: Date.now() });
    },
    [desk.pushToast, hiddenModules, plugins, setActiveModule]
  );

  const sidebarCollapsed = sidebarManual !== null ? sidebarManual : narrowWindow;
  const uiZoomFactor = desk.state?.uiZoomFactor ?? 1;
  const brandLogo = desk.state?.settingsSummary?.brandLogo ?? 'fox';

  const fit16x9 = useCallback(() => {
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const targetTopPx = (rect.width * 9) / 16 + 44;
    const nextRatio = Math.min(0.76, Math.max(0.34, targetTopPx / rect.height));
    applySplitRatio('vertical', nextRatio);
  }, [applySplitRatio]);

  const toggleSplitOrientation = useCallback(() => {
    setSplitMode((current) => {
      const next: CourseSplitOrientation = current === 'horizontal' ? 'vertical' : 'horizontal';
      try {
        window.localStorage.setItem('studydesk.splitMode', next);
      } catch {
        // ignore
      }
      if (next === 'vertical') {
        window.requestAnimationFrame(() => fit16x9());
      }
      return next;
    });
  }, [fit16x9]);

  const handleSmartZoom = useCallback(
    (action: 'in' | 'out' | 'reset') => {
      if (activeModule === 'pdf') {
        setPdfZoomCommand({ action, nonce: Date.now() });
        return;
      }
      void adjustZoom({ target: 'auto', action });
    },
    [activeModule, adjustZoom]
  );

  const handleResetUiZoom = useCallback(() => {
    void adjustZoom({ target: 'ui', action: 'reset' });
  }, [adjustZoom]);

  const handleHideModule = useCallback(
    (moduleId: OptionalModuleId) => {
      if (!isOptionalModuleId(moduleId)) return;
      void updateHiddenModuleIntent(
        moduleId,
        true,
        hiddenModules,
        desk.getSettings,
        desk.updateSettings
      ).then((res) => {
        if (res.ok) {
          desk.pushToast('success', '已从侧栏隐藏，可在「设置 → 外观与系统」恢复');
        } else {
          desk.pushToast('error', res.error ?? '隐藏模块失败');
        }
      });
    },
    [desk, hiddenModules]
  );

  // Subscribe to Electron menu/accelerator shell commands (Cmd +/-/0, Cmd+B, Cmd+Shift+L)
  useEffect(() => {
    const unsub = window.studydesk?.onUiCommand?.((command) => {
      if (command === 'toggle-sidebar') {
        setSidebarManual((prev) => !(prev !== null ? prev : window.innerWidth < 1160));
      } else if (command === 'toggle-split-orientation') {
        toggleSplitOrientation();
      } else if (command === 'zoom-in') {
        handleSmartZoom('in');
      } else if (command === 'zoom-out') {
        handleSmartZoom('out');
      } else if (command === 'zoom-reset') {
        handleSmartZoom('reset');
      }
    });
    return () => unsub?.();
  }, [toggleSplitOrientation, handleSmartZoom]);

  const handleOpenCourseAt = useCallback(
    async (url: string, seekSeconds?: number | null): Promise<boolean> => {
      const flow = courseOpenFlowRef.current;
      if (!flow) return false;
      const result = await flow.open(url, seekSeconds);
      return isLegacyCourseOpenHandled(result);
    },
    []
  );

  // Practice V2 evidence navigation arrives from main as a typed receipt. The
  // standalone practice window never claims success; only this workbench
  // consumes it and switches the visible module.
  useEffect(() => {
    if (standaloneModule) return;
    const bridge = window.studydesk?.practiceV2;
    const subscribe = bridge?.onNavigate;
    if (typeof subscribe !== 'function') return;
    const unsubscribe = subscribe((payload) => {
      const target = payload.receipt.target;
      if (!target) return;
      if (target.kind === 'pdf_excerpt') {
        if (!isModuleVisible('pdf', hiddenModules, plugins)) {
          desk.pushToast('info', '文档模块已隐藏，无法打开 PDF 摘录');
          return;
        }
        setActiveModule('pdf');
        setPdfOpenRequest({
          docId: target.docId ?? '',
          page: target.page ?? null,
          nonce: Date.now()
        });
        return;
      }
      if (target.kind === 'vault_note') {
        if (!isModuleVisible('vault', hiddenModules, plugins)) {
          desk.pushToast('info', '笔记库模块已隐藏，无法打开笔记来源');
          return;
        }
        setActiveModule('vault');
        setVaultOpenRequest({ relPath: target.relPath, nonce: Date.now() });
        return;
      }
      if (target.kind === 'video_card') {
        if (!target.url) return;
        void (async () => {
          setActiveModule('workbench');
          const ok = await handleOpenCourseAt(target.url!, target.seconds ?? null);
          if (!ok) desk.pushToast('error', '切回视频来源失败');
        })();
      }
    });
    return unsubscribe;
  }, [
    standaloneModule,
    hiddenModules,
    plugins,
    desk.pushToast,
    handleOpenCourseAt,
    setActiveModule
  ]);

  // StudyDesk 「研习案头」 main-owned source/note actions (only itemId crosses
  // IPC; main validates and resolves the target before dispatching these).
  useEffect(() => {
    if (standaloneModule) return;
    const bridge = window.studyDesk?.desk ?? window.studydesk?.desk;
    const subscribe = bridge?.onAction;
    if (typeof subscribe !== 'function') return;
    const unsubscribe = subscribe((event) => {
      if (event.type === 'open-note') {
        if (!isModuleVisible('vault', hiddenModules, plugins)) {
          desk.pushToast('info', '笔记库模块已隐藏，无法打开笔记');
          return;
        }
        setActiveModule('vault');
        setVaultOpenRequest({ relPath: event.relPath, nonce: Date.now() });
        requestAnimationFrame(() => void vaultHostRef.current.flushAll());
        return;
      }
      if (event.type === 'open-source') {
        setActiveModule('workbench');
      }
    });
    return unsubscribe;
  }, [standaloneModule, hiddenModules, plugins, desk.pushToast, setActiveModule]);

  const toggleBackgroundDistillNow = useCallback(async (
    triggerSource: ShortcutTriggerSource = 'dom'
  ): Promise<void> => {
    await runBackgroundDistillToggle({
      state: desk.state,
      distillTransition: desk.distillTransition,
      startWebDistill: handleStartWebDistill,
      stopWebDistill: handleStopWebDistill,
      toast: desk.pushToast,
      modalOpen: isModalBlockingNow(),
      captureActive: isCaptureLockActiveNow(),
      activeModule: activeModuleRef.current,
      standaloneModule,
      source: triggerSource
    });
  }, [desk.state, desk.distillTransition, desk.pushToast, handleStartWebDistill, handleStopWebDistill, isCaptureLockActiveNow, isModalBlockingNow, standaloneModule]);

  const openSettingsFromShortcut = useCallback(() => {
    setPaletteOpen(false);
    setShortcutHelpOpen(false);
    setActiveModule('settings');
  }, [setActiveModule]);

  const executeShortcutCommand = useCallback(
    (
      commandId: ShortcutCommandId,
      origin: 'dom' | 'native' = 'dom',
      triggerSource?: ShortcutTriggerSource
    ): void => {
      const resolvedTriggerSource: ShortcutTriggerSource =
        triggerSource ?? (origin === 'dom' ? 'dom' : 'main-window');
      const gate = checkShortcutCommandGate(commandId, {
        modalOpen: isModalBlockingNow(),
        captureActive: isCaptureLockActiveNow(),
        activeModule: activeModuleRef.current,
        standaloneModule,
        source: resolvedTriggerSource
      });
      if (!gate.allowed) return;
      const source = origin;
      const currentModule = activeModuleRef.current;
      const inWorkbenchContext =
        currentModule === 'workbench' || currentModule === 'video' || currentModule === 'notes';
      switch (commandId) {
        case 'workbench.toggleBackgroundDistill':
          if (source === 'native' || inWorkbenchContext) {
            void toggleBackgroundDistillNow(resolvedTriggerSource);
          }
          return;
        case 'global.commandPalette':
          setShortcutHelpOpen(false);
          setPaletteOpen((open) => !open);
          return;
        case 'global.openSettings':
          openSettingsFromShortcut();
          return;
        case 'global.toggleSidebar':
          setSidebarManual((prev) => !(prev !== null ? prev : window.innerWidth < 1160));
          return;
        case 'global.shortcutHelp':
          setPaletteOpen(false);
          setShortcutHelpOpen((open) => !open);
          return;
        case 'global.focusAddressBar':
          if (standaloneModule) {
            if (standaloneModule !== 'video') return;
          } else if (currentModule !== 'workbench' && currentModule !== 'video') {
            setActiveModule('workbench');
          }
          setFocusAddressNonce((n) => n + 1);
          return;
        case 'global.openModuleHome':
          setActiveModule('home');
          return;
        case 'global.openModuleWorkbench':
          setActiveModule('workbench');
          return;
        case 'global.openModuleTasks':
          setActiveModule('tasks');
          return;
        case 'global.openModuleVault':
          setActiveModule('vault');
          return;
        case 'global.openModulePdf':
          setActiveModule('pdf');
          return;
        case 'global.openModulePractice':
          setActiveModule('practice');
          return;
        case 'global.zoomIn':
          handleSmartZoom('in');
          return;
        case 'global.zoomOut':
          handleSmartZoom('out');
          return;
        case 'global.zoomReset':
          handleSmartZoom('reset');
          return;
        case 'workbench.toggleSplitOrientation':
          toggleSplitOrientation();
          return;
        case 'workbench.captureFrame':
          if (source === 'native') void window.studydesk?.startSelection();
          return;
        case 'notes.captureVideoFrame':
          if (source === 'native') void desk.captureVideoFrame();
          return;
        case 'notes.selectCaptureFrame':
          if (source === 'native') void window.studydesk?.startSelection();
          return;
        case 'workbench.grabAudioTranscript':
          if (source === 'native') void desk.requestAudioGrab();
          return;
        case 'workbench.toggleOutputMute':
          if (source === 'dom') void desk.runWebOp({ op: 'toggle-output-mute' });
          return;
        case 'workbench.courseZoomIn':
          if (source === 'dom') void desk.adjustZoom({ target: 'course', action: 'in' });
          return;
        case 'workbench.courseZoomOut':
          if (source === 'dom') void desk.adjustZoom({ target: 'course', action: 'out' });
          return;
        case 'workbench.courseZoomReset':
          if (source === 'dom') void desk.adjustZoom({ target: 'course', action: 'reset' });
          return;
        case 'workbench.detachCurrentModule': {
          const detachable: ModuleId[] = ['video', 'notes', 'tasks', 'vault', 'pdf', 'practice'];
          const targetModule: ModuleId = detachable.includes(activeModule)
            ? activeModule
            : 'notes';
          void desk.openModuleWindow(targetModule).then((res) => {
            if (!res.ok && res.error) desk.pushToast('error', res.error);
          });
          return;
        }
        case 'notes.saveNote':
        case 'notes.insertTimestamp':
        case 'notes.toggleSourceMode': {
          if (
            currentModule !== 'workbench' &&
            currentModule !== 'notes' &&
            currentModule !== 'vault'
          ) {
            return;
          }
          window.dispatchEvent(
            new CustomEvent('studydesk:shortcut-command', { detail: { commandId } })
          );
          return;
        }
        case 'notes.newNote': {
          if (standaloneModule && standaloneModule !== 'vault') return;
          // One-shot pending request consumed by VaultNotesModule once `active` is true,
          // mirroring openRelPath. Never dispatch synchronously across a module switch.
          vaultNewNoteSeqRef.current += 1;
          setVaultNewNoteRequest({
            nonce: Date.now() * 1000 + vaultNewNoteSeqRef.current
          });
          if (!standaloneModule && currentModule !== 'vault') {
            setActiveModule('vault');
          }
          return;
        }
        case 'notes.openInObsidian':
          if (standaloneModule && standaloneModule !== 'vault') {
            desk.pushToast('info', '请在主窗口的笔记库打开一篇笔记后按快捷键在 Obsidian 中打开');
          } else if (currentModule !== 'vault') {
            setActiveModule('vault');
            desk.pushToast('info', '请在笔记库打开一篇笔记后按快捷键在 Obsidian 中打开');
          } else {
            window.dispatchEvent(
              new CustomEvent('studydesk:shortcut-command', { detail: { commandId } })
            );
          }
          return;
        case 'practice.resolveIssue':
        case 'practice.pinToBlackboard':
        case 'practice.previousItem':
        case 'practice.nextItem':
          return;
        case 'practice.newPaper': {
          if (standaloneModule && standaloneModule !== 'practice') return;
          if (currentModule !== 'practice') {
            try {
              window.sessionStorage.setItem('studydesk.practice.pendingNewPaper', '1');
            } catch {
              // ignore storage errors
            }
            if (!standaloneModule) setActiveModule('practice');
          } else {
            window.dispatchEvent(
              new CustomEvent('studydesk:shortcut-command', { detail: { commandId } })
            );
          }
          return;
        }
        default:
          return;
      }
    },
    [
      desk,
      handleSmartZoom,
      isCaptureLockActiveNow,
      isModalBlockingNow,
      openSettingsFromShortcut,
      setActiveModule,
      standaloneModule,
      toggleBackgroundDistillNow,
      toggleSplitOrientation,
      videoMounted
    ]
  );

  // Main-process forwarded commands (embedded course WebContentsView focus, application menu, detached windows).
  useEffect(() => {
    const unsub = window.studydesk?.onShortcutTriggered?.((payload) => {
      if (!payload?.commandId) return;
      if (standaloneModule) {
        if (payload.commandId === 'notes.newNote') {
          if (standaloneModule !== 'vault') return;
          vaultNewNoteSeqRef.current += 1;
          setVaultNewNoteRequest({
            nonce: Date.now() * 1000 + vaultNewNoteSeqRef.current
          });
          return;
        }
        if (payload.commandId === 'notes.saveNote') {
          if (standaloneModule !== 'notes' && standaloneModule !== 'vault') return;
          window.dispatchEvent(
            new CustomEvent('studydesk:shortcut-command', { detail: { commandId: payload.commandId } })
          );
          return;
        }
        return;
      }
      executeShortcutCommand(payload.commandId, 'native', payload.source ?? 'main-window');
    });
    return () => unsub?.();
  }, [executeShortcutCommand, standaloneModule]);

  // Renderer keyboard shortcuts driven by shortcutRegistry + user overrides (single source of truth).
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const isCaptureLockActive = (): boolean =>
      Boolean((window as unknown as { __studydeskShortcutCapture?: boolean }).__studydeskShortcutCapture);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (isCaptureLockActive() || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const bindings = effectiveShortcutsRef.current;
      const typing = isTypingTarget(event.target);
      const modalNow = isModalBlockingNow();

      // Check all bindable commands against effective shortcuts.
      const order: ShortcutCommandId[] = [
        'workbench.toggleBackgroundDistill',
        'global.commandPalette',
        'global.openSettings',
        'global.toggleSidebar',
        'global.openModuleHome',
        'global.openModuleWorkbench',
        'global.openModuleTasks',
        'global.openModuleVault',
        'global.openModulePdf',
        'global.openModulePractice',
        'global.zoomIn',
        'global.zoomOut',
        'global.zoomReset',
        'global.shortcutHelp',
        'global.focusAddressBar',
        'workbench.toggleSplitOrientation',
        'workbench.toggleOutputMute',
        'workbench.courseZoomIn',
        'workbench.courseZoomOut',
        'workbench.courseZoomReset',
        'workbench.detachCurrentModule',
        'notes.saveNote',
        'notes.insertTimestamp',
        'notes.newNote',
        'notes.toggleSourceMode',
        'notes.openInObsidian',
        'practice.resolveIssue',
        'practice.newPaper'
      ];
      for (const id of order) {
        const binding = bindings[id];
        if (!binding) continue;
        if (!validateShortcutRecording(id, binding).ok) continue;
        // Bare single keys (S, A, P, K, J) never fire inside text inputs; let their dedicated owners handle them.
        const isBareKey = !binding.includes('+');
        if (isBareKey) continue; // bare keys are owned by their scoped modules so typing is never hijacked
        if (!matchesShortcutEvent(event, binding)) continue;
        // Notes commands when NotesPanel/Vault is active are handled by their own capture listeners to preserve caret; skip duplicates.
        if (
          (id === 'notes.saveNote' || id === 'notes.insertTimestamp' || id === 'notes.toggleSourceMode') &&
          (activeModule === 'workbench' || activeModule === 'notes' || activeModule === 'vault')
        ) {
          continue;
        }
        if (id === 'notes.newNote' && activeModule === 'vault') {
          continue; // VaultNotesModule owns its own active keydown once in every window
        }
        if (id === 'practice.resolveIssue') {
          continue; // owned by PracticeV3IssuesFlowView
        }
        if (!checkShortcutCommandGate(id, { modalOpen: modalNow, source: 'dom' }).allowed) continue;
        if (modalNow && !(id === 'global.shortcutHelp' && shortcutHelpOpen)) continue;
        event.preventDefault();
        executeShortcutCommand(id, 'dom');
        return;
      }

      // Keep `?` as a convenient non-conflicting companion for opening shortcut help.
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key === '?' &&
        !typing &&
        !paletteOpen
      ) {
        event.preventDefault();
        setShortcutHelpOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeModule,
    domOverlayOpen,
    executeShortcutCommand,
    paletteOpen,
    shortcutHelpOpen,
    strategyModalOpen
  ]);

  // Route menu/main Cmd+L directly to the single browser address bar (removes duplicate TopBar URL form).
  useEffect(() => {
    if (!desk.urlEditorOpen) return;
    if (isModalBlockingNow()) return;
    desk.setUrlEditorOpen(false);
    if (standaloneModule) {
      if (standaloneModule !== 'video') return;
    } else if (!videoMounted) {
      setActiveModule('workbench');
    }
    setFocusAddressNonce((n) => n + 1);
  }, [desk, videoMounted, standaloneModule, isModalBlockingNow]);

  const consumeFocusAddressRequest = useCallback(() => {
    setFocusAddressNonce(0);
  }, []);

  const consumeVaultNewNoteRequest = useCallback(() => {
    setVaultNewNoteRequest(null);
  }, []);

  const sendWorkbenchBoundsNow = useCallback(
    (bounds: ViewportBounds): void => {
      const envelope: CourseBoundsEnvelope = {
        ...bounds,
        modalOpen: isModalBlockingNow(),
        activeModule: activeModuleRef.current
      };
      setCourseBounds(envelope);
    },
    [isModalBlockingNow, setCourseBounds]
  );

  const handleWorkbenchSetBounds = useCallback(
    (bounds: ViewportBounds) => {
      const nextRect = bounds.visible
        ? toSafeAreaRect({
            left: bounds.x,
            top: bounds.y,
            width: bounds.width,
            height: bounds.height
          })
        : null;
      setCourseSlotRect((prev) => (sameSafeAreaRect(prev, nextRect) ? prev : nextRect));
      if (!bounds.visible) {
        boundsRafConsumerRef.current?.cancel();
        sendWorkbenchBoundsNow(bounds);
        return;
      }
      boundsRafConsumerRef.current?.schedule(bounds);
    },
    [sendWorkbenchBoundsNow]
  );

  // Measure DOM safe-area panes (notes panel, sidebar, viewport) without ever hiding the native view.
  useLayoutEffect(() => {
    if (standaloneModule || typeof window === 'undefined') return undefined;
    let raf = 0;
    const measure = (): void => {
      raf = 0;
      const root = appRootRef.current;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setViewportSize((prev) =>
        prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh }
      );
      if (!nativeViewVisible || !root || typeof root.querySelector !== 'function') {
        setNotesPaneRect((prev) => (prev === null ? prev : null));
        setSidebarRect((prev) => (prev === null ? prev : null));
        return;
      }
      const notesEl = root.querySelector('.split-workbench .notes-panel');
      const nextNotes = notesEl ? toSafeAreaRect(notesEl.getBoundingClientRect()) : null;
      const snavEl = root.querySelector('aside.snav:not(.is-collapsed)');
      const nextSidebar = snavEl ? toSafeAreaRect(snavEl.getBoundingClientRect()) : null;
      setNotesPaneRect((prev) => (sameSafeAreaRect(prev, nextNotes) ? prev : nextNotes));
      setSidebarRect((prev) => (sameSafeAreaRect(prev, nextSidebar) ? prev : nextSidebar));
    };
    const schedule = (): void => {
      if (raf) return;
      raf = window.requestAnimationFrame(measure);
    };
    measure();
    const root = appRootRef.current;
    const observer =
      typeof ResizeObserver !== 'undefined' && root ? new ResizeObserver(schedule) : null;
    if (observer && root && typeof root.querySelector === 'function') {
      observer.observe(root);
      const notesEl = root.querySelector('.split-workbench .notes-panel');
      const snavEl = root.querySelector('aside.snav');
      if (notesEl) observer.observe(notesEl);
      if (snavEl) observer.observe(snavEl);
    }
    window.addEventListener('resize', schedule);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [
    activeModule,
    mainSidebar.width,
    nativeViewVisible,
    sidebarCollapsed,
    splitMode,
    splitRatio,
    standaloneModule,
    uiZoomFactor,
    verticalRatio
  ]);

  const safeArea = useMemo(
    () =>
      computeNativeViewSafeArea({
        nativeViewVisible,
        activeModule,
        splitMode,
        courseRect: courseSlotRect,
        notesPaneRect,
        sidebarRect,
        viewport: viewportSize
      }),
    [
      activeModule,
      courseSlotRect,
      nativeViewVisible,
      notesPaneRect,
      sidebarRect,
      splitMode,
      viewportSize
    ]
  );

  const boundsRafConsumerRef = useRef<ReturnType<
    typeof createRafLatestConsumer<ViewportBounds>
  > | null>(null);
  const sendWorkbenchBoundsNowRef = useRef(sendWorkbenchBoundsNow);
  sendWorkbenchBoundsNowRef.current = sendWorkbenchBoundsNow;
  if (!boundsRafConsumerRef.current) {
    boundsRafConsumerRef.current = createRafLatestConsumer<ViewportBounds>((bounds) => {
      sendWorkbenchBoundsNowRef.current(bounds);
    });
  }

  useEffect(() => {
    return () => {
      dividerCleanupRef.current?.();
      dividerCleanupRef.current = null;
      boundsRafConsumerRef.current?.cancel();
    };
  }, []);

  /**
   * Pure drag-ratio computation: latest pointer coordinates are consumed once
   * per animation frame; pointerup flushes the final unconsumed pointer position.
   */
  const startDividerDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const container = splitContainerRef.current;
    if (!container) return;
    event.preventDefault();
    dividerCleanupRef.current?.();
    const dividerEl = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      dividerEl.setPointerCapture(pointerId);
    } catch {
      // ignore if capture is unsupported
    }
    const isVertical = splitMode === 'vertical';

    const consumer = createRafLatestConsumer<{ clientX: number; clientY: number }>((point) => {
      const rect = container.getBoundingClientRect();
      if (isVertical) {
        if (rect.height <= 0) return;
        const ratio = (point.clientY - rect.top) / rect.height;
        applySplitRatio('vertical', ratio);
      } else {
        if (rect.width <= 0) return;
        const ratio = (point.clientX - rect.left) / rect.width;
        applySplitRatio('horizontal', ratio);
      }
    });

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      consumer.schedule({ clientX: moveEvent.clientX, clientY: moveEvent.clientY });
    };
    const onFinish = (finishEvent?: Event): void => {
      if (
        finishEvent &&
        'pointerId' in finishEvent &&
        typeof finishEvent.pointerId === 'number' &&
        finishEvent.pointerId !== pointerId
      ) {
        return;
      }
      if (finishEvent && finishEvent.type === 'pointerup' && 'clientX' in finishEvent) {
        const pointerUp = finishEvent as PointerEvent;
        consumer.flush({ clientX: pointerUp.clientX, clientY: pointerUp.clientY });
        cleanup(false);
        return;
      }
      cleanup(true);
    };
    const cleanup = (flushPending = true): void => {
      if (flushPending) consumer.flush();
      else consumer.cancel();
      try {
        if (dividerEl.hasPointerCapture(pointerId)) dividerEl.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onFinish);
      window.removeEventListener('pointercancel', onFinish);
      window.removeEventListener('blur', onFinish);
      dividerCleanupRef.current = null;
    };
    dividerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onFinish);
    window.addEventListener('pointercancel', onFinish);
    window.addEventListener('blur', onFinish);
  };
  const handleDividerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const orientation: CourseSplitOrientation =
      splitMode === 'vertical' ? 'vertical' : 'horizontal';
    const current = orientation === 'vertical' ? verticalRatio : splitRatio;
    const { min, max } = courseSplitRatioBounds(orientation);
    const step = event.shiftKey ? 0.08 : 0.03;
    const decreaseKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
    const increaseKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
    if (event.key === decreaseKey) {
      event.preventDefault();
      applySplitRatio(orientation, current - step);
    } else if (event.key === increaseKey) {
      event.preventDefault();
      applySplitRatio(orientation, current + step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applySplitRatio(orientation, min);
    } else if (event.key === 'End') {
      event.preventDefault();
      applySplitRatio(orientation, max);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      resetSplitRatio(orientation);
    }
  };

  const renderStandalone = (mod: ModuleId): ReactElement => {
    if (mod === 'notes') {
      return (
        <ModuleErrorBoundary moduleName="伴看笔记">
          <NotesPanel
            state={desk.state}
            cardsState={desk.cardsState}
            surfaceMode="detached"
            focusRequest={desk.focusRequest}
            pendingNoteInserts={desk.pendingNoteInserts}
            onConsumePendingNoteInsert={desk.consumePendingNoteInsert}
            onStartSelection={() => {
              desk.pushToast('info', '框选重点画面请在主窗口中进行');
            }}
            onCaptureVideoFrame={desk.captureVideoFrame}
            onRequestAudio={async () => {
              desk.pushToast('info', '抓取课程音频请在主窗口中进行');
              return false;
            }}
            onDraft={desk.setDraft}
            onSaveNote={desk.saveNote}
            onDeleteCard={desk.deleteCard}
            onSelectDay={desk.selectDay}
            onOrganize={desk.organizeCard}
            onClearDraft={desk.clearDraft}
            onSetCurrent={desk.setCurrent}
            onToggleExpanded={desk.toggleExpanded}
            onSeek={desk.seek}
            onExportNotes={desk.exportNotes}
            onPromoteManual={desk.promoteManualSession}
            onDeleteAnnotation={desk.deleteAnnotation}
            onCopyText={desk.copyText}
            onRevealPath={desk.revealPath}
            onToast={desk.pushToast}
            onToggleFocus={() => setActiveModule('workbench')}
            onGetLessonNote={desk.getLessonNote}
            onSaveLessonNote={desk.saveLessonNote}
            onSaveLessonNoteToVault={desk.saveLessonNoteToVault}
            onListLessonNotes={desk.listLessonNotes}
            onReadVaultNote={desk.readVaultNote}
            onOpenVaultNote={openVaultNoteFromNotes}
            onOpenCourse={desk.openCourse}
            onRetryCardTranscribe={desk.retryCardTranscribe}
          />
        </ModuleErrorBoundary>
      );
    }
    if (mod === 'tasks') {
      return (
        <ModuleErrorBoundary moduleName="蒸馏池任务">
          <DistillQueueModule
            state={desk.state}
            surfaceMode="detached"
            distillTransition={desk.distillTransition}
            onPickLocalVideo={desk.pickLocalVideo}
            onSubmitLocalVideo={desk.submitLocalVideo}
            onStartWebDistill={handleStartWebDistill}
            onStopWebDistill={handleStopWebDistill}
            onPromoteManual={desk.promoteManualSession}
            onUpdateTask={desk.updateTask}
            onDeleteTask={desk.deleteTask}
            onAssignTasksProject={desk.assignTasksProject}
            onSetTasksArchived={desk.setTasksArchived}
            onRunOfflineAsr={desk.runOfflineAsr}
            onFinishPreparation={desk.finishPreparation}
            onGenerateAiDraft={desk.generateAiDraft}
            onReadAiDraft={desk.readAiDraft}
            onPublishAiDraft={desk.publishAiDraft}
            onInspectTask={desk.inspectTask}
            onFetchTaskThumbs={desk.fetchTaskThumbs}
            onDeleteTaskFrame={desk.deleteTaskFrame}
            onDeleteTaskFrames={desk.deleteTaskFrames}
            onGetTaskCoverage={desk.getTaskCoverage}
            onStartBackfill={desk.startTaskBackfill}
            localVideoHostingMode={desk.state?.settingsSummary?.localVideoHostingMode ?? 'move'}
            onOpenCourse={handleOpenCourseAt}
            onTaskVideoAction={desk.videoActionOnTask}
            onRelinkTaskLocalVideo={desk.relinkTaskLocalVideo}
            onOpenTaskWebSource={desk.openTaskWebSource}
            onEnsureVideoGitignore={desk.ensureVideoGitignore}
            onCopyText={desk.copyText}
            onToast={desk.pushToast}
            onOpenDistillStrategy={openDistillStrategy}
          />
        </ModuleErrorBoundary>
      );
    }
    if (mod === 'vault') {
      return (
        <ModuleErrorBoundary moduleName="笔记库">
          <VaultNotesModule
            vaultPath={desk.state?.vaultPath ?? ''}
            notes={desk.state?.notes ?? []}
            surfaceMode="detached"
            openRelPath={vaultOpenRequest}
            newNoteRequest={vaultNewNoteRequest}
            onConsumeNewNoteRequest={consumeVaultNewNoteRequest}
            active
            vaultHost={vaultHost}
            flashcardsApi={desk.flashcardsApi}
            onRevealPath={desk.revealPath}
            onRevealNote={desk.revealVaultNote}
            onReadNote={desk.readVaultNote}
            onCopyText={desk.copyText}
            onToast={desk.pushToast}
          />
        </ModuleErrorBoundary>
      );
    }
    if (mod === 'pdf') {
      return (
        <ModuleErrorBoundary moduleName="文档">
          <PdfPptModule
            surfaceMode="detached"
            zoomCommand={pdfZoomCommand}
            onToast={desk.pushToast}
            onCreateQuestionFromExcerpt={
              isModuleVisible('practice', hiddenModules, plugins)
                ? async (input) => {
                    const res = await window.studydesk?.practice?.createQuestion(input);
                    return Boolean(res?.ok);
                  }
                : undefined
            }
          />
        </ModuleErrorBoundary>
      );
    }
    if (mod === 'practice') {
      return (
        <ModuleErrorBoundary moduleName="错题">
          <PracticeModuleHost
            surfaceMode="detached"
            onToast={desk.pushToast}
            onRevealPath={desk.revealPath}
            onRegisterFlush={registerPracticeFlush}
          />
        </ModuleErrorBoundary>
      );
    }
    return (
      <ModuleErrorBoundary moduleName="媒体页">
        <VideoCourseModule
          state={desk.state}
          surfaceMode="detached"
          nativeViewVisible={nativeViewVisible}
          uiZoomFactor={uiZoomFactor}
          focusAddressNonce={focusAddressNonce}
          onConsumeFocusAddress={consumeFocusAddressRequest}
          onSetBounds={handleWorkbenchSetBounds}
          onOpenCourse={desk.openCourse}
          onReloadCourse={desk.reloadCourse}
          onStartSelection={desk.startSelection}
          onRequestAudio={desk.requestAudioGrab}
          onRunWebOp={desk.runWebOp}
          onToggleFocus={() => setActiveModule('workbench')}
          onOpenDistillStrategy={openDistillStrategy}
        />
      </ModuleErrorBoundary>
    );
  };

  if (standaloneModule) {
    const { effectiveModule, status } = resolveStandaloneRoute(
      standaloneModule,
      activeModule,
      desk.state !== null,
      hiddenModules,
      plugins
    );
    const desc = CORE_MODULES.find((item) => item.id === effectiveModule);
    const detachedContent =
      status === 'loading' ? (
        <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>正在加载设置…</div>
      ) : status === 'hidden' ? (
        <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
          <div
            style={{
              padding: 32,
              borderRadius: 16,
              background: 'var(--surface, white)',
              textAlign: 'center'
            }}
          >
            <p>该模块已在设置中隐藏，可在主窗口「设置 → 外观与系统」中重新开启</p>
            <button type="button" onClick={() => window.close()}>
              关闭此窗口
            </button>
          </div>
        </div>
      ) : (
        renderStandalone(effectiveModule)
      );
    return (
      <div className="app is-detached">
        <div className="detached-titlebar">
          <BrandLogo variant={brandLogo} size={18} className="detached-brand-mark" />
          <span className="detached-title-label">StudyDesk · {desc?.label ?? effectiveModule}</span>
        </div>
        <main className="detached-main">{detachedContent}</main>
        <CommandPalette
          open={paletteOpen}
          state={desk.state}
          splitOrientation={splitMode}
          onClose={() => setPaletteOpen(false)}
          onSelectModule={setActiveModule}
          onOpenVaultNote={(relPath) => {
            setActiveModule('vault');
            setVaultOpenRequest({ relPath, nonce: Date.now() });
          }}
          onOpenPdfDoc={(docId, page) => {
            if (!isModuleVisible('pdf', hiddenModules, plugins)) return;
            setActiveModule('pdf');
            setPdfOpenRequest({ docId, page, nonce: Date.now() });
          }}
          onOpenCourse={handleOpenCourseAt}
          onSearchKb={desk.searchKb}
          onListLessonNotes={desk.listLessonNotes}
          onToggleSplitOrientation={toggleSplitOrientation}
          onToggleSidebar={() => setSidebarManual(!sidebarCollapsed)}
          onOpenShortcutHelp={() => setShortcutHelpOpen(true)}
          onRevealPath={desk.revealPath}
        />
        <ShortcutHelpModal open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} overrides={desk.state?.settingsSummary?.shortcuts} />
        <DistillStrategyModal
          open={strategyModalOpen}
          summary={desk.state?.settingsSummary}
          autoCapture={desk.state?.autoCapture}
          onClose={() => setStrategyModalOpen(false)}
          onGetSettings={desk.getSettings}
          onUpdateSettings={desk.updateSettings}
          onToast={desk.pushToast}
        />
        <ZoomHud factor={uiZoomFactor} onReset={handleResetUiZoom} />
        <ToastStack toasts={desk.toasts} />
      </div>
    );
  }

  return (
    <div
      ref={appRootRef}
      className={`app${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}${safeArea.active ? ' has-native-view' : ''}`}
      style={{ '--sidebar-width': `${mainSidebar.width}px`, ...safeArea.cssVars } as CSSProperties}
    >
      <SidebarNav
        activeModule={activeModule}
        collapsed={sidebarCollapsed}
        brandLogo={brandLogo}
        distillActive={Boolean(desk.state?.autoCapture?.active)}
        hiddenModules={hiddenModules}
        plugins={plugins}
        clampToSidebar={safeArea.active}
        onSelectModule={setActiveModule}
        onToggleCollapse={() => setSidebarManual(!sidebarCollapsed)}
        onOpenSearch={() => setPaletteOpen(true)}
        onHideModule={handleHideModule}
        resizeHandleProps={mainSidebar.handleProps}
      />

      <div className="app-shell">
        <TopBar
          activeModule={activeModule}
          state={desk.state}
          lessonCardCount={lessonCardCount}
          distillTransition={desk.distillTransition}
          splitOrientation={splitMode}
          collapsed={sidebarCollapsed}
          brandLogo={brandLogo}
          onStartWebDistill={handleStartWebDistill}
          onStopWebDistill={handleStopWebDistill}
          onToggleSplitOrientation={toggleSplitOrientation}
          onNavigateTasks={() => setActiveModule('tasks')}
          onToggleCollapse={() => setSidebarManual(!sidebarCollapsed)}
        />

        {desk.state?.configWarning ? (
          <div className="config-warning-banner" role="alert" data-testid="config-warning-banner">
            <span>配置异常提醒：{desk.state.configWarning}</span>
            <button
              type="button"
              className="ghost-button compact"
              onClick={() => setActiveModule('settings')}
            >
              前往设置查看
            </button>
          </div>
        ) : null}

        <main className="workspace" ref={splitContainerRef}>
          {activeModule === 'home' ? (
            <HomeModule
              state={desk.state}
              hiddenModules={hiddenModules}
              plugins={plugins}
              sessionCache={moduleSessionCache}
              onNavigate={setActiveModule}
              onSearch={() => setPaletteOpen(true)}
              onOpenNote={(relPath) => {
                setActiveModule('vault');
                setVaultOpenRequest({ relPath, nonce: Date.now() });
              }}
              onOpenWeb={() => {
                setActiveModule('workbench');
                setFocusAddressNonce((n) => n + 1);
              }}
              onOpenLocal={() => {
                setOpenLocalRequested(true);
                setActiveModule('tasks');
              }}
              onContinue={(url) => {
                setActiveModule('workbench');
                if (desk.state?.course.url !== url) void desk.openCourse(url);
              }}
            />
          ) : null}
          {activeModule === 'workbench' ? (
            <div
              className={`split-workbench${splitMode === 'vertical' ? ' is-vertical' : ''}`}
              style={
                splitMode === 'vertical'
                  ? {
                      gridTemplateRows: `minmax(200px, ${Math.round(verticalRatio * 100)}fr) 6px minmax(170px, ${Math.round((1 - verticalRatio) * 100)}fr)`
                    }
                  : {
                      gridTemplateColumns: `minmax(300px, ${Math.round(splitRatio * 100)}fr) 6px minmax(300px, ${Math.round((1 - splitRatio) * 100)}fr)`
                    }
              }
            >
              <ModuleErrorBoundary moduleName="媒体页">
                <VideoCourseModule
                  state={desk.state}
                  surfaceMode="docked"
                  splitOrientation={splitMode}
                  nativeViewVisible={nativeViewVisible}
                  uiZoomFactor={uiZoomFactor}
                  focusAddressNonce={focusAddressNonce}
                  onConsumeFocusAddress={consumeFocusAddressRequest}
                  onSetBounds={handleWorkbenchSetBounds}
                  onOpenCourse={desk.openCourse}
                  onReloadCourse={desk.reloadCourse}
                  onStartSelection={desk.startSelection}
                  onRequestAudio={desk.requestAudioGrab}
                  onRunWebOp={desk.runWebOp}
                  onToggleFocus={() => setActiveModule('video')}
                  onFit16x9={fit16x9}
                  onOpenDistillStrategy={openDistillStrategy}
                />
              </ModuleErrorBoundary>

              <div
                className={`split-divider${splitMode === 'vertical' ? ' is-horizontal' : ''}`}
                role="separator"
                tabIndex={0}
                aria-orientation={splitMode === 'vertical' ? 'horizontal' : 'vertical'}
                aria-valuemin={splitMode === 'vertical' ? 28 : 25}
                aria-valuemax={78}
                aria-valuenow={Math.round(
                  (splitMode === 'vertical' ? verticalRatio : splitRatio) * 100
                )}
                aria-label={
                  splitMode === 'vertical'
                    ? '拖动或按上下方向键调整视频区与下方笔记区高度比例'
                    : '拖动或按左右方向键调整课程区与笔记区宽度比例'
                }
                title={
                  splitMode === 'vertical'
                    ? '拖动或方向键调整上下高度比例（双击或 Enter 复位）'
                    : '拖动或方向键调整左右宽度比例（双击或 Enter 复位）'
                }
                onPointerDown={startDividerDrag}
                onKeyDown={handleDividerKeyDown}
                onDoubleClick={() =>
                  resetSplitRatio(splitMode === 'vertical' ? 'vertical' : 'horizontal')
                }
              />

              <ModuleErrorBoundary moduleName="伴看笔记">
                <NotesPanel
                  state={desk.state}
                  cardsState={desk.cardsState}
                  surfaceMode="docked"
                  layoutOrientation={splitMode}
                  focusRequest={desk.focusRequest}
                  pendingNoteInserts={desk.pendingNoteInserts}
                  onConsumePendingNoteInsert={desk.consumePendingNoteInsert}
                  onStartSelection={desk.startSelection}
                  onCaptureVideoFrame={desk.captureVideoFrame}
                  onRequestAudio={desk.requestAudioGrab}
                  onDraft={desk.setDraft}
                  onSaveNote={desk.saveNote}
                  onDeleteCard={desk.deleteCard}
                  onSelectDay={desk.selectDay}
                  onOrganize={desk.organizeCard}
                  onClearDraft={desk.clearDraft}
                  onSetCurrent={desk.setCurrent}
                  onToggleExpanded={desk.toggleExpanded}
                  onSeek={desk.seek}
                  onExportNotes={desk.exportNotes}
                  onPromoteManual={desk.promoteManualSession}
                  onDeleteAnnotation={desk.deleteAnnotation}
                  onCopyText={desk.copyText}
                  onRevealPath={desk.revealPath}
                  onToast={desk.pushToast}
                  onToggleFocus={() => setActiveModule('notes')}
                  onDetachWindow={() => void desk.openModuleWindow('notes')}
                  onGetLessonNote={desk.getLessonNote}
                  onSaveLessonNote={desk.saveLessonNote}
                  onSyncLessonNoteRefs={desk.syncLessonNoteRefs}
                  onSaveLessonNoteToVault={desk.saveLessonNoteToVault}
                  onListLessonNotes={desk.listLessonNotes}
                  onReadVaultNote={desk.readVaultNote}
                  onOpenVaultNote={openVaultNoteFromNotes}
                  onOpenCourse={desk.openCourse}
                  onNavigateTasks={() => setActiveModule('tasks')}
                  onRetryCardTranscribe={desk.retryCardTranscribe}
                  onFlushVault={() => vaultHostRef.current.flushAll()}
                />
              </ModuleErrorBoundary>
            </div>
          ) : null}

          {activeModule === 'video' ? (
            <ModuleErrorBoundary moduleName="媒体页">
              <VideoCourseModule
                state={desk.state}
                surfaceMode="focused"
                nativeViewVisible={nativeViewVisible}
                uiZoomFactor={uiZoomFactor}
                focusAddressNonce={focusAddressNonce}
                onConsumeFocusAddress={consumeFocusAddressRequest}
                onSetBounds={handleWorkbenchSetBounds}
                onOpenCourse={desk.openCourse}
                onReloadCourse={desk.reloadCourse}
                onStartSelection={desk.startSelection}
                onRequestAudio={desk.requestAudioGrab}
                onRunWebOp={desk.runWebOp}
                onToggleFocus={() => setActiveModule('workbench')}
                onOpenDistillStrategy={openDistillStrategy}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'notes' ? (
            <ModuleErrorBoundary moduleName="伴看笔记">
              <NotesPanel
                state={desk.state}
                cardsState={desk.cardsState}
                surfaceMode="focused"
                focusRequest={desk.focusRequest}
                pendingNoteInserts={desk.pendingNoteInserts}
                onConsumePendingNoteInsert={desk.consumePendingNoteInsert}
                onStartSelection={desk.startSelection}
                onCaptureVideoFrame={desk.captureVideoFrame}
                onRequestAudio={desk.requestAudioGrab}
                onDraft={desk.setDraft}
                onSaveNote={desk.saveNote}
                onDeleteCard={desk.deleteCard}
                onSelectDay={desk.selectDay}
                onOrganize={desk.organizeCard}
                onClearDraft={desk.clearDraft}
                onSetCurrent={desk.setCurrent}
                onToggleExpanded={desk.toggleExpanded}
                onSeek={desk.seek}
                onExportNotes={desk.exportNotes}
                onPromoteManual={desk.promoteManualSession}
                onDeleteAnnotation={desk.deleteAnnotation}
                onCopyText={desk.copyText}
                onRevealPath={desk.revealPath}
                onToast={desk.pushToast}
                onToggleFocus={() => setActiveModule('workbench')}
                onDetachWindow={() => void desk.openModuleWindow('notes')}
                onGetLessonNote={desk.getLessonNote}
                onSaveLessonNote={desk.saveLessonNote}
                onSyncLessonNoteRefs={desk.syncLessonNoteRefs}
                onSaveLessonNoteToVault={desk.saveLessonNoteToVault}
                onListLessonNotes={desk.listLessonNotes}
                onReadVaultNote={desk.readVaultNote}
                onOpenVaultNote={openVaultNoteFromNotes}
                onOpenCourse={desk.openCourse}
                onNavigateTasks={() => setActiveModule('tasks')}
                onRetryCardTranscribe={desk.retryCardTranscribe}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'tasks' ? (
            <ModuleErrorBoundary moduleName="蒸馏池">
              <DistillQueueModule
                state={desk.state}
                surfaceMode="focused"
                sessionCache={moduleSessionCache}
                distillTransition={desk.distillTransition}
                onPickLocalVideo={desk.pickLocalVideo}
                onSubmitLocalVideo={desk.submitLocalVideo}
                onStartWebDistill={handleStartWebDistill}
                onStopWebDistill={handleStopWebDistill}
                onPromoteManual={desk.promoteManualSession}
                onUpdateTask={desk.updateTask}
                onDeleteTask={desk.deleteTask}
                onAssignTasksProject={desk.assignTasksProject}
                onSetTasksArchived={desk.setTasksArchived}
                onRunOfflineAsr={desk.runOfflineAsr}
                onFinishPreparation={desk.finishPreparation}
                onGenerateAiDraft={desk.generateAiDraft}
                onReadAiDraft={desk.readAiDraft}
                onPublishAiDraft={desk.publishAiDraft}
                onInspectTask={desk.inspectTask}
                onFetchTaskThumbs={desk.fetchTaskThumbs}
                onDeleteTaskFrame={desk.deleteTaskFrame}
                onDeleteTaskFrames={desk.deleteTaskFrames}
                onGetTaskCoverage={desk.getTaskCoverage}
                onStartBackfill={desk.startTaskBackfill}
                localVideoHostingMode={desk.state?.settingsSummary?.localVideoHostingMode ?? 'move'}
                onOpenCourse={handleOpenCourseAt}
                onTaskVideoAction={desk.videoActionOnTask}
                onRelinkTaskLocalVideo={desk.relinkTaskLocalVideo}
                onOpenTaskWebSource={desk.openTaskWebSource}
                onEnsureVideoGitignore={desk.ensureVideoGitignore}
                onCopyText={desk.copyText}
                onToast={desk.pushToast}
                onDetachWindow={() => void desk.openModuleWindow('tasks')}
                onOpenDistillStrategy={openDistillStrategy}
              />
            </ModuleErrorBoundary>
          ) : null}

          <div
            hidden={activeModule !== 'vault'}
            style={
              activeModule === 'vault'
                ? { display: 'flex', flex: 1, minWidth: 0, minHeight: 0, flexDirection: 'column' }
                : { display: 'none' }
            }
          >
            <ModuleErrorBoundary moduleName="笔记库">
              <VaultNotesModule
                vaultPath={desk.state?.vaultPath ?? ''}
                notes={desk.state?.notes ?? []}
                surfaceMode="focused"
                active={activeModule === 'vault'}
                openRelPath={vaultOpenRequest}
                newNoteRequest={vaultNewNoteRequest}
                onConsumeNewNoteRequest={consumeVaultNewNoteRequest}
                vaultHost={vaultHost}
                flashcardsApi={desk.flashcardsApi}
                onRevealPath={desk.revealPath}
                onRevealNote={desk.revealVaultNote}
                onReadNote={desk.readVaultNote}
                onCopyText={desk.copyText}
                onToast={desk.pushToast}
                onDetachWindow={() => void desk.openModuleWindow('vault')}
              />
            </ModuleErrorBoundary>
          </div>

          {activeModule === 'pdf' ? (
            <ModuleErrorBoundary moduleName="文档">
              <PdfPptModule
                surfaceMode="focused"
                sessionCache={moduleSessionCache}
                zoomCommand={pdfZoomCommand}
                openDocRequest={pdfOpenRequest}
                onToast={desk.pushToast}
                onCreateQuestionFromExcerpt={
                  isModuleVisible('practice', hiddenModules, plugins)
                    ? async (input) => {
                        const res = await window.studydesk?.practice?.createQuestion(input);
                        return Boolean(res?.ok);
                      }
                    : undefined
                }
                onDetachWindow={() => void desk.openModuleWindow('pdf')}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'practice' ? (
            <ModuleErrorBoundary moduleName="错题">
              <PracticeModuleHost
                surfaceMode="focused"
                onToast={desk.pushToast}
                onRevealPath={desk.revealPath}
                onRegisterFlush={registerPracticeFlush}
                onDetachWindow={() => void desk.openModuleWindow('practice')}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'settings' ? (
            <ModuleErrorBoundary moduleName="设置">
              <SettingsModule
                state={desk.state}
                onBack={() => setActiveModule(lastNonSettingsModuleRef.current ?? 'home')}
                uiZoomFactor={uiZoomFactor}
                onGetSettings={desk.getSettings}
                onUpdateSettings={desk.updateSettings}
                onTestEndpoint={desk.testEndpoint}
                onGetAgentInfo={desk.getAgentInfo}
                onCheckAgent={desk.checkAgent}
                onGetPairingToken={desk.getPairingToken}
                onRotatePairingToken={desk.rotatePairingToken}
                onGetKbStatus={desk.getKbStatus}
                onReindexKb={desk.reindexKb}
                onSearchKb={desk.searchKb}
                onAdjustZoom={desk.adjustZoom}
                onCopyText={desk.copyText}
                onRevealPath={desk.revealPath}
                onRevealChromeExtension={desk.revealChromeExtension}
                onEnsureVideoGitignore={desk.ensureVideoGitignore}
                onToast={desk.pushToast}
              />
            </ModuleErrorBoundary>
          ) : null}
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        state={desk.state}
        splitOrientation={splitMode}
        onClose={() => setPaletteOpen(false)}
        onSelectModule={setActiveModule}
        onOpenVaultNote={(relPath) => {
          setActiveModule('vault');
          setVaultOpenRequest({ relPath, nonce: Date.now() });
          requestAnimationFrame(() => void vaultHostRef.current.flushAll());
        }}
        onOpenPdfDoc={(docId, page) => {
          if (!isModuleVisible('pdf', hiddenModules, plugins)) return;
          setActiveModule('pdf');
          setPdfOpenRequest({ docId, page, nonce: Date.now() });
        }}
        onOpenCourse={handleOpenCourseAt}
        onSearchKb={desk.searchKb}
        onListLessonNotes={desk.listLessonNotes}
        onToggleSplitOrientation={toggleSplitOrientation}
        onToggleSidebar={() => setSidebarManual(!sidebarCollapsed)}
        onOpenShortcutHelp={() => setShortcutHelpOpen(true)}
        onRevealPath={desk.revealPath}
      />
      <ShortcutHelpModal open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} overrides={desk.state?.settingsSummary?.shortcuts} />
      <DistillStrategyModal
        open={strategyModalOpen}
        summary={desk.state?.settingsSummary}
        autoCapture={desk.state?.autoCapture}
        onClose={() => setStrategyModalOpen(false)}
        onGetSettings={desk.getSettings}
        onUpdateSettings={desk.updateSettings}
        onToast={desk.pushToast}
      />
      <ZoomHud
        factor={uiZoomFactor}
        safePlacement={safeArea.zoomHud}
        onReset={handleResetUiZoom}
      />
      <ToastStack toasts={desk.toasts} safePlacement={safeArea.toast} />
    </div>
  );
}
