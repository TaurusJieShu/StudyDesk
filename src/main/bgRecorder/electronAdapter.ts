import {
  BrowserWindow,
  ipcMain,
  session,
  type Session,
  type WebContents
} from 'electron';
import {
  BG_DEFAULT_WINDOW_HEIGHT,
  BG_DEFAULT_WINDOW_WIDTH,
  BG_RECORDER_AUDIO_CONSTRAINTS,
  BG_RECORDER_IPC,
  BG_RECORDER_PARTITION,
  COURSE_PARTITION,
  isAllowedBackgroundHttpUrl,
  type BgRecorderAttachResult,
  type BgRecorderStopStats,
  type BgRect
} from './protocol';
import type {
  BgCaptureIntentRegistry,
  BgHiddenWindowHandle,
  BgRecorderBridge
} from './host';

/**
 * Production Electron adapter for Variant A:
 * - Normal-sized 1280×720 directly hidden `BrowserWindow` (never WebContentsView)
 * - `show: false`, `paintWhenInitiallyHidden: true`, `backgroundThrottling: false`,
 *   `autoplayPolicy: 'no-user-gesture-required'`, `partition: 'persist:course'`
 * - Isolated non-persistent `sd-bg-recorder` session hosting the minimal trusted
 *   local `resources/bg-recorder/recorder.html` surface.
 */
