import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import {
  ANKI_TSV_HEADER_LINES,
  DAY_MS,
  FLASHCARDS_IPC_CHANNELS,
  FSRS_45_WEIGHTS,
  FlashcardsService,
  MINUTE_MS,
  createFlashcardsPlugin,
  createFlashcardsRoutes,
  deriveDeckFromPath,
  escapeTsvField,
  extractAnchorSeconds,
  extractFlashcardTags,
  findColonSeparator,
  forgettingCurve,
  initialFsrsState,
  parseFlashcardsFromMarkdown,
  previewIntervals,
  registerFlashcardsIpc,
  scheduleCard,
  stableCardId,
  type FlashcardFsrsState,
  type FlashcardRating,
  type FlashcardRecord
} from '../../src/plugins/flashcards';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-flashcards-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const NOW = '2026-12-25T10:00:00.000Z';

interface FlashcardsFixture {
  root: string;
  dbPath: string;
  vaultDir: string;
  service: FlashcardsService;
  setNow: (value: Date | string) => void;
  close: () => void;
}

function setupService(name: string, initialNow: string = NOW): FlashcardsFixture {
  const root = path.join(tmpRoot, name);
  const dbPath = path.join(root, 'userdata', 'store', 'studydesk.db');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  let clock = new Date(initialNow);
  const service = new FlashcardsService({
    dbPath,
    userDataDir: path.join(root, 'userdata'),
    now: () => new Date(clock)
  });
  return {
    root,
    dbPath,
    vaultDir,
    service,
    setNow: (value) => {
      clock = new Date(value);
    },
    close: () => service.close()
  };
}

