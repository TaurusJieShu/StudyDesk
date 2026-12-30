import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashGuard } from '../../src/core/crashGuard';
import { chunkText, KbStore } from '../../src/core/kbStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { registerStudyDeskHomeIpc } from '../../src/entities/desk/ipcHandlers';
import { loadSettings } from '../../src/main/settingsStore';
import { saveSettingsWithResult } from '../../src/main/settingsStore';
import { getSettingsDiagnostics } from '../../src/main/settingsStore';
import { parseSettingsYamlStrict } from '../../src/main/settingsYaml';
import { StudyStore } from '../../src/entities/store/studyStore';
import { sanitizeOutwardUrl, sanitizeUrlCredentialsInText } from '../../src/shared/url';
import { redactSecretsForDiagnostics } from '../../src/shared/sanitizeError';
import { DESK_IPC_CHANNELS } from '../../src/shared/studyDeskHomeContract';

type Row = Record<string, unknown>;

interface TestServer {
  url: string;
  bodies: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

let tmpRoot = '';
const servers: TestServer[] = [];

function embeddingConfig(
  url: string,
  dimensions = 3
): {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  dimensions: number;
} {
  return {
    enabled: true,
    baseUrl: `${url}/v1`,
    apiKey: 'test-embedding-key',
    model: 'mock-embed',
    dimensions
  };
}

async function startServer(
  handler: (
    body: Record<string, unknown>,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void | Promise<void>
): Promise<TestServer> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
            string,
            unknown
          >;
          bodies.push(parsed);
          await handler(parsed, req, res);
        } catch (error) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(error) }));
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const handle: TestServer = {
    url: `http://127.0.0.1:${port}`,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
  servers.push(handle);
  return handle;
}

function writeNote(vault: string, relPath: string, body: string): string {
  const abs = path.join(vault, 'notes', relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `# ${path.basename(relPath, '.md')}\n\n${body}\n`, 'utf8');
  return abs;
}

