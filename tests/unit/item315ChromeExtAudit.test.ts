import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  captionSnapshotMatches,
  captureTargetMatches,
  viewportFrozenMatches
} from '../../extension/lib/session.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  hasValidUploadReceipt,
  monitorPlaybackStatus,
  offscreenIdleDecision,
  recordingActivityStatus,
  restoreRecordingContext
} from '../../extension/lib/recorderStatus.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  SEALED_AUDIO_DB_NAME,
  SEALED_AUDIO_STORE,
  countSealedSegments,
  deleteSealedSegment,
  listSealedSegments,
  persistSealedSegment,
  resetSealedAudioDbCache
} from '../../extension/lib/audioStore.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import { checkHealth, describeApiError } from '../../extension/lib/api.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  };
}

async function waitUntil(predicate: () => boolean, attempts = 400, stepMs = 5): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error('waitUntil timeout');
}

function extractBackgroundHelpers<T>(names: string[], prelude = ''): T {
  const source = read('extension/background.js');
  const parts: string[] = [];
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`background.js is missing ${name}`);
    let depth = 0;
    let inString: string | null = null;
    let inLineComment = false;
    let inBlockComment = false;
    let end = -1;
    let bodyStart = source.indexOf('{', source.indexOf('(', start));
    for (let index = bodyStart; index < source.length; index += 1) {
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
  "const AUTO_LABEL = 'web-auto-distill';",
  read('extension/lib/session.js').replace(/\bexport\s+/g, '')
].join('\n');

const bgPure = extractBackgroundHelpers<{
  newAutoCaptureSessionKey: (localSessionId?: number | null) => string;
  captureSessionKeyForEntry: (entry: unknown) => string;
  isWebDistillAudioRequest: (message: unknown) => boolean;
  normalizeVideoDurationSeconds: (value: unknown) => number | null;
  normalizeAudioDurationMs: (value: unknown) => number | null;
  sessionVideoDurationSeconds: (entry: unknown) => number | null;
  mergeCardIds: (...lists: unknown[]) => string[];
  audioCardIdsForEntry: (entry: unknown) => string[];
  buildAutoPromotePayload: (state: unknown, session: unknown) => JsonRecord;
}>(
  [
    'normalizeVideoDurationSeconds',
    'normalizeAudioDurationMs',
    'sessionVideoDurationSeconds',
    'isWebDistillAudioRequest',
    'mergeCardIds',
    'audioCardIdsForEntry',
    'newAutoCaptureSessionKey',
    'captureSessionKeyForEntry',
    'buildAutoPromotePayload'
  ],
  LESSON_PRELUDE
);

