import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { kbFtsIndexInSync } from '../../src/core/kbFts';
import { KbStore, KB_TRANSCRIPT_TIMEBASE_VERSION } from '../../src/core/kbStore';
import { StudyStore, type SaveCardInput } from '../../src/entities/store/studyStore';
import type { TranscriptSegment } from '../../src/entities/transcript/segment';
import { flashcardDueHint, HomeModule } from '../../src/renderer/src/modules/HomeModule';
import {
  clampCourseSplitRatio,
  COURSE_SPLIT_RATIOS_STORAGE_KEY,
  defaultCourseSplitRatios,
  loadCourseSplitRatios,
  normalizeCourseSplitRatios,
  resetCourseSplitRatio,
  resetCourseSplitRatioAndSave,
  saveCourseSplitRatios,
  setCourseSplitRatio,
  type CourseSplitRatioStorage
} from '../../src/renderer/src/modules/courseSplitState';
import type { AppState } from '../../src/shared/ipc';
import type { PluginHealth } from '../../src/shared/plugin';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const DAY = '2026-12-28';
const COURSE = '信号与系统';
const COURSE_URL = 'https://www.bilibili.com/video/BV1wave1timebase/';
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

type Row = Record<string, unknown>;

interface MemoryStorage extends CourseSplitRatioStorage {
  data: Map<string, string>;
  failReads: boolean;
  failWrites: boolean;
}

function createMemoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    failReads: false,
    failWrites: false,
    getItem(key: string): string | null {
      if (this.failReads) throw new Error('storage read denied');
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      if (this.failWrites) throw new Error('storage write denied');
      data.set(key, value);
    }
  };
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function transcriptChunkId(day: string, courseUrl: string): string {
  const key = `${day}\u0000${canonicalizeLessonUrl(courseUrl)}`;
  return sha256(`transcript\u0000${key}\u00000`).slice(0, 32);
}

