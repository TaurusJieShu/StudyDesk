import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-astra-r3-mock',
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

import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { resetCardTranscribeFences } from '../../src/core/transcribeFence';
import { StudyStore } from '../../src/entities/store/studyStore';
import { deleteTaskFrame, inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import {
  handleCardInsertInlineImage,
  handleTasksAddFrame,
  parseInlineImageDataUrl
} from '../../src/main/main';
import {
  VideoDistillServiceImpl,
  sanitizeUserErrorSummary
} from '../../src/plugins/video-distill/service';
import { buildOfflineAsrToast } from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const DAY = '2026-12-25';
const NEXT_DAY = '2026-12-26';
const COURSE_A = '线性代数 · 奇异值分解';
const LESSON_A_URL = 'https://www.bilibili.com/video/BV1astraR3A';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const REAL_2X2_WEBP_B64 = 'UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ9Y/+ByKi/wEA';

let tmpRoot = '';
let longWav1000s = '';

function makeWav(seconds = 1, sampleRate = 16_000): Buffer {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-astra-r3-'));
  longWav1000s = path.join(tmpRoot, 'long-1000s.wav');
  const res = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono',
      '-t',
      '1000',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      longWav1000s
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (res.error || res.status !== 0) {
    throw new Error(`ffmpeg 1000s fixture failed: ${res.error?.message ?? String(res.stderr)}`);
  }
});

