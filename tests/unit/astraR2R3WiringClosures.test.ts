import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({
  userDataDir: '',
  isReady: false,
  appHandlers: new Map<string, Array<(...args: unknown[]) => unknown>>(),
  whenReadyImpl: () => new Promise<void>(() => undefined),
  browserWindows: [] as Array<{
    destroyed: boolean;
    minimized: boolean;
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    handlers: Map<string, Array<(...args: unknown[]) => unknown>>;
    webContents: {
      id: number;
      destroyed: boolean;
      handlers: Map<string, Array<(...args: unknown[]) => unknown>>;
      once: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      setVisualZoomLevelLimits: ReturnType<typeof vi.fn>;
      setZoomFactor: ReturnType<typeof vi.fn>;
      setAudioMuted: ReturnType<typeof vi.fn>;
      isDestroyed: () => boolean;
      send: ReturnType<typeof vi.fn>;
      loadFile: ReturnType<typeof vi.fn>;
      getURL: () => string;
      session: object;
    };
  }>,
  kernelInitImpl: null as null | (() => Promise<void>)
}));

vi.mock('../../src/core/kernel', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/core/kernel')>();
  class MockablePluginKernel extends original.PluginKernel {
    override async initAll(): Promise<void> {
      if (electronState.kernelInitImpl) {
        await electronState.kernelInitImpl();
        return;
      }
      await super.initAll();
    }
  }
  return {
    ...original,
    PluginKernel: MockablePluginKernel
  };
});

vi.mock('electron', () => {
  const noop = (): void => undefined;
  let nextWcId = 100;
  const makeWebContents = () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const wc = {
      id: nextWcId++,
      destroyed: false,
      handlers,
      session: {},
      on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
      }),
      once: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
      }),
      removeListener: noop,
      setVisualZoomLevelLimits: vi.fn(() => Promise.resolve()),
      setZoomFactor: vi.fn(),
      setAudioMuted: vi.fn(),
      setWindowOpenHandler: noop,
      setIgnoreMenuShortcuts: noop,
      isDestroyed: () => wc.destroyed,
      send: vi.fn(),
      loadFile: vi.fn(() => Promise.resolve()),
      loadURL: vi.fn(() => Promise.resolve()),
      getURL: () => 'about:blank',
      getTitle: () => 'StudyDesk',
      reload: noop,
      close: () => {
        wc.destroyed = true;
      },
      focus: noop
    };
    return wc;
  };
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => electronState.userDataDir || path.join(os.tmpdir(), 'studydesk-r2r3-mock'),
    setPath: noop,
    setName: noop,
    getVersion: () => '0.7.9',
    isReady: () => electronState.isReady,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => electronState.whenReadyImpl(),
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = electronState.appHandlers.get(event) ?? [];
      list.push(listener);
      electronState.appHandlers.set(event, list);
    },
    quit: vi.fn(),
    exit: vi.fn(),
    relaunch: vi.fn()
  };
  class FakeBrowserWindow {
    destroyed = false;
    minimized = false;
    show = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    webContents = makeWebContents();
    contentView = {
      addChildView: noop,
      removeChildView: noop
    };
    constructor() {
      electronState.browserWindows.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => unknown): void {
      const list = this.handlers.get(event) ?? [];
      list.push(listener);
      this.handlers.set(event, list);
    }
    once(event: string, listener: (...args: unknown[]) => unknown): void {
      this.on(event, listener);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isMinimized(): boolean {
      return this.minimized;
    }
    setMenuBarVisibility(): void {}
    setBounds(): void {}
    getBounds() {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
    getContentBounds() {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
    getContentSize(): [number, number] {
      return [1440, 900];
    }
    loadFile(): Promise<void> {
      return Promise.resolve();
    }
    static getAllWindows() {
      return electronState.browserWindows.filter((win) => !win.destroyed);
    }
    static fromWebContents() {
      return null;
    }
  }
  class FakeWebContentsView {
    webContents = makeWebContents();
    setBackgroundColor(): void {}
    setVisible(): void {}
    setBounds(): void {}
  }
  class FakeWebContents {
    static fromFrame = () => undefined;
  }
  const fakeSession = {
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    setDisplayMediaRequestHandler: noop,
    setPreloads: noop,
    on: noop
  };
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    WebContents: FakeWebContents,
    webContents: new FakeWebContents(),
    WebContentsView: FakeWebContentsView,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    dialog: { showErrorBox: vi.fn() },
    ipcMain: { handle: noop, on: noop, removeHandler: noop },
    nativeTheme: { themeSource: 'light' },
    session: { defaultSession: fakeSession, fromPartition: () => fakeSession },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
    },
    clipboard: {},
    shell: {},
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) }
  };
});

