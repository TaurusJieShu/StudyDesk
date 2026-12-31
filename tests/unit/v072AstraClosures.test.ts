import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-v072-mock',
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

const commandControl = vi.hoisted(() => ({ failOfflineChunkIndex: -1 }));

vi.mock('../../src/plugins/video-distill/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof VideoDistillCommands>();
  return {
    ...actual,
    runCommand: async (
      command: string,
      args: string[],
      options: VideoDistillCommands.CommandRunOptions
    ) => {
      if (commandControl.failOfflineChunkIndex >= 0 && command === 'ffmpeg') {
        const target = `offline-chunk-${String(commandControl.failOfflineChunkIndex).padStart(3, '0')}.wav`;
        if (args.some((arg) => arg.endsWith(target))) {
          throw new actual.CommandError(
            command,
            'failed',
            `simulated chunk cut failure: ${target}`
          );
        }
      }
      return actual.runCommand(command, args, options);
    }
  };
});

import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry, type EnumerableRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import {
  NotesVault,
  VAULT_OVERWRITE_CONFLICT_ERROR,
  hashVaultContent
} from '../../src/entities/notes/notesVault';
import {
  LESSON_NOTE_CONFLICT_ERROR,
  StudyStore,
  type CardWithMeta
} from '../../src/entities/store/studyStore';
import { buildPack, stableSegmentIdFor } from '../../src/entities/vpm/pack';
import {
  configPath,
  loadConfigSafe,
  rotateReceiverToken,
  saveConfigSafe
} from '../../src/main/config';
import { saveLessonNoteToVault } from '../../src/main/lessonNoteVault';
import { mapExtensionTranscriptTimeline } from '../../src/main/main';
import { DocumentRenderer } from '../../src/plugins/pdf-ppt/renderer';
import { PdfPptStore } from '../../src/plugins/pdf-ppt/store';
import {
  defaultDraftsDir,
  draftHashForMarkdown,
  boundDraftVersionPath,
  readBoundPrivateDraft,
  readPrivateDraftPointer
} from '../../src/plugins/video-distill/aiDraft';
import {
  ASR_CHUNK_LIMITS,
  runLocalVideoSplit,
  wavDurationSeconds
} from '../../src/plugins/video-distill/localSplit';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import {
  VideoDistillServiceImpl,
  type VideoDistillServiceOptions
} from '../../src/plugins/video-distill/service';
import type { DocumentRecord } from '../../src/shared/pdfPpt';
import type { DistillTask } from '../../src/shared/tasks';
import type * as VideoDistillCommands from '../../src/plugins/video-distill/commands';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import { segmentMetaFor } from '../../extension/offscreen.js';

const DAY = '2026-12-25';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

let tmpRoot: string;
let tinyVideoPath: string;
const cleanups: Array<() => void | Promise<void>> = [];

function makePng(red: number, green: number, blue: number, width = 32, height = 18): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = red;
      png.data[offset + 1] = green;
      png.data[offset + 2] = blue;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeWav(seconds: number, sampleRate = 16_000): Buffer {
  const sampleCount = Math.round(seconds * sampleRate);
  const dataBytes = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 12_000);
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  return buffer;
}

function runFfmpeg(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
    timeout: 30_000
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `ffmpeg fixture failed: ${result.error?.message ?? String(result.stderr).slice(0, 400)}`
    );
  }
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

/**
 * background.js is a service-worker module that touches `chrome` at import
 * time, so its pure helpers are pulled out of the source and evaluated in a
 * tiny isolated scope (same technique as v071McpExtPdf's content helpers).
 */
function extractBackgroundHelpers<T>(names: string[]): T {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'extension/background.js'), 'utf8');
  const parts: string[] = [];
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`background.js is missing ${name}`);
    let depth = 0;
    let inString: string | null = null;
    let inLineComment = false;
    let end = -1;
    for (let index = source.indexOf('{', start); index < source.length; index += 1) {
      const char = source[index];
      const next = source[index + 1];
      if (inLineComment) {
        if (char === '\n') inLineComment = false;
        continue;
      }
      if (inString) {
        if (char === '\\') index += 1;
        else if (char === inString) inString = null;
        continue;
      }
      if (char === '/' && next === '/') {
        inLineComment = true;
        index += 1;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        inString = char;
        continue;
      }
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          end = index + 1;
          break;
        }
      }
    }
    if (end < 0) throw new Error(`unterminated ${name}`);
    parts.push(source.slice(start, end));
  }
  const factory = new Function(`${parts.join('\n')}\nreturn { ${names.join(', ')} };`);
  return factory() as T;
}

interface RebasedRateSegment {
  videoStart: number;
  videoEnd: number;
  wallStartMs: number;
  wallEndMs: number;
  playbackRate: number;
  paused?: boolean;
}

interface SliceMetaPatch {
  startedAtSeconds: number;
  endedAtSeconds: number;
  videoStartSeconds: number;
  videoEndSeconds: number;
  t: number;
  captionIntervals: Array<[number, number]>;
  rateSegments: RebasedRateSegment[];
}

interface BackgroundHelpers {
  clockRound: (value: unknown) => number | null;
  rebaseSegmentRateSegments: (
    segments: unknown,
    sliceStartMs?: number | null,
    sliceEndMs?: number | null
  ) => RebasedRateSegment[];
  clipCaptionIntervalsForSlice: (
    intervals: unknown,
    videoStart: unknown,
    videoEnd: unknown
  ) => Array<[number, number]>;
  summarizeSliceClock: (rateSegments: unknown) => {
    videoStartSeconds: number;
    videoEndSeconds: number;
    wallStartMs: number;
    wallEndMs: number;
  } | null;
  buildSliceMetaPatch: (input: {
    rateSegments?: unknown;
    captionIntervals?: unknown;
  }) => SliceMetaPatch | null;
}

const bg = extractBackgroundHelpers<BackgroundHelpers>([
  'clockRound',
  'playbackRateFor',
  'rebaseSegmentRateSegments',
  'clipCaptionIntervalsForSlice',
  'summarizeSliceClock',
  'buildSliceMetaPatch'
]);

function makeCard(
  overrides: Partial<CardWithMeta> & { id: string; anchorSeconds: number }
): CardWithMeta {
  const anchor = Math.max(0, Math.floor(overrides.anchorSeconds));
  return {
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'webview',
    track: 'manual',
    course: 'v0.7.2 回归课程',
    courseUrl: 'https://example.test/v072/course',
    anchor: `${Math.floor(anchor / 60)}:${String(anchor % 60).padStart(2, '0')}`,
    anchorSeconds: anchor,
    image: `assets/${DAY}/${overrides.id}.png`,
    audio: null,
    captions: [],
    transcript: [],
    width: 320,
    height: 180,
    note: '',
    durationSeconds: 300,
    audioWindowStart: null,
    audioDurationSeconds: null,
    transcriptSource: null,
    ...overrides
  };
}