describe('Item 315 — P0-1 统一会话标识与诚实入池', () => {
  it('newAutoCaptureSessionKey keeps the local sequence and adds a random suffix', () => {
    const first = bgPure.newAutoCaptureSessionKey(1);
    const second = bgPure.newAutoCaptureSessionKey(1);
    expect(first).toMatch(/^auto-1-[a-z0-9]+$/);
    expect(second).toMatch(/^auto-1-[a-z0-9]+$/);
    expect(first).not.toBe(second);
    expect(bgPure.captureSessionKeyForEntry({ sessionId: 7 })).toBe('auto-7');
    expect(bgPure.captureSessionKeyForEntry({ sessionId: 7, captureSessionId: first })).toBe(first);
    expect(bgPure.isWebDistillAudioRequest({ sessionId: first })).toBe(true);
    expect(bgPure.isWebDistillAudioRequest({ sessionId: 'manual-session' })).toBe(false);
  });

  it('buildAutoPromotePayload uses the exact same capture session key in every field', () => {
    const session = {
      sessionId: 4,
      captureSessionId: 'auto-4-unified',
      url: 'https://www.bilibili.com/video/BV1?p=2',
      title: 'P2 反向传播 · 动手学深度学习v2',
      capturedFrames: 2,
      cardIds: ['frame-1', 'frame-2'],
      audioCardIds: ['audio-1'],
      audioCardId: 'audio-1',
      audioDurationMs: 9000,
      withAudio: true
    };
    const payload = bgPure.buildAutoPromotePayload({ intervalSeconds: 3, withAudio: true }, session);
    expect(payload.sessionId).toBe('auto-4-unified');
    expect(asRecord(payload.autoCapture).sessionId).toBe('auto-4-unified');
    // A neighbouring session gets its own key — no cross-session merge.
    const other = bgPure.buildAutoPromotePayload(
      { intervalSeconds: 3 },
      { ...session, sessionId: 5, captureSessionId: 'auto-5-other', cardIds: ['frame-3'] }
    );
    expect(other.sessionId).toBe('auto-5-other');
    expect(other.sessionId).not.toBe(payload.sessionId);
  });

  it('rejects HTTP 200 partial/missing card responses as business failures', async () => {
    const harness = await createMiniBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: 'local-token',
          syncAudioWithDistill: true,
          smartFrameDedup: true,
          autoPromoteOnStop: true,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: {
          active: false,
          sessionId: 2,
          captureSessionId: 'auto-2-current',
          url: 'https://www.bilibili.com/video/BV1',
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          title: 'P1 卷积神经网络 · 动手学深度学习v2',
          capturedFrames: 0,
          cardIds: [],
          audioCardIds: [],
          audioCardId: null,
          audioPending: false,
          withAudio: true,
          completedSessions: [
            {
              sessionId: 1,
              captureSessionId: 'auto-1-unified',
              url: 'https://www.bilibili.com/video/BV1',
              lessonUrl: 'https://www.bilibili.com/video/BV1',
              title: 'P1 卷积神经网络 · 动手学深度学习v2',
              capturedFrames: 2,
              cardIds: ['frame-1', 'audio-1'],
              audioCardIds: ['audio-1'],
              audioCardId: 'audio-1',
              audioPending: false,
              withAudio: true,
              stoppedAt: '2026-12-30T10:00:00.000Z'
            }
          ],
          sealedSessions: [],
          autoPromote: false,
          stoppedAt: '2026-12-30T10:00:00.000Z'
        }
      }
    });
    harness.setPromoteHandler(() =>
      jsonResponse({
        ok: true,
        task: { id: 'task-partial', title: 'partial' },
        rejectedCardIds: ['audio-1']
      })
    );
    await harness.load();
    const partial = await harness.send({ type: 'SD_BG_AUTO_PROMOTE', scope: 'all' });
    expect(partial.ok).toBe(false);
    expect(String(partial.error)).toContain('部分卡片未入池');
    let state = asRecord(harness.store.sd_auto_capture);
    expect((state.completedSessions as unknown[]).length).toBe(1);
    expect(asRecord(state).promotedAt ?? null).toBeNull();
    expect(Object.keys(asRecord(state.promotedFingerprints))).toHaveLength(0);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.archiveStatus).not.toBe('promoted');

    harness.setPromoteHandler(() =>
      jsonResponse({ ok: true, task: { id: 'task-full', title: 'full' } })
    );
    const retried = await harness.send({ type: 'SD_BG_AUTO_PROMOTE', scope: 'all' });
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    state = asRecord(harness.store.sd_auto_capture);
    expect((state.completedSessions as unknown[]).length).toBe(0);
    const promotedBody = harness.promoteBodies[1]!;
    expect(promotedBody.sessionId).toBe('auto-1-unified');
    expect(asRecord(promotedBody.autoCapture).sessionId).toBe('auto-1-unified');
    expect(promotedBody.audioCardIds).toEqual(['audio-1']);
  });

  it('uses one external session id across audio meta, frames and promote in a real auto start', async () => {
    const harness = await createMiniBackgroundHarness();
    await harness.load();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const state = asRecord(started.state);
    const captureKey = String(state.captureSessionId);
    expect(captureKey).toMatch(/^auto-1-[a-z0-9]+$/);
    expect(harness.getMediaStreamIdCalls).toBe(1);
    const startMessage = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_START'
    );
    expect(asRecord(startMessage && startMessage.meta).sessionId).toBe(captureKey);
    expect(asRecord(startMessage && startMessage.meta).localSessionId).toBe(1);
    expect(harness.captureBodies.length).toBeGreaterThanOrEqual(1);
    expect(harness.captureBodies[0]!.sessionId).toBe(captureKey);
    expect(asRecord(harness.captureBodies[0]!.autoDistill).sessionId).toBe(captureKey);

    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    await waitUntil(() => harness.promoteBodies.length === 1);
    const body = harness.promoteBodies[0]!;
    expect(body.sessionId).toBe(captureKey);
    expect(asRecord(body.autoCapture).sessionId).toBe(captureKey);
  });
});

