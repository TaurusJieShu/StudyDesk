import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { frontmatterCodec } from '../../src/entities/notes/frontmatterCodec';
import { createSilentTestGuard } from '../../src/main/silentTestGuard';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { VaultWorkspace } from '../../src/entities/notes/vaultWorkspace';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { registerVaultWorkspaceIpc } from '../../src/main/vaultWorkspaceIpc';
import type { VaultRelPathMigrationPort } from '../../src/entities/notes/vaultWorkspacePorts';
import type { VaultChangedEvent } from '../../src/shared/vaultWorkspace';
import { VAULT_WORKSPACE_IPC } from '../../src/shared/vaultWorkspace';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-workspace-'));
afterEach(() => {
  for (const name of fs.readdirSync(root))
    fs.rmSync(path.join(root, name), { recursive: true, force: true });
});

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const fileIdentity = (file: string) => {
  const stat = fs.lstatSync(file, { bigint: true });
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    birthtimeNs: stat.birthtimeNs.toString()
  };
};

const codec = {
  splitDocument: (b: Buffer) => ({
    body: b.toString(),
    frontmatterRaw: null,
    hasFrontmatter: false,
    properties: [],
    eol: '\n' as const,
    hasBom: false,
    bodyStartOffset: 0,
    readOnly: false
  }),
  reassembleDocument: (_b: Buffer, body: string) => Buffer.from(body),
  hasProtectedSystemBinding: () => false
};

const migrator = {
  planMarkdownAssetMigration: () => ({
    replacements: [],
    assetsToCopy: [],
    warnings: [],
    blockers: []
  }),
  applyOffsetReplacements: (s: string) => s,
  resolveMarkdownRelativeTarget: () => null
};

type SetupOptions = {
  realCodec?: boolean;
  openExternal?: (uri: string) => Promise<void>;
  incrementAssetVersion?: () => void;
  status?: string | null;
  boundTaskId?: (relPath: string) => string | null;
  hasActiveRun?: (taskId: string) => boolean;
  withTaskLock?: <T>(taskId: string, fn: () => T) => T;
  relPathMigration?: Partial<VaultRelPathMigrationPort>;
  assetMigrator?: Partial<typeof migrator>;
  now?: () => number;
  intentTtlMs?: number;
};