function captureFrameSequence(
  frames: Array<{ png: Buffer; anchorSeconds: number; url?: string }>
): () => Promise<{
  png: Buffer;
  anchorSeconds: number;
  durationSeconds: number;
  title: string;
  url: string;
  paused: boolean;
  captureSource: 'video-canvas';
  playbackRate: number;
  seeking: boolean;
  readyState: number;
}> {
  let cursor = 0;
  return async () => {
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: 60,
      title: 'v072 测试',
      url: entry.url ?? 'http://127.0.0.1:9/v072.html',
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
}

interface MediaFixtureOptions {
  transcribe?: TranscriberLike['transcribe'];
  service?: Partial<VideoDistillServiceOptions>;
}

interface MediaFixture {
  root: string;
  vaultRoot: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  transcribeCalls: Array<{ wavPath: string; context?: unknown }>;
}

function setupMediaFixture(name: string, options: MediaFixtureOptions = {}): MediaFixture {
  const root = path.join(tmpRoot, name);
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcribeCalls: Array<{ wavPath: string; context?: unknown }> = [];
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · ggml-test.bin',
    transcribe: async (wavPath, context) => {
      transcribeCalls.push({ wavPath, context });
      if (options.transcribe) return options.transcribe(wavPath, context);
      return {
        ok: true,
        segments: [{ time: 0, text: '转写句子' }],
        engine: 'whisper-cli',
        detail: 'whisper-cli · ggml-test.bin'
      };
    }
  } as TranscriberLike;
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl({ scenePollMs: 20, ...options.service });
  service.setContext(ctx);
  return {
    root,
    vaultRoot,
    store,
    tasks,
    annotations,
    events,
    routes,
    service,
    ctx,
    transcribeCalls
  };
}

async function closeMediaFixture(fixture: MediaFixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

async function waitForTask(
  tasks: TaskStore,
  id: string,
  predicate: (task: DistillTask) => boolean,
  timeoutMs = 20_000
): Promise<DistillTask> {
  const deadline = Date.now() + timeoutMs;
  let last: DistillTask | null = null;
  while (Date.now() < deadline) {
    last = tasks.getTask(id);
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`task ${id} not ready in ${timeoutMs}ms: status=${last?.status ?? 'missing'}`);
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

function saveVaultCard(store: StudyStore, cardId: string): void {
  store.saveCard({
    id: cardId,
    day: DAY,
    created: '2026-12-25T09:00:00+08:00',
    course: 'v0.7.2 课程',
    courseUrl: 'https://example.test/v072/lesson',
    anchorSeconds: 4,
    note: '',
    width: 32,
    height: 18,
    png: makePng(120, 60, 200)
  });
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v072-astra-'));
  tinyVideoPath = path.join(tmpRoot, 'three-chunk.mp4');
  runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=128x72:rate=4:duration=2.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=2.5',
    '-c:v',
    'mpeg4',
    '-q:v',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    tinyVideoPath
  ]);
});

