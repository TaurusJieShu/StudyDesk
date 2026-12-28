import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KbStore } from '../../src/core/kbStore';
import { kbFtsIndexInSync } from '../../src/core/kbFts';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { createReceiver } from '../../src/main/receiver';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised as an external stdio tool.
import {
  STUDYDESK_MCP_INSTRUCTIONS,
  createNoteTools,
  handleRequest
} from '../../scripts/notes-mcp-server.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP guide module.
import { STUDYDESK_GUIDE_HINTS, renderStudyDeskGuideMarkdown } from '../../scripts/mcp-guide.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const AUDIO_PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAbCAYAAAA6aQxyAAAAjklEQVR4AdXBsQ3DMBAEwdWBfShiV2rhofgrYAEsj8XIjg0HFkAKvpltP48LY4W30TqOagbCnDAnzAlzwpwwV7ipZrDSaJ07hLnCYqN1PtUMZilMMlrnFzWDmYQ58aCawWzCnHhIzWCFwiQ1g29G66xUWKxmsJIwV7hptM4/EeaEOWFOmBPmhLltP48LYy97Hhgr7pOSvQAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const DAY = '2026-12-25';
const KEYWORD_CONFIG = {
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: 'keyword-only',
  dimensions: 3
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeVaultNote(vaultRoot: string, relPath: string, body: string): void {
  const abs = path.join(vaultRoot, 'notes', relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Astra Audit #01 — KB FTS5 hardening', () => {
  it('detects content drift after FTS-disabled writes and rebuilds on reopen', async () => {
    const root = makeTempDir('studydesk-astra-kb-dirty-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    const dbPath = path.join(root, 'kb.sqlite');
    writeVaultNote(vaultRoot, 'ml/lesson.md', '# 课程笔记\n\nalpha 旧词只在第一版出现。');
    try {
      const first = new KbStore(dbPath);
      first.init();
      try {
        const indexed = await first.reindex({
          store,
          vaultRoot,
          embeddingConfig: KEYWORD_CONFIG
        });
        expect(indexed.status.ftsEnabled).toBe(true);
        const oldHits = await first.search('alpha', 5, KEYWORD_CONFIG);
        expect(oldHits.hits).toHaveLength(1);
        expect((await first.search('beta', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
      } finally {
        first.close();
      }

      // Simulate the Astra probe: write new content while FTS maintenance is
      // disabled. Rowids/ids stay identical while content_hash changes.
      writeVaultNote(vaultRoot, 'ml/lesson.md', '# 课程笔记\n\nbeta 新课只在第二版出现。');
      const noFts = new KbStore({ dbPath, disableFts: true });
      noFts.init();
      try {
        const indexed = await noFts.reindex({
          store,
          vaultRoot,
          embeddingConfig: KEYWORD_CONFIG
        });
        expect(indexed.status.ftsEnabled).toBe(false);
      } finally {
        noFts.close();
      }

      const reopened = new KbStore(dbPath);
      reopened.init();
      try {
        expect(reopened.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);
        const audit = new DatabaseSync(dbPath);
        try {
          expect(kbFtsIndexInSync(audit)).toBe(true);
        } finally {
          audit.close();
        }
        // Old token must not hit the rewritten chunk; new token must hit it.
        expect((await reopened.search('alpha', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
        const newHits = await reopened.search('beta', 5, KEYWORD_CONFIG);
        expect(newHits.hits).toHaveLength(1);
        expect(newHits.hits[0]?.snippet ?? '').toContain('beta');
      } finally {
        reopened.close();
      }
    } finally {
      store.close();
    }
  });

  it('reindexes 126,000 stale chunks in bounded batches without a stack overflow', async () => {
    const root = makeTempDir('studydesk-astra-kb-large-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    const dbPath = path.join(root, 'kb-large.sqlite');
    writeVaultNote(vaultRoot, 'keep.md', '# 保留\n\nfresh retained chunk');
    const kb = new KbStore({ dbPath, disableFts: true });
    kb.init();
    try {
      const seeder = new DatabaseSync(dbPath);
      try {
        seeder.exec('BEGIN IMMEDIATE');
        const insert = seeder.prepare(
          `INSERT INTO kb_chunks
             (id, kind, title, content, source_path, content_hash, index_generation, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (let index = 0; index < 126_000; index += 1) {
          insert.run(
            `stale-${index}`,
            'vault_note',
            'stale',
            'stale chunk',
            `notes/stale-${index}.md`,
            `hash-${index}`,
            0,
            '2026-12-25T00:00:00.000Z'
          );
        }
        seeder.exec('COMMIT');
      } finally {
        seeder.close();
      }

      const result = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG
      });
      expect(result.ok).toBe(true);
      expect(result.status.chunkCount).toBe(1);
      expect((await kb.search('fresh', 5, KEYWORD_CONFIG)).hits).toHaveLength(1);
    } finally {
      kb.close();
      store.close();
    }
  }, 30_000);

  it('does not permanently disable FTS after a transient database lock', async () => {
    const root = makeTempDir('studydesk-astra-kb-lock-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    const dbPath = path.join(root, 'kb-lock.sqlite');
    writeVaultNote(vaultRoot, 'lock.md', '# 锁\n\nalpha initial');
    const kb = new KbStore({ dbPath, busyTimeoutMs: 25 });
    kb.init();
    try {
      await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });
      expect(kb.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);

      const locker = new DatabaseSync(dbPath);
      try {
        locker.exec('BEGIN IMMEDIATE');
        writeVaultNote(vaultRoot, 'lock.md', '# 锁\n\nbeta after lock');
        await expect(
          kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG })
        ).rejects.toThrow(/locked|busy/i);
        // The lock was transient: FTS capability must stay enabled rather
        // than silently flipping to false forever.
        expect(kb.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);
        locker.exec('ROLLBACK');
      } finally {
        locker.close();
      }

      const recovered = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG
      });
      expect(recovered.ok).toBe(true);
      expect(kb.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);
      expect((await kb.search('beta', 5, KEYWORD_CONFIG)).hits.length).toBeGreaterThan(0);
    } finally {
      kb.close();
      store.close();
    }
  }, 15_000);
});

describe('Astra Audit #01 — Receiver HTTP error redaction', () => {
  it('redacts Bearer credentials in 4xx/5xx error JSON and hides unexpected 500 details', async () => {
    const token = '{{SECRET_9x2ibj5m}}';
    const receiver = await createReceiver({
      token,
      port: 0,
      onCapture: () => {
        throw new Error('upstream rejected Bearer demoA with ?token=demoA');
      },
      routes: {
        list: () => [
          {
            pluginId: 'astra-probe',
            handler: async (_req, _res, url) => {
              if (url.pathname === '/api/astra-probe') {
                throw new Error('internal failure Bearer demoB stack=secret');
              }
              return false;
            }
          }
        ]
      }
    });
    try {
      const headers = {
        'content-type': 'application/json',
        'x-studydesk-token': token
      };
      const captureResponse = await fetch(`${receiver.url}/api/capture`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ image: PNG_DATA_URL })
      });
      expect(captureResponse.status).toBe(422);
      const captureBody = (await captureResponse.json()) as { error?: string };
      expect(captureBody.error).toContain('Bearer [redacted]');
      expect(String(captureBody.error)).not.toContain('demoA');

      const routeResponse = await fetch(`${receiver.url}/api/astra-probe`, {
        method: 'POST',
        headers,
        body: '{}'
      });
      expect(routeResponse.status).toBe(500);
      const routeBody = (await routeResponse.json()) as { error?: string };
      expect(routeBody.error).toBe('internal receiver error');
      expect(JSON.stringify(routeBody)).not.toContain('demoB');
      expect(JSON.stringify(routeBody)).not.toContain('stack');
    } finally {
      await receiver.close();
    }
  });
});

describe('Astra Audit #01 — Chrome extension frame journal origin binding', () => {
  interface BackgroundModule {
    writeFrameJournalEntry: (entry: Record<string, unknown>) => Promise<unknown>;
    ensureFrameJournalReconciled: (
      options?: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
  }

  function createBackgroundHarness(initialStore: Record<string, unknown>) {
    const store: Record<string, unknown> = { ...initialStore };
    const captureBodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn((input: unknown, init?: { body?: string }) => {
      const url = String(input);
      if (url.endsWith('/api/capture')) {
        captureBodies.push(init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {});
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ ok: true, cardId: `card-${captureBodies.length}`, anchor: '0:10' })
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true })
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: { addListener: () => undefined },
        onInstalled: { addListener: () => undefined },
        onStartup: { addListener: () => undefined },
        getContexts: async () => [],
        sendMessage: async () => ({ ok: true })
      },
      tabs: {
        onUpdated: { addListener: () => undefined },
        onRemoved: { addListener: () => undefined },
        query: async () => [],
        get: async () => {
          throw new Error('no tab');
        },
        sendMessage: async () => ({ ok: true })
      },
      windows: { get: async () => ({ focused: true }) },
      scripting: { executeScript: async () => [{ result: null }] },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
        setTitle: async () => undefined
      },
      commands: { onCommand: { addListener: () => undefined } },
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (patch: Record<string, unknown>) => {
            Object.assign(store, patch);
          }
        }
      }
    });
    return { store, captureBodies, fetchMock };
  }

  it('never replays an old-port frame journal to a new receiver port', async () => {
    const harness = createBackgroundHarness({
      sd_settings: {
        receiverUrl: 'http://127.0.0.1:47821',
        token: '{{SECRET_oldporttoken}}'
      }
    });
    const background =
      (await import('../../extension/background.js')) as unknown as BackgroundModule;
    await sleep(20);

    const written = (await background.writeFrameJournalEntry({
      operationId: 'ext-frame-old-port-1',
      sessionId: 1,
      seq: 1,
      createdAt: '2026-12-25T10:00:00.000Z',
      targetOrigin: 'http://127.0.0.1:47821',
      replayable: true,
      body: {
        label: 'web-auto-distill',
        source: 'extension',
        transport: 'http-json',
        operationId: 'ext-frame-old-port-1',
        capturedAt: '2026-12-25T10:00:00.000Z',
        track: 'distill',
        sessionId: 1,
        url: 'https://www.bilibili.com/video/BV1',
        title: 'P1',
        t: 10,
        image: 'data:image/jpeg;base64,AAAA'
      }
    })) as Record<string, unknown>;
    expect(written.persisted).toBe(true);

    // Same journal, new receiver port: must never POST to the new origin.
    harness.store.sd_settings = {
      receiverUrl: 'http://127.0.0.1:47999',
      token: '{{SECRET_newporttoken}}'
    };
    const result = await background.ensureFrameJournalReconciled({ force: true });
    expect(harness.captureBodies).toHaveLength(0);
    expect(harness.fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/capture'),
      expect.anything()
    );
    expect(result.unreconciled).toBe(1);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });
});

describe('Astra Audit #01 — Chrome extension pending-audio credential freshness', () => {
  interface OffscreenHarness {
    send: (message: Record<string, unknown>) => Promise<Record<string, unknown>>;
    settings: { receiverUrl: string; token: string };
    webSocketUrls: string[];
    fetchTokens: string[];
    setUploadMode: (mode: 'fail' | 'unauthorized' | 'ok') => void;
    emitChunk: (text: string) => void;
  }

  async function createOffscreenHarness(initialToken: string): Promise<OffscreenHarness> {
    const listeners: Array<
      (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
    > = [];
    const settings = { receiverUrl: 'http://127.0.0.1:47821', token: initialToken };
    const webSocketUrls: string[] = [];
    const fetchTokens: string[] = [];
    let uploadMode: 'fail' | 'unauthorized' | 'ok' = 'fail';
    const recorders: Array<{
      state: string;
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null;
      onstop: (() => void) | null;
      start: () => void;
      stop: () => void;
    }> = [];

    class TestMediaRecorder {
      static isTypeSupported(): boolean {
        return true;
      }
      state = 'inactive';
      mimeType: string;
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_stream: unknown, options?: { mimeType?: string }) {
        this.mimeType = options?.mimeType || 'audio/webm;codecs=opus';
        recorders.push(this);
      }
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        queueMicrotask(() => this.onstop?.());
      }
    }

    class TestWebSocket {
      url: string;
      readyState = 0;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      private mode: 'fail' | 'unauthorized' | 'ok';
      constructor(url: string) {
        this.url = url;
        this.mode = uploadMode;
        webSocketUrls.push(url);
        queueMicrotask(() => {
          if (this.mode === 'ok') {
            this.readyState = 1;
            this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
          } else {
            this.onerror?.();
          }
        });
      }
      send(data: unknown): void {
        if (this.mode !== 'ok' || typeof data !== 'string') return;
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.type === 'start') {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'started' }) }));
        } else if (parsed.type === 'end') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({ type: 'saved', cardId: 'audio-retried', anchor: '0:01' })
            })
          );
        }
      }
      close(): void {
        this.readyState = 3;
      }
    }

    const track = {
      kind: 'audio',
      readyState: 'live',
      muted: false,
      enabled: true,
      addEventListener: () => undefined,
      getSettings: () => ({ sampleRate: 48000 }),
      stop() {
        this.readyState = 'ended';
      }
    };
    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track]
    };
    class TestAudioContext {
      state = 'running';
      sampleRate = 48000;
      destination = {};
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      async resume() {
        this.state = 'running';
      }
      async close() {
        this.state = 'closed';
      }
    }

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    vi.stubGlobal('MediaRecorder', TestMediaRecorder);
    vi.stubGlobal('AudioContext', TestAudioContext);
    vi.stubGlobal('WebSocket', TestWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: { headers?: Record<string, string> }) => {
        const token = init?.headers?.['x-studydesk-token'];
        if (typeof token === 'string') fetchTokens.push(token);
        if (uploadMode === 'ok') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ ok: true, cardId: 'audio-binary' })
          };
        }
        return {
          ok: false,
          status: uploadMode === 'unauthorized' ? 401 : 503,
          text: async () =>
            JSON.stringify({
              ok: false,
              error: uploadMode === 'unauthorized' ? 'missing or invalid token' : 'offline'
            })
        };
      })
    );
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (
            fn: (
              message: unknown,
              sender: unknown,
              sendResponse: (response: unknown) => void
            ) => unknown
          ) => {
            listeners.push(fn);
          }
        },
        sendMessage: async (message: { type?: string }) => {
          if (message && message.type === 'SD_BG_GET_UPLOAD_CONFIG') {
            return { ok: true, config: { ...settings } };
          }
          return { ok: true };
        }
      },
      storage: {
        local: {
          get: async (key: string) => ({ [key]: key === 'sd_settings' ? { ...settings } : null }),
          set: async (patch: Record<string, unknown>) => {
            if (patch.sd_settings && typeof patch.sd_settings === 'object') {
              Object.assign(settings, patch.sd_settings as Record<string, unknown>);
            }
          }
        }
      }
    });

    await import('../../extension/offscreen.js');

    const send = (message: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const listener = listeners[0];
        if (!listener) {
          resolve({ ok: false, error: 'no offscreen listener' });
          return;
        }
        listener({ target: 'offscreen', ...message }, {}, (response: unknown) =>
          resolve((response ?? {}) as Record<string, unknown>)
        );
      });

    return {
      send,
      settings,
      webSocketUrls,
      fetchTokens,
      setUploadMode: (mode) => {
        uploadMode = mode;
      },
      emitChunk: (text) => {
        const recorder = recorders[recorders.length - 1];
        if (!recorder) throw new Error('no recorder');
        recorder.ondataavailable?.({ data: new Blob([text], { type: recorder.mimeType }) });
      }
    };
  }

  async function startAndFailRecording(harness: OffscreenHarness, oldToken: string): Promise<void> {
    const started = await harness.send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-astra',
      tabId: 7,
      label: 'distill-audio-astra',
      ownerId: 'owner-astra',
      operationId: 'op-astra',
      segmentOperationIdPrefix: 'op-astra',
      meta: {
        sessionId: 'auto-1',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1',
        t: 10
      },
      config: { receiverUrl: harness.settings.receiverUrl, token: oldToken }
    });
    expect(started.ok).toBe(true);
    harness.emitChunk('AUDIO-SEGMENT-DATA');
    const stopped = await harness.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-astra',
      finalMetaPatch: { captions: [], captionIntervals: [] }
    });
    expect(stopped.ok).toBe(false);
    expect(Number(stopped.pendingUploads)).toBeGreaterThanOrEqual(1);
  }

  it('uses the rotated token for queued audio retries and never resends the enqueue token', async () => {
    const oldToken = '{{SECRET_oldaudio}}';
    const newToken = '{{SECRET_newaudio}}';
    const harness = await createOffscreenHarness(oldToken);
    await startAndFailRecording(harness, oldToken);

    // Rotate the pairing token on the same receiver port.
    harness.settings.token = newToken;
    harness.setUploadMode('ok');
    const wsBefore = harness.webSocketUrls.length;
    const fetchBefore = harness.fetchTokens.length;

    const retried = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retried.ok).toBe(true);
    expect(Number(retried.succeeded)).toBe(1);
    expect(Number(retried.pendingUploads)).toBe(0);

    const retryWsUrls = harness.webSocketUrls.slice(wsBefore);
    const retryFetchTokens = harness.fetchTokens.slice(fetchBefore);
    expect(retryWsUrls.length + retryFetchTokens.length).toBeGreaterThan(0);
    for (const url of retryWsUrls) {
      expect(url).not.toContain(oldToken);
      expect(url).toContain(encodeURIComponent(newToken));
    }
    for (const token of retryFetchTokens) {
      expect(token).not.toBe(oldToken);
    }
    // Zero sends of the old token after rotation.
    expect(retryWsUrls.filter((url) => url.includes(oldToken))).toHaveLength(0);
    expect(retryFetchTokens.filter((token) => token === oldToken)).toHaveLength(0);
  });

  it('stops retrying a credential that returned 401 until the token rotates', async () => {
    const tokenA = '{{SECRET_token401a}}';
    const tokenB = '{{SECRET_token401b}}';
    const harness = await createOffscreenHarness(tokenA);
    harness.setUploadMode('unauthorized');
    await startAndFailRecording(harness, tokenA);

    const wsBefore = harness.webSocketUrls.length;
    const fetchBefore = harness.fetchTokens.length;
    const blocked = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(blocked.ok).toBe(true);
    expect(Number(blocked.succeeded)).toBe(0);
    // The 401 was already observed during stop; nothing may be resent with
    // the same rejected credential.
    expect(harness.webSocketUrls.length).toBe(wsBefore);
    expect(harness.fetchTokens.length).toBe(fetchBefore);

    harness.settings.token = tokenB;
    harness.setUploadMode('ok');
    const recovered = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(recovered.ok).toBe(true);
    expect(Number(recovered.succeeded)).toBe(1);
    expect(
      harness.webSocketUrls
        .slice(wsBefore)
        .every((url) => !url.includes(tokenA) && url.includes(encodeURIComponent(tokenB)))
    ).toBe(true);
  });
});

describe('Astra Audit #01 — Material pack foreground_note privacy parity', () => {
  const SECRET_NOTE = 'SECRET_FOREGROUND_NOTE_DO_NOT_EXPORT';

  it('excludes the private foreground note by default and includes it only on explicit opt-in', async () => {
    const root = makeTempDir('studydesk-astra-export-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    new NotesVault(vaultRoot).init();
    const exportRoot = path.join(root, 'exports');
    const courseUrl = 'https://www.bilibili.com/video/BV1astra01';
    store.saveCard({
      id: '20261225-100000-astra',
      day: DAY,
      created: '2026-12-25T10:00:00+08:00',
      course: 'Astra 隐私课',
      courseUrl,
      anchorSeconds: 10,
      width: 640,
      height: 360,
      note: 'CARD_NOTE',
      png: TINY_PNG
    });
    store.saveLessonNote({
      courseUrl,
      courseTitle: 'Astra 隐私课',
      day: DAY,
      markdown: SECRET_NOTE
    });
    const api = createNotesApi({
      store,
      vaultRoot,
      defaultDay: () => DAY,
      exportRoot,
      apiBase: () => 'http://127.0.0.1:47821'
    });
    try {
      const defaultExport = api.exportPack({
        day: DAY,
        subject: '测试',
        course: 'Astra 隐私课',
        lesson: '第一讲'
      });
      expect(defaultExport.ok).toBe(true);
      const defaultSession = JSON.parse(
        fs.readFileSync(path.join(defaultExport.dir!, 'session.json'), 'utf8')
      ) as { foregroundNote?: string };
      expect(defaultSession.foregroundNote).toBeUndefined();
      expect(JSON.stringify(defaultSession)).not.toContain(SECRET_NOTE);
      const defaultTranscript = fs.readFileSync(
        path.join(defaultExport.dir!, 'transcript.md'),
        'utf8'
      );
      expect(defaultTranscript).not.toContain(SECRET_NOTE);
      expect(defaultTranscript).toContain('默认不写入素材包');

      const optedIn = api.exportPack({
        day: DAY,
        subject: '测试',
        course: 'Astra 隐私课',
        lesson: '第一讲',
        includeForegroundNote: true
      });
      expect(optedIn.ok).toBe(true);
      const optSession = JSON.parse(
        fs.readFileSync(path.join(optedIn.dir!, 'session.json'), 'utf8')
      ) as { foregroundNote?: string };
      expect(optSession.foregroundNote).toBe(SECRET_NOTE);
      const optTranscript = fs.readFileSync(path.join(optedIn.dir!, 'transcript.md'), 'utf8');
      expect(optTranscript).toContain(SECRET_NOTE);
      expect(optTranscript).not.toContain('默认不写入素材包');
    } finally {
      store.close();
    }
  });

  it('accepts include_foreground_note through /api/notes/export', async () => {
    const root = makeTempDir('studydesk-astra-export-http-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vaultRoot = path.join(root, 'vault');
    new NotesVault(vaultRoot).init();
    const exportRoot = path.join(root, 'exports');
    const courseUrl = 'https://www.bilibili.com/video/BV1astra02';
    store.saveCard({
      id: '20261225-100100-astra',
      day: DAY,
      created: '2026-12-25T10:01:00+08:00',
      course: 'Astra 隐私课 2',
      courseUrl,
      anchorSeconds: 10,
      width: 640,
      height: 360,
      note: 'CARD_NOTE',
      png: TINY_PNG
    });
    store.saveLessonNote({
      courseUrl,
      courseTitle: 'Astra 隐私课 2',
      day: DAY,
      markdown: SECRET_NOTE
    });
    const notes = createNotesApi({
      store,
      vaultRoot,
      defaultDay: () => DAY,
      exportRoot,
      apiBase: () => 'http://127.0.0.1:47821'
    });
    const token = '{{SECRET_exporthttp}}';
    const receiver = await createReceiver({
      token,
      port: 0,
      onCapture: () => ({ cardId: 'unused', anchor: '0:00' }),
      notes
    });
    try {
      const call = async (include: boolean) => {
        const res = await fetch(`${receiver.url}/api/notes/export`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-studydesk-token': token },
          body: JSON.stringify({
            day: DAY,
            subject: '测试',
            course: 'Astra 隐私课 2',
            lesson: '第二讲',
            ...(include ? { include_foreground_note: true } : {})
          })
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { dir: string };
      };

      const defaultExport = await call(false);
      expect(fs.readFileSync(path.join(defaultExport.dir, 'session.json'), 'utf8')).not.toContain(
        SECRET_NOTE
      );

      const opted = await call(true);
      expect(fs.readFileSync(path.join(opted.dir, 'session.json'), 'utf8')).toContain(SECRET_NOTE);
    } finally {
      await receiver.close();
      store.close();
    }
  });
});

describe('Astra Audit #01 — VPM audio placeholder cannot satisfy visual evidence', () => {
  it('rejects visual_supported evidence that cites an audio-only placeholder frame', async () => {
    const root = makeTempDir('studydesk-astra-vpm-placeholder-');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
    const service = new VpmService({
      store,
      vpmStore,
      imageProcessor: nodeImageProcessor,
      baseUrl: () => 'http://127.0.0.1:47821',
      exportRoot: path.join(root, 'exports'),
      nowSeconds: () => 1_767_000_000
    });
    const courseUrl = 'https://www.bilibili.com/video/BV1astra03';
    try {
      store.saveCard({
        id: '20261225-110000-visual',
        day: DAY,
        created: '2026-12-25T11:00:00+08:00',
        course: 'Astra VPM 课',
        courseUrl,
        anchorSeconds: 30,
        width: 320,
        height: 180,
        durationSeconds: 60,
        png: TINY_PNG
      });
      store.saveCard({
        id: '20261225-110000-audio',
        day: DAY,
        created: '2026-12-25T11:00:01+08:00',
        course: 'Astra VPM 课',
        courseUrl,
        anchorSeconds: 10,
        width: 0,
        height: 0,
        durationSeconds: 60,
        audioOnly: true,
        hasImage: false,
        audio: 'audio/astra.webm',
        png: AUDIO_PLACEHOLDER_PNG
      });
      // A legacy card that lacks audioOnly/hasImage flags but stores the exact
      // placeholder bytes must still be rejected by the byte-level check.
      store.saveCard({
        id: '20261225-110000-legacy',
        day: DAY,
        created: '2026-12-25T11:00:02+08:00',
        course: 'Astra VPM 课',
        courseUrl,
        anchorSeconds: 20,
        width: 320,
        height: 180,
        durationSeconds: 60,
        png: AUDIO_PLACEHOLDER_PNG
      });
      const packs = service.listPacks().packs;
      expect(packs).toHaveLength(1);
      const pack = packs[0]!.pack;

      const audioFrame = service.getFrameAt({
        pack,
        t: 10,
        resolution: 160,
        card_id: '20261225-110000-audio'
      });
      const audioArtifactId = (audioFrame.meta.artifact as { id: string }).id;
      expect(() =>
        service.recordEvidence({
          pack,
          claim: '把纯音频占位图当作画面证据',
          start: 10,
          assessment: 'visual_supported',
          artifact_ids: [audioArtifactId]
        })
      ).toThrow(/占位图|纯音频/);

      const legacyFrame = service.getFrameAt({
        pack,
        t: 20,
        resolution: 160,
        card_id: '20261225-110000-legacy'
      });
      const legacyArtifactId = (legacyFrame.meta.artifact as { id: string }).id;
      expect(() =>
        service.recordEvidence({
          pack,
          claim: '未标记但仍是占位图',
          start: 20,
          assessment: 'visual_supported',
          artifact_ids: [legacyArtifactId]
        })
      ).toThrow(/占位图|纯音频/);

      // A genuine sampled frame still certifies visual_supported.
      const realFrame = service.getFrameAt({
        pack,
        t: 30,
        resolution: 160,
        card_id: '20261225-110000-visual'
      });
      const realArtifactId = (realFrame.meta.artifact as { id: string }).id;
      const accepted = service.recordEvidence({
        pack,
        claim: '真实采样帧证据',
        start: 30,
        assessment: 'visual_supported',
        artifact_ids: [realArtifactId]
      });
      expect(accepted.duplicate).toBe(false);
    } finally {
      vpmStore.close();
      store.close();
    }
  });
});

describe('Astra Audit #01 — MCP export_material_pack foreground-note opt-in', () => {
  interface McpToolDefinition {
    name: string;
    description?: string;
    inputSchema?: {
      type?: string;
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
      additionalProperties?: boolean;
    };
  }

  it('exposes include_foreground_note in the tool schema and only forwards it when true', async () => {
    const requests: Array<{
      method: string;
      url: string;
      token: string | undefined;
      body: Record<string, unknown> | null;
    }> = [];
    const server = http.createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          token: req.headers['x-studydesk-token'] as string | undefined,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null
        });
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            dir: '/tmp/astra-export',
            files: ['session.json', 'transcript.md']
          })
        );
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const token = 'receiver-secret-token';
      const tools = createNoteTools({ apiUrl: `http://127.0.0.1:${port}`, token });
      const listResponse = (await handleRequest(
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        tools
      )) as { result: { tools: McpToolDefinition[] } };
      const exportTool = listResponse.result.tools.find(
        (tool) => tool.name === 'export_material_pack'
      );
      expect(exportTool).toBeTruthy();
      expect(exportTool?.description).toContain('include_foreground_note');
      expect(exportTool?.inputSchema?.properties?.include_foreground_note).toMatchObject({
        type: 'boolean',
        default: false
      });
      expect(
        String(exportTool?.inputSchema?.properties?.include_foreground_note?.description ?? '')
      ).toContain('foreground_note');
      expect(exportTool?.inputSchema?.required ?? []).not.toContain('include_foreground_note');
      expect(exportTool?.inputSchema?.additionalProperties).toBe(false);

      const callExport = async (args: Record<string, unknown>): Promise<void> => {
        const response = (await handleRequest(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'export_material_pack', arguments: args }
          },
          tools
        )) as { result?: { isError?: boolean } };
        expect(response.result?.isError).toBeUndefined();
      };
      const baseArgs = {
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        lesson: '12.2 二叉树的中序遍历',
        day: DAY
      };

      await callExport(baseArgs);
      expect(requests.at(-1)).toMatchObject({
        method: 'POST',
        url: '/api/notes/export',
        token,
        body: baseArgs
      });
      expect(requests.at(-1)?.body).not.toHaveProperty('includeForegroundNote');
      expect(requests.at(-1)?.body).not.toHaveProperty('include_foreground_note');

      await callExport({ ...baseArgs, include_foreground_note: true });
      expect(requests.at(-1)?.body).toMatchObject({
        ...baseArgs,
        includeForegroundNote: true
      });

      await callExport({ ...baseArgs, include_foreground_note: false });
      expect(requests.at(-1)?.body).not.toHaveProperty('includeForegroundNote');

      // Guide + initialize instructions must state the same privacy default.
      expect(STUDYDESK_MCP_INSTRUCTIONS).toContain('include_foreground_note=true');
      const guide = renderStudyDeskGuideMarkdown() as string;
      expect(guide).toContain('export_material_pack');
      expect(guide).toContain('foreground_note');
      expect(guide).toContain('include_foreground_note=true');
      const hints = STUDYDESK_GUIDE_HINTS as string[];
      expect(
        hints.some(
          (hint) =>
            hint.includes('export_material_pack') &&
            hint.includes('foreground_note') &&
            hint.includes('include_foreground_note=true')
        )
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
