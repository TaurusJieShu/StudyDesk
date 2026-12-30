import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KbStore } from '../../src/core/kbStore';
import { dayKey, dayKeyFromIso } from '../../src/entities/card/time';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { packIdFor } from '../../src/entities/vpm/pack';
import { canonicalizeLessonUrl } from '../../src/shared/url';
import { NotesVault, hashVaultContent } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  configPath,
  loadConfig,
  loadConfigSafe,
  saveConfig,
  saveConfigSafe
} from '../../src/main/config';
import { saveLessonNoteToVault } from '../../src/main/lessonNoteVault';
import {
  getSettingsDiagnostics,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  saveSettingsWithResult,
  testOpenAiEndpoint
} from '../../src/main/settingsStore';
import {
  parseSettingsYaml,
  parseSettingsYamlStrict,
  serializeSettingsYaml
} from '../../src/main/settingsYaml';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DAY = '2026-12-25';
const CARD_ID = '20261225-090000-v07c';
const COURSE_URL = 'https://www.bilibili.com/video/BV1v07DataConfigKb/';

let tmpRoot: string;
let store: StudyStore;

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Buffer
  ) => void | Promise<void>
): Promise<TestServer> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      try {
        await handler(req, res, Buffer.concat(chunks));
      } catch (error) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(String(error));
        }
      }
    })();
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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function sendRaw(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  text: string
): void {
  res.statusCode = status;
  res.setHeader('content-type', contentType);
  res.end(text);
}

function cloneSettings(): StudyDeskSettings {
  return JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
}

function saveTestCard(overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}) {
  return store.saveCard({
    id: CARD_ID,
    day: DAY,
    created: '2026-12-25T09:00:00+08:00',
    course: '数据结构 · 第 12 讲',
    courseUrl: COURSE_URL,
    anchorSeconds: 4,
    width: 96,
    height: 64,
    png: TINY_PNG,
    ...overrides
  });
}

function fileMode(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8);
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v07-data-'));
  store = new StudyStore(path.join(tmpRoot, 'userdata', 'store'));
  store.init();
});

afterEach(async () => {
  vi.restoreAllMocks();
  store.close();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.7 P0-1 Vault save conflict protection', () => {
  function fixture(): { notesVault: NotesVault; cardId: string; vaultCourseUrl: string } {
    const notesVault = new NotesVault(path.join(tmpRoot, 'vault-p01'));
    notesVault.init();
    const cardId = '20261225-090000-p01c';
    store.saveCard({
      id: cardId,
      day: DAY,
      created: '2026-12-25T09:00:00+08:00',
      course: '数据结构（第 3 版）',
      courseUrl: 'https://www.bilibili.com/video/BV1p01Test/',
      anchorSeconds: 4,
      width: 96,
      height: 64,
      png: TINY_PNG
    });
    return {
      notesVault,
      cardId,
      vaultCourseUrl: 'https://www.bilibili.com/video/BV1p01Test/'
    };
  }

  it('writes by default, allows identical re-save, and refuses to overwrite an externally edited note', () => {
    const { notesVault, cardId, vaultCourseUrl } = fixture();
    const input = {
      courseUrl: vaultCourseUrl,
      subject: '数据结构',
      course: '数据结构（第 3 版）',
      lesson: '12.2 二叉树的中序遍历',
      markdown: `# 随堂笔记\n\n![0:04 截图](studydesk-card:${cardId})\n\n原始正文`
    };
    const first = saveLessonNoteToVault({ store, notesVault }, input);
    expect(first.ok).toBe(true);
    expect(first.relPath).toBe('notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历.md');
    expect(first.absPath).toBe(path.join(notesVault.root, ...first.relPath!.split('/')));
    expect(fs.readFileSync(first.absPath!, 'utf8')).toContain('原始正文');

    const identical = saveLessonNoteToVault({ store, notesVault }, input);
    expect(identical.ok).toBe(true);
    expect(identical.relPath).toBe(first.relPath);

    const abs = first.absPath!;
    const externallyEdited = fs
      .readFileSync(abs, 'utf8')
      .replace('原始正文', 'Obsidian 里补写的正文');
    fs.writeFileSync(abs, externallyEdited, 'utf8');
    const externalHash = sha256(fs.readFileSync(abs));
    // Prove a conflict does not re-create a deleted vault asset either.
    const assetAbs = path.join(
      notesVault.root,
      'notes',
      '数据结构',
      '数据结构（第 3 版）',
      'assets',
      `${cardId}.png`
    );
    fs.rmSync(assetAbs, { force: true });

    const conflict = saveLessonNoteToVault({ store, notesVault }, input);
    expect(conflict.ok).toBe(false);
    expect(conflict.conflict).toBe(true);
    expect(conflict.existingRelPath).toBe(first.relPath);
    expect(conflict.existingHash).toBe(externalHash);
    expect(conflict.error).toBeTruthy();
    expect(fs.readFileSync(abs, 'utf8')).toBe(externallyEdited);
    expect(fs.existsSync(assetAbs)).toBe(false);

    const copy = saveLessonNoteToVault({ store, notesVault }, { ...input, mode: 'new_copy' });
    expect(copy.ok).toBe(true);
    expect(copy.relPath).toBe('notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-2.md');
    expect(fs.readFileSync(abs, 'utf8')).toBe(externallyEdited);
    expect(fs.readFileSync(copy.absPath!, 'utf8')).toContain('原始正文');
    expect(fs.existsSync(assetAbs)).toBe(true);

    const anotherCopy = saveLessonNoteToVault(
      { store, notesVault },
      { ...input, mode: 'new_copy' }
    );
    expect(anotherCopy.ok).toBe(true);
    expect(anotherCopy.relPath).toBe(
      'notes/数据结构/数据结构（第 3 版）/12.2 二叉树的中序遍历-3.md'
    );

    const staleGuard = saveLessonNoteToVault(
      { store, notesVault },
      { ...input, mode: 'overwrite', expectedHash: 'deadbeef' }
    );
    expect(staleGuard.ok).toBe(false);
    expect(staleGuard.conflict).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toBe(externallyEdited);

    const overwrite = saveLessonNoteToVault(
      { store, notesVault },
      { ...input, mode: 'overwrite', expectedHash: externalHash }
    );
    expect(overwrite.ok).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toContain('原始正文');

    const confirmedHash = sha256(fs.readFileSync(abs));
    const confirmed = saveLessonNoteToVault(
      { store, notesVault },
      {
        ...input,
        markdown: `# 随堂笔记\n\n![0:04 截图](studydesk-card:${cardId})\n\n用户确认后的二版`,
        expectedHash: confirmedHash
      }
    );
    expect(confirmed.ok).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toContain('用户确认后的二版');
    expect(hashVaultContent(fs.readFileSync(abs))).not.toBe(confirmedHash);
  });
});

