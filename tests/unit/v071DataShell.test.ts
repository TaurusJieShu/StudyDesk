import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-v071-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import { dayKey } from '../../src/entities/card/time';
import {
  NotesVault,
  VAULT_OVERWRITE_CONFLICT_ERROR,
  hashVaultContent
} from '../../src/entities/notes/notesVault';
import { LESSON_NOTE_CONFLICT_ERROR, StudyStore } from '../../src/entities/store/studyStore';
import { resolveVaultCardImage } from '../../src/main/lessonNoteVault';
import { saveLessonNoteToVault } from '../../src/main/lessonNoteVault';
import { buildMcpServerDescriptor, buildMcpServerSnippet } from '../../src/main/pathEnv';
import {
  ENDPOINT_CROSS_ORIGIN_TEST_ERROR,
  loadSettings,
  normalizeEndpointOrigin,
  saveSettingsWithResult,
  testOpenAiEndpoint
} from '../../src/main/settingsStore';
import {
  captionIntervalsFromCues,
  computeCaptionCoverageRatio,
  evaluateDistillAudioChunkLesson,
  handleLessonNoteSaveRequest,
  isContinuousAudioTimeline,
  isSelectionGeometryStale,
  mapExtensionTranscriptTimeline,
  mapTranscriptToCourseTimeline,
  mergeCardReferences,
  normalizeActiveNoteRefs,
  normalizeCardDeleteRequest,
  normalizeExtensionRateSegments,
  planCardDelete,
  resolveActiveSessionDay,
  sameCourseGeometry,
  shouldPassKeyToWebPage,
  shouldTranscribeExtensionAudio,
  toDistillAudioChunkPayload
} from '../../src/main/main';
import { buildInputWatcherScript, parseInputStateMessage } from '../../src/plugins/web-capture';
import { INPUT_STATE_CONSOLE_PREFIX, parseCapturedAtStudyDay } from '../../src/plugins/web-capture';
import type { AudioSubmitSegment } from '../../src/shared/ipc';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const DAY = '2026-12-25';
const TINY_WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(256, 1)]);

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v071-data-shell-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function freshDir(name: string): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

interface MockEndpoint {
  url: string;
  requests: Array<{ url: string; auth: string }>;
  close: () => Promise<void>;
}

async function startMockEndpoint(label: string): Promise<MockEndpoint> {
  const requests: Array<{ url: string; auth: string }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? '') });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'mock-model' }], label }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

interface FakeProcessEnv {
  [key: string]: string | undefined;
}

function emptyEnv(): FakeProcessEnv {
  return {};
}

function saveCardFixture(store: StudyStore, id: string, extra: Record<string, unknown> = {}) {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T09:00:00+08:00',
    course: '数据结构',
    courseUrl: 'https://www.bilibili.com/video/BV1v071DataShell/',
    anchorSeconds: 4,
    width: 96,
    height: 64,
    png: TINY_PNG,
    ...extra
  });
}

describe('N01/P13 cross-origin credential safety', () => {
  it('normalizes endpoint origins with default ports and rejects invalid URLs', () => {
    expect(normalizeEndpointOrigin('HTTPS://API.OpenAI.com:443/v1')).toBe('https://api.openai.com');
    expect(normalizeEndpointOrigin('http://localhost:80/x')).toBe('http://localhost');
    expect(normalizeEndpointOrigin('https://example.com:8443/a/b?x=1')).toBe(
      'https://example.com:8443'
    );
    expect(normalizeEndpointOrigin('not a url')).toBeNull();
    expect(normalizeEndpointOrigin('ftp://example.com/v1')).toBeNull();
    expect(normalizeEndpointOrigin('')).toBeNull();
  });

  it('never sends the stored key to a different origin on test or save', async () => {
    const alpha = await startMockEndpoint('alpha');
    const beta = await startMockEndpoint('beta');
    try {
      const userDataDir = freshDir('n01-userdata');
      const options = { env: emptyEnv(), homeDir: userDataDir };
      const saved = saveSettingsWithResult(
        userDataDir,
        {
          llm: {
            enabled: true,
            baseUrl: `${alpha.url}/v1`,
            apiKey: 'sk-secret-alpha',
            model: 'mock-model'
          }
        },
        options
      );
      expect(saved.ok).toBe(true);
      const settings = loadSettings(userDataDir, options);
      expect(settings.llm.apiKey).toBe('sk-secret-alpha');

      // Cross-origin draft with an empty key field: refuse before any network call.
      const crossTest = await testOpenAiEndpoint(settings, 'llm', {
        baseUrl: `${beta.url}/v1`,
        apiKey: ''
      });
      expect(crossTest.ok).toBe(false);
      expect(crossTest.error).toBe(ENDPOINT_CROSS_ORIGIN_TEST_ERROR);
      expect(beta.requests).toHaveLength(0);
      expect(alpha.requests).toHaveLength(0);
      expect(JSON.stringify(beta.requests)).not.toContain('sk-secret-alpha');

      // Cross-origin save without a new key: refuse and leave config untouched.
      const crossSave = saveSettingsWithResult(
        userDataDir,
        { llm: { baseUrl: `${beta.url}/v1` } },
        options
      );
      expect(crossSave.ok).toBe(false);
      expect(crossSave.persisted).toBe(false);
      expect(crossSave.refused).toBe(true);
      expect(crossSave.error).toContain('接口地址来源已变更');
      expect(loadSettings(userDataDir, options).llm.baseUrl).toBe(`${alpha.url}/v1`);
      expect(beta.requests).toHaveLength(0);

      // Same origin, different path: the stored key may be reused.
      const sameOrigin = await testOpenAiEndpoint(settings, 'llm', {
        baseUrl: `${alpha.url}/v1/openai`,
        apiKey: ''
      });
      expect(sameOrigin.ok).toBe(true);
      expect(alpha.requests.at(-1)).toEqual({
        url: '/v1/openai/models',
        auth: 'Bearer sk-secret-alpha'
      });
      const sameOriginSave = saveSettingsWithResult(
        userDataDir,
        { llm: { baseUrl: `${alpha.url}/v1/openai` } },
        options
      );
      expect(sameOriginSave.ok).toBe(true);
      expect(sameOriginSave.settings.llm.apiKey).toBe('sk-secret-alpha');

      // Explicit new key to the other origin is allowed and only the new key is sent.
      const newKeyTest = await testOpenAiEndpoint(loadSettings(userDataDir, options), 'llm', {
        baseUrl: `${beta.url}/v1`,
        apiKey: 'sk-new-beta'
      });
      expect(newKeyTest.ok).toBe(true);
      expect(beta.requests.at(-1)?.auth).toBe('Bearer sk-new-beta');
      expect(beta.requests.some((request) => request.auth.includes('sk-secret-alpha'))).toBe(false);

      // Explicit consent (allowSavedKeyAcrossOrigin) permits reuse.
      const consented = await testOpenAiEndpoint(loadSettings(userDataDir, options), 'llm', {
        baseUrl: `${beta.url}/v1`,
        allowSavedKeyAcrossOrigin: true
      });
      expect(consented.ok).toBe(true);
      expect(beta.requests.at(-1)?.auth).toBe('Bearer sk-secret-alpha');

      // Explicitly clearing the key allows switching the origin.
      const cleared = saveSettingsWithResult(
        userDataDir,
        { llm: { baseUrl: `${beta.url}/v1`, apiKey: '' } },
        options
      );
      expect(cleared.ok).toBe(true);
      expect(cleared.settings.llm.apiKey).toBe('');
      expect(cleared.settings.llm.baseUrl).toBe(`${beta.url}/v1`);
    } finally {
      await alpha.close();
      await beta.close();
    }
  });

  it('guards all three endpoint kinds (asr.openai / llm / embedding)', () => {
    const userDataDir = freshDir('n01-kinds');
    const options = { env: emptyEnv(), homeDir: userDataDir };
    const initial = saveSettingsWithResult(
      userDataDir,
      {
        asr: { openai: { baseUrl: 'https://a.example.com/v1', apiKey: 'k-asr' } },
        llm: { baseUrl: 'https://a.example.com/v1', apiKey: 'k-llm' },
        embedding: { baseUrl: 'https://a.example.com/v1', apiKey: 'k-emb' }
      },
      options
    );
    expect(initial.ok).toBe(true);
    for (const patch of [
      { asr: { openai: { baseUrl: 'https://b.example.com/v1' } } },
      { llm: { baseUrl: 'https://b.example.com/v1' } },
      { embedding: { baseUrl: 'https://b.example.com/v1' } }
    ]) {
      const refused = saveSettingsWithResult(userDataDir, patch, options);
      expect(refused.ok).toBe(false);
      expect(refused.refused).toBe(true);
    }
    const settings = loadSettings(userDataDir, options);
    expect(settings.asr.openai.apiKey).toBe('k-asr');
    expect(settings.llm.apiKey).toBe('k-llm');
    expect(settings.embedding.apiKey).toBe('k-emb');
  });
});