function apiVectors(
  input: unknown,
  dimensions: number
): Array<{ index: number; embedding: number[] }> {
  const values = Array.isArray(input) ? input : [input];
  return values.map((_, index) => ({
    index,
    embedding: Array.from({ length: dimensions }, (_, dim) => (dim === 0 ? 1 : 0))
  }));
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-kb-desk-sec-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) await servers.pop()?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('P0 knowledge-base isolation and paid embedding control', () => {
  it('isolates Vault A/B note search and returns only the current Vault', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'store'));
    store.init();
    const vaultA = path.join(tmpRoot, 'vault-a');
    const vaultB = path.join(tmpRoot, 'vault-b');
    writeNote(vaultA, '同一相对路径.md', 'A 库独有标记 alphavaultmarker');
    writeNote(vaultB, '同一相对路径.md', 'B 库独有标记 betavaultmarker');
    const kb = new KbStore(store.dbPath);
    kb.init();
    const keyword = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'keyword-only',
      dimensions: 3
    };
    try {
      await kb.reindex({ store, vaultRoot: vaultA, embeddingConfig: keyword });
      kb.setActiveVaultRoot(vaultA);
      expect((await kb.search('alphavaultmarker', 5, keyword)).hits).toHaveLength(1);
      expect((await kb.search('betavaultmarker', 5, keyword)).hits).toHaveLength(0);

      await kb.reindex({ store, vaultRoot: vaultB, embeddingConfig: keyword });
      kb.setActiveVaultRoot(vaultB);
      expect((await kb.search('betavaultmarker', 5, keyword)).hits).toHaveLength(1);
      expect((await kb.search('alphavaultmarker', 5, keyword)).hits).toHaveLength(0);

      const audit = new DatabaseSync(store.dbPath);
      const rows = audit
        .prepare("SELECT source_path, vault_root_key FROM kb_chunks WHERE kind = 'vault_note'")
        .all() as Row[];
      audit.close();
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.every((row) => typeof row.vault_root_key === 'string')).toBe(true);
    } finally {
      kb.close();
      store.close();
    }
  });

  it('coalesces identical in-flight reindexes so paid batches are sent only once', async () => {
    let releaseFirst: (() => void) | null = null;
    let firstRequestStarted = false;
    let requests = 0;
    const server = await startServer(async (body, _req, res) => {
      requests += 1;
      if (requests === 1) {
        firstRequestStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: apiVectors(body.input, 3) }));
    });
    const store = new StudyStore(path.join(tmpRoot, 'store2'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-paid');
    fs.mkdirSync(path.join(vault, 'notes'), { recursive: true });
    for (let index = 0; index < 40; index += 1) {
      writeNote(vault, `note-${index}.md`, `唯一付费正文 marker-${index}`);
    }
    const kb = new KbStore(store.dbPath);
    kb.init();
    const config = embeddingConfig(server.url, 3);
    try {
      const first = kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      const deadline = Date.now() + 5000;
      while (!firstRequestStarted && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(firstRequestStarted).toBe(true);
      const concurrent = kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(requests).toBe(1);
      releaseFirst?.();
      const [a, b] = await Promise.all([first, concurrent]);
      expect(a.embeddedNew).toBe(40);
      expect(b.embeddedNew).toBe(40);
      expect(requests).toBe(3);
    } finally {
      kb.close();
      store.close();
    }
  });

  it('fails closed for Vault notes when persisted roots exist but the active Vault is unknown', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-failclosed'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-failclosed');
    writeNote(vault, 'private.md', '旧库私有标记 failclosedvaultmarker');
    store.saveLessonNote({
      courseUrl: 'https://example.com/lesson',
      courseTitle: '课程',
      markdown: '课程独立正文 failclosedlessonmarker'
    });
    const keyword = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'keyword-only',
      dimensions: 3
    };
    const writer = new KbStore(store.dbPath);
    writer.init();
    try {
      await writer.reindex({ store, vaultRoot: vault, embeddingConfig: keyword });
    } finally {
      writer.close();
    }
    const reader = new KbStore(store.dbPath);
    reader.init();
    try {
      expect(reader.getActiveVaultRootKey()).toBeNull();
      expect((await reader.search('failclosedvaultmarker', 5, keyword)).hits).toHaveLength(0);
      expect((await reader.search('failclosedlessonmarker', 5, keyword)).hits).toHaveLength(1);
    } finally {
      reader.close();
      store.close();
    }
  });

  it('cancels an in-flight paid batch when embedding is disabled and stops later batches', async () => {
    let releaseFirst: (() => void) | null = null;
    let started = false;
    let requests = 0;
    const server = await startServer(async (body, _req, res) => {
      requests += 1;
      if (requests === 1) {
        started = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: apiVectors(body.input, 3) }));
    });
    const store = new StudyStore(path.join(tmpRoot, 'store-cancel'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-cancel');
    for (let index = 0; index < 40; index += 1) {
      writeNote(vault, `note-${index}.md`, `取消测试 marker-${index}`);
    }
    const kb = new KbStore(store.dbPath);
    kb.init();
    const config = embeddingConfig(server.url, 3);
    try {
      const first = kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      const deadline = Date.now() + 5000;
      while (!started && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(started).toBe(true);
      const disabled = { ...config, enabled: false, apiKey: '' };
      await kb.reindex({ store, vaultRoot: vault, embeddingConfig: disabled });
      releaseFirst?.();
      const old = await first;
      expect(old.ok).toBe(false);
      expect(requests).toBe(1);
      expect(old.warning).toContain('取消');
    } finally {
      releaseFirst?.();
      kb.close();
      store.close();
    }
  });
});