afterEach(() => {
  commandControl.failOfflineChunkIndex = -1;
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.7.2 R3 empty-lesson revision 0 + Vault path linking', () => {
  it('rejects a second expectedRevision:0 writer instead of overwriting the first draft', () => {
    const root = path.join(tmpRoot, 'r3-empty-lesson');
    const storeA = new StudyStore(root);
    storeA.init();
    const storeB = new StudyStore(root);
    storeB.init();
    try {
      const courseUrl = 'https://example.test/v072/r3-empty';
      const first = storeA.saveLessonNoteWithResult({
        courseUrl,
        courseTitle: 'R3 课程',
        markdown: '窗口甲的首稿',
        expectedRevision: 0
      });
      expect(first.ok).toBe(true);
      expect(first.staleIgnored).toBe(false);
      expect(first.note.revision).toBe(1);
      expect(first.note.markdown).toBe('窗口甲的首稿');

      // Window B also opened the empty lesson (expectedRevision 0) before A saved.
      const second = storeB.saveLessonNoteWithResult({
        courseUrl,
        courseTitle: 'R3 课程',
        markdown: '窗口乙的旧稿',
        expectedRevision: 0
      });
      expect(second.ok).toBe(false);
      expect(second.conflict).toBe(true);
      expect(second.staleIgnored).toBe(true);
      expect(second.error).toBe(LESSON_NOTE_CONFLICT_ERROR);
      expect(second.note.markdown).toBe('窗口甲的首稿');
      expect(second.note.revision).toBe(1);
      expect(storeA.getLessonNote(courseUrl)?.markdown).toBe('窗口甲的首稿');
      expect(storeA.getLessonNote(courseUrl)?.revision).toBe(1);

      // True TOCTOU: window C read "no row" before A inserted; its INSERT OR
      // IGNORE must yield a conflict with the existing row, never an overwrite
      // and never an uncaught UNIQUE constraint error.
      const storeC = new StudyStore(root);
      storeC.init();
      try {
        const staleRead = vi.spyOn(storeC, 'getLessonNote').mockReturnValueOnce(null);
        const raced = storeC.saveLessonNoteWithResult({
          courseUrl,
          courseTitle: 'R3 课程',
          markdown: '窗口丙竞态稿',
          expectedRevision: 0
        });
        staleRead.mockRestore();
        expect(raced.ok).toBe(false);
        expect(raced.conflict).toBe(true);
        expect(raced.staleIgnored).toBe(true);
        expect(raced.note.markdown).toBe('窗口甲的首稿');
        expect(storeC.getLessonNote(courseUrl)?.markdown).toBe('窗口甲的首稿');
      } finally {
        storeC.close();
      }
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('links the Vault path without overwriting a newer markdown saved by another window', async () => {
    const base = path.join(tmpRoot, 'r3-vault-link');
    const store = new StudyStore(path.join(base, 'store'));
    store.init();
    const vault = new NotesVault(path.join(base, 'vault'));
    vault.init();
    try {
      const courseUrl = 'https://example.test/v072/r3-vault';
      store.saveLessonNoteWithResult({
        courseUrl,
        courseTitle: 'R3 课程',
        day: DAY,
        markdown: '旧稿',
        expectedRevision: 0
      });
      const newer = store.saveLessonNoteWithResult({
        courseUrl,
        courseTitle: 'R3 课程',
        markdown: '乙窗保存的新版正文',
        expectedRevision: 1
      });
      expect(newer.ok).toBe(true);
      expect(newer.note.revision).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 8));

      // Window A exports its stale draft to the Vault: only the path may change.
      const exported = saveLessonNoteToVault(
        { store, notesVault: vault },
        {
          courseUrl,
          subject: '数据结构',
          course: 'R3 课程',
          lesson: '第 1 讲',
          markdown: '旧稿',
          mode: 'create'
        }
      );
      expect(exported.ok).toBe(true);
      const stored = store.getLessonNote(courseUrl)!;
      expect(stored.markdown).toBe('乙窗保存的新版正文');
      expect(stored.revision).toBe(2);
      expect(stored.vaultRelPath).toBe(exported.relPath);
      expect(stored.updatedAt).not.toBe(newer.note.updatedAt);
    } finally {
      store.close();
    }
  });

  it('setLessonNoteVaultPath inserts a placeholder row only when the lesson has no record', () => {
    const store = new StudyStore(path.join(tmpRoot, 'r3-placeholder'));
    store.init();
    try {
      const courseUrl = 'https://example.test/v072/r3-placeholder';
      expect(store.getLessonNote(courseUrl)).toBeNull();
      const inserted = store.setLessonNoteVaultPath(courseUrl, 'notes/x/y/z.md');
      expect(inserted).not.toBeNull();
      expect(inserted?.vaultRelPath).toBe('notes/x/y/z.md');
      expect(inserted?.revision).toBe(1);

      const saved = store.saveLessonNoteWithResult({
        courseUrl,
        courseTitle: 'R3 课程',
        markdown: '后续正文',
        expectedRevision: 1
      });
      expect(saved.ok).toBe(true);
      expect(saved.note.markdown).toBe('后续正文');
      expect(saved.note.vaultRelPath).toBe('notes/x/y/z.md');

      const relinked = store.setLessonNoteVaultPath(courseUrl, 'notes/x/y/new.md');
      expect(relinked?.markdown).toBe('后续正文');
      expect(relinked?.revision).toBe(2);
      expect(relinked?.vaultRelPath).toBe('notes/x/y/new.md');
    } finally {
      store.close();
    }
  });
});

describe('v0.7.2 R1 H1 overwrite binding + atomic exclusive create', () => {
  function r1Fixture(name: string): {
    store: StudyStore;
    vault: NotesVault;
    cardA: string;
    cardB: string;
    input: { courseUrl: string; subject: string; course: string; lesson: string; markdown: string };
  } {
    const base = path.join(tmpRoot, name);
    const store = new StudyStore(path.join(base, 'store'));
    store.init();
    const vault = new NotesVault(path.join(base, 'vault'));
    vault.init();
    const cardA = `${name}-card-a`;
    const cardB = `${name}-card-b`;
    saveVaultCard(store, cardA);
    saveVaultCard(store, cardB);
    return {
      store,
      vault,
      cardA,
      cardB,
      input: {
        courseUrl: `https://example.test/v072/${name}`,
        subject: '数据结构',
        course: 'v0.7.2 课程',
        lesson: `第 ${name} 讲`,
        markdown: `# 笔记\n\n![0:04](studydesk-card:${cardA})\n\nH1 正文`
      }
    };
  }

  it('refuses the H1 overwrite when an external edit turns the note into H2 during attachment writes and rolls back the new asset', () => {
    const { store, vault, cardB, input } = r1Fixture('r1-h2');
    const baseInput = {
      courseUrl: input.courseUrl,
      subject: input.subject,
      course: input.course,
      lesson: input.lesson,
      markdown: input.markdown
    };
    const first = saveLessonNoteToVault({ store, notesVault: vault }, baseInput);
    expect(first.ok).toBe(true);
    const noteAbs = first.absPath as string;
    const H1 = hashVaultContent(fs.readFileSync(noteAbs));
    const H2Content = `${fs.readFileSync(noteAbs, 'utf8')}\n外部编辑器改成 H2`;
    const H2 = hashVaultContent(H2Content);

    const assetB = path.join(
      vault.root,
      'notes',
      input.subject,
      input.course,
      'assets',
      `${cardB}.png`
    );
    const originalWriteAsset = vault.writeNoteAsset.bind(vault);
    const spy = vi.spyOn(vault, 'writeNoteAsset').mockImplementation((asset) => {
      const written = originalWriteAsset(asset);
      // Simulate the external editor saving H2 while attachments are written.
      fs.writeFileSync(noteAbs, H2Content, 'utf8');
      return written;
    });
    try {
      const second = saveLessonNoteToVault(
        { store, notesVault: vault },
        {
          ...baseInput,
          markdown: `# 笔记\n\n![0:05](studydesk-card:${cardB})\n\nH1 确认后的新正文`,
          mode: 'overwrite',
          expectedHash: H1
        }
      );
      expect(second.ok).toBe(false);
      expect(second.conflict).toBe(true);
      expect(second.existingHash).toBe(H2);
      expect(second.error).toBe(VAULT_OVERWRITE_CONFLICT_ERROR);
      // The external H2 body wins and the freshly created attachment is rolled back.
      expect(fs.readFileSync(noteAbs, 'utf8')).toBe(H2Content);
      expect(fs.existsSync(assetB)).toBe(false);
    } finally {
      spy.mockRestore();
      store.close();
    }
  });

  it('never silently overwrites a note created concurrently during create / new_copy attachments', () => {
    const { store, vault, cardB, input } = r1Fixture('r1-create-race');
    const targetRel = vault.noteRelPath(input.subject, input.course, input.lesson, 'other');
    const targetAbs = path.join(vault.root, ...targetRel.split('/'));
    const variant2Rel = vault.noteRelPath(input.subject, input.course, input.lesson, 'other', 2);
    const variant2Abs = path.join(vault.root, ...variant2Rel.split('/'));
    const rival = '# 同期出现的同名笔记\n\nrival body\n';
    const rivalVariant = '# 同期出现的副本\n\nrival copy\n';
    const assetB = path.join(
      vault.root,
      'notes',
      input.subject,
      input.course,
      'assets',
      `${cardB}.png`
    );
    const markdown = `# 笔记\n\n![0:05](studydesk-card:${cardB})\n\n并发新稿`;

    const originalWriteAsset = vault.writeNoteAsset.bind(vault);
    let rivalCreated = false;
    const spy = vi.spyOn(vault, 'writeNoteAsset').mockImplementation((asset) => {
      const written = originalWriteAsset(asset);
      if (!rivalCreated) {
        rivalCreated = true;
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.writeFileSync(targetAbs, rival, 'utf8');
      }
      return written;
    });
    try {
      const created = saveLessonNoteToVault(
        { store, notesVault: vault },
        { ...input, markdown, mode: 'create' }
      );
      expect(created.ok).toBe(false);
      expect(created.conflict).toBe(true);
      expect(created.existingHash).toBe(hashVaultContent(rival));
      expect(fs.readFileSync(targetAbs, 'utf8')).toBe(rival);
      expect(fs.existsSync(assetB)).toBe(false);

      // new_copy: variant 1 blocks variant 2; variant 2 is created concurrently.
      rivalCreated = false;
      spy.mockImplementation((asset) => {
        const written = originalWriteAsset(asset);
        if (!rivalCreated) {
          rivalCreated = true;
          fs.mkdirSync(path.dirname(variant2Abs), { recursive: true });
          fs.writeFileSync(variant2Abs, rivalVariant, 'utf8');
        }
        return written;
      });
      const copied = saveLessonNoteToVault(
        { store, notesVault: vault },
        { ...input, markdown, mode: 'new_copy' }
      );
      expect(copied.ok).toBe(false);
      expect(copied.conflict).toBe(true);
      expect(copied.existingHash).toBe(hashVaultContent(rivalVariant));
      expect(fs.readFileSync(variant2Abs, 'utf8')).toBe(rivalVariant);
      expect(fs.existsSync(assetB)).toBe(false);
    } finally {
      spy.mockRestore();
      store.close();
    }
  });

  it('writeNote uses an atomic exclusive create when a file appears after the existence check', () => {
    const vault = new NotesVault(path.join(tmpRoot, 'r1-writenote-race'));
    vault.init();
    const base = {
      subject: '数据结构',
      course: '课程',
      lesson: '讲次',
      kind: 'other' as const
    };
    const first = vault.writeNote({ ...base, mode: 'create', body: '原始内容' });
    expect(first.ok).toBe(true);
    const abs = path.join(vault.root, ...first.path!.split('/'));
    const original = fs.readFileSync(abs, 'utf8');
    const realExists = fs.existsSync.bind(fs);
    const spy = vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => {
      if (String(candidate) === abs) return false; // simulate the TOCTOU window
      return realExists(candidate);
    });
    try {
      const raced = vault.writeNote({ ...base, mode: 'create', body: '并发覆盖尝试' });
      expect(raced.ok).toBe(false);
      expect(raced.conflict).toBe(true);
      expect(raced.existingHash).toBe(hashVaultContent(original));
      expect(fs.readFileSync(abs, 'utf8')).toBe(original);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('v0.7.2 R5 snapshot hash recomputation + required expectedDraftHash', () => {
  it('rejects an in-place tampered snapshot before any Vault write', async () => {
    let generated = 0;
    const fixture = setupMediaFixture('r5-tamper', {
      service: {
        generateAiDraft: async (task) => {
          generated += 1;
          return {
            ok: true,
            taskId: task.id,
            draftMarkdown: generated === 1 ? '# 审阅稿\n\n- 已审阅要点' : '# 新版\n\n- 新要点',
            model: 'mock-llm',
            chars: 20
          };
        }
      }
    });
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'R5 篡改',
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '第 1 讲',
        day: DAY
      });
      const gen = await fixture.service.generateAiDraft(task.id);
      expect(gen.ok).toBe(true);
      const draftsDir = defaultDraftsDir(fixture.store.root);
      expect(gen.draftPath).toBe(boundDraftVersionPath(draftsDir, task.id, gen.draftId!));

      // Tamper with the snapshot file in place (mtime-only/partial sync).
      const tampered = fs
        .readFileSync(gen.draftPath!, 'utf8')
        .replace('- 已审阅要点', '- 被同步工具篡改的要点');
      fs.writeFileSync(gen.draftPath!, tampered, 'utf8');
      const actualHash = draftHashForMarkdown(tampered);
      expect(actualHash).not.toBe(gen.draftHash);

      const pointer = readPrivateDraftPointer(draftsDir, task.id)!;
      expect(readBoundPrivateDraft(draftsDir, pointer)).toBeNull();
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);

      const published = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftId: gen.draftId,
        expectedDraftHash: gen.draftHash
      });
      expect(published.ok).toBe(false);
      expect(published.staleDraft).toBe(true);
      expect(published.draftHash).toBeUndefined();
      expect(published.draftMarkdown).toBeUndefined();
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);
    } finally {
      await closeMediaFixture(fixture);
    }
  });

  it('requires a non-empty expectedDraftHash in publishAiDraft and the HTTP route (409)', async () => {
    const fixture = setupMediaFixture('r5-required-hash', {
      service: {
        generateAiDraft: async (task) => ({
          ok: true,
          taskId: task.id,
          draftMarkdown: '# 预览稿\n\n- 必须绑定哈希',
          model: 'mock-llm',
          chars: 20
        })
      }
    });
    fixture.routes.registerRoute(
      'video-distill',
      createVideoDistillRoutes(fixture.service, fixture.ctx)
    );
    const server = await startRouteServer(fixture.routes);
    try {
      const task = fixture.tasks.createTask({
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: 'R5 必须哈希',
        subject: '数据结构',
        course: '数据结构课程',
        lesson: '第 2 讲',
        day: DAY
      });
      const gen = await fixture.service.generateAiDraft(task.id);
      expect(gen.ok).toBe(true);

      const missing = await fixture.service.publishAiDraft({ taskId: task.id });
      expect(missing.ok).toBe(false);
      expect(missing.staleDraft).toBe(true);
      expect(missing.draftHash).toBe(gen.draftHash);
      expect(missing.draftMarkdown).toBe('# 预览稿\n\n- 必须绑定哈希');
      expect(missing.error).toBe('发布私有 AI 初稿必须先预览并绑定版本哈希，请刷新审阅后再发布。');
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);

      const blankRoute = await fetch(
        `${server.url}/api/tasks/${encodeURIComponent(task.id)}/ai-draft/publish`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'create', expectedDraftHash: '   ' })
        }
      );
      expect(blankRoute.status).toBe(409);
      const blankBody = (await blankRoute.json()) as {
        staleDraft?: boolean;
        draftHash?: string;
        error?: string;
      };
      expect(blankBody.staleDraft).toBe(true);
      expect(blankBody.draftHash).toBe(gen.draftHash);
      expect(blankBody.error).toContain('必须先预览并绑定版本哈希');
      expect(listFilesRecursive(fixture.vaultRoot)).toEqual([]);

      const okRoute = await fetch(
        `${server.url}/api/tasks/${encodeURIComponent(task.id)}/ai-draft/publish`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedDraftHash: gen.draftHash, expectedDraftId: gen.draftId })
        }
      );
      expect(okRoute.status).toBe(200);
      const okBody = (await okRoute.json()) as { ok?: boolean; draftHash?: string };
      expect(okBody.ok).toBe(true);
      expect(okBody.draftHash).toBe(gen.draftHash);
      expect(listFilesRecursive(fixture.vaultRoot).length).toBe(1);
    } finally {
      await server.close();
      await closeMediaFixture(fixture);
    }
  });
});