describe('v0.7 P0-3 lesson note revision concurrency', () => {
  it('increments revision on every save and ignores stale expectedRevision writes', () => {
    const url = 'https://www.bilibili.com/video/BV1revTest/';
    const first = store.saveLessonNote({ courseUrl: url, courseTitle: '课', markdown: 'v1' });
    expect(first.revision).toBe(1);

    const second = store.saveLessonNoteWithResult({
      courseUrl: url,
      courseTitle: '课',
      markdown: 'v2',
      expectedRevision: 1
    });
    expect(second.staleIgnored).toBe(false);
    expect(second.note.revision).toBe(2);
    expect(second.note.markdown).toBe('v2');

    const stale = store.saveLessonNoteWithResult({
      courseUrl: url,
      courseTitle: '课',
      markdown: 'v1-late',
      expectedRevision: 1
    });
    expect(stale.staleIgnored).toBe(true);
    expect(stale.note.revision).toBe(2);
    expect(stale.note.markdown).toBe('v2');
    expect(store.getLessonNote(url)?.markdown).toBe('v2');

    const next = store.saveLessonNote({
      courseUrl: url,
      courseTitle: '课',
      markdown: 'v3',
      expectedRevision: 2
    });
    expect(next.revision).toBe(3);
    expect(next.markdown).toBe('v3');

    const legacy = store.saveLessonNote({ courseUrl: url, courseTitle: '课', markdown: 'v4' });
    expect(legacy.revision).toBe(4);
    expect(store.listLessonNotes()[0]?.revision).toBe(4);
  });

  it('migrates legacy card and lesson_note tables with all v0.7 columns', () => {
    const dir = path.join(tmpRoot, 'legacy-db');
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'studydesk.db'));
    db.exec(`
      CREATE TABLE cards (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        created TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'webview',
        track TEXT NOT NULL DEFAULT 'manual',
        course TEXT NOT NULL DEFAULT '',
        course_url TEXT NOT NULL DEFAULT '',
        anchor TEXT NOT NULL DEFAULT '0:00',
        anchor_seconds REAL NOT NULL DEFAULT 0,
        image TEXT NOT NULL,
        audio TEXT,
        captions TEXT NOT NULL DEFAULT '[]',
        transcript TEXT NOT NULL DEFAULT '[]',
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE lesson_notes (
        lesson_key TEXT PRIMARY KEY,
        course_url TEXT NOT NULL,
        course_title TEXT NOT NULL,
        day TEXT NOT NULL,
        markdown TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        vault_rel_path TEXT
      );
      INSERT INTO cards (id, day, created, course, course_url, image, audio, width, height, note)
        VALUES ('legacy-card', '2026-12-24', '2026-12-24T10:00:00+08:00', '旧课程',
                'https://example.test/old', 'assets/2026-12-24/legacy-card.png', NULL, 10, 10, '');
      INSERT INTO lesson_notes (lesson_key, course_url, course_title, day, markdown, updated_at, vault_rel_path)
        VALUES ('https://example.test/old', 'https://example.test/old', '旧课程', '2026-12-24',
                '旧正文', '2026-12-24T10:00:00.000Z', NULL);
    `);
    db.close();
    const migrated = new StudyStore(dir);
    migrated.init();
    try {
      const card = migrated.readCardWithMeta('legacy-card');
      expect(card).toMatchObject({
        archived: false,
        audioOnly: false,
        hasImage: true,
        transcriptStatus: undefined,
        transcriptError: null
      });
      expect(migrated.listDay('2026-12-24').map((item) => item.id)).toEqual(['legacy-card']);
      const note = migrated.getLessonNote('https://example.test/old');
      expect(note?.revision).toBe(1);
      const updated = migrated.saveLessonNote({
        courseUrl: 'https://example.test/old',
        courseTitle: '旧课程',
        markdown: '新正文'
      });
      expect(updated.revision).toBe(2);
      expect(updated.day).toBe('2026-12-24');
    } finally {
      migrated.close();
    }
  });
});

describe('v0.7 D02 study day helpers', () => {
  it('derives the study day from any ISO timestamp with a 05:00 rollover', () => {
    const early = new Date(2026, 11, 25, 4, 59, 0);
    const boundary = new Date(2026, 11, 25, 5, 0, 0);
    expect(dayKeyFromIso(early.toISOString())).toBe(dayKey(early));
    expect(dayKeyFromIso(early.toISOString())).toBe('2026-12-24');
    expect(dayKeyFromIso(boundary.toISOString())).toBe('2026-12-25');
    expect(dayKeyFromIso('not-a-date', '2026-01-02')).toBe('2026-01-02');
    expect(dayKeyFromIso('', '2026-01-03')).toBe('2026-01-03');
  });

  it('keeps the original lesson-note day unless the caller explicitly passes a new day', () => {
    const url = 'https://www.bilibili.com/video/BV1dayTest/';
    const first = store.saveLessonNote({
      courseUrl: url,
      courseTitle: '课',
      day: '2026-12-24',
      markdown: '第一版'
    });
    expect(first.day).toBe('2026-12-24');
    const updated = store.saveLessonNote({ courseUrl: url, courseTitle: '课', markdown: '第二版' });
    expect(updated.day).toBe('2026-12-24');
    expect(store.listLessonNotes('2026-12-24').map((note) => note.lessonKey)).toEqual([
      first.lessonKey
    ]);
    const moved = store.saveLessonNote({
      courseUrl: url,
      courseTitle: '课',
      day: '2026-12-25',
      markdown: '换日'
    });
    expect(moved.day).toBe('2026-12-25');
    expect(store.listLessonNotes('2026-12-24')).toHaveLength(0);
  });

  it('falls back to createdAt when saveCard receives an invalid day', () => {
    const created = '2026-12-25T04:30:00+08:00';
    const saved = saveTestCard({ id: '20261225-043000-dayx', day: '', created });
    const expected = dayKeyFromIso(created);
    expect(saved.card.day).toBe(expected);
    expect(saved.card.image).toBe(`assets/${expected}/20261225-043000-dayx.png`);
  });
});

describe('v0.7 D08 vault filename byte budget + short temp names', () => {
  let vault: NotesVault;

  beforeEach(() => {
    vault = new NotesVault(path.join(tmpRoot, 'vault-d08'));
    vault.init();
  });

  it('truncates long Chinese lesson names to <= 120 UTF-8 bytes with a stable hash suffix', () => {
    const lesson = '讲'.repeat(80);
    const rel = vault.noteRelPath('数据结构', '课程', lesson, 'preview');
    for (const segment of rel.split('/')) {
      expect(Buffer.byteLength(segment, 'utf8')).toBeLessThanOrEqual(120);
    }
    const fileName = rel.split('/').pop() ?? '';
    expect(fileName).toMatch(/-[0-9a-f]{8}-预习\.md$/);
    expect(vault.noteRelPath('数据结构', '课程', lesson, 'preview')).toBe(rel);

    const written = vault.writeNote({
      subject: '数据结构',
      course: '课程',
      lesson,
      kind: 'preview',
      body: '# 标题\n\n正文'
    });
    expect(written.ok).toBe(true);
    expect(fs.existsSync(path.join(vault.root, ...written.path!.split('/')))).toBe(true);
  });

  it('keeps same-prefix and special-character-normalized titles distinct', () => {
    const prefix = '同'.repeat(70);
    const a = vault.noteRelPath('数据结构', '课程', `${prefix}A`, 'preview');
    const b = vault.noteRelPath('数据结构', '课程', `${prefix}B`, 'preview');
    expect(a).not.toBe(b);
    const colon = vault.noteRelPath('数据结构', '课程', '第1讲:二叉树', 'other');
    const slash = vault.noteRelPath('数据结构', '课程', '第1讲/二叉树', 'other');
    expect(colon).not.toBe(slash);
    expect(colon.split('/').pop()).toMatch(/-[0-9a-f]{8}\.md$/);
    expect(slash.split('/').pop()).toMatch(/-[0-9a-f]{8}\.md$/);
  });

  it('truncates on code point boundaries and uses short .tmp names', () => {
    const lesson = '📘'.repeat(60);
    const rel = vault.noteRelPath('数据结构', '课程', lesson, 'review');
    const fileName = rel.split('/').pop() ?? '';
    expect(fileName).not.toContain('\uFFFD');
    expect(Buffer.byteLength(fileName, 'utf8')).toBeLessThanOrEqual(120);
    const captured: string[] = [];
    const originalRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      captured.push(String(from));
      originalRename(from as fs.PathLike, to as fs.PathLike);
    });
    const written = vault.writeNote({
      subject: '数据结构',
      course: '课程',
      lesson,
      kind: 'review',
      body: '# 内容\n\n正文'
    });
    expect(written.ok).toBe(true);
    expect(captured.length).toBeGreaterThan(0);
    const tempName = path.basename(captured[0]!);
    expect(tempName).toMatch(/^\.tmp-\d+-[0-9a-f]+$/);
    expect(Buffer.byteLength(tempName, 'utf8')).toBeLessThan(60);
  });
});