describe('R4/M14 manual A transcript time base', () => {
  it('stores 1x continuous windows relative to audioWindowStart (120–150s, 5s → 5)', () => {
    const segments: AudioSubmitSegment[] = [
      {
        videoStartSeconds: 120,
        videoEndSeconds: 150,
        playbackRate: 1,
        durationSeconds: 30,
        wavOffsetSeconds: 0
      }
    ];
    expect(isContinuousAudioTimeline(segments)).toBe(true);
    const timeline = mapTranscriptToCourseTimeline([{ time: 5, text: '老师好' }], segments, {
      playbackBeforeCurrentTime: 150,
      durationSeconds: 30
    });
    expect(timeline.transcriptTimeBase).toBe('window_relative');
    expect(timeline.audioWindowStart).toBe(120);
    expect(timeline.segments).toEqual([{ time: 5, text: '老师好' }]);
    expect((timeline.audioWindowStart ?? 0) + (timeline.segments[0]?.time ?? 0)).toBe(125);
  });

  it('stores 2x continuous windows relative in course seconds (wall 5s → 10, anchor 120)', () => {
    const segments: AudioSubmitSegment[] = [
      {
        videoStartSeconds: 120,
        videoEndSeconds: 150,
        playbackRate: 2,
        durationSeconds: 15,
        wavOffsetSeconds: 0
      }
    ];
    const timeline = mapTranscriptToCourseTimeline([{ time: 5, text: '二倍速' }], segments, {
      playbackBeforeCurrentTime: 150,
      durationSeconds: 15
    });
    expect(timeline.transcriptTimeBase).toBe('window_relative');
    expect(timeline.audioWindowStart).toBe(120);
    expect(timeline.segments).toEqual([{ time: 10, text: '二倍速' }]);
    expect((timeline.audioWindowStart ?? 0) + (timeline.segments[0]?.time ?? 0)).toBe(130);
  });

  it('keeps rate-change splits continuous but marks backward seeks as course_absolute', () => {
    const continuous: AudioSubmitSegment[] = [
      {
        videoStartSeconds: 120,
        videoEndSeconds: 130,
        playbackRate: 2,
        durationSeconds: 5,
        wavOffsetSeconds: 0
      },
      {
        videoStartSeconds: 130,
        videoEndSeconds: 150,
        playbackRate: 1,
        durationSeconds: 20,
        wavOffsetSeconds: 5
      }
    ];
    expect(isContinuousAudioTimeline(continuous)).toBe(true);
    const rateTimeline = mapTranscriptToCourseTimeline(
      [
        { time: 0, text: 'a' },
        { time: 5, text: 'b' },
        { time: 10, text: 'c' }
      ],
      continuous,
      { playbackBeforeCurrentTime: 150, durationSeconds: 25 }
    );
    expect(rateTimeline.transcriptTimeBase).toBe('window_relative');
    expect(rateTimeline.audioWindowStart).toBe(120);
    expect(rateTimeline.segments.map((segment) => segment.time)).toEqual([0, 10, 15]);

    const rewind: AudioSubmitSegment[] = [
      {
        videoStartSeconds: 120,
        videoEndSeconds: 150,
        playbackRate: 1,
        durationSeconds: 30,
        wavOffsetSeconds: 0
      },
      {
        videoStartSeconds: 100,
        videoEndSeconds: 120,
        playbackRate: 1,
        durationSeconds: 20,
        wavOffsetSeconds: 30
      }
    ];
    expect(isContinuousAudioTimeline(rewind)).toBe(false);
    const rewindTimeline = mapTranscriptToCourseTimeline(
      [
        { time: 5, text: 'first' },
        { time: 35, text: 'rewound' }
      ],
      rewind,
      { playbackBeforeCurrentTime: 120, durationSeconds: 50 }
    );
    expect(rewindTimeline.transcriptTimeBase).toBe('course_absolute');
    expect(rewindTimeline.audioWindowStart).toBeNull();
    expect(rewindTimeline.segments.map((segment) => segment.time)).toEqual([105, 125]);
  });

  it('persists transcriptTimeBase through saveCard / setTranscript / readCard and migration', () => {
    const root = path.join(tmpRoot, 'r4-store');
    const store = new StudyStore(root);
    store.init();
    const id = '20261225-090000-r4base';
    saveCardFixture(store, id, {
      transcript: [{ time: 5, text: '老师好' }],
      transcriptTimeBase: 'window_relative'
    });
    expect(store.readCard(DAY, id)?.transcriptTimeBase).toBe('window_relative');

    store.setTranscript(DAY, id, [{ time: 125, text: '跳转后' }], null, {
      audioWindowStart: null,
      audioDurationSeconds: 60,
      transcriptSource: 'whisper-cli',
      transcriptTimeBase: 'course_absolute'
    });
    const card = store.readCard(DAY, id);
    expect(card?.transcriptTimeBase).toBe('course_absolute');
    expect(card?.transcript).toEqual([{ time: 125, text: '跳转后' }]);
    const withMeta = store.readCardWithMeta(id);
    expect(withMeta?.audioWindowStart).toBeNull();
    store.close();

    // Legacy DB without the new column migrates cleanly.
    const legacyRoot = path.join(tmpRoot, 'r4-legacy');
    fs.mkdirSync(legacyRoot, { recursive: true });
    const legacyDb = new DatabaseSync(path.join(legacyRoot, 'studydesk.db'));
    legacyDb.exec(`CREATE TABLE cards (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, created TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'webview',
      course TEXT NOT NULL DEFAULT '', course_url TEXT NOT NULL DEFAULT '', anchor TEXT NOT NULL DEFAULT '0:00',
      anchor_seconds REAL NOT NULL DEFAULT 0, image TEXT NOT NULL, captions TEXT NOT NULL DEFAULT '[]',
      transcript TEXT NOT NULL DEFAULT '[]', width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', audio TEXT
    )`);
    legacyDb.close();
    const migrated = new StudyStore(legacyRoot);
    migrated.init();
    const columns = (migrated as unknown as { db: DatabaseSync }).db
      .prepare('PRAGMA table_info(cards)')
      .all()
      .map((row) => String((row as { name: unknown }).name));
    expect(columns).toContain('transcript_time_base');
    expect(columns).toContain('task_id');
    expect(columns).toContain('operation_id');
    migrated.close();
  });
});