import { CrashGuard } from '../../src/core/crashGuard';
import { KbStore } from '../../src/core/kbStore';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { initializeStartupKbStore, sanitizeLogData } from '../../src/main/main';
import { createReceiver, redactSensitiveText, type ReceiverHandle } from '../../src/main/receiver';
import { createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import {
  CAPABILITY_NAMES,
  projectVideoTask,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { sanitizeUserErrorSummary } from '../../src/shared/sanitizeError';
import {
  LiveMarkdownEditor,
  tableCellSourceColumn
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import type { DistillTask, DistillTaskActionResult, StartWebDistillInput } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const TOKEN = 'r2r3-closure-token';
const KEYWORD_CFG = {
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: 'text-embedding-3-small',
  dimensions: 0
};

const tmpDirs: string[] = [];
const openReceivers: ReceiverHandle[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function insertKbChunk(
  kb: KbStore,
  row: {
    id: string;
    kind: string;
    title: string;
    content: string;
    sourcePath: string;
    vaultRootKey: string | null;
  }
): void {
  const db = (kb as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare(
    `INSERT INTO kb_chunks
       (id, kind, title, content, source_path, lesson_key, course_url, content_hash,
        doc_id, page, anchor_seconds, timebase_version,
        embedding_json, embedding_model, embedding_dimensions, embedding_endpoint,
        vault_root_key, index_generation, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, ?, 1, ?)`
  ).run(
    row.id,
    row.kind,
    row.title,
    row.content,
    row.sourcePath,
    `hash-${row.id}`,
    row.vaultRootKey,
    '2026-12-30T10:00:00.000Z'
  );
}

async function httpJson(
  url: string,
  route: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'x-studydesk-token': TOKEN };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${url}${route}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

beforeEach(() => {
  electronState.userDataDir = '';
  electronState.isReady = false;
  electronState.appHandlers.clear();
  electronState.browserWindows.length = 0;
  electronState.whenReadyImpl = () => new Promise<void>(() => undefined);
  electronState.kernelInitImpl = null;
});

afterEach(async () => {
  while (openReceivers.length > 0) {
    const r = openReceivers.pop();
    if (r) await r.close();
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R2 #01 P0 · startup KbStore root scoping and upgrade reindex', () => {
  it('immediately scopes first IPC search without any HTTP request, isolates switched vaults, and schedules rebuild for legacy NULL rows', async () => {
    const dir = makeTmpDir('studydesk-r2-01-');
    const vaultA = path.join(dir, 'vault-a');
    const vaultB = path.join(dir, 'vault-b');
    fs.mkdirSync(path.join(vaultA, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(vaultB, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(vaultA, 'notes', 'alpha.md'), '# Alpha\n\nuniqueAlphaKeyword\n', 'utf8');
    fs.writeFileSync(path.join(vaultB, 'notes', 'beta.md'), '# Beta\n\nuniqueBetaKeyword\n', 'utf8');

    const store = new StudyStore(path.join(dir, 'store'));
    store.init();

    // Seed Vault A index plus a legacy NULL row (simulating upgrade from older schema).
    const seedKb = new KbStore(store.dbPath);
    seedKb.init();
    seedKb.setActiveVaultRoot(vaultA);
    await seedKb.reindex({ store, vaultRoot: vaultA, embeddingConfig: KEYWORD_CFG, vaultOnly: true });
    insertKbChunk(seedKb, {
      id: 'legacy-null-row',
      kind: 'vault_note',
      title: 'Legacy Unscoped',
      content: 'legacyUnscopedSecretMarker',
      sourcePath: 'legacy.md',
      vaultRootKey: null
    });
    seedKb.close();

    // 1) Same-vault restart: NO HTTP call, first search immediately sees Vault A, never legacy NULL.
    let scheduledForA = 0;
    const initA = initializeStartupKbStore({
      dbPath: store.dbPath,
      vaultRoot: vaultA,
      scheduleLegacyReindex: () => {
        scheduledForA += 1;
      }
    });
    try {
      expect(scheduledForA).toBe(1);
      expect(initA.legacyUpgradeReindexScheduled).toBe(true);
      const alphaHits = await initA.kbStore.search('uniqueAlphaKeyword', 5, KEYWORD_CFG);
      expect(alphaHits.hits.length).toBeGreaterThan(0);
      const legacyHits = await initA.kbStore.search('legacyUnscopedSecretMarker', 5, KEYWORD_CFG);
      expect(legacyHits.hits).toHaveLength(0);
    } finally {
      initA.kbStore.close();
    }

    // 2) Upgrade + vault switch to Vault B: never sees Vault A or legacy NULL rows; triggers rebuild.
    let scheduledForB = false;
    const initB = initializeStartupKbStore({
      dbPath: store.dbPath,
      vaultRoot: vaultB,
      scheduleLegacyReindex: () => {
        scheduledForB = true;
      }
    });
    try {
      expect(scheduledForB).toBe(true);
      expect((await initB.kbStore.search('uniqueAlphaKeyword', 5, KEYWORD_CFG)).hits).toHaveLength(0);
      expect(
        (await initB.kbStore.search('legacyUnscopedSecretMarker', 5, KEYWORD_CFG)).hits
      ).toHaveLength(0);
      await initB.kbStore.reindex({
        store,
        vaultRoot: vaultB,
        embeddingConfig: KEYWORD_CFG,
        vaultOnly: true
      });
      const betaHits = await initB.kbStore.search('uniqueBetaKeyword', 5, KEYWORD_CFG);
      expect(betaHits.hits.length).toBeGreaterThan(0);
      expect((await initB.kbStore.search('uniqueAlphaKeyword', 5, KEYWORD_CFG)).hits).toHaveLength(0);
    } finally {
      initB.kbStore.close();
      store.close();
    }
  });
});

describe('R2 #04 P1 · videoMcpRoutes uses lookupStartItemInternal without leaking raw URLs', () => {
  it('keeps ?episode=22, ?episode=23, bare-path task, and SPA #/learn/... distinct and never returns 409 or DESK_ATTACH_FAILED', async () => {
    const dir = makeTmpDir('studydesk-r2-04-');
    const vaultRoot = path.join(dir, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const notesVault = new NotesVault(vaultRoot);
    notesVault.init();
    const dbPath = path.join(dir, 'studydesk.db');
    const desk = new StudyDeskHomeService({ dbPath, vaultRoot, backfillOnInit: false });
    desk.init();
    const tasks = new TaskStore(dbPath);
    tasks.init();

    const urlEp22 = 'https://courses.example.test/series/watch?episode=22';
    const urlEp23 = 'https://courses.example.test/series/watch?episode=23';
    const urlBare = 'https://courses.example.test/series/watch';
    const urlSpa = 'https://courses.example.test/learn#/learn/content?type=video&id=9001';

    // Existing bare-path task must NOT collide with ?episode=22 or ?episode=23.
    const bareTask = tasks.createTask({
      id: 'task_bare_series',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'Bare Series',
      sourceUrl: urlBare,
      day: DAY,
      source: 'download_url'
    });

    const upserted = await desk.upsertItems({
      items: [
        { kind: 'web_video', title: '第22集', sourceUrl: urlEp22 },
        { kind: 'web_video', title: '第23集', sourceUrl: urlEp23 },
        { kind: 'web_video', title: 'SPA课程', sourceUrl: urlSpa }
      ]
    });
    expect(upserted.ok).toBe(true);
    if (!upserted.ok) throw new Error(upserted.error);
    const id22 = upserted.results[0]!.id!;
    const id23 = upserted.results[1]!.id!;
    const idSpa = upserted.results[2]!.id!;

    const startedUrls: string[] = [];
    const createdByUrl = new Map<string, DistillTask>();
    const startWebDistill = vi.fn(async (input: StartWebDistillInput): Promise<DistillTaskActionResult> => {
      startedUrls.push(input.url ?? '');
      const task = tasks.createTask({
        id: `task_start_${startedUrls.length}`,
        kind: 'web_distill',
        status: 'queued',
        title: input.title ?? 'video',
        sourceUrl: input.url ?? '',
        day: DAY,
        source: 'download_url'
      });
      createdByUrl.set(input.url ?? '', task);
      return { ok: true, task };
    });

    const deskAdapter = createVideoMcpDeskAdapter(desk);
    const ctx: VideoMcpContext = {
      appVersion: '0.7.9',
      platform: process.platform,
      probes: {
        ytDlp: () => ({ state: 'ready' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => ({
          state: 'configured',
          provider: 'local-whisper',
          effective_provider: 'local-whisper',
          mode: 'realtime'
        })
      },
      plugins: {
        videoDistill: { version: '0.4.0', state: 'active' },
        transcriber: { version: '0.4.0', state: 'active' }
      },
      taskStore: tasks as never,
      service: {
        startWebDistill,
        runOfflineAsr: vi.fn(async () => ({ ok: false, error: 'stub' })) as never,
        cancelTask: vi.fn(() => ({ ok: false, error: 'stub' })) as never,
        isRunningTask: () => false
      },
      desk: deskAdapter,
      notesVault,
      notes: { readNote: (req) => notesVault.readNote(req) },
      settings: () => ({
        vaultDir: vaultRoot,
        distill: {
          contentProfile: 'slides',
          contentUseAdvanced: false,
          defaultDetectionMode: 'hybrid',
          defaultSensitivity: 'medium',
          defaultIntervalSeconds: 2,
          captureAudio: true
        },
        asr: { mode: 'realtime', provider: 'local-whisper' }
      }),
      resolveCapabilities: () => [...CAPABILITY_NAMES]
    };
    const receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => ({ cardId: 'c1', anchor: '0' }),
      desk: deskAdapter,
      videoMcp: ctx
    });
    openReceivers.push(receiver);

    try {
      // Start episode 22 by desk_item_id.
      const start22 = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { desk_item_id: id22 }
      });
      expect(start22.status).toBe(202);
      expect(start22.json.outcome).toBe('started');
      expect(start22.json.desk_item_id).toBe(id22);
      expect(start22.json.warnings).toEqual([]);
      expect(start22.text).not.toContain('rawSourceUrl');
      expect(start22.text).not.toContain('canonicalSourceKey');
      const task22Id = (start22.json.task as { task_id: string }).task_id;
      expect(task22Id).not.toBe(bareTask.id);
      expect(startedUrls[0]).toBe(urlEp22);

      // Re-calling with full URL for episode 22 reuses the exact same task & desk item.
      const reuse22 = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { url: urlEp22 }
      });
      expect(reuse22.status).toBe(200);
      expect(reuse22.json.outcome).toBe('existing');
      expect(reuse22.json.desk_item_id).toBe(id22);
      expect((reuse22.json.task as { task_id: string }).task_id).toBe(task22Id);
      expect(reuse22.json.warnings).toEqual([]);

      // Start episode 23 by desk_item_id — must NOT collide with episode 22 or bare task.
      const start23 = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { desk_item_id: id23 }
      });
      expect(start23.status).toBe(202);
      expect(start23.json.outcome).toBe('started');
      expect(start23.json.desk_item_id).toBe(id23);
      expect(start23.json.warnings).toEqual([]);
      const task23Id = (start23.json.task as { task_id: string }).task_id;
      expect(task23Id).not.toBe(task22Id);
      expect(task23Id).not.toBe(bareTask.id);
      expect(startedUrls[1]).toBe(urlEp23);

      // Start SPA hash-route item by desk_item_id and reuse by full URL.
      const startSpa = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { desk_item_id: idSpa }
      });
      expect(startSpa.status).toBe(202);
      expect(startSpa.json.outcome).toBe('started');
      expect(startSpa.json.desk_item_id).toBe(idSpa);
      expect(startSpa.json.warnings).toEqual([]);
      expect(startedUrls[2]).toBe(urlSpa);
      const spaTaskId = (startSpa.json.task as { task_id: string }).task_id;

      const reuseSpa = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { url: urlSpa }
      });
      expect(reuseSpa.status).toBe(200);
      expect(reuseSpa.json.outcome).toBe('existing');
      expect(reuseSpa.json.desk_item_id).toBe(idSpa);
      expect((reuseSpa.json.task as { task_id: string }).task_id).toBe(spaTaskId);

      // Outward lookupItem stays strictly sanitized (no rawSourceUrl / canonicalSourceKey).
      const outward = await deskAdapter.lookupItem!({ itemId: id22 });
      expect(outward).not.toHaveProperty('rawSourceUrl');
      expect(outward).not.toHaveProperty('canonicalSourceKey');
      expect((outward.item as Record<string, unknown>).source_url).not.toContain('episode=22');
    } finally {
      tasks.close();
      desk.close();
    }
  });
});