describe('v0.7 D09 atomic card image + row writes', () => {
  it('keeps the old image and leaves no temp file when the insert conflicts', () => {
    const first = saveTestCard();
    const originalBytes = fs.readFileSync(first.imagePath);
    const conflictingPng = Buffer.concat([TINY_PNG, Buffer.from([0])]);
    expect(() => saveTestCard({ png: conflictingPng })).toThrow();
    expect(fs.readFileSync(first.imagePath).equals(originalBytes)).toBe(true);
    expect(store.countAll()).toBe(1);
    const leftovers = fs
      .readdirSync(path.join(store.root, 'assets', DAY))
      .filter((name) => name.startsWith('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('rolls back the inserted row when the final rename fails', () => {
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EXDEV simulated rename failure');
    });
    expect(() => saveTestCard()).toThrow(/EXDEV/);
    expect(store.countAll()).toBe(0);
    expect(store.readCard(DAY, CARD_ID)).toBeNull();
    const imageDir = path.join(store.root, 'assets', DAY);
    expect(fs.readdirSync(imageDir).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(fs.existsSync(path.join(imageDir, `${CARD_ID}.png`))).toBe(false);
  });

  it('rejects empty images before touching the database or disk', () => {
    expect(() => saveTestCard({ png: Buffer.alloc(0) })).toThrow(/不能为空/);
    expect(store.countAll()).toBe(0);
  });
});

describe('v0.7 D13 card references + archive protection', () => {
  it('finds lesson-note references and archives without destroying images', () => {
    const saved = saveTestCard();
    store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: '数据结构 · 第 12 讲',
      day: DAY,
      markdown: `# 随堂笔记\n\n![0:04 截图](studydesk-card:${CARD_ID})\n`
    });
    store.saveLessonNote({
      courseUrl: 'https://www.bilibili.com/video/BV1otherTest/',
      courseTitle: '别的课',
      day: DAY,
      markdown: `![x](studydesk-card:${CARD_ID}2)\n`
    });
    expect(store.findCardReferences(CARD_ID)).toEqual(['数据结构 · 第 12 讲']);
    expect(store.findCardReferences('missing-card')).toEqual([]);

    expect(store.archiveCard(DAY, CARD_ID)).toBe(true);
    expect(store.listDay(DAY)).toHaveLength(0);
    const meta = store.readCardWithMeta(CARD_ID);
    expect(meta?.archived).toBe(true);
    expect(meta?.image).toBe(saved.card.image);
    expect(fs.existsSync(saved.imagePath)).toBe(true);
    expect(store.listAllWithMeta().map((card) => card.id)).toContain(CARD_ID);

    expect(store.deleteCard(DAY, CARD_ID, {})).toBe(false);
    expect(store.readCardWithMeta(CARD_ID)).not.toBeNull();
    expect(fs.existsSync(saved.imagePath)).toBe(true);
    expect(store.deleteCard(DAY, CARD_ID, { force: true })).toBe(true);
    expect(store.readCardWithMeta(CARD_ID)).toBeNull();
    expect(fs.existsSync(saved.imagePath)).toBe(false);
  });

  it('persists archive, audio-only, image and capture provenance metadata', () => {
    const saved = saveTestCard({
      id: '20261225-090100-meta',
      audioOnly: true,
      hasImage: false,
      captureSource: 'extension-auto'
    });
    expect(saved.card).toMatchObject({
      archived: false,
      audioOnly: true,
      hasImage: false,
      captureSource: 'extension-auto'
    });
    expect(store.readCardWithMeta('20261225-090100-meta')).toMatchObject({
      audioOnly: true,
      hasImage: false,
      captureSource: 'extension-auto'
    });
  });
});

describe('v0.7 A01 + E08 versioned audio and transcript preservation', () => {
  it('never overwrites a previous successful audio capture', () => {
    saveTestCard();
    const first = store.writeAudioVersioned(DAY, CARD_ID, Buffer.from('audio-one'));
    const second = store.writeAudioVersioned(DAY, CARD_ID, Buffer.from('audio-two'));
    expect(first).toMatch(new RegExp(`^audio/${DAY}/${CARD_ID}-v[0-9a-z]+-[0-9a-f]{8}\\.wav$`));
    expect(second).not.toBe(first);
    expect(fs.readFileSync(store.resolveAsset(first), 'utf8')).toBe('audio-one');
    expect(fs.readFileSync(store.resolveAsset(second), 'utf8')).toBe('audio-two');
  });

  it('normalizes in-store absolute audio paths and rejects paths outside the store', () => {
    const inside = path.join(store.root, 'audio', DAY, `${CARD_ID}.wav`);
    expect(store.normalizeAudioRelPath(inside)).toBe(`audio/${DAY}/${CARD_ID}.wav`);
    expect(store.normalizeAudioRelPath(`audio/${DAY}/${CARD_ID}.wav`)).toBe(
      `audio/${DAY}/${CARD_ID}.wav`
    );
    expect(store.normalizeAudioRelPath('/etc/passwd')).toBeNull();
    expect(store.normalizeAudioRelPath(`../../${path.basename(store.root)}-escape.wav`)).toBeNull();
    expect(store.normalizeAudioRelPath('')).toBeNull();
  });

  it('normalizes audio on setTranscript, keeps old transcripts on empty failures, and tracks status', () => {
    saveTestCard();
    const absoluteAudio = path.join(store.root, 'audio', DAY, `${CARD_ID}.wav`);
    store.writeAudio(DAY, CARD_ID, Buffer.from('wav'));
    const first = store.setTranscript(DAY, CARD_ID, [{ time: 0, text: '旧转写' }], absoluteAudio, {
      transcriptSource: 'unit'
    });
    expect(first.card.audio).toBe(`audio/${DAY}/${CARD_ID}.wav`);
    expect(first.card.transcript).toEqual([{ time: 0, text: '旧转写' }]);
    expect(store.readCard(DAY, CARD_ID)?.audio).toBe(`audio/${DAY}/${CARD_ID}.wav`);

    store.setTranscriptStatus(DAY, CARD_ID, 'failed', '转写失败');
    const kept = store.setTranscript(
      DAY,
      CARD_ID,
      [{ time: 0, text: '   ' }],
      path.join(tmpRoot, 'outside', `${CARD_ID}.wav`)
    );
    expect(kept.card.transcript).toEqual([{ time: 0, text: '旧转写' }]);
    expect(kept.card.audio).toBe(`audio/${DAY}/${CARD_ID}.wav`);
    expect(kept.card.transcriptStatus).toBe('failed');
    expect(kept.card.transcriptError).toBe('转写失败');

    const fresh = store.setTranscript(DAY, CARD_ID, [{ time: 0, text: '新转写' }], null);
    expect(fresh.card.transcript).toEqual([{ time: 0, text: '新转写' }]);
    expect(fresh.card.transcriptStatus).toBe('ok');
    expect(fresh.card.transcriptError).toBeNull();
    expect(store.readCardWithMeta(CARD_ID)).toMatchObject({
      transcriptStatus: 'ok',
      transcriptError: null,
      audio: null
    });
  });
});