describe('P0 settings endpoint atomicity', () => {
  it('never binds a key to the default public origin after truncated baseUrl or syntax damage', () => {
    const dir = path.join(tmpRoot, 'settings-damaged');
    fs.mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, 'config.yaml');
    const truncated = [
      'embedding:',
      '  enabled: true',
      '  apiKey: ' + 'test-api-key-value',
      '  model: mock-embed',
      '  dimensions: 3',
      '  baseUrl:'
    ].join('\n');
    fs.writeFileSync(configPath, truncated, 'utf8');
    const loaded = loadSettings(dir, { env: {}, homeDir: tmpRoot });
    expect(loaded.embedding.enabled).toBe(false);
    expect(loaded.embedding.apiKey).toBe('');
    expect(loaded.embedding.baseUrl).not.toContain('openai.com');

    const syntax = [
      'embedding:',
      '  enabled: true',
      '  apiKey: ' + 'syntax-api-key-value',
      '  baseUrl: http://127.0.0.1:9999/v1',
      '  broken line local-secret-marker'
    ].join('\n');
    fs.writeFileSync(configPath, syntax, 'utf8');
    const damaged = loadSettings(dir, { env: {}, homeDir: tmpRoot });
    expect(damaged.embedding.enabled).toBe(false);
    expect(damaged.embedding.apiKey).toBe('');
    const diagnostics = getSettingsDiagnostics(dir, { env: {}, homeDir: tmpRoot });
    expect(diagnostics.parseWarning).toContain('endpoint-damaged');
    expect(diagnostics.parseWarning).not.toContain('test-api-key-value');
    expect(diagnostics.parseWarning).not.toContain('syntax-api-key-value');
    expect(diagnostics.parseWarning).not.toContain('broken line');

    const cleanDir = path.join(tmpRoot, 'settings-clean');
    fs.mkdirSync(cleanDir, { recursive: true });
    const unsafeSave = saveSettingsWithResult(
      cleanDir,
      {
        embedding: {
          enabled: true,
          baseUrl: 'https://user:pw@example.com/v1?api_key=save-leak'
        }
      },
      { env: {}, homeDir: tmpRoot }
    );
    expect(unsafeSave.ok).toBe(false);
    expect(JSON.stringify(unsafeSave)).not.toContain('save-leak');
  });
});