describe('Item 315 — P0-2 纯截图会话不得劫持手录音频', () => {
  it('screenshots-only session switch never rotates or stops another tab manual recording', async () => {
    const harness = await createMiniBackgroundHarness();
    await harness.load();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    harness.offscreenMessages.length = 0;
    harness.setOffscreenActive({
      label: 'audio-manual-tab8',
      ownerId: 'manual-owner-tab-8',
      tabId: 8,
      operationId: 'op-manual',
      sessionId: null,
      autoTrack: false,
      recorderState: 'recording',
      trackReadyState: 'live',
      monitor: { enabled: true },
      uploading: false
    });
    harness.switchToLessonB();
    const moduleApi = await harness.moduleApi();
    await moduleApi.autoTick(1);
    const types = harness.offscreenMessages.map((message) => String(message.type));
    expect(types).not.toContain('SD_OFFSCREEN_ROTATE_LESSON');
    expect(types).not.toContain('SD_OFFSCREEN_STOP');
    expect(types).not.toContain('SD_OFFSCREEN_ABORT');
    expect(asRecord(harness.store.sd_auto_capture).sessionId).toBe(2);
    expect(harness.getOffscreenActive()).toMatchObject({
      ownerId: 'manual-owner-tab-8',
      tabId: 8
    });
    await harness.send({ type: 'SD_BG_AUTO_STOP' });
  });

  it('audio start failure followed by lesson switch leaves a manual recording untouched', async () => {
    const harness = await createMiniBackgroundHarness({ failStart: true });
    await harness.load();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    expect(asRecord(started.state).audio).toBeNull();
    expect(String(asRecord(started.state).audioError)).toContain('仅画面');
    harness.offscreenMessages.length = 0;
    harness.setOffscreenActive({
      label: 'audio-manual-tab8',
      ownerId: 'manual-owner-tab-8',
      tabId: 8,
      operationId: 'op-manual',
      sessionId: null,
      autoTrack: false,
      recorderState: 'recording',
      trackReadyState: 'live',
      monitor: { enabled: true },
      uploading: false
    });
    harness.switchToLessonB();
    const moduleApi = await harness.moduleApi();
    await moduleApi.autoTick(1);
    const types = harness.offscreenMessages.map((message) => String(message.type));
    expect(types).not.toContain('SD_OFFSCREEN_ROTATE_LESSON');
    expect(types).not.toContain('SD_OFFSCREEN_STOP');
    expect(harness.getOffscreenActive()).toMatchObject({ ownerId: 'manual-owner-tab-8' });
    await harness.send({ type: 'SD_BG_AUTO_STOP' });
  });
});

