import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKbRoutes, KbStore } from '../../src/core/kbStore';
import { KbFtsWriter } from '../../src/core/kbFts';
import { StudyStore } from '../../src/entities/store/studyStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { handleDeskReceiverRoute } from '../../src/main/deskReceiverRoutes';
import { sanitizeUrlCredentialsInText } from '../../src/shared/url';
import {
  anchoredScrollFromImageRect,
  PdfDraftStore,
  pdfDraftKey,
  resolveCurrentPageText,
  shouldApplyExcerptReceipt
} from '../../src/renderer/src/modules/pdf/pdfWorkspaceState';

type Row = Record<string, unknown>;

const KEYWORD_CONFIG = {
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: 'keyword-only',
  dimensions: 3
};

const EMBEDDING_CONFIG = {
  enabled: true,
  baseUrl: 'https://embed.example.test/v1',
  apiKey: 'test-key-r2',
  model: 'mock-embed',
  dimensions: 3
};

let tmpRoot = '';

function writeNote(vaultRoot: string, relPath: string, body: string): string {
  const abs = path.join(vaultRoot, 'notes', relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `# ${path.basename(relPath, '.md')}\n\n${body}\n`, 'utf8');
  return abs;
}

function insertChunk(
  kb: KbStore,
  row: {
    id: string;
    kind: 'vault_note' | 'lesson_note' | 'transcript' | 'pdf_excerpt';
    title: string;
    content: string;
    sourcePath: string;
    vaultRootKey?: string | null;
    embedding?: number[] | null;
    model?: string;
    endpoint?: string;
  }
): void {
  const db = (kb as unknown as { db: DatabaseSync }).db;
  db.prepare(
    `INSERT INTO kb_chunks
       (id, kind, title, content, source_path, content_hash, vault_root_key,
        embedding_json, embedding_model, embedding_dimensions, embedding_endpoint,
        index_generation, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '2026-12-30T00:00:00.000Z')`
  ).run(
    row.id,
    row.kind,
    row.title,
    row.content,
    row.sourcePath,
    `hash-${row.id}`,
    row.vaultRootKey ?? null,
    row.embedding ? JSON.stringify(row.embedding) : null,
    row.embedding ? (row.model ?? EMBEDDING_CONFIG.model) : null,
    row.embedding ? row.embedding.length : null,
    row.embedding ? (row.endpoint ?? EMBEDDING_CONFIG.baseUrl) : null
  );
  // Mirror into FTS via KbFtsWriter so keyword queries exercise the exact FTS path.
  const rowid = Number(
    (
      db.prepare('SELECT rowid AS row_id FROM kb_chunks WHERE id = ?').get(row.id) as {
        row_id: number;
      }
    ).row_id
  );
  new KbFtsWriter(db).replace(rowid, row.id, `hash-${row.id}`, row.content);
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-r2-kb-desk-pdf-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('R2 #01 KBStore fail-closed vault isolation', () => {
  it('hides legacy NULL vault_note rows when active root is unknown and exposes rebuild signal', async () => {
    const kb = new KbStore(':memory:');
    kb.init();
    try {
      insertChunk(kb, {
        id: 'legacy-null-1',
        kind: 'vault_note',
        title: '旧版未标根笔记',
        content: '只有旧 NULL 行的秘密内容 legacyNullSecretToken',
        sourcePath: 'notes/legacy.md',
        vaultRootKey: null
      });
      insertChunk(kb, {
        id: 'lesson-1',
        kind: 'lesson_note',
        title: '随堂笔记',
        content: '根无关课程内容 rootIndependentLessonToken',
        sourcePath: 'lesson-note://l1'
      });

      expect(kb.getActiveVaultRootKey()).toBeNull();
      expect(kb.hasLegacyUnscopedVaultNotes()).toBe(true);
      expect((await kb.search('legacyNullSecretToken', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
      expect((await kb.search('rootIndependentLessonToken', 5, KEYWORD_CONFIG)).hits).toHaveLength(
        1
      );

      // Even after setting an active root, legacy NULL rows are never implicitly claimed.
      kb.setActiveVaultRoot(path.join(tmpRoot, 'vault-a'));
      expect((await kb.search('legacyNullSecretToken', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
      expect(kb.hasLegacyUnscopedVaultNotes()).toBe(true);
    } finally {
      kb.close();
    }
  });

  it('hides keyed vault_note rows for unknown roots and isolates per active root', async () => {
    const vaultA = path.join(tmpRoot, 'vault-a');
    const vaultB = path.join(tmpRoot, 'vault-b');
    fs.mkdirSync(vaultA, { recursive: true });
    fs.mkdirSync(vaultB, { recursive: true });
    const kb = new KbStore(':memory:');
    kb.init();
    try {
      kb.setActiveVaultRoot(vaultA);
      const keyA = kb.getActiveVaultRootKey()!;
      kb.setActiveVaultRoot(vaultB);
      const keyB = kb.getActiveVaultRootKey()!;
      kb.setActiveVaultRoot('');
      expect(kb.getActiveVaultRootKey()).toBeNull();

      insertChunk(kb, {
        id: 'va-1',
        kind: 'vault_note',
        title: 'A 笔记',
        content: '共同关键词 sharedVaultWord 属于库 A',
        sourcePath: 'notes/a.md',
        vaultRootKey: keyA
      });
      insertChunk(kb, {
        id: 'vb-1',
        kind: 'vault_note',
        title: 'B 笔记',
        content: '共同关键词 sharedVaultWord 属于库 B',
        sourcePath: 'notes/b.md',
        vaultRootKey: keyB
      });
      insertChunk(kb, {
        id: 'ln-1',
        kind: 'vault_note',
        title: 'NULL 笔记',
        content: '共同关键词 sharedVaultWord 无归属旧行',
        sourcePath: 'notes/old.md',
        vaultRootKey: null
      });

      // Unknown root -> fail-closed.
      expect((await kb.search('sharedVaultWord', 10, KEYWORD_CONFIG)).hits).toHaveLength(0);

      // Correct root -> only that vault's keyed rows.
      kb.setActiveVaultRoot(vaultA);
      const hitsA = (await kb.search('sharedVaultWord', 10, KEYWORD_CONFIG)).hits;
      expect(hitsA.map((hit) => hit.id)).toEqual(['va-1']);

      kb.setActiveVaultRoot(vaultB);
      const hitsB = (await kb.search('sharedVaultWord', 10, KEYWORD_CONFIG)).hits;
      expect(hitsB.map((hit) => hit.id)).toEqual(['vb-1']);
    } finally {
      kb.close();
    }
  });

  it('fails closed when rootKeysExist encounters a database error', async () => {
    const kb = new KbStore(':memory:');
    kb.init();
    try {
      insertChunk(kb, {
        id: 'err-null',
        kind: 'vault_note',
        title: '旧笔记',
        content: '异常探测标记 rootProbeErrorMarker',
        sourcePath: 'notes/err.md',
        vaultRootKey: null
      });
      const db = (kb as unknown as { db: DatabaseSync }).db;
      const originalPrepare = db.prepare.bind(db);
      vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        if (sql.includes('vault_root_key IS NOT NULL')) {
          throw new Error('simulated sqlite read error');
        }
        return originalPrepare(sql);
      });

      expect((kb as unknown as { rootKeysExist: () => boolean }).rootKeysExist()).toBe(true);
      expect((await kb.search('rootProbeErrorMarker', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
    } finally {
      kb.close();
    }
  });

  it('clears active root when createKbRoutes receives an empty vaultRoot', async () => {
    const kb = new KbStore(':memory:');
    kb.init();
    const vaultA = path.join(tmpRoot, 'route-vault');
    fs.mkdirSync(vaultA, { recursive: true });
    kb.setActiveVaultRoot(vaultA);
    const keyA = kb.getActiveVaultRootKey()!;
    insertChunk(kb, {
      id: 'route-a',
      kind: 'vault_note',
      title: '路由笔记',
      content: '路由屏蔽标记 routeVaultMarker',
      sourcePath: 'notes/r.md',
      vaultRootKey: keyA
    });

    const route = createKbRoutes(
      kb,
      () => KEYWORD_CONFIG,
      () => ({ store: {} as StudyStore, vaultRoot: '   ' })
    );
    const req = { method: 'GET' } as http.IncomingMessage;
    let payload = '';
    const res = {
      headersSent: false,
      writeHead: () => res,
      end: (chunk: string) => {
        payload = chunk;
      }
    } as unknown as http.ServerResponse;
    try {
      const handled = await route(req, res, new URL('http://127.0.0.1/api/kb/status'));
      expect(handled).toBe(true);
      expect(JSON.parse(payload).ok).toBe(true);
      expect(kb.getActiveVaultRootKey()).toBeNull();
      expect((await kb.search('routeVaultMarker', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
    } finally {
      kb.close();
    }
  });
});

describe('R2 #02 URL fragment OAuth credential redaction', () => {
  it('redacts sensitive fragment parameters while preserving ordinary anchors', () => {
    const mixed = [
      'oauth https://example.test/cb#access_token=sec_a&state=1',
      'id https://example.test/cb#id_token=sec_id&token=sec_t',
      'refresh https://example.test/cb#refresh_token=sec_r&code=sec_c',
      'session https://example.test/cb#session_id=sec_s&auth_key=sec_ak&sig=sec_sg',
      'spa https://example.test/#/cb?code=sec_spa&id=42',
      'keep1 https://example.test/doc#section-1',
      'keep2 https://example.test/watch#t=120',
      'keep3 https://example.test/#/learn/chapter-1',
      'keep4 https://example.test/doc#heading-2',
      'bare cb#access_token=sec_bare&state=2。'
    ].join(' ');
    const cleaned = sanitizeUrlCredentialsInText(mixed);
    for (const secret of [
      'sec_a',
      'sec_id',
      'sec_t',
      'sec_r',
      'sec_c',
      'sec_s',
      'sec_ak',
      'sec_sg',
      'sec_spa',
      'sec_bare'
    ]) {
      expect(cleaned).not.toContain(secret);
    }
    expect(cleaned).toContain('state=1');
    expect(cleaned).toContain('#section-1');
    expect(cleaned).toContain('#t=120');
    expect(cleaned).toContain('#/learn/chapter-1');
    expect(cleaned).toContain('#heading-2');
    expect(cleaned).toContain('id=42');
    expect(cleaned).toContain('state=2。');
  });

  it('keeps fragment credentials out of SQLite content, embedding requests, and hit snippets', async () => {
    const capturedBodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const bodyText = String(init?.body ?? '');
        capturedBodies.push(bodyText);
        const parsed = JSON.parse(bodyText) as { input: string[] };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] }))
            })
        } as Response;
      })
    );

    const store = new StudyStore(path.join(tmpRoot, 'store-frag'));
    store.init();
    const vault = path.join(tmpRoot, 'vault-frag');
    writeNote(
      vault,
      'oauth.md',
      '回调链接 fragMarker https://example.test/cb#access_token=secret_tok_999&state=1 以及锚点 https://example.test/doc#heading-2'
    );
    const kb = new KbStore(store.dbPath);
    kb.init();
    try {
      const reindexed = await kb.reindex({
        store,
        vaultRoot: vault,
        embeddingConfig: EMBEDDING_CONFIG
      });
      expect(reindexed.ok).toBe(true);

      // SQLite content
      const audit = new DatabaseSync(store.dbPath);
      const storedRows = audit
        .prepare("SELECT content FROM kb_chunks WHERE kind = 'vault_note'")
        .all() as Row[];
      audit.close();
      expect(storedRows.length).toBe(1);
      expect(String(storedRows[0]?.content)).not.toContain('secret_tok_999');
      expect(String(storedRows[0]?.content)).toContain('#heading-2');

      // Remote embedding request body (reindex)
      expect(capturedBodies.length).toBe(1);
      expect(capturedBodies[0]).not.toContain('secret_tok_999');
      expect(capturedBodies[0]).toContain('#heading-2');

      // Keyword search hit snippet
      const kwResult = await kb.search('fragMarker', 5, KEYWORD_CONFIG);
      expect(kwResult.hits).toHaveLength(1);
      expect(kwResult.hits[0]?.snippet).not.toContain('secret_tok_999');
      expect(kwResult.hits[0]?.snippet).toContain('#heading-2');

      // Query containing fragment token must also be sanitized before remote embedding fetch.
      await kb.search('https://example.test/cb#access_token=query_secret_888', 5, EMBEDDING_CONFIG);
      expect(capturedBodies.at(-1)).not.toContain('query_secret_888');

      // Dirty legacy row inserted directly into SQLite is also redacted on read.
      insertChunk(kb, {
        id: 'dirty-legacy-frag',
        kind: 'lesson_note',
        title: '旧标题 https://example.test/cb#id_token=legacy_title_tok',
        content: '旧脏行 dirtyFragMarker https://example.test/cb#refresh_token=legacy_body_tok',
        sourcePath: 'lesson-note://dirty'
      });
      const dirtyHit = (await kb.search('dirtyFragMarker', 5, KEYWORD_CONFIG)).hits[0];
      expect(dirtyHit?.title).not.toContain('legacy_title_tok');
      expect(dirtyHit?.snippet).not.toContain('legacy_body_tok');
    } finally {
      kb.close();
      store.close();
    }
  });
});

describe('R2 #03 Embedding search cancellation and active root switch', () => {
  it('does not issue a 400 retry fetch after cancelEmbedding or disabling embedding', async () => {
    const kb = new KbStore(':memory:');
    kb.init();
    const vault = path.join(tmpRoot, 'vault-r2-03');
    fs.mkdirSync(vault, { recursive: true });
    kb.setActiveVaultRoot(vault);
    insertChunk(kb, {
      id: 'vec-1',
      kind: 'vault_note',
      title: '向量笔记',
      content: 'cancelRetryMarker 内容',
      sourcePath: 'notes/vec.md',
      vaultRootKey: kb.getActiveVaultRootKey(),
      embedding: [1, 0, 0]
    });

    // Case 1: cancelEmbedding() called while first 400 request is in flight (even if fetch ignores AbortSignal).
    let fetchCalls = 0;
    let release400: (() => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetchCalls += 1;
        await new Promise<void>((resolve) => {
          release400 = resolve;
        });
        return {
          ok: false,
          status: 400,
          text: async () => 'dimensions not supported'
        } as Response;
      })
    );
    try {
      const searchPromise = kb.search('cancelRetryMarker', 5, EMBEDDING_CONFIG);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchCalls).toBe(1);
      kb.cancelEmbedding();
      release400?.();
      const result = await searchPromise;
      expect(fetchCalls).toBe(1);
      expect(result.mode).toBe('keyword');
      expect(result.hits[0]?.id).toBe('vec-1');

      // Case 2: disabling embedding via another search call aborts pending 400 without issuing a retry.
      fetchCalls = 0;
      const pending = kb.search('cancelRetryMarker', 5, EMBEDDING_CONFIG);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchCalls).toBe(1);
      await kb.search('cancelRetryMarker', 5, KEYWORD_CONFIG);
      release400?.();
      const cancelled = await pending;
      expect(fetchCalls).toBe(1);
      expect(cancelled.mode).toBe('keyword');
    } finally {
      release400?.();
      kb.close();
    }
  });

  it('discards stale vector hits when activeVaultRoot switches mid-flight', async () => {
    const vaultA = path.join(tmpRoot, 'switch-a');
    const vaultB = path.join(tmpRoot, 'switch-b');
    fs.mkdirSync(vaultA, { recursive: true });
    fs.mkdirSync(vaultB, { recursive: true });
    const kb = new KbStore(':memory:');
    kb.init();
    kb.setActiveVaultRoot(vaultA);
    const keyA = kb.getActiveVaultRootKey()!;
    kb.setActiveVaultRoot(vaultB);
    const keyB = kb.getActiveVaultRootKey()!;
    kb.setActiveVaultRoot(vaultA);

    insertChunk(kb, {
      id: 'old-root-a',
      kind: 'vault_note',
      title: 'A 笔记',
      content: 'switchToken 旧根 A 私有内容',
      sourcePath: 'notes/a.md',
      vaultRootKey: keyA,
      embedding: [1, 0, 0]
    });
    insertChunk(kb, {
      id: 'new-root-b',
      kind: 'vault_note',
      title: 'B 笔记',
      content: 'switchToken 新根 B 内容',
      sourcePath: 'notes/b.md',
      vaultRootKey: keyB,
      embedding: [0, 1, 0]
    });

    let releaseFetch: (() => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] })
        } as Response;
      })
    );
    try {
      const promise = kb.search('switchToken', 5, EMBEDDING_CONFIG);
      await new Promise((resolve) => setTimeout(resolve, 10));
      kb.setActiveVaultRoot(vaultB);
      releaseFetch?.();
      const result = await promise;
      expect(result.mode).toBe('keyword');
      expect(result.hits.map((hit) => hit.id)).toEqual(['new-root-b']);
      expect(result.hits.some((hit) => hit.id === 'old-root-a')).toBe(false);
    } finally {
      releaseFetch?.();
      kb.close();
    }
  });
});

