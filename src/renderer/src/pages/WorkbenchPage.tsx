import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { ZoomHud } from '../ui/ZoomHud';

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
  const [activeModule, setActiveModuleState] = useState<ModuleId>(standaloneModule ?? 'home');
  const [sidebarManual, setSidebarManual] = useState<boolean | null>(null);
  const [narrowWindow, setNarrowWindow] = useState<boolean>(() => window.innerWidth < 1160);
  const [splitMode, setSplitMode] = useState<CourseSplitOrientation>(readStoredSplitMode);
  const [splitRatios, setSplitRatios] = useState<CourseSplitRatios>(() => loadCourseSplitRatios());
  const splitRatiosRef = useRef(splitRatios);
  splitRatiosRef.current = splitRatios;
  const splitRatio = splitRatios.horizontal;
  const verticalRatio = splitRatios.vertical;
  const [focusAddressNonce, setFocusAddressNonce] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [openLocalRequested, setOpenLocalRequested] = useState(false);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [strategyModalOpen, setStrategyModalOpen] = useState(false);
  const [domOverlayOpen, setDomOverlayOpen] = useState(false);
  const [vaultOpenRequest, setVaultOpenRequest] = useState<{
    relPath: string;
    nonce: number;
  } | null>(null);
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

  const desk = useStudyDesk({ courseShortcutsEnabled: nativeViewVisible });
  const vaultHost = useVaultWorkspaceHost({
    vaultPath: desk.state?.vaultPath ?? '',
    onToast: desk.pushToast
  });
  const vaultHostRef = useRef(vaultHost);
  vaultHostRef.current = vaultHost;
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
      if (activeModuleRef.current !== 'vault' || target === 'vault') {
        setActiveModuleState(target);
        return;
      }
      void vaultHostRef.current.flushAll().then((ok) => {
        if (ok) setActiveModuleState(target);
        else desk.pushToast('error', VAULT_SWITCH_BLOCK_MESSAGE);
      });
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
    };
    const release = () => {
      document.documentElement.inert = false;
    };
    const flush = async () => {
      document.documentElement.inert = true;
      try {
        const ok = await vaultHostRef.current.flushAll();
        if (!ok) release();
        return ok;
      } catch {
        release();
        return false;
      }
    };
    host.__studyDeskFlushVault = flush;
    host.__studyDeskReleaseVault = release;
    return () => {
      if (host.__studyDeskFlushVault === flush) delete host.__studyDeskFlushVault;
      if (host.__studyDeskReleaseVault === release) delete host.__studyDeskReleaseVault;
      release();
    };
  }, []);

  useEffect(() => {
    const flushDrafts = () => {
      void vaultHostRef.current.flushAll();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (vaultHostRef.current.hasPending()) {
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

  // Post-commit, pre-paint guard for child-owned modals on the same React commit.
  useLayoutEffect(() => {
    if (standaloneModule) return;
    if (!nativeViewVisible || hasVisibleModalOverlay(document)) {
      setCourseBounds({ x: 0, y: 0, width: 0, height: 0, visible: false });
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

  // Renderer keyboard shortcuts (Cmd/Ctrl +/-/0, Cmd+B, Cmd+Shift+L, Cmd+L, Cmd+K, Cmd+,, ?)
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key === '?' &&
        !isTypingTarget(event.target) &&
        !paletteOpen
      ) {
        event.preventDefault();
        setShortcutHelpOpen((open) => !open);
        return;
      }
      if (!event.metaKey && !event.ctrlKey) return;
      if (event.altKey) return;
      const key = event.key;
      if (key === '=' || key === '+' || event.code === 'Equal' || event.code === 'NumpadAdd') {
        event.preventDefault();
        handleSmartZoom('in');
      } else if (
        key === '-' ||
        key === '_' ||
        event.code === 'Minus' ||
        event.code === 'NumpadSubtract'
      ) {
        event.preventDefault();
        handleSmartZoom('out');
      } else if (key === '0' || event.code === 'Digit0' || event.code === 'Numpad0') {
        event.preventDefault();
        handleSmartZoom('reset');
      } else if (event.shiftKey && key.toLowerCase() === 'l') {
        event.preventDefault();
        toggleSplitOrientation();
      } else if (!event.shiftKey && key.toLowerCase() === 'b') {
        event.preventDefault();
        setSidebarManual((prev) => !(prev !== null ? prev : window.innerWidth < 1160));
      } else if (!event.shiftKey && key.toLowerCase() === 'l') {
        event.preventDefault();
        if (!videoMounted) setActiveModule('workbench');
        setFocusAddressNonce((n) => n + 1);
      } else if (!event.shiftKey && key.toLowerCase() === 'k') {
        event.preventDefault();
        setShortcutHelpOpen(false);
        setPaletteOpen((open) => !open);
      } else if (!event.shiftKey && key === ',') {
        event.preventDefault();
        setActiveModule('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSmartZoom, toggleSplitOrientation, videoMounted, standaloneModule, paletteOpen]);

  // Route menu/main Cmd+L directly to the single browser address bar (removes duplicate TopBar URL form).
  useEffect(() => {
    if (!desk.urlEditorOpen) return;
    desk.setUrlEditorOpen(false);
    if (!videoMounted) setActiveModule('workbench');
    setFocusAddressNonce((n) => n + 1);
  }, [desk, videoMounted]);

  useEffect(() => {
    return () => {
      dividerCleanupRef.current?.();
      dividerCleanupRef.current = null;
    };
  }, []);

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
    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      const rect = container.getBoundingClientRect();
      if (isVertical) {
        if (rect.height <= 0) return;
        const ratio = (moveEvent.clientY - rect.top) / rect.height;
        applySplitRatio('vertical', ratio);
      } else {
        if (rect.width <= 0) return;
        const ratio = (moveEvent.clientX - rect.left) / rect.width;
        applySplitRatio('horizontal', ratio);
      }
    };
    const cleanup = (): void => {
      try {
        if (dividerEl.hasPointerCapture(pointerId)) dividerEl.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      dividerCleanupRef.current = null;
    };
    dividerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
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
            onStartSelection={() => {
              desk.pushToast('info', '框选重点画面请在主窗口中进行');
            }}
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
            onOpenCourse={desk.openCourse}
            onRetryCardTranscribe={desk.retryCardTranscribe}
          />
        </ModuleErrorBoundary>
      );
    }
    if (mod === 'tasks') {
      return (
        <ModuleErrorBoundary moduleName="待蒸馏任务">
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
            onRunOfflineAsr={desk.runOfflineAsr}
            onGenerateAiDraft={desk.generateAiDraft}
            onReadAiDraft={desk.readAiDraft}
            onPublishAiDraft={desk.publishAiDraft}
            onInspectTask={desk.inspectTask}
            onFetchTaskThumbs={desk.fetchTaskThumbs}
            onDeleteTaskFrame={desk.deleteTaskFrame}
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
          onSetBounds={desk.setCourseBounds}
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
        <ShortcutHelpModal open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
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
    <div className={`app${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}`}>
      <SidebarNav
        activeModule={activeModule}
        collapsed={sidebarCollapsed}
        brandLogo={brandLogo}
        distillActive={Boolean(desk.state?.autoCapture?.active)}
        hiddenModules={hiddenModules}
        plugins={plugins}
        onSelectModule={setActiveModule}
        onToggleCollapse={() => setSidebarManual(!sidebarCollapsed)}
        onOpenSearch={() => setPaletteOpen(true)}
        onHideModule={handleHideModule}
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
                  onSetBounds={desk.setCourseBounds}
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
                  onStartSelection={desk.startSelection}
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
                  onOpenCourse={desk.openCourse}
                  onNavigateTasks={() => setActiveModule('tasks')}
                  onRetryCardTranscribe={desk.retryCardTranscribe}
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
                onSetBounds={desk.setCourseBounds}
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
                onStartSelection={desk.startSelection}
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
                onOpenCourse={desk.openCourse}
                onNavigateTasks={() => setActiveModule('tasks')}
                onRetryCardTranscribe={desk.retryCardTranscribe}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'tasks' ? (
            <ModuleErrorBoundary moduleName="待蒸馏">
              <DistillQueueModule
                state={desk.state}
                surfaceMode="focused"
                distillTransition={desk.distillTransition}
                onPickLocalVideo={desk.pickLocalVideo}
                onSubmitLocalVideo={desk.submitLocalVideo}
                onStartWebDistill={handleStartWebDistill}
                onStopWebDistill={handleStopWebDistill}
                onPromoteManual={desk.promoteManualSession}
                onUpdateTask={desk.updateTask}
                onDeleteTask={desk.deleteTask}
                onRunOfflineAsr={desk.runOfflineAsr}
                onGenerateAiDraft={desk.generateAiDraft}
                onReadAiDraft={desk.readAiDraft}
                onPublishAiDraft={desk.publishAiDraft}
                onInspectTask={desk.inspectTask}
                onFetchTaskThumbs={desk.fetchTaskThumbs}
                onDeleteTaskFrame={desk.deleteTaskFrame}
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
                onDetachWindow={() => void desk.openModuleWindow('practice')}
              />
            </ModuleErrorBoundary>
          ) : null}

          {activeModule === 'settings' ? (
            <ModuleErrorBoundary moduleName="设置">
              <SettingsModule
                state={desk.state}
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
      <ShortcutHelpModal open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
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