function inspectDb<T>(target: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(target);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function createLegacyKbDb(
  dbPath: string,
  rows: Array<{
    id: string;
    kind: string;
    title: string;
    content: string;
    sourcePath: string;
    courseUrl: string | null;
    updatedAt?: string;
  }>
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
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
    `);
    const insert = db.prepare(
      `INSERT INTO kb_chunks
         (id, kind, title, content, source_path, lesson_key, course_url, content_hash, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`
    );
    for (const row of rows) {
      insert.run(
        row.id,
        row.kind,
        row.title,
        row.content,
        row.sourcePath,
        row.courseUrl,
        sha256(row.content),
        row.updatedAt ?? '2026-12-27T00:00:00.000Z'
      );
    }
  } finally {
    db.close();
  }
}

function transcriptRow(day: string, courseUrl: string, content: string) {
  const key = `${day}\u0000${canonicalizeLessonUrl(courseUrl)}`;
  return {
    id: transcriptChunkId(day, courseUrl),
    kind: 'transcript',
    title: `${COURSE} · ${day}`,
    content,
    sourcePath: `transcript://${encodeURIComponent(key)}`,
    courseUrl
  };
}

let tmpRoot: string;
let store: StudyStore;
let vaultRoot: string;
let kb: KbStore;

function saveCard(
  overrides: Partial<SaveCardInput> & { id: string; transcript?: TranscriptSegment[] }
): void {
  store.saveCard({
    day: DAY,
    created: '2026-12-28T09:00:00+08:00',
    course: COURSE,
    courseUrl: COURSE_URL,
    anchorSeconds: 0,
    width: 10,
    height: 10,
    png: TINY_PNG,
    ...overrides
  });
}

async function transcriptHit(query: string) {
  const result = await kb.search(query, 5, KEYWORD_CONFIG);
  expect(result.ok).toBe(true);
  return result.hits.find((hit) => hit.kind === 'transcript');
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-wave1-'));
  store = new StudyStore(path.join(tmpRoot, 'userdata', 'store'));
  store.init();
  vaultRoot = path.join(tmpRoot, 'vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  kb = new KbStore(store.dbPath);
  kb.init();
});

afterEach(() => {
  kb.close();
  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Wave 1 package C — KB transcript timebase mapping', () => {
  it('maps window-relative 600+12 and course-absolute 612 to 10:12 without double offset', async () => {
    saveCard({
      id: 'card-relative',
      courseUrl: 'https://www.bilibili.com/video/BV1relative/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptSource: 'whisper-cli · test',
      transcriptTimeBase: 'window_relative',
      transcript: [{ time: 12, text: '句内十二秒的相对记录' }]
    });
    saveCard({
      id: 'card-absolute',
      courseUrl: 'https://www.bilibili.com/video/BV1absolute/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptSource: 'whisper-cli · test',
      transcriptTimeBase: 'course_absolute',
      transcript: [{ time: 612, text: '六百一十二秒的绝对记录' }]
    });

    const reindexed = await kb.reindex({
      store,
      vaultRoot,
      embeddingConfig: KEYWORD_CONFIG
    });
    expect(reindexed.warning).toBeUndefined();
    expect(reindexed.status.transcriptTimebaseVersion).toBe(KB_TRANSCRIPT_TIMEBASE_VERSION);
    expect(reindexed.status.transcriptTimebaseStale).toBe(false);

    const relativeHit = await transcriptHit('句内十二秒');
    expect(relativeHit).toBeDefined();
    expect(relativeHit?.anchorSeconds).toBe(612);
    expect(relativeHit?.snippet).toContain('[10:12]');
    expect(relativeHit?.snippet).not.toContain('[0:12]');
    expect(relativeHit?.snippet).not.toContain('20:12');

    const absoluteHit = await transcriptHit('六百一十二秒');
    expect(absoluteHit).toBeDefined();
    expect(absoluteHit?.anchorSeconds).toBe(612);
    expect(absoluteHit?.snippet).toContain('[10:12]');
    expect(absoluteHit?.snippet).not.toContain('20:12');

    const versions = inspectDb(
      store.dbPath,
      (db) =>
        db
          .prepare("SELECT timebase_version FROM kb_chunks WHERE kind = 'transcript'")
          .all() as Row[]
    );
    expect(versions).toHaveLength(2);
    for (const row of versions) {
      expect(Number(row.timebase_version)).toBe(KB_TRANSCRIPT_TIMEBASE_VERSION);
    }
  });

  it('handles legacy absolute, legacy mixed and caption transcripts without double offset', async () => {
    saveCard({
      id: 'card-legacy-absolute',
      courseUrl: 'https://www.bilibili.com/video/BV1legacyAbs/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptSource: 'whisper-cli · legacy',
      transcript: [{ time: 612, text: '旧绝对记录不双加' }]
    });
    saveCard({
      id: 'card-legacy-mixed',
      courseUrl: 'https://www.bilibili.com/video/BV1legacyMix/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptSource: 'whisper-cli · legacy',
      transcript: [
        { time: 12, text: '混合旧相对句' },
        { time: 700, text: '混合旧绝对句' }
      ]
    });
    saveCard({
      id: 'card-caption',
      courseUrl: 'https://www.bilibili.com/video/BV1caption/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptSource: 'bilibili captions',
      transcript: [{ time: 612, text: '字幕绝对时间句' }]
    });
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });

    const legacyAbsolute = await transcriptHit('旧绝对记录不双加');
    expect(legacyAbsolute?.anchorSeconds).toBe(612);
    expect(legacyAbsolute?.snippet).toContain('[10:12]');

    const legacyRelative = await transcriptHit('混合旧相对句');
    expect(legacyRelative?.anchorSeconds).toBe(612);
    expect(legacyRelative?.snippet).toContain('[10:12]');

    const legacyAbsoluteMixed = await transcriptHit('混合旧绝对句');
    expect(legacyAbsoluteMixed?.anchorSeconds).toBe(700);
    expect(legacyAbsoluteMixed?.snippet).toContain('[11:40]');

    const caption = await transcriptHit('字幕绝对时间句');
    expect(caption?.anchorSeconds).toBe(612);
    expect(caption?.snippet).toContain('[10:12]');
  });

  it('keeps valid zero anchors; marks estimated/missing timebase and never jumps an unknown anchor', async () => {
    saveCard({
      id: 'card-zero-absolute',
      courseUrl: 'https://www.bilibili.com/video/BV1zeroAbs/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptTimeBase: 'course_absolute',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 0, text: '零秒开场的绝对记录' }]
    });
    saveCard({
      id: 'card-zero-window',
      courseUrl: 'https://www.bilibili.com/video/BV1zeroWin/',
      audioWindowStart: 0,
      audioDurationSeconds: 60,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 0, text: '零秒开场的窗口记录' }]
    });
    saveCard({
      id: 'card-no-timebase',
      courseUrl: 'https://www.bilibili.com/video/BV1noBase/',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 12, text: '缺少时基的近似句' }]
    });
    saveCard({
      id: 'card-estimated',
      courseUrl: 'https://www.bilibili.com/video/BV1estimated/',
      audioWindowStart: 0,
      audioDurationSeconds: 60,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 5, text: '估算时间的句子', timeEstimated: true }]
    });
    saveCard({
      id: 'card-missing-time',
      courseUrl: 'https://www.bilibili.com/video/BV1missingTime/',
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli',
      transcript: [
        { time: 5, text: '前一条五秒的句子' },
        { text: '没有时间的句子' } as TranscriptSegment,
        { time: -3, text: '负数时间的句子' }
      ]
    });
    await kb.reindex({ store, vaultRoot, embeddingConfig: KEYWORD_CONFIG });

    const zeroAbsolute = await transcriptHit('零秒开场的绝对记录');
    expect(zeroAbsolute?.anchorSeconds).toBe(0);
    expect(zeroAbsolute?.snippet).toContain('[0:00]');

    const zeroWindow = await transcriptHit('零秒开场的窗口记录');
    expect(zeroWindow?.anchorSeconds).toBe(0);
    expect(zeroWindow?.snippet).toContain('[0:00]');

    const noTimebase = await transcriptHit('缺少时基的近似句');
    expect(noTimebase).toBeDefined();
    expect(noTimebase?.snippet).toContain('≈');
    expect(noTimebase?.snippet).toContain('0:12');
    expect(noTimebase?.snippet).not.toContain('[0:12]');
    expect(noTimebase?.anchorSeconds).toBeNull();

    const estimated = await transcriptHit('估算时间的句子');
    expect(estimated).toBeDefined();
    expect(estimated?.snippet).toContain('[0:05 ≈]');
    expect(estimated?.anchorSeconds).toBe(5);

    const previous = await transcriptHit('前一条五秒的句子');
    expect(previous?.anchorSeconds).toBe(605);

    const missing = await transcriptHit('没有时间的句子');
    expect(missing?.snippet).toContain('[--:--]');
    expect(missing?.anchorSeconds).toBeNull();

    const negative = await transcriptHit('负数时间的句子');
    expect(negative?.snippet).toContain('[--:--]');
    expect(negative?.anchorSeconds).toBeNull();
  });

  it('flags a legacy index, reports stale status and repairs transcript drift on rebuild', async () => {
    saveCard({
      id: 'card-legacy-index',
      courseUrl: COURSE_URL,
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 12, text: '旧索引漂移的句子' }]
    });
    const legacyDbPath = path.join(tmpRoot, 'legacy-kb.sqlite');
    createLegacyKbDb(legacyDbPath, [
      transcriptRow(DAY, COURSE_URL, `# ${COURSE}（${DAY}）\n[0:12] 旧索引漂移的句子`)
    ]);
    const legacyKb = new KbStore(legacyDbPath);
    legacyKb.init();
    try {
      expect(legacyKb.isTranscriptTimebaseStale()).toBe(true);
      expect(legacyKb.getStatus(KEYWORD_CONFIG).transcriptTimebaseStale).toBe(true);
      expect(legacyKb.getStatus(KEYWORD_CONFIG).transcriptTimebaseVersion).toBe(
        KB_TRANSCRIPT_TIMEBASE_VERSION
      );

      const drifted = (await legacyKb.search('旧索引漂移', 5, KEYWORD_CONFIG)).hits[0];
      expect(drifted?.snippet).toContain('[0:12]');
      expect(drifted?.anchorSeconds).toBe(12);

      const rebuilt = await legacyKb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG
      });
      expect(rebuilt.status.transcriptTimebaseStale).toBe(false);
      expect(legacyKb.isTranscriptTimebaseStale()).toBe(false);

      const repaired = (await legacyKb.search('旧索引漂移', 5, KEYWORD_CONFIG)).hits[0];
      expect(repaired?.snippet).toContain('[10:12]');
      expect(repaired?.snippet).not.toContain('[0:12]');
      expect(repaired?.anchorSeconds).toBe(612);

      const audit = inspectDb(legacyDbPath, (db) => ({
        inSync: kbFtsIndexInSync(db),
        row: db
          .prepare("SELECT content, timebase_version FROM kb_chunks WHERE kind = 'transcript'")
          .get() as Row | undefined,
        meta: db
          .prepare("SELECT value FROM kb_meta WHERE key = 'transcript_timebase_version'")
          .get() as Row | undefined
      }));
      expect(audit.inSync).toBe(true);
      expect(String(audit.row?.content)).toContain('[10:12]');
      expect(Number(audit.row?.timebase_version)).toBe(KB_TRANSCRIPT_TIMEBASE_VERSION);
      expect(Number(audit.meta?.value)).toBe(KB_TRANSCRIPT_TIMEBASE_VERSION);
    } finally {
      legacyKb.close();
    }
  });

  it('runs a targeted transcript repair during a vault-only refresh without touching other kinds', async () => {
    saveCard({
      id: 'card-targeted-repair',
      courseUrl: COURSE_URL,
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptTimeBase: 'window_relative',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 12, text: '定向修复的句子' }]
    });
    const legacyDbPath = path.join(tmpRoot, 'legacy-vault-only.sqlite');
    createLegacyKbDb(legacyDbPath, [
      transcriptRow(DAY, COURSE_URL, `# ${COURSE}（${DAY}）\n[0:12] 定向修复的句子`),
      {
        id: 'lesson-note-kept',
        kind: 'lesson_note',
        title: '随堂笔记',
        content: '保留的随堂笔记内容',
        sourcePath: 'lesson-note://kept',
        courseUrl: COURSE_URL
      }
    ]);
    const legacyKb = new KbStore(legacyDbPath);
    legacyKb.init();
    try {
      expect(legacyKb.isTranscriptTimebaseStale()).toBe(true);
      const repaired = await legacyKb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG,
        vaultOnly: true
      });
      expect(repaired.status.transcriptTimebaseStale).toBe(false);

      const hit = (await legacyKb.search('定向修复', 5, KEYWORD_CONFIG)).hits[0];
      expect(hit?.snippet).toContain('[10:12]');
      expect(hit?.anchorSeconds).toBe(612);

      const kept = inspectDb(
        legacyDbPath,
        (db) =>
          db.prepare("SELECT content FROM kb_chunks WHERE id = 'lesson-note-kept'").get() as
            Row | undefined
      );
      expect(String(kept?.content)).toContain('保留的随堂笔记内容');
    } finally {
      legacyKb.close();
    }
  });

  it('stamps the timebase version even when legacy transcript content is already correct', async () => {
    saveCard({
      id: 'card-legacy-correct-content',
      courseUrl: COURSE_URL,
      audioWindowStart: 600,
      audioDurationSeconds: 120,
      transcriptTimeBase: 'course_absolute',
      transcriptSource: 'whisper-cli',
      transcript: [{ time: 612, text: '内容本来就正确的绝对句' }]
    });
    const legacyDbPath = path.join(tmpRoot, 'legacy-correct.sqlite');
    const expectedContent = `# ${COURSE}（${DAY}）\n[10:12] 内容本来就正确的绝对句`;
    createLegacyKbDb(legacyDbPath, [transcriptRow(DAY, COURSE_URL, expectedContent)]);
    const legacyKb = new KbStore(legacyDbPath);
    legacyKb.init();
    try {
      expect(legacyKb.isTranscriptTimebaseStale()).toBe(true);
      const before = inspectDb(
        legacyDbPath,
        (db) =>
          db
            .prepare(
              "SELECT content_hash, timebase_version FROM kb_chunks WHERE kind = 'transcript'"
            )
            .get() as Row
      );

      const rebuilt = await legacyKb.reindex({
        store,
        vaultRoot,
        embeddingConfig: KEYWORD_CONFIG
      });
      expect(rebuilt.status.transcriptTimebaseStale).toBe(false);

      const after = inspectDb(legacyDbPath, (db) => ({
        row: db
          .prepare("SELECT content_hash, timebase_version FROM kb_chunks WHERE kind = 'transcript'")
          .get() as Row,
        inSync: kbFtsIndexInSync(db)
      }));
      expect(String(after.row.content_hash)).toBe(String(before.content_hash));
      expect(Number(after.row.timebase_version)).toBe(KB_TRANSCRIPT_TIMEBASE_VERSION);
      expect(after.inSync).toBe(true);
      expect((await legacyKb.search('绝对句', 5, KEYWORD_CONFIG)).hits[0]?.anchorSeconds).toBe(612);
    } finally {
      legacyKb.close();
    }
  });

  it('does not mark an index without transcript rows as stale after migration', () => {
    const legacyDbPath = path.join(tmpRoot, 'legacy-notes-only.sqlite');
    createLegacyKbDb(legacyDbPath, [
      {
        id: 'vault-note-1',
        kind: 'vault_note',
        title: '旧笔记',
        content: '只有笔记的旧索引',
        sourcePath: 'notes/old.md',
        courseUrl: null
      }
    ]);
    const legacyKb = new KbStore(legacyDbPath);
    legacyKb.init();
    try {
      expect(legacyKb.isTranscriptTimebaseStale()).toBe(false);
      expect(legacyKb.getStatus(KEYWORD_CONFIG).transcriptTimebaseStale).toBe(false);
    } finally {
      legacyKb.close();
    }
  });
});