describe('R2 #04 & #05 Desk internal lookup and mixed title redaction', () => {
  it('preserves full lesson identity internally while redacting outward DTOs', async () => {
    const desk = new StudyDeskHomeService({
      dbPath: path.join(tmpRoot, 'desk-r2-04.sqlite'),
      vaultRoot: path.join(tmpRoot, 'vault-desk')
    });
    try {
      const ep22Url = 'https://example.test/course?episode=22&access_token=desk_sec_22';
      const ep23Url = 'https://example.test/course?episode=23';
      const spaUrl = 'https://example.test/#/learn/lesson-2';
      const upserted = await desk.upsertItems({
        items: [
          { kind: 'web_video', sourceUrl: ep22Url, title: '第 22 集' },
          { kind: 'web_video', sourceUrl: ep23Url, title: '第 23 集' },
          { kind: 'web_video', sourceUrl: spaUrl, title: 'SPA 课程 2' }
        ]
      });
      expect(upserted.ok).toBe(true);
      if (!upserted.ok) return;
      const [id22, id23, idSpa] = upserted.results.map((r) => r.id!);

      const internal22 = desk.lookupStartItemInternal({ itemId: id22 });
      const internal23 = desk.lookupStartItemInternal({ itemId: id23 });
      const internalSpa = desk.lookupStartItemInternal({ itemId: idSpa });
      expect(internal22.ok && internal22.result?.rawSourceUrl).toBe(ep22Url);
      expect(internal23.ok && internal23.result?.rawSourceUrl).toBe(ep23Url);
      expect(internalSpa.ok && internalSpa.result?.rawSourceUrl).toBe(spaUrl);
      expect(internal22.ok && internal22.result?.canonicalSourceKey).toBe(
        'web:url:https://example.test/course?episode=22'
      );
      expect(internal23.ok && internal23.result?.canonicalSourceKey).toBe(
        'web:url:https://example.test/course?episode=23'
      );
      expect(internalSpa.ok && internalSpa.result?.canonicalSourceKey).toBe(
        'web:url:https://example.test/#/learn/lesson-2'
      );

      // Outward lookup and list projections remain strictly sanitized.
      const outward22 = desk.lookupStartItem({ itemId: id22 });
      expect(outward22.ok && outward22.item?.sourceUrl).toBe('https://example.test/course');
      expect(JSON.stringify(outward22)).not.toContain('desk_sec_22');
      expect(JSON.stringify(outward22)).not.toContain('rawSourceUrl');
      expect(JSON.stringify(outward22)).not.toContain('canonicalSourceKey');

      const outwardSpa = desk.lookupStartItem({ itemId: idSpa });
      expect(outwardSpa.ok && outwardSpa.item?.sourceUrl).toBe('https://example.test/');
      expect(JSON.stringify(outwardSpa)).not.toContain('lesson-2');
      expect(JSON.stringify(desk.listItems({ hidden: null }))).not.toContain('desk_sec_22');
    } finally {
      desk.close();
    }
  });

  it('sanitizes mixed and bare URL titles across insert, update, list, and receiver projections', async () => {
    const desk = new StudyDeskHomeService({
      dbPath: path.join(tmpRoot, 'desk-r2-05.sqlite'),
      vaultRoot: path.join(tmpRoot, 'vault-desk-05')
    });
    const mixedTitle =
      '课程 https://example.test/v?access_token=secret1&session_id=sid2#id_token=tok3';
    const bareUrlTitle =
      'https://alice:pw9@example.test/v?access_token=secret4&session_id=sid5#refresh_token=tok6';
    try {
      const inserted = await desk.upsertItems({
        items: [
          {
            kind: 'web_video',
            sourceUrl: 'https://example.test/watch?v=mixed1',
            title: mixedTitle
          },
          {
            kind: 'web_video',
            sourceUrl: 'https://example.test/watch?v=bare2',
            title: bareUrlTitle
          },
          {
            kind: 'todo',
            title: mixedTitle
          }
        ]
      });
      expect(inserted.ok).toBe(true);
      if (!inserted.ok) return;
      const firstId = inserted.results[0]!.id!;

      const listed = desk.listItems({ hidden: null });
      const listedJson = JSON.stringify(listed);
      for (const secret of ['secret1', 'sid2', 'tok3', 'secret4', 'sid5', 'tok6', 'alice:pw9']) {
        expect(listedJson).not.toContain(secret);
      }
      expect(listed.ok && listed.items.find((i) => i.id === firstId)?.title).toBe(
        '课程 https://example.test/v'
      );

      const updated = desk.updateMcpItem({
        id: firstId,
        title: '更新 https://example.test/u?access_token=upd1&session_id=upd2#auth_key=upd3'
      });
      expect(updated.ok).toBe(true);
      const updatedJson = JSON.stringify(updated);
      for (const secret of ['upd1', 'upd2', 'upd3']) {
        expect(updatedJson).not.toContain(secret);
      }
      expect(updated.ok && updated.item.title).toBe('更新 https://example.test/u');

      // Receiver route also sanitizes even if an underlying adapter returns an unsanitized title.
      const routeRes = await handleDeskReceiverRoute(
        '/api/desk/items/list',
        {},
        {
          listProjects: () => ({ ok: true, projects: [] }),
          upsertProject: () => ({ ok: true, project: {} }),
          listItems: () => ({
            ok: true,
            items: [
              {
                id: 'x',
                kind: 'todo',
                title: mixedTitle,
                sourceUrl: 'https://example.test/v?access_token=secret1'
              }
            ]
          }),
          upsertItems: () => ({ ok: true, results: [] }),
          reorderItems: () => ({ ok: true, itemIds: [] }),
          updateItem: () => ({ ok: true, item: {} })
        }
      );
      expect(routeRes?.status).toBe(200);
      const routeJson = JSON.stringify(routeRes?.body);
      expect(routeJson).not.toContain('secret1');
      expect(routeJson).not.toContain('sid2');
      expect(routeJson).not.toContain('tok3');
    } finally {
      desk.close();
    }
  });
});