describe('Item 315 — P1 helpers (session / playback / upload receipts / offscreen idle)', () => {
  it('P1-7 captionSnapshotMatches isolates URL, trackId and generation', () => {
    const expected = {
      url: 'https://www.bilibili.com/video/BV1?p=1',
      trackId: 'https://www.bilibili.com/video/BV1?p=1',
      generation: 3
    };
    expect(
      captionSnapshotMatches(expected, {
        url: 'https://www.bilibili.com/video/BV1?p=1',
        trackId: 'https://www.bilibili.com/video/BV1?p=1',
        generation: 3
      })
    ).toBe(true);
    // Next Bilibili part / MOOC hash route -> different canonical URL.
    expect(
      captionSnapshotMatches(expected, {
        url: 'https://www.bilibili.com/video/BV1?p=2',
        trackId: 'https://www.bilibili.com/video/BV1?p=2',
        generation: 3
      })
    ).toBe(false);
    expect(
      captionSnapshotMatches(expected, {
        url: 'https://www.bilibili.com/video/BV1?p=1',
        trackId: 'player-b',
        generation: 3
      })
    ).toBe(false);
    expect(
      captionSnapshotMatches(expected, {
        url: 'https://www.bilibili.com/video/BV1?p=1',
        trackId: 'https://www.bilibili.com/video/BV1?p=1',
        generation: 4
      })
    ).toBe(false);
    // Legacy payloads without track/generation on BOTH sides still match by URL.
    expect(
      captionSnapshotMatches(
        { url: 'https://www.bilibili.com/video/BV1?p=1' },
        { url: 'https://www.bilibili.com/video/BV1?p=1' }
      )
    ).toBe(true);
    // A snapshot missing the expected track id is rejected as unverifiable.
    expect(captionSnapshotMatches(expected, { url: 'https://www.bilibili.com/video/BV1?p=1' })).toBe(
      false
    );
  });

  it('P1-6 captureTargetMatches and viewportFrozenMatches reject page/viewport drift', () => {
    const expected = {
      tabId: 7,
      windowId: 1,
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=1'
    };
    expect(
      captureTargetMatches(expected, {
        id: 7,
        windowId: 1,
        active: true,
        url: 'https://www.bilibili.com/video/BV1?p=1&spm_id_from=333'
      })
    ).toBe(true);
    expect(
      captureTargetMatches(expected, {
        id: 7,
        windowId: 1,
        active: true,
        url: 'https://www.bilibili.com/video/BV1?p=2'
      })
    ).toBe(false);
    expect(
      captureTargetMatches(expected, {
        id: 8,
        windowId: 1,
        active: true,
        url: 'https://www.bilibili.com/video/BV1?p=1'
      })
    ).toBe(false);
    expect(
      captureTargetMatches(expected, {
        id: 7,
        windowId: 1,
        active: false,
        url: 'https://www.bilibili.com/video/BV1?p=1'
      })
    ).toBe(false);
    expect(viewportFrozenMatches({ width: 1200, height: 800, dpr: 1 }, { width: 1201, height: 800, dpr: 1 })).toBe(
      true
    );
    expect(
      viewportFrozenMatches({ width: 1200, height: 800, dpr: 1 }, { width: 1200, height: 800, dpr: 2 })
    ).toBe(false);
  });

  it('P1-5 reports audio playback and recorder activity honestly', () => {
    expect(monitorPlaybackStatus({ enabled: true, state: 'running' })).toMatchObject({
      state: 'running',
      restored: true
    });
    expect(monitorPlaybackStatus({ enabled: true, state: 'suspended' })).toMatchObject({
      restored: false
    });
    expect(monitorPlaybackStatus({ enabled: true, state: 'closed' })).toMatchObject({
      state: 'closed',
      restored: false
    });
    expect(monitorPlaybackStatus({ enabled: false, error: 'AudioContext 不可用' }).label).toContain(
      '本地回放未启用'
    );
    expect(
      recordingActivityStatus({ recorderState: 'recording', trackReadyState: 'live' })
    ).toMatchObject({ state: 'recording', recording: true });
    expect(recordingActivityStatus({ recorderState: 'inactive', trackReadyState: 'live' })).toMatchObject(
      { recording: false }
    );
    expect(
      recordingActivityStatus({ recorderState: 'recording', trackReadyState: 'ended' })
    ).toMatchObject({ recording: false });
    expect(
      recordingActivityStatus({ recorderState: 'recording', interruptedAt: '2026-12-30T00:00:00Z' })
    ).toMatchObject({ state: 'interrupted', recording: false });
  });

  it('P1-5 only a valid cardId receipt releases a sealed blob', () => {
    expect(hasValidUploadReceipt({ ok: true, cardId: 'card-1' })).toBe(true);
    expect(hasValidUploadReceipt({ ok: true, cardId: '' })).toBe(false);
    expect(hasValidUploadReceipt({ ok: true, cardId: null })).toBe(false);
    expect(hasValidUploadReceipt({ ok: false, cardId: 'card-1' })).toBe(false);
    expect(hasValidUploadReceipt(null)).toBe(false);
  });

  it('P1-4 offscreen may only close on an explicit idle state', () => {
    expect(offscreenIdleDecision(null)).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: {} }, {})).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null }, { timedOut: true })).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null, starting: {} })).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null, pendingUploads: 1 })).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null, backgroundUploads: 1 })).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null, durableAudioCount: 2 })).toBe('keep');
    expect(offscreenIdleDecision({ ok: true, active: null, recorderState: 'recording' })).toBe(
      'keep'
    );
    expect(offscreenIdleDecision({ ok: true, active: null }, { timedOut: false })).toBe('close');
  });

  it('P1-3 restoreRecordingContext validates owner/tab/session and flags unknown clocks', () => {
    const checkpoint = {
      label: 'distill-audio-1',
      ownerId: 'owner-1',
      tabId: 7,
      operationId: 'op-1',
      sessionId: 'auto-1-abc',
      localSessionId: 1,
      startedAtMs: 1700000000000,
      segmentStartedAtMs: 1700000001000,
      lessonUrl: 'https://www.bilibili.com/video/BV1',
      autoTrack: true
    };
    const active = {
      label: 'distill-audio-1',
      ownerId: 'owner-1',
      tabId: 7,
      operationId: 'op-1',
      sessionId: 'auto-1-abc'
    };
    const restored = restoreRecordingContext(checkpoint, { ok: true, active });
    expect(restored).toMatchObject({ ok: true, clockUnknown: false });
    expect(restored.context).toMatchObject({
      ownerId: 'owner-1',
      tabId: 7,
      operationId: 'op-1',
      sessionId: 'auto-1-abc'
    });
    expect(
      restoreRecordingContext(checkpoint, {
        ok: true,
        active: { ...active, ownerId: 'manual-owner' }
      })
    ).toMatchObject({ ok: false, reason: 'owner_mismatch', clockUnknown: true });
    expect(
      restoreRecordingContext(checkpoint, {
        ok: true,
        active: { ...active, tabId: 8 }
      })
    ).toMatchObject({ ok: false, reason: 'tab_mismatch' });
    expect(
      restoreRecordingContext(checkpoint, {
        ok: true,
        active: { ...active, sessionId: 'auto-2-other' }
      })
    ).toMatchObject({ ok: false, reason: 'session_mismatch' });
    const missingClock = restoreRecordingContext(
      { ...checkpoint, startedAtMs: 0, segmentStartedAtMs: 0 },
      { ok: true, active }
    );
    expect(missingClock.ok).toBe(true);
    expect(missingClock.clockUnknown).toBe(true);
  });

  it('P1-3 restores the SW recording context from checkpoint + offscreen STATE after restart', async () => {
    const now = Date.now();
    const active = {
      label: 'distill-audio-r',
      ownerId: 'owner-r',
      tabId: 7,
      operationId: 'op-r',
      sessionId: 'auto-1-restart',
      autoTrack: true,
      recorderState: 'recording',
      trackReadyState: 'live',
      uploading: false
    };
    const harness = await createMiniBackgroundHarness({
      offscreenContexts: [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      offscreenActive: active,
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: 'local-token',
          syncAudioWithDistill: true,
          smartFrameDedup: true,
          autoPromoteOnStop: true,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_recording_checkpoint: {
          label: 'distill-audio-r',
          ownerId: 'owner-r',
          tabId: 7,
          operationId: 'op-r',
          sessionId: 'auto-1-restart',
          localSessionId: 1,
          startedAtMs: now - 10000,
          segmentStartedAtMs: now - 5000,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          autoTrack: true
        }
      }
    });
    await harness.load();
    const segment = await harness.send({
      type: 'SD_OFFSCREEN_SEGMENT',
      ownerId: 'owner-r',
      tabId: 7,
      segmentIndex: 1,
      segmentStartedAt: now - 5000,
      segmentEndedAt: now,
      final: false
    });
    expect(segment.ok).toBe(true);
    expect(asRecord(segment.patch).timeUnknown).not.toBe(true);
    expect(Number(asRecord(segment.patch).startedAtSeconds)).toBeCloseTo(10, 1);
    const stopped = await harness.send({ type: 'SD_BG_RECORD_STOP' });
    expect(stopped.ok).toBe(true);
    const stopMessage = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_STOP'
    );
    expect(stopMessage).toBeTruthy();
    expect(stopMessage!.ownerId).toBe('owner-r');
    expect(harness.store.sd_recording_checkpoint).toBeNull();
  });
});

