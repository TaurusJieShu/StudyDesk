import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  PLACEHOLDER_IMAGE,
  buildSegmentMeta,
  buildUploadMeta,
  segmentMetaFor
} from '../../extension/offscreen.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function jsonResponse(body: JsonRecord, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body)
  } as unknown as Response;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractBackgroundHelpers<T>(names: string[], prelude = ''): T {
  const source = read('extension/background.js');
  const parts: string[] = [];
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`background.js is missing ${name}`);
    let paramIndex = source.indexOf('(', start);
    let paramDepth = 0;
    let paramQuote: string | null = null;
    for (; paramIndex < source.length; paramIndex += 1) {
      const char = source[paramIndex];
      if (paramQuote) {
        if (char === '\\') paramIndex += 1;
        else if (char === paramQuote) paramQuote = null;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        paramQuote = char;
        continue;
      }
      if (char === '(') paramDepth += 1;
      else if (char === ')') {
        paramDepth -= 1;
        if (paramDepth === 0) break;
      }
    }
    let depth = 0;
    let inString: string | null = null;
    let inLineComment = false;
    let inBlockComment = false;
    let end = -1;
    for (let index = source.indexOf('{', paramIndex); index < source.length; index += 1) {
      const char = source[index];
      const next = source[index + 1];
      if (inLineComment) {
        if (char === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (char === '*' && next === '/') {
          inBlockComment = false;
          index += 1;
        }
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
      if (char === '/' && next === '*') {
        inBlockComment = true;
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
  const factory = new Function(`${prelude}\n${parts.join('\n')}\nreturn { ${names.join(', ')} };`);
  return factory() as T;
}

const LESSON_PRELUDE = [
  read('extension/lib/lessonMetaCore.js'),
  'const extractLessonMeta = globalThis.StudyDeskLessonMeta.extractLessonMeta;',
  read('extension/lib/session.js').replace(/\bexport\s+/g, ''),
  read('extension/lib/frameDiff.js').replace(/\bexport\s+/g, ''),
  "const AUTO_LABEL = 'web-auto-distill';"
].join('\n');

interface DurationHelpers {
  normalizeVideoDurationSeconds: (value: unknown) => number | null;
  normalizeAudioDurationMs: (value: unknown) => number | null;
  sessionVideoDurationSeconds: (entry: unknown) => number | null;
  isWebDistillAudioRequest: (message: unknown) => boolean;
  lessonAudioIdentity: (info: unknown) => JsonRecord;
  mergeCardIds: (...lists: unknown[]) => string[];
  audioCardIdsForEntry: (entry: unknown) => string[];
  lessonMetaFromPageInfo: (info: unknown, overrides?: Record<string, unknown>) => unknown;
  newAutoCaptureSessionKey: (localSessionId?: number | null) => string;
  captureSessionKeyForEntry: (entry: unknown) => string;
  buildLessonSwitchState: (
    state: unknown,
    input?: JsonRecord
  ) => {
    completed: JsonRecord[];
    sealedSession: JsonRecord;
    state: JsonRecord;
  };
  buildAutoPromotePayload: (state: unknown, session: unknown) => JsonRecord;
}

const bgDuration = extractBackgroundHelpers<DurationHelpers>(
  [
    'normalizeVideoDurationSeconds',
    'normalizeAudioDurationMs',
    'sessionVideoDurationSeconds',
    'isWebDistillAudioRequest',
    'lessonAudioIdentity',
    'lessonMetaFromPageInfo',
    'mergeCardIds',
    'audioCardIdsForEntry',
    'newAutoCaptureSessionKey',
    'captureSessionKeyForEntry',
    'autoSessionSnapshot',
    'hasSealedMaterial',
    'buildLessonSwitchState',
    'buildAutoPromotePayload'
  ],
  LESSON_PRELUDE
);

function backgroundHarness() {
  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
  > = [];
  const offscreenMessages: JsonRecord[] = [];
  const captureBodies: JsonRecord[] = [];
  const promoteBodies: JsonRecord[] = [];
  const store: JsonRecord = {
    sd_settings: {
      receiverUrl: 'http://127.0.0.1:47821',
      token: 'test-token',
      syncAudioWithDistill: true,
      smartFrameDedup: true,
      autoPromoteOnStop: true,
      dedupSensitivity: 'medium',
      autoIntervalSeconds: 3
    }
  };
  const contexts: JsonRecord[] = [];
  const tab = {
    id: 7,
    url: 'https://www.bilibili.com/video/BV1?p=1',
    title: 'P1 卷积神经网络 · 动手学深度学习v2',
    windowId: 1,
    active: true
  };
  const page: JsonRecord = {
    url: tab.url,
    title: tab.title,
    rawTitle: tab.title,
    course: '动手学深度学习v2',
    lessonTitle: 'P1 卷积神经网络',
    t: 12,
    duration: 600,
    paused: false,
    playbackRate: 1.5,
    captions: [],
    captionIntervals: [],
    captionsTruncated: false,
    captionCoverageSeconds: 0,
    viewport: { width: 1280, height: 720 },
    dpr: 1,
    videoCount: 1,
    lessonHints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' }
  };
  let offscreenActive: JsonRecord | null = null;
  let captureCalls = 0;

  const handleOffscreen = async (message: JsonRecord): Promise<JsonRecord> => {
    offscreenMessages.push(message);
    const type = String(message.type || '');
    if (type === 'SD_OFFSCREEN_PING' || type === 'SD_OFFSCREEN_PATCH_META') return { ok: true };
    if (type === 'SD_OFFSCREEN_STATE') {
      return {
        ok: true,
        active: offscreenActive,
        pendingUploads: 0,
        backgroundUploads: 0,
        remainingBySessionId: null,
        pendingError: null,
        lastCompleted: null
      };
    }
    if (type === 'SD_OFFSCREEN_START') {
      const meta = asRecord(message.meta);
      offscreenActive = {
        label: message.label,
        ownerId: message.ownerId,
        operationId: message.operationId,
        meta,
        sessionId: meta.sessionId || null
      };
      return {
        ok: true,
        label: message.label,
        ownerId: message.ownerId,
        operationId: message.operationId,
        startedAt: new Date(Date.now() - 5000).toISOString(),
        mimeType: 'audio/webm;codecs=opus',
        monitor: { enabled: true },
        track: { kind: 'audio', readyState: 'live' }
      };
    }
    if (type === 'SD_OFFSCREEN_ROTATE_LESSON') {
      const meta = asRecord(message.meta);
      const previous = asRecord(offscreenActive);
      offscreenActive = {
        label: meta.label,
        ownerId: message.ownerId,
        operationId: message.operationId,
        meta,
        sessionId: meta.sessionId || null
      };
      return {
        ok: true,
        rotated: true,
        sessionId: previous.sessionId || null,
        previousOperationId: previous.operationId || null,
        nextOperationId: message.operationId,
        durationMs: 5000,
        anchor: '0:10',
        cardIds: ['audio-a1'],
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }],
        allSegmentsOk: true,
        audioPending: false,
        backgroundUploads: 0,
        pendingUploads: 0,
        remainingBySessionId: null,
        pendingError: null
      };
    }
    if (type === 'SD_OFFSCREEN_STOP') {
      offscreenActive = null;
      return {
        ok: true,
        label: 'distill-audio-test',
        operationId: 'op-stop',
        sessionId: 'auto-1',
        durationMs: 45000,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-b1', anchor: '0:55' }],
        pendingUploads: 0,
        pendingError: null,
        upload: { ok: true, transport: 'websocket', cardId: 'audio-b1', anchor: '0:55' },
        error: null
      };
    }
    if (type === 'SD_OFFSCREEN_SEGMENT') {
      return {
        ok: true,
        patch: {
          captions: [],
          captionIntervals: [],
          captionCoverageSeconds: null,
          startedAtSeconds: 10,
          endedAtSeconds: 25,
          videoStartSeconds: 10,
          videoEndSeconds: 25,
          playbackRate: 1.5,
          t: 10
        }
      };
    }
    return { ok: true };
  };

  const handleContent = (message: JsonRecord): JsonRecord => {
    const type = String(message.type || '');
    if (type === 'SD_CONTENT_PAGE_INFO') {
      return { ok: true, info: { ...page } };
    }
    if (type === 'SD_CONTENT_RATE_TIMELINE_STOP') {
      const now = Date.now();
      return {
        ok: true,
        rateSegments: [
          {
            videoStart: 10,
            videoEnd: 25,
            wallStartMs: now - 15000,
            wallEndMs: now,
            playbackRate: 1.5,
            paused: false
          }
        ]
      };
    }
    if (type === 'SD_CONTENT_EXTRACT_CAPTIONS') {
      return {
        ok: true,
        url: page.url,
        captions: [],
        captionIntervals: [],
        captionsTruncated: false,
        captionCoverageSeconds: 0
      };
    }
    return { ok: true };
  };

  const fetchMock = vi.fn((input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith('/api/capture')) {
      captureCalls += 1;
      const body =
        init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
      captureBodies.push(body);
      return Promise.resolve(
        jsonResponse({ ok: true, cardId: `frame-${captureCalls}`, anchor: '0:12' })
      );
    }
    if (url.endsWith('/api/tasks/promote')) {
      const body =
        init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
      promoteBodies.push(body);
      return Promise.resolve(
        jsonResponse({ ok: true, task: { id: `task-${promoteBodies.length}`, title: 'web' } })
      );
    }
    if (url.endsWith('/api/health')) return Promise.resolve(jsonResponse({ ok: true }));
    if (url.endsWith('/api/tasks')) return Promise.resolve(jsonResponse({ ok: true, tasks: [] }));
    return Promise.resolve(jsonResponse({ ok: true }));
  });

  const chromeMock = {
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
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
      getContexts: async () => contexts,
      sendMessage: async (message: JsonRecord) =>
        message && message.target === 'offscreen'
          ? await handleOffscreen(message)
          : Promise.resolve(undefined)
    },
    tabs: {
      get: async (id: number) => {
        if (id !== tab.id) throw new Error(`no tab ${id}`);
        return { ...tab };
      },
      query: async () => [{ ...tab }],
      sendMessage: async (_tabId: number, message: JsonRecord) => handleContent(message),
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA',
      onUpdated: { addListener: () => undefined },
      onRemoved: { addListener: () => undefined }
    },
    windows: { get: async () => ({ focused: true }) },
    scripting: { executeScript: async () => [{ result: null }] },
    action: {
      setBadgeText: async () => undefined,
      setBadgeBackgroundColor: async () => undefined,
      setTitle: async () => undefined
    },
    commands: { onCommand: { addListener: () => undefined } },
    offscreen: {
      createDocument: async () => {
        contexts.push({ contextType: 'OFFSCREEN_DOCUMENT' });
      },
      closeDocument: async () => {
        contexts.length = 0;
      }
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (patch: JsonRecord) => {
          Object.assign(store, patch);
        }
      }
    }
  };

  vi.stubGlobal('chrome', chromeMock);
  vi.stubGlobal('fetch', fetchMock);

  return {
    store,
    tab,
    page,
    offscreenMessages,
    captureBodies,
    promoteBodies,
    load: async () => {
      vi.resetModules();
      const moduleApi = (await import('../../extension/background.js')) as unknown as {
        autoTick?: (expectedSessionId?: number | null) => Promise<unknown>;
      };
      await Promise.resolve();
      const send = (message: JsonRecord): Promise<JsonRecord> =>
        new Promise((resolve) => {
          const listener = listeners[0];
          if (!listener) {
            resolve({ ok: false, error: 'no background listener' });
            return;
          }
          listener(message, {}, (response: unknown) => resolve(asRecord(response)));
        });
      return { ...moduleApi, send };
    }
  };
}