describe('R2 #08, #10 & #12 PDF reader draft, zoom, and stale-text guards', () => {
  it('protects newer drafts from late clear calls and gates receipts by snapshot + draftRev', () => {
    const store = new PdfDraftStore();
    const key = pdfDraftKey('doc-r2', 1, 'v1');
    store.save(key, {
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      note: '提交中旧草稿',
      rev: 5
    });
    // User edits while save is in flight -> rev advances to 6.
    store.save(key, {
      box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      note: '用户新批注',
      rev: 6
    });
    // Late receipt for rev 5 must NOT delete rev 6.
    store.clear(key, 5);
    expect(store.get(key)?.note).toBe('用户新批注');
    // Receipt matching rev 6 clears it cleanly.
    store.clear(key, 6);
    expect(store.get(key)).toBeNull();

    expect(
      shouldApplyExcerptReceipt({
        currentRendered: { ok: true, docId: 'doc-r2', page: 1, sourceVersion: 'v1' },
        target: { docId: 'doc-r2', page: 1, sourceVersion: 'v1' },
        currentDraftRev: 5,
        submittedDraftRev: 5
      })
    ).toBe(true);
    // Editing on the same page invalidates the late receipt.
    expect(
      shouldApplyExcerptReceipt({
        currentRendered: { ok: true, docId: 'doc-r2', page: 1, sourceVersion: 'v1' },
        target: { docId: 'doc-r2', page: 1, sourceVersion: 'v1' },
        currentDraftRev: 6,
        submittedDraftRev: 5
      })
    ).toBe(false);
    // Flipping to page 2 invalidates page 1's late receipt (prevents flashing old errors on page 2).
    expect(
      shouldApplyExcerptReceipt({
        currentRendered: { ok: true, docId: 'doc-r2', page: 2, sourceVersion: 'v1' },
        target: { docId: 'doc-r2', page: 1, sourceVersion: 'v1' },
        currentDraftRev: 5,
        submittedDraftRev: 5
      })
    ).toBe(false);
  });

  it('computes post-zoom scroll from normalized image coords without double-counting scrollTop', () => {
    // Page 1000x1600 scrolled 500px down; pointer at clientY=200 (700px into page => ny=700/1600).
    // After 1 -> 1.1 zoom: height=1760, rect.top stays -500, anchor moves to -500 + 770 = 270.
    // Expected scrollTop = 500 + (270 - 200) = 570 (exact: (500+200)*1.1 - 200 = 570).
    const scrolled = anchoredScrollFromImageRect({
      scrollLeft: 0,
      scrollTop: 500,
      pointerClientX: 400,
      pointerClientY: 200,
      imageRectAfter: { left: 0, top: -500, width: 1100, height: 1760 },
      normalizedX: 400 / 1000,
      normalizedY: 700 / 1600
    });
    expect(scrolled).toEqual({ scrollLeft: 40, scrollTop: 570 });

    // Centered layout: pointer on center stays centered without horizontal drift.
    const centered = anchoredScrollFromImageRect({
      scrollLeft: 0,
      scrollTop: 0,
      pointerClientX: 500,
      pointerClientY: 300,
      imageRectAfter: { left: 140, top: 0, width: 720, height: 960 },
      normalizedX: 0.5,
      normalizedY: 0.25
    });
    expect(centered).toEqual({ scrollLeft: 0, scrollTop: 0 });

    // Fit-page to custom zoom transition aligns the saved normalized point under the cursor.
    const fitToCustom = anchoredScrollFromImageRect({
      scrollLeft: 0,
      scrollTop: 0,
      pointerClientX: 400,
      pointerClientY: 350,
      imageRectAfter: { left: 0, top: 0, width: 1100, height: 1540 },
      normalizedX: 0.3,
      normalizedY: 0.5
    });
    expect(fitToCustom).toEqual({ scrollLeft: 0, scrollTop: 420 });

    // Zero-size image rect leaves scroll unchanged.
    expect(
      anchoredScrollFromImageRect({
        scrollLeft: 12,
        scrollTop: 500,
        pointerClientX: 100,
        pointerClientY: 100,
        imageRectAfter: { left: 0, top: 0, width: 0, height: 0 },
        normalizedX: 0.5,
        normalizedY: 0.5
      })
    ).toEqual({ scrollLeft: 12, scrollTop: 500 });
  });

  it('blocks viewing/copying previous page text while a scanned page is loading', () => {
    const previousPage = { ok: true, docId: 'doc-1', page: 1, pageText: '第一页残留文字' };
    // While loading page 2, rendered snapshot is still page 1 -> must NOT expose text.
    expect(resolveCurrentPageText(true, previousPage, 'doc-1', 2)).toEqual({
      ready: false,
      text: ''
    });
    expect(resolveCurrentPageText(false, previousPage, 'doc-1', 2)).toEqual({
      ready: false,
      text: ''
    });
    expect(resolveCurrentPageText(true, previousPage, 'doc-1', 1)).toEqual({
      ready: false,
      text: ''
    });
    expect(resolveCurrentPageText(false, previousPage, 'doc-2', 1)).toEqual({
      ready: false,
      text: ''
    });
    // Once scanned page 2 finishes with empty text -> ready=true, text=''.
    expect(
      resolveCurrentPageText(false, { ok: true, docId: 'doc-1', page: 2, pageText: '   ' }, 'doc-1', 2)
    ).toEqual({ ready: true, text: '' });
    // Ready matching page with text.
    expect(resolveCurrentPageText(false, previousPage, 'doc-1', 1)).toEqual({
      ready: true,
      text: '第一页残留文字'
    });
  });

  it('wires latest refs, revision-gated clearing, post-layout zoom, and text guards in PdfPptModule', () => {
    const source = fs.readFileSync(
      path.resolve('src/renderer/src/modules/PdfPptModule.tsx'),
      'utf8'
    );
    expect(source).toContain('persistCurrentDraftRef.current();');
    expect(source).toContain('latestRenderedRef.current');
    expect(source).toContain('shouldApplyExcerptReceipt(');
    expect(source).toContain('draftStoreRef.current.clear(targetDraftKey, savedRev)');
    expect(source).toContain('anchoredScrollFromImageRect(');
    expect(source).toContain('resolveCurrentPageText(');
    expect(source).toContain('disabled={!pageTextReady}');
    expect(source).not.toContain('anchoredScrollAfterZoom(');
  });
});