describe('Item 315 — P1-4 IndexedDB 音频持久化', () => {
  afterEach(() => {
    resetSealedAudioDbCache();
    vi.unstubAllGlobals();
  });

  it('persists sealed blobs without tokens, lists them and deletes only after ACK', async () => {
    const indexedDB = createFakeIndexedDB();
    const record = await persistSealedSegment(
      {
        operationId: 'op-1:seg-0',
        sessionId: 'auto-1-abc',
        segmentIndex: 0,
        receiverOrigin: 'http://127.0.0.1:47821',
        token: 'never-persist-this-token',
        meta: { sessionId: 'auto-1-abc', label: 'distill-audio-1' },
        blob: new Blob(['audio-bytes'], { type: 'audio/webm' }),
        bytes: 11
      },
      indexedDB
    );
    expect(record).toBe(true);
    const stored = await listSealedSegments(indexedDB);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      operationId: 'op-1:seg-0',
      sessionId: 'auto-1-abc',
      receiverOrigin: 'http://127.0.0.1:47821'
    });
    expect(stored[0].token).toBeUndefined();
    expect(JSON.stringify(stored[0])).not.toContain('never-persist-this-token');
    expect(await countSealedSegments(indexedDB)).toBe(1);
    expect(await deleteSealedSegment('op-1:seg-0', indexedDB)).toBe(true);
    expect(await listSealedSegments(indexedDB)).toEqual([]);
    expect(await countSealedSegments(indexedDB)).toBe(0);
  });

  it('P1-5/P1-7 offscreen + content source carry the honest receipt and isolation hooks', () => {
    const offscreenSrc = read('extension/offscreen.js');
    const contentSrc = read('extension/content.js');
    expect(offscreenSrc).toContain('missingReceipt');
    expect(offscreenSrc).toContain('persistSegmentDurably(source, entry)');
    expect(offscreenSrc).toContain('SD_OFFSCREEN_ABORT');
    expect(offscreenSrc).toContain('start_aborted');
    expect(offscreenSrc).toContain('sealInterruptedRecording');
    expect(contentSrc).toContain('syncLessonIdentity');
    expect(contentSrc).toContain('stale_lesson');
    expect(contentSrc).toContain('selectionViewport');
    expect(contentSrc).toContain('captureTargetChanged');
  });
});

describe('Item 315 — P2-3/P2-4 接收端探针与错误语义', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('checkHealth sends no token, forbids redirects and validates app/protocol identity', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let payload: JsonRecord = { ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return jsonResponse(payload);
      })
    );
    const settings = { receiverUrl: 'http://127.0.0.1:47821', token: 'secret-token' };
    const ok = await checkHealth(settings);
    expect(ok).toMatchObject({ ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' });
    const headers = asRecord(calls[0]!.init && calls[0]!.init.headers);
    expect(headers['x-studydesk-token']).toBeUndefined();
    expect(calls[0]!.init && calls[0]!.init.redirect).toBe('error');

    payload = { ok: true, app: 'other-app', protocol: 'studydesk-receiver-v1' };
    const mismatch = await checkHealth(settings);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.protocolMismatch).toBe(true);
    expect(String(mismatch.error)).toContain('不是兼容的 StudyDesk 接收端');
  });

  it('describeApiError separates 401/403/404/timeout/unreachable messaging', () => {
    expect(describeApiError({ status: 401, json: {} })).toContain('本地令牌不正确');
    expect(describeApiError({ status: 401, json: {} })).not.toContain('已鉴权');
    expect(describeApiError({ status: 403, json: {} })).toContain('来源被拒绝');
    expect(describeApiError({ status: 404, json: { error: 'no route' } })).toContain(
      '接口不匹配'
    );
    expect(describeApiError({ status: 0, timedOut: true, error: '请求超时（3000ms）' })).toContain(
      '连接未确认'
    );
    expect(describeApiError({ status: 0, error: '无法连接本机接收端（ECONNREFUSED）' })).toContain(
      '无法连接本机接收端'
    );
  });
});