describe('R3 lesson note optimistic concurrency (IPC → SQLite)', () => {
  it('rejects the stale window and returns the latest note for dual-draft comparison', () => {
    const store = new StudyStore(path.join(tmpRoot, 'r3-store'));
    store.init();
    const courseUrl = 'https://www.bilibili.com/video/BV1r3Lesson/';
    const created = handleLessonNoteSaveRequest(store, {
      courseUrl,
      courseTitle: '数据结构',
      markdown: '初始稿'
    });
    expect(created.ok).toBe(true);
    expect(created.note?.revision).toBe(1);

    // Window B saves first from revision 1 → revision 2.
    const windowB = handleLessonNoteSaveRequest(store, {
      courseUrl,
      courseTitle: '数据结构',
      markdown: '窗口 B 的新稿',
      expectedRevision: 1,
      clientSaveSeq: 2
    });
    expect(windowB.ok).toBe(true);
    expect(windowB.note?.revision).toBe(2);
    expect(windowB.note?.markdown).toBe('窗口 B 的新稿');

    // Window A still believes revision 1 → must be rejected, never overwrite B.
    const windowA = handleLessonNoteSaveRequest(store, {
      courseUrl,
      courseTitle: '数据结构',
      markdown: '窗口 A 的旧稿',
      expectedRevision: 1,
      clientSaveSeq: 1
    });
    expect(windowA.ok).toBe(false);
    expect(windowA.conflict).toBe(true);
    expect(windowA.staleIgnored).toBe(true);
    expect(windowA.error).toBe(LESSON_NOTE_CONFLICT_ERROR);
    expect(windowA.note?.revision).toBe(2);
    expect(windowA.note?.markdown).toBe('窗口 B 的新稿');
    expect(store.getLessonNote(courseUrl)?.markdown).toBe('窗口 B 的新稿');

    // Non-numeric concurrency fields are ignored (type validation), legacy saves still work.
    const legacy = handleLessonNoteSaveRequest(store, {
      courseUrl,
      courseTitle: '数据结构',
      markdown: '第三次保存',
      expectedRevision: 'two' as unknown as number,
      clientSaveSeq: 'abc' as unknown as number
    });
    expect(legacy.ok).toBe(true);
    expect(legacy.note?.revision).toBe(3);
    store.close();
  });
});

