import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-audit06-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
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
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { IPC } from '../../src/shared/ipc';
import type { CardsPayload } from '../../src/shared/ipc';
import {
  PRACTICE_IPC_CHANNELS,
  registerPracticeIpc,
  type PracticeIpcMain
} from '../../src/plugins/practice/ipc';
import type { PracticeService } from '../../src/plugins/practice/service';
import {
  DETACHABLE_IPC_MODULES,
  TRUSTED_IPC_POLICIES,
  createTrustedIpcRegistrar,
  isRoleAllowedForChannel,
  resolveTrustedIpcRole,
  type TrustedIpcDeps
} from '../../src/main/trustedIpc';
import {
  evaluateDisplayMediaRequest,
  evaluateLocalShellNavigation,
  type AutoCaptureSessionState,
  type DisplayMediaIntent,
  type DisplayMediaRequestShape,
  type DisplayMediaSource
} from '../../src/main/shellSecurityPolicy';
import {
  activeNoteRefsForCard,
  applyLessonNoteSyncRefs,
  LessonNoteRefFence,
  taskFrameCitationGuard,
  type ActiveNoteRefRegistry
} from '../../src/main/main';
import {
  cardsReducer,
  initialCardsState,
  normalizeCardsPayload,
  rejectionErrorMessage
} from '../../src/renderer/src/features/cards/cardsReducer';
import {
  collectRecoveryRefSyncPayloads,
  recoveryRefsForFrameDelete
} from '../../src/renderer/src/features/studyDesk/recoveryRefSync';
import {
  clearDraftRecovery,
  writeDraftRecovery,
  type RecoveryStorage
} from '../../src/renderer/src/ui/lessonNoteSaveQueue';
import { readSafeRelativeFile, readSafeRegularFile } from '../../src/entities/notes/safeFileRead';
import { isImageFile, planDirectoryMoveAudit } from '../../src/entities/notes/vaultAssetMigrator';
import { createCardRecord } from '../../src/entities/card/model';
import {
  AUDIO_ASSET_MAX_BYTES,
  DEFAULT_ASSET_MAX_BYTES,
  IMAGE_ASSET_MAX_BYTES,
  assetMaxBytesForContentType
} from '../../src/shared/assetBudgets';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MAIN_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
const TRUSTED_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'src/main/trustedIpc.ts'), 'utf8');
const USE_STUDY_DESK_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'src/renderer/src/features/studyDesk/useStudyDesk.ts'),
  'utf8'
);
const WORKBENCH_PAGE_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'src/renderer/src/pages/WorkbenchPage.tsx'),
  'utf8'
);
const MIGRATOR_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'src/entities/notes/vaultAssetMigrator.ts'),
  'utf8'
);

const ENTRY = path.join('/tmp/studydesk-audit06-ipc', 'dist', 'renderer', 'index.html');
const SELECTOR = path.join('/tmp/studydesk-audit06-ipc', 'dist', 'renderer', 'selector.html');
const entryUrl = (query = ''): string => `${pathToFileURL(ENTRY).href}${query}`;
const selectorUrl = (): string => pathToFileURL(SELECTOR).href;

interface FakeContents {
  id: number;
  mainFrame: { url: string };
  getURL(): string;
  isDestroyed(): boolean;
  setUrl(next: string): void;
}

function contents(url: string, id = 1, destroyed = false): FakeContents {
  const frame = { url };
  let current = url;
  return {
    id,
    mainFrame: frame,
    getURL: () => current,
    isDestroyed: () => destroyed,
    setUrl: (next: string) => {
      current = next;
      frame.url = next;
    }
  };
}

function event(sender: FakeContents | null, senderFrame?: { url: string } | null) {
  return {
    sender,
    senderFrame: senderFrame === undefined ? (sender?.mainFrame ?? null) : senderFrame
  };
}

class FakeIpcMain {
  readonly handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  readonly listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  readonly removed: string[] = [];
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
    this.handlers.set(channel, listener);
  }
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void {
    this.listeners.set(channel, listener);
  }
  removeHandler(channel: string): void {
    this.removed.push(channel);
    this.handlers.delete(channel);
  }
}