describe('v0.7.2 R2 recordAudioChunk failure is never ACKed as persisted', () => {
  it('returns { ok:false, persisted:false } on SQLite failure and accepts a clean retry', async () => {
    const fixture = setupMediaFixture('r2-record-throws');
    try {
      const url = 'http://127.0.0.1:9/r2-fail.html';
      const sequence = captureFrameSequence([{ png: makePng(10, 20, 30), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'R2 落库失败',
          course: 'R2 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true
        },
        sequence
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const spy = vi.spyOn(fixture.tasks, 'recordAudioChunk').mockImplementation(() => {
        throw new Error('SQLITE_BUSY: simulated audio chunk row failure');
      });
      let failed;
      try {
        failed = await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(2),
          durationSeconds: 2,
          windowEndSeconds: 10,
          sampleRate: 16_000,
          videoStartSeconds: 0,
          videoEndSeconds: 10,
          chunkSeq: 7
        });
      } finally {
        spy.mockRestore();
      }
      expect(failed.ok).toBe(false);
      expect(failed.persisted).toBe(false);
      expect(failed.error).toBe('音频分片落库记录失败，已保留本地重试机会');
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(0);

      // The same chunkSeq can be re-sent once persistence works again.
      const retried = await fixture.service.ingestAudioChunk({
        taskId,
        wav: makeWav(2),
        durationSeconds: 2,
        windowEndSeconds: 10,
        sampleRate: 16_000,
        videoStartSeconds: 0,
        videoEndSeconds: 10,
        chunkSeq: 7
      });
      expect(retried.ok).toBe(true);
      expect(retried.persisted).toBe(true);
      expect(fixture.tasks.listAudioChunks(taskId)).toHaveLength(1);
      await fixture.service.stopWebDistill();
      await fixture.service.waitForSessionAudioDrain(taskId, 15_000);
    } finally {
      await closeMediaFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7.2 A05/A09 source-WAV re-cut + exclusive pending/failed counters', () => {
  it('counts one failed realtime chunk as pending=0, failed=1 (never double-counted) and retries cleanly', async () => {
    let failMiddle = true;
    const fixture = setupMediaFixture('a05-exclusive-count', {
      transcribe: async (wavPath) => {
        const match = /asr-(?:chunk-)?(\d{3})\.wav$/.exec(wavPath);
        const index = match?.[1] ?? '000';
        if (index === '001' && failMiddle) return { ok: false, error: 'middle chunk failed' };
        return { ok: true, segments: [{ time: 0, text: `块${index}` }], engine: 'whisper-cli' };
      }
    });
    const originalMaxSeconds = ASR_CHUNK_LIMITS['local-whisper'].maxSeconds;
    ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = 1;
    try {
      const sourceUrl = pathToFileURL(tinyVideoPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'A05 排他计数',
        subject: '测试',
        course: 'A05 课程',
        lesson: '第 1 讲',
        sourceUrl,
        day: DAY,
        asrMode: 'realtime',
        asrProvider: 'local-whisper'
      });
      const split = await runLocalVideoSplit({
        ctx: fixture.ctx,
        task,
        filePath: tinyVideoPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '',
        course: 'A05 课程',
        lesson: '第 1 讲',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: true,
        asrMode: 'realtime',
        asrProvider: 'local-whisper',
        captureAudio: true
      });
      expect(split).not.toBeNull();
      let current = fixture.tasks.getTask(task.id)!;
      expect(current.audioChunkCount).toBe(3);
      expect(current.failedAudioChunks).toBe(1);
      expect(current.pendingAudioChunks).toBe(0);
      expect(fixture.tasks.listAudioChunks(task.id).map((row) => row.status)).toEqual([
        'ok',
        'failed',
        'ok'
      ]);

      // Retry while it still fails: still pending=0 / failed=1.
      const retryOne = await fixture.service.runOfflineAsr(task.id);
      // Contract upgrade (Item 251): a run where every retried chunk fails is not ok.
      expect(retryOne.ok).toBe(false);
      expect(retryOne.error).toBeTruthy();
      current = fixture.tasks.getTask(task.id)!;
      expect(current.failedAudioChunks).toBe(1);
      expect(current.pendingAudioChunks).toBe(0);

      failMiddle = false;
      const retryTwo = await fixture.service.runOfflineAsr(task.id);
      expect(retryTwo.ok).toBe(true);
      current = fixture.tasks.getTask(task.id)!;
      expect(current.failedAudioChunks).toBe(0);
      expect(current.pendingAudioChunks).toBe(0);
      expect(current.segmentCount).toBe(3);
    } finally {
      ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = originalMaxSeconds;
      await closeMediaFixture(fixture);
    }
  }, 60_000);

  it('records the full source WAV for a failed cut and re-cuts it on offline retry', async () => {
    const fixture = setupMediaFixture('a05-cut-failure', {
      service: {
        generateAiDraft: async (task) => ({
          ok: true,
          taskId: task.id,
          draftMarkdown: '# Same body after re-cut'
        })
      },
      transcribe: async (wavPath) => {
        const match = /asr-(?:chunk-)?(\d{3})\.wav$/.exec(wavPath);
        const index = match?.[1] ?? '000';
        return { ok: true, segments: [{ time: 0, text: `块${index}` }], engine: 'whisper-cli' };
      }
    });
    const originalMaxSeconds = ASR_CHUNK_LIMITS['local-whisper'].maxSeconds;
    ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = 1;
    commandControl.failOfflineChunkIndex = 1;
    try {
      const sourceUrl = pathToFileURL(tinyVideoPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'A05 切块失败',
        subject: '测试',
        course: 'A05 课程',
        lesson: '第 1 讲',
        sourceUrl,
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const split = await runLocalVideoSplit({
        ctx: fixture.ctx,
        task,
        filePath: tinyVideoPath,
        sourceUrl,
        day: DAY,
        title: task.title,
        subject: '',
        course: 'A05 课程',
        lesson: '第 1 讲',
        frameMode: 'interval',
        intervalSeconds: 1,
        runAsr: false,
        asrMode: 'offline',
        asrProvider: 'local-whisper',
        captureAudio: true
      });
      expect(split).not.toBeNull();
      const afterSplit = fixture.tasks.getTask(task.id)!;
      // 3 chunks: 2 pending + 1 failed — failed is NOT counted into pending.
      expect(afterSplit.failedAudioChunks).toBe(1);
      expect(afterSplit.pendingAudioChunks).toBe(2);
      expect(afterSplit.audioChunkCount).toBe(3);

      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows.map((row) => row.status)).toEqual(['pending', 'failed', 'pending']);
      const failedRow = rows[1]!;
      const card = fixture.store.readCardWithMeta(failedRow.cardId);
      expect(card?.audio).toBeTruthy();
      // The failed cut stores the FULL source WAV + exact span for re-cutting.
      expect(failedRow.audioRelPath).toBe(card!.audio);
      expect(fs.existsSync(fixture.store.resolveAsset(failedRow.audioRelPath))).toBe(true);
      expect(failedRow.startSec).toBeCloseTo(1, 1);
      expect(failedRow.endSec).toBeCloseTo(2, 1);
      expect(failedRow.endSec! - failedRow.startSec!).toBeGreaterThan(0.5);

      const draftBeforeRetry = await fixture.service.generateAiDraft(task.id);
      expect(draftBeforeRetry.ok).toBe(true);
      commandControl.failOfflineChunkIndex = -1;
      const retried = await fixture.service.runOfflineAsr(task.id);
      expect(retried.ok).toBe(true);
      const afterRetry = fixture.tasks.getTask(task.id)!;
      expect(afterRetry.failedAudioChunks).toBe(0);
      expect(afterRetry.pendingAudioChunks).toBe(0);
      expect(afterRetry.status).toBe('ready_for_agent');
      expect(afterRetry.packId).toBe(afterSplit.packId);
      expect((await fixture.service.readAiDraft(task.id)).ok).toBe(false);
      const old = await fixture.service.publishAiDraft({
        taskId: task.id,
        expectedDraftHash: draftBeforeRetry.draftHash,
        expectedDraftId: draftBeforeRetry.draftId
      });
      expect(old.ok).toBe(false);
      const draftAfterRetry = await fixture.service.generateAiDraft(task.id);
      expect(draftAfterRetry).toMatchObject({ ok: true, draftHash: draftBeforeRetry.draftHash });
      expect(draftAfterRetry.draftId).not.toBe(draftBeforeRetry.draftId);
      const rowsAfter = fixture.tasks.listAudioChunks(task.id);
      expect(rowsAfter.every((row) => row.status === 'ok')).toBe(true);
      expect(rowsAfter[1]!.audioRelPath).not.toBe(card!.audio);
      expect(fs.existsSync(fixture.store.resolveAsset(rowsAfter[1]!.audioRelPath))).toBe(true);
      expect(
        fixture.transcribeCalls.some((call) => /asr-(?:chunk-)?001\.wav$/.test(call.wavPath))
      ).toBe(true);
      expect(
        fixture.store
          .listCardsByTaskId(task.id)
          .sort((a, b) => a.anchorSeconds - b.anchorSeconds)
          .flatMap((item) => item.transcript.map((seg) => seg.text))
      ).toEqual(['块000', '块001', '块002']);
    } finally {
      ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = originalMaxSeconds;
      await closeMediaFixture(fixture);
    }
  }, 60_000);

  it('re-cuts a missing slice file from the owning card source WAV + [startSec, endSec]', async () => {
    const fixture = setupMediaFixture('a05-missing-slice');
    try {
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'ready_for_agent',
        title: 'A05 缺片重切',
        subject: '测试',
        course: 'A05 课程',
        lesson: '第 1 讲',
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const cardId = '20261225-101500-a05recut';
      const sourceRel = fixture.store.writeAudio(DAY, cardId, makeWav(3), 'wav');
      fixture.store.saveCard({
        id: cardId,
        day: DAY,
        created: '2026-12-25T10:15:00+08:00',
        source: 'webview',
        track: 'distill',
        course: 'A05 课程',
        courseUrl: 'https://example.test/v072/a05',
        anchorSeconds: 0,
        note: '',
        width: 2,
        height: 2,
        png: TINY_PNG,
        audio: sourceRel,
        taskId: task.id
      });
      const missingSliceRel = `audio/${DAY}/deleted-slice-000.wav`;
      fixture.tasks.recordAudioChunk({
        taskId: task.id,
        cardId,
        chunkIndex: 0,
        chunkSeq: 0,
        audioRelPath: missingSliceRel,
        startSec: 1,
        endSec: 2,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'failed',
        segments: [],
        error: 'ffmpeg cut failed',
        source: 'local-video-split'
      });

      const retried = await fixture.service.runOfflineAsr(task.id);
      expect(retried.ok).toBe(true);
      const rows = fixture.tasks.listAudioChunks(task.id);
      expect(rows[0]!.status).toBe('ok');
      expect(rows[0]!.audioRelPath).not.toBe(missingSliceRel);
      expect(rows[0]!.audioRelPath).not.toBe(sourceRel);
      const recutAbs = fixture.store.resolveAsset(rows[0]!.audioRelPath);
      expect(fs.existsSync(recutAbs)).toBe(true);
      // The re-cut slice covers exactly [1s, 2s] out of the 3s source WAV.
      expect(wavDurationSeconds(fs.readFileSync(recutAbs))).toBeCloseTo(1, 1);
      const taskAfter = fixture.tasks.getTask(task.id)!;
      expect(taskAfter.failedAudioChunks).toBe(0);
      expect(taskAfter.pendingAudioChunks).toBe(0);
      const transcript = fixture.store.readCardWithMeta(cardId)?.transcript ?? [];
      expect(transcript).toHaveLength(1);
      expect(transcript[0]!.time).toBe(1);
    } finally {
      await closeMediaFixture(fixture);
    }
  }, 60_000);

  it('blocks 100% completion when a task_audio_chunks row write fails', async () => {
    const fixture = setupMediaFixture('a05-row-write-fail');
    const originalMaxSeconds = ASR_CHUNK_LIMITS['local-whisper'].maxSeconds;
    ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = 1;
    try {
      const sourceUrl = pathToFileURL(tinyVideoPath).href;
      const task = fixture.tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'A05 行写失败',
        subject: '测试',
        course: 'A05 课程',
        lesson: '第 1 讲',
        sourceUrl,
        day: DAY,
        asrMode: 'offline',
        asrProvider: 'local-whisper'
      });
      const spy = vi.spyOn(fixture.tasks, 'recordAudioChunk').mockImplementation(() => {
        throw new Error('sqlite write failed');
      });
      try {
        await runLocalVideoSplit({
          ctx: fixture.ctx,
          task,
          filePath: tinyVideoPath,
          sourceUrl,
          day: DAY,
          title: task.title,
          subject: '',
          course: 'A05 课程',
          lesson: '第 1 讲',
          frameMode: 'interval',
          intervalSeconds: 1,
          runAsr: false,
          asrMode: 'offline',
          asrProvider: 'local-whisper',
          captureAudio: true
        });
      } finally {
        spy.mockRestore();
      }
      const finalTask = fixture.tasks.getTask(task.id)!;
      expect(finalTask.status).toBe('failed');
      expect(finalTask.progress).toBeLessThan(100);
      expect(finalTask.progress).toBe(95);
      expect(finalTask.error).toContain('task_audio_chunks');
      expect(fixture.tasks.listAudioChunks(task.id)).toHaveLength(0);
    } finally {
      ASR_CHUNK_LIMITS['local-whisper'].maxSeconds = originalMaxSeconds;
      await closeMediaFixture(fixture);
    }
  }, 60_000);

  it('keeps pending/failed exclusive for partial offline retries and reports the total as outstanding', async () => {
    let call = 0;
    const fixture = setupMediaFixture('a05-offline-partial', {
      transcribe: async (wavPath) => {
        call += 1;
        if (call === 2) return { ok: false, error: 'second chunk failed' };
        return {
          ok: true,
          segments: [{ time: 0, text: `段 ${call} ${path.basename(wavPath)}` }],
          engine: 'whisper-cli'
        };
      }
    });
    try {
      const url = 'http://127.0.0.1:9/a05-offline.html';
      const sequence = captureFrameSequence([{ png: makePng(30, 60, 90), anchorSeconds: 0, url }]);
      const started = await fixture.service.startWebDistill(
        {
          mode: 'auto_capture',
          url,
          title: 'A05 离线',
          course: 'A05 课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: true,
          asrMode: 'offline'
        },
        sequence
      );
      const taskId = started.task!.id;
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      for (let index = 0; index < 3; index += 1) {
        const ingested = await fixture.service.ingestAudioChunk({
          taskId,
          wav: makeWav(1),
          durationSeconds: 1,
          windowEndSeconds: 5 * (index + 1),
          sampleRate: 16_000,
          videoStartSeconds: 5 * index,
          videoEndSeconds: 5 * (index + 1)
        });
        expect(ingested.ok).toBe(true);
      }
      expect(fixture.tasks.getTask(taskId)?.pendingAudioChunks).toBe(3);
      await fixture.service.stopWebDistill();
      const firstRun = await fixture.service.runOfflineAsr(taskId);
      expect(firstRun.ok).toBe(true);
      const task = fixture.tasks.getTask(taskId)!;
      expect(task.failedAudioChunks).toBe(1);
      expect(task.pendingAudioChunks).toBe(0);
      expect(task.coverageNote).toContain('仍有 1 段未完成');
    } finally {
      await closeMediaFixture(fixture);
    }
  }, 60_000);
});

