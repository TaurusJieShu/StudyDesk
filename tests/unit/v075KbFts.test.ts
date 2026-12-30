import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildKbFtsQuery,
  buildKbFtsTokenString,
  detectFts5,
  extractMatchSnippet,
  kbFtsIndexInSync,
  matchQueryTerms,
  normalizeBm25Score
} from '../../src/core/kbFts';
import { KbStore } from '../../src/core/kbStore';
import { StudyStore } from '../../src/entities/store/studyStore';

const DAY = '2026-12-25';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const KEYWORD_CONFIG = {
  enabled: false,
  baseUrl: '',
  apiKey: '',
  model: 'keyword-only',
  dimensions: 3
};

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

let tmpRoot: string;
let dbPath: string;
let store: StudyStore;
let vaultRoot: string;
let kb: KbStore;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function startServer(
  handler: (body: unknown, res: http.ServerResponse) => void
): Promise<TestServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        handler(parsed, res);
      } catch (error) {
        sendJson(res, 500, { error: String(error) });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const handle: TestServer = {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
  servers.push(handle);
  return handle;
}

function writeVaultNote(relPath: string, content: string): string {
  const abs = path.join(vaultRoot, 'notes', relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function inspectDb<T>(target: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(target);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function createPdfTables(target: string): void {
  inspectDb(target, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pdf_documents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        converted_pdf_path TEXT,
        page_count INTEGER NOT NULL DEFAULT 0,
        last_page INTEGER NOT NULL DEFAULT 1,
        source_fingerprint TEXT,
        preview_only INTEGER NOT NULL DEFAULT 0,
        page_count_unknown INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pdf_excerpts (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        page INTEGER NOT NULL,
        bbox_json TEXT NOT NULL,
        image_rel_path TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        quote_text TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        source_version TEXT
      );
    `);
  });
}

function insertPdfDocument(target: string, input: { id: string; title: string }): void {
  inspectDb(target, (db) => {
    db.prepare(
      `INSERT INTO pdf_documents
         (id, kind, title, subject, file_path, converted_pdf_path, page_count, last_page,
          created_at, updated_at)
       VALUES (?, 'pdf', ?, '', ?, NULL, 20, 1, ?, ?)`
    ).run(
      input.id,
      input.title,
      `/tmp/${input.id}.pdf`,
      '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z'
    );
  });
}

function insertPdfExcerpt(
  target: string,
  input: { id: string; docId: string; page: number; quote?: string; note?: string }
): void {
  inspectDb(target, (db) => {
    db.prepare(
      `INSERT INTO pdf_excerpts
         (id, doc_id, page, bbox_json, image_rel_path, note, quote_text, tags_json, created_at)
       VALUES (?, ?, ?, '{}', ?, ?, ?, '[]', ?)`
    ).run(
      input.id,
      input.docId,
      input.page,
      `assets/docs/${input.docId}/${input.id}.png`,
      input.note ?? '',
      input.quote ?? '',
      '2026-12-25T00:00:00.000Z'
    );
  });
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v075-fts-'));
  store = new StudyStore(path.join(tmpRoot, 'userdata', 'store'));
  store.init();
  dbPath = store.dbPath;
  vaultRoot = path.join(tmpRoot, 'vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  kb = new KbStore(dbPath);
  kb.init();
});

afterEach(async () => {
  kb.close();
  store.close();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.7.5 kbFts tokenizer, query planner and snippet window', () => {
  it('builds CJK unigram/bigram/trigram tokens and ordered FTS5 phrase queries', () => {
    const tokens = buildKbFtsTokenString('反向传播 gradient_descent').split(' ');
    expect(tokens).toEqual(
      expect.arrayContaining([
        '反',
        '向',
        '传',
        '播',
        '反向',
        '向传',
        '传播',
        '反向传',
        '向传播',
        'gradient_descent'
      ])
    );

    const plan = buildKbFtsQuery('反向传播');
    expect(plan).not.toBeNull();
    expect(plan?.match).toContain('"反向 向传 传播"');
    expect(plan?.match).toContain('"反向传 向传播"');
    expect(plan?.terms).toEqual(['反向传播']);

    const mixed = buildKbFtsQuery('注意力机制 BERT');
    expect(mixed?.match).toContain('"注意 意力 力机 机制"');
    expect(mixed?.match).toContain('"bert"');
    expect(mixed?.match).toContain(' OR ');

    // Punctuation/symbols only the legacy substring scorer understands.
    expect(buildKbFtsQuery('C++')).toBeNull();
    expect(buildKbFtsQuery('   ')).toBeNull();

    expect(normalizeBm25Score(-3)).toBeGreaterThan(normalizeBm25Score(-1));
    expect(normalizeBm25Score(-1)).toBeGreaterThan(0);
    expect(normalizeBm25Score(Number.NaN)).toBe(0);
  });

  it('extracts a centered context window around the first hit, skipping frontmatter', () => {
    const markdown = `---\nstudydesk: note\nsecret_meta: 不应出现\n---\n# 标题\n\n${'背景铺垫。'.repeat(40)}反向传播依赖链式法则。${'补充说明。'.repeat(40)}`;
    const snippet = extractMatchSnippet(markdown, '反向传播', 120);
    expect(snippet).toContain('反向传播');
    expect(snippet.length).toBeLessThanOrEqual(120);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toContain('secret_meta');
    expect(snippet).not.toContain('---');

    const english =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu targetkeyword omega sigma tau upsilon phi chi psi';
    const wordSnippet = extractMatchSnippet(english, 'targetkeyword', 56);
    expect(wordSnippet).toContain('targetkeyword');
    expect(wordSnippet.length).toBeLessThanOrEqual(56);
    const core = wordSnippet.replace(/^…/, '').replace(/…$/, '');
    const bodyWords = english.split(' ');
    for (const word of core.split(' ')) expect(bodyWords).toContain(word);

    const head = extractMatchSnippet('甲'.repeat(500), '不存在', 40);
    expect(head.length).toBeLessThanOrEqual(40);
    expect(head.endsWith('…')).toBe(true);

    expect(extractMatchSnippet('甲'.repeat(500), '甲', 5).length).toBeLessThanOrEqual(5);
    expect(extractMatchSnippet('---\nx: 1\n---\n短正文', '短正文', 180)).toBe('短正文');
    expect(extractMatchSnippet('', '反向传播')).toBe('');
  });

  it('reports the query terms that actually matched the chunk', () => {
    expect(matchQueryTerms('这段讲反向传播和梯度消失', '反向传播 梯度消失')).toEqual([
      '反向传播',
      '梯度消失'
    ]);
    expect(matchQueryTerms('只有反向传播', '反向传播 梯度消失')).toEqual(['反向传播']);
    expect(matchQueryTerms('无关内容', '反向传播')).toEqual([]);
  });

  it('detects the bundled SQLite FTS5 module', () => {
    const mem = new DatabaseSync(':memory:');
    try {
      expect(detectFts5(mem)).toBe(true);
    } finally {
      mem.close();
    }
  });
});

describe('v0.7.5 kb_chunks_fts lifecycle', () => {
  it('creates the FTS5 table and backfills legacy kb_chunks rows on init, idempotently', async () => {
    const legacyPath = path.join(tmpRoot, 'legacy-fts.db');
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE kb_chunks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_path TEXT NOT NULL,
        lesson_key TEXT,
        course_url TEXT,
        content_hash TEXT NOT NULL,
        embedding_json TEXT,
        embedding_model TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO kb_chunks (id, kind, title, content, source_path, content_hash, updated_at)
      VALUES
        ('legacy-1', 'vault_note', '旧笔记', '旧笔记正文：反向传播与链式法则。', 'notes/legacy-1.md', 'hash-1', '2026-12-24T00:00:00.000Z'),
        ('legacy-2', 'vault_note', '无关笔记', '这份笔记只讲红黑树。', 'notes/legacy-2.md', 'hash-2', '2026-12-24T00:00:00.000Z'),
        ('legacy-lesson', 'lesson_note', '课程笔记', '课程正文：反向传播与链式法则。', 'lesson-note://legacy-lesson', 'hash-3', '2026-12-24T00:00:00.000Z');
    `);
    legacy.close();

    const migrated = new KbStore(legacyPath);
    migrated.init();
    try {
      const status = migrated.getStatus(KEYWORD_CONFIG);
      expect(status.ftsEnabled).toBe(true);
      expect(status.chunkCount).toBe(3);
      expect(migrated.hasLegacyUnscopedVaultNotes()).toBe(true);
      const audit = inspectDb(legacyPath, (db) => ({
        rows: Number(
          (db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get() as { n: number }).n
        ),
        inSync: kbFtsIndexInSync(db)
      }));
      expect(audit).toEqual({ rows: 3, inSync: true });

      // R2 #01 fail-closed: legacy unscoped vault_note rows stay hidden until reindexed.
      const hit = await migrated.search('反向传播', 5, KEYWORD_CONFIG);
      expect(hit.hits).toHaveLength(1);
      expect(hit.hits[0]?.id).toBe('legacy-lesson');
      expect(hit.hits[0]?.kind).toBe('lesson_note');
      expect(hit.hits[0]?.snippet).toContain('反向传播');
      expect(hit.hits[0]?.matchedTerms).toContain('反向传播');
    } finally {
      migrated.close();
    }

    // A missing FTS row is detected and repaired at the next startup.
    inspectDb(legacyPath, (db) => {
      db.prepare('DELETE FROM kb_chunks_fts WHERE chunk_id = ?').run('legacy-lesson');
    });
    const reopened = new KbStore(legacyPath);
    reopened.init();
    try {
      expect(reopened.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);
      expect(inspectDb(legacyPath, (db) => kbFtsIndexInSync(db))).toBe(true);
      const hit = await reopened.search('反向传播', 5, KEYWORD_CONFIG);
      expect(hit.hits).toHaveLength(1);
      expect(hit.hits[0]?.id).toBe('legacy-lesson');
    } finally {
      reopened.close();
    }
  });
});

describe('v0.7.5 Chinese/code search precision and context snippets', () => {
  it('hits Chinese proper nouns and code identifiers via FTS5 with centered snippets', async () => {
    writeVaultNote(
      'ml/反向传播.md',
      `# 反向传播\n\n${'前言。'.repeat(80)}反向传播依靠链式法则逐层求导。${'后记。'.repeat(80)}`
    );
    writeVaultNote(
      'ds/二叉树.md',
      '# 二叉树\n\n中序遍历按左子树、根节点、右子树的顺序访问。红黑树通过旋转保持平衡。'
    );
    writeVaultNote(
      'ml/梯度.md',
      '# 梯度\n\n梯度消失会让深层网络难以训练，注意力机制可以缓解该问题。'
    );
    writeVaultNote(
      'code/hooks.md',
      '# Hooks\n\n在 React 中使用 useEffect 清理订阅；内部字段 named_option_flag 控制行为。'
    );

    const reindexed = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(reindexed.warning).toBeUndefined();
    expect(reindexed.status.ftsEnabled).toBe(true);

    for (const term of ['反向传播', '中序遍历', '二叉树', '红黑树', '梯度消失', '注意力机制']) {
      const result = await kb.search(term, 5, KEYWORD_CONFIG);
      expect(result.ok).toBe(true);
      expect(result.mode).toBe('keyword');
      expect(result.hits.length).toBeGreaterThan(0);
      const top = result.hits[0]!;
      expect(top.snippet).toContain(term);
      expect(top.snippet.length).toBeLessThanOrEqual(160);
      expect(top.matchedTerms).toContain(term);
      expect(top.score).toBe(1);
    }

    for (const term of ['useEffect', 'named_option_flag']) {
      const result = await kb.search(term, 5, KEYWORD_CONFIG);
      expect(result.hits.length).toBeGreaterThan(0);
      expect(result.hits[0]?.snippet).toContain(term);
      expect(result.hits[0]?.matchedTerms).toContain(term);
    }

    // Bigram/trigram phrases are order-sensitive: reversed characters must not match.
    const reversed = await kb.search('传播方向', 5, KEYWORD_CONFIG);
    expect(reversed.hits).toHaveLength(0);
  });

  it('keeps legacy keyword semantics for punctuation queries and supports single CJK chars', async () => {
    const notePath = writeVaultNote('misc.md', '# 杂项\n\nC++ 的实现细节与树的遍历。');
    expect(notePath).toBeTruthy();
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });

    const plus = await kb.search('C++', 5, KEYWORD_CONFIG);
    expect(plus.ok).toBe(true);
    expect(plus.hits.length).toBeGreaterThan(0);
    expect(plus.hits[0]?.snippet).toContain('C++');

    const singleChar = await kb.search('树', 5, KEYWORD_CONFIG);
    expect(singleChar.hits.length).toBeGreaterThan(0);
    expect(singleChar.hits[0]?.snippet).toContain('树');
  });

  it('derives anchorSeconds for transcript hits from the nearest [mm:ss] marker', async () => {
    store.saveCard({
      id: '20261225-090000-fts1',
      day: DAY,
      created: '2026-12-25T09:00:00+08:00',
      course: '数据结构 · 第 1 讲',
      courseUrl: 'https://www.bilibili.com/video/BV1anchorFts/',
      anchorSeconds: 1,
      width: 10,
      height: 10,
      png: TINY_PNG,
      transcript: [
        { time: 0, text: '先介绍课程安排' },
        { time: 65, text: '中序遍历先访问左子树' },
        { time: 130, text: '红黑树的旋转保持平衡' }
      ],
      transcriptSource: 'unit-test',
      audioWindowStart: 0
    });
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });

    const result = await kb.search('红黑树', 5, KEYWORD_CONFIG);
    const transcriptHit = result.hits.find((hit) => hit.kind === 'transcript');
    expect(transcriptHit).toBeDefined();
    expect(transcriptHit?.anchorSeconds).toBe(130);
    expect(transcriptHit?.docId).toBeNull();
    expect(transcriptHit?.page).toBeNull();
  });
});