describe('R1 vault overwrite binding + attachment rollback', () => {
  function vaultFixture(name: string): {
    store: StudyStore;
    notesVault: NotesVault;
    cardId: string;
    input: {
      courseUrl: string;
      subject: string;
      course: string;
      lesson: string;
      markdown: string;
    };
  } {
    const notesVault = new NotesVault(path.join(tmpRoot, `${name}-vault`));
    notesVault.init();
    const store = new StudyStore(path.join(tmpRoot, `${name}-store`));
    store.init();
    const cardId = `20261225-090000-${name}`;
    saveCardFixture(store, cardId);
    return {
      store,
      notesVault,
      cardId,
      input: {
        courseUrl: 'https://www.bilibili.com/video/BV1r1Vault/',
        subject: '数据结构',
        course: '数据结构',
        lesson: `第 ${name} 讲`,
        markdown: `# 随堂笔记\n\n![0:04 截图](studydesk-card:${cardId})\n\n原始正文`
      }
    };
  }

  it('refuses a stale overwrite hash, keeps the external edit and the vault image set', () => {
    const { store, notesVault, cardId, input } = vaultFixture('stale');
    const first = saveLessonNoteToVault({ store, notesVault }, input);
    expect(first.ok).toBe(true);
    const absPath = first.absPath as string;
    const assetAbs = path.join(
      notesVault.root,
      'notes',
      input.subject,
      input.course,
      'assets',
      `${cardId}.png`
    );
    expect(fs.existsSync(assetAbs)).toBe(true);
    const firstHash = sha256(fs.readFileSync(absPath));

    const externalEdit = fs.readFileSync(absPath, 'utf8').replace('原始正文', 'Obsidian 外部修改');
    fs.writeFileSync(absPath, externalEdit, 'utf8');
    const externalHash = sha256(fs.readFileSync(absPath));
    const assetsBefore = fs.readdirSync(path.dirname(assetAbs)).sort();

    const staleOverwrite = saveLessonNoteToVault(
      { store, notesVault },
      { ...input, mode: 'overwrite', expectedHash: firstHash }
    );
    expect(staleOverwrite.ok).toBe(false);
    expect(staleOverwrite.conflict).toBe(true);
    expect(staleOverwrite.existingRelPath).toBe(first.relPath);
    expect(staleOverwrite.existingHash).toBe(externalHash);
    expect(staleOverwrite.error).toBe(VAULT_OVERWRITE_CONFLICT_ERROR);
    expect(fs.readFileSync(absPath, 'utf8')).toBe(externalEdit);
    expect(fs.readdirSync(path.dirname(assetAbs)).sort()).toEqual(assetsBefore);

    // mode:overwrite without expectedHash is also refused.
    const unbound = saveLessonNoteToVault({ store, notesVault }, { ...input, mode: 'overwrite' });
    expect(unbound.ok).toBe(false);
    expect(unbound.conflict).toBe(true);
    expect(unbound.error).toBe(VAULT_OVERWRITE_CONFLICT_ERROR);
    expect(fs.readFileSync(absPath, 'utf8')).toBe(externalEdit);

    // The confirmed hash succeeds.
    const confirmed = saveLessonNoteToVault(
      { store, notesVault },
      { ...input, mode: 'overwrite', expectedHash: externalHash }
    );
    expect(confirmed.ok).toBe(true);
    expect(fs.readFileSync(absPath, 'utf8')).toContain('原始正文');
    store.close();
  });

  it('rolls back newly created assets (and restores pre-existing ones) when the note write fails', () => {
    const { store, notesVault, cardId, input } = vaultFixture('rollback');
    const assetDir = path.join(notesVault.root, 'notes', input.subject, input.course, 'assets');
    fs.mkdirSync(assetDir, { recursive: true });
    const assetAbs = path.join(assetDir, `${cardId}.png`);
    fs.writeFileSync(assetAbs, Buffer.from('PRE-EXISTING ASSET'));

    const spy = vi.spyOn(notesVault, 'writeNote').mockReturnValue({
      ok: false,
      error: '模拟正文写盘失败'
    });
    try {
      const failed = saveLessonNoteToVault({ store, notesVault }, input);
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain('模拟正文写盘失败');
    } finally {
      spy.mockRestore();
    }
    // Pre-existing asset is restored, never deleted.
    expect(fs.readFileSync(assetAbs, 'utf8')).toBe('PRE-EXISTING ASSET');

    // Brand-new asset must be removed on failure.
    fs.rmSync(assetAbs, { force: true });
    const spyAgain = vi.spyOn(notesVault, 'writeNote').mockReturnValue({
      ok: false,
      error: '再次失败'
    });
    try {
      const failedAgain = saveLessonNoteToVault({ store, notesVault }, input);
      expect(failedAgain.ok).toBe(false);
    } finally {
      spyAgain.mockRestore();
    }
    expect(fs.existsSync(assetAbs)).toBe(false);
    store.close();
  });

  it('notesVault.writeNote enforces expectedHash for explicit mode:overwrite', () => {
    const vault = new NotesVault(path.join(tmpRoot, 'r1-writenote-vault'));
    vault.init();
    const base = {
      subject: '数据结构',
      course: '课程',
      lesson: '讲次',
      kind: 'other' as const
    };
    const first = vault.writeNote({ ...base, mode: 'create', body: '第一版' });
    expect(first.ok).toBe(true);
    const abs = path.join(vault.root, ...first.path!.split('/'));
    const firstHash = hashVaultContent(fs.readFileSync(abs));

    const missingHash = vault.writeNote({ ...base, mode: 'overwrite', body: '第二版' });
    expect(missingHash.ok).toBe(false);
    expect(missingHash.conflict).toBe(true);
    expect(missingHash.error).toBe(VAULT_OVERWRITE_CONFLICT_ERROR);
    expect(missingHash.existingRelPath).toBe(first.path);
    expect(missingHash.existingHash).toBe(firstHash);

    const wrongHash = vault.writeNote({
      ...base,
      mode: 'overwrite',
      expectedHash: 'deadbeef',
      body: '第二版'
    });
    expect(wrongHash.ok).toBe(false);
    expect(wrongHash.conflict).toBe(true);

    const ok = vault.writeNote({
      ...base,
      mode: 'overwrite',
      expectedHash: firstHash,
      body: '第二版'
    });
    expect(ok.ok).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toContain('第二版');
  });
});

describe('D13 unsaved draft references and archive protection', () => {
  it('normalizes activeNoteRefs and merges them with stored notebook references', () => {
    const payload = {
      cardId: 'card-1',
      activeNoteRefs: [
        { cardId: 'card-1', lessonLabel: '第 2 讲 未保存草稿' },
        { cardId: 'card-other', lessonLabel: '其他卡' },
        { cardId: 'card-1', lessonLabel: '第 2 讲 未保存草稿' },
        { cardId: 'card-1', lessonLabel: '' }
      ]
    };
    const normalized = normalizeCardDeleteRequest(payload);
    expect(normalized.cardId).toBe('card-1');
    expect(normalized.options.activeNoteRefs).toHaveLength(4);
    expect(normalizeActiveNoteRefs('nope')).toEqual([]);

    const merged = mergeCardReferences('card-1', ['已保存讲次'], normalized.options.activeNoteRefs);
    expect(merged).toEqual(['已保存讲次', '第 2 讲 未保存草稿', '未保存草稿']);
    const plan = planCardDelete({
      references: merged,
      options: normalized.options,
      archiveAvailable: true
    });
    expect(plan).toEqual({ action: 'confirm', referencedByNotes: merged });
    // force bypasses the guard; archive schedules a soft archive.
    expect(
      planCardDelete({ references: merged, options: { force: true }, archiveAvailable: true })
    ).toEqual({ action: 'delete' });
    expect(
      planCardDelete({ references: merged, options: { archive: true }, archiveAvailable: true })
    ).toEqual({ action: 'archive' });
  });

  it('archives without deleting images so vault export can still resolve them', () => {
    const store = new StudyStore(path.join(tmpRoot, 'd13-store'));
    store.init();
    const id = '20261225-090000-d13';
    const saved = saveCardFixture(store, id);
    expect(store.archiveCard(DAY, id)).toBe(true);
    expect(store.readCard(DAY, id)?.archived).toBe(true);
    expect(store.listDay(DAY).some((card) => card.id === id)).toBe(false);
    expect(fs.existsSync(saved.imagePath)).toBe(true);
    const asset = resolveVaultCardImage(store, id);
    expect(asset?.cardId).toBe(id);
    expect(asset?.buffer.equals(TINY_PNG)).toBe(true);
    store.close();
  });
});