function setup(options: SetupOptions | string = {}) {
  const opts: SetupOptions = typeof options === 'string' ? { status: options } : options;
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  const protection = new VaultPublishLock({
    draftsDir: path.join(root, 'drafts'),
    getTaskStatus: () =>
      Object.prototype.hasOwnProperty.call(opts, 'status') ? (opts.status ?? null) : 'draft',
    ...(opts.hasActiveRun ? { hasActiveRun: (taskId) => opts.hasActiveRun!(taskId) } : {}),
    ...(opts.withTaskLock ? { withTaskLock: opts.withTaskLock } : {}),
    ...(opts.boundTaskId ? { getBoundTaskId: opts.boundTaskId } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.intentTtlMs !== undefined ? { intentTtlMs: opts.intentTtlMs } : {})
  });
  const actions: string[] = [];
  const relCalls: Array<Parameters<VaultRelPathMigrationPort['migrateRelPath']>[0]> = [];
  const relPathMigration: VaultRelPathMigrationPort = {
    migrateRelPath: (params) => {
      relCalls.push(params);
      return { ok: true };
    },
    ...opts.relPathMigration
  };
  const ws = new VaultWorkspace({
    getVaultRoot: () => root,
    draftsDir: path.join(root, 'drafts'),
    codec: opts.realCodec ? frontmatterCodec : codec,
    openExternal: opts.openExternal,
    incrementAssetVersion: opts.incrementAssetVersion,
    protection,
    assetMigrator: { ...migrator, ...opts.assetMigrator },
    relPathMigration,
    systemActions: {
      trashItem: async (p) => {
        actions.push(`trash:${p}`);
      },
      revealInFileManager: async (p) => {
        actions.push(`reveal:${p}`);
      }
    }
  });
  const draftsDir = path.join(root, 'drafts');
  const abs = (rel: string) => path.join(root, ...rel.split('/'));
  const write = (rel: string, content: string | Buffer) => {
    const target = abs(rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const writeIntent = (
    name: string,
    taskId: string,
    relPath: string,
    extra?: Record<string, unknown>
  ) => {
    void name;
    write(
      `drafts/publish-intents/${taskId}.json`,
      JSON.stringify({ version: 1, taskId, relPath, draftHash: sha256('draft'), ...(extra ?? {}) })
    );
  };
  return {
    ws,
    protection,
    actions,
    relCalls,
    draftsDir,
    abs,
    write,
    writeIntent,
    relPathMigration
  };
}

describe('wave 2 workspace wiring', () => {
  it('patches losslessly with CAS and publish protection', async () => {
    const { ws, write, writeIntent, abs } = setup({ realCodec: true, hasActiveRun: () => true });
    const original = Buffer.from(
      '\ufeff---\r\nsubject: old\r\nother: value # keep\r\n---\r\n正文\r\n'
    );
    write('notes/n.md', original);
    const request = {
      relPath: 'notes/n.md',
      expectedSha256: sha256(original),
      operations: [{ op: 'set_scalar' as const, key: 'subject', value: 'new' }]
    };
    expect(await ws.patchProperties({ ...request, expectedSha256: sha256('stale') })).toMatchObject(
      { ok: false, code: 'conflict' }
    );
    expect(await ws.patchProperties(request)).toMatchObject({
      ok: true,
      document: {
        properties: expect.arrayContaining([
          expect.objectContaining({ key: 'subject', displayValue: 'new' })
        ])
      }
    });
    expect(fs.readFileSync(abs('notes/n.md')).toString()).toBe(
      '\ufeff---\r\nsubject: "new"\r\nother: value # keep\r\n---\r\n正文\r\n'
    );
    writeIntent('active.json', 'task', 'notes/n.md');
    expect(await ws.patchProperties(request)).toMatchObject({ ok: false, code: 'locked' });
  });
  it('rejects locked and invalid pasted images and increments the asset version on success', async () => {
    const increment = vi.fn();
    const { ws, write, writeIntent, abs } = setup({
      incrementAssetVersion: increment,
      hasActiveRun: () => true
    });
    write('notes/n.md', 'body');
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(
      await ws.savePastedImage({ relPath: 'notes/n.md', bytes: new Uint8Array([1, 2, 3]) })
    ).toMatchObject({ ok: false, code: 'unsupported_format' });
    const result = await ws.savePastedImage({ relPath: 'notes/n.md', bytes: png });
    expect(result).toMatchObject({
      ok: true,
      markdownSnippet: expect.stringMatching(/^!\[图片\]\(assets\//)
    });
    if (result.ok) expect(fs.readFileSync(abs(result.assetRelPath))).toEqual(Buffer.from(png));
    expect(increment).toHaveBeenCalledOnce();
    writeIntent('active.json', 'task', 'notes/n.md');
    expect(await ws.savePastedImage({ relPath: 'notes/n.md', bytes: png })).toMatchObject({
      ok: false,
      code: 'locked'
    });
  });
  it('opens through the silent guard without desktop effects', async () => {
    const openExternal = vi.fn(async () => {});
    const guard = createSilentTestGuard(
      {
        openExternal,
        showItemInFolder: () => {},
        revealWithOpen: async () => {},
        openPath: async () => '',
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showMessageBox: async () => ({ response: 0, checkboxChecked: false })
      },
      { env: { STUDYDESK_E2E_SILENT: '1' } }
    );
    const { ws, write } = setup({ openExternal: guard.openExternal });
    write('notes/n.md', 'body');
    expect(await ws.openInObsidian({ relPath: 'notes/n.md' })).toEqual({ ok: true });
    expect(openExternal).not.toHaveBeenCalled();
    expect(guard.getIntents()).toEqual([{ operation: 'openExternal' }]);
    expect((await ws.openInObsidian({ relPath: '../escape.md' })).ok).toBe(false);
  });
});

describe('vault publish protection locks', () => {
  it('locks only active writing intents including ancestors and releases terminal tasks', () => {
    const { protection } = setup({ hasActiveRun: () => true });
    fs.mkdirSync(path.join(root, 'drafts/publish-intents'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'drafts/publish-intents/t.json'),
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a/n.md',
        draftHash: sha256('draft')
      })
    );
    expect(protection.inspectPathProtection('notes/a', true)).toMatchObject({
      locked: true,
      taskId: 't',
      state: 'active_intent',
      lockSource: 'active_run',
      reason: '后台正在写入该笔记，请稍候片刻再操作'
    });
    const done = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'distilled'
    });
    expect(done.inspectReservedTarget('notes/a/n.md').locked).toBe(false);
    expect(fs.existsSync(path.join(root, 'drafts/publish-intents/t.json'))).toBe(false);
    const missing = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => null
    });
    expect(missing.inspectReservedTarget('notes/a/n.md').locked).toBe(false);
  });

  it('protects active writing notes and ancestor mutations while allowing unrelated creation', async () => {
    const { ws, write, writeIntent } = setup({
      status: 'draft',
      hasActiveRun: () => true,
      boundTaskId: (rel) => (rel === 'notes/subj/course' ? 'task-a' : null)
    });
    write('notes/subj/course/a.md', 'a');
    write('notes/subj/course/b.md', 'b');
    write('notes/subj/other/c.md', 'c');
    writeIntent('a.json', 'task-a', 'notes/subj/course/a.md');

    const docA = await ws.readDocument('notes/subj/course/a.md');
    expect(docA.ok && docA.document.protection).toMatchObject({
      locked: true,
      state: 'active_intent',
      taskId: 'task-a'
    });

    // Ancestor mutations stay protected; unrelated new paths are available.
    await expect(ws.trash({ relPath: 'notes/subj/course' })).resolves.toMatchObject({
      ok: false,
      code: 'locked'
    });
    await expect(ws.reveal({ relPath: 'notes/subj/course/a.md' })).resolves.toMatchObject({
      ok: false
    });
    await expect(
      ws.createNote({ parentRelPath: 'notes/subj/course', name: 'new' })
    ).resolves.toMatchObject({ ok: true });
    await expect(
      ws.createFolder({ parentRelPath: 'notes/subj/course', name: 'sub' })
    ).resolves.toMatchObject({ ok: true });

    // An active write keeps blocking even when task status is distilled.
    const pending = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'distilled',
      hasActiveRun: () => true
    });
    expect(pending.inspectPathProtection('notes/subj/course/a.md')).toMatchObject({
      locked: true,
      state: 'active_intent'
    });

    // Distilled with no active writing unlocks the note and ancestors.
    const done = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'distilled'
    });
    expect(done.inspectPathProtection('notes/subj/course/a.md').locked).toBe(false);
    expect(done.inspectPathProtection('notes/subj/course', true).locked).toBe(false);
  });

  it('auto-archives a stale intent without changing the note and refuses active writes', async () => {
    const { ws, write, abs } = setup({ realCodec: true });
    const body = '---\nstudydesk: note\ndistill_task_id: t\ndistill_pack_id: p\n---\nbody\n';
    write('notes/a.md', body);
    const draftHash = sha256('draft');
    write(
      'drafts/publish-intents/t.json',
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash,
        receipt: {
          relPath: 'notes/a.md',
          fileHash: sha256(body),
          bodyHash: sha256('body'),
          draftHash
        }
      })
    );
    const copy = await ws.createNote({
      parentRelPath: 'notes',
      name: 'a-copy',
      initialBody: 'body\n'
    });
    expect(copy.ok).toBe(true);
    expect(fs.readFileSync(abs('notes/a-copy.md'), 'utf8')).toBe('body\n');
    expect(await ws.createFolder({ parentRelPath: 'notes', name: 'new-folder' })).toMatchObject({
      ok: true
    });
    expect(fs.readFileSync(abs('notes/a.md'), 'utf8')).toBe(body);
    const doc = await ws.readDocument('notes/a.md');
    expect(doc.ok && doc.document.protection.locked).toBe(false);
    expect(fs.readFileSync(abs('notes/a.md'), 'utf8')).toBe(body);
    expect(fs.readdirSync(abs('drafts/publish-intents-archive'))).toHaveLength(1);
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(false);
    write(
      'drafts/publish-intents/t.json',
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash,
        receipt: {
          relPath: 'notes/a.md',
          fileHash: sha256(body),
          bodyHash: sha256('body'),
          draftHash
        }
      })
    );
    const pending = setup({ hasActiveRun: () => true });
    expect(await pending.ws.clearStaleLock('notes/a.md')).toMatchObject({ ok: false });
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(true);
  });

  it('archives historical failures but refuses an actively writing run', () => {
    const { write, abs } = setup();
    const body = 'verified note';
    write('notes/a.md', body);
    const draftHash = sha256('draft');
    const intent = () =>
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash,
        updatedAt: new Date().toISOString(),
        receipt: {
          relPath: 'notes/a.md',
          fileHash: sha256(body),
          bodyHash: sha256(body),
          draftHash
        }
      });
    write('drafts/publish-intents/t.json', intent());
    let active = false;
    const withTaskLock = vi.fn(<T>(_taskId: string, fn: () => T): T => fn());
    const lock = new VaultPublishLock({
      draftsDir: abs('drafts'),
      getTaskStatus: () => 'failed',
      hasActiveRun: () => active,
      withTaskLock
    });
    expect(lock.inspectPathProtection('notes/a.md').locked).toBe(false);
    lock.clearStalePublishLock(
      'notes/a.md',
      Buffer.from(body),
      fileIdentity(abs('notes/a.md')),
      abs('notes/a.md')
    );
    expect(withTaskLock).toHaveBeenCalledWith('t', expect.any(Function));
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(false);
    expect(fs.readdirSync(abs('drafts/publish-intents-archive'))).toHaveLength(1);

    write('drafts/publish-intents/t.json', intent());
    active = true;
    expect(lock.inspectPathProtection('notes/a.md')).toMatchObject({ locked: true });
    expect(() =>
      lock.clearStalePublishLock(
        'notes/a.md',
        Buffer.from(body),
        fileIdentity(abs('notes/a.md')),
        abs('notes/a.md')
      )
    ).toThrow();
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(true);
  });

  it('rejects alias spellings at every mutation and read entry point', async () => {
    const { ws, write, writeIntent } = setup({ realCodec: true });
    write('notes/A/bound.md', 'body');
    writeIntent('ignored.json', 'alias-task', 'notes/A/bound.md');
    const alias = 'NOTES/A/bound.md';
    expect((await ws.readDocument(alias)).ok).toBe(false);
    expect(
      (await ws.saveDocument({ relPath: alias, body: 'changed', expectedSha256: sha256('body') }))
        .ok
    ).toBe(false);
    expect(
      (
        await ws.patchProperties({
          relPath: alias,
          expectedSha256: sha256('body'),
          operations: [{ op: 'set_scalar', key: 'x', value: 'y' }]
        })
      ).ok
    ).toBe(false);
    expect((await ws.move({ sourceRelPath: alias, targetParentRelPath: 'notes' })).ok).toBe(false);
    expect((await ws.trash({ relPath: alias })).ok).toBe(false);
  });

  it('refuses a directory containing a generated map or hidden item', async () => {
    const { ws, write, actions } = setup();
    write('notes/course/_MOC.md', 'map');
    write('notes/course/.hidden', 'hidden');
    const result = await ws.trash({ relPath: 'notes/course' });
    expect(result).toMatchObject({ ok: false, code: 'locked' });
    if (!result.ok) expect(result.error).toContain('_MOC.md');
    expect(actions).toEqual([]);
  });

  it('locks _MOC.md as generated_moc against save, move, trash, reveal and create', async () => {
    const { ws, write, protection } = setup('distilled');
    write('notes/subj/course/_MOC.md', '# moc');
    expect(protection.inspectPathProtection('notes/subj/course/_MOC.md')).toMatchObject({
      locked: true,
      state: 'generated_moc'
    });
    const save = await ws.saveDocument({
      relPath: 'notes/subj/course/_MOC.md',
      body: 'hack',
      expectedSha256: sha256('# moc'),
      forceOverwrite: true
    });
    expect(save).toMatchObject({ ok: false, code: 'locked' });
    await expect(
      ws.move({ sourceRelPath: 'notes/subj/course/_MOC.md', targetParentRelPath: 'notes' })
    ).resolves.toMatchObject({ ok: false });
    await expect(ws.trash({ relPath: 'notes/subj/course/_MOC.md' })).resolves.toMatchObject({
      ok: false,
      code: 'locked'
    });
    await expect(ws.reveal({ relPath: 'notes/subj/course/_MOC.md' })).resolves.toMatchObject({
      ok: false
    });
    expect(fs.readFileSync(path.join(root, 'notes/subj/course/_MOC.md'), 'utf8')).toBe('# moc');
  });

  it('never locks corrupt intents and archives expired corrupt journals', () => {
    setup();
    const dir = path.join(root, 'drafts/publish-intents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 't.json');
    fs.writeFileSync(file, '{');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(file, old, old);
    const lock = new VaultPublishLock({
      draftsDir: path.join(root, 'drafts'),
      getTaskStatus: () => 'distilled'
    });
    expect(lock.inspectPathProtection('notes/other.md')).toEqual({ locked: false, state: 'none' });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.join(root, 'drafts/publish-intents-archive'))).toHaveLength(1);
    expect(lock.inspectPathProtection('notes/unrelated.md').locked).toBe(false);
  });

  it('never locks unknown or missing task states, while active writes still block', () => {
    const { write, abs } = setup();
    write('notes/a.md', 'verified note');
    const fresh = new Date().toISOString();
    const intent = () =>
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash: sha256('draft'),
        updatedAt: fresh
      });
    for (const status of ['mystery', null, undefined]) {
      write('drafts/publish-intents/t.json', intent());
      const unknown = new VaultPublishLock({
        draftsDir: abs('drafts'),
        getTaskStatus: () => status
      });
      expect(unknown.inspectPathProtection('notes/a.md').locked).toBe(false);
    }

    write('drafts/publish-intents/t.json', intent());
    const busy = new VaultPublishLock({
      draftsDir: abs('drafts'),
      getTaskStatus: () => 'failed',
      hasActiveRun: () => true
    });
    expect(busy.inspectPathProtection('notes/a.md')).toMatchObject({
      locked: true,
      state: 'active_intent',
      reason: '后台正在写入该笔记，请稍候片刻再操作'
    });
    expect(() =>
      busy.clearStalePublishLock(
        'notes/a.md',
        Buffer.from('verified note'),
        fileIdentity(abs('notes/a.md')),
        abs('notes/a.md')
      )
    ).toThrow(/后台正在写入/);
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(true);
  });

  it('allows editing and moving a user-modified note even with a stale proof/receipt intent', async () => {
    const { ws, write, abs } = setup();
    const original = 'original body';
    write('notes/a.md', original);
    const stat = fs.lstatSync(abs('notes/a.md'), { bigint: true });
    const draftHash = sha256('draft');
    write(
      'drafts/publish-intents/t.json',
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash,
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        proof: {
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
          birthtimeNs: stat.birthtimeNs.toString(),
          fileHash: sha256(original),
          tempName: '.studydesk-tmp-1234-abcdef123456'
        },
        receipt: {
          relPath: 'notes/a.md',
          fileHash: sha256(original),
          bodyHash: sha256(original),
          draftHash
        }
      })
    );
    const doc = await ws.readDocument('notes/a.md');
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;
    expect(doc.document.readOnly).toBe(false);
    expect(doc.document.protection.locked).toBe(false);
    const save = await ws.saveDocument({
      relPath: 'notes/a.md',
      body: 'user edited',
      expectedSha256: doc.document.sha256
    });
    expect(save).toMatchObject({ ok: true });
    fs.mkdirSync(abs('notes/健身'), { recursive: true });
    const moved = await ws.move({
      sourceRelPath: 'notes/a.md',
      targetParentRelPath: 'notes/健身'
    });
    expect(moved).toMatchObject({ ok: true, targetRelPath: 'notes/健身/a.md' });
    expect(fs.readFileSync(abs('notes/健身/a.md'), 'utf8')).toBe('user edited');
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(false);
  });

  it('serializes explicit journal cleanup and aborts if the task becomes actively writing', () => {
    const { write, abs } = setup();
    write('notes/a.md', 'body');
    write(
      'drafts/publish-intents/t.json',
      JSON.stringify({
        version: 1,
        taskId: 't',
        relPath: 'notes/a.md',
        draftHash: sha256('draft'),
        updatedAt: new Date().toISOString()
      })
    );
    let status: string | null = 'failed';
    const withTaskLock = vi.fn(<T>(_taskId: string, fn: () => T): T => {
      status = 'preparing';
      return fn();
    });
    const lock = new VaultPublishLock({
      draftsDir: abs('drafts'),
      getTaskStatus: () => status,
      withTaskLock
    });
    expect(lock.inspectPathProtection('notes/a.md').locked).toBe(false);
    expect(() =>
      lock.clearStalePublishLock(
        'notes/a.md',
        Buffer.from('body'),
        fileIdentity(abs('notes/a.md')),
        abs('notes/a.md')
      )
    ).toThrow(/后台正在写入/);
    expect(withTaskLock).toHaveBeenCalledWith('t', expect.any(Function));
    expect(fs.existsSync(abs('drafts/publish-intents/t.json'))).toBe(true);
  });
});