describe('Item 315 — P1-8 迟到 tabCapture streamId 中止与资源释放', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('aborts an in-flight offscreen start and stops the late media stream', async () => {
    let listener:
      | ((
          message: JsonRecord,
          sender: JsonRecord,
          sendResponse: (response: unknown) => void
        ) => unknown)
      | null = null;
    vi.stubGlobal('chrome', {
      runtime: {
        onMessage: {
          addListener: (fn: typeof listener) => {
            listener = fn;
          }
        },
        sendMessage: async () => undefined
      }
    });
    let resolveMedia: ((stream: unknown) => void) | null = null;
    const mediaPromise = new Promise((resolve) => {
      resolveMedia = resolve;
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: () => mediaPromise
      }
    });
    vi.resetModules();
    await import('../../extension/offscreen.js');
    expect(listener).toBeTruthy();
    const send = (message: JsonRecord) =>
      new Promise<JsonRecord>((resolve) => {
        listener?.({ ...message, target: 'offscreen' }, {}, (response: unknown) =>
          resolve(asRecord(response))
        );
      });
    const startPromise = send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'late-stream-id',
      tabId: 7,
      label: 'audio-late',
      ownerId: 'owner-late',
      meta: {},
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'token' }
    });
    const aborted = await send({ type: 'SD_OFFSCREEN_ABORT', ownerId: 'owner-late' });
    expect(aborted).toMatchObject({ ok: true, aborted: 'starting' });
    const stops: string[] = [];
    const track = {
      readyState: 'live',
      stop: () => stops.push('audio-track-stopped'),
      addEventListener: () => undefined
    };
    resolveMedia!({
      getAudioTracks: () => [track],
      getTracks: () => [track]
    });
    const startResult = await startPromise;
    expect(startResult).toMatchObject({ ok: false, code: 'start_aborted' });
    expect(stops).toContain('audio-track-stopped');
    const state = await send({ type: 'SD_OFFSCREEN_STATE' });
    expect(state.active).toBeNull();
    expect(state.pendingUploads).toBe(0);
  });
});

function createFakeIndexedDB(): { open: (name: string, version?: number) => unknown } {
  const stores = new Map<string, Map<string, JsonRecord>>();
  const makeRequest = (exec: () => unknown) => {
    const request: JsonRecord = {};
    queueMicrotask(() => {
      try {
        request.result = exec();
        if (typeof request.onsuccess === 'function') {
          (request.onsuccess as (event: unknown) => void)({ target: request });
        }
      } catch (error) {
        request.error = error;
        if (typeof request.onerror === 'function') {
          (request.onerror as (event: unknown) => void)({ target: request });
        }
      }
    });
    return request;
  };
  return {
    open: () => {
      const request: JsonRecord = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: (name: string) => stores.has(name) },
          createObjectStore: (name: string) => {
            stores.set(name, new Map());
            return { name };
          },
          transaction: (name: string) => {
            const tx: JsonRecord = {};
            const settleComplete = () => {
              queueMicrotask(() => {
                if (typeof tx.oncomplete === 'function') {
                  (tx.oncomplete as (event: unknown) => void)({ target: tx });
                }
              });
            };
            const settleAbort = (error: unknown) => {
              tx.error = error;
              queueMicrotask(() => {
                if (typeof tx.onabort === 'function') {
                  (tx.onabort as (event: unknown) => void)({ target: tx });
                }
              });
            };
            tx.objectStore = () => {
              if (!stores.has(name)) stores.set(name, new Map());
              const store = stores.get(name)!;
              return {
                put: (value: JsonRecord) =>
                  makeRequest(() => {
                    try {
                      store.set(String(value.operationId), value);
                      settleComplete();
                      return value.operationId;
                    } catch (error) {
                      settleAbort(error);
                      throw error;
                    }
                  }),
                getAll: () => makeRequest(() => Array.from(store.values())),
                delete: (key: string) =>
                  makeRequest(() => {
                    store.delete(key);
                    settleComplete();
                    return undefined;
                  })
              };
            };
            return tx;
          }
        };
        request.result = db;
        try {
          if (typeof request.onupgradeneeded === 'function') {
            (request.onupgradeneeded as (event: unknown) => void)({ target: request });
          }
        } catch (error) {
          request.error = error;
          if (typeof request.onerror === 'function') {
            (request.onerror as (event: unknown) => void)({ target: request });
          }
          return;
        }
        if (typeof request.onsuccess === 'function') {
          (request.onsuccess as (event: unknown) => void)({ target: request });
        }
      });
      return request;
    }
  };
}