describe('Wave 1 HomeModule corrections', () => {
  const disabledPdfPlugin: PluginHealth = {
    id: 'pdf-ppt',
    name: 'PDF / PPT',
    version: '0.7.9',
    description: 'docs',
    state: 'disabled',
    optional: true,
    error: null,
    capabilities: [],
    updatedAt: '2026-12-28T00:00:00.000Z'
  };

  function renderHome(
    state: AppState,
    overrides: Partial<Parameters<typeof HomeModule>[0]> = {}
  ): string {
    return renderToStaticMarkup(
      createElement(HomeModule, {
        state,
        hiddenModules: [],
        plugins: [],
        onNavigate: () => {},
        onContinue: () => {},
        onOpenNote: () => {},
        onSearch: () => {},
        onOpenWeb: () => {},
        onOpenLocal: () => {},
        ...overrides
      })
    );
  }

  const baseState = {
    course: { url: '', title: '', lastCourseUrl: 'https://example.com/lesson' },
    notes: [{ title: '最近笔记', relPath: 'note.md', updatedAt: '2026-12-28' }],
    tasks: []
  } as unknown as AppState;

  it('hides the document quick link when the pdf module is hidden or disabled', () => {
    const visible = renderHome(baseState);
    expect(visible).toContain('研习案头');
    expect(visible).toContain('>文档<');
    expect(visible).toContain('>练习<');

    const hidden = renderHome(baseState, { hiddenModules: ['pdf'] });
    expect(hidden).not.toContain('>文档<');
    expect(hidden).toContain('>练习<');
    expect(hidden).not.toContain('· ·');

    const pluginDisabled = renderHome(baseState, { plugins: [disabledPdfPlugin] });
    expect(pluginDisabled).not.toContain('>文档<');
    expect(pluginDisabled).toContain('>练习<');
  });

  it('drops legacy task counters and never starts playback from the desk shell', () => {
    const state = {
      ...baseState,
      tasks: [
        {
          id: 't-ready',
          title: '可立即蒸馏任务',
          status: 'ready_for_agent',
          updatedAt: '2026-12-28T01:00:00Z'
        },
        {
          id: 't-queued',
          title: '后台排队任务',
          status: 'queued',
          updatedAt: '2026-12-28T02:00:00Z'
        },
        {
          id: 't-preparing',
          title: '后台准备任务',
          status: 'preparing',
          updatedAt: '2026-12-28T03:00:00Z'
        },
        {
          id: 't-done',
          title: '已蒸馏任务',
          status: 'distilled',
          updatedAt: '2026-12-28T04:00:00Z'
        }
      ]
    } as unknown as AppState;
    const html = renderHome(state);
    expect(html).toContain('研习案头');
    expect(html).toContain('继续学习');
    for (const removed of [
      '项待蒸馏',
      '可立即蒸馏任务',
      '后台排队任务',
      '后台准备任务',
      '已蒸馏任务',
      '篇笔记',
      '份文档',
      '打开 PDF / PPT'
    ]) {
      expect(html).not.toContain(removed);
    }
    expect(html).not.toMatch(/<video\b|<audio\b|<iframe\b/i);
    expect(html).not.toMatch(/\bautoplay\b/i);

    const source = fs.readFileSync(path.resolve('src/renderer/src/modules/HomeModule.tsx'), 'utf8');
    expect(source).not.toContain('openCourse');
    expect(source).not.toContain('flashcards');
    expect(source).not.toContain('listDocuments');
  });

  it('keeps the flashcard hint honest about living in the Vault without adding charts or streaks', () => {
    expect(flashcardDueHint(3)).toBe('3 张闪卡今日到期');
    expect(flashcardDueHint(3)).not.toMatch(/直接|打开|抽屉/);
    const html = renderHome(baseState);
    expect(html).not.toMatch(/热力图|打卡|周报|统计图/);
    expect(html).not.toContain('闪卡');
  });
});