function makeDeps(overrides: Partial<TrustedIpcDeps> = {}): TrustedIpcDeps {
  const main = contents(entryUrl(), 1);
  const notes = contents(entryUrl('?module=notes'), 2);
  const practice = contents(entryUrl('?module=practice'), 3);
  const selector = contents(selectorUrl(), 4);
  const byId = new Map<number, 'notes' | 'practice'>([
    [2, 'notes'],
    [3, 'practice']
  ]);
  return {
    getMainWebContents: () => main,
    getModuleWebContents: (moduleId) =>
      moduleId === 'notes' ? notes : moduleId === 'practice' ? practice : null,
    getModuleRoleForWebContents: (sender) =>
      typeof sender.id === 'number' ? (byId.get(sender.id) ?? null) : null,
    getSelectorWebContents: () => selector,
    rendererEntryFile: ENTRY,
    selectorEntryFile: SELECTOR,
    ...overrides
  };
}

describe('Audit #06 P1-01 — practice IPC through the real trusted registrar', () => {
  it('denies all 13 channels with zero service calls for empty sender, sub-frame and wrong role', () => {
    const main = contents(entryUrl(), 1);
    const notes = contents(entryUrl('?module=notes'), 2);
    const practice = contents(entryUrl('?module=practice'), 3);
    const selector = contents(selectorUrl(), 4);
    const deps = makeDeps({
      getMainWebContents: () => main,
      getModuleWebContents: (moduleId) =>
        moduleId === 'notes' ? notes : moduleId === 'practice' ? practice : null,
      getSelectorWebContents: () => selector
    });
    const ipcMain = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipcMain, deps);
    let calls = 0;
    const methodNames = [
      'getSummary',
      'listQuestions',
      'createQuestion',
      'updateQuestion',
      'deleteQuestion',
      'generatePaper',
      'listPapers',
      'getPaper',
      'submitAttempt',
      'correctAttempt',
      'listAttempts',
      'completePaper',
      'exportPaperMarkdown'
    ];
    const service = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== 'string' || !methodNames.includes(prop)) return undefined;
          return () => {
            calls += 1;
            return Promise.resolve(null);
          };
        }
      }
    ) as unknown as PracticeService;
    registerPracticeIpc(ipcMain as unknown as PracticeIpcMain, service, registrar);

    const subFrame = { url: entryUrl() };
    for (const channel of PRACTICE_IPC_CHANNELS) {
      const handler = ipcMain.handlers.get(channel);
      expect(handler, channel).toBeDefined();
      if (!handler) continue;
      for (const badEvent of [event(null), event(main, subFrame), event(notes), event(selector)]) {
        const result = handler(badEvent);
        expect(result, channel).toMatchObject({ ok: false });
      }
    }
    expect(calls).toBe(0);
    expect(registrar.rejectedCount).toBe(PRACTICE_IPC_CHANNELS.length * 4);

    // Positive control: the workbench and the practice module are allowed.
    const workbenchResult = ipcMain.handlers.get('practice:summary')?.(event(main));
    expect(workbenchResult).toBeInstanceOf(Promise);
    const practiceResult = ipcMain.handlers.get('practice:summary')?.(event(practice));
    expect(practiceResult).toBeInstanceOf(Promise);
    expect(calls).toBe(2);
  });

  it('keeps the legacy two-argument ipcMain signature working', () => {
    const ipcMain = new FakeIpcMain();
    const service = new Proxy(
      {},
      {
        get: () => () => Promise.resolve(null)
      }
    ) as unknown as PracticeService;
    const dispose = registerPracticeIpc(ipcMain as unknown as PracticeIpcMain, service);
    for (const channel of PRACTICE_IPC_CHANNELS) expect(ipcMain.handlers.has(channel)).toBe(true);
    dispose();
    for (const channel of PRACTICE_IPC_CHANNELS) expect(ipcMain.handlers.has(channel)).toBe(false);
  });

  it('wires the production registrar in main.ts and declares policies for every channel', () => {
    expect(MAIN_SOURCE).toContain(
      'registerPracticeIpc(ipcMain, practicePlugin.service, trustedIpc)'
    );
    for (const channel of PRACTICE_IPC_CHANNELS) {
      expect(TRUSTED_IPC_POLICIES[channel], channel).toBeDefined();
    }
  });
});