function createMiniBackgroundHarness(
  options: {
    seed?: JsonRecord;
    failStart?: boolean;
    offscreenContexts?: JsonRecord[];
    offscreenActive?: JsonRecord | null;
  } = {}
) {
  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
  > = [];
  const store: JsonRecord = {
    sd_settings: {
      receiverUrl: 'http://127.0.0.1:47821',
      token: 'test-local-token',
      syncAudioWithDistill: true,
      smartFrameDedup: true,
      autoPromoteOnStop: true,
      dedupSensitivity: 'medium',
      autoIntervalSeconds: 3
    },
    ...(options.seed || {})
  };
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
    playbackRate: 1,
    captions: [],
    captionIntervals: [],
    captionsTruncated: false,
    captionCoverageSeconds: null,
    viewport: { width: 1280, height: 720 },
    dpr: 1,
    videoCount: 1,
    lessonHints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' }
  };
  const offscreenContexts: JsonRecord[] = [...(options.offscreenContexts || [])];
  const offscreenMessages: JsonRecord[] = [];
  const captureBodies: JsonRecord[] = [];
  const promoteBodies: JsonRecord[] = [];
  let offscreenActive: JsonRecord | null = options.offscreenActive || null;
  let captureCalls = 0;
  let promoteHandler: (body: JsonRecord) => unknown = () =>
    jsonResponse({ ok: true, task: { id: `task-${promoteBodies.length}`, title: 'web distill' } });
  let getMediaStreamIdCalls = 0;

  const handleContent = (message: JsonRecord): JsonRecord => {
    const type = String(message.type || '');
    if (type === 'SD_CONTENT_PING') return { ok: true };
    if (type === 'SD_CONTENT_PAGE_INFO') {
      return {
        ok: true,
        info: {
          ...page,
          ...(message.includeCaptions
            ? {
                captions: page.captions,
                captionsTruncated: page.captionsTruncated,
                captionCoverageSeconds: page.captionCoverageSeconds,
                captionIntervals: page.captionIntervals
              }
            : {})
        }
      };
    }
    if (type === 'SD_CONTENT_RATE_TIMELINE_START') return { ok: true };
    if (type === 'SD_CONTENT_RATE_TIMELINE_STOP') {
      const now = Date.now();
      return {
        ok: true,
        rateSegments: [
          {
            videoStart: 10,
            videoEnd: 25,
            wallStartMs: now - 5000,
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
        trackId: page.url,
        generation: 0,
        status: 'no_captions',
        captions: [],
        captionIntervals: [],
        captionsTruncated: false,
        captionCoverageSeconds: null
      };
    }
    return { ok: true };
  };

  const handleOffscreen = async (message: JsonRecord): Promise<JsonRecord> => {
    offscreenMessages.push(message);
    const type = String(message.type || '');
    if (type === 'SD_OFFSCREEN_PING') {
      return { ok: true, active: offscreenActive };
    }
    if (type === 'SD_OFFSCREEN_STATE') {
      return {
        ok: true,
        starting: null,
        active: offscreenActive,
        pendingUploads: 0,
        remainingBySessionId: null,
        pendingError: null,
        backgroundUploads: 0,
        backgroundUploadsBySessionId: null,
        lastCompleted: null
      };
    }
    if (type === 'SD_OFFSCREEN_START') {
      if (options.failStart) {
        return { ok: false, error: 'getUserMedia 失败：模拟拒绝' };
      }
      const meta = asRecord(message.meta);
      offscreenActive = {
        label: message.label,
        ownerId: message.ownerId,
        tabId: message.tabId,
        operationId: message.operationId,
        sessionId: meta.sessionId || null,
        autoTrack: message.autoTrack === true,
        recorderState: 'recording',
        trackReadyState: 'live',
        elapsedMs: 1000,
        bytesSoFar: 1000,
        monitor: { enabled: true, state: 'running' },
        playback: { state: 'running', restored: true, label: '本地回放已恢复' },
        uploading: false
      };
      return {
        ok: true,
        label: message.label,
        ownerId: message.ownerId,
        operationId: message.operationId,
        startedAt: new Date(Date.now() - 2000).toISOString(),
        mimeType: 'audio/webm;codecs=opus',
        monitor: {
          enabled: true,
          state: 'running',
          playback: { state: 'running', restored: true, label: '本地回放已恢复' }
        },
        track: { kind: 'audio', readyState: 'live' }
      };
    }
    if (type === 'SD_OFFSCREEN_PATCH_META') return { ok: true };
    if (type === 'SD_OFFSCREEN_ROTATE_LESSON') {
      const meta = asRecord(message.meta);
      const previous = offscreenActive || {};
      offscreenActive = {
        ...previous,
        label: meta.label,
        ownerId: message.ownerId,
        tabId: message.tabId,
        operationId: message.operationId,
        sessionId: meta.sessionId || null
      };
      return {
        ok: true,
        rotated: true,
        sessionId: previous.sessionId || null,
        previousOperationId: previous.operationId || null,
        nextOperationId: message.operationId,
        durationMs: 4000,
        anchor: '0:04',
        cardIds: ['audio-a1'],
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:04' }],
        allSegmentsOk: true,
        audioPending: false,
        backgroundUploads: 0,
        pendingUploads: 0,
        remainingBySessionId: null,
        pendingError: null
      };
    }
    if (type === 'SD_OFFSCREEN_STOP') {
      const previous = offscreenActive || {};
      offscreenActive = null;
      return {
        ok: true,
        label: previous.label || 'distill-audio-test',
        operationId: 'op-stop',
        sessionId: previous.sessionId || 'auto-1',
        localSessionId: 1,
        durationMs: 3000,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-b1', anchor: '0:03' }],
        pendingUploads: 0,
        pendingError: null,
        upload: { ok: true, transport: 'websocket', cardId: 'audio-b1', anchor: '0:03' },
        error: null
      };
    }
    if (type === 'SD_OFFSCREEN_ABORT') return { ok: true, aborted: 'starting' };
    return { ok: false, error: `unknown offscreen message ${type}` };
  };

  const fetchMock = vi.fn((input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith('/api/capture')) {
      captureCalls += 1;
      const body =
        init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
      captureBodies.push(body);
      return Promise.resolve(
        jsonResponse({ ok: true, cardId: `frame-${captureCalls}`, anchor: `0:${10 + captureCalls}` })
      );
    }
    if (url.endsWith('/api/tasks/promote')) {
      const body =
        init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
      promoteBodies.push(body);
      return Promise.resolve(promoteHandler(body));
    }
    return Promise.resolve(jsonResponse({ ok: true }));
  });

  const chromeMock = {
    runtime: {
      onMessage: {
        addListener: (fn: (typeof listeners)[number]) => {
          listeners.push(fn);
        }
      },
      onInstalled: { addListener: () => undefined },
      onStartup: { addListener: () => undefined },
      getContexts: async () => offscreenContexts,
      sendMessage: async (message: JsonRecord) =>
        message && message.target === 'offscreen' ? await handleOffscreen(message) : undefined
    },
    tabs: {
      get: async (id: number) => {
        if (id !== tab.id) throw new Error(`no tab ${id}`);
        return { ...tab };
      },
      query: async () => [{ ...tab }],
      update: async (_id: number, patch: JsonRecord) => {
        Object.assign(tab, patch);
        return { ...tab };
      },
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
    tabCapture: {
      getMediaStreamId: async () => {
        getMediaStreamIdCalls += 1;
        return 'stream-just-in-time';
      }
    },
    offscreen: {
      createDocument: async () => {
        if (offscreenContexts.length === 0) {
          offscreenContexts.push({ contextType: 'OFFSCREEN_DOCUMENT' });
        }
      },
      closeDocument: async () => {
        offscreenContexts.length = 0;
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

  return {
    store,
    offscreenMessages,
    captureBodies,
    promoteBodies,
    get getMediaStreamIdCalls() {
      return getMediaStreamIdCalls;
    },
    setPromoteHandler(handler: (body: JsonRecord) => unknown) {
      promoteHandler = handler;
    },
    setOffscreenActive(active: JsonRecord | null) {
      offscreenActive = active;
    },
    getOffscreenActive() {
      return offscreenActive;
    },
    switchToLessonB() {
      tab.url = 'https://www.bilibili.com/video/BV1?p=2';
      page.url = tab.url;
      page.lessonTitle = 'P2 反向传播';
      page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    },
    async load() {
      vi.resetModules();
      vi.stubGlobal('chrome', chromeMock);
      vi.stubGlobal('fetch', fetchMock);
      await import('../../extension/background.js');
      await Promise.resolve();
    },
    async moduleApi() {
      return (await import('../../extension/background.js')) as unknown as {
        autoTick: (expectedSessionId?: number | null) => Promise<unknown>;
      };
    },
    send(message: JsonRecord): Promise<JsonRecord> {
      return new Promise((resolve) => {
        const listener = listeners[0];
        if (!listener) {
          resolve({ ok: false, error: 'no background listener' });
          return;
        }
        listener(message, {}, (response: unknown) => resolve(asRecord(response)));
      });
    }
  };
}