describe('R2 #06 P1 · structured appendLog / CrashGuard URL and Error redaction', () => {
  it('strips query credentials, fragment #access_token credentials, URL fields, and nested Error details from JSONL', () => {
    const dir = makeTmpDir('studydesk-r2-06-');
    const logPath = path.join(dir, 'studydesk.log');
    const guard = new CrashGuard({ logPath }, { on: vi.fn(), removeListener: vi.fn() });

    const nestedErr = new Error(
      'fetch failed for https://u1:p1@cdn.example.test/v?token=Q_SECRET&x-goog-signature=GOOG_SIG#access_token=HASH_SECRET'
    );
    (nestedErr as Error & { cause?: unknown }).cause = new Error(
      'inner cause #access_token=CAUSE_HASH_SECRET&api_key=CAUSE_API_KEY'
    );

    const payload = sanitizeLogData({
      courseUrl:
        'https://user:pass@courses.example.test/video?episode=2&token=URL_TOK#access_token=URL_HASH',
      validatedURL: 'https://courses.example.test/page?auth_key=VAL_AUTH#id_token=VAL_ID',
      detail:
        'embedded https://a.example.test/x?sig=EMB_SIG#refresh_token=EMB_REFRESH and bare #access_token=BARE_HASH',
      error: nestedErr
    });
    const line = `${JSON.stringify({ at: new Date().toISOString(), type: 'test-event', ...payload })}\n`;
    guard.appendLogLine(line);

    const raw = fs.readFileSync(logPath, 'utf8');
    const forbidden = [
      'user:pass',
      'u1:p1',
      'Q_SECRET',
      'GOOG_SIG',
      'HASH_SECRET',
      'CAUSE_HASH_SECRET',
      'CAUSE_API_KEY',
      'URL_TOK',
      'URL_HASH',
      'VAL_AUTH',
      'VAL_ID',
      'EMB_SIG',
      'EMB_REFRESH',
      'BARE_HASH'
    ];
    for (const secret of forbidden) {
      expect(raw, `secret leaked: ${secret}`).not.toContain(secret);
    }
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(parsed.courseUrl).toBe('https://courses.example.test/video');
    expect(parsed.validatedURL).toBe('https://courses.example.test/page');
    expect((parsed.error as Record<string, unknown>).message).toContain('fetch failed');
    expect(((parsed.error as Record<string, unknown>).cause as Record<string, unknown>).message).toContain(
      'inner cause'
    );
  });
});