describe('vault move subtree isolation and pending-path alias reservation', () => {
  it('blocks directory moves into an active publish subtree and allows unrelated siblings', async () => {
    const { ws, write, writeIntent, abs } = setup({
      hasActiveRun: (taskId) => taskId === 'publish-task'
    });
    fs.mkdirSync(abs('notes/c'), { recursive: true });
    writeIntent('subtree.json', 'publish-task', 'notes/c/new/a.md');
    write('notes/src/a.md', 'payload');

    const blockedPre = await ws.preflightMove({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/c',
      newName: 'new'
    });
    expect(blockedPre).toMatchObject({ ok: true, allowed: false, isDirectory: true });
    if (blockedPre.ok) expect(blockedPre.blockers.join(' ')).toMatch(/后台正在写入|冲突/);
    const blockedMove = await ws.move({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/c',
      newName: 'new',
      opId: 'subtree-block'
    });
    expect(blockedMove).toMatchObject({ ok: false });
    expect(fs.existsSync(abs('notes/c/new'))).toBe(false);
    expect(fs.readFileSync(abs('notes/src/a.md'), 'utf8')).toBe('payload');

    const aliasPre = await ws.preflightMove({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/c',
      newName: 'NEW'
    });
    expect(aliasPre).toMatchObject({ ok: true, allowed: false });

    const allowedPre = await ws.preflightMove({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/c',
      newName: 'other'
    });
    expect(allowedPre).toMatchObject({ ok: true, allowed: true });
    await expect(
      ws.move({
        sourceRelPath: 'notes/src',
        targetParentRelPath: 'notes/c',
        newName: 'other',
        opId: 'subtree-ok'
      })
    ).resolves.toMatchObject({ ok: true, targetRelPath: 'notes/c/other' });
    expect(fs.readFileSync(abs('notes/c/other/a.md'), 'utf8')).toBe('payload');
  });

  it('keeps create/save-copy policy exact while pending paths reserve case and Unicode aliases', async () => {
    const { ws, writeIntent, abs } = setup({ hasActiveRun: () => true });
    fs.mkdirSync(abs('notes/c'), { recursive: true });
    writeIntent('new.json', 'publish-new', 'notes/c/new/a.md');
    // Creating the parent folder or a sibling copy is not blocked by an intent deeper inside.
    await expect(ws.createFolder({ parentRelPath: 'notes/c', name: 'new' })).resolves.toMatchObject(
      { ok: true }
    );
    await expect(
      ws.createNote({ parentRelPath: 'notes/c/new', name: 'a-copy', initialBody: 'copy' })
    ).resolves.toMatchObject({ ok: true });
    // Creating the exact reserved file is still refused.
    await expect(ws.createNote({ parentRelPath: 'notes/c/new', name: 'a' })).resolves.toMatchObject(
      { ok: false }
    );

    writeIntent('topic.json', 'publish-topic', 'notes/c/Topic.md');
    writeIntent('unicode.json', 'publish-unicode', 'notes/c/Café.md');
    await expect(ws.createNote({ parentRelPath: 'notes/c', name: 'topic' })).resolves.toMatchObject(
      { ok: false }
    );
    await expect(
      ws.createFolder({ parentRelPath: 'notes/c', name: 'TOPIC.md' })
    ).resolves.toMatchObject({ ok: false });
    await expect(
      ws.createNote({ parentRelPath: 'notes/c', name: 'Cafe\u0301' })
    ).resolves.toMatchObject({ ok: false });
    // Unrelated names remain creatable.
    await expect(
      ws.createNote({ parentRelPath: 'notes/c', name: 'unrelated' })
    ).resolves.toMatchObject({ ok: true });
  });
});

describe('vault CAS save and exclusive creation', () => {
  it('checks CAS and performs no write for unchanged content', async () => {
    const { ws } = setup();
    const file = path.join(root, 'notes/n.md');
    fs.writeFileSync(file, 'abc');
    const read = await ws.readDocument('notes/n.md');
    if (!read.ok) throw new Error(read.error);
    const before = fs.statSync(file).mtimeMs;
    expect(
      await ws.saveDocument({
        relPath: 'notes/n.md',
        body: 'abc',
        expectedSha256: read.document.sha256
      })
    ).toMatchObject({ ok: true, unchanged: true });
    expect(fs.statSync(file).mtimeMs).toBe(before);
    fs.writeFileSync(file, 'outside');
    expect(
      await ws.saveDocument({
        relPath: 'notes/n.md',
        body: 'edit',
        expectedSha256: read.document.sha256,
        forceOverwrite: true
      })
    ).toMatchObject({
      ok: false,
      code: 'conflict',
      diskBody: 'outside',
      diskSha256: sha256('outside')
    });
    // Stale forceOverwrite must never overwrite disk.
    expect(fs.readFileSync(file, 'utf8')).toBe('outside');
  });

  it('allows forceOverwrite only when expectedSha256 matches current diskSha256 and preserves frontmatter via codec', async () => {
    const fmCodec = {
      splitDocument: (b: Buffer) => ({
        body: b.toString('utf8').replace(/^---\n[\s\S]*?\n---\n/, ''),
        frontmatterRaw: '---\na: 1\n---',
        hasFrontmatter: true,
        properties: [],
        eol: '\n' as const,
        hasBom: false
      }),
      reassembleDocument: (orig: Buffer, body: string) => {
        const s = orig.toString('utf8');
        const m = /^(---\n[\s\S]*?\n---\n)/.exec(s);
        return Buffer.from((m?.[1] ?? '') + body);
      },
      hasProtectedSystemBinding: () => false
    };
    const s = setup();
    const ws = new VaultWorkspace({
      getVaultRoot: () => root,
      draftsDir: path.join(root, 'drafts'),
      codec: fmCodec,
      protection: s.protection,
      assetMigrator: migrator,
      relPathMigration: { migrateRelPath: () => ({ ok: true }) },
      systemActions: { trashItem: async () => {}, revealInFileManager: async () => {} }
    });
    const file = path.join(root, 'notes/fm.md');
    fs.writeFileSync(file, '---\na: 1\n---\nold');
    const oldSha = sha256('---\na: 1\n---\nold');
    // External edit changes disk; stale forceOverwrite with old hash must fail.
    fs.writeFileSync(file, '---\na: 1\n---\nconcurrent');
    expect(
      await ws.saveDocument({
        relPath: 'notes/fm.md',
        body: 'new',
        expectedSha256: oldSha,
        forceOverwrite: true
      })
    ).toMatchObject({ ok: false, code: 'conflict', diskBody: 'concurrent' });
    const diskSha = sha256('---\na: 1\n---\nconcurrent');
    const ok = await ws.saveDocument({
      relPath: 'notes/fm.md',
      body: 'new',
      expectedSha256: diskSha,
      forceOverwrite: true
    });
    expect(ok).toMatchObject({ ok: true, unchanged: false });
    expect(fs.readFileSync(file, 'utf8')).toBe('---\na: 1\n---\nnew');
  });

  it('creates files and folders exclusively without overwriting existing ones', async () => {
    const { ws, write, abs } = setup();
    write('notes/existing.md', 'keep me');
    const dupNote = await ws.createNote({ parentRelPath: 'notes', name: 'existing' });
    expect(dupNote).toMatchObject({ ok: false, code: 'conflict' });
    const dupNoteExplicit = await ws.createNote({ parentRelPath: 'notes', name: 'existing.md' });
    expect(dupNoteExplicit).toMatchObject({ ok: false, code: 'conflict' });
    expect(fs.readFileSync(abs('notes/existing.md'), 'utf8')).toBe('keep me');

    await expect(
      ws.createFolder({ parentRelPath: 'notes', name: 'folder' })
    ).resolves.toMatchObject({
      ok: true,
      relPath: 'notes/folder'
    });
    await expect(
      ws.createFolder({ parentRelPath: 'notes', name: 'folder' })
    ).resolves.toMatchObject({
      ok: false,
      code: 'conflict'
    });

    // Case-only collision on case-insensitive APFS or Linux precheck.
    expect(await ws.createNote({ parentRelPath: 'notes', name: 'EXISTING' })).toMatchObject({
      ok: false,
      code: 'conflict'
    });
    expect(await ws.createFolder({ parentRelPath: 'notes', name: 'FOLDER' })).toMatchObject({
      ok: false,
      code: 'conflict'
    });

    for (const bad of ['../escape', '.hidden', 'assets/x', 'a/b.md', 'a\\b.md']) {
      const r = await ws.createNote({ parentRelPath: 'notes', name: bad });
      expect(r.ok).toBe(false);
    }
    expect((await ws.createFolder({ parentRelPath: 'notes', name: 'assets' })).ok).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(root), 'escape.md'))).toBe(false);
  });
});