function writeVaultNote(vaultDir: string, relPath: string, content: string): string {
  const absolute = path.join(vaultDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
  return absolute;
}

function reviewCardState(overrides: Partial<FlashcardFsrsState> = {}): FlashcardFsrsState {
  return {
    state: 'review',
    stability: 10,
    difficulty: 5,
    elapsedDays: 10,
    scheduledDays: 10,
    reps: 2,
    lapses: 0,
    dueAt: NOW,
    lastReviewedAt: new Date(Date.parse(NOW) - 10 * DAY_MS).toISOString(),
    ...overrides
  };
}

function parseTsvRows(tsv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  while (index < tsv.length) {
    const char = tsv[index] ?? '';
    if (inQuotes) {
      if (char === '"') {
        if (tsv[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (char === '"' && field === '') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === '\t') {
      row.push(field);
      field = '';
      index += 1;
      continue;
    }
    if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
      continue;
    }
    field += char;
    index += 1;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function dataRows(tsv: string): string[][] {
  return parseTsvRows(tsv).filter((row) => !row[0]?.startsWith('#'));
}

async function startRouteServer(registry: EnumerableRouteRegistry): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const handled = await registry.match(req, res, url);
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function snapshotFiles(root: string): Array<{ relPath: string; bytes: string; mtimeMs: number }> {
  const results: Array<{ relPath: string; bytes: string; mtimeMs: number }> = [];
  const walk = (dir: string): void => {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
        continue;
      }
      const stat = fs.statSync(absolute);
      results.push({
        relPath: path.relative(root, absolute).split(path.sep).join('/'),
        bytes: fs.readFileSync(absolute).toString('base64'),
        mtimeMs: stat.mtimeMs
      });
    }
  };
  walk(root);
  return results;
}

describe('flashcards parser: Obsidian Spaced-Repetition syntax', () => {
  it('parses single-line :: cards with path-derived deck, source lines and normalized content', () => {
    const relPath = 'notes/数据结构/数据结构（第3版）/第1讲 树.md';
    const cards = parseFlashcardsFromMarkdown(
      '二叉树的遍历方式 :: 前序、中序、后序、层序\n中序遍历   ::   左 → 根 → 右\n',
      relPath
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      deck: '数据结构/数据结构（第3版）',
      kind: 'basic',
      front: '二叉树的遍历方式',
      back: '前序、中序、后序、层序',
      sourceRelPath: relPath,
      sourceLine: 1,
      anchorSeconds: null
    });
    expect(cards[1]).toMatchObject({
      front: '中序遍历',
      back: '左 → 根 → 右',
      sourceLine: 2
    });
    expect(cards[0]?.id).toMatch(/^fc_[0-9a-f]{24}$/);
    expect(cards[0]?.contentHash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('parses ::: bidirectional cards into a forward basic card and a reversed card', () => {
    const cards = parseFlashcardsFromMarkdown(
      '前序遍历 ::: 根 → 左 → 右',
      'notes/数据结构/第1讲.md'
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      kind: 'basic',
      front: '前序遍历',
      back: '根 → 左 → 右',
      sourceLine: 1
    });
    expect(cards[1]).toMatchObject({
      kind: 'reversed',
      front: '根 → 左 → 右',
      back: '前序遍历',
      sourceLine: 1
    });
    expect(cards[0]?.id).not.toBe(cards[1]?.id);
  });

  it('parses multi-line ? blocks with multi-line questions and answers ending at blanks or headings', () => {
    const markdown = [
      '第一行问题',
      '第二行问题',
      '?',
      '答案第一行',
      '答案第二行',
      '',
      '## 下一节',
      '',
      '什么是闭包',
      '?',
      '函数与其词法环境的组合',
      '',
      '尾随段落 :: 不是答案'
    ].join('\n');
    const cards = parseFlashcardsFromMarkdown(markdown, 'notes/计算机/JS/闭包.md');
    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatchObject({
      kind: 'basic',
      front: '第一行问题\n第二行问题',
      back: '答案第一行\n答案第二行',
      sourceLine: 1,
      deck: '计算机/JS'
    });
    expect(cards[1]).toMatchObject({
      front: '什么是闭包',
      back: '函数与其词法环境的组合',
      sourceLine: 9
    });
    expect(cards[0]?.back).not.toContain('尾随段落');
    expect(cards[2]).toMatchObject({
      front: '尾随段落',
      back: '不是答案',
      sourceLine: 13
    });
  });

  it('does not emit a ? block without an answer and does not swallow following cards', () => {
    const cards = parseFlashcardsFromMarkdown(
      '孤立的问句\n?\n\n紧随其后的卡 :: 答案',
      'notes/测试/块.md'
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ front: '紧随其后的卡', back: '答案', sourceLine: 4 });
  });

  it('parses ==cloze== lines under a #flashcards tag, one card per highlight', () => {
    const markdown = [
      '## 二叉树 #flashcards',
      '',
      '中序遍历顺序：==左 → 根 → 右==，时间复杂度 ==O(n)==。'
    ].join('\n');
    const cards = parseFlashcardsFromMarkdown(markdown, 'notes/数据结构/树/遍历.md');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      kind: 'cloze',
      front: '中序遍历顺序：[...]，时间复杂度 O(n)。',
      back: '左 → 根 → 右',
      sourceLine: 3,
      deck: '数据结构/树'
    });
    expect(cards[1]).toMatchObject({
      kind: 'cloze',
      front: '中序遍历顺序：左 → 根 → 右，时间复杂度 [...]。',
      back: 'O(n)',
      sourceLine: 3
    });
    expect(cards[0]?.id).not.toBe(cards[1]?.id);
  });

  it('skips cloze lines without a #flashcards tag unless clozeMode is enabled', () => {
    const markdown = '==动态规划== 的关键是状态转移方程。';
    expect(parseFlashcardsFromMarkdown(markdown, 'notes/算法/DP.md')).toHaveLength(0);
    const forced = parseFlashcardsFromMarkdown(markdown, 'notes/算法/DP.md', { clozeMode: true });
    expect(forced).toHaveLength(1);
    expect(forced[0]).toMatchObject({
      kind: 'cloze',
      front: '[...] 的关键是状态转移方程。',
      back: '动态规划'
    });
  });

  it('skips YAML frontmatter and backtick/tilde fenced code blocks', () => {
    const markdown = [
      '---',
      'title: 测试笔记',
      'fake :: frontmatter 不应解析',
      '---',
      '',
      '```',
      '代码 :: 不应解析',
      '问题',
      '?',
      '代码块答案',
      '```',
      '',
      '~~~markdown',
      '波浪线 :: 不应解析',
      '==围栏里也不挖空==',
      '~~~',
      '',
      '真实卡片 :: 真实答案'
    ].join('\n');
    const cards = parseFlashcardsFromMarkdown(markdown, 'notes/测试/围栏.md', { clozeMode: true });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ front: '真实卡片', back: '真实答案', sourceLine: 18 });
  });

  it('recognizes #flashcards/<学科>/<子牌组> in headings, standalone lines and inline card tags', () => {
    const markdown = [
      '## 第一节 #flashcards/专题/极限',
      '',
      '极限定义 :: ε-δ 语言',
      '',
      '#flashcards/专题/导数',
      '',
      '导数定义 :: 差商极限',
      '',
      '## 第二节',
      '',
      '无标签卡片 :: 回到文档默认牌组',
      '',
      '行内标签卡片 :: 仍有答案 #flashcards/专题/级数'
    ].join('\n');
    const cards = parseFlashcardsFromMarkdown(markdown, 'notes/数学/高数/第1讲.md');
    expect(cards.map((card) => card.deck)).toEqual([
      '专题/极限',
      '专题/导数',
      '专题/极限',
      '专题/级数'
    ]);
    expect(cards[3]).toMatchObject({ front: '行内标签卡片', back: '仍有答案' });
    expect(cards[0]?.sourceLine).toBe(3);
    expect(cards[1]?.sourceLine).toBe(7);
  });

  it('derives default decks from notes/<学科>/<课程>/ and handles shallow paths', () => {
    expect(deriveDeckFromPath('notes/数据结构/数据结构（第3版）/12.1 树-复习.md')).toBe(
      '数据结构/数据结构（第3版）'
    );
    expect(deriveDeckFromPath('notes/线性代数/第1讲.md')).toBe('线性代数');
    expect(deriveDeckFromPath('notes/单文件.md')).toBe('单文件');
    expect(deriveDeckFromPath('inbox/quick.md')).toBe('inbox');
    expect(deriveDeckFromPath('README.md')).toBe('README');
  });

  it('extracts [mm:ss], [hh:mm:ss], t=mm:ss and t=seconds lesson anchors', () => {
    expect(extractAnchorSeconds('[12:34] 什么是中序遍历')).toBe(754);
    expect(extractAnchorSeconds('复盘时间 [1:02:03] 处')).toBe(3723);
    expect(extractAnchorSeconds('讲解 t=12:34 的推导')).toBe(754);
    expect(extractAnchorSeconds('实验 t=95')).toBe(95);
    expect(extractAnchorSeconds('没有时间锚点')).toBeNull();

    const cards = parseFlashcardsFromMarkdown(
      '[05:30] 中序遍历\n?\n左 → 根 → 右，参考 [06:00]',
      'notes/数据结构/树/遍历.md'
    );
    expect(cards[0]?.anchorSeconds).toBe(330);
  });

  it('keeps content-addressed ids stable across inserted lines while sourceLine updates', () => {
    const original = '第一张 :: 答案一\n第二张 :: 答案二\n';
    const shifted = `新增前言一\n新增前言二\n新增前言三\n\n${original}`;
    const before = parseFlashcardsFromMarkdown(original, 'notes/学科/课程/讲次.md');
    const after = parseFlashcardsFromMarkdown(shifted, 'notes/学科/课程/讲次.md');
    expect(after.map((card) => card.id)).toEqual(before.map((card) => card.id));
    expect(after.map((card) => card.sourceLine)).toEqual([5, 6]);
    expect(after.map((card) => card.contentHash)).toEqual(before.map((card) => card.contentHash));
  });

  it('keeps the id when only the back changes, and updates contentHash', () => {
    const before = parseFlashcardsFromMarkdown('问题 :: 旧答案', 'notes/学科/课程/讲次.md');
    const after = parseFlashcardsFromMarkdown('问题 :: 新答案', 'notes/学科/课程/讲次.md');
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.contentHash).not.toBe(before[0]?.contentHash);
    expect(after[0]?.back).toBe('新答案');
    expect(stableCardId('notes/学科/课程/讲次.md', 'basic', '问题')).toBe(before[0]?.id);
  });

  it('deduplicates identical fronts deterministically with suffixed ids', () => {
    const markdown = '重复问题 :: 答案一\n重复问题 :: 答案二\n';
    const first = parseFlashcardsFromMarkdown(markdown, 'notes/学科/课程/重复.md');
    expect(first).toHaveLength(2);
    expect(first[0]?.id).not.toBe(first[1]?.id);
    expect(first[1]?.id).toBe(`${first[0]?.id}~2`);
    expect(first[0]?.back).toBe('答案一');
    expect(first[1]?.back).toBe('答案二');
    const second = parseFlashcardsFromMarkdown(markdown, 'notes/学科/课程/重复.md');
    expect(second.map((card) => card.id)).toEqual(first.map((card) => card.id));
  });

  it('ignores :: inside inline code spans and normalizes CRLF input', () => {
    const markdown = '用 `a::b` 连接 :: 答案\r\n`只有代码::不是分隔符`\r\n';
    const cards = parseFlashcardsFromMarkdown(markdown, 'notes/学科/课程/代码.md');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ front: '用 `a::b` 连接', back: '答案', sourceLine: 1 });
    expect(findColonSeparator('`a::b`')).toBeNull();
    expect(findColonSeparator('a ::: b')).toEqual({ index: 2, length: 3 });
    expect(findColonSeparator('a :: b')).toEqual({ index: 2, length: 2 });
  });

  it('extracts flashcard tags and strips inline tags cleanly', () => {
    const tags = extractFlashcardTags('标题 #flashcards/学科/树，尾巴 #flashcards');
    expect(tags.map((tag) => tag.deck)).toEqual(['学科/树', null]);
    expect(extractFlashcardTags('#flashcardsomething')).toEqual([]);
  });
});