describe('v0.7.5 PDF/PPT excerpt indexing', () => {
  it('indexes excerpts with docId/page/title metadata and ignores blank excerpts', async () => {
    createPdfTables(dbPath);
    insertPdfDocument(dbPath, { id: 'doc-grad', title: '梯度下降与反向传播讲义' });
    insertPdfDocument(dbPath, { id: 'doc-tree', title: '红黑树课件' });
    insertPdfExcerpt(dbPath, {
      id: 'exc-1',
      docId: 'doc-grad',
      page: 7,
      quote: '反向传播的核心是链式法则',
      note: '考试重点：梯度消失'
    });
    insertPdfExcerpt(dbPath, {
      id: 'exc-2',
      docId: 'doc-grad',
      page: 9,
      quote: '',
      note: '仅批注：学习率过大会导致震荡'
    });
    insertPdfExcerpt(dbPath, {
      id: 'exc-blank',
      docId: 'doc-grad',
      page: 10,
      quote: '   ',
      note: '  '
    });
    insertPdfExcerpt(dbPath, {
      id: 'exc-3',
      docId: 'doc-tree',
      page: 3,
      quote: '红黑树的旋转操作',
      note: ''
    });

    const reindexed = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(reindexed.warning).toBeUndefined();
    expect(reindexed.status.pdfExcerptCount).toBe(3);
    expect(reindexed.status.ftsEnabled).toBe(true);

    const quoteHit = (await kb.search('链式法则', 5, KEYWORD_CONFIG)).hits[0]!;
    expect(quoteHit.kind).toBe('pdf_excerpt');
    expect(quoteHit.title).toBe('梯度下降与反向传播讲义');
    expect(quoteHit.docId).toBe('doc-grad');
    expect(quoteHit.page).toBe(7);
    expect(quoteHit.snippet).toContain('链式法则');
    expect(quoteHit.matchedTerms).toContain('链式法则');

    const noteHit = (await kb.search('学习率过大', 5, KEYWORD_CONFIG)).hits[0]!;
    expect(noteHit.kind).toBe('pdf_excerpt');
    expect(noteHit.docId).toBe('doc-grad');
    expect(noteHit.page).toBe(9);
    expect(noteHit.snippet).toContain('学习率过大');

    const treeHit = (await kb.search('旋转操作', 5, KEYWORD_CONFIG)).hits[0]!;
    expect(treeHit.kind).toBe('pdf_excerpt');
    expect(treeHit.title).toBe('红黑树课件');
    expect(treeHit.page).toBe(3);

    const blank = await kb.search('exc-blank', 5, KEYWORD_CONFIG);
    expect(blank.hits).toHaveLength(0);
  });

  it('skips absent PDF tables gracefully and keeps FTS synced across edits/deletes', async () => {
    const notePath = writeVaultNote('plain.md', '# 普通笔记\n\n只包含反向传播。');
    const initial = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(initial.warning).toBeUndefined();
    expect(initial.status.pdfExcerptCount).toBe(0);

    createPdfTables(dbPath);
    insertPdfDocument(dbPath, { id: 'doc-1', title: '注意力机制论文' });
    insertPdfExcerpt(dbPath, {
      id: 'exc-1',
      docId: 'doc-1',
      page: 2,
      quote: '注意力机制的核心公式'
    });
    const withExcerpt = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(withExcerpt.status.pdfExcerptCount).toBe(1);
    expect((await kb.search('核心公式', 5, KEYWORD_CONFIG)).hits).toHaveLength(1);

    // Edit the excerpt and the Vault note: obsolete terms must leave the FTS index.
    inspectDb(dbPath, (db) => {
      db.prepare('UPDATE pdf_excerpts SET quote_text = ? WHERE id = ?').run(
        '梯度消失的缓解方法',
        'exc-1'
      );
    });
    writeVaultNote('plain.md', '# 普通笔记\n\n改为只包含红黑树。');
    const edited = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(edited.status.pdfExcerptCount).toBe(1);
    expect(inspectDb(dbPath, (db) => kbFtsIndexInSync(db))).toBe(true);
    expect((await kb.search('核心公式', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
    expect((await kb.search('反向传播', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
    expect((await kb.search('梯度消失', 5, KEYWORD_CONFIG)).hits.length).toBeGreaterThan(0);
    expect((await kb.search('红黑树', 5, KEYWORD_CONFIG)).hits.length).toBeGreaterThan(0);

    // Removing the excerpt and note prunes kb_chunks and kb_chunks_fts together.
    inspectDb(dbPath, (db) => {
      db.prepare('DELETE FROM pdf_excerpts WHERE id = ?').run('exc-1');
    });
    fs.rmSync(notePath, { force: true });
    const pruned = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(pruned.status.chunkCount).toBe(0);
    expect(pruned.status.pdfExcerptCount).toBe(0);
    expect(inspectDb(dbPath, (db) => kbFtsIndexInSync(db))).toBe(true);
    const ftsRows = inspectDb(dbPath, (db) =>
      Number((db.prepare('SELECT COUNT(*) AS n FROM kb_chunks_fts').get() as { n: number }).n)
    );
    expect(ftsRows).toBe(0);
  });
});

describe('v0.7.5 FTS degradation fallbacks', () => {
  it('falls back to legacy keyword scoring when FTS5 is disabled/unavailable', async () => {
    writeVaultNote('fallback.md', '# 回退\n\n反向传播与红黑树都需要掌握。');
    const fallbackPath = path.join(tmpRoot, 'kb-no-fts.db');
    const legacyKb = new KbStore({ dbPath: fallbackPath, disableFts: true });
    legacyKb.init();
    try {
      const reindexed = await legacyKb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG
      });
      expect(reindexed.ok).toBe(true);
      expect(reindexed.status.ftsEnabled).toBe(false);
      expect(reindexed.status.chunkCount).toBe(1);

      const result = await legacyKb.search('反向传播', 5, KEYWORD_CONFIG);
      expect(result.ok).toBe(true);
      expect(result.mode).toBe('keyword');
      expect(result.hits.length).toBeGreaterThan(0);
      expect(result.hits[0]?.snippet).toContain('反向传播');

      const table = inspectDb(fallbackPath, (db) =>
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_chunks_fts'")
          .get()
      );
      expect(table).toBeUndefined();
    } finally {
      legacyKb.close();
    }
  });

  it('keeps the old vault index when notes becomes a symlink', async () => {
    writeVaultNote('safe.md', '独特旧笔记内容');
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });
    fs.renameSync(path.join(vaultRoot, 'notes'), path.join(vaultRoot, 'old-notes'));
    fs.mkdirSync(path.join(vaultRoot, 'private'));
    fs.writeFileSync(path.join(vaultRoot, 'private', 'secret.md'), '独特私人秘密');
    fs.symlinkSync(path.join(vaultRoot, 'private'), path.join(vaultRoot, 'notes'));
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });
    expect((await kb.search('独特旧笔记', 5, KEYWORD_CONFIG)).hits.length).toBeGreaterThan(0);
    expect((await kb.search('独特私人秘密', 5, KEYWORD_CONFIG)).hits).toHaveLength(0);
  });

  it('degrades at runtime when the FTS table disappears after init', async () => {
    writeVaultNote('runtime.md', '# 运行时回退\n\n注意力机制与反向传播。');
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });
    expect(kb.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(true);

    inspectDb(dbPath, (db) => db.exec('DROP TABLE kb_chunks_fts'));

    const result = await kb.search('注意力机制', 5, KEYWORD_CONFIG);
    expect(result.ok).toBe(true);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.snippet).toContain('注意力机制');
    expect(kb.getStatus(KEYWORD_CONFIG).ftsEnabled).toBe(false);

    const reindexed = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(reindexed.ok).toBe(true);
    expect(reindexed.status.ftsEnabled).toBe(false);
    const stillSearchable = await kb.search('反向传播', 5, KEYWORD_CONFIG);
    expect(stillSearchable.hits.length).toBeGreaterThan(0);
  });
});