describe('Wave 1 package F — courseSplitState pure logic', () => {
  it('exposes horizontal 0.56 and vertical 0.58 defaults independently', () => {
    expect(defaultCourseSplitRatios()).toEqual({ horizontal: 0.56, vertical: 0.58 });
    expect(clampCourseSplitRatio('horizontal', 0.5)).toBe(0.5);
    expect(clampCourseSplitRatio('vertical', 0.5)).toBe(0.5);
  });

  it('clamps ratios to per-orientation bounds and rounds to two decimals', () => {
    expect(clampCourseSplitRatio('horizontal', 0.1)).toBe(0.25);
    expect(clampCourseSplitRatio('horizontal', 0.95)).toBe(0.78);
    expect(clampCourseSplitRatio('vertical', 0.1)).toBe(0.28);
    expect(clampCourseSplitRatio('vertical', 0.95)).toBe(0.78);
    expect(clampCourseSplitRatio('horizontal', 0.5678)).toBe(0.57);
    expect(clampCourseSplitRatio('vertical', 0.281)).toBe(0.28);
    expect(clampCourseSplitRatio('horizontal', Number.NaN)).toBe(0.56);
    expect(clampCourseSplitRatio('vertical', Number.POSITIVE_INFINITY)).toBe(0.58);
    expect(clampCourseSplitRatio('horizontal', 'not-a-number')).toBe(0.56);
    expect(clampCourseSplitRatio('vertical', true)).toBe(0.58);
  });

  it('persists ratios per orientation and reloads them', () => {
    const storage = createMemoryStorage();
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.56, vertical: 0.58 });

    const saved = saveCourseSplitRatios({ horizontal: 0.7, vertical: 0.4 }, storage);
    expect(saved).toEqual({ horizontal: 0.7, vertical: 0.4 });
    expect(JSON.parse(storage.data.get(COURSE_SPLIT_RATIOS_STORAGE_KEY) ?? '{}')).toEqual({
      horizontal: 0.7,
      vertical: 0.4
    });
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.7, vertical: 0.4 });

    const next = setCourseSplitRatio(loadCourseSplitRatios(storage), 'horizontal', 0.62);
    expect(next).toEqual({ horizontal: 0.62, vertical: 0.4 });
    saveCourseSplitRatios(next, storage);
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.62, vertical: 0.4 });

    const clamped = saveCourseSplitRatios({ horizontal: 0.95, vertical: 0.05 }, storage);
    expect(clamped).toEqual({ horizontal: 0.78, vertical: 0.28 });
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.78, vertical: 0.28 });
  });

  it('resets a single orientation to its default on double-click and persists it', () => {
    const storage = createMemoryStorage();
    saveCourseSplitRatios({ horizontal: 0.7, vertical: 0.4 }, storage);
    const resetHorizontal = resetCourseSplitRatioAndSave(
      loadCourseSplitRatios(storage),
      'horizontal',
      storage
    );
    expect(resetHorizontal).toEqual({ horizontal: 0.56, vertical: 0.4 });
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.56, vertical: 0.4 });

    const resetVertical = resetCourseSplitRatioAndSave(
      loadCourseSplitRatios(storage),
      'vertical',
      storage
    );
    expect(resetVertical).toEqual({ horizontal: 0.56, vertical: 0.58 });
    expect(loadCourseSplitRatios(storage)).toEqual({ horizontal: 0.56, vertical: 0.58 });

    const input = { horizontal: 0.7, vertical: 0.4 };
    const pure = resetCourseSplitRatio(input, 'vertical');
    expect(pure).toEqual({ horizontal: 0.7, vertical: 0.58 });
    expect(input).toEqual({ horizontal: 0.7, vertical: 0.4 });
  });

  it('falls back to defaults for corrupted storage while clamping out-of-range fields', () => {
    for (const raw of ['{bad json', 'null', '[]', '"text"', '42', '{}']) {
      const storage = createMemoryStorage({ [COURSE_SPLIT_RATIOS_STORAGE_KEY]: raw });
      expect(loadCourseSplitRatios(storage), raw).toEqual({ horizontal: 0.56, vertical: 0.58 });
    }

    const partial = createMemoryStorage({
      [COURSE_SPLIT_RATIOS_STORAGE_KEY]: JSON.stringify({ horizontal: 0.66, vertical: 'corrupt' })
    });
    expect(loadCourseSplitRatios(partial)).toEqual({ horizontal: 0.66, vertical: 0.58 });

    const outOfRange = createMemoryStorage({
      [COURSE_SPLIT_RATIOS_STORAGE_KEY]: JSON.stringify({ horizontal: 0.99, vertical: 0.01 })
    });
    expect(loadCourseSplitRatios(outOfRange)).toEqual({ horizontal: 0.78, vertical: 0.28 });

    expect(normalizeCourseSplitRatios({ horizontal: Number.NaN, vertical: null })).toEqual({
      horizontal: 0.56,
      vertical: 0.58
    });
    expect(normalizeCourseSplitRatios('nope')).toEqual({ horizontal: 0.56, vertical: 0.58 });
  });

  it('survives unavailable storage and resolves window.localStorage by default', () => {
    const failing = createMemoryStorage();
    failing.failReads = true;
    failing.failWrites = true;
    expect(loadCourseSplitRatios(failing)).toEqual({ horizontal: 0.56, vertical: 0.58 });
    expect(() => saveCourseSplitRatios({ horizontal: 0.7, vertical: 0.4 }, failing)).not.toThrow();
    expect(saveCourseSplitRatios({ horizontal: 0.7, vertical: 0.4 }, failing)).toEqual({
      horizontal: 0.7,
      vertical: 0.4
    });

    expect(loadCourseSplitRatios(null)).toEqual({ horizontal: 0.56, vertical: 0.58 });

    const browserStorage = createMemoryStorage();
    const globalWithWindow = globalThis as { window?: unknown };
    const previousWindow = globalWithWindow.window;
    globalWithWindow.window = { localStorage: browserStorage };
    try {
      saveCourseSplitRatios({ horizontal: 0.64, vertical: 0.42 });
      expect(loadCourseSplitRatios()).toEqual({ horizontal: 0.64, vertical: 0.42 });
    } finally {
      if (previousWindow === undefined) delete globalWithWindow.window;
      else globalWithWindow.window = previousWindow;
    }
  });
});