describe('FSRS-4.5 scheduling engine', () => {
  it('initialFsrsState marks a new card due immediately with zeroed counters', () => {
    const state = initialFsrsState(NOW);
    expect(state).toEqual({
      state: 'new',
      stability: 0,
      difficulty: 0,
      elapsedDays: 0,
      scheduledDays: 0,
      reps: 0,
      lapses: 0,
      dueAt: NOW,
      lastReviewedAt: null
    });
  });

  it('previewIntervals returns four ascending button labels for a new card', () => {
    const preview = previewIntervals(initialFsrsState(NOW), NOW);
    expect(preview.map((item) => item.rating)).toEqual([1, 2, 3, 4]);
    expect(preview.map((item) => item.label)).toEqual(['10 分钟', '1 天', '4 天', '14 天']);
    expect(preview.map((item) => item.intervalMs)).toEqual([
      10 * MINUTE_MS,
      DAY_MS,
      4 * DAY_MS,
      14 * DAY_MS
    ]);
    for (let index = 1; index < preview.length; index += 1) {
      expect(preview[index]?.intervalMs).toBeGreaterThanOrEqual(
        preview[index - 1]?.intervalMs ?? 0
      );
    }
    expect(preview[0]?.dueAt).toBe(new Date(Date.parse(NOW) + 10 * MINUTE_MS).toISOString());
  });

  it('applies FSRS-4.5 initial stability and difficulty per rating on a new card', () => {
    const created = initialFsrsState(NOW);
    const again = scheduleCard(created, 1, NOW);
    expect(again).toMatchObject({
      state: 'learning',
      stability: FSRS_45_WEIGHTS[0],
      difficulty: 5.1618 + 2 * 1.2298,
      reps: 1,
      lapses: 1,
      elapsedDays: 0,
      scheduledDays: 10 / 1440,
      dueAt: new Date(Date.parse(NOW) + 10 * MINUTE_MS).toISOString(),
      lastReviewedAt: NOW
    });

    const hard = scheduleCard(created, 2, NOW);
    expect(hard.state).toBe('review');
    expect(hard.stability).toBeCloseTo(FSRS_45_WEIGHTS[1] ?? 0, 10);
    expect(hard.scheduledDays).toBe(1);
    expect(hard.lapses).toBe(0);

    const good = scheduleCard(created, 3, NOW);
    expect(good.state).toBe('review');
    expect(good.stability).toBeCloseTo(FSRS_45_WEIGHTS[2] ?? 0, 10);
    expect(good.difficulty).toBeCloseTo(5.1618, 6);
    expect(good.scheduledDays).toBe(4);
    expect(good.dueAt).toBe(new Date(Date.parse(NOW) + 4 * DAY_MS).toISOString());

    const easy = scheduleCard(created, 4, NOW);
    expect(easy.state).toBe('review');
    expect(easy.stability).toBeCloseTo(FSRS_45_WEIGHTS[3] ?? 0, 10);
    expect(easy.difficulty).toBeCloseTo(5.1618 - 1.2298, 6);
    expect(easy.scheduledDays).toBe(14);
    expect(easy.stability).toBeGreaterThan(good.stability);
    expect(easy.scheduledDays).toBeGreaterThan(good.scheduledDays);
  });

  it('keeps Again <= Hard <= Good <= Easy intervals for review cards and matches previewIntervals', () => {
    const card = reviewCardState();
    const now = new Date(NOW);
    const results: Array<{ rating: FlashcardRating; intervalMs: number; dueAt: string }> = [];
    for (const rating of [1, 2, 3, 4] as const) {
      const next = scheduleCard(card, rating, now);
      results.push({
        rating,
        intervalMs: Date.parse(next.dueAt) - now.getTime(),
        dueAt: next.dueAt
      });
    }
    for (let index = 1; index < results.length; index += 1) {
      expect(results[index]?.intervalMs ?? 0).toBeGreaterThanOrEqual(
        results[index - 1]?.intervalMs ?? 0
      );
    }
    expect(results[0]?.intervalMs).toBe(10 * MINUTE_MS);
    const preview = previewIntervals(card, now);
    expect(preview.map((item) => item.dueAt)).toEqual(results.map((item) => item.dueAt));
    expect(preview.map((item) => item.intervalMs)).toEqual(results.map((item) => item.intervalMs));
    expect(preview[0]?.label).toBe('10 分钟');
    expect(preview[1]?.label.endsWith('天')).toBe(true);
    expect(preview[2]?.label.endsWith('天')).toBe(true);
    expect(preview[3]?.label.endsWith('天')).toBe(true);
  });

  it('Again on a review card increments lapses, enters relearning, cuts stability and requeues in 10 minutes', () => {
    const now = new Date(NOW);
    const graduated = scheduleCard(initialFsrsState(NOW), 3, now);
    const dueAt = new Date(graduated.dueAt);
    const failed = scheduleCard({ ...graduated, state: 'review' }, 1, dueAt);
    expect(failed.state).toBe('relearning');
    expect(failed.lapses).toBe(1);
    expect(failed.reps).toBe(2);
    expect(failed.stability).toBeLessThan(graduated.stability * 0.5 + 1e-9);
    expect(failed.stability).toBeLessThan(graduated.stability);
    expect(failed.dueAt).toBe(new Date(dueAt.getTime() + 10 * MINUTE_MS).toISOString());
    expect(failed.scheduledDays).toBe(10 / 1440);
    expect(failed.lastReviewedAt).toBe(dueAt.toISOString());
    expect(failed.elapsedDays).toBeCloseTo(4, 6);
  });

  it('grows stability and intervals across consecutive Good reviews', () => {
    let card = scheduleCard(initialFsrsState(NOW), 3, new Date(NOW));
    const first = { ...card };
    card = scheduleCard(card, 3, new Date(card.dueAt));
    const second = { ...card };
    card = scheduleCard(card, 3, new Date(card.dueAt));
    const third = { ...card };

    expect(second.stability).toBeGreaterThan(first.stability);
    expect(third.stability).toBeGreaterThan(second.stability);
    expect(second.scheduledDays).toBeGreaterThan(first.scheduledDays);
    expect(third.scheduledDays).toBeGreaterThan(second.scheduledDays);
    expect(card.reps).toBe(3);
    expect(card.lapses).toBe(0);
    expect(third.stability).toBeGreaterThan(21);
  });

  it('clamps difficulty to [1, 10] under repeated Again or Easy ratings', () => {
    let againCard = reviewCardState({ difficulty: 9.5 });
    for (let index = 0; index < 12; index += 1) {
      againCard = scheduleCard(againCard, 1, new Date(NOW));
      expect(againCard.difficulty).toBeGreaterThanOrEqual(1);
      expect(againCard.difficulty).toBeLessThanOrEqual(10);
    }
    expect(againCard.difficulty).toBe(10);

    let easyCard = reviewCardState({ difficulty: 1.5 });
    for (let index = 0; index < 12; index += 1) {
      easyCard = scheduleCard(easyCard, 4, new Date(NOW));
      expect(easyCard.difficulty).toBeGreaterThanOrEqual(1);
      expect(easyCard.difficulty).toBeLessThanOrEqual(10);
    }
    expect(easyCard.difficulty).toBe(1);
  });

  it('keeps Hard and Good inside review while Easy extends beyond Good', () => {
    const card = reviewCardState({
      lastReviewedAt: new Date(Date.parse(NOW) - 10 * DAY_MS).toISOString()
    });
    const hard = scheduleCard(card, 2, NOW);
    const good = scheduleCard(card, 3, NOW);
    const easy = scheduleCard(card, 4, NOW);
    expect(hard.state).toBe('review');
    expect(good.state).toBe('review');
    expect(easy.state).toBe('review');
    expect(hard.scheduledDays).toBeLessThanOrEqual(good.scheduledDays);
    expect(good.scheduledDays).toBeLessThan(easy.scheduledDays);
    expect(hard.stability).toBeLessThan(good.stability);
    expect(good.stability).toBeLessThan(easy.stability);
  });

  it('uses short learning steps for Again/Hard and graduates with Good/Easy', () => {
    let card = scheduleCard(initialFsrsState(NOW), 1, NOW);
    expect(card.state).toBe('learning');
    const afterAgain = new Date(card.dueAt);
    const hardFromLearning = scheduleCard(card, 2, afterAgain);
    expect(hardFromLearning.state).toBe('learning');
    expect(hardFromLearning.dueAt).toBe(
      new Date(afterAgain.getTime() + 15 * MINUTE_MS).toISOString()
    );
    const goodFromLearning = scheduleCard(card, 3, afterAgain);
    expect(goodFromLearning.state).toBe('review');
    expect(goodFromLearning.scheduledDays).toBeGreaterThanOrEqual(1);
    const easyFromLearning = scheduleCard(card, 4, afterAgain);
    expect(easyFromLearning.state).toBe('review');
    expect(easyFromLearning.scheduledDays).toBeGreaterThan(goodFromLearning.scheduledDays);
    const preview = previewIntervals(card, afterAgain);
    expect(preview[0]?.intervalMs).toBe(10 * MINUTE_MS);
    expect(preview[1]?.intervalMs).toBe(15 * MINUTE_MS);
    expect(preview[2]?.intervalMs).toBeGreaterThanOrEqual(DAY_MS);
    expect(preview[3]?.intervalMs).toBeGreaterThan(preview[2]?.intervalMs ?? 0);
    card = goodFromLearning;
    expect(card.state).toBe('review');
  });

  it('keeps relearning short steps and graduates back into review without extra lapses', () => {
    const failed = scheduleCard(reviewCardState(), 1, NOW);
    expect(failed.state).toBe('relearning');
    expect(failed.lapses).toBe(1);
    const hard = scheduleCard(failed, 2, new Date(NOW));
    expect(hard.state).toBe('relearning');
    expect(hard.lapses).toBe(1);
    const good = scheduleCard(failed, 3, new Date(NOW));
    expect(good.state).toBe('review');
    expect(good.lapses).toBe(1);
    expect(failed.reps).toBe(3);
    expect(good.reps).toBe(4);
    expect(good.scheduledDays).toBeGreaterThanOrEqual(1);
    const easy = scheduleCard(failed, 4, new Date(NOW));
    expect(easy.state).toBe('review');
    expect(easy.scheduledDays).toBeGreaterThan(good.scheduledDays);
  });

  it('previewIntervals is pure and deterministic', () => {
    const card = reviewCardState();
    const snapshot = JSON.stringify(card);
    const first = previewIntervals(card, NOW);
    const second = previewIntervals(card, NOW);
    expect(second).toEqual(first);
    expect(JSON.stringify(card)).toBe(snapshot);
    expect(first).toHaveLength(4);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it('forgettingCurve returns 1 at zero elapsed, 0.9 at t = stability and decreases over time', () => {
    expect(forgettingCurve(0, 10)).toBe(1);
    expect(forgettingCurve(10, 10)).toBeCloseTo(0.9, 10);
    expect(forgettingCurve(20, 10)).toBeLessThan(forgettingCurve(10, 10));
    expect(forgettingCurve(5, 0)).toBe(0);
  });

  it('rejects invalid ratings and invalid dates', () => {
    const card = initialFsrsState(NOW);
    expect(() => scheduleCard(card, 5 as FlashcardRating, NOW)).toThrow(RangeError);
    expect(() => scheduleCard(card, 0 as FlashcardRating, NOW)).toThrow(RangeError);
    expect(() => scheduleCard(card, 3, 'not-a-date')).toThrow(RangeError);
    expect(() => previewIntervals(card, 'nope')).toThrow(RangeError);
  });

  it('never grows stability on repeated Again ratings', () => {
    let card = reviewCardState();
    const initialStability = card.stability;
    for (let index = 0; index < 4; index += 1) {
      const next = scheduleCard(card, 1, NOW);
      expect(next.stability).toBeLessThanOrEqual(card.stability);
      expect(next.lapses).toBe(card.lapses + 1);
      card = next;
    }
    expect(card.stability).toBeLessThan(initialStability);
    expect(card.lapses).toBe(4);
    expect(card.state).toBe('relearning');
  });
});

describe('FlashcardsService vault sync and sidecar store', () => {
  it('syncs notes/**/*.md incrementally and is idempotent on re-sync', () => {
    const fixture = setupService('sync-basic');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/数据结构/第1讲/树.md',
        '中序遍历 :: 左 → 根 → 右\n前序遍历 ::: 根 → 左 → 右\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/算法/第2讲/DP.md',
        '## 动态规划 #flashcards\n\n==状态转移== 是核心\n'
      );
      writeVaultNote(fixture.vaultDir, 'outside.md', '不该被扫描 :: 不应出现\n');
      writeVaultNote(fixture.vaultDir, 'notes/数据结构/notes.txt', '纯文本 :: 不应出现\n');

      const first = fixture.service.syncFromVault(fixture.vaultDir);
      expect(first).toEqual({
        scannedFiles: 2,
        added: 4,
        updated: 0,
        archived: 0,
        totalActive: 4
      });

      const cards = fixture.service.listCards();
      expect(cards).toHaveLength(4);
      const kinds = cards.map((card) => card.kind).sort();
      expect(kinds).toEqual(['basic', 'basic', 'cloze', 'reversed']);
      expect(cards.every((card) => card.state === 'new' && card.reps === 0)).toBe(true);
      expect(cards.every((card) => !card.archived)).toBe(true);
      expect(cards.some((card) => card.sourceRelPath === 'outside.md')).toBe(false);

      const second = fixture.service.syncFromVault(fixture.vaultDir);
      expect(second).toEqual({
        scannedFiles: 2,
        added: 0,
        updated: 0,
        archived: 0,
        totalActive: 4
      });
    } finally {
      fixture.close();
    }
  });

  it('supports single-file sync and archives only cards belonging to that file', () => {
    const fixture = setupService('sync-single-file');
    try {
      const noteA = writeVaultNote(fixture.vaultDir, 'notes/学科/课程/A.md', 'A卡片 :: 答案A\n');
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/B.md', 'B卡片 :: 答案B\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      const cardA = fixture.service.listCards().find((card) => card.front === 'A卡片');
      const cardB = fixture.service.listCards().find((card) => card.front === 'B卡片');
      expect(cardA && cardB).toBeTruthy();

      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/A.md', '新的A卡片 :: 新答案\n');
      const single = fixture.service.syncFromVault(fixture.vaultDir, {
        file: 'notes/学科/课程/A.md'
      });
      expect(single).toMatchObject({ scannedFiles: 1, added: 1, archived: 1, totalActive: 2 });
      expect(fixture.service.getCard(cardA?.id ?? '')?.archived).toBe(true);
      expect(fixture.service.getCard(cardB?.id ?? '')?.archived).toBe(false);

      fs.rmSync(noteA);
      const missing = fixture.service.syncFromVault(fixture.vaultDir, {
        file: 'notes/学科/课程/A.md'
      });
      expect(missing).toMatchObject({ scannedFiles: 0, archived: 1, totalActive: 1 });
      expect(fixture.service.getCard(cardB?.id ?? '')?.archived).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('preserves FSRS history by stable id when lines shift and the back text changes', () => {
    const fixture = setupService('sync-stable-history');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', '中序遍历 :: 左 → 根 → 右\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      const [card] = fixture.service.listCards();
      if (!card) throw new Error('card missing');
      const reviewed = fixture.service.submitReview({ cardId: card.id, rating: 3 });
      expect(reviewed.ok).toBe(true);
      expect(reviewed.card?.state).toBe('review');
      const stability = reviewed.card?.stability ?? 0;
      const dueAt = reviewed.card?.dueAt;

      fixture.setNow('2026-12-25T10:05:00.000Z');
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/讲次.md',
        ['新增的笔记标题', '', '一段新增说明', '', '中序遍历 :: 左子树 → 根 → 右子树'].join('\n')
      );
      const sync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(sync).toMatchObject({ added: 0, updated: 1, archived: 0, totalActive: 1 });

      const updated = fixture.service.getCard(card.id);
      expect(updated).not.toBeNull();
      expect(updated?.id).toBe(card.id);
      expect(updated?.sourceLine).toBe(5);
      expect(updated?.back).toBe('左子树 → 根 → 右子树');
      expect(updated?.contentHash).not.toBe(card.contentHash);
      expect(updated?.state).toBe('review');
      expect(updated?.stability).toBe(stability);
      expect(updated?.reps).toBe(1);
      expect(updated?.dueAt).toBe(dueAt);
    } finally {
      fixture.close();
    }
  });

  it('soft-archives removed cards, excludes them from due queues, and revives history when restored', () => {
    const fixture = setupService('sync-archive-revive');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/讲次.md',
        '保留卡片 :: 答案一\n会被删除 :: 答案二\n'
      );
      fixture.service.syncFromVault(fixture.vaultDir);
      const removed = fixture.service.listCards().find((card) => card.front === '会被删除');
      const kept = fixture.service.listCards().find((card) => card.front === '保留卡片');
      if (!removed || !kept) throw new Error('seed cards missing');
      const review = fixture.service.submitReview({ cardId: removed.id, rating: 3 });
      expect(review.ok).toBe(true);
      const beforeArchive = fixture.service.getCard(removed.id);
      expect(beforeArchive?.archived).toBe(false);

      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', '保留卡片 :: 答案一\n');
      const archiveSync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(archiveSync).toMatchObject({ archived: 1, totalActive: 1 });
      expect(fixture.service.getCard(removed.id)?.archived).toBe(true);
      expect(fixture.service.getCard(kept.id)?.archived).toBe(false);
      expect(fixture.service.listDueCards().map((card) => card.id)).toEqual([kept.id]);

      const archivedReview = fixture.service.submitReview({ cardId: removed.id, rating: 3 });
      expect(archivedReview.ok).toBe(false);
      expect(archivedReview.error).toBe('card is archived');

      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/讲次.md',
        '保留卡片 :: 答案一\n会被删除 :: 答案二\n'
      );
      const reviveSync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(reviveSync).toMatchObject({ added: 0, updated: 1, archived: 0, totalActive: 2 });
      const revived = fixture.service.getCard(removed.id);
      expect(revived?.archived).toBe(false);
      expect(revived?.state).toBe(beforeArchive?.state);
      expect(revived?.stability).toBe(beforeArchive?.stability);
      expect(revived?.reps).toBe(1);
      expect(fixture.service.listReviewLogs(removed.id)).toHaveLength(1);

      fixture.setNow('2026-12-30T10:00:00.000Z');
      expect(fixture.service.listDueCards().map((card) => card.id)).toContain(removed.id);
    } finally {
      fixture.close();
    }
  });

  it('full sync soft-archives cards from deleted files without double counting', () => {
    const fixture = setupService('sync-deleted-file');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/一.md', '片一 :: 答一\n');
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/二.md', '片二 :: 答二\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      fs.rmSync(path.join(fixture.vaultDir, 'notes', '学科', '课程', '一.md'));
      const sync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(sync).toMatchObject({
        scannedFiles: 1,
        added: 0,
        updated: 0,
        archived: 1,
        totalActive: 1
      });
      const archived = fixture.service
        .listCards({ includeArchived: true })
        .filter((c) => c.archived);
      expect(archived.map((card) => card.front)).toEqual(['片一']);
      const again = fixture.service.syncFromVault(fixture.vaultDir);
      expect(again).toMatchObject({ archived: 0, totalActive: 1 });
    } finally {
      fixture.close();
    }
  });

  it('listDueCards filters by deck (including sub-decks), limit and includeNew', () => {
    const fixture = setupService('due-filters');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/树.md',
        '#flashcards/学科/课程/树\n\n树卡一 :: 答一\n树卡二 :: 答二\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/图.md',
        '#flashcards/学科/课程/图\n\n图卡 :: 答图\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/其它/课程/章.md',
        '#flashcards/其它/课程\n\n其它卡 :: 答其它\n'
      );
      fixture.service.syncFromVault(fixture.vaultDir);
      expect(fixture.service.listCards()).toHaveLength(4);

      const bySubject = fixture.service.listDueCards({ deck: '学科' });
      expect(bySubject.map((card) => card.front).sort()).toEqual(['图卡', '树卡一', '树卡二']);
      const byDeck = fixture.service.listDueCards({ deck: '学科/课程' });
      expect(byDeck).toHaveLength(3);
      const limited = fixture.service.listDueCards({ deck: '学科', limit: 1 });
      expect(limited).toHaveLength(1);
      const nonNew = fixture.service.listDueCards({ includeNew: false });
      expect(nonNew).toHaveLength(0);

      const treeCard = fixture.service.listDueCards({ deck: '学科/课程/树' })[0];
      if (!treeCard) throw new Error('tree card missing');
      const reviewed = fixture.service.submitReview({ cardId: treeCard.id, rating: 3 });
      expect(reviewed.card?.state).toBe('review');
      expect(fixture.service.listDueCards({ deck: '学科/课程/树' }).map((c) => c.id)).not.toContain(
        treeCard.id
      );
      fixture.setNow('2026-12-30T10:00:00.000Z');
      expect(fixture.service.listDueCards({ includeNew: false }).map((c) => c.id)).toEqual([
        treeCard.id
      ]);
    } finally {
      fixture.close();
    }
  });

  it('getSummary and listDecks report totals, due counts, new cards, mastered and deck stats', () => {
    const fixture = setupService('summary-decks');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程A.md',
        '#flashcards/学科/课程A\n\nA卡一 :: 答一\nA卡二 :: 答二\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程B.md',
        '#flashcards/学科/课程B\n\nB卡 :: 答B\n'
      );
      fixture.service.syncFromVault(fixture.vaultDir);
      const empty = fixture.service.getSummary();
      expect(empty).toMatchObject({
        total: 3,
        dueToday: 3,
        newCards: 3,
        mastered: 0,
        learning: 0,
        review: 0,
        relearning: 0,
        archived: 0
      });
      expect(fixture.service.listDecks()).toEqual([
        {
          deck: '学科/课程A',
          total: 2,
          due: 2,
          newCount: 2,
          mastered: 0,
          learning: 0,
          review: 0,
          relearning: 0
        },
        {
          deck: '学科/课程B',
          total: 1,
          due: 1,
          newCount: 1,
          mastered: 0,
          learning: 0,
          review: 0,
          relearning: 0
        }
      ]);

      const cardA = fixture.service.listCards().find((card) => card.deck === '学科/课程A');
      if (!cardA) throw new Error('card A missing');
      fixture.service.submitReview({ cardId: cardA.id, rating: 3 });
      fixture.setNow('2026-12-29T10:00:00.000Z');
      fixture.service.submitReview({ cardId: cardA.id, rating: 3 });
      fixture.setNow('2027-01-13T10:00:00.000Z');
      const third = fixture.service.submitReview({ cardId: cardA.id, rating: 3 });
      expect(third.card?.stability).toBeGreaterThanOrEqual(21);

      const summary = fixture.service.getSummary();
      expect(summary.total).toBe(3);
      expect(summary.mastered).toBe(1);
      expect(summary.review).toBe(1);
      expect(summary.newCards).toBe(2);
      expect(summary.dueToday).toBe(2);
      expect(summary.decks[0]).toMatchObject({ deck: '学科/课程A', mastered: 1, review: 1 });
    } finally {
      fixture.close();
    }
  });

  it('submitReview updates FSRS state, writes the review log and returns next previews', () => {
    const fixture = setupService('submit-review');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', '问题 :: 答案\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      const card = fixture.service.listCards()[0];
      if (!card) throw new Error('card missing');

      const result = fixture.service.submitReview({
        cardId: card.id,
        rating: 3,
        elapsedMs: 12_000
      });
      expect(result.ok).toBe(true);
      expect(result.card).toMatchObject({
        id: card.id,
        state: 'review',
        reps: 1,
        lapses: 0,
        lastReviewedAt: NOW,
        dueAt: new Date(Date.parse(NOW) + 4 * DAY_MS).toISOString()
      });
      expect(result.card?.stability).toBeCloseTo(3.7145, 4);
      expect(result.appliedIntervalLabel).toBe('4 天');
      expect(result.review).toMatchObject({
        cardId: card.id,
        rating: 3,
        elapsedMs: 12_000,
        hesitated: false,
        prevStability: 0,
        nextStability: result.card?.stability,
        prevDueAt: card.dueAt,
        nextDueAt: result.card?.dueAt,
        reviewedAt: NOW
      });
      expect(result.preview).toHaveLength(4);
      expect(result.preview?.[0]?.intervalMs).toBe(10 * MINUTE_MS);
      for (let index = 1; index < (result.preview?.length ?? 0); index += 1) {
        expect(result.preview?.[index]?.intervalMs ?? 0).toBeGreaterThanOrEqual(
          result.preview?.[index - 1]?.intervalMs ?? 0
        );
      }
      expect(fixture.service.listReviewLogs(card.id)).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it('marks a review as hesitated when dwell time reaches the threshold', () => {
    const fixture = setupService('hesitation');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/讲次.md',
        '卡一 :: 答一\n卡二 :: 答二\n卡三 :: 答三\n'
      );
      fixture.service.syncFromVault(fixture.vaultDir);
      const [first, second, third] = fixture.service.listCards();
      if (!first || !second || !third) throw new Error('cards missing');

      const below = fixture.service.submitReview({
        cardId: first.id,
        rating: 3,
        elapsedMs: 44_999
      });
      expect(below.review?.hesitated).toBe(false);
      const atThreshold = fixture.service.submitReview({
        cardId: second.id,
        rating: 3,
        elapsedMs: 45_000
      });
      expect(atThreshold.review?.hesitated).toBe(true);
      const custom = fixture.service.submitReview({
        cardId: third.id,
        rating: 3,
        elapsedMs: 10_000,
        hesitationThresholdSeconds: 10
      });
      expect(custom.review?.hesitated).toBe(true);
      expect(fixture.service.listReviewLogs(second.id)[0]?.hesitated).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('rejects invalid review inputs and unknown or archived cards', () => {
    const fixture = setupService('review-validation');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', '卡 :: 答\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      const card = fixture.service.listCards()[0];
      if (!card) throw new Error('card missing');

      expect(fixture.service.submitReview({ cardId: '', rating: 3 }).ok).toBe(false);
      expect(
        fixture.service.submitReview({ cardId: card.id, rating: 5 as FlashcardRating }).ok
      ).toBe(false);
      const missing = fixture.service.submitReview({ cardId: 'fc_missing', rating: 3 });
      expect(missing).toMatchObject({ ok: false, error: 'card not found' });
      expect(fixture.service.getCard('fc_missing')).toBeNull();

      fs.rmSync(path.join(fixture.vaultDir, 'notes', '学科', '课程', '讲次.md'));
      fixture.service.syncFromVault(fixture.vaultDir);
      const archived = fixture.service.submitReview({ cardId: card.id, rating: 3 });
      expect(archived).toMatchObject({ ok: false, error: 'card is archived' });
    } finally {
      fixture.close();
    }
  });

  it('keeps the review log append-only and SQLite triggers reject UPDATE/DELETE', () => {
    const fixture = setupService('append-only');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', '卡 :: 答\n');
      fixture.service.syncFromVault(fixture.vaultDir);
      const card = fixture.service.listCards()[0];
      if (!card) throw new Error('card missing');
      fixture.service.submitReview({ cardId: card.id, rating: 3, elapsedMs: 1_000 });
      fixture.setNow('2026-12-29T10:00:00.000Z');
      fixture.service.submitReview({ cardId: card.id, rating: 3, elapsedMs: 2_000 });

      const logs = fixture.service.listReviewLogs(card.id);
      expect(logs).toHaveLength(2);
      expect(logs.map((log) => log.elapsedMs)).toEqual([1_000, 2_000]);
      expect(logs[1]?.prevStability).toBe(logs[0]?.nextStability);
      expect(logs[1]?.prevDueAt).toBe(logs[0]?.nextDueAt);

      const raw = new DatabaseSync(fixture.dbPath);
      try {
        expect(() =>
          raw.prepare('UPDATE flashcard_reviews SET rating = 4 WHERE id = ?').run(logs[0]?.id ?? '')
        ).toThrow(/append-only/);
        expect(() =>
          raw.prepare('DELETE FROM flashcard_reviews WHERE id = ?').run(logs[0]?.id ?? '')
        ).toThrow(/append-only/);
        const count = raw.prepare('SELECT COUNT(*) AS count FROM flashcard_reviews').get() as {
          count?: number;
        };
        expect(Number(count.count)).toBe(2);
      } finally {
        raw.close();
      }
    } finally {
      fixture.close();
    }
  });

  it('exportAnkiTsv emits Anki headers, deck/source tags and honors deck filters', () => {
    const fixture = setupService('anki-export');
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/树.md',
        '#flashcards/学科/课程/树\n\n[12:34] 树卡 :: 树答案\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/学科/课程/图.md',
        '#flashcards/学科/课程/图\n\n图卡 :: 图答案\n'
      );
      writeVaultNote(
        fixture.vaultDir,
        'notes/其它/课程/章.md',
        '#flashcards/其它/课程\n\n已归档卡 :: 答\n'
      );
      fixture.service.syncFromVault(fixture.vaultDir);
      const archivedCard = fixture.service.listCards().find((card) => card.front === '已归档卡');
      if (!archivedCard) throw new Error('archived seed missing');
      fs.rmSync(path.join(fixture.vaultDir, 'notes', '其它', '课程', '章.md'));
      fixture.service.syncFromVault(fixture.vaultDir);

      const tsv = fixture.service.exportAnkiTsv();
      expect(tsv.startsWith(`${ANKI_TSV_HEADER_LINES.join('\n')}\n`)).toBe(true);
      const rows = dataRows(tsv);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.length === 3)).toBe(true);
      expect(tsv).not.toContain('已归档卡');

      const treeRow = rows.find((row) => row[0]?.includes('树卡'));
      expect(treeRow).toBeTruthy();
      expect(treeRow?.[0]).toContain('[12:34] 树卡');
      expect(treeRow?.[2]).toContain('flashcards');
      expect(treeRow?.[2]).toContain('deck::学科::课程::树');
      expect(treeRow?.[2]).toContain('studydesk::source::notes/学科/课程/树.md::L3');
      expect(treeRow?.[2]).toContain('studydesk::anchor::12m34s');

      const filtered = fixture.service.exportAnkiTsv({ deck: '学科/课程/树' });
      expect(dataRows(filtered)).toHaveLength(1);
      const noSource = fixture.service.exportAnkiTsv({ includeSourceAnchor: false });
      expect(noSource).not.toContain('studydesk::source::');
      expect(noSource).not.toContain('studydesk::anchor::');
      expect(noSource).toContain('deck::学科::课程::树');
    } finally {
      fixture.close();
    }
  });

  it('exportAnkiTsv escapes tabs, newlines and quotes so fields round-trip', () => {
    const fixture = setupService('anki-escape');
    try {
      const markdown = [
        '问题\t含制表符 :: 普通答案',
        '',
        '多行问题',
        '?',
        '第一行\t含制表符',
        '第二行 "带引号"'
      ].join('\n');
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/转义.md', markdown);
      fixture.service.syncFromVault(fixture.vaultDir);
      const cards = fixture.service.listCards();
      expect(cards).toHaveLength(2);
      const tsv = fixture.service.exportAnkiTsv();
      expect(tsv).toContain('"问题\t含制表符"');
      expect(tsv).toContain('"第一行\t含制表符\n第二行 ""带引号"""');
      const rows = dataRows(tsv);
      expect(rows).toHaveLength(2);
      const multi = cards.find((card) => card.front === '多行问题');
      const row = rows.find((item) => item[0] === '多行问题');
      expect(row?.[1]).toBe(multi?.back);
      expect(row?.[1]).toBe('第一行\t含制表符\n第二行 "带引号"');
      const tabCard = cards.find((card) => card.front === '问题\t含制表符');
      expect(rows.some((item) => item[0] === tabCard?.front && item[1] === '普通答案')).toBe(true);
      expect(escapeTsvField('a"b')).toBe('"a""b"');
      expect(escapeTsvField('line1\r\nline2')).toBe('"line1\nline2"');
    } finally {
      fixture.close();
    }
  });

  it('never modifies Vault Markdown files across sync, review and export (bytes and mtime)', () => {
    const fixture = setupService('vault-immutable');
    try {
      const fixedTime = new Date('2026-01-01T00:00:00.000Z');
      const noteA = writeVaultNote(
        fixture.vaultDir,
        'notes/数据结构/第1讲/树.md',
        '#flashcards/数据结构/树\n\n中序遍历 :: 左 → 根 → 右\n==平衡因子== 用于旋转判断\n'
      );
      const noteB = writeVaultNote(
        fixture.vaultDir,
        'notes/算法/第2讲/DP.md',
        '状态转移 :: dp[i] = max(dp[i-1], dp[i-2] + a[i])\n'
      );
      fs.utimesSync(noteA, fixedTime, fixedTime);
      fs.utimesSync(noteB, fixedTime, fixedTime);
      const before = snapshotFiles(fixture.vaultDir);
      expect(before).toHaveLength(2);

      const sync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(sync.added).toBe(3);
      const cards = fixture.service.listCards();
      const review = fixture.service.submitReview({
        cardId: cards[0]?.id ?? '',
        rating: 3,
        elapsedMs: 5_000
      });
      expect(review.ok).toBe(true);
      const tsv = fixture.service.exportAnkiTsv();
      expect(tsv).toContain('中序遍历');
      fixture.service.syncFromVault(fixture.vaultDir, { file: 'notes/数据结构/第1讲/树.md' });
      fixture.service.syncFromVault(fixture.vaultDir);
      fixture.service.getSummary();
      fixture.service.listDecks();
      fixture.service.listDueCards();

      const after = snapshotFiles(fixture.vaultDir);
      expect(after).toEqual(before);
    } finally {
      fixture.close();
    }
  });

  it('skips assets and preserves cards when notes becomes a symlink', () => {
    const fixture = setupService('scan-root-safety');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/a.md', 'kept :: answer');
      writeVaultNote(fixture.vaultDir, 'notes/assets/private.md', 'secret :: answer');
      fixture.service.syncFromVault(fixture.vaultDir);
      expect(fixture.service.listCards().map((c) => c.front)).toEqual(['kept']);
      fs.renameSync(path.join(fixture.vaultDir, 'notes'), path.join(fixture.vaultDir, 'old-notes'));
      fs.mkdirSync(path.join(fixture.vaultDir, 'private'));
      fs.writeFileSync(path.join(fixture.vaultDir, 'private/private.md'), 'private :: answer');
      fs.symlinkSync(path.join(fixture.vaultDir, 'private'), path.join(fixture.vaultDir, 'notes'));
      expect(() => fixture.service.syncFromVault(fixture.vaultDir)).toThrow();
      expect(fixture.service.listCards().map((c) => c.front)).toEqual(['kept']);
    } finally {
      fixture.close();
    }
  });

  it('skips hidden directories and symlinks when scanning notes', () => {
    const fixture = setupService('scan-safety');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/正常.md', '正常卡 :: 答案\n');
      writeVaultNote(fixture.vaultDir, 'notes/.hidden/隐藏.md', '隐藏卡 :: 答案\n');
      const outside = path.join(fixture.root, 'outside-notes');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, '外部.md'), '外部卡 :: 答案\n', 'utf8');
      fs.symlinkSync(outside, path.join(fixture.vaultDir, 'notes', 'linked'));

      expect(() => fixture.service.syncFromVault(fixture.vaultDir)).toThrow(/Symlink/);
      fs.unlinkSync(path.join(fixture.vaultDir, 'notes', 'linked'));
      const sync = fixture.service.syncFromVault(fixture.vaultDir);
      expect(sync).toMatchObject({ scannedFiles: 1, added: 1, totalActive: 1 });
      expect(fixture.service.listCards().map((card) => card.front)).toEqual(['正常卡']);
    } finally {
      fixture.close();
    }
  });
});