describe('v0.7.5 hybrid FTS + vector fusion', () => {
  it('fuses BM25 keyword recall with cosine scores and keeps unembedded keyword hits', async () => {
    let embeddingMode: 'ok' | 'fail' = 'ok';
    const server = await startServer((body, res) => {
      if (embeddingMode === 'fail') {
        sendJson(res, 500, { error: 'temporary embedding outage' });
        return;
      }
      const parsed = body as { input?: string[] };
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      const embeddingFor = (text: string): number[] =>
        text.includes('红黑树') ? [0, 1, 0] : [1, 0, 0];
      sendJson(res, 200, {
        data: inputs.map((text, index) => ({ index, embedding: embeddingFor(text) }))
      });
    });
    const config = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: 'test-key',
      model: 'mock-embed',
      dimensions: 3
    };

    writeVaultNote('kw.md', '# 关键词笔记\n\n反向传播通过链式法则计算梯度。');
    writeVaultNote('semantic.md', '# 语义笔记\n\n注意力机制可以聚焦关键信息。');
    writeVaultNote('other.md', '# 无关笔记\n\n红黑树通过旋转保持平衡。');

    const initial = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
    expect(initial.warning).toBeUndefined();
    expect(initial.status.embeddedChunkCount).toBe(3);

    // A new lesson note arrives while embeddings are unavailable → keyword-only chunk.
    store.saveLessonNote({
      courseUrl: 'https://www.bilibili.com/video/BV1hybridFts/',
      courseTitle: '新课 · 反向传播',
      day: DAY,
      markdown: '课程补充：反向传播在循环网络中沿时间展开。'
    });
    embeddingMode = 'fail';
    const partial = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
    expect(partial.warning).toContain('Embedding 索引失败');
    embeddingMode = 'ok';

    const result = await kb.search('反向传播', 10, config);
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('embedding');

    const keys = result.hits.map((hit) => `${hit.sourcePath}\u0000${hit.id}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(result.hits.length).toBeGreaterThanOrEqual(3);

    const keywordNote = result.hits.find((hit) => hit.sourcePath === 'notes/kw.md');
    expect(keywordNote).toBeDefined();
    expect(keywordNote?.mode).toBe('embedding');
    expect(keywordNote?.matchedTerms).toContain('反向传播');
    expect(keywordNote?.snippet).toContain('反向传播');

    const unembedded = result.hits.find((hit) => hit.kind === 'lesson_note');
    expect(unembedded).toBeDefined();
    expect(unembedded?.mode).toBe('keyword');
    expect(unembedded?.snippet).toContain('反向传播');
    expect(unembedded?.matchedTerms).toContain('反向传播');

    const semanticOnly = result.hits.find((hit) => hit.sourcePath === 'notes/semantic.md');
    expect(semanticOnly).toBeDefined();
    expect(semanticOnly?.mode).toBe('embedding');
    expect(semanticOnly?.matchedTerms).toEqual([]);

    // Vector + FTS keyword overlap ranks above purely semantic or purely keyword hits.
    expect(result.hits[0]?.sourcePath).toBe('notes/kw.md');
    for (let index = 1; index < result.hits.length; index += 1) {
      expect(result.hits[index - 1]!.score).toBeGreaterThanOrEqual(result.hits[index]!.score);
    }
  });
});