describe('B03 lesson switch audio guard', () => {
  const lessonA = 'https://www.bilibili.com/video/BV1lessonA/';
  const lessonB = 'https://www.bilibili.com/video/BV1lessonB/';

  it('passes courseUrl through the audio chunk payload normalizer', () => {
    const payload = toDistillAudioChunkPayload({
      taskId: 'task-1',
      wav: new Uint8Array([1, 2, 3]),
      durationSeconds: 10,
      windowEndSeconds: 10,
      sampleRate: 16000,
      courseUrl: `  ${lessonA}  `,
      chunkSeq: 3
    });
    expect(payload?.courseUrl).toBe(lessonA);
    expect(payload?.chunkSeq).toBe(3);
    const withoutUrl = toDistillAudioChunkPayload({
      taskId: 'task-1',
      wav: new Uint8Array([1]),
      durationSeconds: 1,
      windowEndSeconds: 1,
      sampleRate: 16000
    });
    expect(withoutUrl?.courseUrl).toBeUndefined();
  });

  it('rejects chunks from another lesson and re-enables only after returning to the task lesson', () => {
    expect(
      evaluateDistillAudioChunkLesson({
        chunkCourseUrl: lessonB,
        taskCourseUrl: lessonA,
        currentCourseUrl: lessonB
      }).ok
    ).toBe(false);
    expect(
      evaluateDistillAudioChunkLesson({
        chunkCourseUrl: lessonA,
        taskCourseUrl: lessonA,
        currentCourseUrl: lessonB
      }).ok
    ).toBe(true);
    expect(
      evaluateDistillAudioChunkLesson({
        chunkCourseUrl: lessonB,
        taskCourseUrl: lessonA,
        currentCourseUrl: lessonA
      }).ok
    ).toBe(false);

    // After switching away with auto-finalize OFF the task stays blocked.
    const blocked = evaluateDistillAudioChunkLesson({
      taskCourseUrl: lessonA,
      currentCourseUrl: lessonB,
      blockedForLessonSwitch: true
    });
    expect(blocked.ok).toBe(false);

    // Switching back to the original lesson clears the block.
    const returned = evaluateDistillAudioChunkLesson({
      taskCourseUrl: lessonA,
      currentCourseUrl: lessonA,
      blockedForLessonSwitch: true
    });
    expect(returned).toEqual({ ok: true, clearBlock: true });

    // A buffered tail chunk explicitly tagged with the task lesson is accepted.
    expect(
      evaluateDistillAudioChunkLesson({
        chunkCourseUrl: lessonA,
        taskCourseUrl: lessonA,
        currentCourseUrl: lessonB,
        blockedForLessonSwitch: true
      })
    ).toEqual({ ok: true });

    // Auto-finalize drain window accepts untagged tail chunks briefly.
    expect(
      evaluateDistillAudioChunkLesson({
        taskCourseUrl: lessonA,
        currentCourseUrl: lessonB,
        drainingAfterFinalize: true
      })
    ).toEqual({ ok: true });
  });
});

describe('E03 extension rateSegments timeline mapping', () => {
  const base = 1_000_000;
  const combined = [
    {
      wallStartMs: base,
      wallEndMs: base + 10_000,
      videoStart: 120,
      videoEnd: 140,
      playbackRate: 2
    },
    {
      wallStartMs: base + 10_000,
      wallEndMs: base + 13_000,
      videoStart: 140,
      videoEnd: 140,
      playbackRate: 1,
      paused: true
    },
    {
      wallStartMs: base + 13_000,
      wallEndMs: base + 23_000,
      videoStart: 300,
      videoEnd: 310,
      playbackRate: 1
    }
  ];

  it('maps 2x + pause + seek segments to exact course seconds', () => {
    expect(normalizeExtensionRateSegments(combined)).toHaveLength(3);
    const mapped = mapExtensionTranscriptTimeline(
      [
        { time: 5, text: '二倍速第五秒' },
        { time: 10, text: '正好到暂停' },
        { time: 11, text: '暂停中' },
        { time: 18, text: '跳转后第五秒' }
      ],
      { rateSegments: combined }
    );
    expect(mapped.timeEstimated).toBe(false);
    expect(mapped.segments.map((segment) => segment.time)).toEqual([130, 140, 140, 305]);
    // A seek broke the single window: store absolute course seconds.
    expect(mapped.transcriptTimeBase).toBe('course_absolute');
    expect(mapped.audioWindowStart).toBeNull();
  });

  it('keeps a continuous 2x window relative to audioWindowStart (wall 10s → +20s → 140s)', () => {
    const mapped = mapExtensionTranscriptTimeline([{ time: 10, text: '二倍速第十秒' }], {
      rateSegments: [
        {
          wallStartMs: 0,
          wallEndMs: 15_000,
          videoStart: 120,
          videoEnd: 150,
          playbackRate: 2
        }
      ]
    });
    expect(mapped.transcriptTimeBase).toBe('window_relative');
    expect(mapped.audioWindowStart).toBe(120);
    expect(mapped.segments[0]?.time).toBe(20);
    expect((mapped.audioWindowStart ?? 0) + (mapped.segments[0]?.time ?? 0)).toBe(140);
  });

  it('keeps rate-change splits continuous and flags legacy coarse anchors as estimated', () => {
    const rateChange = mapExtensionTranscriptTimeline(
      [
        { time: 5, text: 'a' },
        { time: 13, text: 'b' }
      ],
      {
        rateSegments: [
          {
            wallStartMs: 0,
            wallEndMs: 10_000,
            videoStart: 120,
            videoEnd: 140,
            playbackRate: 2
          },
          {
            wallStartMs: 10_000,
            wallEndMs: 20_000,
            videoStart: 140,
            videoEnd: 150,
            playbackRate: 1
          }
        ]
      }
    );
    expect(rateChange.transcriptTimeBase).toBe('window_relative');
    expect(rateChange.audioWindowStart).toBe(120);
    expect(rateChange.segments.map((segment) => segment.time)).toEqual([10, 23]);

    const legacyAnchored = mapExtensionTranscriptTimeline([{ time: 5, text: '旧扩展' }], {
      startedAtSeconds: 120,
      endedAtSeconds: 150
    });
    expect(legacyAnchored.transcriptTimeBase).toBe('window_relative');
    expect(legacyAnchored.audioWindowStart).toBe(120);
    expect(legacyAnchored.timeEstimated).toBe(false);

    const coarse = mapExtensionTranscriptTimeline([{ time: 5, text: '只有锚点' }], {});
    expect(coarse.timeEstimated).toBe(true);
    expect(coarse.segments[0]?.timeEstimated).toBe(true);
    expect(coarse.segments[0]?.time).toBe(5);

    const mismatched = mapExtensionTranscriptTimeline([{ time: 90, text: '越界' }], {
      startedAtSeconds: 120,
      endedAtSeconds: 150
    });
    expect(mismatched.timeEstimated).toBe(true);
    expect(mismatched.segments[0]?.timeEstimated).toBe(true);
  });
});