describe('Audit #06 P1-02 — creation-time module role and navigation query tightening', () => {
  it('keeps the role fixed after the same WebContents navigates to another module URL', () => {
    const main = contents(entryUrl(), 1);
    const notes = contents(entryUrl('?module=notes'), 2);
    const deps = makeDeps({
      getMainWebContents: () => main,
      getModuleWebContents: (moduleId) => (moduleId === 'notes' ? notes : null),
      getModuleRoleForWebContents: (sender) => (sender.id === 2 ? 'notes' : null)
    });
    expect(resolveTrustedIpcRole(event(notes), deps)).toEqual({ ok: true, role: 'module:notes' });
    notes.setUrl(entryUrl('?module=tasks'));
    expect(resolveTrustedIpcRole(event(notes), deps)).toEqual({ ok: true, role: 'module:notes' });
    // The fixed role still cannot use a tasks-only channel.
    expect(isRoleAllowedForChannel(IPC.TasksUpdate, 'module:notes')).toBe(false);
    expect(isRoleAllowedForChannel(IPC.CardsSelectDay, 'module:notes')).toBe(true);
    expect(isRoleAllowedForChannel(IPC.SelectionStart, 'module:notes')).toBe(false);
    // An unknown module WebContents fails closed even with a valid entry URL.
    const unknown = contents(entryUrl('?module=notes'), 99);
    expect(resolveTrustedIpcRole(event(unknown), deps)).toEqual({
      ok: false,
      reason: 'untrusted-url'
    });
  });

  it('rejects extra queries/fragments and module queries on the main window', () => {
    const workbench = {
      surface: 'workbench' as const,
      entryFile: ENTRY,
      allowedModules: [...DETACHABLE_IPC_MODULES]
    };
    expect(evaluateLocalShellNavigation(entryUrl(), workbench)).toEqual({ allow: true });
    expect(evaluateLocalShellNavigation(entryUrl('?module=pdf'), workbench)).toEqual({
      allow: true
    });
    expect(evaluateLocalShellNavigation(entryUrl('?extra=1'), workbench)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
    expect(evaluateLocalShellNavigation(entryUrl('#module=tasks'), workbench)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
    // Main window: no module parameter may ever be accepted.
    const mainPolicy = { ...workbench, allowedModules: [] };
    expect(evaluateLocalShellNavigation(entryUrl('?module=notes'), mainPolicy)).toEqual({
      allow: false,
      reason: 'bad-module'
    });
    // Detached notes window: must stay on its own module entry.
    const notesPolicy = {
      ...workbench,
      allowedModules: ['notes'] as const,
      requireModule: true
    };
    expect(evaluateLocalShellNavigation(entryUrl('?module=notes'), notesPolicy)).toEqual({
      allow: true
    });
    expect(evaluateLocalShellNavigation(entryUrl('?module=tasks'), notesPolicy)).toEqual({
      allow: false,
      reason: 'bad-module'
    });
    expect(evaluateLocalShellNavigation(entryUrl(), notesPolicy)).toEqual({
      allow: false,
      reason: 'bad-module'
    });
  });

  it('pins module roles by WebContents id in main.ts and trustedIpc.ts', () => {
    expect(MAIN_SOURCE).toContain('moduleRoleByWebContentsId.set(moduleWebContentsId, moduleId)');
    expect(MAIN_SOURCE).toContain('getModuleRoleForWebContents:');
    expect(MAIN_SOURCE).toContain(
      "installLocalShellNavigationPolicy(moduleWindow.webContents, 'workbench', [moduleId]"
    );
    expect(MAIN_SOURCE).toContain(
      "installLocalShellNavigationPolicy(win.webContents, 'workbench', [])"
    );
    expect(TRUSTED_SOURCE).toContain('getModuleRoleForWebContents?(contents: TrustedIpcSender)');
    expect(TRUSTED_SOURCE).toContain('Deliberately ignore the URL');
  });
});

describe('Audit #06 P1-03 — detached notes business roles and rejection contract', () => {
  it('allows notes business actions while keeping main-window-only capture restricted', () => {
    for (const channel of [IPC.CardsSelectDay, IPC.CardRetryTranscribe, IPC.TasksPromoteManual]) {
      expect(isRoleAllowedForChannel(channel, 'module:notes'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'workbench'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:tasks'), channel).toBe(true);
    }
    expect(isRoleAllowedForChannel(IPC.SelectionStart, 'module:notes')).toBe(false);
    expect(isRoleAllowedForChannel(IPC.AudioRequestGrab, 'module:notes')).toBe(false);
    expect(isRoleAllowedForChannel(IPC.SelectionStart, 'workbench')).toBe(true);
  });

  it('never feeds a controlled rejection object into the cards reducer', () => {
    const state = {
      ...initialCardsState,
      day: '2026-12-28',
      cards: [
        {
          ...createCardRecord({
            id: 'card-1',
            day: '2026-12-28',
            created: '2026-12-28T00:00:00.000Z',
            course: '课程',
            courseUrl: 'https://class.example.test/lesson/1',
            anchorSeconds: 0,
            image: '',
            note: 'note',
            width: 100,
            height: 100
          }),
          imageUrl: '',
          audioUrl: null
        }
      ],
      currentCardId: 'card-1'
    };
    const rejection = { ok: false, error: '当前窗口无权调用该操作' };
    expect(normalizeCardsPayload(rejection)).toBeNull();
    expect(rejectionErrorMessage(rejection)).toBe('当前窗口无权调用该操作');
    expect(
      cardsReducer(state, { type: 'cards/loaded', payload: rejection as unknown as CardsPayload })
    ).toBe(state);
    const valid = normalizeCardsPayload({
      day: '2026-12-29',
      cards: [],
      currentCardId: null
    });
    expect(valid).toEqual({ day: '2026-12-29', cards: [], currentCardId: null });
    expect(USE_STUDY_DESK_SOURCE).toContain('normalizeCardsPayload(raw)');
    expect(USE_STUDY_DESK_SOURCE).toContain('rejectionErrorMessage(raw)');
    expect(USE_STUDY_DESK_SOURCE).toContain('return raw === true');
    expect(USE_STUDY_DESK_SOURCE).not.toContain(
      'Boolean(await window.studydesk.requestAudioGrab())'
    );
    // Detached notes keeps main-window-only capture restricted with an
    // explicit controlled response instead of a silent/truthy rejection.
    expect(WORKBENCH_PAGE_SOURCE).toContain('框选重点画面请在主窗口中进行');
    expect(WORKBENCH_PAGE_SOURCE).toContain('抓取课程音频请在主窗口中进行');
  });
});

describe('Audit #06 P1-04 — capture intent document generation and request shape', () => {
  const intent = (overrides: Partial<DisplayMediaIntent> = {}): DisplayMediaIntent => ({
    intentId: 'cap-1',
    active: true,
    mode: 'auto-distill',
    taskId: 'task-1',
    captureSessionId: 'sess-1',
    captureAudio: true,
    documentGeneration: 1,
    ...overrides
  });
  const request = (
    overrides: Partial<DisplayMediaRequestShape> = {}
  ): DisplayMediaRequestShape => ({
    audioRequested: true,
    videoRequested: true,
    requestingWebContentsDestroyed: false,
    isTrustedWorkbenchMainFrame: true,
    requestingWebContentsId: 10,
    documentGeneration: 1,
    ...overrides
  });
  const autoSession = (): AutoCaptureSessionState => ({
    active: true,
    taskId: 'task-1',
    captureSessionId: 'sess-1',
    captureAudio: true
  });
  const source = (): DisplayMediaSource => ({
    courseWebContentsMatches: true,
    courseViewDestroyed: false,
    mainFrameDestroyed: false,
    courseMediaAlive: true
  });

  it('rejects the old document intent after a crash/reload until it re-reports', () => {
    // Same WebContents id, same task/session, but a new document generation.
    expect(
      evaluateDisplayMediaRequest(
        request({ documentGeneration: 2 }),
        intent({ ownerWebContentsId: 10, documentGeneration: 1 }),
        autoSession(),
        source()
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // After the replacement document reports again, the same request is valid.
    expect(
      evaluateDisplayMediaRequest(
        request({ documentGeneration: 2 }),
        intent({ ownerWebContentsId: 10, documentGeneration: 2 }),
        autoSession(),
        source()
      )
    ).toEqual({ allow: true });
  });

  it('requires the audio track the handler actually returns', () => {
    expect(
      evaluateDisplayMediaRequest(
        request({ audioRequested: false, videoRequested: true }),
        intent(),
        autoSession(),
        source()
      )
    ).toEqual({ allow: false, reason: 'request-shape-unsupported' });
    expect(
      evaluateDisplayMediaRequest(
        request({ audioRequested: true, videoRequested: false }),
        intent(),
        autoSession(),
        source()
      )
    ).toEqual({ allow: true });
  });

  it('clears intent and cancels the watchdog on reload, navigation and crash in main.ts', () => {
    expect(MAIN_SOURCE).toContain('function clearLiveCaptureIntent(');
    expect(MAIN_SOURCE).toContain("beginWorkspaceDocument('renderer-did-start-loading')");
    expect(MAIN_SOURCE).toContain("beginWorkspaceDocument('renderer-main-frame-navigation')");
    expect(MAIN_SOURCE).toContain('beginWorkspaceDocument(`renderer-gone:');
    expect(MAIN_SOURCE).toContain('documentGeneration: workspaceDocumentGeneration');
    expect(MAIN_SOURCE).toContain('clearTimeout(captureIntentExpiryTimer)');
    expect(MAIN_SOURCE).toContain("clearLiveCaptureIntent('renderer-reported-no-intent')");
  });
});

class MemoryStorage implements RecoveryStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

describe('Audit #06 P1-09 — cold-start recovery citations protect frame deletion', () => {
  it('collects recovery refs per lesson and blocks a frame delete before NotesPanel mounts', () => {
    const storage = new MemoryStorage();
    writeDraftRecovery(
      {
        lessonKey: 'https://class.example.test/lesson/1',
        courseUrl: 'https://class.example.test/lesson/1',
        courseTitle: '第 1 讲',
        markdown: '截图：![p](studydesk-card:card-1)',
        revision: 2,
        seq: 7,
        savedAt: '2026-12-28T00:00:00.000Z'
      },
      { storage, scope: 'win_main' }
    );
    const payloads = collectRecoveryRefSyncPayloads({ storage });
    expect(payloads).toEqual([
      {
        lessonKey: 'https://class.example.test/lesson/1',
        clientSaveSeq: 7,
        refs: [{ cardId: 'card-1', lessonLabel: '第 1 讲' }]
      }
    ]);
    const registry: ActiveNoteRefRegistry = new Map();
    const fence = new LessonNoteRefFence(registry);
    expect(applyLessonNoteSyncRefs(fence, 42, payloads[0])).toBe(true);
    expect(activeNoteRefsForCard(registry, 'card-1')).toEqual([
      { cardId: 'card-1', lessonLabel: '第 1 讲' }
    ]);
    // Cold start: home -> tasks, no persisted lesson note and NotesPanel never mounted.
    const blocked = taskFrameCitationGuard({
      taskId: 'task-1',
      cardId: 'card-1',
      remainingFrames: 3,
      persistedReferences: [],
      activeNoteRefs: activeNoteRefsForCard(registry, 'card-1')
    });
    expect(blocked).toMatchObject({ ok: false, cardId: 'card-1', remainingFrames: 3 });
    // The delete request itself also carries the recovery ref for the race window.
    expect(recoveryRefsForFrameDelete('card-1', { storage })).toEqual({
      ok: true,
      refs: [{ cardId: 'card-1', lessonLabel: '第 1 讲' }]
    });
    clearDraftRecovery('https://class.example.test/lesson/1', undefined, undefined, { storage });
    expect(collectRecoveryRefSyncPayloads({ storage })).toEqual([]);
    expect(recoveryRefsForFrameDelete('card-1', { storage })).toEqual({ ok: true, refs: [] });
  });

  it('fails closed when persisted reference lookup is unavailable in main.ts', () => {
    expect(MAIN_SOURCE).toContain('无法确认笔记引用状态，已拒绝删除该截图');
    expect(MAIN_SOURCE).toContain('payloadActiveNoteRefs');
    expect(MAIN_SOURCE).toContain('persistenceReadable');
    expect(USE_STUDY_DESK_SOURCE).toContain('collectRecoveryRefSyncPayloadsResult()');
    expect(USE_STUDY_DESK_SOURCE).toContain("window.addEventListener('storage', onStorage)");
  });
});

describe('Audit #06 P2-04 — content-type read budgets and empty Markdown', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-audit06-budget-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('grades asset budgets by content type and reads a 9 MiB page image / WAV', () => {
    expect(assetMaxBytesForContentType('image/png')).toBe(IMAGE_ASSET_MAX_BYTES);
    expect(assetMaxBytesForContentType('audio/wav')).toBe(AUDIO_ASSET_MAX_BYTES);
    expect(assetMaxBytesForContentType('application/octet-stream')).toBe(DEFAULT_ASSET_MAX_BYTES);
    expect(IMAGE_ASSET_MAX_BYTES).toBeGreaterThanOrEqual(9 * 1024 * 1024);
    expect(AUDIO_ASSET_MAX_BYTES).toBeGreaterThan(IMAGE_ASSET_MAX_BYTES);

    const root = path.join(tmp, 'store');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    const pageImage = path.join(root, 'assets', 'page-01.png');
    const nineMiBPng = Buffer.alloc(9 * 1024 * 1024, 1);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(nineMiBPng);
    fs.writeFileSync(pageImage, nineMiBPng);
    expect(isImageFile('assets/page-01.png', nineMiBPng)).toBe(true);
    const wav = path.join(root, 'assets', 'lecture.wav');
    fs.writeFileSync(wav, Buffer.alloc(9 * 1024 * 1024 + 1, 2));
    const generic = path.join(root, 'assets', 'blob.bin');
    fs.writeFileSync(generic, Buffer.alloc(8 * 1024 * 1024 + 1, 3));

    expect(readSafeRegularFile(pageImage, { maxBytes: DEFAULT_ASSET_MAX_BYTES, root }).ok).toBe(
      false
    );
    expect(
      readSafeRegularFile(pageImage, {
        maxBytes: assetMaxBytesForContentType('image/png'),
        root
      }).ok
    ).toBe(true);
    expect(
      readSafeRegularFile(wav, {
        maxBytes: assetMaxBytesForContentType('audio/wav'),
        root
      }).ok
    ).toBe(true);
    expect(
      readSafeRegularFile(generic, {
        maxBytes: assetMaxBytesForContentType('application/octet-stream'),
        root
      })
    ).toMatchObject({ ok: false, reason: 'too-large' });
    expect(MAIN_SOURCE).toContain('assetMaxBytesForContentType(resolved.contentType)');
  });

  it('allows 0-byte Markdown in NotesRead and directory-move audit without weakening the reader', () => {
    const vault = path.join(tmp, 'vault');
    fs.mkdirSync(path.join(vault, 'notes', 'A'), { recursive: true });
    fs.mkdirSync(path.join(vault, 'notes', 'B'), { recursive: true });
    const emptyNote = path.join(vault, 'notes', 'A', 'blank.md');
    fs.writeFileSync(emptyNote, '');
    expect(readSafeRelativeFile(vault, 'notes/A/blank.md', { maxBytes: 1024 })).toMatchObject({
      ok: false,
      reason: 'empty'
    });
    const blankRead = readSafeRelativeFile(vault, 'notes/A/blank.md', {
      maxBytes: 1024,
      allowEmpty: true
    });
    expect(blankRead.ok).toBe(true);
    if (blankRead.ok) expect(blankRead.data.toString('utf8')).toBe('');
    expect(emptyNote.endsWith('.md')).toBe(true);
    expect(
      planDirectoryMoveAudit({
        vaultRoot: vault,
        sourceDirRelPath: 'notes/A',
        targetDirRelPath: 'notes/B'
      }).blockers
    ).toEqual([]);

    const filled = path.join(vault, 'notes', 'A', 'filled.md');
    fs.writeFileSync(filled, '# 标题\n');
    const filledRead = readSafeRelativeFile(vault, 'notes/A/filled.md', {
      maxBytes: 1024,
      allowEmpty: true
    });
    expect(filledRead.ok).toBe(true);
    if (filledRead.ok) expect(filledRead.data.toString('utf8')).toBe('# 标题\n');
    // Non-Markdown empty files remain rejected.
    const emptyBin = path.join(vault, 'notes', 'A', 'empty.bin');
    fs.writeFileSync(emptyBin, '');
    expect(readSafeRelativeFile(vault, 'notes/A/empty.bin', { maxBytes: 1024 })).toMatchObject({
      ok: false,
      reason: 'empty'
    });
    expect(
      readSafeRelativeFile(vault, 'notes/A/empty.bin', { maxBytes: 1024, allowEmpty: true }).ok
    ).toBe(true);
    // main.ts NotesRead and vaultAssetMigrator.ts use Group A's explicit allowEmpty
    // path consistently (main only for Markdown, migrator only for its .md loop).
    expect(MAIN_SOURCE).toContain('allowEmpty: /\\.md$/i.test(relPath)');
    expect(MIGRATOR_SOURCE).toContain('allowEmpty: true');
  });

  it('keeps symlink and outside-root empty Markdown rejected', () => {
    const vault = path.join(tmp, 'vault');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideEmpty = path.join(outside, 'secret.md');
    fs.writeFileSync(outsideEmpty, '');
    fs.symlinkSync(outsideEmpty, path.join(vault, 'link.md'));
    expect(
      readSafeRelativeFile(vault, 'link.md', { maxBytes: 1024, allowEmpty: true })
    ).toMatchObject({ ok: false });
    expect(
      readSafeRegularFile(outsideEmpty, { maxBytes: 1024, root: vault, allowEmpty: true })
    ).toMatchObject({ ok: false });
  });
});