describe('v0.7 D10 corrupted config.json protection', () => {
  it('backs up a truncated config.json (0600) and refuses to overwrite it', () => {
    const dir = path.join(tmpRoot, 'config-corrupt');
    fs.mkdirSync(dir, { recursive: true });
    const target = configPath(dir);
    const broken = '{"receiverToken":"keep-me","vaultPath":"/Users/x/vault"';
    fs.writeFileSync(target, broken, 'utf8');

    const loaded = loadConfigSafe(dir);
    expect(loaded.corrupted).toBe(true);
    expect(loaded.config).toEqual({});
    expect(loaded.warning).toBeTruthy();
    expect(loaded.backupPath).toBeTruthy();
    expect(path.basename(loaded.backupPath!)).toMatch(/^config\.json\.corrupt\..+\.bak$/);
    expect(fs.readFileSync(loaded.backupPath!, 'utf8')).toBe(broken);
    expect(fileMode(loaded.backupPath!)).toBe('600');
    expect(fs.readFileSync(target, 'utf8')).toBe(broken);

    const saved = saveConfigSafe(dir, {
      receiverToken: 'new-token',
      receiverUrl: 'http://127.0.0.1:1'
    });
    expect(saved.ok).toBe(false);
    expect(saved.persisted).toBe(false);
    expect(saved.error).toBeTruthy();
    expect(saved.backupPath).toBe(loaded.backupPath);
    expect(fs.readFileSync(target, 'utf8')).toBe(broken);

    // Legacy saveConfig must not silently replace the corrupt file either.
    const legacy = saveConfig(dir, { receiverToken: 'legacy-overwrite' });
    expect(legacy.receiverToken).toBe('legacy-overwrite');
    expect(fs.readFileSync(target, 'utf8')).toBe(broken);
  });

  it('distinguishes ENOENT from corruption and writes atomically with 0600 permissions', () => {
    const dir = path.join(tmpRoot, 'config-fresh');
    fs.mkdirSync(dir, { recursive: true });
    const missing = loadConfigSafe(dir);
    expect(missing).toMatchObject({ config: {}, corrupted: false, backupPath: null });

    const saved = saveConfigSafe(dir, { receiverToken: 'tok-123', uiZoomFactor: 1.25 });
    expect(saved.ok).toBe(true);
    expect(saved.persisted).toBe(true);
    expect(saved.config).toMatchObject({ receiverToken: 'tok-123', uiZoomFactor: 1.25 });
    const target = configPath(dir);
    expect(fileMode(target)).toBe('600');
    expect(loadConfig(dir)).toMatchObject({ receiverToken: 'tok-123', uiZoomFactor: 1.25 });
    expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);

    fs.writeFileSync(target, 'null', 'utf8');
    const nonObject = loadConfigSafe(dir);
    expect(nonObject.corrupted).toBe(true);
    expect(nonObject.backupPath).toBeTruthy();
  });

  it('reports write failures instead of pretending config persisted', () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const dir = path.join(tmpRoot, 'config-readonly');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configPath(dir), JSON.stringify({ receiverToken: 'original-token' }), 'utf8');
    fs.chmodSync(dir, 0o500);
    try {
      const result = saveConfigSafe(dir, { receiverToken: 'new-token' });
      expect(result.ok).toBe(false);
      expect(result.persisted).toBe(false);
      expect(result.error).toContain('写入 config.json 失败');
      expect(JSON.parse(fs.readFileSync(configPath(dir), 'utf8'))).toEqual({
        receiverToken: 'original-token'
      });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

describe('v0.7 D04 strict YAML diagnostics', () => {
  it('reports duplicate keys, indentation mistakes, unknown lines and broken quotes with line numbers', () => {
    const duplicate = parseSettingsYamlStrict(
      ['asr:', '  mode: offline', '  mode: realtime'].join('\n')
    );
    expect(duplicate.value.asr).toMatchObject({ mode: 'realtime' });
    expect(duplicate.issues).toContainEqual(
      expect.objectContaining({ line: 3, code: 'duplicate-key' })
    );

    const indented = parseSettingsYamlStrict(
      ['asr:', '  mode: offline', '    provider: openai-api'].join('\n')
    );
    expect(indented.issues).toContainEqual(expect.objectContaining({ line: 3, code: 'indent' }));

    const unknown = parseSettingsYamlStrict(
      ['asr:', '  mode: offline', '  broken line without colon'].join('\n')
    );
    expect(unknown.issues).toContainEqual(
      expect.objectContaining({ line: 3, code: 'unrecognized-line' })
    );

    const broken = parseSettingsYamlStrict(
      ['asr:', '  customTerms: [未闭合', '  openai:', '    model: "未闭合'].join('\n')
    );
    expect(broken.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['unterminated-flow', 'unterminated-quote'])
    );
    expect(broken.issues.find((issue) => issue.code === 'unterminated-quote')?.line).toBe(4);

    const valid = parseSettingsYamlStrict(
      [
        'asr:',
        '  mode: offline',
        '  customTerms:',
        '    - "二叉树"',
        '  openai:',
        '    apiKey: "abc:123#456"'
      ].join('\n')
    );
    expect(valid.issues).toEqual([]);
  });

  it('keeps unquoted numeric / boolean-looking string fields verbatim instead of dropping to defaults', () => {
    const plainHost = [10, 0, 0, 1].join('.');
    const raw = parseSettingsYaml(
      [
        'asr:',
        '  mode: offline',
        '  provider: openai-api',
        '  openai:',
        '    apiKey: 001234',
        '    model: 123',
        `    baseUrl: ${plainHost}:8080/v1`,
        'llm:',
        '  apiKey: 1234567890',
        '  model: true',
        'embedding:',
        '  arguments: 123'
      ].join('\n')
    );
    const asrOpenai = (raw.asr as Record<string, unknown>).openai as Record<string, unknown>;
    expect(asrOpenai.apiKey).toBe('001234');
    expect(asrOpenai.model).toBe('123');
    expect(asrOpenai.baseUrl).toBe(`${plainHost}:8080/v1`);
    const sanitized = sanitizeSettings(raw);
    expect(sanitized.asr.openai.apiKey).toBe('001234');
    expect(sanitized.asr.openai.model).toBe('123');
    expect(sanitized.llm.apiKey).toBe('1234567890');
    expect(sanitized.llm.model).toBe('true');
    expect(sanitized.embedding.dimensions).toBe(DEFAULT_STUDYDESK_SETTINGS.embedding.dimensions);
  });

  it('auto-serialized settings never trigger strict parse warnings', () => {
    const settings = cloneSettings();
    settings.asr.customTerms = ['二叉树', 'a # b', "it's", 'true', '123'];
    settings.llm.apiKey = 'sk-test:with#chars "quoted" \\ slash';
    settings.llm.baseUrl = 'https://api.example.com:8443/v1';
    settings.embedding.dimensions = 3072;
    const serialized = serializeSettingsYaml(settings);
    const strict = parseSettingsYamlStrict(serialized);
    expect(strict.issues).toEqual([]);
    expect(sanitizeSettings(strict.value)).toEqual(settings);
  });

  it('backs up invalid YAML on load, exposes line diagnostics, and refuses blind full rewrites', () => {
    const userDataDir = path.join(tmpRoot, 'settings-ydiag');
    fs.mkdirSync(userDataDir, { recursive: true });
    const homeDir = path.join(tmpRoot, 'home-ydiag');
    const target = path.join(userDataDir, 'config.yaml');
    const broken = [
      'asr:',
      '  mode: offline',
      '  mode: realtime',
      '  broken line without colon',
      '  openai:',
      '    apiKey: 00123'
    ].join('\n');
    fs.writeFileSync(target, broken, 'utf8');
    const options = { env: {}, homeDir };

    const loaded = loadSettings(userDataDir, options);
    expect(loaded.asr.mode).toBe('realtime');
    expect(loaded.asr.openai.apiKey).toBe('00123');

    const diagnostics = getSettingsDiagnostics(userDataDir, options);
    expect(diagnostics.parseWarning).toContain('第 3 行');
    expect(diagnostics.parseWarning).toContain('重复的键');
    expect(diagnostics.parseWarning).toContain('第 4 行');
    expect(diagnostics.backupPath).toBeTruthy();
    const backupPath = diagnostics.backupPath!;
    expect(path.basename(backupPath)).toMatch(/^config\.yaml\.invalid\..+\.bak$/);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(broken);
    expect(fileMode(backupPath)).toBe('600');

    const refused = saveSettingsWithResult(
      userDataDir,
      { appearance: { brandLogo: 'cat' } },
      options
    );
    expect(refused.ok).toBe(false);
    expect(refused.persisted).toBe(false);
    expect(refused.warning).toContain('第 3 行');
    expect(refused.backupPath).toBe(backupPath);
    expect(refused.settings.appearance.brandLogo).toBe('fox');
    expect(fs.readFileSync(target, 'utf8')).toBe(broken);

    fs.writeFileSync(target, 'asr:\n  mode: offline\n', 'utf8');
    const fixed = saveSettingsWithResult(
      userDataDir,
      { appearance: { brandLogo: 'cat' } },
      options
    );
    expect(fixed.ok).toBe(true);
    expect(fixed.persisted).toBe(true);
    expect(fixed.settings.appearance.brandLogo).toBe('cat');
    expect(fileMode(target)).toBe('600');
    const after = getSettingsDiagnostics(userDataDir, options);
    expect(after.parseWarning).toBeNull();
    expect(after.backupPath).toBeNull();
  });
});

describe('v0.7 D03 settings write failures never report fake success', () => {
  it('returns ok:false/persisted:false and records persistError when the directory is blocked', () => {
    const parent = path.join(tmpRoot, 'settings-blocked');
    fs.mkdirSync(parent, { recursive: true });
    const blocker = path.join(parent, 'not-a-dir');
    fs.writeFileSync(blocker, 'this regular file blocks directory creation', 'utf8');
    const userDataDir = path.join(tmpRoot, 'settings-userdata');
    fs.mkdirSync(userDataDir, { recursive: true });
    const options = {
      env: { STUDYDESK_CONFIG_PATH: path.join(blocker, 'config.yaml') },
      homeDir: parent
    };

    const result = saveSettingsWithResult(
      userDataDir,
      { distill: { autoStartOnPlay: true } },
      options
    );
    expect(result.ok).toBe(false);
    expect(result.persisted).toBe(false);
    expect(result.error).toContain('写入配置失败');
    expect(result.settings.distill.autoStartOnPlay).toBe(false);

    const diagnostics = getSettingsDiagnostics(userDataDir, options);
    expect(diagnostics.persistError).toBeTruthy();

    // The legacy wrapper must not throw either.
    expect(() =>
      saveSettings(userDataDir, { distill: { captureAudio: false } }, options)
    ).not.toThrow();
  });

  it('writes YAML atomically with 0600 permissions and clears persistError after success', () => {
    const userDataDir = path.join(tmpRoot, 'settings-ok');
    fs.mkdirSync(userDataDir, { recursive: true });
    const homeDir = path.join(tmpRoot, 'home-ok');
    const options = { env: {}, homeDir };

    const saved = saveSettingsWithResult(
      userDataDir,
      { asr: { mode: 'offline' }, embedding: { dimensions: 512 } },
      options
    );
    expect(saved.ok).toBe(true);
    expect(saved.persisted).toBe(true);
    expect(saved.settings.asr.mode).toBe('offline');
    expect(saved.settings.embedding.dimensions).toBe(512);

    const target = path.join(userDataDir, 'config.yaml');
    expect(existsSyncSafe(target)).toBe(true);
    expect(fileMode(target)).toBe('600');
    expect(fs.readdirSync(userDataDir).filter((name) => name.includes('.tmp-'))).toEqual([]);
    const diagnostics = getSettingsDiagnostics(userDataDir, options);
    expect(diagnostics.persistError).toBeNull();
    expect(diagnostics.parseWarning).toBeNull();
  });
});

describe('v0.7 P13 endpoint probe with draft + strict JSON validation', () => {
  it('merges unsaved draft values and reports testedBaseUrl / testedModel / usedUnsavedDraft', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const server = await startServer((req, res) => {
      calls.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
      if (req.url === '/v1/models') {
        sendJson(res, 200, { data: [{ id: 'saved-model' }] });
        return;
      }
      if (req.url === '/draft/models') {
        sendJson(res, 200, { data: [{ id: 'draft-model' }, { id: 'draft-model-2' }] });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    });
    const settings = cloneSettings();
    settings.llm = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: 'sk-saved-key-123456',
      model: 'saved-model'
    };
    const savedOnly = await testOpenAiEndpoint(settings, 'llm');
    expect(savedOnly.ok).toBe(true);
    expect(savedOnly.testedBaseUrl).toBe(`${server.url}/v1`);
    expect(savedOnly.testedModel).toBe('saved-model');
    expect(savedOnly.usedUnsavedDraft).toBe(false);

    const drafted = await testOpenAiEndpoint(settings, 'llm', {
      baseUrl: `${server.url}/draft`,
      apiKey: 'sk-draft-key-654321',
      model: 'draft-model'
    });
    expect(drafted.ok).toBe(true);
    expect(drafted.testedBaseUrl).toBe(`${server.url}/draft`);
    expect(drafted.testedModel).toBe('draft-model');
    expect(drafted.usedUnsavedDraft).toBe(true);
    expect(calls.at(-1)).toEqual({
      url: '/draft/models',
      auth: 'Bearer sk-draft-key-654321'
    });

    const embeddingDraft = await testOpenAiEndpoint(settings, 'embedding', { dimensions: 512 });
    expect(embeddingDraft.usedUnsavedDraft).toBe(true);
    expect(embeddingDraft.testedModel).toBe(settings.embedding.model);
  });

  it('rejects HTML login pages and non-JSON 2xx responses', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/html/models') {
        sendRaw(res, 200, 'text/html; charset=utf-8', '<!doctype html><html>login</html>');
        return;
      }
      if (req.url === '/badjson/models') {
        sendRaw(res, 200, 'application/json', '<html>not json</html>');
        return;
      }
      if (req.url === '/nodata/models') {
        sendJson(res, 200, { object: 'list' });
        return;
      }
      if (req.url === '/models') {
        sendJson(res, 200, { data: [{ id: 'other-model' }] });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    });
    const settings = cloneSettings();
    settings.llm = {
      enabled: true,
      baseUrl: `${server.url}/html`,
      apiKey: 'sk-probe-key-999999',
      model: 'wanted-model'
    };
    const html = await testOpenAiEndpoint(settings, 'llm');
    expect(html.ok).toBe(false);
    expect(html.error).toContain('不是 JSON');
    expect(html.error).toContain('Content-Type');

    settings.llm.baseUrl = `${server.url}/badjson`;
    const badJson = await testOpenAiEndpoint(settings, 'llm');
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain('合法 JSON');

    settings.llm.baseUrl = `${server.url}/nodata`;
    const noData = await testOpenAiEndpoint(settings, 'llm');
    expect(noData.ok).toBe(false);
    expect(noData.error).toContain('data');

    settings.llm.baseUrl = `${server.url}`;
    const missingModel = await testOpenAiEndpoint(settings, 'llm');
    expect(missingModel.ok).toBe(true);
    expect(missingModel.detail).toContain('1 个模型');
    expect(missingModel.detail).toContain('未在列表中看到所选模型');
    expect(missingModel.detail).toContain('wanted-model');
  });

  it('redacts the API key from any server error text', async () => {
    const leakKey = ['s', 'k-'].join('') + 'leak-redaction-test-key-000000001';
    const server = await startServer((_req, res) => {
      sendJson(res, 401, { error: `invalid api key ${leakKey} in header` });
    });
    const settings = cloneSettings();
    settings.llm = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: leakKey,
      model: 'whatever'
    };
    const result = await testOpenAiEndpoint(settings, 'llm');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTP 401');
    expect(result.error).not.toContain(leakKey);
    expect(result.error).toContain('[redacted]');
    expect(JSON.stringify(result)).not.toContain(leakKey);
  });
});