describe('E07 caption union coverage + preserved original captions', () => {
  it('computes union coverage and never skips ASR on head+tail-only captions', () => {
    expect(
      computeCaptionCoverageRatio(
        [
          [0, 3],
          [57, 60]
        ],
        0,
        60,
        60
      )
    ).toBeCloseTo(0.1, 6);
    expect(
      computeCaptionCoverageRatio(
        [
          [0, 3],
          [57, 60]
        ],
        0,
        60,
        null
      )
    ).toBe(0);
    expect(
      computeCaptionCoverageRatio(
        [
          [0, 3],
          [57, 60]
        ],
        0,
        60,
        0
      )
    ).toBe(0);
    // Overlapping intervals are merged before dividing (union length 40/60).
    expect(
      computeCaptionCoverageRatio(
        [
          [0, 30],
          [20, 40]
        ],
        0,
        60,
        60
      )
    ).toBeCloseTo(40 / 60, 6);
    // Intervals overlapping the window edge are clipped to the window.
    expect(computeCaptionCoverageRatio([[40, 160]], 0, 60, 60)).toBeCloseTo(20 / 60, 6);
    // Intervals outside the recording window contribute nothing.
    expect(computeCaptionCoverageRatio([[0, 60]], 120, 180, 60)).toBe(0);

    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        audioDurationSeconds: 60,
        captionCoverageRatio: 0.1
      })
    ).toBe(true);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        audioDurationSeconds: 60,
        captionCoverageRatio: 0.75
      })
    ).toBe(false);
    expect(
      shouldTranscribeExtensionAudio({
        hasCaptions: true,
        audioDurationSeconds: null,
        captionCoverageRatio: 1
      })
    ).toBe(true);

    const intervals = captionIntervalsFromCues([
      { from: 0 },
      { from: 4 },
      { from: 20 },
      { from: 57 }
    ]);
    expect(intervals).toEqual([
      [0, 4],
      [4, 10],
      [20, 26],
      [57, 63]
    ]);
  });

  it('keeps card.captions intact and records both sources in transcriptSource', () => {
    const store = new StudyStore(path.join(tmpRoot, 'e07-store'));
    store.init();
    const id = '20261225-090000-e07';
    saveCardFixture(store, id, {
      captions: ['[0:00] 第一句字幕', '[0:57] 最后一句字幕'],
      transcript: [{ time: 0, text: '第一句字幕' }],
      transcriptSource: 'captions'
    });
    store.setTranscript(DAY, id, [{ time: 5, text: 'ASR 补做句子' }], null, {
      audioWindowStart: 120,
      audioDurationSeconds: 60,
      transcriptSource: 'asr: whisper-cli · model（原字幕保留 2 条）',
      transcriptTimeBase: 'window_relative'
    });
    const card = store.readCard(DAY, id);
    expect(card?.captions).toEqual(['[0:00] 第一句字幕', '[0:57] 最后一句字幕']);
    expect(card?.transcript).toEqual([{ time: 5, text: 'ASR 补做句子' }]);
    const withMeta = store.readCardWithMeta(id);
    expect(withMeta?.transcriptSource).toContain('asr:');
    expect(withMeta?.transcriptSource).toContain('原字幕保留 2 条');
    store.close();
  });
});

describe('D02/D11 study day alignment', () => {
  const lessonA = 'https://www.bilibili.com/video/BV1dayA/';
  const lessonB = 'https://www.bilibili.com/video/BV1dayB/';

  it('joins the active distill task day for the same lesson, resets on a new lesson', () => {
    const activeTask = { day: '2026-12-24', sourceUrl: lessonA };
    expect(
      resolveActiveSessionDay({
        captureDay: '2026-12-25',
        activeTask,
        currentCourseUrl: `${lessonA}?spm_id_from=333.1&t=12`
      })
    ).toBe('2026-12-24');
    expect(
      resolveActiveSessionDay({
        captureDay: '2026-12-25',
        activeTask,
        currentCourseUrl: lessonB
      })
    ).toBe('2026-12-25');
    expect(
      resolveActiveSessionDay({
        captureDay: '2026-12-25',
        activeTask: null,
        currentCourseUrl: lessonA
      })
    ).toBe('2026-12-25');
    expect(
      resolveActiveSessionDay({
        captureDay: '2026-12-25',
        activeTask: { day: 'not-a-day', sourceUrl: lessonA },
        currentCourseUrl: lessonA
      })
    ).toBe('2026-12-25');
  });

  it('validates capturedAt and rolls the study day at 05:00, falling back safely', () => {
    const now = new Date(2026, 11, 25, 5, 1, 0).getTime();
    expect(parseCapturedAtStudyDay('2026-12-25T04:59:00', now)).toEqual({
      capturedAt: new Date('2026-12-25T04:59:00').toISOString(),
      day: '2026-12-24'
    });
    expect(parseCapturedAtStudyDay('2026-12-25T05:01:00', now)?.day).toBe('2026-12-25');
    expect(parseCapturedAtStudyDay(undefined, now)).toBeNull();
    expect(parseCapturedAtStudyDay('yesterday', now)).toBeNull();
    expect(parseCapturedAtStudyDay('2026-12-25 04:59', now)).toBeNull();
    // More than 30 days old / more than 5 minutes in the future.
    expect(parseCapturedAtStudyDay('2026-11-01T04:59:00', now)).toBeNull();
    expect(parseCapturedAtStudyDay('2026-12-25T05:07:00', now)).toBeNull();
    expect(parseCapturedAtStudyDay('2026-12-25T05:04:00', now)?.day).toBe('2026-12-25');

    // Delayed capture joins its capture day; with no active session it is not shifted.
    const delayed = parseCapturedAtStudyDay('2026-12-25T04:59:00', now);
    expect(
      resolveActiveSessionDay({
        captureDay: delayed?.day ?? dayKey(new Date(now)),
        activeTask: null,
        currentCourseUrl: lessonA
      })
    ).toBe('2026-12-24');

    // Same-day active distill session keeps a 05:01 capture on the session day.
    expect(
      resolveActiveSessionDay({
        captureDay: parseCapturedAtStudyDay('2026-12-25T05:05:00', now)?.day ?? '2026-12-25',
        activeTask: { day: '2026-12-24', sourceUrl: lessonA },
        currentCourseUrl: lessonA
      })
    ).toBe('2026-12-24');
  });
});