describe('v0.7.2 E03/M09 per-roll segment clocks and caption intervals', () => {
  it('rebases each rolled slice so slice 2 at 2x maps 5s to 130 + 2T (not 130)', () => {
    const T = 40; // wall seconds recorded before the roll
    const start0 = 1_000_000;
    const end0 = start0 + T * 1000;
    const rawSlice0 = [
      {
        videoStart: 120,
        videoEnd: 120 + 2 * T,
        wallStartMs: start0,
        wallEndMs: end0,
        playbackRate: 2,
        paused: false
      }
    ];
    const rebased0 = bg.rebaseSegmentRateSegments(rawSlice0, start0, end0);
    expect(rebased0).toEqual([
      {
        videoStart: 120,
        videoEnd: 200,
        wallStartMs: 0,
        wallEndMs: 40_000,
        playbackRate: 2
      }
    ]);

    const start1 = end0;
    const end1 = start1 + 30_000;
    const rawSlice1 = [
      {
        videoStart: 200,
        videoEnd: 260,
        wallStartMs: start1,
        wallEndMs: end1,
        playbackRate: 2,
        paused: false
      }
    ];
    const rebased1 = bg.rebaseSegmentRateSegments(rawSlice1, start1, end1);
    expect(rebased1).toHaveLength(1);
    expect(rebased1[0]).toMatchObject({
      videoStart: 200,
      wallStartMs: 0,
      wallEndMs: 30_000,
      playbackRate: 2
    });
    expect(rebased1[0]!.wallStartMs).toBe(0);

    const mappedSlice1 = mapExtensionTranscriptTimeline([{ time: 5, text: '第二片第 5 秒' }], {
      rateSegments: rebased1
    });
    expect(mappedSlice1.audioWindowStart).toBe(200);
    expect(mappedSlice1.segments[0]!.time).toBe(10);
    expect(mappedSlice1.audioWindowStart! + mappedSlice1.segments[0]!.time).toBe(130 + 2 * T);
    expect(mappedSlice1.audioWindowStart! + mappedSlice1.segments[0]!.time).not.toBe(130);

    // The first slice still maps 5s to 130 (video 120 + 2x5s).
    const mappedSlice0 = mapExtensionTranscriptTimeline([{ time: 5, text: '第一片第 5 秒' }], {
      rateSegments: rebased0
    });
    expect(mappedSlice0.audioWindowStart).toBe(120);
    expect(mappedSlice0.audioWindowStart! + mappedSlice0.segments[0]!.time).toBe(130);
  });

  it('clips captionIntervals to each slice and the final slice carries only its own slice', () => {
    const captionIntervals: Array<[number, number]> = [
      [121, 127],
      [138, 144],
      [198, 204],
      [210, 216]
    ];
    expect(bg.clipCaptionIntervalsForSlice(captionIntervals, 120, 140)).toEqual([
      [121, 127],
      [138, 140]
    ]);
    const finalSliceSegments = bg.rebaseSegmentRateSegments(
      [
        {
          videoStart: 200,
          videoEnd: 240,
          wallStartMs: 500_000,
          wallEndMs: 520_000,
          playbackRate: 2,
          paused: false
        }
      ],
      500_000,
      520_000
    );
    const patch = bg.buildSliceMetaPatch({ rateSegments: finalSliceSegments, captionIntervals });
    expect(patch).not.toBeNull();
    expect(patch!.videoStartSeconds).toBe(200);
    expect(patch!.videoEndSeconds).toBe(240);
    expect(patch!.startedAtSeconds).toBe(200);
    expect(patch!.endedAtSeconds).toBe(240);
    expect(patch!.t).toBe(200);
    // Slice-1 captions (121/138) never leak into the final slice.
    expect(patch!.captionIntervals).toEqual([
      [200, 204],
      [210, 216]
    ]);
    expect(patch!.rateSegments).toHaveLength(1);
    expect(patch!.rateSegments[0]!.wallStartMs).toBe(0);
  });

  it('offscreen merges per-segment metaPatch via segmentMetaFor and the wiring uses SD_OFFSCREEN_SEGMENT', () => {
    const backgroundSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/background.js'), 'utf8');
    const offscreenSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension/offscreen.js'), 'utf8');
    for (const needle of [
      'SD_OFFSCREEN_SEGMENT',
      'resetSegmentClock',
      'SD_CONTENT_RATE_TIMELINE_STOP',
      'SD_CONTENT_RATE_TIMELINE_START',
      'SD_CONTENT_EXTRACT_CAPTIONS',
      'finalMetaPatch',
      'rebaseSegmentRateSegments',
      'clipCaptionIntervalsForSlice'
    ]) {
      expect(backgroundSrc).toContain(needle);
    }
    for (const needle of [
      'SD_OFFSCREEN_SEGMENT',
      'metaPatch',
      'finalMetaPatch',
      'requestSegmentClock',
      'segmentStartedAt'
    ]) {
      expect(offscreenSrc).toContain(needle);
    }

    const source = {
      meta: {
        t: 120,
        startedAtSeconds: 120,
        endedAtSeconds: 130,
        rateSegments: [
          { videoStart: 120, videoEnd: 130, wallStartMs: 0, wallEndMs: 5000, playbackRate: 2 }
        ],
        captionIntervals: [[121, 127]]
      },
      operationId: 'op-roll',
      segmentPrefix: 'op-roll',
      startedAt: Date.parse('2026-12-25T10:00:00.000Z')
    };
    const patch = {
      t: 200,
      startedAtSeconds: 200,
      endedAtSeconds: 230,
      videoStartSeconds: 200,
      videoEndSeconds: 230,
      rateSegments: [
        { videoStart: 200, videoEnd: 230, wallStartMs: 0, wallEndMs: 15000, playbackRate: 2 }
      ],
      captionIntervals: [[201, 207]]
    };
    const rolled = segmentMetaFor(source, 1, 3, patch);
    expect(rolled.operationId).toBe('op-roll:seg-1');
    expect(rolled.segmentIndex).toBe(1);
    expect(rolled.segmentTotal).toBe(3);
    expect(rolled.t).toBe(200);
    expect(rolled.startedAtSeconds).toBe(200);
    expect(rolled.endedAtSeconds).toBe(230);
    expect(rolled.rateSegments).toEqual(patch.rateSegments);
    expect(rolled.captionIntervals).toEqual([[201, 207]]);

    const first = segmentMetaFor(source, 0, 3, patch);
    expect(first.operationId).toBe('op-roll:seg-0');
    expect(first.t).toBe(200);
    const fallback = segmentMetaFor(source, 0, null, null);
    expect(fallback.t).toBe(120);
    expect(fallback.rateSegments).toEqual(source.meta.rateSegments);
  });
});

