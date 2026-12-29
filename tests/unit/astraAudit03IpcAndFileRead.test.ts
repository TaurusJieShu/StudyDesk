import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../src/shared/ipc';
import { PDF_PPT_IPC_CHANNELS } from '../../src/plugins/pdf-ppt';
import { FLASHCARDS_IPC_CHANNELS } from '../../src/plugins/flashcards/ipc';
import { PRACTICE_IPC_CHANNELS } from '../../src/plugins/practice/ipc';
import { PRACTICE_V2_IPC, PRACTICE_V2_IPC_CHANNELS } from '../../src/shared/practiceV2';
import { PRACTICE_V3_IPC, PRACTICE_V3_IPC_CHANNELS } from '../../src/shared/practiceV3Contract';
import { DESK_IPC_CHANNELS, DESK_IPC_CHANNEL_LIST } from '../../src/shared/studyDeskHomeContract';
import {
  DETACHABLE_IPC_MODULES,
  TRUSTED_IPC_POLICIES,
  createTrustedIpcRegistrar,
  isRoleAllowedForChannel,
  policyForChannel,
  resolveTrustedIpcRole,
  type TrustedIpcDeps
} from '../../src/main/trustedIpc';
import { readSafeRegularFile, readSafeRelativeFile } from '../../src/entities/notes/safeFileRead';

const ENTRY = path.join('/tmp/studydesk-ipc-test', 'dist', 'renderer', 'index.html');
const SELECTOR = path.join('/tmp/studydesk-ipc-test', 'dist', 'renderer', 'selector.html');
const entryUrl = (query = ''): string => `${pathToFileURL(ENTRY).href}${query}`;
const selectorUrl = (): string => pathToFileURL(SELECTOR).href;

interface FakeContents {
  id: number;
  mainFrame: { url: string };
  getURL(): string;
  isDestroyed(): boolean;
}

function contents(url: string, id = 1, destroyed = false): FakeContents {
  const frame = { url };
  return {
    id,
    mainFrame: frame,
    getURL: () => url,
    isDestroyed: () => destroyed
  };
}

