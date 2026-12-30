import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const electronMockState = vi.hoisted(() => ({
  userDataDir: '',
  appHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  whenReadyImpl: () => new Promise<void>(() => undefined),
  showErrorBox: vi.fn(),
  quit: vi.fn(),
  exit: vi.fn(),
  relaunch: vi.fn()
}));

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => electronMockState.userDataDir || path.join(os.tmpdir(), 'studydesk-edge-mock'),
    setPath: noop,
    setName: noop,
    getVersion: () => '0.7.9',
    isReady: () => false,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => electronMockState.whenReadyImpl(),
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      electronMockState.appHandlers.set(event, listener);
    },
    quit: () => electronMockState.quit(),
    exit: (code?: number) => electronMockState.exit(code),
    relaunch: () => electronMockState.relaunch()
  };
  class FakeBrowserWindow {}
  class FakeWebContents {
    static fromFrame = () => undefined;
  }
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    WebContents: FakeWebContents,
    webContents: new FakeWebContents(),
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {
      showErrorBox: (title: string, content: string) =>
        electronMockState.showErrorBox(title, content)
    },
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { AnnotationStore } from '../../src/core/annotationStore';
import { CrashGuard } from '../../src/core/crashGuard';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  createAppQuitCoordinator,
  enforceExtensionCaptureAsrPrivacy,
  executeExtensionCapture,
  handleStartupFailure,
  type ExtensionCaptureDeps
} from '../../src/main/main';
import { createReceiver, type ReceiverHandle } from '../../src/main/receiver';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';

const DAY = '2026-12-30';
const TOKEN = 'edge-gap-mock-token';
const tmpDirs: string[] = [];
const openReceivers: ReceiverHandle[] = [];
const openClosables: Array<{ close?: () => void }> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makePng(red = 32, green = 96, blue = 180, width = 96, height = 54): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = red;
      png.data[offset + 1] = green;
      png.data[offset + 2] = blue;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeWav(seconds = 2, sampleRate = 16_000): Buffer {
  const sampleCount = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    buffer.writeInt16LE((index * 37) % 1000, 44 + index * 2);
  }
  return buffer;
}