describe('v0.7.2 M03 material-identity segment ids', () => {
  it('gives two different cards that say the same text at 0s distinct stable segment_ids', () => {
    const cardA = makeCard({
      id: 'card-m03-a',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/card-m03-a.wav',
      transcript: [{ time: 0, text: '同一句短句' }]
    });
    const cardB = makeCard({
      id: 'card-m03-b',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/card-m03-b.wav',
      transcript: [{ time: 0, text: '同一句短句' }]
    });
    const pack = buildPack([cardA, cardB]);
    const segments = pack.segments.filter((segment) => segment.text === '同一句短句');
    expect(segments).toHaveLength(2);
    const ids = segments.map((segment) => segment.segment_id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^card-m03-[ab]:[0-9a-f]{12}$/);
    expect(ids[0]).toBe(
      `${cardA.id}:${stableSegmentIdFor(cardA.id, 0, '同一句短句', 0, cardA.audio as string)}`
    );
    expect(stableSegmentIdFor('same-card', 0, '同一句', 0, 'audio/a.wav')).not.toBe(
      stableSegmentIdFor('same-card', 0, '同一句', 0, 'audio/b.wav')
    );

    // Prepending a new sentence keeps both existing ids stable.
    const rebuilt = buildPack([
      { ...cardA, transcript: [{ time: 0, text: '前插新句' }, ...cardA.transcript] },
      cardB
    ]);
    expect(
      rebuilt.segments
        .filter((segment) => segment.text === '同一句短句')
        .map((segment) => segment.segment_id)
    ).toEqual(ids);
  });

  it('dedupes identical persisted segmentIds within a card and across the pack, stably', () => {
    const mergedCard = makeCard({
      id: 'card-m03-merged',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/merged.wav',
      audioWindowStart: 0,
      audioDurationSeconds: 30,
      transcript: [
        { time: 0, text: '重复句', segmentId: 'asr-shared-id' },
        { time: 0, text: '重复句', segmentId: 'asr-shared-id' }
      ]
    });
    const pack = buildPack([mergedCard]);
    expect(pack.segments).toHaveLength(2);
    const ids = pack.segments.map((segment) => segment.segment_id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toBe('card-m03-merged:asr-shared-id');
    expect(buildPack([mergedCard]).segments.map((segment) => segment.segment_id)).toEqual(ids);
    const prepended = buildPack([
      {
        ...mergedCard,
        transcript: [{ time: 0, text: '前插新句' }, ...mergedCard.transcript]
      }
    ]);
    expect(
      prepended.segments
        .filter((segment) => segment.text === '重复句')
        .map((segment) => segment.segment_id)
    ).toEqual(ids);

    const otherCard = makeCard({
      id: 'card-m03-other',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/other.wav',
      transcript: [{ time: 0, text: '跨卡重复', segmentId: 'asr-shared-cross' }]
    });
    const firstCard = makeCard({
      id: 'card-m03-first',
      anchorSeconds: 0,
      audio: 'audio/2026-12-25/first.wav',
      transcript: [{ time: 0, text: '跨卡重复', segmentId: 'asr-shared-cross' }]
    });
    const crossPack = buildPack([firstCard, otherCard]);
    const crossIds = crossPack.segments
      .filter((segment) => segment.text === '跨卡重复')
      .map((segment) => segment.segment_id);
    expect(crossIds).toHaveLength(2);
    expect(new Set(crossIds).size).toBe(2);
  });
});

describe('v0.7.2 P07 windowId-scoped render queue', () => {
  it('does not cancel another window rendering the same document, while same-window fast flips still supersede', async () => {
    const root = path.join(tmpRoot, 'p07-windows');
    const store = new PdfPptStore({ dbPath: path.join(root, 'studydesk.db'), storeRoot: root });
    store.init();
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pdfPath = path.join(root, 'dummy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const makeDoc = (id: string): DocumentRecord => ({
      id,
      kind: 'pdf',
      title: id,
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 12,
      lastPage: 1,
      excerptCount: 0,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z'
    });
    const docA = makeDoc('doc-a');
    const renderer = new DocumentRenderer(store, { poolLimit: 1 });
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
    };
    const started: string[] = [];
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      started.push(`${String(args[1])}:${Number(args[2])}`);
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
    };
    internals.getPageText = async () => ({ text: '', engine: 'none' });

    const windowOne = [renderer.renderPage(docA, 1, { windowId: 'w1' })];
    const windowTwo = [renderer.renderPage(docA, 2, { windowId: 'w2' })];
    for (let page = 3; page <= 6; page += 1) {
      windowOne.push(renderer.renderPage(docA, page, { windowId: 'w1' }));
    }
    for (let page = 7; page <= 8; page += 1) {
      windowTwo.push(renderer.renderPage(docA, page, { windowId: 'w2' }));
    }
    const results = await Promise.all([...windowOne, ...windowTwo]);
    // w1: page 1 active then newest page 6; pages 3..5 superseded.
    // w2: page 2 superseded by page 8 — and page 8 is NOT cancelled by w1.
    expect(started).toEqual(['doc-a:1', 'doc-a:8', 'doc-a:6']);
    expect(results[0]!.ok).toBe(true);
    for (let index = 1; index <= 3; index += 1) {
      expect(results[index]!.ok).toBe(false);
      expect(results[index]!.superseded).toBe(true);
    }
    expect(results[4]!.ok).toBe(true); // w1 page 6
    expect(results[5]!.ok).toBe(false); // w2 page 2 superseded by page 8
    expect(results[5]!.superseded).toBe(true);
    expect(results[6]!.ok).toBe(false); // w2 page 7 superseded by page 8
    expect(results[7]!.ok).toBe(true); // w2 page 8
  }, 60_000);

  it('keeps the default main-window behaviour when windowId is omitted', async () => {
    const root = path.join(tmpRoot, 'p07-default-window');
    const store = new PdfPptStore({ dbPath: path.join(root, 'studydesk.db'), storeRoot: root });
    store.init();
    cleanups.push(() => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const pdfPath = path.join(root, 'dummy.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const doc: DocumentRecord = {
      id: 'doc-default',
      kind: 'pdf',
      title: 'doc-default',
      subject: '',
      filePath: pdfPath,
      convertedPdfPath: null,
      pageCount: 12,
      lastPage: 1,
      excerptCount: 0,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z'
    };
    const renderer = new DocumentRenderer(store, { poolLimit: 1 });
    const internals = renderer as unknown as {
      renderPdfPageImageNow: (...args: unknown[]) => Promise<unknown>;
      getPageText: (...args: unknown[]) => Promise<{ text: string; engine: string }>;
    };
    const started: string[] = [];
    internals.renderPdfPageImageNow = async (...args: unknown[]) => {
      started.push(`${String(args[1])}:${Number(args[2])}`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: true, imageRelPath: '', width: 10, height: 10, engine: 'stub' };
    };
    internals.getPageText = async () => ({ text: '', engine: 'none' });
    const results = await Promise.all([
      renderer.renderPage(doc, 1),
      renderer.renderPage(doc, 2),
      renderer.renderPage(doc, 3),
      renderer.renderPage(doc, 4)
    ]);
    expect(started).toEqual(['doc-default:1', 'doc-default:4']);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.superseded).toBe(true);
    expect(results[2]!.superseded).toBe(true);
    expect(results[3]!.ok).toBe(true);
  }, 60_000);
});