describe('A15 transcript status persistence for card refresh', () => {
  it('persists pending/failed/ok plus error while keeping the original audio path', () => {
    const store = new StudyStore(path.join(tmpRoot, 'a15-store'));
    store.init();
    const id = '20261225-090000-a15';
    const audioRel = store.writeAudio(DAY, id, TINY_WAV, 'wav');
    saveCardFixture(store, id, { audio: audioRel });

    store.setTranscriptStatus(DAY, id, 'pending', null);
    expect(store.readCard(DAY, id)?.transcriptStatus).toBe('pending');
    expect(store.readCard(DAY, id)?.transcriptError).toBeNull();

    store.setTranscriptStatus(DAY, id, 'failed', '转码失败：ffmpeg exited 1');
    const failed = store.readCard(DAY, id);
    expect(failed?.transcriptStatus).toBe('failed');
    expect(failed?.transcriptError).toBe('转码失败：ffmpeg exited 1');
    expect(failed?.audio).toBe(audioRel);
    expect(fs.existsSync(store.resolveAsset(audioRel))).toBe(true);
    expect(store.listDay(DAY).find((card) => card.id === id)?.transcriptStatus).toBe('failed');

    store.setTranscriptStatus(DAY, id, 'ok', null);
    expect(store.readCard(DAY, id)?.transcriptStatus).toBe('ok');
    expect(store.readCard(DAY, id)?.transcriptError).toBeNull();
    store.close();
  });
});

describe('M05 MCP descriptor shares STUDYDESK_USER_DATA without secrets', () => {
  it('produces identical command/args/env for self-check and copied config', () => {
    const userDataDir = '/tmp/Study Desk Test Dir';
    const shared = {
      command: '/opt/homebrew/bin/node',
      scriptPath: '/app/scripts/mcp.mjs',
      userDataDir
    };
    const descriptor = buildMcpServerDescriptor(shared);
    expect(descriptor).toEqual({
      command: '/opt/homebrew/bin/node',
      args: ['/app/scripts/mcp.mjs'],
      env: { STUDYDESK_USER_DATA: userDataDir }
    });
    const checkDescriptor = buildMcpServerDescriptor({ ...shared, extraArgs: ['--check'] });
    expect(checkDescriptor.command).toBe(descriptor.command);
    expect(checkDescriptor.args.slice(0, descriptor.args.length)).toEqual(descriptor.args);
    expect(checkDescriptor.env).toEqual(descriptor.env);

    const snippet = buildMcpServerSnippet({ ...shared, extraArgs: ['--demo'] });
    const parsed = JSON.parse(snippet) as {
      mcpServers: { studiedesk: typeof descriptor };
    };
    expect(parsed.mcpServers.studiedesk).toEqual({
      command: '/opt/homebrew/bin/node',
      args: ['/app/scripts/mcp.mjs', '--demo'],
      env: { STUDYDESK_USER_DATA: userDataDir }
    });
    expect(snippet).not.toContain('TOKEN');
    expect(snippet).not.toContain('token');
    expect(Object.keys(parsed.mcpServers.studiedesk.env)).toEqual(['STUDYDESK_USER_DATA']);
    // No userDataDir → no env block (keeps plain snippets minimal).
    expect(
      buildMcpServerDescriptor({
        command: 'node',
        scriptPath: '/app/scripts/mcp.mjs'
      }).env
    ).toBeUndefined();
  });
});

describe('M08 operation_id / task_id persistence', () => {
  it('deduplicates operationId across a restart and exposes task lookups', () => {
    const root = path.join(tmpRoot, 'm08-store');
    const firstStore = new StudyStore(root);
    firstStore.init();
    const id = '20261225-090000-m08';
    const saved = saveCardFixture(firstStore, id, {
      operationId: 'op-123',
      taskId: 'task-1'
    });
    expect(saved.card.operationId).toBe('op-123');
    expect(saved.card.taskId).toBe('task-1');
    expect(firstStore.readCard(DAY, id)?.operationId).toBe('op-123');
    firstStore.close();

    const reopened = new StudyStore(root);
    reopened.init();
    expect(reopened.findCardByOperationId('op-123')).toEqual({
      cardId: id,
      anchor: saved.card.anchor
    });
    expect(reopened.findCardByOperationId('op-missing')).toBeNull();

    const replay = saveCardFixture(reopened, '20261225-090001-m08-dup', {
      operationId: 'op-123',
      taskId: 'task-1'
    });
    expect(replay.card.id).toBe(id);
    expect(reopened.countAll()).toBe(1);
    expect(fs.readFileSync(saved.imagePath).equals(TINY_PNG)).toBe(true);
    expect(
      fs.existsSync(path.join(reopened.root, 'assets', DAY, '20261225-090001-m08-dup.png'))
    ).toBe(false);

    expect(reopened.listCardsByTaskId('task-1').map((card) => card.id)).toEqual([id]);
    reopened.setCardTaskId(DAY, id, 'task-2');
    expect(reopened.listCardsByTaskId('task-1')).toEqual([]);
    expect(reopened.listCardsByTaskId('task-2').map((card) => card.id)).toEqual([id]);
    expect(reopened.readCard(DAY, id)?.taskId).toBe('task-2');
    reopened.close();

    // Unique partial index enforces operation_id uniqueness at the DB layer.
    const db = new DatabaseSync(path.join(root, 'studydesk.db'));
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cards'")
      .all()
      .map((row) => String((row as { name: unknown }).name));
    db.close();
    expect(indexes).toContain('idx_cards_operation_id');
    expect(indexes).toContain('idx_cards_task_id');
  });
});