describe('v0.7.6 #248/#250 extension 录音时长与视频总时长元数据', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('normalizes video totals (positive finite only, 2 decimals) and segment ms (non-negative integers)', () => {
    expect(bgDuration.normalizeVideoDurationSeconds(813.876)).toBe(813.88);
    expect(bgDuration.normalizeVideoDurationSeconds('600')).toBe(600);
    for (const invalid of [0, -1, NaN, Infinity, null, undefined, '']) {
      expect(bgDuration.normalizeVideoDurationSeconds(invalid)).toBeNull();
    }
    expect(bgDuration.normalizeAudioDurationMs(12345.6)).toBe(12346);
    expect(bgDuration.normalizeAudioDurationMs(0)).toBe(0);
    for (const invalid of [-1, NaN, Infinity, null, undefined, '']) {
      expect(bgDuration.normalizeAudioDurationMs(invalid)).toBeNull();
    }
  });

  it('classifies one-click distill audio vs manual recordings without guessing', () => {
    expect(bgDuration.isWebDistillAudioRequest({ kind: 'web_distill' })).toBe(true);
    expect(bgDuration.isWebDistillAudioRequest({ track: 'distill' })).toBe(true);
    expect(bgDuration.isWebDistillAudioRequest({ audioOnly: true })).toBe(true);
    expect(bgDuration.isWebDistillAudioRequest({ sessionId: 'auto-12' })).toBe(true);
    expect(bgDuration.isWebDistillAudioRequest({ label: 'distill-audio-123' })).toBe(true);
    expect(bgDuration.isWebDistillAudioRequest({ track: 'manual', label: 'audio-123' })).toBe(
      false
    );
    expect(bgDuration.isWebDistillAudioRequest({ sessionId: 'manual-session' })).toBe(false);
  });

  it('auto one-click distill recording meta carries web_distill identity, unified sessionId and durations', async () => {
    const harness = backgroundHarness();
    const bg = await harness.load();
    const started = await bg.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-distill-audio',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const startMessage = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_START'
    );
    expect(startMessage).toBeTruthy();
    const meta = asRecord(startMessage && startMessage.meta);
    expect(meta).toMatchObject({
      kind: 'web_distill',
      track: 'distill',
      audioOnly: true,
      hasImage: false,
      durationSeconds: 600,
      videoDurationSeconds: 600,
      videoStartSeconds: 12,
      startedAtSeconds: 12,
      playbackRate: 1.5
    });
    expect(String(meta.sessionId)).toMatch(/^auto-1-[a-z0-9]+$/);
    expect(meta.sessionId).toBe(asRecord(started.state).captureSessionId);
    expect(meta.localSessionId).toBe(1);
    expect(meta.label).toMatch(/^distill-audio-/);
    expect(meta.image).toBe(PLACEHOLDER_IMAGE);
    expect(meta.stats).toMatchObject({ imageSource: 'placeholder' });
    expect(meta.rect).toBeNull();
    await bg.send({ type: 'SD_BG_AUTO_STOP' });
  });

  it('manual single recording keeps track=manual while still sending its own total duration', async () => {
    const harness = backgroundHarness();
    const bg = await harness.load();
    const started = await bg.send({
      type: 'SD_BG_RECORD_START',
      tabId: 7,
      streamId: 'stream-manual-audio',
      label: 'audio-manual-1'
    });
    expect(started.ok).toBe(true);
    const startMessage = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_START'
    );
    const meta = asRecord(startMessage && startMessage.meta);
    expect(meta.track).toBe('manual');
    expect(meta.kind).toBeUndefined();
    expect(meta.audioOnly).toBeUndefined();
    expect(meta.sessionId).toBeNull();
    expect(meta.durationSeconds).toBe(600);
    expect(meta.videoDurationSeconds).toBe(600);
    expect(meta.image).toBe('data:image/jpeg;base64,AAAA');
    expect(JSON.stringify(meta)).not.toContain(PLACEHOLDER_IMAGE);
  });

  it('A→B lesson switch isolates videoDurationSeconds per session and never cross-contaminates', () => {
    const sessionA = {
      sessionId: 1,
      url: 'https://www.bilibili.com/video/BV1?p=1',
      lessonUrl: 'https://www.bilibili.com/video/BV1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P1 卷积神经网络',
      videoDurationSeconds: 600,
      durationSeconds: 600,
      capturedFrames: 3,
      cardIds: ['frame-a1'],
      audioCardIds: ['audio-a1'],
      audioCardId: 'audio-a1',
      audioDurationMs: 5000,
      audioPending: false,
      withAudio: true,
      completedSessions: []
    };
    const switched = bgDuration.buildLessonSwitchState(sessionA, {
      sealedAt: '2026-12-26T01:00:00.000Z',
      url: 'https://www.bilibili.com/video/BV1?p=2',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
      title: 'P2 反向传播 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P2 反向传播',
      videoDurationSeconds: 813.876,
      audioCardIds: ['audio-a1'],
      audioDurationMs: 5000
    });
    expect(switched.sealedSession.videoDurationSeconds).toBe(600);
    expect(switched.sealedSession.audioDurationMs).toBe(5000);
    expect(switched.sealedSession.cardIds).toEqual(['frame-a1', 'audio-a1']);
    expect(switched.state.sessionId).toBe(2);
    expect(switched.state.videoDurationSeconds).toBe(813.88);
    expect(switched.state.durationSeconds).toBe(813.88);
    expect(switched.state.lastDurationSeconds).toBeNull();
    expect(switched.state.audioDurationMs).toBeNull();
    expect(switched.state.audioCardIds).toEqual([]);
    expect(switched.state.cardIds).toEqual([]);
    expect(bgDuration.sessionVideoDurationSeconds(switched.sealedSession)).toBe(600);
    expect(bgDuration.sessionVideoDurationSeconds(switched.state)).toBe(813.88);
    // Lesson B unknown duration stays explicitly null instead of reusing A's.
    const unknownB = bgDuration.buildLessonSwitchState(switched.state, {
      sealedAt: '2026-12-26T01:10:00.000Z',
      url: 'https://www.bilibili.com/video/BV1?p=3',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=3',
      videoDurationSeconds: 0
    });
    expect(unknownB.sealedSession.videoDurationSeconds).toBe(813.88);
    expect(unknownB.state.videoDurationSeconds).toBeNull();
    expect(bgDuration.sessionVideoDurationSeconds(unknownB.state)).toBeNull();
  });

  it('buildAutoPromotePayload unions+dedups cardIds ∪ audioCardIds and sends explicit durations', () => {
    const state = {
      intervalSeconds: 3,
      withAudio: true,
      skippedDuplicates: 0,
      cardIds: [],
      audioCardIds: [],
      audioCardId: null,
      audioDurationMs: null
    };
    const session = {
      sessionId: 4,
      url: 'https://www.bilibili.com/video/BV1?p=1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P1 卷积神经网络',
      capturedFrames: 2,
      skippedDuplicates: 1,
      cardIds: ['frame-1', 'frame-2', 'audio-1'],
      audioCardIds: ['audio-1', 'audio-2'],
      audioCardId: 'audio-3',
      audioDurationMs: 125000.4,
      captureSessionId: 'auto-4-unified',
      videoDurationSeconds: 813.876,
      startedAt: '2026-12-26T01:00:00.000Z',
      stoppedAt: '2026-12-26T01:10:00.000Z',
      withAudio: true
    };
    const payload = bgDuration.buildAutoPromotePayload(state, session);
    expect(payload.source).toBe('extension');
    expect(payload.kind).toBe('web_distill');
    expect(payload.sessionId).toBe('auto-4-unified');
    expect(payload.cardIds).toEqual(['frame-1', 'frame-2', 'audio-1', 'audio-2', 'audio-3']);
    expect(payload.audioCardIds).toEqual(['audio-1', 'audio-2', 'audio-3']);
    expect(payload.audioCardId).toBe('audio-1');
    expect(payload.audioDurationMs).toBe(125000);
    expect(payload.durationSeconds).toBe(813.88);
    expect(payload.videoDurationSeconds).toBe(813.88);
    const autoCapture = asRecord(payload.autoCapture);
    expect(autoCapture.sessionId).toBe('auto-4-unified');
    expect(autoCapture.cardIds).toEqual(payload.cardIds);
    expect(autoCapture.audioCardIds).toEqual(payload.audioCardIds);
    expect(autoCapture.audioDurationMs).toBe(125000);
    expect(autoCapture.durationSeconds).toBe(813.88);
    expect(autoCapture.videoDurationSeconds).toBe(813.88);
    // Legacy single-value audioCardId and a stale state-level duration never leak in.
    const legacy = bgDuration.buildAutoPromotePayload(
      { ...state, audioDurationMs: 99999, cardIds: ['stale'] },
      {
        ...session,
        cardIds: ['frame-1'],
        audioCardIds: [],
        audioCardId: 'audio-legacy',
        audioDurationMs: null,
        videoDurationSeconds: null
      }
    );
    expect(legacy.cardIds).toEqual(['frame-1', 'audio-legacy']);
    expect(legacy.audioCardIds).toEqual(['audio-legacy']);
    expect(legacy.audioDurationMs).toBeNull();
    expect(legacy.durationSeconds).toBeNull();
    expect(legacy.videoDurationSeconds).toBeNull();
  });

  it('buildUploadMeta forwards identity fields and writes real wall-clock + video clock bounds', () => {
    const base = {
      kind: 'web_distill',
      track: 'distill',
      audioOnly: true,
      hasImage: false,
      sessionId: 'auto-7',
      durationSeconds: 600,
      videoDurationSeconds: 600,
      url: 'https://www.bilibili.com/video/BV1?p=2'
    };
    const meta = buildUploadMeta(base, 123456, {
      videoStartSeconds: 100,
      videoEndSeconds: 140,
      playbackRate: 1.25
    }) as JsonRecord;
    expect(meta).toMatchObject({
      kind: 'web_distill',
      track: 'distill',
      audioOnly: true,
      hasImage: false,
      sessionId: 'auto-7',
      durationSeconds: 600,
      videoDurationSeconds: 600,
      durationMs: 123456,
      audioDurationSeconds: 123.46,
      videoStartSeconds: 100,
      videoEndSeconds: 140,
      playbackRate: 1.25
    });
    expect(Number.isInteger(meta.durationMs)).toBe(true);
    expect(Number((meta.audioDurationSeconds as number).toFixed(2))).toBe(
      meta.audioDurationSeconds
    );
    // Patch boundary wins; inherited recording-level boundary never sticks.
    const laterSlice = buildUploadMeta(
      { ...meta, videoStartSeconds: 100, videoEndSeconds: 140 },
      30000,
      { videoStartSeconds: 200, videoEndSeconds: 230, playbackRate: 2 }
    ) as JsonRecord;
    expect(laterSlice.videoStartSeconds).toBe(200);
    expect(laterSlice.videoEndSeconds).toBe(230);
    expect(laterSlice.playbackRate).toBe(2);
    expect(laterSlice.durationMs).toBe(30000);
    // Invalid/negative wall clock falls back to the video-span clock instead of a 0-second payload.
    const derived = buildUploadMeta({ videoDurationSeconds: 0, durationSeconds: 0 }, -5, {
      videoStartSeconds: 10,
      videoEndSeconds: 25,
      playbackRate: 1.5
    }) as JsonRecord;
    expect(derived.durationMs).toBe(10000);
    expect(derived.audioDurationSeconds).toBe(10);
    expect(derived.videoDurationSeconds).toBeUndefined();
    expect(derived.durationSeconds).toBeUndefined();
  });

  it('buildSegmentMeta keeps slice-local clock/captions and never inherits the first slice bounds', () => {
    const source = {
      meta: {
        kind: 'web_distill',
        track: 'distill',
        audioOnly: true,
        hasImage: false,
        sessionId: 'auto-1',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'Lesson A',
        durationSeconds: 600,
        videoDurationSeconds: 600,
        videoStartSeconds: 12,
        playbackRate: 1,
        captions: [
          { from: 0, to: 999, text: 'recording-wide taint' },
          { from: 0, to: 999, text: 'recording-wide taint 2' }
        ],
        captionIntervals: [[0, 999]],
        t: 12
      },
      operationId: 'op-a',
      segmentPrefix: 'op-a',
      startedAt: Date.parse('2026-12-26T10:00:00.000Z')
    };
    const first = buildSegmentMeta(
      source,
      0,
      2,
      {
        videoStartSeconds: 12,
        videoEndSeconds: 32,
        playbackRate: 1.5,
        captions: [{ from: 12, to: 16, text: 'A-slice-0' }],
        captionIntervals: [[12, 16]],
        captionCoverageSeconds: 4
      },
      20000
    ) as JsonRecord;
    expect(first.operationId).toBe('op-a:seg-0');
    expect(first.segmentIndex).toBe(0);
    expect(first.segmentTotal).toBe(2);
    expect(first.durationMs).toBe(20000);
    expect(first.audioDurationSeconds).toBe(20);
    expect(first.videoStartSeconds).toBe(12);
    expect(first.videoEndSeconds).toBe(32);
    expect(first.playbackRate).toBe(1.5);
    expect(first.captions).toEqual([{ from: 12, to: 16, text: 'A-slice-0' }]);
    expect(first.kind).toBe('web_distill');
    expect(first.sessionId).toBe('auto-1');

    const second = segmentMetaFor(source, 1, null, {
      videoStartSeconds: 40,
      videoEndSeconds: 58,
      playbackRate: 1.25
    }) as JsonRecord;
    expect(second.operationId).toBe('op-a:seg-1');
    expect(second.videoStartSeconds).toBe(40);
    expect(second.videoEndSeconds).toBe(58);
    expect(second.playbackRate).toBe(1.25);
    expect(second.captions).toEqual([]);
    expect(second.captionIntervals).toEqual([]);
    // Derived wall clock: (58-40)/1.25 = 14.4s → 14400ms.
    expect(second.durationMs).toBe(14400);
    expect(second.audioDurationSeconds).toBe(14.4);
    expect(second.segmentTotal).toBeUndefined();

    // A null clock patch keeps the recording-level boundary but an explicit
    // slice boundary (including 0) always wins.
    const zeroBoundary = buildSegmentedZero();
    expect(zeroBoundary.videoStartSeconds).toBe(0);
    expect(zeroBoundary.videoEndSeconds).toBe(5);
    expect(zeroBoundary.durationMs).toBe(5000);
  });

  it('offscreen WS 上传的 start meta 带真实墙钟时长、视频边界与完整身份字段', async () => {
    const off = createOffscreenUploadHarness({ socketBehavior: 'saved' });
    const started = await off.send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-ws-meta',
      tabId: 7,
      label: 'distill-audio-ws',
      ownerId: 'owner-ws',
      operationId: 'op-ws',
      segmentOperationIdPrefix: 'op-ws',
      meta: {
        kind: 'web_distill',
        track: 'distill',
        audioOnly: true,
        hasImage: false,
        sessionId: 'auto-2',
        durationSeconds: 600,
        videoDurationSeconds: 600,
        url: 'https://www.bilibili.com/video/BV1?p=2',
        title: 'P2 反向传播 · 动手学深度学习v2',
        t: 12,
        videoStartSeconds: 12,
        playbackRate: 1.5,
        captions: [],
        captionIntervals: []
      },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'test-token' }
    });
    expect(started.ok).toBe(true);
    off.emitChunk(0, 'AUDIO-WS-META');
    await sleep(120);
    const stopped = await off.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-ws',
      finalMetaPatch: {
        captions: [{ from: 12, to: 16, text: 'WS-slice-cue' }],
        captionIntervals: [[12, 16]],
        captionCoverageSeconds: 4,
        videoStartSeconds: 12,
        videoEndSeconds: 32,
        playbackRate: 1.5
      }
    });
    expect(stopped.ok).toBe(true);
    const socket = off.sockets[0];
    expect(socket && socket.startMeta).toBeTruthy();
    const meta = asRecord(socket && socket.startMeta);
    expect(meta).toMatchObject({
      kind: 'web_distill',
      track: 'distill',
      audioOnly: true,
      hasImage: false,
      sessionId: 'auto-2',
      durationSeconds: 600,
      videoDurationSeconds: 600,
      videoStartSeconds: 12,
      videoEndSeconds: 32,
      playbackRate: 1.5,
      image: PLACEHOLDER_IMAGE,
      captions: [{ from: 12, to: 16, text: 'WS-slice-cue' }]
    });
    const durationMs = Number(meta.durationMs);
    expect(Number.isInteger(durationMs)).toBe(true);
    expect(durationMs).toBeGreaterThanOrEqual(100);
    expect(meta.audioDurationSeconds).toBe(Math.round(durationMs / 10) / 100);
    expect(meta.operationId).toBe('op-ws:seg-0');
    expect(meta.segmentIndex).toBe(0);
    expect(meta.segmentTotal).toBe(1);
  });

  it('offscreen HTTP 二进制回退（WS 失败）同样携带墙钟时长、边界与旧接收端占位图', async () => {
    const off = createOffscreenUploadHarness({ socketBehavior: 'error', binaryOk: true });
    const started = await off.send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-binary-meta',
      tabId: 7,
      label: 'audio-manual-binary',
      ownerId: 'owner-bin',
      operationId: 'op-bin',
      segmentOperationIdPrefix: 'op-bin',
      meta: {
        track: 'manual',
        sessionId: null,
        durationSeconds: 600,
        videoDurationSeconds: 600,
        t: 42,
        videoStartSeconds: 42,
        playbackRate: 1,
        image: PLACEHOLDER_IMAGE,
        captions: [],
        captionIntervals: []
      },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'test-token' }
    });
    expect(started.ok).toBe(true);
    off.emitChunk(0, 'AUDIO-BINARY-META');
    await sleep(110);
    const stopped = await off.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-bin',
      finalMetaPatch: {
        captions: [],
        captionIntervals: [],
        captionCoverageSeconds: null,
        videoStartSeconds: 42,
        videoEndSeconds: 57.5,
        playbackRate: 1
      }
    });
    expect(stopped.ok).toBe(true);
    expect(asRecord(stopped.upload).transport).toBe('binary');
    const binaryCall = off.fetchCalls.find((call) => call.url.endsWith('/api/capture/binary'));
    expect(binaryCall).toBeTruthy();
    const headerMeta = JSON.parse(
      decodeURIComponent(String(binaryCall && binaryCall.headers['x-studydesk-meta']))
    ) as JsonRecord;
    expect(headerMeta).toMatchObject({
      track: 'manual',
      durationSeconds: 600,
      videoDurationSeconds: 600,
      videoStartSeconds: 42,
      videoEndSeconds: 57.5,
      playbackRate: 1,
      image: PLACEHOLDER_IMAGE
    });
    const durationMs = Number(headerMeta.durationMs);
    expect(Number.isInteger(durationMs)).toBe(true);
    expect(durationMs).toBeGreaterThanOrEqual(90);
    expect(headerMeta.audioDurationSeconds).toBe(Math.round(durationMs / 10) / 100);
    expect(Number(headerMeta.audioDurationSeconds)).toBeGreaterThan(0);
    expect(headerMeta.track).not.toBe('distill');
    expect(headerMeta.kind).toBeUndefined();
  });

  it('keeps legacy desktop placeholder-image compatibility for audio-only slices', () => {
    const offscreenSrc = read('extension/offscreen.js');
    expect(offscreenSrc).toContain('image: meta.image || PLACEHOLDER_IMAGE');
    expect(offscreenSrc).toContain('if (!meta.image) meta.image = PLACEHOLDER_IMAGE;');
    expect(PLACEHOLDER_IMAGE.startsWith('data:image/png;base64,')).toBe(true);
    const backgroundSrc = read('extension/background.js');
    // Audio-only one-click distill never takes a screenshot: it must send the
    // same tiny placeholder so old receivers (image data URL required) accept it.
    expect(backgroundSrc).toContain('image: PLACEHOLDER_IMAGE');
    expect(backgroundSrc).toContain("source: 'placeholder'");
    const meta = buildUploadMeta(
      { kind: 'web_distill', audioOnly: true, hasImage: false },
      1000
    ) as JsonRecord;
    expect(meta.hasImage).toBe(false);
    expect(meta.audioOnly).toBe(true);
    expect(meta.image).toBe(PLACEHOLDER_IMAGE);
    expect(meta.durationMs).toBe(1000);
    expect(meta.audioDurationSeconds).toBe(1);
  });

  it('Popup 动态按钮具备原地定尺的 DOM 结构与 CSS 约束', () => {
    const popupHtml = read('extension/popup.html');
    const popupCss = read('extension/popup.css');
    const popupSrc = read('extension/popup.js');
    for (const id of [
      'autoBtn',
      'regionBtn',
      'recordBtn',
      'retryPendingBtn',
      'sealedPromoteBtn',
      'promoteBtn',
      'saveConfigBtn',
      'retryConnBtn',
      'connBadge'
    ]) {
      expect(popupHtml, `popup.html missing #${id}`).toContain(`id="${id}"`);
    }
    expect(popupHtml).toContain('class="stable-sizer"');
    expect(popupHtml).toContain('aria-hidden="true"');
    expect(popupHtml).toContain('id="connBadgeText" class="stable-face"');
    expect(popupHtml).toContain('id="autoTitle" class="stable-face"');
    expect(popupHtml).toContain('id="autoSub" class="stable-face"');
    expect(popupHtml).toContain('id="recordTitle" class="stable-face"');
    expect(popupHtml).toContain('id="regionTitle" class="stable-face"');
    expect(popupHtml).toContain('id="retryPendingLabel" class="stable-face"');
    expect(popupHtml).toContain('id="sealedPromoteLabel" class="stable-face"');
    expect(popupHtml).toContain('id="promoteLabel" class="stable-face"');
    expect(popupHtml).toContain('id="saveConfigLabel" class="stable-face"');
    expect(popupHtml).toContain('id="retryConnLabel" class="stable-face"');
    // Every dynamic label is reserved inside the hidden sizer.
    for (const label of [
      '一键蒸馏当前视频',
      '停止蒸馏并归档',
      '正在开启一键蒸馏…',
      '正在停止并归档…',
      '单独录音',
      '停止录音 00:00',
      '正在启动录音…',
      '正在停止…',
      '框选截图',
      '正在框选…',
      '立即重传',
      '正在重传…',
      '重试入池',
      '立即补交',
      '已入待蒸馏',
      '正在补交…',
      '生成待蒸馏任务',
      '生成待蒸馏任务（0 帧）',
      '正在生成待蒸馏任务…',
      '已归档至 StudyDesk「待蒸馏」',
      '保存并检测',
      '正在保存…',
      '已保存',
      '重试连接',
      '正在检测…'
    ]) {
      expect(popupHtml, `popup.html sizer missing ${label}`).toContain(label);
    }

    const sizerRule = /\.stable-label\s*\{[\s\S]*?display:\s*inline-grid/;
    expect(popupCss).toMatch(sizerRule);
    expect(popupCss).toMatch(/\.stable-label\s*>\s*\.stable-sizer[\s\S]*?grid-area:\s*1 \/ 1/);
    expect(popupCss).toMatch(/\.stable-label\s*>\s*\.stable-sizer[\s\S]*?visibility:\s*hidden/);
    expect(popupCss).toContain('white-space: nowrap');
    expect(popupCss).toMatch(/#autoBtn\s*\{[\s\S]*?min-height:\s*60px/);
    expect(popupCss).toMatch(/#regionBtn,\s*#recordBtn\s*\{[\s\S]*?min-height:\s*44px/);
    expect(popupCss).toMatch(/#retryPendingBtn\s*\{[\s\S]*?min-width:\s*72px/);
    expect(popupCss).toMatch(/#sealedPromoteBtn,\s*#promoteBtn\s*\{[\s\S]*?min-width:\s*96px/);
    expect(popupCss).toMatch(/#saveConfigBtn,\s*#retryConnBtn\s*\{[\s\S]*?min-width:\s*88px/);
    expect(popupSrc).toContain("setText('retryPendingLabel'");
    expect(popupSrc).toContain("setText('saveConfigLabel'");
    expect(popupSrc).toContain("setText('retryConnLabel'");
    expect(popupSrc).toContain("setText('regionTitle'");
    expect(popupSrc).not.toContain('button.textContent = state.busy.retryPending');
  });

  it('Popup 状态切换文案全部落在 reserved 标签里，不直接改写按钮 textContent', () => {
    const popupSrc = read('extension/popup.js');
    for (const needle of [
      "setText('retryPendingLabel', state.busy.retryPending ? '正在重传…' : '立即重传')",
      "setText('saveConfigLabel', '正在保存…')",
      "setText('saveConfigLabel', '已保存')",
      "setText('saveConfigLabel', '保存并检测')",
      "setText('retryConnLabel', '正在检测…')",
      "setText('retryConnLabel', '重试连接')",
      "setText('regionTitle', '正在框选…')",
      "setText('regionTitle', '框选截图')",
      "label.textContent = state.busy.promote ? '正在补交…' : sealedPromoteButtonLabel(sealed)",
      "setText('autoTitle', state.busy.auto ? '正在停止并归档…' : '停止蒸馏并归档')",
      "setText('autoTitle', state.busy.auto ? '正在开启一键蒸馏…' : '一键蒸馏当前视频')",
      "setText('recordTitle', state.busy.record ? '正在停止…' : `停止录音 ${formatClock(elapsed)}`)",
      "setText('recordTitle', state.busy.record ? '正在启动录音…' : '单独录音')"
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    expect(popupSrc).not.toMatch(/autoBtn\.textContent\s*=/);
    expect(popupSrc).not.toMatch(/recordBtn\.textContent\s*=/);
    expect(popupSrc).not.toMatch(/saveConfigBtn\.textContent\s*=/);
    expect(popupSrc).not.toMatch(/retryConnBtn\.textContent\s*=/);
  });
});

interface OffscreenTestSocket {
  url: string;
  startMeta: JsonRecord | null;
}

interface OffscreenTestRecorder {
  state: string;
  mimeType: string;
  emitChunk: (text: string) => void;
}

interface OffscreenUploadHarness {
  send: (message: JsonRecord) => Promise<JsonRecord>;
  emitChunk: (recorderIndex: number, text: string) => void;
  sockets: OffscreenTestSocket[];
  fetchCalls: Array<{ url: string; headers: Record<string, string> }>;
}

function createOffscreenUploadHarness(options: {
  socketBehavior: 'saved' | 'error';
  binaryOk?: boolean;
}): OffscreenUploadHarness {
  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
  > = [];
  const sockets: OffscreenTestSocket[] = [];
  const recorders: OffscreenTestRecorder[] = [];
  const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  let liveUploadConfig: JsonRecord | null = null;

  class TestMediaRecorder {
    static isTypeSupported() {
      return true;
    }
    state = 'inactive';
    mimeType: string;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor(_stream: unknown, opts?: { mimeType?: string }) {
      this.mimeType = opts?.mimeType || 'audio/webm;codecs=opus';
      recorders.push(this as unknown as OffscreenTestRecorder);
    }

    start() {
      this.state = 'recording';
    }

    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      queueMicrotask(() => {
        (this as unknown as { onstop?: (() => void) | null }).onstop?.();
      });
    }

    emitChunk(text: string) {
      const blob = new Blob([text], { type: this.mimeType });
      this.ondataavailable?.({ data: blob });
    }
  }

  class TestWebSocket {
    url: string;
    readyState = 0;
    bufferedAmount = 0;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    startMeta: JsonRecord | null = null;

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        if (options.socketBehavior === 'error') {
          this.onerror?.();
          return;
        }
        this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
      });
    }

    send(data: unknown) {
      if (typeof data !== 'string') return;
      let parsed: JsonRecord;
      try {
        parsed = JSON.parse(data) as JsonRecord;
      } catch {
        return;
      }
      if (parsed.type === 'start') {
        this.startMeta = asRecord(parsed.meta);
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'started' }) }));
      } else if (parsed.type === 'end') {
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({ type: 'saved', cardId: 'audio-ws-1', anchor: '0:12' })
          })
        );
      }
    }

    close() {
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

  const chromeMock = {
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
      sendMessage: async (message: JsonRecord) => {
        if (message && message.type === 'SD_BG_GET_UPLOAD_CONFIG') {
          return liveUploadConfig
            ? { ok: true, config: { ...liveUploadConfig } }
            : { ok: false, code: 'unpaired' };
        }
        return { ok: true };
      }
    }
  };
  vi.stubGlobal('chrome', chromeMock);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal('MediaRecorder', TestMediaRecorder);
  vi.stubGlobal('AudioContext', TestAudioContext);
  vi.stubGlobal('WebSocket', TestWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: { headers?: Record<string, string> }) => {
      fetchCalls.push({ url: String(input), headers: { ...(init?.headers || {}) } });
      return {
        ok: options.binaryOk === true,
        status: options.binaryOk === true ? 200 : 503,
        text: async () =>
          JSON.stringify(
            options.binaryOk === true
              ? { ok: true, cardId: 'audio-bin-1', anchor: '0:42' }
              : { error: 'binary fallback failed' }
          )
      };
    })
  );

  const source = read('extension/offscreen.js').replace(/^export\s+/gm, '');
  new Function(`${source}\nreturn { getState };`)();

  const send = (message: JsonRecord): Promise<JsonRecord> =>
    new Promise((resolve) => {
      if (
        message &&
        message.type === 'SD_OFFSCREEN_START' &&
        message.config &&
        typeof message.config === 'object'
      ) {
        liveUploadConfig = { ...asRecord(message.config) };
      }
      const listener = listeners[0];
      if (!listener) {
        resolve({ ok: false, error: 'no offscreen listener' });
        return;
      }
      listener({ target: 'offscreen', ...message }, {}, (response: unknown) =>
        resolve(asRecord(response))
      );
    });
  const emitChunk = (recorderIndex: number, text: string) => {
    recorders[recorderIndex]!.emitChunk(text);
  };
  return { send, emitChunk, sockets, fetchCalls };
}

function buildSegmentedZero(): JsonRecord {
  return buildSegmentMeta(
    {
      meta: {
        videoStartSeconds: 100,
        videoEndSeconds: 120,
        playbackRate: 1
      },
      operationId: 'op-z',
      segmentPrefix: 'op-z',
      startedAt: Date.now()
    },
    0,
    1,
    { videoStartSeconds: 0, videoEndSeconds: 5 }
  ) as JsonRecord;
}