function fakeEvent(): { prevented: boolean; preventDefault: () => void } {
  const event = {
    prevented: false,
    preventDefault() {
      event.prevented = true;
    }
  };
  return event;
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function feedbackRows(dbDir: string): Array<{
  card_key: string;
  label: number | null;
  label_kind: string;
  capture_action: string;
}> {
  const feedback = new FrameFeedbackStore(dbDir);
  feedback.configure(true, 64);
  try {
    const db = (
      feedback as unknown as {
        existingDb: () => {
          prepare: (sql: string) => {
            all: () => Array<{
              card_key: string;
              label: number | null;
              label_kind: string;
              capture_action: string;
            }>;
          };
        } | null;
      }
    ).existingDb();
    if (!db) return [];
    return db.prepare('SELECT card_key, label, label_kind, capture_action FROM samples').all();
  } finally {
    feedback.close();
  }
}

afterEach(async () => {
  for (const receiver of openReceivers.splice(0)) {
    await receiver.close().catch(() => undefined);
  }
  for (const item of openClosables.splice(0).reverse()) {
    try {
      item.close?.();
    } catch {
      // ignore cleanup error
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  electronMockState.whenReadyImpl = () => new Promise<void>(() => undefined);
  electronMockState.showErrorBox.mockReset();
  electronMockState.quit.mockReset();
  electronMockState.exit.mockReset();
  electronMockState.relaunch.mockReset();
  electronMockState.appHandlers.clear();
  electronMockState.userDataDir = '';
  vi.restoreAllMocks();
});

describe('1 · Main-process relaunch save-confirmation gate', () => {
  it('aborts relaunch and clears relaunchRequested when Vault save confirmation is cancelled', async () => {
    let isQuitting = false;
    let releaseFlush!: (approved: boolean) => void;
    const relaunch = vi.fn();
    const releaseWindows = vi.fn();
    const flushDistillTail = vi.fn(async () => undefined);
    const beginShutdown = vi.fn();
    const coordinator = createAppQuitCoordinator({
      silent: false,
      getIsQuitting: () => isQuitting,
      setIsQuitting: (value) => {
        isQuitting = value;
      },
      flushWindows: () =>
        new Promise<boolean>((resolve) => {
          releaseFlush = resolve;
        }),
      releaseWindows,
      flushDistillTail,
      relaunch,
      quit: () => coordinator.handleBeforeQuit(fakeEvent()),
      beginShutdown
    });

    coordinator.requestRelaunch();
    expect(coordinator.isRelaunchRequested()).toBe(true);
    expect(coordinator.isQuitApproved()).toBe(false);

    // Duplicate before-quit while confirmation is pending must not double-flush.
    const dupEvent = fakeEvent();
    coordinator.handleBeforeQuit(dupEvent);
    expect(dupEvent.prevented).toBe(true);

    // User cancels exit in save-confirmation dialog.
    releaseFlush(false);
    await flushMicrotasks();

    expect(coordinator.isRelaunchRequested()).toBe(false);
    expect(coordinator.isQuitApproved()).toBe(false);
    expect(isQuitting).toBe(false);
    expect(releaseWindows).toHaveBeenCalledTimes(1);
    expect(flushDistillTail).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(beginShutdown).not.toHaveBeenCalled();

    // A later normal quit on the SAME coordinator that succeeds must NOT resurrect the cancelled relaunch.
    let nextFlushShouldApprove = false;
    const statefulCoordinator = createAppQuitCoordinator({
      silent: false,
      getIsQuitting: () => isQuitting,
      setIsQuitting: (value) => {
        isQuitting = value;
      },
      flushWindows: async () => nextFlushShouldApprove,
      releaseWindows,
      flushDistillTail,
      relaunch,
      quit: () => statefulCoordinator.handleBeforeQuit(fakeEvent()),
      beginShutdown
    });
    statefulCoordinator.requestRelaunch();
    await flushMicrotasks();
    expect(statefulCoordinator.isRelaunchRequested()).toBe(false);
    expect(relaunch).not.toHaveBeenCalled();

    nextFlushShouldApprove = true;
    statefulCoordinator.handleBeforeQuit(fakeEvent());
    await flushMicrotasks();
    expect(relaunch).not.toHaveBeenCalled();
    expect(beginShutdown).toHaveBeenCalledTimes(1);
  });

  it('aborts relaunch cleanly if flushWindows rejects instead of throwing unhandled', async () => {
    let isQuitting = false;
    const relaunch = vi.fn();
    const releaseWindows = vi.fn();
    const beginShutdown = vi.fn();
    const coordinator = createAppQuitCoordinator({
      silent: false,
      getIsQuitting: () => isQuitting,
      setIsQuitting: (value) => {
        isQuitting = value;
      },
      flushWindows: async () => {
        throw new Error('editor IPC destroyed');
      },
      releaseWindows,
      flushDistillTail: async () => undefined,
      relaunch,
      quit: () => coordinator.handleBeforeQuit(fakeEvent()),
      beginShutdown
    });

    coordinator.requestRelaunch();
    await flushMicrotasks();

    expect(coordinator.isRelaunchRequested()).toBe(false);
    expect(relaunch).not.toHaveBeenCalled();
    expect(beginShutdown).not.toHaveBeenCalled();
    expect(releaseWindows).toHaveBeenCalledTimes(1);
  });

  it('schedules app.relaunch() exactly once after save confirmation approves quit', async () => {
    let isQuitting = false;
    const order: string[] = [];
    const relaunch = vi.fn(() => order.push('relaunch'));
    const flushDistillTail = vi.fn(async () => {
      order.push('flush-tail');
    });
    const beginShutdown = vi.fn(() => {
      order.push('shutdown');
    });
    const quit = vi.fn(() => {
      order.push('quit');
      coordinator.handleBeforeQuit(fakeEvent());
    });
    const coordinator = createAppQuitCoordinator({
      silent: false,
      getIsQuitting: () => isQuitting,
      setIsQuitting: (value) => {
        isQuitting = value;
      },
      flushWindows: async () => {
        order.push('flush-windows');
        return true;
      },
      releaseWindows: () => order.push('release'),
      flushDistillTail,
      relaunch,
      quit,
      beginShutdown
    });

    coordinator.requestRelaunch();
    await flushMicrotasks();

    expect(order).toEqual(['quit', 'flush-windows', 'flush-tail', 'quit', 'relaunch', 'shutdown']);
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(beginShutdown).toHaveBeenCalledTimes(1);
    expect(coordinator.isQuitApproved()).toBe(true);
    expect(coordinator.isRelaunchRequested()).toBe(false);

    // Extra before-quit notifications during shutdown must never re-trigger relaunch.
    coordinator.handleBeforeQuit(fakeEvent());
    coordinator.handleBeforeQuit(fakeEvent());
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(beginShutdown).toHaveBeenCalledTimes(1);
  });
});

describe('2 · Main-process startup initialization failure cleanup', () => {
  it('records sanitized crash details, tolerates headless dialog errors, approves quit and calls quit()', () => {
    const dir = makeTmpDir('studydesk-startup-fail-');
    const logPath = path.join(dir, 'studydesk.log');
    const fakeProcess = { on: vi.fn(), removeListener: vi.fn() };
    const guard = new CrashGuard({ logPath, now: () => new Date('2026-12-30T10:00:00.000Z') }, fakeProcess);
    const approveQuit = vi.fn();
    const quit = vi.fn();
    const showErrorBox = vi.fn(() => {
      throw new Error('headless display unavailable');
    });

    const syntheticError = new Error('store init failed with Bearer top_secret_value and api_key=hidden_val');
    handleStartupFailure(syntheticError, {
      crashGuard: guard,
      showErrorBox,
      approveQuit,
      quit
    });

    expect(showErrorBox).toHaveBeenCalledWith(
      'StudyDesk 启动失败',
      '初始化失败，请检查资料目录后重试。'
    );
    expect(approveQuit).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);

    const reports = guard.recentReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.type).toBe('startup-failed');
    expect(reports[0]?.message).not.toContain('top_secret_value');
    expect(reports[0]?.message).not.toContain('hidden_val');

    const logContent = fs.readFileSync(logPath, 'utf8');
    expect(logContent).toContain('"type":"crash:startup-failed"');
    expect(logContent).not.toContain('top_secret_value');
    expect(logContent).not.toContain('hidden_val');
  });

  it('catches a throwing quit() without leaking an exception during startup failure cleanup', () => {
    const dir = makeTmpDir('studydesk-startup-quit-throw-');
    const logPath = path.join(dir, 'studydesk.log');
    const guard = new CrashGuard({ logPath }, { on: vi.fn(), removeListener: vi.fn() });
    const approveQuit = vi.fn();

    expect(() =>
      handleStartupFailure(new Error('vault corrupt'), {
        crashGuard: guard,
        showErrorBox: vi.fn(),
        approveQuit,
        quit: () => {
          throw new Error('quit failed');
        }
      })
    ).not.toThrow();

    expect(approveQuit).toHaveBeenCalledTimes(1);
    const types = guard.recentReports().map((report) => report.type);
    expect(types).toEqual(['startup-failed', 'startup-quit-failed']);
  });

  it('wires real main.ts whenReady rejection to CrashGuard, dialog, approveQuit, and clean exit(0)', async () => {
    const userDataDir = makeTmpDir('studydesk-main-whenready-fail-');
    const savedUserData = process.env.STUDYDESK_USER_DATA;
    process.env.STUDYDESK_USER_DATA = userDataDir;
    electronMockState.userDataDir = userDataDir;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      electronMockState.whenReadyImpl = () =>
        Promise.reject(new Error('mocked init boom Bearer secret_init_tok'));
      electronMockState.quit.mockImplementation(() => {
        const beforeQuit = electronMockState.appHandlers.get('before-quit');
        if (beforeQuit) beforeQuit(fakeEvent());
      });

      vi.resetModules();
      await import('../../src/main/main');
      await flushMicrotasks(20);

      expect(electronMockState.showErrorBox).toHaveBeenCalledWith(
        'StudyDesk 启动失败',
        '初始化失败，请检查资料目录后重试。'
      );
      expect(electronMockState.quit).toHaveBeenCalledTimes(1);
      expect(electronMockState.exit).toHaveBeenCalledWith(0);
      expect(unhandled).toEqual([]);

      const logPath = path.join(userDataDir, 'studydesk.log');
      expect(fs.existsSync(logPath)).toBe(true);
      const logText = fs.readFileSync(logPath, 'utf8');
      expect(logText).toContain('"type":"crash:startup-failed"');
      expect(logText).toContain('mocked init boom');
      expect(logText).not.toContain('secret_init_tok');
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      if (savedUserData === undefined) delete process.env.STUDYDESK_USER_DATA;
      else process.env.STUDYDESK_USER_DATA = savedUserData;
    }
  });
});