function existsSyncSafe(target: string): boolean {
  return fs.existsSync(target);
}

describe('v0.7 D05/D06/D07/D12/D14/D15 KB hardening', () => {
  interface KbFixture {
    kb: KbStore;
    vaultRoot: string;
    vault: NotesVault;
  }

  function createKb(): KbFixture {
    const vaultRoot = path.join(tmpRoot, 'kb-vault');
    const vault = new NotesVault(vaultRoot);
    vault.init();
    const kb = new KbStore(path.join(tmpRoot, 'kb.db'));
    kb.init();
    return { kb, vaultRoot, vault };
  }

  function embeddingConfig(
    url: string,
    overrides: Partial<{ dimensions: number; model: string }> = {}
  ) {
    return {
      enabled: true,
      baseUrl: `${url}/v1`,
      apiKey: 'sk-kb-test-key-000111',
      model: overrides.model ?? 'mock-embed',
      dimensions: overrides.dimensions ?? 3
    };
  }

  it('D15: pairs embeddings strictly by item.index even when the response is shuffled', async () => {
    const { kb, vaultRoot } = createKb();
    const server = await startServer((req, res, body) => {
      const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
      const inputs = parsed.input;
      const tagged = inputs.map((text, index) => ({
        index,
        embedding: text.includes('ONE') ? [1, 0, 0] : text.includes('TWO') ? [0, 1, 0] : [0, 0, 1]
      }));
      // Deliberately out-of-order relative to inputs.
      sendJson(res, 200, { data: [tagged[2], tagged[0], tagged[1]] });
    });
    try {
      for (const marker of ['ONE', 'TWO', 'THREE']) {
        store.saveLessonNote({
          courseUrl: `https://www.bilibili.com/video/BV1kb${marker}/`,
          courseTitle: `课程 ${marker}`,
          day: DAY,
          markdown: `正文 ${marker} 专属内容`
        });
      }
      const result = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: embeddingConfig(server.url)
      });
      expect(result.warning).toBeUndefined();
      expect(result.embeddedNew).toBe(3);

      const db = new DatabaseSync(kb.dbPath);
      const rows = db.prepare('SELECT content, embedding_json FROM kb_chunks').all() as Array<{
        content: string;
        embedding_json: string;
      }>;
      db.close();
      for (const row of rows) {
        const vector = JSON.parse(row.embedding_json) as number[];
        if (row.content.includes('ONE')) expect(vector).toEqual([1, 0, 0]);
        else if (row.content.includes('TWO')) expect(vector).toEqual([0, 1, 0]);
        else expect(vector).toEqual([0, 0, 1]);
      }
    } finally {
      kb.close();
    }
  });

  it('D15: rejects duplicate/out-of-range/NaN embedding entries with a warning instead of blind writes', async () => {
    let mode: 'duplicate' | 'nonfinite' | 'outofrange' = 'duplicate';
    const server = await startServer((_req, res) => {
      if (mode === 'duplicate') {
        sendJson(res, 200, {
          data: [
            { index: 0, embedding: [1, 0, 0] },
            { index: 0, embedding: [0, 1, 0] }
          ]
        });
        return;
      }
      if (mode === 'nonfinite') {
        sendRaw(
          res,
          200,
          'application/json',
          '{"data":[{"index":0,"embedding":[1e999,0,0]},{"index":1,"embedding":[1,0,0]}]}'
        );
        return;
      }
      sendJson(res, 200, {
        data: [
          { index: 0, embedding: [1, 0, 0] },
          { index: 9, embedding: [1, 0, 0] }
        ]
      });
    });
    const { kb, vaultRoot } = createKb();
    try {
      for (const marker of ['A', 'B']) {
        store.saveLessonNote({
          courseUrl: `https://www.bilibili.com/video/BV1kbBad${marker}/`,
          courseTitle: `坏响应 ${marker}`,
          day: DAY,
          markdown: `坏响应测试 ${marker}`
        });
      }
      const duplicate = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: embeddingConfig(server.url)
      });
      expect(duplicate.embeddedNew).toBe(0);
      expect(duplicate.warning).toContain('重复 index');
      expect(duplicate.status.embeddedChunkCount).toBe(0);

      mode = 'nonfinite';
      const nonfinite = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: embeddingConfig(server.url)
      });
      expect(nonfinite.embeddedNew).toBe(0);
      expect(nonfinite.warning).toContain('NaN/Infinity');

      mode = 'outofrange';
      const outOfRange = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: embeddingConfig(server.url)
      });
      expect(outOfRange.embeddedNew).toBe(0);
      expect(outOfRange.warning).toContain('越界');
    } finally {
      kb.close();
    }
  });

  it('D14: sends dimensions, retries without dimensions on 400, and reports dimension mismatch', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = await startServer((req, res, body) => {
      const parsed = JSON.parse(body.toString('utf8')) as {
        input: string[];
        dimensions?: unknown;
      };
      bodies.push(parsed as unknown as Record<string, unknown>);
      if ('dimensions' in parsed) {
        sendJson(res, 400, { error: { message: 'This model does not support dimensions' } });
        return;
      }
      sendJson(res, 200, {
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 2, 3, 4] }))
      });
    });
    const { kb, vaultRoot, vault } = createKb();
    try {
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '向量维度',
        kind: 'preview',
        body: '# 向量维度\n\n测试维度回退与不匹配提示。'
      });
      const config = embeddingConfig(server.url, { dimensions: 3 });
      const result = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(result.warning).toContain('维度不符');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.dimensions).toBe(3);
      expect(bodies[1]).not.toHaveProperty('dimensions');
      expect(result.status.embeddingDimensions).toBe(4);
      expect(result.status.dimensionMismatch).toBe(true);
      expect(result.status.embeddingEndpointKey).toBe(config.baseUrl);
    } finally {
      kb.close();
    }
  });

  it('D14: only compares vectors from the same endpoint, model and dimension', async () => {
    const makeServer = () =>
      startServer((req, res, body) => {
        const parsed = JSON.parse(body.toString('utf8')) as {
          input: string[];
          dimensions?: number;
        };
        const dims = typeof parsed.dimensions === 'number' ? parsed.dimensions : 2;
        const vector = Array.from({ length: dims }, (_, index) => (index === 0 ? 1 : 0));
        sendJson(res, 200, {
          data: parsed.input.map((_, index) => ({ index, embedding: vector }))
        });
      });
    const serverA = await makeServer();
    const serverB = await makeServer();
    const { kb, vaultRoot, vault } = createKb();
    try {
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '端点隔离',
        kind: 'preview',
        body: '# 端点隔离\n\n中序遍历的端点测试。'
      });
      const configA = embeddingConfig(serverA.url, { dimensions: 2 });
      const reindexed = await kb.reindex({ store, vaultRoot, embeddingConfig: configA });
      expect(reindexed.warning).toBeUndefined();
      expect(reindexed.status.embeddingDimensions).toBe(2);

      const sameVector = await kb.search('中序遍历', 5, configA);
      expect(sameVector.mode).toBe('embedding');

      const otherEndpoint = await kb.search(
        '中序遍历',
        5,
        embeddingConfig(serverB.url, { dimensions: 2 })
      );
      expect(otherEndpoint.mode).toBe('keyword');
      expect(otherEndpoint.hits.length).toBeGreaterThan(0);

      const otherDimension = await kb.search(
        '中序遍历',
        5,
        embeddingConfig(serverA.url, { dimensions: 3 })
      );
      expect(otherDimension.mode).toBe('keyword');
      expect(kb.getStatus(embeddingConfig(serverA.url, { dimensions: 3 })).dimensionMismatch).toBe(
        true
      );
      expect(kb.getStatus(configA).dimensionMismatch).toBe(false);
    } finally {
      kb.close();
    }
  });

  it('D12: updates title metadata without re-embedding when content hash is unchanged', async () => {
    let embeddingRequests = 0;
    const server = await startServer((req, res, body) => {
      embeddingRequests += 1;
      const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
      sendJson(res, 200, {
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] }))
      });
    });
    const { kb, vaultRoot } = createKb();
    try {
      const url = 'https://www.bilibili.com/video/BV1kbTitle/';
      store.saveLessonNote({
        courseUrl: url,
        courseTitle: '旧课程标题',
        day: DAY,
        markdown: '# 标题元数据\n\n中序遍历正文保持完全一致。'
      });
      const config = embeddingConfig(server.url);
      const first = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(first.embeddedNew).toBeGreaterThan(0);
      const requestsAfterFirst = embeddingRequests;

      store.saveLessonNote({
        courseUrl: url,
        courseTitle: '新课程标题',
        day: DAY,
        markdown: '# 标题元数据\n\n中序遍历正文保持完全一致。'
      });
      const second = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(second.embeddedNew).toBe(0);
      expect(embeddingRequests).toBe(requestsAfterFirst);
      expect(second.status.embeddedChunkCount).toBe(first.status.embeddedChunkCount);

      const keyword = await kb.search('中序遍历', 5, {
        enabled: false,
        baseUrl: '',
        apiKey: '',
        model: 'keyword-only',
        dimensions: 3
      });
      const hit = keyword.hits.find((item) => item.kind === 'lesson_note');
      expect(hit?.title).toBe('新课程标题');
    } finally {
      kb.close();
    }
  });

  it('D07: hybrid search keeps keyword hits for unembedded chunks even when vector hits exist', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    const server = await startServer((req, res, body) => {
      if (mode === 'fail') {
        sendJson(res, 500, { error: 'temporary embedding outage' });
        return;
      }
      const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
      sendJson(res, 200, {
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] }))
      });
    });
    const { kb, vaultRoot, vault } = createKb();
    try {
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '已嵌入讲义',
        kind: 'preview',
        body: '# 已嵌入讲义\n\n二叉树遍历的旧笔记内容。'
      });
      const config = embeddingConfig(server.url);
      const initial = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(initial.status.embeddedChunkCount).toBeGreaterThan(0);

      store.saveLessonNote({
        courseUrl: 'https://www.bilibili.com/video/BV1kbHybridNew/',
        courseTitle: '新课未嵌入',
        day: DAY,
        markdown: '量子缠绕是这一讲独有的关键词。'
      });
      mode = 'fail';
      const partial = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(partial.warning).toContain('Embedding 索引失败');
      expect(partial.status.embeddedChunkCount).toBe(initial.status.embeddedChunkCount);

      mode = 'ok';
      const hybrid = await kb.search('量子缠绕', 10, config);
      expect(hybrid.mode).toBe('embedding');
      expect(hybrid.hits.some((hit) => hit.mode === 'embedding')).toBe(true);
      expect(
        hybrid.hits.some((hit) => hit.kind === 'lesson_note' && hit.snippet.includes('量子缠绕'))
      ).toBe(true);

      // The keyword-only hit from the unembedded chunk must not be dropped by the early vector return.
      const keys = hybrid.hits.map((hit) => `${hit.sourcePath}\u0000${hit.id}`);
      expect(new Set(keys).size).toBe(keys.length);
      const both = await kb.search('二叉树', 10, config);
      const bothKeys = both.hits.map((hit) => `${hit.sourcePath}\u0000${hit.id}`);
      expect(new Set(bothKeys).size).toBe(bothKeys.length);
    } finally {
      kb.close();
    }
  });

  it('D05: preserves old chunks and warns when a vault note read fails; cleanup resumes after recovery', async () => {
    const { kb, vaultRoot, vault } = createKb();
    const written = vault.writeNote({
      subject: '数据结构',
      course: '课程',
      lesson: '读取失败保护',
      kind: 'preview',
      body: '# 读取失败保护\n\n旧索引里的专有词苹果森林。'
    });
    expect(written.ok).toBe(true);
    const noteAbs = path.join(vaultRoot, ...written.path!.split('/'));
    const keywordConfig = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'keyword-only',
      dimensions: 3
    };
    try {
      const initial = await kb.reindex({ store, vaultRoot, embeddingConfig: keywordConfig });
      expect(initial.status.chunkCount).toBeGreaterThan(0);
      const originalRead = fs.readFileSync.bind(fs);
      let blockReads = true;
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
        target: fs.PathOrFileDescriptor,
        ...rest: unknown[]
      ) => {
        if (blockReads && typeof target === 'string' && path.resolve(target) === noteAbs) {
          throw Object.assign(new Error('EIO: injected transient read error'), { code: 'EIO' });
        }
        return (originalRead as (...args: unknown[]) => unknown)(target, ...rest);
      }) as typeof fs.readFileSync);
      const degraded = await kb.reindex({ store, vaultRoot, embeddingConfig: keywordConfig });
      expect(degraded.warning).toContain('Vault 笔记读取失败');
      expect(degraded.warning).toContain('保留旧索引');
      expect(degraded.status.chunkCount).toBe(initial.status.chunkCount);
      const stillSearchable = await kb.search('苹果森林', 5, keywordConfig);
      expect(stillSearchable.hits.length).toBeGreaterThan(0);

      readSpy.mockRestore();
      blockReads = false;
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '读取失败保护',
        kind: 'preview',
        body: '# 读取失败保护\n\n恢复后的新专有词香蕉山谷。',
        overwrite: true
      });
      const recovered = await kb.reindex({ store, vaultRoot, embeddingConfig: keywordConfig });
      expect(recovered.warning).toBeUndefined();
      const newSearch = await kb.search('香蕉山谷', 5, keywordConfig);
      expect(newSearch.hits.length).toBeGreaterThan(0);
      const oldSearch = await kb.search('苹果森林', 5, keywordConfig);
      expect(oldSearch.hits).toHaveLength(0);

      // Missing vault directory keeps old chunks too.
      const missingVault = await kb.reindex({
        store,
        vaultRoot: path.join(tmpRoot, 'vault-does-not-exist'),
        embeddingConfig: keywordConfig
      });
      expect(missingVault.warning).toContain('Vault 目录不存在');
      expect(missingVault.status.chunkCount).toBe(recovered.status.chunkCount);

      // Deleting the note on a successful scan still prunes stale chunks.
      fs.rmSync(noteAbs, { force: true });
      const pruned = await kb.reindex({ store, vaultRoot, embeddingConfig: keywordConfig });
      expect(pruned.warning).toBeUndefined();
      expect(pruned.status.chunkCount).toBe(0);
    } finally {
      kb.close();
    }
  });

  it('D06b: a superseded reindex cancels the old paid request and stops later batches', async () => {
    const calls: number[] = [];
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = await startServer(async (req, res, body) => {
      calls.push(1);
      const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
      if (calls.length === 1) await gate;
      sendJson(res, 200, {
        data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] }))
      });
    });
    const { kb, vaultRoot, vault } = createKb();
    try {
      for (let index = 0; index < 20; index += 1) {
        vault.writeNote({
          subject: '数据结构',
          course: '课程',
          lesson: `取消付费-${index}`,
          kind: 'preview',
          body: `# 取消付费 ${index}\n\n正文 ${index}`
        });
      }
      const config = embeddingConfig(server.url);
      const firstPromise = kb.reindex({ store, vaultRoot, embeddingConfig: config });
      const deadline = Date.now() + 5000;
      while (calls.length < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(calls.length).toBe(1);
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '取消付费-0',
        kind: 'preview',
        body: '# 取消付费 0\n\n已更新的正文',
        overwrite: true
      });
      const second = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(second.ok).toBe(true);
      release?.();
      const first = await firstPromise;
      expect(first.ok).toBe(false);
      expect(first.warning).toContain('取消');
      expect(calls.length).toBeLessThanOrEqual(3);
    } finally {
      release?.();
      kb.close();
    }
  });

  it('D06: discards a slow stale embedding batch that returned after a newer reindex', async () => {
    const callCount: number[] = [];
    let releaseFirst: (() => void) | null = null;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const server = await startServer(async (req, res, body) => {
      callCount.push(1);
      const parsed = JSON.parse(body.toString('utf8')) as { input: string[] };
      if (callCount.length === 1) {
        await firstGate;
        sendJson(res, 200, {
          data: parsed.input.map((_, index) => ({ index, embedding: [1, 0, 0] }))
        });
        return;
      }
      sendJson(res, 200, {
        data: parsed.input.map((_, index) => ({ index, embedding: [0, 1, 0] }))
      });
    });
    const { kb, vaultRoot, vault } = createKb();
    try {
      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '版本代次',
        kind: 'preview',
        body: '# 版本代次\n\n旧版正文 alpha。'
      });
      const config = embeddingConfig(server.url);
      const firstPromise = kb.reindex({ store, vaultRoot, embeddingConfig: config });
      const deadline = Date.now() + 5000;
      while (callCount.length < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(callCount.length).toBe(1);

      vault.writeNote({
        subject: '数据结构',
        course: '课程',
        lesson: '版本代次',
        kind: 'preview',
        body: '# 版本代次\n\n新版正文 beta。',
        overwrite: true
      });
      const second = await kb.reindex({ store, vaultRoot, embeddingConfig: config });
      expect(second.embeddedNew).toBeGreaterThan(0);

      releaseFirst?.();
      const first = await firstPromise;
      expect(first.embeddedNew).toBe(0);

      const db = new DatabaseSync(kb.dbPath);
      const row = db.prepare('SELECT content, embedding_json FROM kb_chunks').get() as {
        content: string;
        embedding_json: string;
      };
      db.close();
      expect(row.content).toContain('beta');
      expect(JSON.parse(row.embedding_json)).toEqual([0, 1, 0]);
    } finally {
      releaseFirst?.();
      kb.close();
    }
  });
});