describe('R2 #07 P1 · retry preflight honors task-locked ASR and pure-visual start skips ASR probe', () => {
  it('allows retry_task(mode="download") for local-whisper locked task when global provider is unconfigured remote, and skips ASR probe on slides + captureAudio=false', async () => {
    const dir = makeTmpDir('studydesk-r2-07-');
    const vaultRoot = path.join(dir, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const dbPath = path.join(dir, 'studydesk.db');
    const tasks = new TaskStore(dbPath);
    tasks.init();

    const lockedTask = tasks.createTask({
      id: 'task_locked_whisper',
      kind: 'web_distill',
      status: 'failed',
      title: 'Locked Whisper',
      sourceUrl: 'https://courses.example.test/locked-whisper',
      day: DAY,
      source: 'download_url',
      asrProvider: 'local-whisper',
      captureAudio: true
    });

    const probedProviders: Array<string | undefined> = [];
    let globalSettings = {
      vaultDir: vaultRoot,
      distill: {
        contentProfile: 'slides',
        contentUseAdvanced: false,
        defaultDetectionMode: 'hybrid' as const,
        defaultSensitivity: 'medium' as const,
        defaultIntervalSeconds: 2,
        captureAudio: true
      },
      asr: { mode: 'realtime' as const, provider: 'openai-api' as const }
    };

    const resumeDownloadTask = vi.fn(async (id: string): Promise<DistillTaskActionResult> => {
      const updated = tasks.updateTask({ id, status: 'queued' })!;
      return { ok: true, task: updated };
    });
    const startWebDistill = vi.fn(async (input: StartWebDistillInput): Promise<DistillTaskActionResult> => {
      const created = tasks.createTask({
        id: 'task_slides_no_audio',
        kind: 'web_distill',
        status: 'queued',
        title: input.title ?? 'Slides',
        sourceUrl: input.url ?? '',
        day: DAY,
        source: 'download_url',
        contentProfile: input.contentProfile,
        captureAudio: input.captureAudio
      });
      return { ok: true, task: created };
    });

    const ctx: VideoMcpContext = {
      appVersion: '0.7.9',
      platform: process.platform,
      probes: {
        ytDlp: () => ({ state: 'ready' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: (provider) => {
          probedProviders.push(provider);
          if (provider === 'local-whisper') {
            return {
              state: 'configured',
              provider: 'local-whisper',
              effective_provider: 'local-whisper',
              mode: 'realtime'
            };
          }
          return {
            state: 'unavailable',
            provider: provider ?? 'openai-api',
            effective_provider: null,
            mode: 'realtime',
            hint: 'remote API key missing'
          };
        }
      },
      plugins: {
        videoDistill: { version: '0.4.0', state: 'active' },
        transcriber: { version: '0.4.0', state: 'active' }
      },
      taskStore: tasks as never,
      service: {
        startWebDistill,
        resumeDownloadTask,
        runOfflineAsr: vi.fn(async () => ({ ok: false, error: 'stub' })) as never,
        cancelTask: vi.fn(() => ({ ok: false, error: 'stub' })) as never,
        isRunningTask: () => false
      },
      desk: null,
      notesVault: null,
      settings: () => globalSettings,
      resolveCapabilities: () => [...CAPABILITY_NAMES]
    };

    const receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => ({ cardId: 'c1', anchor: '0' }),
      videoMcp: ctx
    });
    openReceivers.push(receiver);

    try {
      // 1) Locked local-whisper task retries cleanly even though global is unconfigured openai-api.
      const retryRes = await httpJson(receiver.url, `/api/tasks/${lockedTask.id}/retry`, {
        body: { mode: 'download' }
      });
      expect(retryRes.status).toBe(202);
      expect(retryRes.json.outcome).toBe('accepted');
      expect(probedProviders).toEqual(['local-whisper']);
      expect(resumeDownloadTask).toHaveBeenCalledWith(lockedTask.id);

      // 2) slides + captureAudio=false first start with unconfigured ASR skips ASR probe and succeeds.
      probedProviders.length = 0;
      globalSettings = {
        ...globalSettings,
        distill: { ...globalSettings.distill, contentProfile: 'slides', captureAudio: false }
      };
      const slidesRes = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { url: 'https://courses.example.test/slides-only' }
      });
      expect(slidesRes.status).toBe(202);
      expect(slidesRes.json.outcome).toBe('started');
      expect(probedProviders).toEqual([]);
      expect(startWebDistill).toHaveBeenCalledWith(
        expect.objectContaining({ contentProfile: 'slides', captureAudio: false })
      );

      // 3) audio_only still requires ASR even if captureAudio=false is set.
      probedProviders.length = 0;
      globalSettings = {
        ...globalSettings,
        distill: { ...globalSettings.distill, contentProfile: 'audio_only', captureAudio: false }
      };
      const audioRes = await httpJson(receiver.url, '/api/tasks/start-video', {
        body: { url: 'https://courses.example.test/audio-only' }
      });
      expect(audioRes.status).toBe(422);
      expect(audioRes.json.code).toBe('DEPENDENCY_MISSING');
      expect(probedProviders).toEqual(['openai-api']);

      // 4) VideoDistillServiceImpl.resumeDownloadTask preserves locked provider & effectiveCaptureAudio.
      const service = new VideoDistillServiceImpl({});
      const spy = vi
        .spyOn(service, 'startWebDistill')
        .mockResolvedValue({ ok: true, task: lockedTask });
      service.setContext({
        userDataDir: dir,
        vaultRoot,
        store: {} as never,
        tasks,
        annotations: {} as never,
        transcriber: { name: 'openai', detail: 'unconfigured', transcribe: vi.fn() },
        events: { emit: vi.fn(), on: vi.fn(), off: vi.fn() } as never,
        routes: { registerRoute: vi.fn() } as never,
        getDay: () => DAY,
        getReceiverUrl: () => 'http://127.0.0.1:47821',
        log: vi.fn()
      });
      tasks.updateTask({ id: lockedTask.id, status: 'failed' });
      await service.resumeDownloadTask(lockedTask.id);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ asrProvider: 'local-whisper', captureAudio: true, resumeTaskId: lockedTask.id })
      );
    } finally {
      tasks.close();
    }
  });
});