describe('3 · Chrome extension main-process wiring', () => {
  function setupExtensionHarness(options: {
    activeTask?: { taskId: string; day?: string; sourceUrl?: string } | null;
    enforceAsrPrivacy?: ExtensionCaptureDeps['enforceAsrPrivacy'];
    transcribeAudio?: ExtensionCaptureDeps['transcribeAudio'];
  } = {}) {
    const dir = makeTmpDir('studydesk-ext-wiring-');
    const vaultDir = path.join(dir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const store = new StudyStore(path.join(dir, 'store'));
    store.init();
    const taskStore = new TaskStore(store.dbPath);
    taskStore.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const frameFeedback = new FrameFeedbackStore(dir);
    frameFeedback.configure(true, 64);
    const service = new VideoDistillServiceImpl({});
    service.setContext({
      userDataDir: dir,
      vaultRoot: vaultDir,
      store,
      tasks: taskStore,
      annotations,
      transcriber: {
        name: 'stub',
        detail: 'stub',
        transcribe: async () => ({ ok: true, segments: [], engine: 'stub', detail: 'stub' })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:0',
      log: () => undefined,
      safeRun: async (_id, _label, fn) => fn()
    });
    openClosables.push(frameFeedback, annotations, taskStore, store);

    const enforceSpy = vi.fn(
      options.enforceAsrPrivacy ??
        ((input: { cardId: string; taskIdHint?: string | null }) =>
          enforceExtensionCaptureAsrPrivacy({ ...input, service }))
    );
    const transcribeSpy = vi.fn(options.transcribeAudio ?? (async () => undefined));
    const logs: Array<{ type: string; data?: object }> = [];
    const transcriptStatuses: Array<{ day: string; cardId: string; status: string; error: string | null }> = [];

    const deps: ExtensionCaptureDeps = {
      store,
      taskStore,
      frameFeedback,
      now: () => new Date('2026-12-30T14:00:00.000+08:00'),
      refreshDayIfNeeded: () => undefined,
      getCaptureDay: () => DAY,
      getSelectedDay: () => DAY,
      activeDistillTask: () => options.activeTask ?? null,
      storeCapabilities: () => ({
        setTranscriptStatus: (day, cardId, status, error) => {
          transcriptStatuses.push({ day, cardId, status, error: error ?? null });
          store.setTranscriptStatus(day, cardId, status, error ?? null);
        }
      }),
      reloadCards: () => undefined,
      broadcastCards: () => undefined,
      broadcastCardsForDay: () => undefined,
      broadcastState: () => undefined,
      setCurrentCardId: () => undefined,
      toast: () => undefined,
      appendLog: (type, data) => logs.push({ type, data }),
      syncAudioChunk: () => undefined,
      enforceAsrPrivacy: enforceSpy,
      transcribeAudio: transcribeSpy
    };

    return {
      dir,
      store,
      taskStore,
      frameFeedback,
      service,
      deps,
      enforceSpy,
      transcribeSpy,
      logs,
      transcriptStatuses
    };
  }

  async function startExtensionReceiver(deps: ExtensionCaptureDeps): Promise<ReceiverHandle> {
    const receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: (capture) => executeExtensionCapture(capture, deps)
    });
    openReceivers.push(receiver);
    return receiver;
  }

  async function postCapture(receiver: ReceiverHandle, body: Record<string, unknown>) {
    const response = await fetch(`${receiver.url}/api/capture`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-studydesk-token': TOKEN
      },
      body: JSON.stringify(body)
    });
    const json = (await response.json()) as Record<string, unknown>;
    return { status: response.status, json };
  }

  it('(a) persists extension crop note text into SQLite and preserves trim + 200-char bound', async () => {
    const harness = setupExtensionHarness();
    const receiver = await startExtensionReceiver(harness.deps);
    const pngDataUrl = `data:image/png;base64,${makePng().toString('base64')}`;

    const normal = await postCapture(receiver, {
      url: 'https://course.example.test/lesson/1',
      title: '线性代数 第一讲',
      t: 18,
      action: 'manual-crop',
      note: '  特征值满足 Av = λv  ',
      image: pngDataUrl,
      rect: { output: { width: 96, height: 54 } }
    });
    expect(normal.status).toBe(200);
    expect(normal.json.ok).toBe(true);
    const normalId = String(normal.json.cardId);
    const saved = harness.store.readCard(DAY, normalId);
    expect(saved?.note).toBe('特征值满足 Av = λv');
    expect(harness.store.readCardWithMeta(normalId)?.note).toBe('特征值满足 Av = λv');

    const longText = '注'.repeat(240);
    const longRes = await postCapture(receiver, {
      url: 'https://course.example.test/lesson/1',
      title: '线性代数 第一讲',
      t: 25,
      action: 'manual-crop',
      note: `  ${longText}  `,
      image: pngDataUrl,
      rect: { output: { width: 96, height: 54 } }
    });
    expect(longRes.status).toBe(200);
    const longCard = harness.store.readCard(DAY, String(longRes.json.cardId));
    expect(longCard?.note).toBe(longText.slice(0, 200));
    expect(longCard?.note.length).toBe(200);
  });

  it('(b) records positive manual frame feedback ONLY when action is strictly "manual-crop" on manual track', async () => {
    const harness = setupExtensionHarness();
    const receiver = await startExtensionReceiver(harness.deps);
    const pngDataUrl = `data:image/png;base64,${makePng(120, 40, 200).toString('base64')}`;
    const base = {
      url: 'https://course.example.test/lesson/2',
      title: '操作系统',
      t: 42,
      image: pngDataUrl,
      rect: { output: { width: 96, height: 54 } }
    };

    // Non-manual-crop actions (even on manual track) must NEVER create positive samples.
    for (const nonManual of [
      { action: 'auto-sample' },
      { action: 'auto-capture' },
      { action: 'extension-capture' },
      { action: 'capture' },
      { action: '' },
      {},
      { action: 'manual-crop', track: 'distill' },
      { action: 'manual-crop', autoDistill: true }
    ]) {
      const res = await postCapture(receiver, { ...base, ...nonManual });
      expect(res.status, JSON.stringify(nonManual)).toBe(200);
      expect(harness.frameFeedback.getLabelKind(String(res.json.cardId)), JSON.stringify(nonManual)).toBeNull();
    }
    expect(feedbackRows(harness.dir)).toHaveLength(0);

    // Explicit action: 'manual-crop' on manual track DOES record positive manual_capture.
    const manual = await postCapture(receiver, {
      ...base,
      action: 'manual-crop',
      track: 'manual',
      note: '关键页'
    });
    expect(manual.status).toBe(200);
    const manualCardId = String(manual.json.cardId);
    expect(harness.frameFeedback.getLabelKind(manualCardId)).toBe('manual_capture');
    const rows = feedbackRows(harness.dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label: 1,
      label_kind: 'manual_capture',
      capture_action: 'extension_capture'
    });
    expect(harness.frameFeedback.getPackFeedback([manualCardId]).items).toMatchObject([
      {
        card_id: manualCardId,
        frame_value: 'useful',
        label_kind: 'manual_capture'
      }
    ]);
  });

  it('(c) never borrows an active distill task ASR lock for unowned distill or manual audio captures', async () => {
    const harness = setupExtensionHarness({
      activeTask: {
        taskId: 'task-active-local',
        day: DAY,
        sourceUrl: 'https://course.example.test/lesson/3'
      }
    });
    harness.taskStore.createTask({
      id: 'task-active-local',
      kind: 'web_distill',
      status: 'preparing',
      title: '活跃蒸馏任务',
      sourceUrl: 'https://course.example.test/lesson/3',
      day: DAY,
      source: 'web-auto-capture',
      asrProvider: 'local-whisper',
      asrMode: 'realtime'
    });
    const receiver = await startExtensionReceiver(harness.deps);
    const pngDataUrl = `data:image/png;base64,${makePng(20, 140, 80).toString('base64')}`;
    const wavDataUrl = `data:audio/wav;base64,${makeWav(2).toString('base64')}`;

    // Distill audio without taskId (missing and whitespace-only) stays pending without touching active task lock.
    for (const badTaskId of [undefined, '', '   ']) {
      const res = await postCapture(receiver, {
        url: 'https://course.example.test/lesson/3',
        title: '活跃蒸馏任务',
        t: 15,
        track: 'distill',
        ...(badTaskId === undefined ? {} : { taskId: badTaskId }),
        image: pngDataUrl,
        audio: wavDataUrl,
        audioDurationSeconds: 2,
        rect: { output: { width: 96, height: 54 } }
      });
      expect(res.status).toBe(200);
      const cardId = String(res.json.cardId);
      const card = harness.store.readCardWithMeta(cardId);
      expect(card?.taskId).toBeNull();
      expect(card?.transcriptStatus).toBe('pending');
      expect(card?.audio).toBeTruthy();
      const sidecar = JSON.parse(
        fs.readFileSync(`${harness.store.resolveAsset(card!.audio!)}.meta.json`, 'utf8')
      ) as { taskId: string; captureKind: string };
      expect(sidecar.taskId).toBe('');
      expect(sidecar.captureKind).toBe('web_distill');
    }
    expect(harness.enforceSpy).not.toHaveBeenCalled();
    expect(harness.transcribeSpy).not.toHaveBeenCalled();
    expect(harness.taskStore.getTask('task-active-local')).toMatchObject({
      status: 'preparing',
      asrProvider: 'local-whisper'
    });

    // Manual unowned audio capture also does NOT inherit activeDistillTask().taskId as hint.
    const manualRes = await postCapture(receiver, {
      url: 'https://course.example.test/lesson/3',
      title: '手动速记',
      t: 22,
      track: 'manual',
      action: 'manual-crop',
      image: pngDataUrl,
      audio: wavDataUrl,
      audioDurationSeconds: 2,
      rect: { output: { width: 96, height: 54 } }
    });
    expect(manualRes.status).toBe(200);
    const manualCardId = String(manualRes.json.cardId);
    expect(harness.enforceSpy).toHaveBeenCalledTimes(1);
    expect(harness.enforceSpy).toHaveBeenCalledWith({
      cardId: manualCardId,
      taskIdHint: null
    });
    expect(harness.transcribeSpy).toHaveBeenCalledTimes(1);
    expect(harness.transcribeSpy.mock.calls[0]?.[0]).toMatchObject({
      cardId: manualCardId,
      provider: null,
      binding: expect.objectContaining({
        cardId: manualCardId,
        taskId: null
      })
    });
  });
});