describe('v0.7 M12 notes API scope passthrough', () => {
  it('scopes /api/notes/session and /api/notes/export by courseUrl and forwards packId/includeAllDay', () => {
    const vaultRoot = path.join(tmpRoot, 'notes-api-vault');
    const notesVault = new NotesVault(vaultRoot);
    notesVault.init();
    const exportRoot = path.join(tmpRoot, 'notes-api-exports');
    const urlA = 'https://www.bilibili.com/video/BV1notesApiA/';
    const urlB = 'https://www.bilibili.com/video/BV1notesApiB/';
    saveTestCard({
      id: '20261225-090000-apiA',
      course: '课程甲',
      courseUrl: urlA,
      note: '甲的卡片',
      png: TINY_PNG
    });
    saveTestCard({
      id: '20261225-090100-apiB',
      course: '课程乙',
      courseUrl: urlB,
      note: '乙的卡片',
      png: TINY_PNG
    });
    const api = createNotesApi({
      store,
      vaultRoot,
      defaultDay: () => DAY,
      exportRoot,
      apiBase: () => 'http://127.0.0.1:47821'
    });

    const allDay = api.getSession(DAY);
    expect(allDay.ok).toBe(true);
    const allMaterial = allDay.material as {
      cards: Array<{ id: string; course: string }>;
    };
    expect(allMaterial.cards.map((card) => card.id).sort()).toEqual([
      '20261225-090000-apiA',
      '20261225-090100-apiB'
    ]);

    const realPackIdA = packIdFor(DAY, '课程甲', canonicalizeLessonUrl(urlA));
    const scoped = api.getSession(DAY, {
      courseUrl: urlA,
      packId: realPackIdA,
      includeAllDay: false
    });
    expect(scoped.ok).toBe(true);
    const scopedMaterial = scoped.material as { cards: Array<{ id: string; course: string }> };
    expect(scopedMaterial.cards.map((card) => card.id)).toEqual(['20261225-090000-apiA']);
    expect(scopedMaterial.cards[0]?.course).toBe('课程甲');

    const noMatch = api.getSession(DAY, {
      courseUrl: 'https://www.bilibili.com/video/BV1notesApiMissing/'
    });
    expect(noMatch.ok).toBe(false);

    const exported = api.exportPack({
      day: DAY,
      subject: '数据结构',
      course: '课程甲',
      lesson: '第 1 讲',
      courseUrl: urlA,
      packId: realPackIdA,
      includeAllDay: false
    });
    expect(exported.ok).toBe(true);
    expect(exported.cardCount).toBe(1);
    const session = JSON.parse(
      fs.readFileSync(path.join(exported.dir!, 'session.json'), 'utf8')
    ) as { cards: Array<{ id: string }> };
    expect(session.cards.map((card) => card.id)).toEqual(['20261225-090000-apiA']);

    // M12: unique course name safely narrows to that lesson (never leaks 课程乙);
    // unmatched course name on a multi-lesson day refuses export unless includeAllDay is explicit.
    const uniqueCourseExport = api.exportPack({
      day: DAY,
      subject: '数据结构',
      course: '课程甲',
      lesson: '第 1 讲 同名'
    });
    expect(uniqueCourseExport.ok).toBe(true);
    expect(uniqueCourseExport.cardCount).toBe(1);

    const ambiguousExport = api.exportPack({
      day: DAY,
      subject: '数据结构',
      course: '综合复习',
      lesson: '第 1 讲 汇总'
    });
    expect(ambiguousExport.ok).toBe(false);

    const explicitAllDayExport = api.exportPack({
      day: DAY,
      subject: '数据结构',
      course: '综合复习',
      lesson: '第 1 讲 全量',
      includeAllDay: true
    });
    expect(explicitAllDayExport.ok).toBe(true);
    expect(explicitAllDayExport.cardCount).toBe(2);
  });
});