describe('Flashcards HTTP routes', () => {
  it('serves summary, sync, due, review and Anki export end-to-end', async () => {
    const fixture = setupService('http-routes');
    const registry = new PluginRouteRegistry();
    registry.registerRoute(
      'flashcards',
      createFlashcardsRoutes(fixture.service, () => fixture.vaultDir)
    );
    const server = await startRouteServer(registry);
    try {
      writeVaultNote(
        fixture.vaultDir,
        'notes/数据结构/第1讲/树.md',
        '#flashcards/数据结构/树\n\n[01:00] 中序遍历 :: 左 → 根 → 右\n前序遍历 :: 根 → 左 → 右\n'
      );

      const summaryBefore = await fetch(`${server.url}/api/flashcards/summary`);
      expect(summaryBefore.status).toBe(200);
      const summaryBeforeBody = (await summaryBefore.json()) as {
        ok: boolean;
        summary: { total: number };
      };
      expect(summaryBeforeBody.ok).toBe(true);
      expect(summaryBeforeBody.summary.total).toBe(0);

      const syncResponse = await fetch(`${server.url}/api/flashcards/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(syncResponse.status).toBe(200);
      const syncBody = (await syncResponse.json()) as {
        ok: boolean;
        vaultRoot: string;
        result: { scannedFiles: number; added: number; totalActive: number };
      };
      expect(syncBody).toMatchObject({
        ok: true,
        vaultRoot: fixture.vaultDir,
        result: { scannedFiles: 1, added: 2, totalActive: 2 }
      });

      const dueResponse = await fetch(
        `${server.url}/api/flashcards/due?deck=${encodeURIComponent('数据结构/树')}&limit=10`
      );
      expect(dueResponse.status).toBe(200);
      const dueBody = (await dueResponse.json()) as {
        ok: boolean;
        total: number;
        cards: FlashcardRecord[];
      };
      expect(dueBody.total).toBe(2);
      const card = dueBody.cards.find((item) => item.front.includes('中序遍历'));
      if (!card) throw new Error('due card missing');
      expect(card.anchorSeconds).toBe(60);

      const reviewResponse = await fetch(`${server.url}/api/flashcards/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cardId: card.id, rating: 3, elapsedMs: 50_000 })
      });
      expect(reviewResponse.status).toBe(200);
      const reviewBody = (await reviewResponse.json()) as {
        ok: boolean;
        card: FlashcardRecord;
        review: { hesitated: boolean; rating: number };
        preview: unknown[];
      };
      expect(reviewBody.ok).toBe(true);
      expect(reviewBody.card.state).toBe('review');
      expect(reviewBody.review).toMatchObject({ hesitated: true, rating: 3 });
      expect(reviewBody.preview).toHaveLength(4);

      const dueNonNew = await fetch(`${server.url}/api/flashcards/due?includeNew=false`);
      const dueNonNewBody = (await dueNonNew.json()) as { total: number };
      expect(dueNonNewBody.total).toBe(0);

      const exportResponse = await fetch(
        `${server.url}/api/flashcards/export/anki?deck=${encodeURIComponent('数据结构/树')}`
      );
      expect(exportResponse.status).toBe(200);
      expect(exportResponse.headers.get('content-type')).toContain('text/tab-separated-values');
      expect(exportResponse.headers.get('content-disposition')).toContain('.tsv');
      const tsv = await exportResponse.text();
      expect(tsv).toContain('#separator:Tab');
      expect(tsv).toContain('中序遍历');
      expect(dataRows(tsv)).toHaveLength(2);
    } finally {
      await server.close();
      fixture.close();
    }
  });

  it('returns 400 for invalid route inputs and 404 for unknown flashcards endpoints', async () => {
    const fixture = setupService('http-errors');
    const registry = new PluginRouteRegistry();
    registry.registerRoute('flashcards', createFlashcardsRoutes(fixture.service));
    const server = await startRouteServer(registry);
    try {
      const badSync = await fetch(`${server.url}/api/flashcards/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vaultRoot: path.join(fixture.root, 'missing-vault') })
      });
      expect(badSync.status).toBe(400);
      const badSyncBody = (await badSync.json()) as { ok: boolean; error: string };
      expect(badSyncBody.ok).toBe(false);
      expect(badSyncBody.error).toContain('vault root');

      const noVault = await fetch(`${server.url}/api/flashcards/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(noVault.status).toBe(400);

      const badCloze = await fetch(`${server.url}/api/flashcards/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vaultRoot: fixture.vaultDir, clozeMode: 'yes' })
      });
      expect(badCloze.status).toBe(400);

      const badLimit = await fetch(`${server.url}/api/flashcards/due?limit=abc`);
      expect(badLimit.status).toBe(400);
      const badInclude = await fetch(`${server.url}/api/flashcards/due?includeNew=maybe`);
      expect(badInclude.status).toBe(400);

      const badReview = await fetch(`${server.url}/api/flashcards/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cardId: 'missing', rating: 9 })
      });
      expect(badReview.status).toBe(400);
      const badReviewBody = (await badReview.json()) as { ok: boolean; error: string };
      expect(badReviewBody.ok).toBe(false);

      const unknown = await fetch(`${server.url}/api/flashcards/nope`);
      expect(unknown.status).toBe(404);
      const other = await fetch(`${server.url}/api/other/thing`);
      expect(other.status).toBe(404);
    } finally {
      await server.close();
      fixture.close();
    }
  });
});