afterAll(() => {
  resetCardTranscribeFences();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeFixture(name: string) {
  const root = path.join(tmpRoot, `${name}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(root, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  let activeTranscriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · r3',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '默认文本' }],
      engine: 'whisper-cli',
      detail: 'whisper-cli · r3'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    get transcriber() {
      return activeTranscriber;
    },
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
  const service = new VideoDistillServiceImpl({
    getDefaultAsrProvider: () => 'local-whisper'
  });
  service.setContext(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    ctx,
    service,
    setTranscriber: (next: TranscriberLike) => {
      activeTranscriber = next;
    },
    close: async () => {
      await service.dispose().catch(() => undefined);
      tasks.close();
      annotations.close();
      store.close();
    }
  };
}

function saveExtCard(
  store: StudyStore,
  id: string,
  overrides: Partial<Parameters<StudyStore['saveCard']>[0]> = {}
) {
  return store.saveCard({
    id,
    day: DAY,
    created: '2026-12-25T10:00:00.000+08:00',
    source: 'extension',
    track: 'distill',
    course: COURSE_A,
    courseUrl: LESSON_A_URL,
    anchorSeconds: 10,
    width: 64,
    height: 36,
    png: TINY_PNG,
    ...overrides
  });
}

// ===========================================================================
// 1. B1 (4 probes): member-list bypass, unowned historical chunk, obsolete audio
//    version, and 1,000s multi-chunk mid-flight reassignment
// ===========================================================================
describe('Astra R3 B1: hard-delete conflict bypass, stale/obsolete chunks & multi-chunk reassignment', () => {
  it('blocks deleteTaskFrame even when conflicting session-B card is listed in A.cardIds (for both taskId=null and taskId=A.id)', async () => {
    const f = makeFixture('r3-b1-delete-bypass');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-A',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY,
        cardIds: ['b_null', 'b_polluted', 'unowned_ext_listed']
      });
      const deps = { store: f.store, tasks: f.tasks };

      // Case 1: in A.cardIds, taskId=null, sidecar.sessionId=sess-B
      const audio1 = f.store.writeAudio(DAY, 'b_null', makeWav(1), 'wav');
      const c1 = saveExtCard(f.store, 'b_null', { taskId: null, audio: audio1 });
      fs.writeFileSync(
        `${f.store.resolveAsset(audio1)}.meta.json`,
        JSON.stringify({
          version: 1,
          cardId: 'b_null',
          sessionId: 'sess-B',
          captureKind: 'web_distill'
        }),
        'utf8'
      );
      expect(deleteTaskFrame(deps, taskA.id, 'b_null').ok).toBe(false);
      expect(f.store.readCard(DAY, 'b_null')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(c1.card.image))).toBe(true);
      expect(fs.existsSync(f.store.resolveAsset(audio1))).toBe(true);

      // Case 2: in A.cardIds, taskId=A.id, sidecar.sessionId=sess-B
      const audio2 = f.store.writeAudio(DAY, 'b_polluted', makeWav(1), 'wav');
      const c2 = saveExtCard(f.store, 'b_polluted', { taskId: taskA.id, audio: audio2 });
      fs.writeFileSync(
        `${f.store.resolveAsset(audio2)}.meta.json`,
        JSON.stringify({
          version: 1,
          cardId: 'b_polluted',
          sessionId: 'sess-B',
          captureKind: 'web_distill'
        }),
        'utf8'
      );
      expect(deleteTaskFrame(deps, taskA.id, 'b_polluted').ok).toBe(false);
      expect(f.store.readCard(DAY, 'b_polluted')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(c2.card.image))).toBe(true);
      expect(fs.existsSync(f.store.resolveAsset(audio2))).toBe(true);

      // Case 3: in A.cardIds, extension card with taskId=null (no sidecar) must also fail
      const c3 = saveExtCard(f.store, 'unowned_ext_listed', { taskId: null });
      expect(deleteTaskFrame(deps, taskA.id, 'unowned_ext_listed').ok).toBe(false);
      expect(f.store.readCard(DAY, 'unowned_ext_listed')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(c3.card.image))).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('never transcribes an unowned historical chunk whose sidecar belongs to session B', async () => {
    const f = makeFixture('r3-b1-hist-chunk');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-A',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const audioRel = f.store.writeAudio(DAY, 'flip_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'flip_card', {
        taskId: null,
        audio: audioRel,
        audioOnly: true,
        hasImage: false
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(audioRel)}.meta.json`,
        JSON.stringify({
          version: 1,
          cardId: 'flip_card',
          sessionId: 'sess-B',
          captureKind: 'web_distill'
        }),
        'utf8'
      );
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: 'flip_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 'sess-A',
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      const spy = vi.fn(async () => ({
        ok: true as const,
        segments: [{ time: 0, text: 'wrong' }],
        engine: 'whisper-cli'
      }));
      f.setTranscriber({ name: 'whisper-cli', detail: 'spy', transcribe: spy });

      const res = await f.service.runOfflineAsr(taskA.id);
      expect(res.ok).toBe(false);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(f.store.readCard(DAY, 'flip_card')?.transcript).toEqual([]);
      expect(f.store.readCard(DAY, 'flip_card')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });

  it('refuses stale extension chunk pointing at obsolete.wav when card currently references flip_card.wav', async () => {
    const f = makeFixture('r3-b1-obsolete-audio');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const currentRel = f.store.writeAudio(DAY, 'flip_card', makeWav(1), 'wav');
      const obsoleteRel = f.store.writeAudio(DAY, 'obsolete', makeWav(1), 'wav');
      saveExtCard(f.store, 'flip_card', {
        taskId: taskA.id,
        audio: currentRel,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: 'flip_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: obsoleteRel,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      const sentPaths: string[] = [];
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'spy',
        transcribe: async (wavPath) => {
          sentPaths.push(wavPath);
          return {
            ok: true,
            segments: [{ time: 0, text: wavPath.includes('obsolete') ? 'wrong' : 'current-ok' }],
            engine: 'whisper-cli'
          };
        }
      });

      await f.service.runOfflineAsr(taskA.id);
      expect(sentPaths.some((p) => p.includes('obsolete'))).toBe(false);
      expect(f.store.readCard(DAY, 'flip_card')?.transcript.some((s) => s.text === 'wrong')).toBe(
        false
      );
    } finally {
      await f.close();
    }
  });

  it('aborts 1,000s multi-chunk ASR BEFORE sending chunk 001 when card is reassigned during chunk 000', async () => {
    const f = makeFixture('r3-b1-1000s-midflight');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Long Audio A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const foreignTask = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Foreign Task',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const audioRel = `audio/${DAY}/long_1000.wav`;
      const audioAbs = f.store.resolveAsset(audioRel);
      fs.mkdirSync(path.dirname(audioAbs), { recursive: true });
      fs.copyFileSync(longWav1000s, audioAbs);

      saveExtCard(f.store, 'long_1000', {
        taskId: taskA.id,
        audio: audioRel,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1000
      });
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: 'long_1000',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 1000,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      const calls: string[] = [];
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'spy-1000s',
        transcribe: async (wavPath) => {
          calls.push(path.basename(wavPath));
          // Reassign ownership to foreignTask immediately on chunk 000!
          f.store.setCardTaskId(DAY, 'long_1000', foreignTask.id);
          return { ok: true, segments: [{ time: 0, text: 'chunk 0' }], engine: 'whisper-cli' };
        }
      });

      await f.service.runOfflineAsr(taskA.id);
      // Chunk 001 MUST NEVER be dispatched to provider after ownership changed on chunk 000!
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('000');
      expect(f.store.readCard(DAY, 'long_1000')?.taskId).toBe(foreignTask.id);
      expect(f.store.readCard(DAY, 'long_1000')?.transcript).toEqual([]);
      const tmpDir = path.join(f.store.root, 'tmp');
      expect(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 2. P0-1: Explicit IDs and same-session manual sidecars rejected by web_distill
// ===========================================================================
describe('Astra R3 P0-1: web_distill unconditionally rejects manual recordings even with explicit IDs', () => {
  it('rejects explicit manual_b_audio in both session-mismatch and sessionless promote, and in historical recovery', async () => {
    const f = makeFixture('r3-p0-1-manual-explicit');
    try {
      // Case 1: request has sess-A, manual sidecar has captureKind=manual & empty sessionId
      const rel1 = f.store.writeAudio(DAY, 'manual_no_sess', makeWav(1), 'wav');
      saveExtCard(f.store, 'manual_no_sess', {
        track: 'manual',
        taskId: null,
        audio: rel1,
        audioOnly: true,
        hasImage: false
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(rel1)}.meta.json`,
        JSON.stringify({
          version: 1,
          cardId: 'manual_no_sess',
          sessionId: '',
          captureKind: 'manual'
        }),
        'utf8'
      );
      const r1 = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-A',
        cardIds: ['manual_no_sess'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(r1.ok).toBe(false);
      expect(r1.rejectedCardIds).toContain('manual_no_sess');
      expect(f.store.readCard(DAY, 'manual_no_sess')?.taskId).toBeNull();

      // Case 2: request has NO sessionId, manual sidecar has captureKind=manual & sessionId=manual-b
      const rel2 = f.store.writeAudio(DAY, 'manual_with_sess', makeWav(1), 'wav');
      saveExtCard(f.store, 'manual_with_sess', {
        track: 'manual',
        taskId: null,
        audio: rel2,
        audioOnly: true,
        hasImage: false
      });
      fs.writeFileSync(
        `${f.store.resolveAsset(rel2)}.meta.json`,
        JSON.stringify({
          version: 1,
          cardId: 'manual_with_sess',
          sessionId: 'manual-b',
          captureKind: 'manual'
        }),
        'utf8'
      );
      const r2 = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        cardIds: ['manual_with_sess'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(r2.ok).toBe(false);
      expect(r2.rejectedCardIds).toContain('manual_with_sess');
      expect(f.store.readCard(DAY, 'manual_with_sess')?.taskId).toBeNull();

      // Case 3: historical recovery must check captureKind=manual BEFORE sessionId match
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'manual-b',
        status: 'ready_for_agent',
        title: 'Same session task',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      expect(f.service.recoverHistoricalExtensionAudio(task.id)).toBe(0);
      expect(f.store.readCard(DAY, 'manual_with_sess')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 3. P1-12: Cross-day cleanup MUST NOT delete another live card's audio asset
// ===========================================================================
describe('Astra R3 P1-12: asset cleanup protects colliding live card audio across days', () => {
  it('preserves 25th live card first-asr audio when deleting 26th card first (direct & via deleteTaskFrame)', async () => {
    const f = makeFixture('r3-p1-12-collision');
    try {
      const liveAudioRel = f.store.writeAudio(DAY, 'first-asr', makeWav(1), 'wav');
      const liveAudioAbs = f.store.resolveAsset(liveAudioRel);
      saveExtCard(f.store, 'first-asr', {
        day: DAY,
        audio: liveAudioRel,
        audioOnly: true,
        hasImage: false
      });

      // Direct delete of 26th `first` card without legacyAudioDays
      saveExtCard(f.store, 'first', { day: NEXT_DAY });
      expect(f.store.deleteCard(NEXT_DAY, 'first')).toBe(true);
      expect(f.store.readCard(DAY, 'first-asr')).not.toBeNull();
      expect(fs.existsSync(liveAudioAbs)).toBe(true);

      // Even via deleteTaskFrame passing legacyAudioDays: [DAY], SQLite reference check protects live `first-asr`!
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '跨日任务',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      saveExtCard(f.store, 'first', { day: NEXT_DAY, taskId: task.id });
      f.tasks.updateTask({ id: task.id, cardIds: ['first'] });
      expect(deleteTaskFrame({ store: f.store, tasks: f.tasks }, task.id, 'first').ok).toBe(true);
      expect(f.store.readCard(DAY, 'first-asr')).not.toBeNull();
      expect(fs.existsSync(liveAudioAbs)).toBe(true);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 4. P1-2: Mixed wall-clock & missing-duration cards in refreshTaskAudioStats
// ===========================================================================
describe('Astra R3 P1-2: refreshTaskAudioStats groups duration per card without dropping missing-duration cards', () => {
  it('sums Card 1 wall-clock (1s) + Card 2 fallback span (1s) = 2s, and 2x wall-clock (30s) + 2x fallback (5s) = 35s', async () => {
    const f = makeFixture('r3-p1-2-mixed');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '混合时长',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const w1 = f.store.writeAudio(DAY, 'm1', makeWav(1), 'wav');
      const w2 = f.store.writeAudio(DAY, 'm2', makeWav(1), 'wav');
      saveExtCard(f.store, 'm1', {
        taskId: task.id,
        audio: w1,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 1
      });
      saveExtCard(f.store, 'm2', {
        taskId: task.id,
        audio: w2,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: null
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'm1',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w1,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'ok',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'm2',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w2,
        startSec: 1,
        endSec: 2,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'ok',
        segments: [],
        source: 'extension-audio'
      });
      expect(f.tasks.refreshTaskAudioStats(task.id)?.audioRecordedSeconds).toBe(2);

      // 2x mixed case: Card A wall=30s ([10,70]@2x) + Card B wall=null ([70,80]@2x -> 5s) = 35s
      const task2x = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '混合倍速',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const wa = f.store.writeAudio(DAY, 'mx_a', makeWav(1), 'wav');
      const wb = f.store.writeAudio(DAY, 'mx_b', makeWav(1), 'wav');
      saveExtCard(f.store, 'mx_a', {
        taskId: task2x.id,
        audio: wa,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: 30
      });
      saveExtCard(f.store, 'mx_b', {
        taskId: task2x.id,
        audio: wb,
        audioOnly: true,
        hasImage: false,
        audioDurationSeconds: null
      });
      f.tasks.recordAudioChunk({
        taskId: task2x.id,
        cardId: 'mx_a',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: wa,
        startSec: 10,
        endSec: 70,
        playbackRate: 2,
        asrProvider: 'local-whisper',
        status: 'ok',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task2x.id,
        cardId: 'mx_b',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: wb,
        startSec: 70,
        endSec: 80,
        playbackRate: 2,
        asrProvider: 'local-whisper',
        status: 'ok',
        segments: [],
        source: 'extension-audio'
      });
      expect(f.tasks.refreshTaskAudioStats(task2x.id)?.audioRecordedSeconds).toBe(35);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 5. P1-6: Reject VP8X + 5-byte pixel-less VP8L WebP in BOTH IPC entrypoints
// ===========================================================================
describe('Astra R3 P1-6: bounded pixel decode rejects header-only VP8X+VP8L WebP', () => {
  it('rejects 44-byte VP8X + 5-byte VP8L header-only WebP with zero files and zero DB rows, while accepting real WebP', async () => {
    const f = makeFixture('r3-p1-6-webp-decode');
    try {
      const vp8xHeader = Buffer.alloc(30, 0);
      vp8xHeader.write('RIFF', 0, 'ascii');
      vp8xHeader.writeUInt32LE(36, 4);
      vp8xHeader.write('WEBP', 8, 'ascii');
      vp8xHeader.write('VP8X', 12, 'ascii');
      vp8xHeader.writeUInt32LE(10, 16);
      const fakeVp8l = Buffer.concat([
        vp8xHeader,
        Buffer.from('5650384c050000002f0000000000', 'hex')
      ]);
      const fakeDataUrl = `data:image/webp;base64,${fakeVp8l.toString('base64')}`;

      expect(parseInlineImageDataUrl(fakeDataUrl).ok).toBe(false);
      expect(
        handleCardInsertInlineImage(
          { store: f.store, getDay: () => DAY },
          { dataUrl: fakeDataUrl, courseUrl: LESSON_A_URL, courseTitle: COURSE_A, anchorSeconds: 1 }
        ).ok
      ).toBe(false);

      const task = f.tasks.createTask({
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: 'WebP Decode',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      expect(
        handleTasksAddFrame(
          { store: f.store, tasks: f.tasks, getDay: () => DAY },
          { taskId: task.id, dataUrl: fakeDataUrl, anchorSeconds: 1 }
        ).ok
      ).toBe(false);
      expect(f.store.listAllWithMeta()).toHaveLength(0);
      const imgDir = path.join(f.store.root, 'images');
      expect(fs.existsSync(imgDir) ? fs.readdirSync(imgDir, { recursive: true }) : []).toHaveLength(
        0
      );

      // Real decodable 2x2 lossless WebP passes cleanly!
      const realParsed = parseInlineImageDataUrl(`data:image/webp;base64,${REAL_2X2_WEBP_B64}`);
      expect(realParsed.ok).toBe(true);
      if (realParsed.ok) {
        expect(realParsed.width).toBe(2);
        expect(realParsed.height).toBe(2);
      }
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 6. P1-10: Hard-deleting A's card purges B's stale conflicting pending chunk
// ===========================================================================
describe('Astra R3 P1-10: card hard-delete cleans historical conflicting chunks on sibling task B', () => {
  it('clears B pending chunk and refreshes B stats to 0 when A deletes owned visual card', async () => {
    const f = makeFixture('r3-p1-10-sibling-chunk');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const taskB = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: 'Task B',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const audioRel = f.store.writeAudio(DAY, 'shared_card', makeWav(1), 'wav');
      saveExtCard(f.store, 'shared_card', {
        taskId: taskA.id,
        audio: audioRel,
        audioDurationSeconds: 5
      });
      f.tasks.recordAudioChunk({
        taskId: taskB.id,
        cardId: 'shared_card',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 5,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.updateTask({ id: taskA.id, cardIds: ['shared_card'] });

      const del = deleteTaskFrame({ store: f.store, tasks: f.tasks }, taskA.id, 'shared_card');
      expect(del.ok).toBe(true);
      expect(f.tasks.listAudioChunks(taskB.id)).toHaveLength(0);
      expect(
        f.tasks.refreshTaskAudioStats(taskB.id, { clearWhenEmpty: true })?.pendingAudioChunks
      ).toBe(0);
      expect(
        inspectTaskMaterials({ store: f.store, tasks: f.tasks }, taskB.id)?.pendingAudioChunks
      ).toBe(0);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 7. P2-2: Redact local paths & secrets across error, message, coverageNote & toast
// ===========================================================================
describe('Astra R3 P2-2: redact local filesystem paths and secrets before surfacing partial failure summaries', () => {
  it('sanitizes /Users/fictional/private.wav and secrets in service result, task fields, and buildOfflineAsrToast', async () => {
    expect(sanitizeUserErrorSummary('boom /Users/fictional/private.wav')).toBe('boom [本地路径]');
    expect(sanitizeUserErrorSummary('auth Bearer secret_tok_99 sk-abc1234567890')).not.toContain(
      'secret_tok_99'
    );

    const f = makeFixture('r3-p2-2-redact');
    try {
      const task = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        status: 'ready_for_agent',
        title: '脱敏检查',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const w1 = f.store.writeAudio(DAY, 'ok_one', makeWav(1), 'wav');
      const w2 = f.store.writeAudio(DAY, 'bad_two', makeWav(1), 'wav');
      saveExtCard(f.store, 'ok_one', {
        taskId: task.id,
        audio: w1,
        audioOnly: true,
        hasImage: false
      });
      saveExtCard(f.store, 'bad_two', {
        taskId: task.id,
        audio: w2,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'ok_one',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w1,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.recordAudioChunk({
        taskId: task.id,
        cardId: 'bad_two',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 's',
        audioRelPath: w2,
        startSec: 1,
        endSec: 2,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'whisper-cli · redact',
        transcribe: async (wavPath) => {
          if (path.basename(wavPath).includes('bad_two')) {
            return {
              ok: false,
              error: 'boom /Users/fictional/private.wav Bearer sk-secret1234567890',
              engine: 'whisper-cli'
            };
          }
          return { ok: true, segments: [{ time: 0, text: '第一段通过' }], engine: 'whisper-cli' };
        }
      });

      const res = await f.service.runOfflineAsr(task.id);
      const toast = buildOfflineAsrToast(res);
      const allTexts = [
        res.error ?? '',
        res.message ?? '',
        res.task?.error ?? '',
        res.task?.coverageNote ?? '',
        toast.text
      ];
      for (const txt of allTexts) {
        expect(txt).not.toContain('/Users/fictional/private.wav');
        expect(txt).not.toContain('sk-secret1234567890');
      }
      expect(toast.tone).toBe('info');
      expect(toast.text).toContain('boom');
      expect(toast.text).toContain('[本地路径]');
      expect(toast.text.match(/boom/g)?.length).toBe(1);
    } finally {
      await f.close();
    }
  });
});

// ===========================================================================
// 8. Astra R4 edge closures: -asr.wav sidecar, empty-cardId / foreign row audio,
//    sidecar-less manual audio reject, same-day sibling meta protection, spaced paths
// ===========================================================================
describe('Astra R4 edge closures', () => {
  it('B1-1: deleteTaskFrame refuses -asr.wav card whose .webm.meta.json belongs to another session', async () => {
    const f = makeFixture('r4-b1-asr-wav-sidecar');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-A',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const asrWavRel = f.store.writeAudio(DAY, 'b_polluted-asr', makeWav(1), 'wav');
      const webmAbs = f.store.resolveAsset(asrWavRel).replace(/-asr\.wav$/i, '.webm');
      fs.writeFileSync(
        `${webmAbs}.meta.json`,
        JSON.stringify({ version: 1, cardId: 'b_polluted', sessionId: 'sess-B' }),
        'utf8'
      );
      saveExtCard(f.store, 'b_polluted', {
        taskId: null,
        audio: asrWavRel,
        audioOnly: false,
        hasImage: true
      });
      f.tasks.updateTask({ id: taskA.id, cardIds: ['b_polluted'] });

      const del = deleteTaskFrame({ store: f.store, tasks: f.tasks }, taskA.id, 'b_polluted');
      expect(del.ok).toBe(false);
      expect(del.error).toContain('拒绝删除');
      expect(f.store.readCard(DAY, 'b_polluted')).not.toBeNull();
      expect(fs.existsSync(f.store.resolveAsset(asrWavRel))).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('B1-2 & B1-3: runOfflineAsr skips empty-cardId extension rows, unowned multi-task members, and foreign-owned row audio files', async () => {
    const f = makeFixture('r4-b1-asr-row-guard');
    try {
      const taskA = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-A',
        status: 'ready_for_agent',
        title: 'Task A',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });
      const taskB = f.tasks.createTask({
        kind: 'web_distill',
        source: 'extension',
        sessionId: 'sess-B',
        status: 'ready_for_agent',
        title: 'Task B',
        course: COURSE_A,
        sourceUrl: canonicalizeLessonUrl(LESSON_A_URL),
        day: DAY
      });

      // Empty-cardId extension-audio row pointing to a file owned by B
      const orphanWav = f.store.writeAudio(DAY, 'orphan_b', makeWav(1), 'wav');
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: '',
        chunkIndex: 0,
        chunkSeq: null,
        captureSessionId: 'sess-A',
        audioRelPath: orphanWav,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });

      // Unowned member in taskA.cardIds on a multi-task lesson
      const unownedWav = f.store.writeAudio(DAY, 'unowned_member', makeWav(1), 'wav');
      saveExtCard(f.store, 'unowned_member', {
        taskId: null,
        audio: unownedWav,
        audioOnly: true,
        hasImage: false
      });

      // flip_card owned by A (holds flip_card_a.wav), but stale chunk row points to flip_card-asr.wav held by B
      const flipAWav = f.store.writeAudio(DAY, 'flip_card_a', makeWav(1), 'wav');
      const flipBWav = f.store.writeAudio(DAY, 'flip_card-asr', makeWav(1), 'wav');
      saveExtCard(f.store, 'flip_card', {
        taskId: taskA.id,
        audio: flipAWav,
        audioOnly: true,
        hasImage: false
      });
      saveExtCard(f.store, 'b_holder', {
        taskId: taskB.id,
        audio: flipBWav,
        audioOnly: true,
        hasImage: false
      });
      f.tasks.recordAudioChunk({
        taskId: taskA.id,
        cardId: 'flip_card',
        chunkIndex: 1,
        chunkSeq: null,
        captureSessionId: 'sess-A',
        audioRelPath: flipBWav,
        startSec: 0,
        endSec: 1,
        playbackRate: 1,
        asrProvider: 'local-whisper',
        status: 'pending',
        segments: [],
        source: 'extension-audio'
      });
      f.tasks.updateTask({ id: taskA.id, cardIds: ['unowned_member', 'flip_card'] });

      const sentFiles: string[] = [];
      f.setTranscriber({
        name: 'whisper-cli',
        detail: 'spy-r4',
        transcribe: async (wavPath) => {
          sentFiles.push(path.basename(wavPath));
          return { ok: true, segments: [{ time: 0, text: 'from spy' }], engine: 'whisper-cli' };
        }
      });

      await f.service.runOfflineAsr(taskA.id);
      expect(sentFiles.some((name) => name.includes('orphan_b'))).toBe(false);
      expect(sentFiles.some((name) => name.includes('unowned_member'))).toBe(false);
      expect(sentFiles.some((name) => name.includes('flip_card-asr'))).toBe(false);
      expect(f.store.readCard(DAY, 'unowned_member')?.taskId).toBeNull();
      expect(f.store.readCard(DAY, 'b_holder')?.transcript).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('P0-1: rejects sidecar-less extension manual audio card even with explicit cardIds in web_distill promote', async () => {
    const f = makeFixture('r4-p0-1-no-sidecar-manual');
    try {
      const manualWav = f.store.writeAudio(DAY, 'manual_nosidecar', makeWav(1), 'wav');
      saveExtCard(f.store, 'manual_nosidecar', {
        track: 'manual',
        taskId: null,
        audio: manualWav,
        audioOnly: true,
        hasImage: false
      });

      const res = f.service.promoteManualSession({
        source: 'extension',
        kind: 'web_distill',
        sessionId: 'sess-A',
        cardIds: ['manual_nosidecar'],
        day: DAY,
        course: COURSE_A,
        courseUrl: LESSON_A_URL
      });
      expect(res.ok).toBe(false);
      expect(res.rejectedCardIds).toContain('manual_nosidecar');
      expect(f.store.readCard(DAY, 'manual_nosidecar')?.taskId).toBeNull();
    } finally {
      await f.close();
    }
  });

  it('P1-12: deleting same-day card first preserves live card first-v2 wav and sibling first-v2.webm.meta.json', async () => {
    const f = makeFixture('r4-p1-12-same-day-meta');
    try {
      const wavRel = f.store.writeAudio(DAY, 'first-v2', makeWav(1), 'wav');
      const wavAbs = f.store.resolveAsset(wavRel);
      const siblingMetaAbs = wavAbs.replace(/\.wav$/i, '.webm.meta.json');
      fs.writeFileSync(
        siblingMetaAbs,
        JSON.stringify({ version: 1, cardId: 'first-v2', sessionId: 'sess-v2' }),
        'utf8'
      );
      saveExtCard(f.store, 'first-v2', {
        day: DAY,
        audio: wavRel,
        audioOnly: true,
        hasImage: false
      });
      saveExtCard(f.store, 'first', { day: DAY });

      expect(f.store.deleteCard(DAY, 'first')).toBe(true);
      expect(f.store.readCard(DAY, 'first-v2')).not.toBeNull();
      expect(fs.existsSync(wavAbs)).toBe(true);
      expect(fs.existsSync(siblingMetaAbs)).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('P2-2: redacts key=/Users/... and quoted/unquoted paths containing spaces across sanitizeUserErrorSummary and toast', () => {
    const raw =
      'ffmpeg failed input=/Users/fictional/private.wav on "/Users/fictional/Library/Application Support/StudyDesk/hidden.wav" and /Users/fictional/Application Support/StudyDesk/extra.webm';
    const clean = sanitizeUserErrorSummary(raw);
    expect(clean).not.toContain('/Users/');
    expect(clean).not.toContain('private.wav');
    expect(clean).not.toContain('Application Support');
    expect(clean).not.toContain('hidden.wav');
    expect(clean).not.toContain('extra.webm');

    const toast = buildOfflineAsrToast({
      ok: false,
      error: raw,
      message: `离线转写失败：${raw}`
    });
    expect(toast.text).not.toContain('/Users/');
    expect(toast.text).not.toContain('Application Support');
    expect(toast.text).not.toContain('hidden.wav');
  });
});