describe('v0.7.2 config.json 0600 + rotateReceiverToken', () => {
  it('rotates to distinct 36-hex tokens, persists them and enforces 0600 permissions', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'config-0600-'));
    const initial = saveConfigSafe(dir, {
      vaultPath: '/tmp/vault-demo',
      receiverUrl: 'http://127.0.0.1:47821'
    });
    expect(initial.ok).toBe(true);
    const target = configPath(dir);
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    const first = rotateReceiverToken(dir);
    expect(first.ok).toBe(true);
    expect(first.token).toMatch(/^[a-f0-9]{36}$/);
    const second = rotateReceiverToken(dir);
    expect(second.ok).toBe(true);
    expect(second.token).toMatch(/^[a-f0-9]{36}$/);
    expect(second.token).not.toBe(first.token);
    const loaded = loadConfigSafe(dir).config;
    expect(loaded.receiverToken).toBe(second.token);
    expect(loaded.vaultPath).toBe('/tmp/vault-demo');
    expect(loaded.receiverUrl).toBe('http://127.0.0.1:47821');
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      // A pre-existing loose-mode config is tightened again by saveConfigSafe.
      fs.chmodSync(target, 0o644);
      const saved = saveConfigSafe(dir, { receiverUrl: 'http://127.0.0.1:47822' });
      expect(saved.ok).toBe(true);
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it('refuses to rotate when config.json is corrupt and never overwrites it', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'config-corrupt-'));
    const target = configPath(dir);
    fs.writeFileSync(target, '{not valid json', 'utf8');
    const result = rotateReceiverToken(dir);
    expect(result.ok).toBe(false);
    expect(result.token).toBeUndefined();
    expect(result.error).toBeTruthy();
    expect(fs.readFileSync(target, 'utf8')).toBe('{not valid json');
  });
});