describe('P1 URL, logs, CrashGuard and chunk safety', () => {
  it('removes credentials from outward URLs, titles, KB rows, and diagnostics', async () => {
    const unsafe =
      'https://user:pw@example.com/watch?v=ok&t=4&api_key=leak-one&token=leak-two&sig=leak-three#frag';
    expect(sanitizeOutwardUrl(unsafe)).toBe('https://example.com/watch?v=ok&t=4');
    const text = sanitizeUrlCredentialsInText(`failed ${unsafe}`);
    expect(text).not.toContain('leak-one');
    expect(text).not.toContain('leak-two');
    expect(text).not.toContain('leak-three');
    expect(text).not.toContain('user:pw');
    const fakeKey = ['sk', 'test-secret-value'].join('-');
    const diag = redactSecretsForDiagnostics(
      `Authorization: Bearer abcdef token=secret ${fakeKey}`
    );
    expect(diag).not.toContain('abcdef');
    expect(diag).not.toContain('secret');
    expect(diag).not.toContain('sk-test');

    const store = new StudyStore(path.join(tmpRoot, 'store-url'));
    store.init();
    store.saveLessonNote({
      courseUrl: 'https://example.com/lesson?token=leak-note&v=abc',
      courseTitle: '课程 https://user:pw@example.com/watch?api_key=leak-title&v=abc',
      markdown:
        '知识库凭据标记 knowledge-safe-marker https://user:pw@example.com/watch?token=leak-note&v=abc'
    });
    const kb = new KbStore(store.dbPath);
    kb.init();
    try {
      await kb.reindex({
        store,
        vaultRoot: path.join(tmpRoot, 'vault-empty'),
        embeddingConfig: {
          enabled: false,
          baseUrl: '',
          apiKey: '',
          model: 'keyword',
          dimensions: 3
        }
      });
      const hit = (
        await kb.search('knowledge-safe-marker', 5, {
          enabled: false,
          baseUrl: '',
          apiKey: '',
          model: 'keyword',
          dimensions: 3
        })
      ).hits[0];
      expect(JSON.stringify(hit)).not.toContain('token=leak-note');
      expect(JSON.stringify(hit)).not.toContain('leak-note');
      expect(JSON.stringify(hit)).not.toContain('leak-title');
      expect(hit?.title).not.toContain('user:pw');
      expect(hit?.courseUrl).toBe('https://example.com/lesson?v=abc');
    } finally {
      kb.close();
      store.close();
    }
  });

  it('keeps YAML diagnostics free of key text and throttles six crashes before custom recovery', () => {
    const broken = [
      'embedding:',
      '  enabled: true',
      '  apiKey: do-not-print-marker',
      '  broken line do-not-print-marker'
    ].join('\n');
    const parsed = parseSettingsYamlStrict(broken);
    expect(JSON.stringify(parsed.issues)).not.toContain('do-not-print-marker');
    expect(JSON.stringify(parsed.issues)).not.toContain('broken line');

    const emitter = new (class {
      listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      on(event: string, listener: (...args: unknown[]) => void): this {
        const list = this.listeners.get(event) ?? [];
        list.push(listener);
        this.listeners.set(event, list);
        return this;
      }
      removeListener(event: string, listener: (...args: unknown[]) => void): this {
        const list = this.listeners.get(event) ?? [];
        this.listeners.set(
          event,
          list.filter((entry) => entry !== listener)
        );
        return this;
      }
      emit(event: string, ...args: unknown[]): void {
        for (const listener of this.listeners.get(event) ?? []) listener(...args);
      }
    })();
    const logPath = path.join(tmpRoot, 'studydesk.log');
    const guard = new CrashGuard({ logPath, maxRecoveriesPerWindow: 3 }, emitter);
    let attempts = 0;
    const wc = {
      on(event: string, listener: (...args: unknown[]) => void): unknown {
        emitter.on(event, listener);
        return this;
      }
    };
    guard.guardWebContents(wc, 'main', (event) => {
      attempts += 1;
      expect(event.attempt).toBeGreaterThan(0);
    });
    for (let index = 0; index < 6; index += 1) {
      emitter.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    }
    expect(attempts).toBe(3);
    guard.record('test', new Error('Authorization: Bearer secret-value token=abc'));
    const logged = fs.readFileSync(logPath, 'utf8');
    expect(logged).not.toContain('secret-value');
    expect(logged).not.toContain('token=abc');
  });

  it('redacts crash details and rotates the crash log within the configured backup count', () => {
    const logPath = path.join(tmpRoot, 'rotating.log');
    const guard = new CrashGuard({ logPath, maxLogBytes: 1024, logBackupCount: 2 }, {
      on: () => undefined
    } as never);
    const long = 'x'.repeat(900);
    const detailKey = ['detail', 'secret', 'key'].join('-');
    const nestedPassword = ['nested', 'password'].join('-');
    for (let index = 0; index < 4; index += 1) {
      guard.record(
        'rotation',
        new Error(
          `Authorization: Bearer crash-${index}-secret https://u:p@example.com/x?token=crash-token https://example.com/?api_key=crash-key ${long}`
        ),
        { apiKey: detailKey, nested: { password: nestedPassword } }
      );
    }
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.existsSync(`${logPath}.2`)).toBe(true);
    expect(fs.existsSync(`${logPath}.3`)).toBe(false);
    for (const file of [logPath, `${logPath}.1`, `${logPath}.2`]) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text).not.toContain('crash-token');
      expect(text).not.toContain('crash-key');
      expect(text).not.toContain(detailKey);
      expect(text).not.toContain(nestedPassword);
      expect(text).not.toContain('u:p@');
    }
  });

  it('surfaces 429 and empty-vector conditions instead of silently sending or masking them', async () => {
    let requests = 0;
    const server = await startServer((_body, _req, res) => {
      requests += 1;
      res.statusCode = 429;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'rate limited' }));
    });
    const store = new StudyStore(path.join(tmpRoot, 'store-rate'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-rate');
    writeNote(vault, 'n.md', 'rate-limit-body-marker');
    const kb = new KbStore(store.dbPath);
    kb.init();
    const config = embeddingConfig(server.url, 3);
    const keyword = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'keyword',
      dimensions: 3
    };
    try {
      const failed = await kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      expect(failed.ok).toBe(false);
      expect(failed.warning).toContain('HTTP 429');
      expect(failed.error).toContain('HTTP 429');
      expect(requests).toBe(1);

      const noVectors = await kb.search('rate-limit-body-marker', 5, config);
      expect(noVectors.mode).toBe('keyword');
      expect(noVectors.error).toContain('没有可用向量');
      expect(requests).toBe(1);

      const otherModel = await kb.search('rate-limit-body-marker', 5, {
        ...keyword,
        enabled: true,
        baseUrl: `${server.url}/v1`,
        apiKey: 'key',
        model: 'model-b'
      });
      expect(otherModel.mode).toBe('keyword');
      expect(otherModel.error).toContain('没有可用向量');
      expect(requests).toBe(1);
    } finally {
      kb.close();
      store.close();
    }
  });

  it('does not let one unrelated symlink block stale-note cleanup and matches .MD case-insensitively', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-symlink'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-symlink');
    const oldFile = writeNote(vault, 'old.md', '将被删除的旧片段 zebrasymlinkmarker');
    const kb = new KbStore(store.dbPath);
    kb.init();
    const keyword = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'keyword',
      dimensions: 3
    };
    try {
      await kb.reindex({ store, vaultRoot: vault, embeddingConfig: keyword });
      const external = path.join(tmpRoot, 'external');
      fs.mkdirSync(external, { recursive: true });
      fs.writeFileSync(path.join(external, 'outside.md'), 'outside');
      fs.symlinkSync(external, path.join(vault, 'notes', 'link-dir'));
      fs.renameSync(oldFile, path.join(vault, 'notes', 'new.md'));
      writeNote(vault, 'upper.MD', '大写扩展名仍是笔记 uppercaseuniquetoken');
      const rescanned = await kb.reindex({ store, vaultRoot: vault, embeddingConfig: keyword });
      expect(rescanned.warning).toContain('符号链接');
      const moved = (await kb.search('zebrasymlinkmarker', 5, keyword)).hits;
      expect(moved).toHaveLength(1);
      expect(moved[0]?.sourcePath).toBe('notes/new.md');
      expect((await kb.search('uppercaseuniquetoken', 5, keyword)).hits).toHaveLength(1);
    } finally {
      kb.close();
      store.close();
    }
  });

  it('stops repeated dimension-mismatch reembedding and reuses a renamed note vector', async () => {
    let embeddedRequests = 0;
    const server = await startServer((body, _req, res) => {
      embeddedRequests += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: apiVectors(body.input, 4) }));
    });
    const store = new StudyStore(path.join(tmpRoot, 'store-dim'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-dim');
    const note = writeNote(vault, 'n.md', '内容稳定内容 stable-dimension-marker');
    const kb = new KbStore(store.dbPath);
    kb.init();
    const config = embeddingConfig(server.url, 3);
    try {
      const first = await kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      expect(embeddedRequests).toBe(1);
      expect(first.warning).toContain('维度');
      expect(first.embeddedNew).toBe(1);
      const second = await kb.reindex({ store, vaultRoot: vault, embeddingConfig: config });
      expect(embeddedRequests).toBe(1);
      expect(second.warning).toContain('维度');

      const okServer = await startServer((body, _req, res) => {
        embeddedRequests += 1;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: apiVectors(body.input, 3) }));
      });
      const okConfig = embeddingConfig(okServer.url, 3);
      const beforeRename = await kb.reindex({
        store,
        vaultRoot: vault,
        embeddingConfig: okConfig
      });
      expect(beforeRename.warning).toBeUndefined();
      const beforeRequests = embeddedRequests;
      fs.renameSync(note, path.join(vault, 'notes', 'renamed.md'));
      const renamed = await kb.reindex({
        store,
        vaultRoot: vault,
        embeddingConfig: okConfig
      });
      expect(embeddedRequests).toBe(beforeRequests);
      expect(renamed.embeddedNew).toBe(0);
      expect((await kb.search('stable-dimension-marker', 5, okConfig)).hits[0]?.sourcePath).toBe(
        'notes/renamed.md'
      );
    } finally {
      kb.close();
      store.close();
    }
  });

  it('stops after the first paid batch when the service ignores the configured dimensions', async () => {
    let requests = 0;
    const server = await startServer((body, _req, res) => {
      requests += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: apiVectors(body.input, 4) }));
    });
    const store = new StudyStore(path.join(tmpRoot, 'store-dim-batches'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-dim-batches');
    for (let index = 0; index < 40; index += 1) {
      writeNote(vault, `note-${index}.md`, `维度批量标记 dimbatch-${index}`);
    }
    const kb = new KbStore(store.dbPath);
    kb.init();
    try {
      const result = await kb.reindex({
        store,
        vaultRoot: vault,
        embeddingConfig: embeddingConfig(server.url, 3)
      });
      expect(requests).toBe(1);
      expect(result.ok).toBe(false);
      expect(result.warning).toContain('维度');
    } finally {
      kb.close();
      store.close();
    }
  });

  it('splits around surrogate pairs without breaking emoji', () => {
    const text = `${'a'.repeat(799)}😀${'b'.repeat(100)}`;
    const pieces = chunkText(text, 800, 120);
    expect(pieces.every((piece) => !/^[\uDC00-\uDFFF]/.test(piece))).toBe(true);
    expect(pieces.some((piece) => piece.includes('😀'))).toBe(true);
    expect(pieces.join('')).not.toContain('\uFFFD');
  });
});