describe('R2 #09 P1 · second-instance during delayed initAll creates only one main window and focuses it when ready', () => {
  it('defers second-instance focus until startup initialization completes', async () => {
    const userDataDir = makeTmpDir('studydesk-r2-09-');
    const savedUserData = process.env.STUDYDESK_USER_DATA;
    const savedE2e = process.env.STUDYDESK_E2E;
    process.env.STUDYDESK_USER_DATA = userDataDir;
    delete process.env.STUDYDESK_E2E;
    electronState.userDataDir = userDataDir;
    electronState.isReady = true;

    let releaseInit!: () => void;
    let initStarted!: () => void;
    const initStartedPromise = new Promise<void>((resolve) => {
      initStarted = resolve;
    });
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    electronState.kernelInitImpl = async () => {
      initStarted();
      await initGate;
    };
    electronState.whenReadyImpl = () => Promise.resolve();

    try {
      vi.resetModules();
      await import('../../src/main/main');
      await initStartedPromise;

      const secondInstanceHandlers = electronState.appHandlers.get('second-instance') ?? [];
      expect(secondInstanceHandlers.length).toBeGreaterThan(0);

      // Fire second-instance while kernel.initAll is still running.
      secondInstanceHandlers.forEach((handler) => handler());
      secondInstanceHandlers.forEach((handler) => handler());
      expect(electronState.browserWindows).toHaveLength(0);

      // Release initAll and let startup finish creating the single main window.
      releaseInit();
      for (let i = 0; i < 40 && electronState.browserWindows.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(electronState.browserWindows).toHaveLength(1);
      expect(electronState.browserWindows[0]!.show).toHaveBeenCalled();
      expect(electronState.browserWindows[0]!.focus).toHaveBeenCalled();
    } finally {
      if (savedUserData === undefined) delete process.env.STUDYDESK_USER_DATA;
      else process.env.STUDYDESK_USER_DATA = savedUserData;
      if (savedE2e === undefined) delete process.env.STUDYDESK_E2E;
      else process.env.STUDYDESK_E2E = savedE2e;
    }
  });
});

describe('R2 #11 P2 · unquoted spaced Windows drive and UNC directory redaction', () => {
  it('consumes entire unquoted spaced Windows/UNC directories without extensions across sanitizeUserErrorSummary, redactSensitiveText, and projectVideoTask', () => {
    const winDir = 'C:\\Users\\My Person\\Private Folder';
    const uncDir = '\\\\fileserver\\share\\Private Folder';
    const samples = [
      `读取失败 ${winDir}`,
      `无法访问 ${winDir}；请检查权限`,
      `错误: ${winDir}\n下一行`,
      `读取失败 ${uncDir}`,
      `无法访问 ${uncDir}, retrying`,
      `目录 ${uncDir}\n下一行`
    ];
    const forbidden = ['My Person', 'Private Folder', 'fileserver', '\\\\'];

    const ctx = {
      appVersion: '0.7.9',
      platform: process.platform,
      probes: {
        ytDlp: () => ({ state: 'ready' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => ({
          state: 'configured',
          provider: 'local-whisper',
          effective_provider: 'local-whisper',
          mode: 'realtime'
        })
      },
      plugins: { videoDistill: null, transcriber: null },
      taskStore: null,
      service: null,
      desk: null,
      notesVault: null,
      settings: () => ({
        distill: {
          contentProfile: 'slides',
          defaultDetectionMode: 'hybrid',
          defaultSensitivity: 'medium',
          defaultIntervalSeconds: 2,
          captureAudio: true
        },
        asr: { mode: 'realtime', provider: 'local-whisper' }
      }),
      resolveCapabilities: () => []
    } as unknown as VideoMcpContext;

    for (const raw of samples) {
      const task: DistillTask = {
        id: 'task_dir_redact',
        kind: 'web_distill',
        status: 'failed',
        title: 'Dir test',
        sourceUrl: 'https://example.test/v',
        localPath: null,
        day: DAY,
        progress: 0,
        progressLabel: raw,
        frameCount: 0,
        segmentCount: 0,
        durationSeconds: null,
        error: raw,
        createdAt: '2026-12-30T10:00:00.000Z',
        updatedAt: '2026-12-30T10:00:00.000Z'
      };
      const projected = projectVideoTask(task, ctx);
      const outputs = [
        sanitizeUserErrorSummary(raw),
        redactSensitiveText(raw, TOKEN),
        projected.progress_label,
        projected.error?.message ?? ''
      ];
      for (const out of outputs) {
        for (const leak of forbidden) {
          expect(out, `leak=${leak} raw=${JSON.stringify(raw)} out=${JSON.stringify(out)}`).not.toContain(
            leak
          );
        }
      }
    }
  });
});

describe('R3 #7 P1 · LiveMarkdownEditor click-to-source column mapping', () => {
  interface FakeNode {
    nodeType: number;
    textContent: string;
    children: FakeNode[];
    parentElement?: FakeNode | null;
    contains(other: unknown): boolean;
  }

  function makeTextNode(text: string): FakeNode {
    const node: FakeNode = {
      nodeType: 3,
      textContent: text,
      children: [],
      contains: (other) => other === node
    };
    return node;
  }

  function runLiveEditorClick(input: {
    markdown: string;
    matchElement: (el: ReactElement) => boolean;
    caretNodeText: string;
    caretOffsetInNode: number;
    simulateNullRange?: boolean;
    clientY?: number;
    buildTarget?: (clickedEl: ReactElement, node: FakeNode) => Record<string, unknown>;
  }): { selectionStart: number; selectionEnd: number; textareaValue: string } {
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    const memos: Array<{ deps: readonly unknown[] | undefined; value: unknown }> = [];
    const effects: Array<{ deps: readonly unknown[] | undefined; fn: () => unknown; prevDeps?: readonly unknown[] }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;

    const fakeTextarea = {
      value: '',
      selectionStart: -1,
      selectionEnd: -1,
      scrollHeight: 40,
      style: { height: '' },
      focus: vi.fn(),
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
      getBoundingClientRect: () => ({ top: 0, bottom: 200, left: 0, right: 400, height: 200, width: 400 })
    };

    const depsChanged = (prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean => {
      if (!prev || !next) return true;
      if (prev.length !== next.length) return true;
      return prev.some((v, i) => !Object.is(v, next[i]));
    };

    const dispatcher = {
      useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof init === 'function' ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)): void => {
          const prev = states[idx] as T;
          states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        };
        return [states[idx] as T, setState];
      },
      useRef<T>(init: T): { current: T } {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx] as { current: T };
      },
      useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          memos[idx] = { deps, value: factory() };
        }
        return memos[idx]!.value as T;
      },
      useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
        return dispatcher.useMemo(() => fn, deps);
      },
      useEffect(fn: () => unknown, deps?: readonly unknown[]): void {
        const idx = effectIdx++;
        effects[idx] = { deps, fn, prevDeps: effects[idx]?.deps };
      },
      useLayoutEffect(fn: () => unknown, deps?: readonly unknown[]): void {
        dispatcher.useEffect(fn, deps);
      },
      useImperativeHandle(): void {},
      useId: () => 'live-md-test-id'
    };

    const internals = (
      React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const prevH = internals.H;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevRange = (globalThis as { Range?: unknown }).Range;

    const caretNode = makeTextNode(input.caretNodeText);
    const fakeRange = {
      _endOffset: input.caretOffsetInNode,
      selectNodeContents() {},
      setEnd(_node: FakeNode, offset: number) {
        this._endOffset = offset;
      },
      toString() {
        return caretNode.textContent.slice(0, this._endOffset);
      }
    };
    class FakeRange {}
    const fakeDoc = {
      createRange: () => fakeRange,
      caretRangeFromPoint: () =>
        input.simulateNullRange
          ? null
          : { startContainer: caretNode, startOffset: input.caretOffsetInNode }
    };
    const fakeWin = {
      getSelection: () => null,
      getComputedStyle: () => ({ lineHeight: '20px', fontSize: '14px' }),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => undefined
    };

    const renderOnce = (): ReactNode => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      const comp = LiveMarkdownEditor as unknown as {
        render: (props: Record<string, unknown>, ref: unknown) => ReactNode;
      };
      return comp.render(
        {
          value: input.markdown,
          onChange: () => undefined,
          sourceMode: false
        },
        null
      );
    };

    const findEl = (node: ReactNode, pred: (el: ReactElement) => boolean): ReactElement | null => {
      if (node === null || node === undefined || typeof node === 'boolean') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findEl(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      if (pred(node)) return node;
      const children = (node.props as { children?: ReactNode }).children;
      return children !== undefined ? findEl(children, pred) : null;
    };

    const attachRefsAndFlushEffects = (tree: ReactNode): void => {
      const textareaEl = findEl(
        tree,
        (el) => el.type === 'textarea' && (el.props as { 'data-testid'?: string })['data-testid'] === 'lesson-markdown-input'
      );
      if (textareaEl) {
        const refObj = (textareaEl.props as { ref?: { current: unknown } }).ref;
        fakeTextarea.value = String((textareaEl.props as { value?: string }).value ?? '');
        if (refObj && typeof refObj === 'object') refObj.current = fakeTextarea;
      }
      for (const eff of effects) {
        if (!eff.prevDeps || depsChanged(eff.prevDeps, eff.deps)) {
          eff.fn();
        }
      }
    };

    internals.H = dispatcher;
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { window?: unknown }).window = fakeWin;
    (globalThis as { Range?: unknown }).Range = FakeRange;

    try {
      const initialTree = renderOnce();
      attachRefsAndFlushEffects(initialTree);
      const clickedEl = findEl(initialTree, input.matchElement);
      expect(clickedEl).not.toBeNull();
      const onClick = (clickedEl!.props as { onClick?: (e: Record<string, unknown>) => void }).onClick;
      expect(typeof onClick).toBe('function');

      const containerNode: FakeNode = {
        nodeType: 1,
        textContent: input.caretNodeText,
        children: [caretNode],
        contains: (other) => other === caretNode || other === containerNode
      };
      const defaultTarget = {
        dataset: {},
        getBoundingClientRect: () => ({ top: 0, bottom: 80, left: 0, right: 300, height: 80, width: 300 }),
        closest: (selector: string) => {
          if (selector === '.live-md-block') return containerNode;
          if (selector === 'code' || selector === 'pre' || selector === 'code, pre') {
            return (clickedEl!.props as { 'data-kind'?: string })['data-kind'] === 'code'
              ? containerNode
              : null;
          }
          return null;
        }
      };
      const eventTarget = input.buildTarget ? input.buildTarget(clickedEl!, caretNode) : defaultTarget;
      onClick!({
        target: eventTarget,
        currentTarget: containerNode,
        clientX: 42,
        clientY: input.clientY ?? 25
      });

      const afterTree = renderOnce();
      attachRefsAndFlushEffects(afterTree);
      return {
        selectionStart: fakeTextarea.selectionStart,
        selectionEnd: fakeTextarea.selectionEnd,
        textareaValue: fakeTextarea.value
      };
    } finally {
      internals.H = prevH;
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
      (globalThis as { Range?: unknown }).Range = prevRange;
    }
  }

  it('maps heading click on "## abc" (clicking "b") to source offset 5', () => {
    const result = runLiveEditorClick({
      markdown: '## abc',
      matchElement: (el) => (el.props as { 'data-kind'?: string })['data-kind'] === 'heading',
      caretNodeText: 'abc',
      caretOffsetInNode: 2
    });
    expect(result.textareaValue).toBe('## abc');
    expect(result.selectionStart).toBe(5);
    expect(result.selectionEnd).toBe(5);
  });

  it('maps code block click inside "return value" to the real column instead of column 0, and keeps Y fallback when Range is unavailable', () => {
    const md = '```ts\nconst a = 1\nreturn value\n```';
    const bodyText = 'const a = 1\nreturn value';
    const midValueOffset = 'const a = 1\nreturn val'.length;
    const hit = runLiveEditorClick({
      markdown: md,
      matchElement: (el) => (el.props as { 'data-kind'?: string })['data-kind'] === 'code',
      caretNodeText: bodyText,
      caretOffsetInNode: midValueOffset
    });
    expect(hit.textareaValue).toBe(md);
    // '```ts\n'.length (6) + midValueOffset (22) = 28
    expect(hit.selectionStart).toBe(6 + midValueOffset);
    expect(hit.selectionStart).not.toBe('```ts\nconst a = 1\n'.length);

    const fallback = runLiveEditorClick({
      markdown: md,
      matchElement: (el) => (el.props as { 'data-kind'?: string })['data-kind'] === 'code',
      caretNodeText: bodyText,
      caretOffsetInNode: midValueOffset,
      simulateNullRange: true,
      clientY: 25
    });
    expect(fallback.selectionStart).toBe('```ts\nconst a = 1\n'.length);
  });

  it('maps long table cell click to the exact character column inside the cell', () => {
    const rowLine = '| s | this is a very long cell text value |';
    const md = `| h1 | h2 |\n| --- | --- |\n${rowLine}`;
    const cellText = 'this is a very long cell text value';
    const intraCellOffset = 15;
    const expectedColumn = tableCellSourceColumn(rowLine, 1) + intraCellOffset;

    const hit = runLiveEditorClick({
      markdown: md,
      matchElement: (el) => (el.props as { 'data-kind'?: string })['data-kind'] === 'table',
      caretNodeText: cellText,
      caretOffsetInNode: intraCellOffset,
      buildTarget: (_el, caretNode) => {
        const cellNode: FakeNode = {
          nodeType: 1,
          textContent: cellText,
          children: [caretNode],
          contains: (other) => other === caretNode || other === cellNode
        };
        const siblingCell = { nodeType: 1, textContent: 's', children: [], contains: () => false };
        const fakeRow = {
          dataset: { mdSourceLine: '3' },
          cells: [siblingCell, cellNode],
          closest: (sel: string) => (sel === 'tr' ? fakeRow : null)
        };
        Object.assign(cellNode, {
          closest: (sel: string) => (sel === 'tr' ? fakeRow : sel === 'th, td' ? cellNode : null),
          parentElement: { children: [siblingCell, cellNode] }
        });
        return {
          dataset: {},
          closest: (selector: string) => {
            if (selector === 'tr[data-md-source-line]') return fakeRow;
            if (selector === 'th, td') return cellNode;
            if (selector === '.live-md-block') return cellNode;
            return null;
          }
        };
      }
    });
    expect(hit.textareaValue).toBe(md);
    const rowOffset = '| h1 | h2 |\n| --- | --- |\n'.length;
    expect(hit.selectionStart).toBe(rowOffset + expectedColumn);
  });
});