describe('single file safe move', () => {
  it('moves a clean note exclusively and blocks occupied targets', async () => {
    const { ws } = setup();
    fs.mkdirSync(path.join(root, 'notes/a'));
    fs.mkdirSync(path.join(root, 'notes/b'));
    fs.writeFileSync(path.join(root, 'notes/a/n.md'), 'content');
    const moved = await ws.move({
      sourceRelPath: 'notes/a/n.md',
      targetParentRelPath: 'notes/b',
      opId: 'move1'
    });
    expect(moved).toMatchObject({ ok: true, targetRelPath: 'notes/b/n.md' });
    expect(fs.readFileSync(path.join(root, 'notes/b/n.md'), 'utf8')).toBe('content');
    expect(fs.existsSync(path.join(root, 'notes/a/n.md'))).toBe(false);
    fs.writeFileSync(path.join(root, 'notes/a/n.md'), 'other');
    expect(
      await ws.move({ sourceRelPath: 'notes/a/n.md', targetParentRelPath: 'notes/b' })
    ).toMatchObject({ ok: false, code: 'unsafe_move' });
    expect(fs.readFileSync(path.join(root, 'notes/b/n.md'), 'utf8')).toBe('content');
  });

  it('blocks unsafe file moves: cross-boundary, symlink, hidden, active intent, _MOC, self, bad asset plan', async () => {
    const { ws, write, writeIntent, abs } = setup({
      hasActiveRun: (taskId) => taskId === 't-lock'
    });
    write('notes/a/n.md', 'note-a');
    write('notes/a/_MOC.md', 'moc');
    write('notes/a/.hidden.md', 'hidden');
    write('notes/subj.md', 'outside');
    fs.mkdirSync(abs('notes/target'), { recursive: true });
    write('notes/target/n.md', 'occupied');
    writeIntent('lock.json', 't-lock', 'notes/a/locked.md');
    write('notes/a/locked.md', 'locked');

    expect(
      await ws.move({ sourceRelPath: 'notes/a/n.md', targetParentRelPath: 'notes/target' })
    ).toMatchObject({ ok: false, code: 'unsafe_move' });
    expect(
      await ws.move({ sourceRelPath: 'notes/a/n.md', targetParentRelPath: 'inbox' })
    ).toMatchObject({ ok: false, code: 'unsafe_move' });
    expect(
      await ws.move({ sourceRelPath: 'notes/a/n.md', targetParentRelPath: 'notes/a' })
    ).toMatchObject({ ok: false, code: 'unsafe_move' });
    expect(
      await ws.move({ sourceRelPath: 'notes/a/locked.md', targetParentRelPath: 'notes/target' })
    ).toMatchObject({ ok: false });

    // Symlink escape.
    fs.symlinkSync(os.tmpdir(), abs('notes/sym'));
    expect(
      await ws.move({ sourceRelPath: 'notes/sym/x.md', targetParentRelPath: 'notes/target' })
    ).toMatchObject({ ok: false });

    // Reserved / assets path.
    expect(
      await ws.move({ sourceRelPath: 'notes/a/assets/x.md', targetParentRelPath: 'notes/target' })
    ).toMatchObject({ ok: false });
    expect(fs.readFileSync(abs('notes/a/n.md'), 'utf8')).toBe('note-a');
  });

  it('rolls back a single-file move completely when relPathMigration fails', async () => {
    const { ws, write, abs } = setup({
      relPathMigration: {
        migrateRelPath: () => ({ ok: false, error: 'db constraint failed' }),
        hasAppliedOp: () => false
      }
    });
    write('notes/a/n.md', 'body');
    fs.mkdirSync(abs('notes/b'), { recursive: true });
    const res = await ws.move({
      sourceRelPath: 'notes/a/n.md',
      targetParentRelPath: 'notes/b',
      opId: 'rollback1'
    });
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(abs('notes/a/n.md'), 'utf8')).toBe('body');
    expect(fs.existsSync(abs('notes/b/n.md'))).toBe(false);
    expect(fs.readdirSync(abs('drafts/vault-move-journals'))).toEqual([]);
  });
});