describe('P1 desk batching, restore, intake and note-open behavior', () => {
  function fixture() {
    const db = new DatabaseSync(':memory:');
    const vaultRoot = path.join(tmpRoot, `desk-vault-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    const service = new StudyDeskHomeService({
      db,
      vaultRoot,
      backfillOnInit: false,
      fetcher: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch
    });
    service.init();
    return { db, service, vaultRoot };
  }

  it('scans the vault at most once for a 200-todo batch update', async () => {
    const f = fixture();
    try {
      const created = await f.service.upsertItems({
        items: Array.from({ length: 200 }, (_, index) => ({
          kind: 'todo' as const,
          title: `Todo ${index}`
        }))
      });
      expect(created.ok).toBe(true);
      const ids = created.ok
        ? created.results.map((entry) => entry.id).filter((id): id is string => Boolean(id))
        : [];
      const note = path.join(f.vaultRoot, 'notes', 'probe.md');
      fs.writeFileSync(note, 'probe');
      let scans = 0;
      void note;
      const realLstat = fs.lstatSync.bind(fs);
      const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
        target: fs.PathLike,
        options?: fs.StatSyncOptions | fs.BigIntOptions
      ) => {
        if (String(target).startsWith(path.join(f.vaultRoot, 'notes'))) scans += 1;
        return realLstat(target as fs.PathLike, options as fs.BigIntOptions);
      }) as typeof fs.lstatSync);
      const updated = await f.service.upsertItems({
        items: ids.map((id, index) => ({
          id,
          kind: 'todo' as const,
          title: `Updated ${index}`
        }))
      });
      spy.mockRestore();
      expect(updated.ok).toBe(true);
      expect(scans).toBeLessThanOrEqual(1);
    } finally {
      f.service.close();
      f.db.close();
    }
  });

  it('keeps an overlong failed todo line and does not consume a local token on an oversized batch', async () => {
    const f = fixture();
    try {
      const tooLong = 'x'.repeat(501);
      const result = await f.service.addBatch({ text: `valid todo\n${tooLong}` });
      expect(result.ok).toBe(true);
      expect(result.invalid).toBe(1);
      expect(
        (result.details[1] as (typeof result.details)[number] & { sourceLine?: string })?.sourceLine
      ).toBe(tooLong);

      const bytes = Buffer.from('local-video-bytes');
      const video = path.join(tmpRoot, 'local.mp4');
      fs.writeFileSync(video, bytes);
      const token = f.service.issueLocalPickToken('s', [video]);
      expect(token).toBeTruthy();
      const oversized = await f.service.addBatch(
        {
          text: Array.from({ length: 200 }, (_, index) => `todo ${index}`).join('\n'),
          localPickToken: token
        },
        's'
      );
      expect(oversized.ok).toBe(false);
      expect(f.service.getLocalPickTokenInfo(token!)).not.toBeNull();
    } finally {
      f.service.close();
      f.db.close();
    }
  });

  it('restores four hidden videos without changing projects or creating a new project', async () => {
    const f = fixture();
    try {
      const project = f.service.saveProject({ name: '原项目' });
      expect(project.ok).toBe(true);
      if (!project.ok) return;
      const urls = Array.from({ length: 4 }, (_, index) => `https://example.com/restore-${index}`);
      const first = await f.service.addBatch({
        text: urls.join('\n'),
        projectId: project.project.id
      });
      expect(first.added).toBe(4);
      for (const detail of first.details) {
        if (detail.itemId) expect(f.service.hideItem(detail.itemId).ok).toBe(true);
      }
      const projectsBefore = f.service.listProjects({ includeArchived: true });
      const restored = await f.service.addBatch({ text: urls.join('\n') });
      expect(restored.added).toBe(0);
      expect(restored.details.every((detail) => detail.reason === 'restored_hidden_item')).toBe(
        true
      );
      expect(restored.createdProjectId ?? null).toBeNull();
      const projectsAfter = f.service.listProjects({ includeArchived: true });
      expect(projectsBefore.ok && projectsAfter.ok ? projectsAfter.projects.length : -1).toBe(
        projectsBefore.ok ? projectsBefore.projects.length : -1
      );
      const items = f.service.listItems({ hidden: null });
      expect(items.ok).toBe(true);
      if (items.ok) {
        expect(items.items.map((item) => item.projectId)).toEqual(
          Array.from({ length: 4 }, () => project.project.id)
        );
      }
    } finally {
      f.service.close();
      f.db.close();
    }
  });

  it('opens a hidden distilled credential note through IPC without restoring the row', async () => {
    const db = new DatabaseSync(':memory:');
    const vaultRoot = path.join(tmpRoot, 'desk-note-vault');
    fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
    const service = new StudyDeskHomeService({
      db,
      vaultRoot,
      backfillOnInit: false
    });
    service.init();
    try {
      const taskId = 'task_hidden_credential';
      const noteRel = 'notes/隐藏/成品.md';
      const noteAbs = path.join(vaultRoot, ...noteRel.split('/'));
      fs.mkdirSync(path.dirname(noteAbs), { recursive: true });
      fs.writeFileSync(
        noteAbs,
        [
          '---',
          'studydesk: note',
          `distill_task_id: "${taskId}"`,
          'distill_pack_id: "pack-hidden"',
          '---',
          '',
          '# 成品笔记',
          '',
          '正文'
        ].join('\n'),
        'utf8'
      );
      const recorded = service.recordDistilledCredential({
        taskId,
        packId: 'pack-hidden',
        noteRelPath: noteRel,
        distilled: true,
        kind: 'web_video',
        sourceKey: 'web:url:https://example.com/hidden-credential',
        sourceUrl: 'https://example.com/hidden-credential',
        title: '隐藏凭据'
      });
      expect(recorded).toMatchObject({ ok: true, created: true });
      const item = db
        .prepare(
          "SELECT id, claim_id, hidden FROM study_desk_items WHERE claim_id = 'credential' LIMIT 1"
        )
        .get() as { id: string; claim_id: string; hidden: number } | undefined;
      expect(item).toBeTruthy();
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const dispose = registerStudyDeskHomeIpc(
        {
          handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
            handlers.set(channel, listener);
          },
          removeHandler: () => undefined
        },
        service,
        {
          openNote: async () => ({ ok: true })
        }
      );
      const opened = await handlers.get(DESK_IPC_CHANNELS.openNote)!(
        { sender: { id: 1 } },
        item!.id
      );
      expect(opened).toMatchObject({ ok: true });
      const after = service.listItems({ hidden: true });
      expect(after.ok ? after.items.find((row) => row.id === item!.id)?.hidden : false).toBe(true);
      dispose();
    } finally {
      service.close();
    }
  });
});