function frame(url: string): { url: string } {
  return { url };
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

describe('Audit #03 P1-01 — trusted IPC registrar', () => {
  let main: FakeContents;
  let pdfWindow: FakeContents;
  let selector: FakeContents;
  let deps: TrustedIpcDeps;

  beforeEach(() => {
    main = contents(entryUrl(), 1);
    pdfWindow = contents(entryUrl('?module=pdf'), 2);
    selector = contents(selectorUrl(), 3);
    deps = {
      getMainWebContents: () => main,
      getModuleWebContents: (moduleId) => (moduleId === 'pdf' ? pdfWindow : null),
      getSelectorWebContents: () => selector,
      rendererEntryFile: ENTRY,
      selectorEntryFile: SELECTOR
    };
  });

  it('declares a caller policy for every registered business channel', () => {
    const expected = [
      IPC.Snapshot,
      IPC.PipelineRun,
      IPC.PdfPick,
      IPC.FlashcardsSync,
      IPC.NotesReveal,
      IPC.SelectionComplete,
      IPC.TasksUpdate,
      IPC.TasksAssignProject,
      IPC.TasksSetArchived,
      IPC.TasksDeleteFrames,
      IPC.SettingsUpdate
    ];
    for (const channel of expected) expect(policyForChannel(channel)).toBeDefined();
    expect(() => policyForChannel('unknown:channel')).toThrow(/no trusted caller policy/);
    expect(IPC.TasksAssignProject).toBe('tasks:assign-project');
    expect(IPC.TasksSetArchived).toBe('tasks:set-archived');
    // Selector may only drive selection; it must not hold business access.
    expect(TRUSTED_IPC_POLICIES[IPC.SelectionComplete].selector).toBe(true);
    expect(TRUSTED_IPC_POLICIES[IPC.SettingsUpdate].selector).toBeUndefined();
    expect(TRUSTED_IPC_POLICIES[IPC.SettingsUpdate].workbench).toBe(true);
    expect(TRUSTED_IPC_POLICIES[IPC.SettingsUpdate].modules).toBeUndefined();
    expect(TRUSTED_IPC_POLICIES[IPC.TasksDeleteFrames]).toEqual({
      workbench: true,
      modules: ['tasks']
    });
    expect(isRoleAllowedForChannel(IPC.TasksDeleteFrames, 'workbench')).toBe(true);
    expect(isRoleAllowedForChannel(IPC.TasksDeleteFrames, 'module:tasks')).toBe(true);
    expect(isRoleAllowedForChannel(IPC.TasksDeleteFrames, 'module:pdf')).toBe(false);
    expect(isRoleAllowedForChannel(IPC.TasksDeleteFrames, 'selector')).toBe(false);
    expect(TRUSTED_IPC_POLICIES[IPC.TasksAssignProject]).toEqual({
      workbench: true,
      modules: ['tasks']
    });
    expect(TRUSTED_IPC_POLICIES[IPC.TasksSetArchived]).toEqual({
      workbench: true,
      modules: ['tasks']
    });
    expect(isRoleAllowedForChannel(IPC.TasksAssignProject, 'module:tasks')).toBe(true);
    expect(isRoleAllowedForChannel(IPC.TasksAssignProject, 'module:pdf')).toBe(false);
    expect(isRoleAllowedForChannel(IPC.TasksSetArchived, 'module:tasks')).toBe(true);
    expect(isRoleAllowedForChannel(IPC.TasksSetArchived, 'selector')).toBe(false);
  });

  it('resolves workbench, module and selector roles from exact local entries', () => {
    expect(resolveTrustedIpcRole(event(main), deps)).toEqual({ ok: true, role: 'workbench' });
    expect(resolveTrustedIpcRole(event(pdfWindow), deps)).toEqual({
      ok: true,
      role: 'module:pdf'
    });
    expect(resolveTrustedIpcRole(event(selector), deps)).toEqual({ ok: true, role: 'selector' });
  });

  it('rejects the wrong sender, sub-frames, dead senders and foreign URLs', () => {
    expect(resolveTrustedIpcRole(event(null), deps)).toEqual({
      ok: false,
      reason: 'no-sender'
    });
    expect(resolveTrustedIpcRole(event(contents(entryUrl(), 9, true)), deps)).toEqual({
      ok: false,
      reason: 'sender-destroyed'
    });
    // A distinct frame object is a sub-frame, even with the same URL.
    expect(resolveTrustedIpcRole(event(main, frame(entryUrl())), deps)).toEqual({
      ok: false,
      reason: 'not-main-frame'
    });
    const hijackedWorkbench = contents('https://evil.example/index.html', 1);
    expect(resolveTrustedIpcRole(event(hijackedWorkbench), deps)).toEqual({
      ok: false,
      reason: 'untrusted-url'
    });
    // Module windows must carry their own module id.
    const wrongModule = contents(entryUrl('?module=tasks'), 2);
    const wrongModuleDeps = { ...deps, getModuleWebContents: () => wrongModule };
    expect(resolveTrustedIpcRole(event(wrongModule), wrongModuleDeps)).toEqual({
      ok: false,
      reason: 'wrong-module'
    });
    const noModule = contents(entryUrl(), 2);
    const noModuleDeps = { ...deps, getModuleWebContents: () => noModule };
    expect(resolveTrustedIpcRole(event(noModule), noModuleDeps)).toEqual({
      ok: false,
      reason: 'wrong-module'
    });
    // The selector cannot masquerade as the full workbench entry.
    // A selector webContents that somehow loads the workbench entry is still
    // rejected: identity is checked against the main workbench instance.
    const selectorAtWorkbenchUrl = {
      ...selector,
      mainFrame: { url: entryUrl() },
      getURL: () => entryUrl()
    };
    expect(resolveTrustedIpcRole(event(selectorAtWorkbenchUrl), deps)).toEqual({
      ok: false,
      reason: 'untrusted-url'
    });
    const bareSelector = { ...selector, mainFrame: { url: entryUrl() }, getURL: () => entryUrl() };
    expect(resolveTrustedIpcRole(event(bareSelector), deps)).toEqual({
      ok: false,
      reason: 'untrusted-url'
    });
  });

  it('runs the handler once for an allowed role and zero times when rejected', async () => {
    const ipc = new FakeIpcMain();
    const service = vi.fn(() => ({ ok: true, secret: 'business' }));
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    registrar.handle(IPC.SettingsUpdate, service);
    const handler = ipc.handlers.get(IPC.SettingsUpdate)!;
    expect(await handler(event(main), {})).toEqual({ ok: true, secret: 'business' });
    expect(service).toHaveBeenCalledTimes(1);
    // Detached PDF window is not in the SettingsUpdate policy.
    expect(await handler(event(pdfWindow), {})).toMatchObject({ ok: false });
    // Selector cannot update settings either.
    expect(await handler(event(selector), {})).toMatchObject({ ok: false });
    expect(service).toHaveBeenCalledTimes(1);
    expect(registrar.rejectedCount).toBe(2);
  });

  it('rejects untrusted "on" events without running the listener', () => {
    const ipc = new FakeIpcMain();
    const listener = vi.fn();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    registrar.on(IPC.CourseReload, listener);
    const on = ipc.listeners.get(IPC.CourseReload)!;
    on(event(pdfWindow));
    expect(listener).not.toHaveBeenCalled();
    on(event(main));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('allows only the policy-scoped module windows per channel group', async () => {
    const ipc = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    const pdfPolicy = vi.fn(() => ({ ok: true }));
    const pipelinePolicy = vi.fn(() => ({ ok: true }));
    registrar.handle(IPC.PdfSaveExcerpt, pdfPolicy);
    registrar.handle(IPC.PipelineSave, pipelinePolicy);
    const pdfHandler = ipc.handlers.get(IPC.PdfSaveExcerpt)!;
    const pipelineHandler = ipc.handlers.get(IPC.PipelineSave)!;
    expect(await pdfHandler(event(main))).toEqual({ ok: true });
    expect(await pdfHandler(event(pdfWindow))).toEqual({ ok: true });
    expect(await pdfHandler(event(selector))).toMatchObject({ ok: false });
    expect(await pipelineHandler(event(pdfWindow))).toMatchObject({ ok: false });
    expect(await pipelineHandler(event(main))).toEqual({ ok: true });
    expect(pdfPolicy.mock.calls.length).toBe(2);
    expect(pipelinePolicy.mock.calls.length).toBe(1);
  });

  it('fails registration for a channel without a policy', () => {
    const ipc = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    expect(() => registrar.handle('mystery:channel', () => null)).toThrow(
      /no trusted caller policy/
    );
    expect(() =>
      registrar.on('mystery:on', () => {
        // no-op
      })
    ).toThrow(/no trusted caller policy/);
  });

  it('removes handlers through the registrar', () => {
    const ipc = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    registrar.handle(IPC.PluginsStatus, () => null);
    registrar.removeHandler(IPC.PluginsStatus);
    expect(ipc.removed).toContain(IPC.PluginsStatus);
  });

  it('returns a safe typed error for a rejected handle without running the service', async () => {
    const ipc = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    const service = vi.fn(() => ({ ok: true }));
    registrar.handle(IPC.NotesRead, service);
    const denied = await ipc.handlers.get(IPC.NotesRead)!(event(pdfWindow));
    expect(denied).toEqual({
      ok: false,
      relPath: '',
      error: '当前窗口无权调用该操作'
    });
    expect(service).not.toHaveBeenCalled();
  });

  it('rejects selector access to workbench-only channels', async () => {
    const ipc = new FakeIpcMain();
    const registrar = createTrustedIpcRegistrar(ipc, deps);
    const service = vi.fn(() => ({ ok: true }));
    registrar.handle(IPC.TasksDelete, service);
    expect(await ipc.handlers.get(IPC.TasksDelete)!(event(selector))).toMatchObject({
      ok: false
    });
    expect(service).not.toHaveBeenCalled();

    const batchService = vi.fn(() => ({ ok: true }));
    registrar.handle(IPC.TasksDeleteFrames, batchService);
    const batchHandler = ipc.handlers.get(IPC.TasksDeleteFrames)!;
    // Tasks detached module window IS allowed for batch frame deletion.
    const tasksWindow = contents(entryUrl('?module=tasks'), 5);
    const tasksDeps: TrustedIpcDeps = {
      ...deps,
      getModuleWebContents: (moduleId) =>
        moduleId === 'tasks' ? tasksWindow : moduleId === 'pdf' ? pdfWindow : null
    };
    const tasksRegistrar = createTrustedIpcRegistrar(ipc, tasksDeps);
    tasksRegistrar.handle(IPC.TasksDeleteFrames, batchService);
    const authorizedBatchHandler = ipc.handlers.get(IPC.TasksDeleteFrames)!;
    expect(await authorizedBatchHandler(event(main), { taskId: 't1', cardIds: ['c1'] })).toEqual({
      ok: true
    });
    expect(
      await authorizedBatchHandler(event(tasksWindow), { taskId: 't1', cardIds: ['c1'] })
    ).toEqual({ ok: true });
    expect(await batchHandler(event(pdfWindow), { taskId: 't1', cardIds: ['c1'] })).toMatchObject({
      ok: false
    });
    expect(await batchHandler(event(selector), { taskId: 't1', cardIds: ['c1'] })).toMatchObject({
      ok: false
    });
    expect(batchService).toHaveBeenCalledTimes(2);
  });
});

describe('Audit #03 P1-04 — bounded safe file reader', () => {
  let root = '';
  let outside = '';

  beforeEach(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-safe-read-'));
    root = path.join(base, 'vault');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reads a regular file within budget and reports typed limits', () => {
    const file = path.join(root, 'note.md');
    fs.writeFileSync(file, 'hello');
    expect(readSafeRegularFile(file, { maxBytes: 5 })).toMatchObject({
      ok: true,
      data: Buffer.from('hello')
    });
    expect(readSafeRegularFile(file, { maxBytes: 4 })).toMatchObject({
      ok: false,
      reason: 'too-large'
    });
    expect(readSafeRelativeFile(root, 'note.md', { maxBytes: 64 })).toMatchObject({
      ok: true,
      data: Buffer.from('hello')
    });
    expect(readSafeRelativeFile(root, '../outside/x.md', { maxBytes: 64 })).toMatchObject({
      ok: false,
      reason: 'invalid-path'
    });
    expect(readSafeRelativeFile(root, 'missing.md', { maxBytes: 64 })).toMatchObject({
      ok: false,
      reason: 'not-found'
    });
  });

  it('rejects a FIFO without any blocking read opportunity', () => {
    const fifo = path.join(root, 'pipe.md');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return; // Windows / filesystems without FIFO support
    }
    const started = Date.now();
    expect(readSafeRegularFile(fifo, { maxBytes: 4096 })).toMatchObject({
      ok: false,
      reason: 'not-regular-file'
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('rejects symlinks at the leaf and in any segment', () => {
    const secret = path.join(outside, 'secret.md');
    fs.writeFileSync(secret, 'secret');
    fs.symlinkSync(secret, path.join(root, 'leaf.md'));
    fs.symlinkSync(outside, path.join(root, 'dir-link'));
    expect(readSafeRegularFile(path.join(root, 'leaf.md'), { maxBytes: 64 })).toMatchObject({
      ok: false,
      reason: 'invalid-path'
    });
    expect(readSafeRelativeFile(root, 'dir-link/secret.md', { maxBytes: 64 })).toMatchObject({
      ok: false,
      reason: 'invalid-path'
    });
  });

  it('detects metadata replacement between lstat and open', () => {
    const file = path.join(root, 'race.md');
    fs.writeFileSync(file, 'original');
    const realLstat = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
      target: fs.PathLike,
      options?: unknown
    ) => {
      const result = realLstat(target, options as fs.StatOptions);
      if (String(target) === file) {
        // Replace the file after the reader's pre-open check returns.
        fs.writeFileSync(file, 'replacement');
      }
      return result;
    }) as typeof fs.lstatSync);
    const result = readSafeRegularFile(file, { maxBytes: 64 });
    spy.mockRestore();
    expect(result).toMatchObject({ ok: false });
    expect(['changed', 'too-large', 'invalid-path']).toContain(
      (result as { reason: string }).reason
    );
  });

  it('closes the descriptor exactly once on success and on failure', () => {
    const file = path.join(root, 'fd.md');
    fs.writeFileSync(file, 'abc');
    const close = vi.spyOn(fs, 'closeSync');
    expect(readSafeRegularFile(file, { maxBytes: 3 })).toMatchObject({ ok: true });
    expect(close).toHaveBeenCalledTimes(1);
    close.mockClear();
    expect(readSafeRegularFile(file, { maxBytes: 2 })).toMatchObject({
      ok: false,
      reason: 'too-large'
    });
    // too-large is rejected before open, so no fd is ever allocated.
    expect(close).not.toHaveBeenCalled();
    close.mockRestore();
  });

  it('rejects empty files and invalid budgets without opening them', () => {
    const empty = path.join(root, 'empty.md');
    fs.writeFileSync(empty, '');
    expect(readSafeRegularFile(empty, { maxBytes: 10 })).toMatchObject({
      ok: false,
      reason: 'empty'
    });
    for (const maxBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(readSafeRegularFile(empty, { maxBytes })).toMatchObject({
        ok: false,
        reason: 'invalid-path'
      });
    }
  });
});

describe('safe reader + registrar static wiring', () => {
  const read = (file: string): string =>
    fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

  it('routes every asset entry point through the shared bounded reader', () => {
    const main = read('src/main/main.ts');
    const protocol = read('src/main/vaultAssetProtocol.ts');
    const notes = read('src/main/notesAssetReader.ts');
    const migrator = read('src/entities/notes/vaultAssetMigrator.ts');
    expect(main).toContain('readSafeRegularFile');
    expect(main).toContain('readSafeRelativeFile');
    expect(protocol).toContain("from '../entities/notes/safeFileRead'");
    expect(notes).toContain("from '../entities/notes/safeFileRead'");
    expect(migrator).toContain("from './safeFileRead'");
    // The old stat-then-read-by-path sequences must be gone.
    expect(protocol).not.toContain('Buffer.alloc(st.size)');
    expect(notes).not.toContain('fs.readFileSync(realTarget)');
    expect(migrator).not.toContain('fs.readFileSync(file, ');
  });

  it('registers main, pipeline, PDF and flashcards through the trusted registrar', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('createTrustedIpcRegistrar(ipcMain');
    expect(main).toContain('registerPipelineIpc(trustedIpc');
    expect(main).toContain('registerPdfPptIpc(trustedIpc');
    expect(main).toContain('registerFlashcardsIpc(trustedIpc');
    expect(main).toContain('registerPracticeIpc(ipcMain, practicePlugin.service, trustedIpc)');
    expect(main).toMatch(/registerPracticeV2Ipc\(\s*trustedIpc/);
    expect(main).toContain('IPC.TasksAssignProject');
    expect(main).toContain('IPC.TasksSetArchived');
    const preload = read('src/preload/app.ts');
    expect(preload).toContain('IPC.TasksAssignProject');
    expect(preload).toContain('IPC.TasksSetArchived');
    const handled = main.slice(main.indexOf('function wireIpc()'));
    expect(handled).not.toMatch(/\bipcMain\.(handle|on)\(IPC\./);
    for (const moduleId of DETACHABLE_IPC_MODULES) {
      expect(DETACHABLE_IPC_MODULES).toContain(moduleId);
    }
  });

  it('covers every practice-v2 channel with workbench and practice-module roles', () => {
    for (const channel of PRACTICE_V2_IPC_CHANNELS) {
      const policy = TRUSTED_IPC_POLICIES[channel];
      expect(policy, channel).toBeDefined();
      expect(policy.workbench, channel).toBe(true);
      expect(policy.modules, channel).toEqual(['practice']);
      expect(policy.selector, channel).toBeUndefined();
      expect(isRoleAllowedForChannel(channel, 'workbench'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:practice'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:notes'), channel).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'selector'), channel).toBe(false);
    }
  });

  it('covers every practice-v3 channel with workbench and practice-module roles', () => {
    expect(PRACTICE_V3_IPC_CHANNELS).toHaveLength(24);
    expect(Object.keys(PRACTICE_V3_IPC)).toHaveLength(24);
    for (const channel of PRACTICE_V3_IPC_CHANNELS) {
      const policy = TRUSTED_IPC_POLICIES[channel];
      expect(policy, channel).toBeDefined();
      expect(policy.workbench, channel).toBe(true);
      expect(policy.modules, channel).toEqual(['practice']);
      expect(policy.selector, channel).toBeUndefined();
      expect(isRoleAllowedForChannel(channel, 'workbench'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:practice'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:notes'), channel).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'selector'), channel).toBe(false);
    }
  });

  it('keeps the legacy NotesReveal policy for settings/export paths', () => {
    const policy = TRUSTED_IPC_POLICIES[IPC.NotesReveal];
    expect(policy.workbench).toBe(true);
    expect(policy.modules).toBe('all');
    expect(policy.selector).toBeUndefined();
  });

  it('covers all 14 home-desk channels with explicit workbench/module roles', () => {
    expect(DESK_IPC_CHANNEL_LIST).toHaveLength(14);
    expect(Object.keys(DESK_IPC_CHANNELS)).toHaveLength(14);
    for (const channel of DESK_IPC_CHANNEL_LIST) {
      const policy = TRUSTED_IPC_POLICIES[channel];
      if (channel === DESK_IPC_CHANNELS.listProjectSummaries) {
        expect(policy, channel).toEqual({ workbench: true, modules: ['tasks'] });
        expect(isRoleAllowedForChannel(channel, 'module:tasks'), channel).toBe(true);
      } else {
        expect(policy, channel).toEqual({ workbench: true });
        expect(isRoleAllowedForChannel(channel, 'module:tasks'), channel).toBe(false);
      }
      expect(isRoleAllowedForChannel(channel, 'workbench'), channel).toBe(true);
      expect(isRoleAllowedForChannel(channel, 'module:practice'), channel).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'module:notes'), channel).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'selector'), channel).toBe(false);
    }
  });

  it('restricts the frame feedback, Vault directory and relaunch channels to the workbench', () => {
    for (const channel of [
      IPC.FrameFeedbackGetStats,
      IPC.FrameFeedbackOpenDir,
      IPC.FrameFeedbackExportDataset,
      IPC.FrameFeedbackClear,
      IPC.VaultPickDir,
      IPC.AppRelaunch
    ]) {
      expect(policyForChannel(channel)).toEqual({ workbench: true });
    }
  });

  it('covers every registered business channel in main/pipeline/PDF/flashcards', () => {
    const importRegex = /\bipcMain\.(?:handle|on)\(\s*IPC\.([A-Za-z0-9_]+)/g;
    const pluginRegex =
      /\bipcMain\.handle\(\s*(?:IPC\.([A-Za-z0-9_]+)|PDF_PPT_IPC_CHANNELS\.([A-Za-z0-9_]+))/g;
    const channels = new Set<string>();
    const main = read('src/main/main.ts');
    // Ignore wireIpc's helper import usage; collect actual registrations.
    const wireIpc = main.slice(
      main.indexOf('function wireIpc()'),
      main.indexOf('\nfunction courseFrameTitle(')
    );
    for (const match of wireIpc.matchAll(/trustedIpc\.(?:handle|on)\(\s*IPC\.([A-Za-z0-9_]+)/g)) {
      const name = match[1] as keyof typeof IPC;
      channels.add(IPC[name]);
    }
    for (const file of [
      'src/main/pipelineIpc.ts',
      'src/plugins/pdf-ppt/index.ts',
      'src/plugins/flashcards/ipc.ts'
    ]) {
      const source = read(file);
      for (const match of source.matchAll(importRegex)) {
        const name = match[1] as keyof typeof IPC;
        channels.add(IPC[name]);
      }
      for (const match of source.matchAll(pluginRegex)) {
        if (match[1]) channels.add(IPC[match[1] as keyof typeof IPC]);
        else if (match[2])
          channels.add(PDF_PPT_IPC_CHANNELS[match[2] as keyof typeof PDF_PPT_IPC_CHANNELS]);
      }
      for (const channel of FLASHCARDS_IPC_CHANNELS) {
        if (source.includes(`'${channel}'`)) channels.add(channel);
      }
    }
    const practiceV2Ipc = read('src/plugins/practice-v2/ipcV2.ts');
    for (const match of practiceV2Ipc.matchAll(/register\(\s*PRACTICE_V2_IPC\.([A-Za-z0-9_]+)/g)) {
      const name = match[1] as keyof typeof PRACTICE_V2_IPC;
      if (PRACTICE_V2_IPC[name]) channels.add(PRACTICE_V2_IPC[name]);
    }
    const practiceV3Ipc = read('src/plugins/practice/v3/ipcHandlers.ts');
    for (const match of practiceV3Ipc.matchAll(/register\(\s*PRACTICE_V3_IPC\.([A-Za-z0-9_]+)/g)) {
      const name = match[1] as keyof typeof PRACTICE_V3_IPC;
      if (PRACTICE_V3_IPC[name]) channels.add(PRACTICE_V3_IPC[name]);
    }
    expect(PRACTICE_V2_IPC_CHANNELS.every((channel) => channels.has(channel))).toBe(true);
    expect(PRACTICE_V3_IPC_CHANNELS.every((channel) => channels.has(channel))).toBe(true);
    expect(channels.size).toBeGreaterThanOrEqual(90);
    const missing = [...channels].filter((channel) => !TRUSTED_IPC_POLICIES[channel]);
    expect(missing).toEqual([]);
    // Every policy key must correspond to a real IPC or plugin channel.
    const known = new Set<string>([
      ...Object.values(IPC),
      ...FLASHCARDS_IPC_CHANNELS,
      ...PRACTICE_IPC_CHANNELS,
      ...PRACTICE_V2_IPC_CHANNELS,
      ...PRACTICE_V3_IPC_CHANNELS,
      ...DESK_IPC_CHANNEL_LIST
    ]);
    for (const key of Object.keys(TRUSTED_IPC_POLICIES)) {
      expect(known.has(key), `stale policy ${key}`).toBe(true);
    }
  });
});