describe('Flashcards IPC and plugin factory', () => {
  it('registerFlashcardsIpc wires every flashcards:* channel and removes handlers on dispose', () => {
    const fixture = setupService('ipc');
    try {
      writeVaultNote(fixture.vaultDir, 'notes/学科/课程/讲次.md', 'IPC 卡 :: IPC 答案\n');
      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const removed: string[] = [];
      const ipcMain = {
        handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
          handlers.set(channel, listener);
        },
        removeHandler(channel: string): void {
          removed.push(channel);
          handlers.delete(channel);
        }
      };
      const invoke = (channel: string, ...args: unknown[]): unknown => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`no handler for ${channel}`);
        return handler({}, ...args);
      };

      const dispose = registerFlashcardsIpc(ipcMain, fixture.service, () => fixture.vaultDir);
      expect([...handlers.keys()].sort()).toEqual([...FLASHCARDS_IPC_CHANNELS].sort());

      const sync = invoke('flashcards:sync', {}) as { added: number; totalActive: number };
      expect(sync).toMatchObject({ added: 1, totalActive: 1 });
      const summary = invoke('flashcards:summary') as { total: number };
      expect(summary.total).toBe(1);
      const decks = invoke('flashcards:list-decks') as Array<{ deck: string; total: number }>;
      expect(decks).toEqual([
        {
          deck: '学科/课程',
          total: 1,
          due: 1,
          newCount: 1,
          mastered: 0,
          learning: 0,
          review: 0,
          relearning: 0
        }
      ]);
      const due = invoke('flashcards:list-due', { deck: '学科' }) as FlashcardRecord[];
      expect(due).toHaveLength(1);
      const cardId = due[0]?.id ?? '';
      expect(invoke('flashcards:get-card', cardId)).toMatchObject({ front: 'IPC 卡' });

      const review = invoke('flashcards:submit-review', {
        cardId,
        rating: 3,
        elapsedMs: 46_000
      }) as { ok: boolean; review: { hesitated: boolean } };
      expect(review.ok).toBe(true);
      expect(review.review.hesitated).toBe(true);
      const tsv = invoke('flashcards:export-anki') as string;
      expect(tsv).toContain('IPC 卡');
      const logs = invoke('flashcards:list-reviews', cardId) as unknown[];
      expect(logs).toHaveLength(1);

      removed.length = 0;
      dispose();
      expect(handlers.size).toBe(0);
      expect(removed.sort()).toEqual([...FLASHCARDS_IPC_CHANNELS].sort());
    } finally {
      fixture.close();
    }
  });

  it('createFlashcardsPlugin registers routes, shares the sidecar DB and closes on dispose', async () => {
    const root = path.join(tmpRoot, 'plugin-factory');
    const dbPath = path.join(root, 'store', 'studydesk.db');
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    writeVaultNote(vaultDir, 'notes/学科/课程/讲次.md', '插件卡 :: 插件答案\n');
    const routes = new PluginRouteRegistry();
    const logs: Array<{ type: string; data?: object }> = [];
    const context = {
      userDataDir: root,
      vaultRoot: vaultDir,
      store: { dbPath },
      routes,
      log: (type: string, data?: object) => logs.push({ type, data })
    } as unknown as PluginKernelContext;

    const plugin = createFlashcardsPlugin();
    expect(plugin.manifest).toMatchObject({
      id: 'flashcards',
      optional: true
    });
    expect(plugin.manifest.capabilities).toEqual(
      expect.arrayContaining(['obsidian-spaced-repetition', 'fsrs-4.5', 'anki-tsv-export'])
    );
    expect(routes.list()).toHaveLength(0);

    await plugin.init(context);
    expect(routes.list().map((route) => route.pluginId)).toEqual(['flashcards']);
    expect(logs.some((entry) => entry.type === 'flashcards-plugin-ready')).toBe(true);

    const sync = plugin.service.syncFromVault(vaultDir);
    expect(sync).toMatchObject({ added: 1, totalActive: 1 });
    const [card] = plugin.service.listDueCards();
    if (!card) throw new Error('plugin card missing');
    expect(plugin.service.submitReview({ cardId: card.id, rating: 3 }).ok).toBe(true);

    expect(fs.existsSync(dbPath)).toBe(true);
    await plugin.dispose?.();
    expect(() => plugin.service.getSummary()).toThrow(/not configured/);

    const raw = new DatabaseSync(dbPath);
    try {
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'flashcard%'")
        .all() as Array<{ name?: string }>;
      expect(tables.map((row) => row.name).sort()).toEqual([
        'flashcard_parse_map',
        'flashcard_reviews',
        'flashcards'
      ]);
      const journal = raw.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
      expect(String(journal.journal_mode).toLowerCase()).toBe('wal');
    } finally {
      raw.close();
    }
  });
});