interface WatcherResult {
  state: { editable: boolean; composing: boolean; known: boolean };
  logs: string[];
  fire: (event: string) => void;
  doc: { activeElement: unknown };
}

function runInputWatcher(initialActive: unknown = null): WatcherResult {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const logs: string[] = [];
  const doc = {
    activeElement: initialActive as unknown,
    addEventListener: (event: string, listener: (...args: unknown[]) => void): void => {
      (listeners[event] ??= []).push(listener);
    },
    querySelectorAll: (): unknown[] => [],
    documentElement: null,
    __studydeskInputHooked: false
  };
  const win: Record<string, unknown> = {};
  const consoleObj = { debug: (message: string) => logs.push(message) };
  const run = new Function(
    'window',
    'document',
    'console',
    `return ${buildInputWatcherScript()};`
  ) as (window: unknown, document: unknown, consoleObj: unknown) => boolean;
  expect(run(win, doc, consoleObj)).toBe(true);
  return {
    state: win.__studydeskInputState as { editable: boolean; composing: boolean; known: boolean },
    logs,
    fire: (event) => {
      for (const listener of listeners[event] ?? []) listener();
    },
    doc
  };
}

describe('B05 cross-origin iframe probe → unknown, IME composing passes keys', () => {
  it('covers same-origin editable, same-origin plain, cross-origin iframe and IME composition', () => {
    // Same-origin editable field.
    const editable = runInputWatcher({ tagName: 'TEXTAREA' });
    expect(editable.state).toEqual({ editable: true, composing: false, known: true });

    // Same-origin plain region (typing there should not block S/A).
    const plain = runInputWatcher({ tagName: 'DIV' });
    expect(plain.state).toEqual({ editable: false, composing: false, known: true });

    // Cross-origin iframe: contentDocument is inaccessible → unknown (never stale false).
    const crossOrigin = runInputWatcher({
      tagName: 'IFRAME',
      contentDocument: null,
      contentWindow: null
    });
    expect(crossOrigin.state).toEqual({ editable: false, composing: false, known: false });
    expect(parseInputStateMessage(crossOrigin.logs.at(-1) ?? '')).toEqual({
      editable: false,
      composing: false,
      known: false
    });

    // iframe whose contentDocument getter throws (cross-origin access) → unknown.
    const throwingFrame: Record<string, unknown> = { tagName: 'IFRAME' };
    Object.defineProperty(throwingFrame, 'contentDocument', {
      get() {
        throw new Error('cross-origin blocked');
      }
    });
    const blocked = runInputWatcher(throwingFrame);
    expect(blocked.state).toEqual({ editable: false, composing: false, known: false });

    // Other embedded frame tags (WEBVIEW/OBJECT/EMBED) also report unknown.
    for (const tagName of ['WEBVIEW', 'OBJECT', 'EMBED']) {
      const embedded = runInputWatcher({ tagName });
      expect(embedded.state.known).toBe(false);
    }

    // Same-origin iframe with an editable inner active element is editable.
    const nestedEditable = runInputWatcher({
      tagName: 'IFRAME',
      contentDocument: { activeElement: { tagName: 'TEXTAREA' } }
    });
    expect(nestedEditable.state).toEqual({ editable: true, composing: false, known: true });
    const nestedPlain = runInputWatcher({
      tagName: 'IFRAME',
      contentDocument: { activeElement: { tagName: 'DIV' } }
    });
    expect(nestedPlain.state).toEqual({ editable: false, composing: false, known: true });

    // IME composition state marks composing + editable immediately.
    const ime = runInputWatcher({ tagName: 'DIV' });
    ime.fire('compositionstart');
    expect(ime.state).toEqual({ editable: true, composing: true, known: true });
    ime.fire('compositionend');
    expect(ime.state).toEqual({ editable: false, composing: false, known: true });
    expect(ime.logs.at(-1)?.startsWith(INPUT_STATE_CONSOLE_PREFIX)).toBe(true);

    // Main gate: unknown / composing / editable all pass keys through; idle blocks.
    expect(shouldPassKeyToWebPage({}, crossOrigin.state)).toBe(true);
    expect(shouldPassKeyToWebPage({}, { editable: false, composing: true, known: true })).toBe(
      true
    );
    expect(shouldPassKeyToWebPage({ isComposing: true }, plain.state)).toBe(true);
    expect(shouldPassKeyToWebPage({}, plain.state)).toBe(false);
  });
});

describe('W08 frozen selection geometry invalidation', () => {
  const bounds = { x: 0, y: 48, width: 800, height: 600 };

  it('detects geometry version and bounds changes before the mouse goes down', () => {
    expect(
      isSelectionGeometryStale(
        { geometryVersion: 3, courseBounds: bounds },
        { geometryVersion: 3, courseBounds: { ...bounds } }
      )
    ).toBe(false);
    expect(
      isSelectionGeometryStale(
        { geometryVersion: 3, courseBounds: bounds },
        { geometryVersion: 4, courseBounds: { ...bounds } }
      )
    ).toBe(true);
    expect(
      isSelectionGeometryStale(
        { geometryVersion: 3, courseBounds: bounds },
        { geometryVersion: 3, courseBounds: { ...bounds, width: 640 } }
      )
    ).toBe(true);
    expect(
      isSelectionGeometryStale(
        { geometryVersion: 3, courseBounds: bounds },
        { geometryVersion: 3, courseBounds: { ...bounds, x: 20 } }
      )
    ).toBe(true);
    expect(isSelectionGeometryStale(null, { geometryVersion: 3, courseBounds: bounds })).toBe(true);
    expect(
      isSelectionGeometryStale({ geometryVersion: 3 }, { geometryVersion: 3, courseBounds: bounds })
    ).toBe(false);
    expect(sameCourseGeometry(bounds, { ...bounds })).toBe(true);
    expect(sameCourseGeometry(bounds, { ...bounds, height: 601 })).toBe(false);
    expect(sameCourseGeometry(null, bounds)).toBe(false);
    expect(sameCourseGeometry(null, null)).toBe(true);
  });
});