describe('directory exclusive mkdir + linkSync move', () => {
  it('moves nested non-empty directories by exclusive linkSync and removes old tree', async () => {
    const { ws, write, abs, relCalls } = setup();
    write('notes/subj/course/ch1/a.md', 'alpha');
    write('notes/subj/course/ch1/deep/b.md', 'beta');
    write('notes/subj/course/ch2/c.md', 'gamma');
    write('notes/subj/course/assets/pic.bin', Buffer.from('img'));
    fs.mkdirSync(abs('notes/dest'), { recursive: true });
    const inoBefore = fs.lstatSync(abs('notes/subj/course/ch1/deep/b.md')).ino;

    const pre = await ws.preflightMove({
      sourceRelPath: 'notes/subj/course',
      targetParentRelPath: 'notes/dest'
    });
    expect(pre).toMatchObject({ ok: true, allowed: true, isDirectory: true });

    const res = await ws.move({
      sourceRelPath: 'notes/subj/course',
      targetParentRelPath: 'notes/dest',
      opId: 'dirmove1'
    });
    expect(res).toMatchObject({ ok: true, isDirectory: true, targetRelPath: 'notes/dest/course' });
    expect(relCalls).toEqual([
      expect.objectContaining({
        oldRelPath: 'notes/subj/course',
        newRelPath: 'notes/dest/course',
        isDirectory: true,
        opId: 'dirmove1'
      })
    ]);
    expect(fs.readFileSync(abs('notes/dest/course/ch1/a.md'), 'utf8')).toBe('alpha');
    expect(fs.readFileSync(abs('notes/dest/course/ch1/deep/b.md'), 'utf8')).toBe('beta');
    expect(fs.lstatSync(abs('notes/dest/course/ch1/deep/b.md')).ino).toBe(inoBefore);
    expect(fs.existsSync(abs('notes/subj/course'))).toBe(false);
    expect(fs.readdirSync(abs('drafts/vault-move-journals'))).toEqual([]);
  });

  it('never overwrites an existing target directory or file (mkdirSync EEXIST conflict)', async () => {
    const { ws, write, abs } = setup();
    write('notes/src/a.md', 'source-a');
    write('notes/dst/src/a.md', 'dest-a');
    write('notes/srcfile/a.md', 'srcf');
    write('notes/dstfile', 'regular file at target');

    const resDir = await ws.move({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/dst',
      opId: 'dirmove-conflict'
    });
    expect(resDir).toMatchObject({ ok: false, code: 'conflict' });
    expect(fs.readFileSync(abs('notes/src/a.md'), 'utf8')).toBe('source-a');
    expect(fs.readFileSync(abs('notes/dst/src/a.md'), 'utf8')).toBe('dest-a');

    const resFileTarget = await ws.move({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes',
      newName: 'dstfile',
      opId: 'dirmove-conflict-file'
    });
    expect(resFileTarget).toMatchObject({ ok: false, code: 'conflict' });
    expect(fs.readFileSync(abs('notes/dstfile'), 'utf8')).toBe('regular file at target');
  });

  it('rolls back DB failure and preserves source directory 100% intact', async () => {
    const { ws, write, abs } = setup({
      relPathMigration: {
        migrateRelPath: () => ({ ok: false, error: 'flashcard parse ID collision' }),
        hasAppliedOp: () => false
      }
    });
    write('notes/src/sub/a.md', 'A');
    write('notes/src/sub/b.md', 'B');
    write('notes/src/c.md', 'C');
    fs.mkdirSync(abs('notes/parent'));

    const beforeSnapshot = snapshotTree(abs('notes/src'));
    const res = await ws.move({
      sourceRelPath: 'notes/src',
      targetParentRelPath: 'notes/parent',
      newName: 'renamed',
      opId: 'dirmove-dbfail'
    });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(abs('notes/parent/renamed'))).toBe(false);
    expect(snapshotTree(abs('notes/src'))).toEqual(beforeSnapshot);
    expect(fs.readdirSync(abs('drafts/vault-move-journals'))).toEqual([]);
  });

  it('rolls back pre-commit failures without damaging source (linkSync fault / hidden file / symlink / cross boundary / self)', async () => {
    const linkSpy = vi.spyOn(fs, 'linkSync');
    try {
      linkSpy.mockImplementation((src, dst) => {
        if (String(dst).endsWith('b.md'))
          throw Object.assign(new Error('EXDEV simulated'), { code: 'EXDEV' });
        return Reflect.apply(fs.linkSync, fs, [src, dst]) as void;
      });
      const { ws, write, abs } = setup();
      write('notes/src/a.md', 'A');
      write('notes/src/b.md', 'B');
      const res = await ws.move({
        sourceRelPath: 'notes/src',
        targetParentRelPath: 'notes',
        newName: 'dst',
        opId: 'dirmove-exdev'
      });
      expect(res.ok).toBe(false);
      expect(fs.existsSync(abs('notes/dst'))).toBe(false);
      expect(fs.readFileSync(abs('notes/src/a.md'), 'utf8')).toBe('A');
      expect(fs.readFileSync(abs('notes/src/b.md'), 'utf8')).toBe('B');
      expect(fs.readdirSync(abs('drafts/vault-move-journals'))).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }

    const s2 = setup();
    s2.write('notes/hid/.secret', 'hidden');
    s2.write('notes/symdir/a.md', 'a');
    fs.symlinkSync(s2.abs('notes/symdir/a.md'), s2.abs('notes/symdir/link.md'));
    s2.write('notes/hasMoc/_MOC.md', 'moc');

    expect(
      await s2.ws.preflightMove({ sourceRelPath: 'notes/hid', targetParentRelPath: 'notes' })
    ).toMatchObject({ allowed: false });
    expect(
      await s2.ws.preflightMove({ sourceRelPath: 'notes/symdir', targetParentRelPath: 'notes' })
    ).toMatchObject({ allowed: false });
    expect(
      await s2.ws.preflightMove({ sourceRelPath: 'notes/hasMoc', targetParentRelPath: 'notes' })
    ).toMatchObject({ allowed: false });

    // Move dir into its own descendant.
    s2.write('notes/parent/child/a.md', 'a');
    const intoSelf = await s2.ws.preflightMove({
      sourceRelPath: 'notes/parent',
      targetParentRelPath: 'notes/parent/child'
    });
    expect(intoSelf).toMatchObject({ ok: true, allowed: false });
    expect((intoSelf as { blockers: string[] }).blockers.join(' ')).toContain(
      '不能移动到自身或后代'
    );

    // Cross notes <-> vault_outside boundary.
    s2.write('outside-top/a.md', 'out');
    const cross = await s2.ws.preflightMove({
      sourceRelPath: 'outside-top',
      targetParentRelPath: 'notes'
    });
    expect(cross).toMatchObject({ ok: true, allowed: false });
    expect((cross as { blockers: string[] }).blockers.join(' ')).toContain('受管笔记边界');

    // Active publish-intent lock inside directory subtree blocks moving ancestor.
    s2.write('notes/publocked/inner/note.md', 'n');
    s2.writeIntent('p.json', 'task-pub', 'notes/publocked/inner/note.md');
    const pubPre = await s2.ws.preflightMove({
      sourceRelPath: 'notes/publocked',
      targetParentRelPath: 'notes'
    });
    expect(pubPre).toMatchObject({ ok: true, allowed: false });
  });

  it('refuses case-only alias conflicts in source subtree and target parent', async () => {
    const { ws, write, abs } = setup();
    write('notes/caseDir/Readme.md', 'one');
    // Mock readdirSync for this subtree to simulate a case-sensitive directory seen over a sync mount
    // (or two entries whose case-folded forms collide).
    const realReaddir = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((
      dir: fs.PathLike,
      opts?: unknown
    ) => {
      if (
        path.basename(String(dir)) === 'caseDir' &&
        (opts === undefined || (opts as { withFileTypes?: boolean })?.withFileTypes !== true)
      )
        return ['Readme.md', 'readme.md'];
      return Reflect.apply(realReaddir, fs, [dir, opts]) as ReturnType<typeof fs.readdirSync>;
    }) as typeof fs.readdirSync);
    try {
      const pre = await ws.preflightMove({
        sourceRelPath: 'notes/caseDir',
        targetParentRelPath: 'notes',
        newName: 'caseNew'
      });
      expect(pre.ok && pre.allowed).toBe(false);
      expect(pre.ok && pre.blockers.join(' ')).toContain('大小写别名冲突');
      expect(fs.existsSync(abs('notes/caseNew'))).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // Target name collides case-insensitively with an existing sibling directory.
    write('notes/ExistingTarget/x.md', 'x');
    write('notes/FolderX/Existing.md', 'x');
    const preTarget = await ws.preflightMove({
      sourceRelPath: 'notes/caseDir/Readme.md',
      targetParentRelPath: 'notes/FolderX',
      newName: 'existing.md'
    });
    expect(preTarget.ok && preTarget.allowed).toBe(false);
  });

  it('returns conflict and leaves raced target intact when target appears between preflight and mkdirSync', async () => {
    const { ws, write, abs } = setup();
    write('notes/race-src/a.md', 'source-a');
    const origMkdir = fs.mkdirSync.bind(fs);
    let raced = false;
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((
      dir: fs.PathLike,
      opts?: fs.MakeDirectoryOptions
    ) => {
      const p = String(dir);
      if (!raced && path.basename(p) === 'race-dst' && path.basename(path.dirname(p)) === 'notes') {
        raced = true;
        // Another writer wins target creation with non-empty content before our exclusive mkdirSync.
        origMkdir(p, { recursive: true });
        fs.writeFileSync(path.join(p, 'other.txt'), 'foreign');
      }
      return origMkdir(dir, opts as fs.MakeDirectoryOptions);
    }) as typeof fs.mkdirSync);
    try {
      const res = await ws.move({
        sourceRelPath: 'notes/race-src',
        targetParentRelPath: 'notes',
        newName: 'race-dst',
        opId: 'race-mkdir-eexist'
      });
      expect(res).toMatchObject({ ok: false, code: 'conflict' });
      expect(fs.readFileSync(abs('notes/race-dst/other.txt'), 'utf8')).toBe('foreign');
      expect(fs.readFileSync(abs('notes/race-src/a.md'), 'utf8')).toBe('source-a');
      expect(fs.readdirSync(abs('drafts/vault-move-journals'))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('move-journal crash recovery', () => {
  type SimulatedCrash = {
    ws: VaultWorkspace;
    journalPath: string;
    sourceRelPath: string;
    targetRelPath: string;
  };

  function simulateCrashMove(
    opId: string,
    stage: 'after-root' | 'after-links',
    moveRelPort?: Partial<VaultRelPathMigrationPort>
  ): SimulatedCrash {
    const s = setup();
    fs.rmSync(path.join(root, 'drafts/vault-move-journals'), { recursive: true, force: true });
    const sourceRelPath = `notes/crash-src-${opId}`;
    const targetRelPath = `notes/crash-dst-${opId}`;
    s.write(`${sourceRelPath}/sub/a.md`, 'crash-A');
    s.write(`${sourceRelPath}/sub/b.md`, 'crash-B');
    const journalPath = path.join(root, 'drafts/vault-move-journals', `${opId}.json`);

    // Run VaultWorkspace.move in a child process and SIGKILL it at the exact filesystem stage.
    // SIGKILL cannot be caught by try/catch/finally in the worker, leaving a genuine crash residue.
    const childSrc = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { VaultWorkspace } from ${JSON.stringify(path.resolve('src/entities/notes/vaultWorkspace.ts'))};
      const root = ${JSON.stringify(root)};
      const targetStage = ${JSON.stringify(stage)};
      const origLink = fs.linkSync.bind(fs);
      fs.linkSync = ((src, dst) => {
        origLink(src, dst);
        if (targetStage === 'after-links' && String(dst).endsWith('b.md')) {
          process.kill(process.pid, 'SIGKILL');
        }
      }) as typeof fs.linkSync;
      fs.mkdirSync = ((orig) => (dir, opts) => {
        const r = orig(dir, opts);
        if (targetStage === 'after-root' && path.basename(String(dir)).startsWith('crash-dst-')) {
          process.kill(process.pid, 'SIGKILL');
        }
        return r;
      })(fs.mkdirSync.bind(fs)) as typeof fs.mkdirSync;
      const ws = new VaultWorkspace({
        getVaultRoot: () => root,
        draftsDir: path.join(root, 'drafts'),
        codec: {
          splitDocument: (b: Buffer) => ({ body: b.toString(), frontmatterRaw: null, hasFrontmatter: false, properties: [], eol: '\\n' as const, hasBom: false }),
          reassembleDocument: (b: Buffer) => b,
          hasProtectedSystemBinding: () => false
        },
        protection: { inspectPathProtection: () => ({ locked: false }), inspectReservedTarget: () => ({ locked: false }) },
        assetMigrator: {
          planMarkdownAssetMigration: () => ({ replacements: [], assetsToCopy: [], warnings: [], blockers: [] }),
          applyOffsetReplacements: (s: string) => s,
          resolveMarkdownRelativeTarget: () => null
        },
        relPathMigration: { migrateRelPath: () => ({ ok: true }) },
        systemActions: { trashItem: async () => {}, revealInFileManager: async () => {} }
      });
      void ws.move({ sourceRelPath: ${JSON.stringify(sourceRelPath)}, targetParentRelPath: 'notes', newName: ${JSON.stringify(`crash-dst-${opId}`)}, opId: ${JSON.stringify(opId)} });
    `;
    const childDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-crash-worker-'));
    const childFile = path.join(childDir, 'worker.ts');
    const bundleFile = path.join(childDir, 'worker.cjs');
    fs.writeFileSync(childFile, childSrc);
    try {
      buildSync({
        entryPoints: [childFile],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        outfile: bundleFile,
        logLevel: 'silent'
      });
      let crashed = false;
      try {
        execFileSync(process.execPath, [bundleFile], { stdio: 'pipe', timeout: 10000 });
      } catch (e) {
        crashed = (e as { signal?: string }).signal === 'SIGKILL';
      }
      expect(crashed).toBe(true);
    } finally {
      fs.rmSync(childDir, { recursive: true, force: true });
    }

    expect(fs.existsSync(journalPath)).toBe(true);
    const ws = new VaultWorkspace({
      getVaultRoot: () => root,
      draftsDir: path.join(root, 'drafts'),
      codec,
      protection: s.protection,
      assetMigrator: migrator,
      relPathMigration: {
        migrateRelPath: () => ({ ok: true }),
        ...moveRelPort
      },
      systemActions: { trashItem: async () => {}, revealInFileManager: async () => {} }
    });
    return { ws, journalPath, sourceRelPath, targetRelPath };
  }

  it('recoverPendingMoveJournals rolls forward when hasAppliedOp(opId) is true', async () => {
    const ctx = simulateCrashMove('crash-rollforward', 'after-links', {
      hasAppliedOp: (id) => id === 'crash-rollforward'
    });
    expect(fs.existsSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, ctx.targetRelPath, 'sub/a.md'))).toBe(true);

    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res).toMatchObject({ status: 'ok', recovered: 1, rolledBack: 0, partial: [] });
    expect(fs.existsSync(path.join(root, ctx.sourceRelPath))).toBe(false);
    expect(fs.readFileSync(path.join(root, ctx.targetRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.readFileSync(path.join(root, ctx.targetRelPath, 'sub/b.md'), 'utf8')).toBe('crash-B');
    expect(fs.existsSync(ctx.journalPath)).toBe(false);
  });

  it('keeps the source and journal when a committed destination disappears or is replaced', async () => {
    const ctx = simulateCrashMove('lost-target', 'after-links', { hasAppliedOp: () => true });
    const target = path.join(root, ctx.targetRelPath, 'sub/a.md');
    fs.unlinkSync(target);
    fs.writeFileSync(target, 'replacement');
    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res.status).toBe('partial');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/b.md'), 'utf8')).toBe('crash-B');
    expect(fs.readFileSync(target, 'utf8')).toBe('replacement');
    expect(fs.existsSync(ctx.journalPath)).toBe(true);
  });

  it('keeps the destination and journal when the rollback source disappears', async () => {
    const ctx = simulateCrashMove('lost-source', 'after-links', { hasAppliedOp: () => false });
    fs.unlinkSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'));
    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res.status).toBe('partial');
    expect(fs.readFileSync(path.join(root, ctx.targetRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.existsSync(ctx.journalPath)).toBe(true);
  });

  it('retains the intact source when a committed target is removed', async () => {
    const ctx = simulateCrashMove('removed-target', 'after-links', { hasAppliedOp: () => true });
    fs.rmSync(path.join(root, ctx.targetRelPath), { recursive: true });
    expect((await ctx.ws.recoverPendingMoveJournals()).status).toBe('partial');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/b.md'), 'utf8')).toBe('crash-B');
    expect(fs.existsSync(ctx.journalPath)).toBe(true);
  });

  it('recovers a committed empty directory journal', async () => {
    const { ws, abs, write } = setup({ relPathMigration: { hasAppliedOp: () => true } });
    fs.mkdirSync(abs('notes/empty-source'));
    fs.mkdirSync(abs('notes/empty-target'));
    write(
      'drafts/vault-move-journals/empty.json',
      JSON.stringify({
        version: 1,
        opId: 'empty',
        sourceRelPath: 'notes/empty-source',
        targetRelPath: 'notes/empty-target',
        isDirectory: true,
        sourceSha256: sha256('[]'),
        files: [],
        directories: ['notes/empty-target'],
        createdDirectories: ['notes/empty-target'],
        createdFiles: [],
        assets: [],
        state: 'committed'
      })
    );
    expect(await ws.recoverPendingMoveJournals()).toMatchObject({ status: 'ok', recovered: 1 });
    expect(fs.existsSync(abs('notes/empty-source'))).toBe(false);
    expect(fs.existsSync(abs('notes/empty-target'))).toBe(true);
  });

  it('recoverPendingMoveJournals rolls back when hasAppliedOp(opId) is false keeping source intact', async () => {
    const ctx = simulateCrashMove('crash-rollback', 'after-links', {
      hasAppliedOp: (id) => id !== 'crash-rollback'
    });
    // Simulate crash right after some links happened but before all links finished:
    // The real move completed all links and failed at migrateRelPath; rollback cleans target.
    expect(fs.existsSync(path.join(root, ctx.targetRelPath, 'sub/a.md'))).toBe(true);
    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res).toMatchObject({ status: 'ok', recovered: 0, rolledBack: 1, partial: [] });
    expect(fs.existsSync(path.join(root, ctx.targetRelPath))).toBe(false);
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/b.md'), 'utf8')).toBe('crash-B');
    expect(fs.existsSync(ctx.journalPath)).toBe(false);
  });

  it('recoverPendingMoveJournals conservatively keeps both copies and returns partial when hasAppliedOp is missing or uncertain', async () => {
    const missingPort = simulateCrashMove('crash-unknown', 'after-links');
    const res1 = await missingPort.ws.recoverPendingMoveJournals();
    expect(res1.status).toBe('partial');
    expect(res1.partial).toHaveLength(1);
    expect(fs.existsSync(path.join(root, missingPort.sourceRelPath, 'sub/a.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, missingPort.targetRelPath, 'sub/a.md'))).toBe(true);
    expect(fs.existsSync(missingPort.journalPath)).toBe(true);

    const throwingPort = simulateCrashMove('crash-throwing-hasapplied', 'after-links', {
      hasAppliedOp: () => {
        throw new Error('db busy');
      }
    });
    const res2 = await throwingPort.ws.recoverPendingMoveJournals();
    expect(res2.status).toBe('partial');
    expect(fs.existsSync(path.join(root, throwingPort.sourceRelPath, 'sub/a.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, throwingPort.targetRelPath, 'sub/a.md'))).toBe(true);
  });

  it('recoverPendingMoveJournals rolls back a crash right after exclusive mkdirSync with zero linked files', () => {
    const ctx = simulateCrashMove('crash-after-root', 'after-root', { hasAppliedOp: () => false });
    const journal = JSON.parse(fs.readFileSync(ctx.journalPath, 'utf8'));
    expect(journal.directories).toContain(ctx.targetRelPath);
    expect(journal.createdFiles).toEqual([]);
    expect(fs.existsSync(path.join(root, ctx.targetRelPath))).toBe(true);
    // No file linked yet: root target dir is empty and unreferenced in DB -> safe rollback.
    return ctx.ws.recoverPendingMoveJournals().then((res) => {
      expect(res).toMatchObject({ status: 'ok', rolledBack: 1, recovered: 0 });
      expect(fs.existsSync(path.join(root, ctx.targetRelPath))).toBe(false);
      expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe(
        'crash-A'
      );
    });
  });

  it('rollback during recovery never deletes modified or unrelated files at target paths', async () => {
    const ctx = simulateCrashMove('crash-modified', 'after-links', {
      hasAppliedOp: () => false
    });
    // Modify one target file after crash -> recovery must not delete it and must report partial.
    fs.writeFileSync(path.join(root, ctx.targetRelPath, 'sub/a.md.tmp'), 'modified by user');
    fs.renameSync(
      path.join(root, ctx.targetRelPath, 'sub/a.md.tmp'),
      path.join(root, ctx.targetRelPath, 'sub/a.md')
    );
    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res.status).toBe('partial');
    expect(fs.readFileSync(path.join(root, ctx.targetRelPath, 'sub/a.md'), 'utf8')).toBe(
      'modified by user'
    );
    // Unmodified target file was cleaned.
    expect(fs.existsSync(path.join(root, ctx.targetRelPath, 'sub/b.md'))).toBe(false);
    // Source intact.
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
  });

  it('rolls back only linked subset when crash happens mid-link (after a.md, before b.md)', async () => {
    const ctx = simulateCrashMove('crash-mid-link', 'after-links', {
      hasAppliedOp: () => false
    });
    // Simulate crash before b.md got linked (journal written after a.md link already has createdFiles=[a]).
    const journal = JSON.parse(fs.readFileSync(ctx.journalPath, 'utf8')) as {
      createdFiles: string[];
    };
    fs.unlinkSync(path.join(root, ctx.targetRelPath, 'sub/b.md'));
    journal.createdFiles = [path.posix.join(ctx.targetRelPath, 'sub/a.md')];
    fs.writeFileSync(ctx.journalPath, JSON.stringify(journal));

    const res = await ctx.ws.recoverPendingMoveJournals();
    expect(res).toMatchObject({ status: 'ok', rolledBack: 1 });
    expect(fs.existsSync(path.join(root, ctx.targetRelPath))).toBe(false);
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/a.md'), 'utf8')).toBe('crash-A');
    expect(fs.readFileSync(path.join(root, ctx.sourceRelPath, 'sub/b.md'), 'utf8')).toBe('crash-B');
    expect(fs.existsSync(ctx.journalPath)).toBe(false);
  });

  it('keeps corrupt move journals untouched and reports partial without throwing', async () => {
    const { ws, abs } = setup();
    const dir = abs('drafts/vault-move-journals');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'corrupt.json'), '{broken json');
    fs.writeFileSync(
      path.join(dir, 'wrong-op.json'),
      JSON.stringify({
        version: 1,
        opId: 'mismatch',
        sourceRelPath: 'notes/a',
        targetRelPath: 'notes/b',
        isDirectory: true
      })
    );
    const res = await ws.recoverPendingMoveJournals();
    expect(res.status).toBe('partial');
    expect(res.partial).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, 'corrupt.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'wrong-op.json'))).toBe(true);
  });

  it('move() handles thrown migrateRelPath via hasAppliedOp: true (commit), false (rollback), undefined (partial)', async () => {
    // Case 1: port committed then threw, hasAppliedOp=true -> completes as success.
    let applied = false;
    const s1 = setup({
      relPathMigration: {
        migrateRelPath: () => {
          applied = true;
          throw new Error('connection reset after commit');
        },
        hasAppliedOp: () => applied
      }
    });
    s1.write('notes/s1/a.md', 'A1');
    const r1 = await s1.ws.move({
      sourceRelPath: 'notes/s1',
      targetParentRelPath: 'notes',
      newName: 's1-moved',
      opId: 'throw-applied-true'
    });
    expect(r1).toMatchObject({ ok: true, targetRelPath: 'notes/s1-moved' });
    expect(s1.abs('notes/s1')).toBeTruthy();
    expect(fs.existsSync(s1.abs('notes/s1'))).toBe(false);
    expect(fs.readFileSync(s1.abs('notes/s1-moved/a.md'), 'utf8')).toBe('A1');

    // Case 2: port threw before commit, hasAppliedOp=false -> clean rollback of new target only.
    const s2 = setup({
      relPathMigration: {
        migrateRelPath: () => {
          throw new Error('SQLITE_BUSY');
        },
        hasAppliedOp: () => false
      }
    });
    s2.write('notes/s2/a.md', 'A2');
    const r2 = await s2.ws.move({
      sourceRelPath: 'notes/s2',
      targetParentRelPath: 'notes',
      newName: 's2-moved',
      opId: 'throw-applied-false'
    });
    expect(r2.ok).toBe(false);
    expect(fs.existsSync(s2.abs('notes/s2-moved'))).toBe(false);
    expect(fs.readFileSync(s2.abs('notes/s2/a.md'), 'utf8')).toBe('A2');
    expect(fs.readdirSync(s2.abs('drafts/vault-move-journals'))).toEqual([]);

    // Case 3: port threw, hasAppliedOp unavailable -> partial, both kept, journal retained.
    const s3 = setup({
      relPathMigration: {
        migrateRelPath: () => {
          throw new Error('connection timeout unknown outcome');
        }
      }
    });
    s3.write('notes/s3/a.md', 'A3');
    const r3 = await s3.ws.move({
      sourceRelPath: 'notes/s3',
      targetParentRelPath: 'notes',
      newName: 's3-moved',
      opId: 'throw-applied-unknown'
    });
    expect(r3.code ?? '').toBe('partial');
    expect(r3.ok).toBe(false);
    expect(fs.readFileSync(s3.abs('notes/s3/a.md'), 'utf8')).toBe('A3');
    expect(fs.readFileSync(s3.abs('notes/s3-moved/a.md'), 'utf8')).toBe('A3');
    expect(fs.existsSync(s3.abs('drafts/vault-move-journals/throw-applied-unknown.json'))).toBe(
      true
    );
  });
});

describe('system actions and safety regressions', () => {
  it('injects fake VaultSystemActionsPort for reveal and trash (no real Finder or Trash)', async () => {
    const s = setup();
    s.write('notes/keep.md', 'keep');
    const revealSpy = vi.fn(async (p: string) => {
      s.actions.push(`reveal:${p}`);
    });
    const trashSpy = vi.fn(async (p: string) => {
      s.actions.push(`trash:${p}`);
      fs.rmSync(p, { force: true });
    });
    const ws = new VaultWorkspace({
      getVaultRoot: () => root,
      draftsDir: path.join(root, 'drafts'),
      codec,
      protection: s.protection,
      assetMigrator: migrator,
      relPathMigration: { migrateRelPath: () => ({ ok: true }) },
      systemActions: { revealInFileManager: revealSpy, trashItem: trashSpy }
    });

    const realRoot = fs.realpathSync(root);
    expect(await ws.reveal({ relPath: 'notes/keep.md' })).toEqual({ ok: true });
    expect(revealSpy).toHaveBeenCalledWith(path.join(realRoot, 'notes/keep.md'));
    expect(fs.existsSync(path.join(root, 'notes/keep.md'))).toBe(true);

    expect(await ws.trash({ relPath: 'notes/keep.md' })).toEqual({
      ok: true,
      relPath: 'notes/keep.md',
      trashed: true,
      isDirectory: false
    });
    expect(trashSpy).toHaveBeenCalledWith(path.join(realRoot, 'notes/keep.md'));
    expect(fs.existsSync(path.join(root, 'notes/keep.md'))).toBe(false);
    expect(revealSpy).toHaveBeenCalledTimes(1);
    expect(trashSpy).toHaveBeenCalledTimes(1);

    // Symlink escapes rejected for system actions too.
    fs.symlinkSync(os.tmpdir(), path.join(root, 'notes/escape'));
    expect((await ws.reveal({ relPath: 'notes/escape' })).ok).toBe(false);
    expect((await ws.trash({ relPath: 'notes/escape' })).ok).toBe(false);
    expect(revealSpy).toHaveBeenCalledTimes(1);
    expect(trashSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks further writes when a move journal needs recovery', async () => {
    const { ws } = setup();
    fs.writeFileSync(path.join(root, 'notes/n.md'), 'content');
    const result = await ws.readDocument('notes/n.md');
    if (!result.ok) throw new Error(result.error);
    fs.mkdirSync(path.join(root, 'drafts/vault-move-journals'), { recursive: true });
    fs.writeFileSync(path.join(root, 'drafts/vault-move-journals/pending.json'), '{}');
    expect(
      await ws.saveDocument({
        relPath: 'notes/n.md',
        body: 'changed',
        expectedSha256: result.document.sha256
      })
    ).toMatchObject({ ok: false, code: 'locked' });
  });

  it('rejects symlink components during legacy asset writes and protects concurrent exclusive writes', () => {
    const vault = new NotesVault(root);
    vault.init();
    fs.symlinkSync(os.tmpdir(), path.join(root, 'notes/subject'));
    expect(
      vault.writeNoteAsset({
        subject: 'subject',
        course: 'course',
        assetPath: 'x.png',
        buffer: Buffer.from('x')
      }).ok
    ).toBe(false);

    // Symlink at final asset path with overwrite:true must not overwrite outside target.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-asset-out-'));
    try {
      const victim = path.join(outsideDir, 'victim.png');
      fs.writeFileSync(victim, 'victim');
      const subject = path.join(root, 'notes', 'safe', 'course');
      fs.mkdirSync(path.join(subject, 'assets'), { recursive: true });
      fs.symlinkSync(victim, path.join(subject, 'assets', 'link.png'));
      const res = vault.writeNoteAsset({
        subject: 'safe',
        course: 'course',
        assetPath: 'link.png',
        buffer: Buffer.from('hacked'),
        overwrite: true
      });
      expect(res.ok).toBe(false);
      expect(fs.readFileSync(victim, 'utf8')).toBe('victim');

      // Non-overwrite path must never overwrite a raced file.
      const first = vault.writeNoteAsset({
        subject: 'safe',
        course: 'course',
        assetPath: 'ok.png',
        buffer: Buffer.from('first')
      });
      expect(first.ok).toBe(true);
      const second = vault.writeNoteAsset({
        subject: 'safe',
        course: 'course',
        assetPath: 'ok.png',
        buffer: Buffer.from('second')
      });
      expect(second.ok).toBe(false);
      expect(fs.readFileSync(path.join(root, first.path!), 'utf8')).toBe('first');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects untrusted IPC callers and malformed arguments, and emits moved event metadata', async () => {
    const { ws, protection } = setup();
    fs.writeFileSync(path.join(root, 'notes/a.md'), 'a');
    fs.mkdirSync(path.join(root, 'notes/d'));
    const handlers = new Map<
      string,
      (event: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => unknown
    >();
    const events: VaultChangedEvent[] = [];
    registerVaultWorkspaceIpc(
      {
        handle: (channel, handler) => {
          handlers.set(channel, handler);
        }
      },
      {
        getVaultRoot: () => root,
        workspace: ws,
        frontmatterCodec: codec,
        assetMigrator: migrator,
        protection,
        relPathMigration: { migrateRelPath: () => ({ ok: true }) },
        systemActions: { trashItem: async () => {}, revealInFileManager: async () => {} },
        isTrustedSender: (event) => event.sender === 'trusted' && event.senderFrame === 'main',
        onChanged: (event) => events.push(event)
      }
    );
    const handler = handlers.get('vault-workspace:read-document')!;
    expect(await handler({ sender: 'trusted', senderFrame: 'child' }, 'notes/x.md')).toMatchObject({
      ok: false,
      code: 'invalid_path'
    });
    expect(
      await handler({ sender: 'trusted', senderFrame: 'main' }, { relPath: 'notes/x.md' })
    ).toMatchObject({ ok: false, code: 'invalid_path' });

    const moveHandler = handlers.get(VAULT_WORKSPACE_IPC.Move)!;
    const moved = await moveHandler(
      { sender: 'trusted', senderFrame: 'main' },
      { sourceRelPath: 'notes/a.md', targetParentRelPath: 'notes/d', opId: 'ipc-move-1' }
    );
    expect(moved).toMatchObject({ ok: true });
    expect(events.at(-1)).toMatchObject({
      kind: 'moved',
      oldRelPath: 'notes/a.md',
      newRelPath: 'notes/d/a.md',
      isDirectory: false,
      opId: 'ipc-move-1'
    });

    // forceOverwrite validation type check at IPC boundary
    const saveHandler = handlers.get(VAULT_WORKSPACE_IPC.SaveDocument)!;
    expect(
      await saveHandler(
        { sender: 'trusted', senderFrame: 'main' },
        { relPath: 'notes/d/a.md', body: 'b', expectedSha256: sha256('a'), forceOverwrite: 'yes' }
      )
    ).toMatchObject({ ok: false, code: 'invalid_path' });
  });

  it('rejects symlinks and uses injected shell actions', async () => {
    const { ws, actions } = setup();
    fs.writeFileSync(path.join(root, 'notes/n.md'), 'a');
    fs.symlinkSync(os.tmpdir(), path.join(root, 'notes/escape'));
    expect((await ws.readDocument('notes/escape/a.md')).ok).toBe(false);
    expect((await ws.reveal({ relPath: 'notes/n.md' })).ok).toBe(true);
    expect(actions).toEqual([`reveal:${path.join(fs.realpathSync(root), 'notes/n.md')}`]);
  });
});

describe('Vault 成品笔记归用户所有：缺失/终态任务不再锁死编辑与拖拽移动', () => {
  const folder = 'notes/未分类/抖音精选电脑版 - 抖音旗下优质视频平台';
  const note = `${folder}/低滑轮斜上举（三角肌中后束）.md`;
  const noteBody =
    '---\nstudydesk: note\ndistill_task_id: task_31a35feca05f4e8a\ndistill_pack_id: pack-1\n---\n# 低滑轮斜上举\n';

  it('allows editing and moving a single note when its task was deleted', async () => {
    const { ws, write, writeIntent, abs } = setup({ status: null, realCodec: true });
    write(note, noteBody);
    writeIntent('task_31a35feca05f4e8a.json', 'task_31a35feca05f4e8a', note, {
      updatedAt: new Date().toISOString(),
      receipt: {
        relPath: note,
        fileHash: sha256(noteBody),
        bodyHash: sha256('body'),
        draftHash: sha256('draft')
      }
    });
    fs.mkdirSync(abs('notes/健身'), { recursive: true });

    const doc = await ws.readDocument(note);
    expect(doc.ok).toBe(true);
    if (!doc.ok) return;
    expect(doc.document.readOnly).toBe(false);
    expect(doc.document.protection.locked).toBe(false);

    const saved = await ws.saveDocument({
      relPath: note,
      body: '用户编辑后的正文',
      expectedSha256: doc.document.sha256
    });
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true });

    const moved = await ws.move({ sourceRelPath: note, targetParentRelPath: 'notes/健身' });
    expect(moved).toMatchObject({
      ok: true,
      targetRelPath: 'notes/健身/低滑轮斜上举（三角肌中后束）.md'
    });
    expect(fs.readFileSync(abs('notes/健身/低滑轮斜上举（三角肌中后束）.md'), 'utf8')).toContain(
      '用户编辑后的正文'
    );
    expect(fs.existsSync(abs('drafts/publish-intents/task_31a35feca05f4e8a.json'))).toBe(false);
  });

  it('allows dragging the whole published folder into a category when the task is missing or distilled', async () => {
    for (const status of [null, 'distilled'] as const) {
      const { ws, write, writeIntent, abs } = setup({ status, realCodec: true });
      write(note, noteBody);
      write(note.replace('.md', '2.md'), noteBody);
      writeIntent('task_31a35feca05f4e8a.json', 'task_31a35feca05f4e8a', note, {
        updatedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        receipt: {
          relPath: note,
          fileHash: sha256(noteBody),
          bodyHash: sha256('body'),
          draftHash: sha256('draft')
        }
      });
      fs.mkdirSync(abs('notes/健身'), { recursive: true });

      const pre = await ws.preflightMove({
        sourceRelPath: folder,
        targetParentRelPath: 'notes/健身'
      });
      expect(pre, JSON.stringify(pre)).toMatchObject({
        ok: true,
        allowed: true,
        isDirectory: true
      });

      const moved = await ws.move({
        sourceRelPath: folder,
        targetParentRelPath: 'notes/健身',
        opId: `drag-folder-${status ?? 'missing'}`
      });
      expect(moved, JSON.stringify(moved)).toMatchObject({
        ok: true,
        isDirectory: true,
        targetRelPath: 'notes/健身/抖音精选电脑版 - 抖音旗下优质视频平台'
      });
      expect(
        fs.readFileSync(
          abs('notes/健身/抖音精选电脑版 - 抖音旗下优质视频平台/低滑轮斜上举（三角肌中后束）.md'),
          'utf8'
        )
      ).toBe(noteBody);
      expect(fs.existsSync(abs('drafts/publish-intents/task_31a35feca05f4e8a.json'))).toBe(false);
      for (const name of fs.readdirSync(root)) {
        if (name !== 'notes') fs.rmSync(path.join(root, name), { recursive: true, force: true });
      }
      fs.rmSync(path.join(root, 'notes'), { recursive: true, force: true });
    }
  });

  it('still briefly blocks concurrent save and move while a task is truly writing', async () => {
    const { ws, write, writeIntent, abs } = setup({
      status: 'preparing',
      hasActiveRun: () => true,
      realCodec: true
    });
    write(note, noteBody);
    writeIntent('task_31a35feca05f4e8a.json', 'task_31a35feca05f4e8a', note, {
      updatedAt: new Date().toISOString()
    });
    fs.mkdirSync(abs('notes/健身'), { recursive: true });

    const doc = await ws.readDocument(note);
    expect(doc.ok && doc.document.protection).toMatchObject({
      locked: true,
      reason: '后台正在写入该笔记，请稍候片刻再操作'
    });
    const save = await ws.saveDocument({
      relPath: note,
      body: '并发写入',
      expectedSha256: doc.ok ? doc.document.sha256 : sha256(noteBody)
    });
    expect(save).toMatchObject({
      ok: false,
      code: 'locked',
      error: '后台正在写入该笔记，请稍候片刻再操作'
    });
    const pre = await ws.preflightMove({
      sourceRelPath: folder,
      targetParentRelPath: 'notes/健身'
    });
    expect(pre.ok && pre.allowed).toBe(false);
    if (pre.ok && !pre.allowed) {
      expect(pre.blockers.join(' ')).toContain('后台正在写入该笔记，请稍候片刻再操作');
      expect(pre.blockers.join(' ')).not.toContain('受发布保护');
    }
    expect(fs.existsSync(abs('drafts/publish-intents/task_31a35feca05f4e8a.json'))).toBe(true);
  });

  it('auto-cleans an expired residual intent for a queued task and lets the user edit', async () => {
    const { ws, write, writeIntent, abs } = setup({ status: 'queued', realCodec: true });
    write(note, noteBody);
    writeIntent('task_31a35feca05f4e8a.json', 'task_31a35feca05f4e8a', note, {
      updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    });
    const doc = await ws.readDocument(note);
    expect(doc.ok && doc.document.readOnly).toBe(false);
    expect(fs.existsSync(abs('drafts/publish-intents/task_31a35feca05f4e8a.json'))).toBe(false);
  });
});

function snapshotTree(dir: string): Record<string, { content: string; ino: number; mode: number }> {
  const out: Record<string, { content: string; ino: number; mode: number }> = {};
  const walk = (d: string, prefix: string) => {
    for (const entry of fs.readdirSync(d).sort()) {
      const abs = path.join(d, entry);
      const st = fs.lstatSync(abs);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (st.isDirectory()) walk(abs, rel);
      else out[rel] = { content: fs.readFileSync(abs, 'utf8'), ino: st.ino, mode: st.mode & 0o777 };
    }
  };
  walk(dir, '');
  return out;
}