export function createElectronBgRecorderAdapter(options: {
  recorderHtmlFile: string;
  recorderPreloadFile: string;
  intentRegistry: BgCaptureIntentRegistry;
  installSessionPolicies: (ses: Session, label: 'bg-recorder') => void;
  log?: (type: string, data?: Record<string, unknown>) => void;
}): {
  createWindow: () => Promise<BgHiddenWindowHandle>;
  recorder: BgRecorderBridge;
  getRecorderWebContents: () => WebContents | null;
  getActiveTargetDocumentGeneration: () => number | null;
  destroyRecorderWindowIfIdle: () => boolean;
} {
  let recWin: BrowserWindow | null = null;
  let recInitPromise: Promise<BrowserWindow> | null = null;
  let activeSessionId: string | null = null;
  let activeTargetDocGeneration: number | null = null;
  let nextReqId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  let chunkHandler: ((sessionId: string, sampleRate: number, chunk: Float32Array) => void) | null =
    null;
  let eventHandler:
    | ((sessionId: string, event: string, detail: Record<string, unknown> | null) => void)
    | null = null;
  let ipcWired = false;

  const isTrustedRecorderSender = (event: Electron.IpcMainEvent): boolean => {
    if (!recWin || recWin.isDestroyed()) return false;
    if (event.sender !== recWin.webContents) return false;
    try {
      return event.senderFrame === recWin.webContents.mainFrame;
    } catch {
      return false;
    }
  };

  const ensureIpcWired = (): void => {
    if (ipcWired) return;
    ipcWired = true;
    ipcMain.on(BG_RECORDER_IPC.reply, (event, msg: unknown) => {
      if (!isTrustedRecorderSender(event)) return;
      const rec = msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
      const reqId = typeof rec?.reqId === 'number' ? rec.reqId : -1;
      const entry = pending.get(reqId);
      if (!entry) return;
      pending.delete(reqId);
      clearTimeout(entry.timer);
      const payload =
        rec?.payload && typeof rec.payload === 'object'
          ? (rec.payload as Record<string, unknown>)
          : null;
      if (payload?.ok === true) entry.resolve(payload.data);
      else entry.reject(new Error(String(payload?.error ?? 'Background recorder command failed')));
    });
    ipcMain.on(BG_RECORDER_IPC.chunk, (event, msg: unknown) => {
      if (!isTrustedRecorderSender(event)) return;
      const rec = msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
      if (!rec) return;
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      const sampleRate =
        typeof rec.sampleRate === 'number' && Number.isFinite(rec.sampleRate) ? rec.sampleRate : 0;
      const rawChunk = rec.chunk;
      if (!sessionId || sampleRate <= 0 || !rawChunk) return;
      const samples =
        rawChunk instanceof Float32Array
          ? rawChunk
          : ArrayBuffer.isView(rawChunk)
            ? new Float32Array(
                rawChunk.buffer.slice(rawChunk.byteOffset, rawChunk.byteOffset + rawChunk.byteLength)
              )
            : null;
      if (!samples || samples.length === 0) return;
      chunkHandler?.(sessionId, sampleRate, samples);
    });
    ipcMain.on(BG_RECORDER_IPC.event, (event, msg: unknown) => {
      if (!isTrustedRecorderSender(event)) return;
      const rec = msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
      if (!rec) return;
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
      const evt = typeof rec.event === 'string' ? rec.event : '';
      const detail =
        rec.detail && typeof rec.detail === 'object'
          ? (rec.detail as Record<string, unknown>)
          : null;
      if (!sessionId || !evt) return;
      eventHandler?.(sessionId, evt, detail);
    });
  };

  const ensureRecorderWindow = async (): Promise<BrowserWindow> => {
    if (recWin && !recWin.isDestroyed()) return recWin;
    if (recInitPromise) return recInitPromise;
    ensureIpcWired();
    recInitPromise = (async () => {
      const recSession = session.fromPartition(BG_RECORDER_PARTITION, { cache: false });
      options.installSessionPolicies(recSession, 'bg-recorder');
      const win = new BrowserWindow({
        width: 320,
        height: 240,
        show: false,
        paintWhenInitiallyHidden: true,
        focusable: false,
        skipTaskbar: true,
        webPreferences: {
          session: recSession,
          preload: options.recorderPreloadFile,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          autoplayPolicy: 'no-user-gesture-required'
        }
      });
      win.setFullScreenable(false);
      win.webContents.setAudioMuted(true);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event) => event.preventDefault());
      win.webContents.on('will-redirect', (event) => event.preventDefault());
      win.on('closed', () => {
        if (recWin === win) recWin = null;
        for (const [id, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Background recorder window closed'));
          pending.delete(id);
        }
      });
      await win.loadFile(options.recorderHtmlFile);
      recWin = win;
      return win;
    })();
    try {
      return await recInitPromise;
    } finally {
      recInitPromise = null;
    }
  };

  const sendCommand = <T>(
    win: BrowserWindow,
    op: 'start' | 'stop',
    sessionId: string,
    cmdOptions?: Record<string, unknown>,
    timeoutMs = 10_000
  ): Promise<T> => {
    const reqId = nextReqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`Background recorder timeout on ${op}`));
      }, timeoutMs);
      pending.set(reqId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });
      try {
        win.webContents.send(BG_RECORDER_IPC.command, {
          reqId,
          op,
          sessionId,
          options: cmdOptions
        });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const destroyRecorderWindowIfIdle = (): boolean => {
    if (activeSessionId !== null) return false;
    if (!recWin || recWin.isDestroyed()) {
      recWin = null;
      return false;
    }
    const winToDestroy = recWin;
    recWin = null;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Background recorder window closed'));
      pending.delete(id);
    }
    try {
      winToDestroy.destroy();
    } catch {
      // ignore
    }
    return true;
  };

  const recorder: BgRecorderBridge = {
    async getWebContentsId(): Promise<number> {
      const win = await ensureRecorderWindow();
      return win.webContents.id;
    },
    async start(sessionId, startOpts) {
      const win = await ensureRecorderWindow();
      activeSessionId = sessionId;
      let result: BgRecorderAttachResult;
      try {
        result = await sendCommand<BgRecorderAttachResult>(win, 'start', sessionId, {
          audioConstraints: startOpts?.audioConstraints ?? BG_RECORDER_AUDIO_CONSTRAINTS
        });
      } catch (err) {
        if (activeSessionId === sessionId) activeSessionId = null;
        destroyRecorderWindowIfIdle();
        throw err;
      }
      if (!result || !result.workletReady || result.trackReadyState !== 'live') {
        try {
          if (recWin && !recWin.isDestroyed()) {
            await sendCommand<BgRecorderStopStats | null>(recWin, 'stop', sessionId, undefined, 5000);
          }
        } catch {
          // Best-effort stop before clearing session and destroying idle window.
        } finally {
          if (activeSessionId === sessionId) activeSessionId = null;
          destroyRecorderWindowIfIdle();
        }
      }
      return result;
    },
    async stop(sessionId) {
      try {
        if (!recWin || recWin.isDestroyed()) return null;
        return await sendCommand<BgRecorderStopStats | null>(recWin, 'stop', sessionId, undefined, 5000);
      } finally {
        if (activeSessionId === sessionId) activeSessionId = null;
        destroyRecorderWindowIfIdle();
      }
    },
    setHandlers(handlers) {
      chunkHandler = handlers.onChunk;
      eventHandler = handlers.onEvent;
    },
    async dispose() {
      activeSessionId = null;
      activeTargetDocGeneration = null;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('Background recorder disposed'));
        pending.delete(id);
      }
      if (recWin && !recWin.isDestroyed()) {
        try {
          recWin.destroy();
        } catch {
          // ignore
        }
      }
      recWin = null;
      if (ipcWired) {
        ipcMain.removeAllListeners(BG_RECORDER_IPC.reply);
        ipcMain.removeAllListeners(BG_RECORDER_IPC.chunk);
        ipcMain.removeAllListeners(BG_RECORDER_IPC.event);
        ipcWired = false;
      }
    }
  };

  const createWindow = async (): Promise<BgHiddenWindowHandle> => {
    const win = new BrowserWindow({
      width: BG_DEFAULT_WINDOW_WIDTH,
      height: BG_DEFAULT_WINDOW_HEIGHT,
      show: false,
      paintWhenInitiallyHidden: true,
      focusable: false,
      skipTaskbar: true,
      fullscreenable: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required',
        partition: COURSE_PARTITION
      }
    });
    // Strict Iron Law #1 & #4: mute immediately before any navigation, deny popups,
    // external protocols, and fullscreen transitions.
    win.setFullScreenable(false);
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const blockNonHttp = (event: Electron.Event, url: string): void => {
      if (isAllowedBackgroundHttpUrl(url)) return;
      event.preventDefault();
      options.log?.('bg-prepare-navigation-blocked', { reason: 'non-http' });
    };
    win.webContents.on('will-navigate', blockNonHttp);
    win.webContents.on('will-redirect', blockNonHttp);
    win.webContents.on('enter-html-full-screen', () => {
      try {
        win.setFullScreen(false);
      } catch {
        // ignore
      }
    });

    const targetWc = win.webContents;
    let docGeneration = 0;
    let lastMainFrameHttpStatus: number | null = null;
    const destroyedListeners = new Set<() => void>();
    const navigationListeners = new Set<
      (info: { url: string; isSameDocument: boolean; generation: number }) => void
    >();
    const syncDocGenIfActive = (): void => {
      if (options.intentRegistry.getActiveTargetWebContents() === targetWc) {
        activeTargetDocGeneration = docGeneration;
      }
    };
    const emitNav = (url: string, isSameDocument: boolean): void => {
      for (const listener of navigationListeners) {
        try {
          listener({ url, isSameDocument, generation: docGeneration });
        } catch {
          // ignore listener errors
        }
      }
    };
    targetWc.on('did-start-navigation', (details) => {
      if (!details?.isMainFrame || details.isSameDocument) return;
      docGeneration += 1;
      syncDocGenIfActive();
      const activeIntent = options.intentRegistry.getIntent();
      if (
        activeIntent &&
        activeIntent.targetWebContentsId === targetWc.id &&
        typeof activeIntent.targetDocumentGeneration === 'number' &&
        activeIntent.targetDocumentGeneration !== docGeneration
      ) {
        options.intentRegistry.setIntent(null);
      }
      emitNav(typeof details.url === 'string' ? details.url : '', false);
    });
    targetWc.on('did-navigate', (_event, navUrl, httpResponseCode) => {
      if (typeof httpResponseCode === 'number' && httpResponseCode > 0) {
        lastMainFrameHttpStatus = httpResponseCode;
      }
      if (typeof navUrl === 'string' && navUrl) {
        emitNav(navUrl, false);
      }
    });
    targetWc.on('did-navigate-in-page', (_event, navUrl, isMainFrame) => {
      if (!isMainFrame) return;
      emitNav(typeof navUrl === 'string' ? navUrl : '', true);
    });
    win.on('closed', () => {
      if (options.intentRegistry.getActiveTargetWebContents() === targetWc) {
        options.intentRegistry.setActiveTargetWebContents(null);
        activeTargetDocGeneration = null;
      }
      navigationListeners.clear();
      for (const listener of destroyedListeners) listener();
      destroyedListeners.clear();
    });
    options.intentRegistry.setActiveTargetWebContents(targetWc);
    activeTargetDocGeneration = docGeneration;

    return {
      get webContentsId() {
        return win.isDestroyed() ? -1 : targetWc.id;
      },
      setAudioMuted(muted: boolean) {
        if (!win.isDestroyed()) targetWc.setAudioMuted(muted);
      },
      async loadURL(url: string) {
        lastMainFrameHttpStatus = null;
        await win.loadURL(url);
      },
      getURL() {
        return win.isDestroyed() ? '' : targetWc.getURL();
      },
      getTitle() {
        return win.isDestroyed() ? '' : targetWc.getTitle();
      },
      getDocumentGeneration() {
        return docGeneration;
      },
      getLastMainFrameHttpStatus() {
        return lastMainFrameHttpStatus;
      },
      getContentBounds() {
        if (win.isDestroyed()) return { width: 0, height: 0 };
        const b = win.getContentBounds();
        return { width: b.width, height: b.height };
      },
      getZoomFactor() {
        return win.isDestroyed() ? 1 : targetWc.getZoomFactor() || 1;
      },
      executeJavaScript<T = unknown>(script: string): Promise<T> {
        return targetWc.executeJavaScript(script, true) as Promise<T>;
      },
      async capturePageRect(rect: BgRect, captureOpts: { stayHidden: true }): Promise<Buffer | null> {
        if (win.isDestroyed()) return null;
        const img = await targetWc.capturePage(rect, captureOpts);
        if (!img || img.isEmpty()) return null;
        return img.toPNG();
      },
      isDestroyed() {
        return win.isDestroyed();
      },
      destroy() {
        if (options.intentRegistry.getActiveTargetWebContents() === targetWc) {
          options.intentRegistry.setActiveTargetWebContents(null);
          activeTargetDocGeneration = null;
        }
        navigationListeners.clear();
        if (!win.isDestroyed()) {
          win.destroy();
        }
      },
      onDestroyed(listener: () => void) {
        destroyedListeners.add(listener);
      },
      onMainFrameNavigation(
        listener: (info: { url: string; isSameDocument: boolean; generation: number }) => void
      ) {
        navigationListeners.add(listener);
        return () => {
          navigationListeners.delete(listener);
        };
      }
    };
  };

  return {
    createWindow,
    recorder,
    getRecorderWebContents: () => (recWin && !recWin.isDestroyed() ? recWin.webContents : null),
    getActiveTargetDocumentGeneration: () => activeTargetDocGeneration,
    destroyRecorderWindowIfIdle
  };
}
