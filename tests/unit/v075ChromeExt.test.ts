import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  MAX_LESSON_TITLE_LENGTH,
  cleanTitle,
  extractLessonMeta,
  stripSiteSuffix
} from '../../extension/lib/lessonMeta.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  normalizePendingAudioSnapshot,
  pendingAudioDetailText,
  pendingAudioStateFromOffscreen,
  pendingAudioStateFromRetry,
  pendingAudioSummaryText
} from '../../extension/lib/pendingAudio.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  FRAME_PREVIEW_MAX,
  SENSITIVITY_THRESHOLDS,
  computeSignatureFromRgba,
  computeThumbSignature,
  frameDiffScore,
  isFrameChanged,
  normalizeSensitivity,
  seekJumped,
  shouldCaptureFrame,
  thumbnailSizeFor
} from '../../extension/lib/frameDiff.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  DEFAULT_DISTILL_SETTINGS,
  RECEIVER_ORIGIN_TOKEN_ERROR,
  clampAutoIntervalSeconds,
  loadSettings,
  normalizeDistillSettings,
  normalizeReceiverOrigin,
  saveSettings,
  validateReceiverUrl
} from '../../extension/lib/settings.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import { segmentMetaFor } from '../../extension/offscreen.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  SEALED_STATUS,
  buildSealedArchiveEntry,
  latestSealedSession,
  normalizeSealedSession,
  sealedArchiveStatusLabel,
  sealedPendingRecapSuffix,
  sealedPromoteButtonLabel,
  sealedRecapMeta,
  sealedUnreconciledNote,
  hasPromotableMaterial,
  selectSealedRecap,
  shouldShowSealedRecap,
  syncSealedArchive
} from '../../extension/lib/sealed.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import { isLikelyLessonPageUrl, normalizeLessonUrl } from '../../extension/lib/session.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM extension module exercised directly.
import {
  pendingAudioBackgroundForSession,
  pendingAudioRemainingForSession
} from '../../extension/lib/pendingAudio.js';
import { canonicalizeLessonUrl } from '../../src/shared/url';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

interface ManifestCommand {
  suggested_key?: { default?: string };
  description?: string;
}

interface ExtensionManifest {
  manifest_version: number;
  version: string;
  permissions: string[];
  host_permissions: string[];
  optional_permissions: string[];
  optional_host_permissions: string[];
  commands: Record<string, ManifestCommand>;
  content_scripts?: unknown;
}

describe('v0.7.5 Chrome 扩展 manifest 权限红线与 commands', () => {
  const manifestRaw = read('extension/manifest.json');
  const manifest = JSON.parse(manifestRaw) as ExtensionManifest;

  it('keeps MV3 permissions minimal with no tabs / <all_urls> / content_scripts', () => {
    expect(manifest.manifest_version).toBe(3);
    expect([...manifest.permissions].sort()).toEqual(
      ['activeTab', 'offscreen', 'scripting', 'storage', 'tabCapture'].sort()
    );
    expect([...manifest.host_permissions].sort()).toEqual(
      ['http://127.0.0.1/*', 'http://localhost/*'].sort()
    );
    expect(manifest.optional_permissions).toEqual(['cookies']);
    expect([...manifest.optional_host_permissions].sort()).toEqual(
      ['http://*/*', 'https://*/*'].sort()
    );
    expect(manifest.permissions).not.toContain('tabs');
    expect(manifest.permissions).not.toContain('cookies');
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifestRaw).not.toContain('<all_urls>');
    expect(manifestRaw).not.toMatch(/"tabs"/);
    expect(manifestRaw).not.toContain('desktopCapture');
    expect(manifestRaw).not.toContain('nativeMessaging');
    expect(manifestRaw).not.toContain('webRequest');
  });

  it('declares the 3 global shortcut commands with exact default keys and descriptions', () => {
    expect(Object.keys(manifest.commands).sort()).toEqual(
      ['capture-region', 'toggle-audio-record', 'toggle-auto-distill'].sort()
    );
    expect(manifest.commands['capture-region']).toEqual({
      suggested_key: { default: 'Alt+Shift+S' },
      description: '框选当前视频画面到 StudyDesk'
    });
    expect(manifest.commands['toggle-audio-record']).toEqual({
      suggested_key: { default: 'Alt+Shift+R' },
      description: '开始/停止录制当前标签页声音'
    });
    expect(manifest.commands['toggle-auto-distill']).toEqual({
      suggested_key: { default: 'Alt+Shift+D' },
      description: '开启/停止自动截屏蒸馏'
    });
    expect(manifest.version).toBe('0.7.11');
  });
});

describe('v0.7.6 导航保帧：同视频不重置、真换课自动封口并自动入待蒸馏', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const LESSON_A_URL = 'https://www.bilibili.com/video/BV1?p=1';
  const LESSON_B_URL = 'https://www.bilibili.com/video/BV1?p=2';

  function seedActiveSessionFrames(
    harness: BackgroundHarness,
    frames: number
  ): { frameIds: string[]; thumbs: JsonRecord[] } {
    const state = asRecord(harness.store.sd_auto_capture);
    const frameIds = Array.from({ length: frames }, (_, index) => `frame-a-${index + 1}`);
    const thumbs: JsonRecord[] = [
      {
        cardId: frameIds[frames - 1],
        t: 600,
        anchor: '10:00',
        thumbUrl: 'data:image/jpeg;base64,AAA',
        capturedAt: '2026-12-25T10:10:00.000Z',
        seq: frames
      },
      {
        cardId: frameIds[frames - 2],
        t: 540,
        anchor: '09:00',
        thumbUrl: 'data:image/jpeg;base64,AAB',
        capturedAt: '2026-12-25T10:09:00.000Z',
        seq: frames - 1
      }
    ];
    harness.store.sd_auto_capture = {
      ...state,
      capturedFrames: frames,
      cardIds: [...frameIds],
      recentThumbs: thumbs,
      lastCardId: frameIds[frames - 1],
      lastAnchor: '10:00'
    };
    return { frameIds, thumbs };
  }

  function switchHarnessToLessonB(harness: BackgroundHarness): void {
    harness.tab.url = LESSON_B_URL;
    harness.tab.title = '动手学深度学习v2_哔哩哔哩_bilibili';
    harness.page.url = LESSON_B_URL;
    harness.page.title = harness.tab.title;
    harness.page.rawTitle = harness.tab.title;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-1' }];
    harness.page.captionIntervals = [[100, 104]];
  }

  it('同视频仅改追踪参数 / p=1 / 时间戳 / 短链时绝不误判换课，真正下一P仍切课', async () => {
    const base = 'https://www.bilibili.com/video/BV1abc';
    for (const variant of [
      `${base}?p=1`,
      `${base}/?p=1&spm_id_from=333.1007&vd_source=shared&buvid=xyz&is_story_h5=false&plat_id=1&share_source=copy_web&t=93#reply`,
      `${base}?bvid=BV1abc&p=1&ts=123456`
    ]) {
      expect(normalizeLessonUrl(variant)).toBe(normalizeLessonUrl(base));
    }
    expect(normalizeLessonUrl(`${base}?p=2`)).not.toBe(normalizeLessonUrl(base));
    expect(normalizeLessonUrl('https://youtu.be/dQw4w9WgXcQ?t=42&si=abc')).toBe(
      normalizeLessonUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=share')
    );
    expect(
      normalizeLessonUrl('https://www.icourse163.org/learn/ZJU-1?tid=9#/learn/content?id=1&cid=1')
    ).not.toBe(
      normalizeLessonUrl('https://www.icourse163.org/learn/ZJU-1?tid=9#/learn/content?id=1&cid=2')
    );

    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 12);
    harness.tab.url =
      'https://www.bilibili.com/video/BV1/?p=1&vd_source=shared&buvid=xyz&is_story_h5=false&t=777#reply';
    harness.tab.title = '动手学深度学习v2_哔哩哔哩_bilibili';
    harness.page.url = harness.tab.url;
    harness.page.title = harness.tab.title;
    harness.page.rawTitle = harness.tab.title;
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await sleep(30);
    expect(asRecord(harness.store.sd_auto_capture).sessionId).toBe(1);
    expect(
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
    ).toBe(false);
    await harness.autoTick(1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(1);
    expect(Number(state.capturedFrames)).toBe(13);
    expect(state.completedSessions).toEqual([]);
    expect(state.recentThumbs).toEqual(thumbs);
    expect(state.cardIds).toEqual([...frameIds, 'frame-2']);
    expect(
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
    ).toBe(false);
    expect(harness.promoteBodies).toHaveLength(0);
  });

  it('十几分钟后切到下一P：旧课自动封口并自动 promote，缩略图与帧数保留且不混入 B', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-nav-next-p',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const lessonATitle = asRecord(started.state).title;
    await sleep(1250);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 12);
    harness.offscreen.rotateCardIds = ['audio-a1', 'audio-a2'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' },
      { segmentIndex: 1, ok: true, cardId: 'audio-a2', anchor: '0:20' }
    ];
    switchHarnessToLessonB(harness);
    await harness.autoTick(1);
    await waitUntil(() => harness.promoteBodies.length === 1);
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return Array.isArray(current.completedSessions) && current.completedSessions.length === 0;
    });

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(2);
    expect(Number(state.capturedFrames)).toBe(1);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.courseUrl).toBe('https://www.bilibili.com/video/BV1');
    expect(body.cardIds).toEqual([...frameIds, 'audio-a1', 'audio-a2']);
    expect(body.audioCardIds).toEqual(['audio-a1', 'audio-a2']);
    expect(asRecord(body.autoCapture)).toMatchObject({ capturedFrames: 12, withAudio: true });
    expect(body.cardIds).not.toContain('frame-2');

    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed).toMatchObject({
      sessionId: 1,
      title: lessonATitle,
      capturedFrames: 12,
      archiveStatus: 'promoted',
      archiveTaskId: 'task-1'
    });
    expect(sealed.recentThumbs).toEqual(thumbs);
    expect(sealed.cardIds).toEqual([...frameIds, 'audio-a1', 'audio-a2']);
    expect(latestSealedSession(state)?.sessionId).toBe(1);
    expect(shouldShowSealedRecap(state, sealed)).toBe(true);
    expect(sealedArchiveStatusLabel(sealed)).toBe('已入待蒸馏');
    expect(sealedRecapMeta(sealed)).toContain('已抓 12 帧');
  });

  it('A 的旋转录音未结清时先保留待归档，audio settled 后自动补交且绝不混入 B', async () => {
    const harness = await createBackgroundHarness({ backgroundUploads: 1 });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-nav-audio-pending',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 14);
    harness.offscreen.rotateCardIds = ['audio-a1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }
    ];
    switchHarnessToLessonB(harness);
    await harness.autoTick(1);
    await sleep(40);

    expect(harness.promoteBodies).toHaveLength(0);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(2);
    const pendingA = asRecord((state.completedSessions as unknown[])[0]);
    expect(pendingA).toMatchObject({ sessionId: 1, audioPending: true, capturedFrames: 14 });
    expect(pendingA.cardIds).toEqual([...frameIds, 'audio-a1']);
    const pendingSealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(pendingSealed.archiveStatus).toBe('pending');
    expect(pendingSealed.recentThumbs).toEqual(thumbs);
    expect(sealedArchiveStatusLabel(pendingSealed)).toContain('等待素材结清');

    harness.offscreen.backgroundUploads = 0;
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: true,
        sessionId: 'auto-1',
        operationId: 'op-a-nav-settled',
        durationMs: 9000,
        anchor: '0:09',
        allSegmentsOk: true,
        pendingForSession: 0,
        pendingUploads: 0,
        pendingError: null,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a-late', anchor: '0:09' }]
      },
      pendingUploads: 0,
      pendingError: null,
      backgroundUploads: 0
    });
    await waitUntil(() => harness.promoteBodies.length === 1);
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return Array.isArray(current.completedSessions) && current.completedSessions.length === 0;
    });

    const afterState = asRecord(harness.store.sd_auto_capture);
    expect(afterState.sessionId).toBe(2);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual([...frameIds, 'audio-a1', 'audio-a-late']);
    expect(body.audioCardIds).toEqual(['audio-a1', 'audio-a-late']);
    expect(body.cardIds).not.toContain('frame-2');
    expect(asRecord(body.autoCapture)).toMatchObject({ capturedFrames: 14, withAudio: true });
    const sealed = asRecord((afterState.sealedSessions as unknown[])[0]);
    expect(sealed).toMatchObject({
      archiveStatus: 'promoted',
      archiveTaskId: 'task-1',
      capturedFrames: 14
    });
    expect(sealed.recentThumbs).toEqual(thumbs);
    expect(sealed.cardIds).toEqual([...frameIds, 'audio-a1', 'audio-a-late']);
    expect(afterState.sessionId).toBe(2);
    expect(afterState.cardIds).toContain('frame-2');
  });

  it('A 的在途帧未结清时阻断过早 promote，帧结算后自动补交并包含晚到 cardId', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 10);

    let pendingCaptures = 0;
    let resolveCapture: ((value: unknown) => void) | null = null;
    const baseImpl = harness.fetchMock.getMockImplementation();
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        pendingCaptures += 1;
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      return baseImpl!(input, init);
    });

    const tickPromise = harness.autoTick(1);
    await waitUntil(() => pendingCaptures === 1);
    switchHarnessToLessonB(harness);
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return (
        current.sessionId === 2 &&
        Array.isArray(current.completedSessions) &&
        current.completedSessions.length === 1
      );
    });
    await sleep(40);

    expect(harness.promoteBodies).toHaveLength(0);
    let state = asRecord(harness.store.sd_auto_capture);
    const staged = asRecord((state.completedSessions as unknown[])[0]);
    expect(staged.pendingFrameUploads).toBe(1);
    const stagedSealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(stagedSealed.archiveStatus).toBe('pending');
    expect(stagedSealed.capturedFrames).toBe(10);
    expect(stagedSealed.recentThumbs).toEqual(thumbs);

    resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-a-late', anchor: '0:55' }));
    await tickPromise;
    await waitUntil(() => harness.promoteBodies.length === 1);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual([...frameIds, 'frame-a-late']);
    expect(body.cardIds).not.toContain('frame-2');
    state = asRecord(harness.store.sd_auto_capture);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.archiveStatus).toBe('promoted');
    expect(sealed.capturedFrames).toBe(11);
    expect(sealed.cardIds).toEqual([...frameIds, 'frame-a-late']);
    expect(sealed.recentThumbs).toEqual(thumbs);
  });

  it('旋转响应返回前 A 的音频已 settle 时，不把旧 audioPending 写回并立即自动补交', async () => {
    const harness = await createBackgroundHarness({ backgroundUploads: 1 });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-settle-during-rotate',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    const { frameIds } = seedActiveSessionFrames(harness, 12);
    harness.offscreen.rotateCardIds = ['audio-a1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }
    ];
    switchHarnessToLessonB(harness);
    const rotateGate = harness.deferNextRotate();
    const tickPromise = harness.autoTick(1);
    await waitUntil(() =>
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
    );
    expect(rotateGate.isPending()).toBe(true);

    harness.offscreen.backgroundUploads = 0;
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: true,
        sessionId: 'auto-1',
        operationId: 'op-a-during-rotate',
        durationMs: 6000,
        anchor: '0:06',
        allSegmentsOk: true,
        pendingForSession: 0,
        pendingUploads: 0,
        pendingError: null,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a-early', anchor: '0:06' }]
      },
      pendingUploads: 0,
      pendingError: null,
      backgroundUploads: 0
    });
    // Simulate the stale rotate response still advertising A's upload pending.
    harness.offscreen.backgroundUploads = 1;
    rotateGate.release();
    await tickPromise;
    await waitUntil(() => harness.promoteBodies.length === 1);

    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.audioCardIds).toEqual(['audio-a-early', 'audio-a1']);
    expect(body.cardIds).toEqual([...frameIds, 'audio-a-early', 'audio-a1']);
    const state = asRecord(harness.store.sd_auto_capture);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.archiveStatus).toBe('promoted');
    expect(sealed.audioPending).toBe(false);
  });

  it('跳到非视频首页时旧课封口并自动 promote，停止新采集且不吞旧帧', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 12);
    const capturesBefore = harness.captureCalls;
    harness.tab.url = 'https://www.bilibili.com/';
    harness.tab.title = '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili';
    harness.page.url = harness.tab.url;
    harness.page.title = harness.tab.title;
    harness.page.rawTitle = harness.tab.title;
    harness.page.lessonTitle = '首页';
    await harness.autoTick(1);
    await waitUntil(() => harness.promoteBodies.length === 1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    expect(state.sessionId).toBe(1);
    expect(state.url).toBe(LESSON_A_URL);
    expect(harness.captureCalls).toBe(capturesBefore);
    expect(
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
    ).toBe(false);
    await harness.autoTick(1);
    expect(harness.captureCalls).toBe(capturesBefore);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.courseUrl).toBe('https://www.bilibili.com/video/BV1');
    expect(body.cardIds).toEqual(frameIds);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed).toMatchObject({
      sessionId: 1,
      capturedFrames: 12,
      archiveStatus: 'promoted',
      archiveTaskId: 'task-1'
    });
    expect(sealed.recentThumbs).toEqual(thumbs);
  });

  it('跳到 chrome:// 等非视频协议页时自动封口当前会话并自动 promote', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 9);
    harness.tab.url = 'chrome://extensions/';
    harness.tab.title = 'Extensions';
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return current.active === false && harness.promoteBodies.length === 1;
    });

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual(frameIds);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed).toMatchObject({
      sessionId: 1,
      capturedFrames: 9,
      archiveStatus: 'promoted',
      archiveTaskId: 'task-1'
    });
    expect(sealed.recentThumbs).toEqual(thumbs);
  });

  it('promote 离线时保留已封口会话与缩略图，重连后一键补交且不混入当前 B', async () => {
    const harness = await createBackgroundHarness({ promoteOffline: true });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 11);
    switchHarnessToLessonB(harness);
    await harness.autoTick(1);
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      const sealed = Array.isArray(current.sealedSessions)
        ? asRecord((current.sealedSessions as unknown[])[0])
        : {};
      return sealed.archiveStatus === 'failed';
    });

    let state = asRecord(harness.store.sd_auto_capture);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(state.sessionId).toBe(2);
    const failedA = asRecord((state.completedSessions as unknown[])[0]);
    expect(failedA.sessionId).toBe(1);
    expect(failedA.cardIds).toEqual(frameIds);
    const failedSeal = asRecord((state.sealedSessions as unknown[])[0]);
    expect(failedSeal.archiveStatus).toBe('failed');
    expect(String(failedSeal.archiveError)).toContain('无法连接');
    expect(failedSeal.recentThumbs).toEqual(thumbs);
    expect(failedSeal.capturedFrames).toBe(11);
    expect(sealedArchiveStatusLabel(failedSeal)).toContain('入池失败');
    expect(sealedPromoteButtonLabel(failedSeal)).toBe('重试入池');
    expect(shouldShowSealedRecap(state, failedSeal)).toBe(true);

    harness.setPromoteOffline(false);
    const retried = await harness.send({ type: 'SD_BG_AUTO_PROMOTE', scope: 'sealed' });
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(2);
    const body = harness.promoteBodies[1]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual(frameIds);
    expect(body.cardIds).not.toContain('frame-2');

    state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(true);
    expect(state.sessionId).toBe(2);
    expect(state.completedSessions).toEqual([]);
    const promoted = asRecord((state.sealedSessions as unknown[])[0]);
    expect(promoted).toMatchObject({ archiveStatus: 'promoted', archiveTaskId: 'task-2' });
    expect(promoted.recentThumbs).toEqual(thumbs);
  });

  it('标签关闭时封口当前会话并自动 promote，stop 结果中的音频 cardId 一并保留', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-close-tab',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    const { frameIds, thumbs } = seedActiveSessionFrames(harness, 12);
    harness.offscreen.stopResult = defaultStopResult({
      sessionId: 'auto-1',
      operationId: 'op-close-a',
      durationMs: 7000,
      segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-close-a', anchor: '0:07' }],
      upload: { ok: true, transport: 'websocket', cardId: 'audio-close-a', anchor: '0:07' }
    });
    harness.emitTabRemoved(7);
    await waitUntil(() => harness.promoteBodies.length === 1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual([...frameIds, 'audio-close-a']);
    expect(body.audioCardIds).toEqual(['audio-close-a']);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed).toMatchObject({
      sessionId: 1,
      capturedFrames: 12,
      archiveStatus: 'promoted',
      archiveTaskId: 'task-1'
    });
    expect(sealed.recentThumbs).toEqual(thumbs);
  });

  it('Service Worker 重启后清理失效 pendingFrameUploads 并自动补交已封口会话', async () => {
    const snapshot = {
      sessionId: 1,
      url: LESSON_A_URL,
      lessonUrl: LESSON_A_URL,
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: 10,
      cardIds: Array.from({ length: 10 }, (_, index) => `frame-r-${index + 1}`),
      recentThumbs: [
        {
          cardId: 'frame-r-10',
          t: 600,
          anchor: '10:00',
          thumbUrl: 'data:image/jpeg;base64,AAA',
          capturedAt: '2026-12-25T10:10:00.000Z',
          seq: 10
        }
      ],
      pendingFrameUploads: 1,
      pendingFrameCount: 1,
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: '2026-12-25T10:10:00.000Z'
    };
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: {
          ...makeCompletedAutoState({
            sessionId: 1,
            url: LESSON_A_URL,
            lessonUrl: LESSON_A_URL,
            capturedFrames: 10,
            cardIds: snapshot.cardIds,
            pendingFrameUploads: 1,
            pendingFrameCount: 1,
            recentThumbs: snapshot.recentThumbs,
            withAudio: false,
            audioPending: false,
            audioCardIds: [],
            audioCardId: null,
            audio: null,
            autoPromote: true,
            completedSessions: [snapshot],
            stoppedAt: snapshot.stoppedAt
          })
        }
      }
    });
    await waitUntil(() => harness.promoteBodies.length === 1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.pendingFrameCount).toBe(0);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 1);
    expect(harness.promoteBodies[0]!.cardIds).toEqual(snapshot.cardIds);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.archiveStatus).toBe('promoted');
    expect(sealed.recentThumbs).toEqual(snapshot.recentThumbs);
  });

  it('多会话 promote 部分失败时只清理成功会话，失败会话的 cardIds 绝不丢失', async () => {
    const lessonA = {
      sessionId: 1,
      url: LESSON_A_URL,
      lessonUrl: LESSON_A_URL,
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: 10,
      cardIds: Array.from({ length: 10 }, (_, index) => `frame-a-${index + 1}`),
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: '2026-12-25T10:10:00.000Z'
    };
    const harness = await createBackgroundHarness();
    await sleep(30);
    harness.store.sd_auto_capture = makeCompletedAutoState({
      active: true,
      intervalSeconds: 120,
      sessionId: 2,
      url: LESSON_B_URL,
      lessonUrl: LESSON_B_URL,
      title: 'P2 反向传播 · 动手学深度学习v2',
      capturedFrames: 1,
      cardIds: ['frame-b'],
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      audioCardId: null,
      audio: null,
      completedSessions: [lessonA],
      stoppedAt: null,
      autoPromote: true
    });
    const baseImpl = harness.fetchMock.getMockImplementation();
    let promoteAttempt = 0;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/tasks/promote')) {
        promoteAttempt += 1;
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        harness.promoteBodies.push(body);
        if (promoteAttempt === 2) {
          return Promise.resolve(jsonResponse({ ok: false, error: 'promote B failed' }, 500));
        }
        return Promise.resolve(
          jsonResponse({ ok: true, task: { id: `task-p-${promoteAttempt}`, title: 'web' } })
        );
      }
      return baseImpl!(input, init);
    });

    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    expect(harness.promoteBodies).toHaveLength(2);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 1);
    expectSessionLocal(harness.promoteBodies[1]!.sessionId, 2);
    const afterPartial = asRecord(harness.store.sd_auto_capture);
    expect(afterPartial.completedSessions).toEqual([]);
    expect(afterPartial.cardIds).toEqual(['frame-b']);
    expect(afterPartial.promotedAt).toBeNull();
    const sealedA = asRecord((afterPartial.sealedSessions as unknown[])[0]);
    expect(sealedA.archiveStatus).toBe('promoted');

    promoteAttempt = 10;
    const retried = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(3);
    expectSessionLocal(harness.promoteBodies[2]!.sessionId, 2);
    expect(harness.promoteBodies[2]!.cardIds).toEqual(['frame-b']);
    const finalState = asRecord(harness.store.sd_auto_capture);
    expect(finalState.promotedAt).toBeTruthy();
    expect(finalState.cardIds).toEqual(['frame-b']);
  });
});

describe('v0.7.6 sealed archive Popup helpers 与 DOM wiring', () => {
  it('renders the compact previous-lesson recap, thumbs, status and retry action', () => {
    const popupHtml = read('extension/popup.html');
    const popupCss = read('extension/popup.css');
    const popupSrc = read('extension/popup.js');
    const sealedSrc = read('extension/lib/sealed.js');
    for (const id of [
      'sealedStrip',
      'sealedTitle',
      'sealedStatus',
      'sealedMeta',
      'sealedThumbs',
      'sealedPromoteBtn'
    ]) {
      expect(popupHtml, `missing #${id}`).toContain(`id="${id}"`);
    }
    for (const needle of [
      'renderSealed',
      '上一节',
      '已自动封口',
      "scope: 'sealed'",
      'sealedPromoteBtn',
      'sealedThumbs',
      '已入待蒸馏'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    for (const needle of ['已入待蒸馏', '重试入池', '入池失败']) {
      expect(sealedSrc, `sealed.js missing ${needle}`).toContain(needle);
    }
    expect(popupCss).toContain('.sealed-strip');
    expect(popupCss).toContain('.sealed-thumb');
    expect(popupCss).toContain('.sealed-retry-btn');
  });

  it('keeps recap visibility/status helper behavior aligned with the Popup rules', () => {
    const entry = buildSealedArchiveEntry(
      {
        sessionId: 3,
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1 卷积神经网络',
        capturedFrames: 12,
        skippedDuplicates: 2,
        cardIds: ['frame-1', 'frame-2', 'audio-1'],
        audioCardIds: ['audio-1'],
        audioCardId: 'audio-1',
        withAudio: true,
        audioDurationMs: 125000,
        recentThumbs: [
          {
            cardId: 'frame-2',
            t: 20,
            anchor: '0:20',
            thumbUrl: 'data:image/jpeg;base64,AAA',
            capturedAt: '2026-12-25T10:10:00.000Z',
            seq: 2
          }
        ],
        stoppedAt: '2026-12-25T10:10:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.PROMOTED, archiveTaskId: 'task-9' }
    );
    expect(entry).not.toBeNull();
    expect(entry!.archiveStatus).toBe('promoted');
    expect(entry!.recentThumbs).toHaveLength(1);
    expect(sealedArchiveStatusLabel(entry)).toBe('已入待蒸馏');
    expect(sealedPromoteButtonLabel(entry)).toBe('已入待蒸馏');
    expect(sealedRecapMeta(entry)).toBe('已抓 12 帧 · 跳过 2 静帧 · 录音 02:05');

    const now = Date.parse('2026-12-26T10:00:00.000Z');
    const justSwitched = { active: true, capturedFrames: 0, sealedSessions: [entry] };
    expect(shouldShowSealedRecap(justSwitched, entry, now)).toBe(true);
    const movedOn = { active: true, capturedFrames: 5, sealedSessions: [entry] };
    expect(shouldShowSealedRecap(movedOn, entry, now)).toBe(false);

    const failed = { ...entry, archiveStatus: 'failed', archiveError: 'StudyDesk offline' };
    expect(sealedArchiveStatusLabel(failed)).toContain('入池失败');
    expect(sealedPromoteButtonLabel(failed)).toBe('重试入池');
    expect(shouldShowSealedRecap(movedOn, failed, now)).toBe(true);
    expect(
      shouldShowSealedRecap(
        { active: true, capturedFrames: 0 },
        { ...entry, cardIds: [], capturedFrames: 0 }
      )
    ).toBe(false);
  });
});

describe('v0.7.5 Astra R7 P0-6/P1-3 并发边界闭合（background 消息级）', () => {
  afterEach(() => {
    if (vi.isFakeTimers()) vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function waitForCondition(predicate: () => boolean, attempts = 400, stepMs = 5): Promise<void> {
    return (async () => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (predicate()) return;
        await sleep(stepMs);
      }
      throw new Error('condition timeout');
    })();
  }

  async function waitForFakeTimers(predicate: () => boolean, attempts = 200): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (predicate()) return;
      await vi.advanceTimersByTimeAsync(1);
    }
    throw new Error('fake-timer condition timeout');
  }

  function historyOf(state: JsonRecord): JsonRecord[] {
    return (Array.isArray(state.completedSessions) ? state.completedSessions : []).map(asRecord);
  }

  function stringListOf(value: unknown): string[] {
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  }

  it.each(['tick', 'tabs.onUpdated'] as const)(
    'P0-6 hanging A-frame upload never blocks A→B rotation (%s) and late A frame merges into A history',
    async (trigger) => {
      const harness = await createBackgroundHarness();
      const started = await harness.send({
        type: 'SD_BG_AUTO_START',
        tabId: 7,
        streamId: `stream-r7-hang-${trigger}`,
        intervalSeconds: 3,
        withAudio: true,
        autoPromote: false
      });
      expect(started.ok).toBe(true);
      const sessionA = Number(asRecord(started.state).sessionId);
      expect(sessionA).toBe(1);
      expect(Number(asRecord(started.state).capturedFrames)).toBe(1);
      await sleep(1250);

      // A 的截图上传刻意挂起（Deferred 未 resolve）。
      let pendingCaptures = 0;
      let resolveCapture: ((value: unknown) => void) | null = null;
      const capturePromise = new Promise((resolve) => {
        resolveCapture = resolve;
      });
      harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
        if (String(input).endsWith('/api/capture')) {
          pendingCaptures += 1;
          return capturePromise;
        }
        if (String(input).endsWith('/api/tasks/promote')) {
          if (init && typeof init.body === 'string') {
            harness.promoteBodies.push(JSON.parse(init.body) as JsonRecord);
          }
          return Promise.resolve(jsonResponse({ ok: true, task: { id: 'task-r7' } }));
        }
        return Promise.resolve(jsonResponse({ ok: true }));
      });

      const tickPromise = harness.autoTick(sessionA);
      for (let attempt = 0; attempt < 400 && pendingCaptures === 0; attempt += 1) {
        await sleep(5);
      }
      expect(pendingCaptures).toBe(1);

      // 在 A 的截图请求仍挂起时，标签页已切到自动播放的 B 课。
      harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
      harness.tab.title = '动手学深度学习v2_哔哩哔哩_bilibili';
      harness.page.url = harness.tab.url;
      harness.page.lessonTitle = 'P2 反向传播';
      harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
      harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-r7' }];
      harness.page.captionIntervals = [[100, 104]];
      harness.offscreen.rotateCardIds = ['audio-a-r7'];
      harness.offscreen.rotateSegments = [
        { segmentIndex: 0, ok: true, cardId: 'audio-a-r7', anchor: '0:11' }
      ];

      if (trigger === 'tick') {
        // 帧上传锁被占用时，新 tick 仍必须独立检测切课并立即旋转。
        await harness.autoTick(sessionA);
      } else {
        harness.emitTabUpdated(7, { url: harness.tab.url }, { ...harness.tab });
        await waitForCondition(
          () => Number(asRecord(harness.store.sd_auto_capture).sessionId) === 2
        );
      }

      // A 截图仍未有结果，但旋转已发出并切到 B。
      expect(pendingCaptures).toBe(1);
      expect(resolveCapture).not.toBeNull();
      expect(
        harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
      ).toBe(true);
      expectSessionLocal(harness.offscreen.recording?.sessionId, 2);
      const switched = asRecord(harness.store.sd_auto_capture);
      expect(switched.sessionId).toBe(2);
      expect(switched.lessonUrl).toBe('https://www.bilibili.com/video/BV1?p=2');
      expect(stringListOf(switched.cardIds)).not.toContain('frame-a-r7');

      // 稍后 A 截图 resolve：cardId 必须补并进 A 课历史，绝不混入 B 课。
      resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-a-r7', anchor: '0:11' }));
      await tickPromise;
      const finalState = asRecord(harness.store.sd_auto_capture);
      expect(finalState.sessionId).toBe(2);
      expect(finalState.lessonUrl).toBe('https://www.bilibili.com/video/BV1?p=2');
      expect(stringListOf(finalState.cardIds)).not.toContain('frame-a-r7');
      const history = historyOf(finalState);
      expect(history).toHaveLength(1);
      const sealedA = history[0]!;
      expect(sealedA.sessionId).toBe(1);
      expect(sealedA.audioCardIds).toEqual(['audio-a-r7']);
      expect(sealedA.cardIds).toEqual(['frame-1', 'audio-a-r7', 'frame-a-r7']);
      expect(sealedA.capturedFrames).toBe(2);
      expect(sealedA.pendingFrameUploads).toBe(0);
      expect(sealedA.pendingFrameCount).toBe(0);

      // Clear this run's interval + audio session before the next test.
      await harness.send({ type: 'SD_BG_AUTO_STOP' });
    }
  );

  it('P0-6 A→B→C keeps A late audioCardId when it settles during a delayed B→C rotate', async () => {
    const harness = await createBackgroundHarness({ backgroundUploads: 1 });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-r7-abc-success',
      intervalSeconds: 3,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    await sleep(1250);

    // A→B：A 的录音仍在上传（audioPending=true），B 开始录制。
    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.offscreen.rotateCardIds = ['audio-a1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }
    ];
    await harness.autoTick(1);

    const afterAB = asRecord(harness.store.sd_auto_capture);
    expect(afterAB.sessionId).toBe(2);
    expect(historyOf(afterAB)[0]!.audioPending).toBe(true);

    // B→C：刻意挂起 rotate 响应。
    harness.offscreen.backgroundUploads = 0;
    harness.offscreen.rotateCardIds = ['audio-b1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-b1', anchor: '0:20' }
    ];
    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=3';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P3 优化器';
    harness.page.lessonHints = { partTitle: '优化器', collectionTitle: '动手学深度学习v2' };

    const rotateGate = harness.deferNextRotate();
    const switchPromise = harness.autoTick(2);
    await waitForCondition(() =>
      harness.offscreenMessages.some(
        (message) =>
          message.type === 'SD_OFFSCREEN_ROTATE_LESSON' &&
          sessionLocalOf(asRecord(message.meta).sessionId) === 3
      )
    );
    expect(rotateGate.isPending()).toBe(true);
    expect(asRecord(harness.store.sd_auto_capture).sessionId).toBe(2);

    // B→C 等待期间，A 的延迟音频结果先 settle 写入 history。
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: true,
        sessionId: 'auto-1',
        operationId: 'op-a-delayed-r7',
        durationMs: 5100,
        anchor: '0:05',
        allSegmentsOk: true,
        pendingUploads: 0,
        pendingError: null,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a-r7-late', anchor: '0:05' }]
      },
      pendingUploads: 0,
      pendingError: null,
      backgroundUploads: 0
    });
    const duringBC = asRecord(harness.store.sd_auto_capture);
    expect(duringBC.sessionId).toBe(2);
    const settledA = historyOf(duringBC)[0]!;
    expect(settledA.audioCardIds).toEqual(['audio-a1', 'audio-a-r7-late']);
    expect(settledA.audioPending).toBe(false);

    // 放行 B→C：不得用旧快照覆盖刚落盘的 A 结果。
    rotateGate.release();
    await switchPromise;

    const finalState = asRecord(harness.store.sd_auto_capture);
    expect(finalState.sessionId).toBe(3);
    const history = historyOf(finalState);
    expect(history.map((session) => session.sessionId)).toEqual([1, 2]);
    const finalA = history[0]!;
    expect(finalA.audioCardIds).toEqual(['audio-a1', 'audio-a-r7-late']);
    expect(finalA.audioCardId).toBe('audio-a1');
    expect(finalA.cardIds).toEqual(['frame-1', 'audio-a1', 'audio-a-r7-late']);
    expect(finalA.audioPending).toBe(false);
    expect(finalA.audioDurationMs).toBe(5100);
    const sealedB = history[1]!;
    expect(sealedB.sessionId).toBe(2);
    expect(sealedB.audioCardIds).toEqual(['audio-b1']);
    expect(sealedB.cardIds).toEqual(['frame-2', 'audio-b1']);

    await harness.send({ type: 'SD_BG_AUTO_STOP' });
  });

  it('P0-6 A→B→C keeps A audioError/audioPending when A fails during a delayed B→C rotate', async () => {
    const harness = await createBackgroundHarness({ backgroundUploads: 1 });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-r7-abc-failure',
      intervalSeconds: 3,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    await sleep(1250);

    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.offscreen.rotateCardIds = ['audio-a1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }
    ];
    await harness.autoTick(1);

    harness.offscreen.backgroundUploads = 0;
    harness.offscreen.rotateCardIds = ['audio-b1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-b1', anchor: '0:20' }
    ];
    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=3';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P3 优化器';
    harness.page.lessonHints = { partTitle: '优化器', collectionTitle: '动手学深度学习v2' };

    const rotateGate = harness.deferNextRotate();
    const switchPromise = harness.autoTick(2);
    await waitForCondition(() =>
      harness.offscreenMessages.some(
        (message) =>
          message.type === 'SD_OFFSCREEN_ROTATE_LESSON' &&
          sessionLocalOf(asRecord(message.meta).sessionId) === 3
      )
    );
    expect(rotateGate.isPending()).toBe(true);

    // B→C 等待期间，A 的延迟上传以失败结算。
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: false,
        sessionId: 'auto-1',
        operationId: 'op-a-failed-r7',
        durationMs: 5000,
        anchor: null,
        allSegmentsOk: false,
        pendingForSession: 1,
        pendingUploads: 1,
        pendingError: 'A 慢上传失败',
        segments: [{ segmentIndex: 0, ok: false, error: 'A 慢上传失败' }]
      },
      pendingUploads: 1,
      pendingError: 'A 慢上传失败',
      backgroundUploads: 0
    });
    const duringBC = asRecord(harness.store.sd_auto_capture);
    const failedA = historyOf(duringBC)[0]!;
    expect(failedA.audioPending).toBe(true);
    expect(failedA.audioError).toBe('A 慢上传失败');

    rotateGate.release();
    await switchPromise;

    const finalState = asRecord(harness.store.sd_auto_capture);
    expect(finalState.sessionId).toBe(3);
    const history = historyOf(finalState);
    expect(history.map((session) => session.sessionId)).toEqual([1, 2]);
    const finalA = history[0]!;
    expect(finalA.audioPending).toBe(true);
    expect(finalA.audioError).toBe('A 慢上传失败');
    expect(finalA.audioCardIds).toEqual(['audio-a1']);
    expect(finalA.cardIds).toEqual(['frame-1', 'audio-a1']);
    const sealedB = history[1]!;
    expect(sealedB.sessionId).toBe(2);
    expect(sealedB.audioPending).toBe(false);

    await harness.send({ type: 'SD_BG_AUTO_STOP' });
  });

  it.each(['frame-first', 'audio-first'] as const)(
    'P1-3 7th-second frame + audio concurrent settle keeps both IDs and pending=0 (%s)',
    async (order) => {
      vi.useFakeTimers();
      const harness = await createBackgroundHarness();
      const startPromise = harness.send({
        type: 'SD_BG_AUTO_START',
        tabId: 7,
        streamId: `stream-r7-concurrent-${order}`,
        intervalSeconds: 3,
        withAudio: true,
        autoPromote: false
      });
      await vi.advanceTimersByTimeAsync(1000);
      const started = await startPromise;
      expect(started.ok).toBe(true);
      const sessionId = Number(asRecord(started.state).sessionId);
      expect(sessionId).toBe(1);
      expect(Number(asRecord(started.state).capturedFrames)).toBe(1);

      let pendingCaptures = 0;
      let resolveCapture: ((value: unknown) => void) | null = null;
      const capturePromise = new Promise((resolve) => {
        resolveCapture = resolve;
      });
      harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
        if (String(input).endsWith('/api/capture')) {
          pendingCaptures += 1;
          return capturePromise;
        }
        if (String(input).endsWith('/api/tasks/promote')) {
          if (init && typeof init.body === 'string') {
            harness.promoteBodies.push(JSON.parse(init.body) as JsonRecord);
          }
          return Promise.resolve(jsonResponse({ ok: true, task: { id: `task-r7-${order}` } }));
        }
        return Promise.resolve(jsonResponse({ ok: true }));
      });

      const tickPromise = harness.autoTick(sessionId);
      for (let attempt = 0; attempt < 60 && pendingCaptures === 0; attempt += 1) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(pendingCaptures).toBe(1);
      expect(resolveCapture).not.toBeNull();

      // 第 7 秒：6s stop drain 已超时，音频停止与迟到的帧上传同时在途。
      harness.offscreen.stopResult = defaultStopResult({
        sessionId: 'auto-1',
        operationId: 'op-audio-r7',
        durationMs: 7000,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-r7', anchor: '0:07' }],
        upload: { ok: true, transport: 'websocket', cardId: 'audio-r7', anchor: '0:07' }
      });
      const stopGate = harness.deferNextStop();
      const stopPromise = harness.send({ type: 'SD_BG_AUTO_STOP' });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(6000);
      await waitForFakeTimers(() =>
        harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_STOP')
      );
      const afterDrain = asRecord(harness.store.sd_auto_capture);
      expect(afterDrain.active).toBe(false);
      expect(afterDrain.pendingFrameUploads).toBe(1);
      expect(afterDrain.pendingFrameCount).toBe(1);
      expect(afterDrain.capturedFrames).toBe(1);

      if (order === 'frame-first') {
        // 帧先写：帧结算落盘后音频停止才 resolve。
        resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-r7', anchor: '0:07' }));
        await waitForFakeTimers(
          () => asRecord(harness.store.sd_auto_capture).pendingFrameUploads === 0
        );
        const afterFrame = asRecord(harness.store.sd_auto_capture);
        expect(afterFrame.cardIds).toEqual(['frame-1', 'frame-r7']);
        expect(afterFrame.audioCardIds).toEqual([]);
        stopGate.release();
        await vi.advanceTimersByTimeAsync(0);
        await tickPromise;
        await stopPromise;
      } else {
        // 音频先写：音频停止先 resolve 并落盘，帧上传仍挂起。
        stopGate.release();
        await vi.advanceTimersByTimeAsync(0);
        await waitForFakeTimers(() =>
          stringListOf(asRecord(harness.store.sd_auto_capture).audioCardIds).includes('audio-r7')
        );
        const afterAudio = asRecord(harness.store.sd_auto_capture);
        expect(afterAudio.audioCardIds).toEqual(['audio-r7']);
        expect(afterAudio.cardIds).toEqual(['frame-1', 'audio-r7']);
        expect(afterAudio.pendingFrameUploads).toBe(1);
        resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-r7', anchor: '0:07' }));
        await waitForFakeTimers(
          () => asRecord(harness.store.sd_auto_capture).pendingFrameUploads === 0
        );
        await tickPromise;
        await stopPromise;
      }

      const finalState = asRecord(harness.store.sd_auto_capture);
      expect(finalState.active).toBe(false);
      expect(finalState.capturedFrames).toBe(2);
      expect(finalState.audioCardIds).toEqual(['audio-r7']);
      expect(stringListOf(finalState.cardIds)).toEqual(
        expect.arrayContaining(['frame-1', 'frame-r7', 'audio-r7'])
      );
      expect(finalState.pendingFrameUploads).toBe(0);
      expect(finalState.pendingFrameCount).toBe(0);
      expect(finalState.audioPending).toBe(false);

      const promoted = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
      expect(promoted.ok).toBe(true);
      expect(harness.promoteBodies).toHaveLength(1);
      const body = harness.promoteBodies[0]!;
      expect(stringListOf(body.cardIds)).toEqual(
        expect.arrayContaining(['frame-1', 'frame-r7', 'audio-r7'])
      );
      expect(body.audioCardIds).toEqual(['audio-r7']);
      expect(asRecord(body.autoCapture).audioCardIds).toEqual(['audio-r7']);
    }
  );
});

describe('v0.7.5 lessonMeta 精准讲次提取', () => {
  it('cleans a single-P Bilibili title and strips the site suffix', () => {
    const meta = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      title: '【动手学深度学习】卷积神经网络_哔哩哔哩_bilibili',
      hints: {}
    });
    expect(meta).toMatchObject({
      site: 'bilibili',
      course: '【动手学深度学习】卷积神经网络',
      lessonTitle: '【动手学深度学习】卷积神经网络',
      title: '【动手学深度学习】卷积神经网络',
      partNumber: null
    });
    expect(meta.title).not.toContain('哔哩哔哩');
    expect(meta.title).not.toContain('bilibili');
  });

  it('builds P12 卷积神经网络 · 动手学深度学习v2 from ?p=12 and active part hints', () => {
    const meta = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12&vd_source=abc',
      title: '动手学深度学习v2_哔哩哔哩_bilibili',
      hints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' }
    });
    expect(meta).toMatchObject({
      site: 'bilibili',
      course: '动手学深度学习v2',
      lessonTitle: 'P12 卷积神经网络',
      title: 'P12 卷积神经网络 · 动手学深度学习v2',
      partNumber: 12
    });
  });

  it('falls back to P12 · collection title when the DOM part title is missing', () => {
    const meta = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12',
      title: '动手学深度学习v2_哔哩哔哩_bilibili',
      hints: {}
    });
    expect(meta).toMatchObject({
      course: '动手学深度学习v2',
      lessonTitle: 'P12 · 动手学深度学习v2',
      title: 'P12 · 动手学深度学习v2',
      partNumber: 12
    });
  });

  it('normalizes "12. 标题" / "第12讲 标题" part titles without double numbering', () => {
    const dotted = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12',
      title: '动手学深度学习v2_哔哩哔哩_bilibili',
      hints: { partTitle: '12. 卷积神经网络', collectionTitle: '动手学深度学习v2' }
    });
    expect(dotted.title).toBe('P12 卷积神经网络 · 动手学深度学习v2');
    const lecture = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12',
      title: '动手学深度学习v2_哔哩哔哩_bilibili',
      hints: { activePartTitle: '第12讲 卷积神经网络', collectionTitle: '动手学深度学习v2' }
    });
    expect(lecture).toMatchObject({
      lessonTitle: 'P12 卷积神经网络',
      title: 'P12 卷积神经网络 · 动手学深度学习v2'
    });
  });

  it('keeps single-P / p=1 titles free of a P1 prefix and combines a differing part title', () => {
    const same = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1?p=1',
      title: '卷积神经网络_哔哩哔哩_bilibili',
      hints: { partTitle: '卷积神经网络' }
    });
    expect(same.title).toBe('卷积神经网络');
    expect(same.partNumber).toBe(1);

    const collection = extractLessonMeta({
      url: 'https://www.bilibili.com/video/BV1?p=1',
      title: '动手学深度学习v2_哔哩哔哩_bilibili',
      hints: { partTitle: '卷积神经网络' }
    });
    expect(collection).toMatchObject({
      course: '动手学深度学习v2',
      lessonTitle: '卷积神经网络',
      title: '卷积神经网络 · 动手学深度学习v2'
    });
  });

  it('is idempotent when background re-normalizes an already built Bilibili title', () => {
    const input = {
      url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12',
      title: 'P12 卷积神经网络 · 动手学深度学习v2',
      hints: {}
    };
    const once = extractLessonMeta(input);
    const twice = extractLessonMeta({ ...input, title: once.title });
    expect(once).toMatchObject({
      course: '动手学深度学习v2',
      lessonTitle: 'P12 卷积神经网络',
      title: 'P12 卷积神经网络 · 动手学深度学习v2',
      partNumber: 12
    });
    expect(twice.title).toBe(once.title);
    expect(twice.lessonTitle).toBe(once.lessonTitle);
    expect(twice.course).toBe(once.course);
  });

  it('extracts icourse163 lesson + course and strips _中国大学MOOC(慕课)', () => {
    const meta = extractLessonMeta({
      url: 'https://www.icourse163.org/learn/PKU-1002536002?tid=1469452461',
      title: '1.1 什么是机器学习_中国大学MOOC(慕课)',
      hints: { lessonTitle: '1.1 什么是机器学习', courseTitle: '机器学习' }
    });
    expect(meta).toMatchObject({
      site: 'icourse163',
      course: '机器学习',
      lessonTitle: '1.1 什么是机器学习',
      title: '1.1 什么是机器学习 · 机器学习',
      partNumber: null
    });
  });

  it('derives the MOOC course name from the cleaned document title when only the lesson hint exists', () => {
    const meta = extractLessonMeta({
      url: 'https://www.icourse163.org/learn/PKU-1002536002',
      title: '机器学习 - 中国大学MOOC',
      hints: { lessonTitle: '1.1 什么是机器学习' }
    });
    expect(meta).toMatchObject({
      course: '机器学习',
      lessonTitle: '1.1 什么是机器学习',
      title: '1.1 什么是机器学习 · 机器学习'
    });
    const noHints = extractLessonMeta({
      url: 'https://www.icourse163.org/learn/PKU-1002536002',
      title: '3.2 反向传播 - 中国大学MOOC'
    });
    expect(noHints.title).toBe('3.2 反向传播');
    expect(noHints.title).not.toContain('中国大学MOOC');
  });

  it('cleans generic titles: whitespace, known site suffixes, 90-char cap and blank fallback', () => {
    const long = extractLessonMeta({
      url: 'https://example.com/lesson',
      title: `  ${'长'.repeat(120)}  -  YouTube `
    });
    expect(long.title.length).toBeLessThanOrEqual(MAX_LESSON_TITLE_LENGTH);
    expect(long.title.length).toBe(MAX_LESSON_TITLE_LENGTH);
    expect(long.title).not.toContain('YouTube');
    expect(long.course).toBe(long.title);
    expect(long.lessonTitle).toBe(long.title);

    const whitespace = extractLessonMeta({
      url: 'https://example.com/lesson',
      title: '  Lesson    1   -   Introduction  '
    });
    expect(whitespace.title).toBe('Lesson 1 - Introduction');

    const blank = extractLessonMeta({ url: 'https://example.com/lesson', title: '   ' });
    expect(blank.title).toBe('未命名课程');
    expect(blank.course).toBe('未命名课程');
    expect(blank.lessonTitle).toBe('未命名课程');
  });

  it('cleanTitle matches StudyDesk backend semantics and only strips known site suffixes', () => {
    expect(cleanTitle(`  ${'x'.repeat(200)}_哔哩哔哩_bilibili  `)).toBe('x'.repeat(90));
    expect(cleanTitle('Lesson 1 - Introduction')).toBe('Lesson 1 - Introduction');
    expect(stripSiteSuffix('动手学深度学习v2_哔哩哔哩_bilibili')).toBe('动手学深度学习v2');
    expect(stripSiteSuffix('机器学习_中国大学MOOC(慕课)')).toBe('机器学习');
    expect(stripSiteSuffix('A - YouTube')).toBe('A');
    expect(cleanTitle('')).toBe('');
  });

  it('keeps the classic lessonMetaCore script in lockstep with the ESM lessonMeta wrapper', () => {
    const coreSource = read('extension/lib/lessonMetaCore.js');
    const sandbox: Record<string, unknown> = { URL };
    vm.runInNewContext(coreSource, sandbox);
    const coreApi = sandbox.StudyDeskLessonMeta as {
      cleanTitle: typeof cleanTitle;
      extractLessonMeta: typeof extractLessonMeta;
    };
    expect(coreApi).toBeTruthy();
    const inputs = [
      {
        url: 'https://www.bilibili.com/video/BV1J54y187f9?p=12',
        title: '动手学深度学习v2_哔哩哔哩_bilibili',
        hints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' }
      },
      {
        url: 'https://www.icourse163.org/learn/PKU-1002536002',
        title: '1.1 什么是机器学习_中国大学MOOC(慕课)',
        hints: { lessonTitle: '1.1 什么是机器学习', courseTitle: '机器学习' }
      },
      { url: 'https://example.com/a', title: '  A   B - YouTube ' }
    ];
    for (const input of inputs) {
      expect(coreApi.extractLessonMeta(input)).toEqual(extractLessonMeta(input));
    }
    expect(coreApi.cleanTitle('  a   b_哔哩哔哩_bilibili ')).toBe(
      cleanTitle('  a   b_哔哩哔哩_bilibili ')
    );
  });
});

describe('v0.7.5 lessonMeta 接入 content / background', () => {
  const contentSrc = read('extension/content.js');
  const backgroundSrc = read('extension/background.js');

  it('collects Bilibili / MOOC DOM hints with safe read-only selectors and exposes page metadata', () => {
    for (const selector of [
      '.video-pod__item.active .title-txt',
      '.list-box li.on a',
      '.cur-page',
      '.j-lessonName',
      '.lesson-title',
      '.u-courName',
      '.crumbs .current'
    ]) {
      expect(contentSrc).toContain(selector);
    }
    expect(contentSrc).toContain('function collectLessonHints()');
    expect(contentSrc).toContain('function lessonMetaForPage()');
    expect(contentSrc).toContain('globalThis.StudyDeskLessonMeta');
    for (const field of [
      'rawTitle,',
      'course: lessonMeta.course',
      'lessonTitle: lessonMeta.lessonTitle',
      'lessonMeta,',
      'lessonHints: lesson.hints'
    ]) {
      expect(contentSrc).toContain(field);
    }
  });

  it('passes course / lessonTitle through region capture, recording, auto-distill, promote and annotations', () => {
    for (const needle of [
      "import { extractLessonMeta } from './lib/lessonMeta.js'",
      "files: ['lib/lessonMetaCore.js', 'content.js']",
      'function lessonMetaFromPageInfo(',
      'course: lessonMeta.course',
      'lessonTitle: lessonMeta.lessonTitle',
      'lessonTitle: session.lessonTitle',
      'courseName: lessonMeta.course',
      'course: lessonMeta.title || document.title',
      'lessonTitle: lessonMeta.lessonTitle'
    ]) {
      expect(
        backgroundSrc.includes(needle) || contentSrc.includes(needle),
        `missing ${needle}`
      ).toBe(true);
    }
    const regionStart = contentSrc.indexOf('const payload = {');
    expect(regionStart).toBeGreaterThan(0);
    expect(contentSrc).toContain('lessonTitle: pageInfo.lessonTitle');
    expect(contentSrc).toContain('lessonMeta: pageInfo.lessonMeta');
    expect(backgroundSrc).toContain('title: lessonMeta.title');
    expect(backgroundSrc).toContain('course: lessonMeta.course');
  });
});

describe('v0.7.5 待重传音频分片状态与重传', () => {
  const NOW = new Date('2026-12-25T10:00:00.000Z');

  it('tracks pending count + latest error from offscreen state and clears on zero', () => {
    const pending = pendingAudioStateFromOffscreen(
      {
        pendingUploads: 2,
        pendingError: 'WS 上传超时；二进制回退也失败',
        lastCompleted: { ok: false, error: '分片 1 上传失败' }
      },
      null,
      NOW
    );
    expect(pending).toEqual({
      count: 2,
      lastError: 'WS 上传超时；二进制回退也失败',
      updatedAt: NOW.toISOString()
    });

    const cleared = pendingAudioStateFromOffscreen({ pendingUploads: 0 }, pending, NOW);
    expect(cleared).toEqual({ count: 0, lastError: null, updatedAt: NOW.toISOString() });
  });

  it('falls back to lastCompleted segment errors when pendingError is absent', () => {
    const pending = pendingAudioStateFromOffscreen(
      {
        pendingUploads: 1,
        lastCompleted: {
          ok: false,
          segments: [
            { ok: true, error: null },
            { ok: false, error: 'HTTP 500：receiver busy' }
          ]
        }
      },
      { count: 1, lastError: 'old error', updatedAt: null },
      NOW
    );
    expect(pending.count).toBe(1);
    expect(pending.lastError).toBe('HTTP 500：receiver busy');
  });

  it('transitions cleanly through SD_OFFSCREEN_RETRY_PENDING success and partial failure', () => {
    const previous = { count: 2, lastError: 'WS 超时', updatedAt: null };
    const success = pendingAudioStateFromRetry(
      { ok: true, retried: 2, succeeded: 2, pendingUploads: 0, pendingError: null },
      previous,
      NOW
    );
    expect(success).toEqual({ count: 0, lastError: null, updatedAt: NOW.toISOString() });

    const partial = pendingAudioStateFromRetry(
      {
        ok: true,
        retried: 2,
        succeeded: 1,
        pendingUploads: 1,
        pendingError: 'HTTP 502'
      },
      previous,
      NOW
    );
    expect(partial).toEqual({ count: 1, lastError: 'HTTP 502', updatedAt: NOW.toISOString() });

    const failed = pendingAudioStateFromRetry(
      { ok: false, error: 'offscreen 无响应' },
      previous,
      NOW
    );
    expect(failed).toEqual({
      count: 2,
      lastError: 'offscreen 无响应',
      updatedAt: NOW.toISOString()
    });
  });

  it('formats the Paper status bar copy and normalizes invalid snapshots', () => {
    expect(pendingAudioSummaryText(3)).toBe('有 3 段录音尚未上传到 StudyDesk');
    expect(pendingAudioSummaryText(0)).toBe('有 0 段录音尚未上传到 StudyDesk');
    expect(pendingAudioSummaryText(-2)).toBe('有 0 段录音尚未上传到 StudyDesk');
    expect(pendingAudioDetailText({ count: 2, lastError: 'WS 超时' })).toBe('最近错误：WS 超时');
    expect(pendingAudioDetailText({ count: 2, lastError: null })).toContain('立即重传');
    expect(pendingAudioDetailText({ count: 0 })).toBe('');
    expect(normalizePendingAudioSnapshot({ count: -1, lastError: 'stale' })).toEqual({
      count: 0,
      lastError: null,
      updatedAt: null
    });
  });

  it('wires pending state through offscreen → background → popup → CSS', () => {
    const backgroundSrc = read('extension/background.js');
    const offscreenSrc = read('extension/offscreen.js');
    const popupSrc = read('extension/popup.js');
    const popupHtml = read('extension/popup.html');
    const popupCss = read('extension/popup.css');

    for (const needle of [
      'pendingAudioSegments',
      "case 'SD_GET_STATUS'",
      "case 'SD_OFFSCREEN_RETRY_PENDING'",
      "case 'SD_BG_PENDING_AUDIO_UPDATE'",
      'PENDING_AUDIO_STORAGE_KEY',
      'pendingAudioStateFromOffscreen',
      'pendingAudioStateFromRetry',
      'handleRetryPendingAudio',
      'SD_OFFSCREEN_STATE'
    ]) {
      expect(backgroundSrc, `background missing ${needle}`).toContain(needle);
    }
    for (const needle of [
      'SD_BG_PENDING_AUDIO_UPDATE',
      'pendingSegmentError',
      'pendingError: pendingSegmentError()',
      'reportPendingAudioState',
      'SD_OFFSCREEN_RETRY_PENDING'
    ]) {
      expect(offscreenSrc, `offscreen missing ${needle}`).toContain(needle);
    }
    for (const needle of [
      'id="pendingAudioBar"',
      'id="retryPendingBtn"',
      'id="pendingAudioTitle"',
      'id="pendingAudioDetail"',
      '立即重传'
    ]) {
      expect(popupHtml, `popup.html missing ${needle}`).toContain(needle);
    }
    for (const needle of [
      "type: 'SD_GET_STATUS'",
      "type: 'SD_OFFSCREEN_RETRY_PENDING'",
      'pendingAudioSummaryText',
      'pendingAudioDetailText',
      'normalizePendingAudioSnapshot',
      'renderPendingAudio',
      'refreshPendingAudio',
      'onRetryPendingAudio',
      'retryPendingBtn'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    expect(popupCss).toContain('.pending-audio');
    expect(popupCss).toContain('.pending-audio[hidden]');
  });
});

describe('v0.7.5 commands / 连接健康与 popup 体验', () => {
  const backgroundSrc = read('extension/background.js');
  const popupSrc = read('extension/popup.js');
  const popupHtml = read('extension/popup.html');
  const popupCss = read('extension/popup.css');
  const docs = read('docs/Chrome扩展使用指南.md');

  it('dispatches all 3 commands only to the active tab and flashes a gentle badge on restricted pages', () => {
    for (const needle of [
      'chrome.commands && chrome.commands.onCommand',
      'void handleCommand(command, tab).catch',
      "COMMAND_CAPTURE_REGION = 'capture-region'",
      "COMMAND_TOGGLE_AUDIO_RECORD = 'toggle-audio-record'",
      "COMMAND_TOGGLE_AUTO_DISTILL = 'toggle-auto-distill'",
      'handleCommand(command, tab)',
      'resolveCommandTab',
      'isRestrictedCommandUrl',
      'flashCommandBadge',
      'restoreActionBadge',
      "flashCommandBadge('!'",
      'chrome.tabCapture.getMediaStreamId',
      'handleAutoStart({ tabId: tab.id',
      'handleStartRegion({ tabId: tab.id'
    ]) {
      expect(backgroundSrc, `background missing ${needle}`).toContain(needle);
    }
    expect(backgroundSrc).not.toContain('chrome.commands.onCommand.addListener(async');
  });

  it('exposes shortcut hints on Popup buttons and documents shortcuts + pending retransmit', () => {
    expect(popupHtml).toMatch(/id="regionBtn"[\s\S]*?title="[^"]*Alt\+Shift\+S/);
    expect(popupHtml).toMatch(/id="recordBtn"[\s\S]*?title="[^"]*Alt\+Shift\+R/);
    expect(popupHtml).toMatch(/id="autoBtn"[\s\S]*?title="[^"]*Alt\+Shift\+D/);
    for (const needle of [
      'Alt+Shift+S',
      'Alt+Shift+R',
      'Alt+Shift+D',
      'capture-region',
      'toggle-audio-record',
      'toggle-auto-distill',
      '有 N 段录音尚未上传到 StudyDesk',
      '立即重传',
      'SD_OFFSCREEN_RETRY_PENDING',
      'lib/lessonMeta.js',
      'chrome://extensions/shortcuts'
    ]) {
      expect(docs, `docs missing ${needle}`).toContain(needle);
    }
  });

  it('shows the offline StudyDesk guidance + retry button and refreshes health without uncaught errors', () => {
    expect(popupHtml).toContain(
      '请先启动 StudyDesk → 设置 → 外部连接，复制当前地址和令牌后保存并重试'
    );
    expect(popupHtml).toContain('id="connOfflineGuide"');
    expect(popupHtml).toContain('id="retryConnBtn"');
    expect(popupHtml).toContain('重试连接');
    for (const needle of [
      "offlineGuide.hidden = state.health.state !== 'offline'",
      'async function onRetryConnection()',
      'retryConnBtn',
      'void refreshHealth().catch',
      'void refreshPendingAudio().catch',
      'void refreshPage().catch',
      'void init().catch',
      'setInterval('
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    expect(popupCss).toContain('.offline-guide');
    expect(popupCss).toContain('.offline-guide[hidden]');
    expect(docs).toContain('请先打开 StudyDesk 桌面应用（本机 127.0.0.1:47821）');
    expect(docs).toContain('重试连接');
  });
});

describe('v0.7.5 extension syntax gate', () => {
  it('passes node --check for background, content, offscreen, popup and every lib/*.js', () => {
    const libDir = path.join(REPO_ROOT, 'extension', 'lib');
    const libFiles = fs
      .readdirSync(libDir)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => `extension/lib/${name}`);
    const files = [
      'extension/background.js',
      'extension/content.js',
      'extension/offscreen.js',
      'extension/popup.js',
      ...libFiles
    ];
    expect(files).toContain('extension/lib/lessonMeta.js');
    expect(files).toContain('extension/lib/lessonMetaCore.js');
    expect(files).toContain('extension/lib/pendingAudio.js');
    for (const file of files) {
      const check = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, file)], {
        encoding: 'utf8'
      });
      expect(check.status, `${file}: ${check.stderr}`).toBe(0);
    }
  });
});

function solidRgba(width: number, height: number, value: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = value;
    data[index + 1] = value;
    data[index + 2] = value;
    data[index + 3] = 255;
  }
  return data;
}

describe('v0.8 frameDiff 智能去重指纹', () => {
  const signatureOf = (value: number) =>
    computeSignatureFromRgba(solidRgba(120, 68, value), 120, 68);

  it('computes a 16x9 luma signature from RGBA pixels or a flat luma array', () => {
    const signature = signatureOf(180);
    expect(signature).toBeTruthy();
    expect(signature.cols).toBe(16);
    expect(signature.rows).toBe(9);
    expect(signature.luma).toHaveLength(144);
    expect(signature.luma.every((value: number) => value === 180)).toBe(true);
    expect(computeThumbSignature(signature.luma)).toEqual(signature);
    expect(computeThumbSignature(null)).toBeNull();
    expect(computeThumbSignature({ width: 0, height: 0, data: [] })).toBeNull();
  });

  it('skips identical frames and captures visually changed frames', () => {
    const black = signatureOf(0);
    const blackAgain = signatureOf(0);
    const white = signatureOf(255);
    expect(frameDiffScore(black, blackAgain)).toBe(0);
    expect(isFrameChanged(black, blackAgain, 'medium')).toBe(false);
    expect(isFrameChanged(black, white, 'medium')).toBe(true);
    expect(frameDiffScore(black, white)).toBeCloseTo(1, 5);
    expect(shouldCaptureFrame({ prevSignature: black, nextSignature: blackAgain })).toMatchObject({
      capture: false,
      reason: 'static'
    });
    expect(shouldCaptureFrame({ prevSignature: black, nextSignature: white })).toMatchObject({
      capture: true,
      reason: 'changed'
    });
  });

  it('applies low / medium / high sensitivity thresholds monotonically', () => {
    expect(SENSITIVITY_THRESHOLDS.low).toBeGreaterThan(SENSITIVITY_THRESHOLDS.medium);
    expect(SENSITIVITY_THRESHOLDS.medium).toBeGreaterThan(SENSITIVITY_THRESHOLDS.high);
    const base = signatureOf(100);
    const smallDiff = signatureOf(112);
    const mediumDiff = signatureOf(130);
    const largeDiff = signatureOf(160);
    expect(isFrameChanged(base, smallDiff, 'low')).toBe(false);
    expect(isFrameChanged(base, smallDiff, 'medium')).toBe(false);
    expect(isFrameChanged(base, smallDiff, 'high')).toBe(true);
    expect(isFrameChanged(base, mediumDiff, 'low')).toBe(false);
    expect(isFrameChanged(base, mediumDiff, 'medium')).toBe(true);
    expect(isFrameChanged(base, largeDiff, 'low')).toBe(true);
    expect(isFrameChanged(base, largeDiff, 'high')).toBe(true);
    expect(normalizeSensitivity('HIGH')).toBe('high');
    expect(normalizeSensitivity('whatever')).toBe('medium');
    expect(normalizeSensitivity(undefined)).toBe('medium');
  });

  it('bypasses dedup on seek jump (> 4s), rewind, first frame or missing signature', () => {
    const same = signatureOf(90);
    expect(seekJumped(10, 30)).toBe(true);
    expect(seekJumped(10, 12)).toBe(false);
    expect(seekJumped(30, 20)).toBe(true);
    expect(seekJumped(null, 20)).toBe(false);
    expect(seekJumped(10, 20, 6)).toBe(false);
    expect(
      shouldCaptureFrame({
        prevSignature: same,
        nextSignature: same,
        prevSeconds: 10,
        nextSeconds: 25
      })
    ).toMatchObject({ capture: true, reason: 'seek' });
    expect(
      shouldCaptureFrame({
        prevSignature: same,
        nextSignature: same,
        prevSeconds: 30,
        nextSeconds: 20
      })
    ).toMatchObject({ capture: true, reason: 'seek' });
    expect(
      shouldCaptureFrame({ first: true, prevSignature: same, nextSignature: same })
    ).toMatchObject({ capture: true, reason: 'first' });
    expect(shouldCaptureFrame({ prevSignature: null, nextSignature: same })).toMatchObject({
      capture: true,
      reason: 'no-signature'
    });
  });

  it('fits screenshots into the 120x68 preview box and exposes a 5-thumb cap', () => {
    expect(FRAME_PREVIEW_MAX).toBe(5);
    expect(thumbnailSizeFor(1280, 720)).toEqual({ width: 120, height: 68 });
    expect(thumbnailSizeFor(120, 68)).toEqual({ width: 120, height: 68 });
    const tall = thumbnailSizeFor(300, 900);
    expect(tall.height).toBe(68);
    expect(tall.width).toBeLessThan(120);
    expect(thumbnailSizeFor(0, 0)).toEqual({ width: 120, height: 68 });
  });
});

describe('v0.8 蒸馏捕获策略设置持久化与钳制', () => {
  function installChromeStorageMock(initial: Record<string, unknown> = {}) {
    const store: Record<string, unknown> = { ...initial };
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          async get(key: string) {
            return { [key]: store[key] };
          },
          async set(patch: Record<string, unknown>) {
            Object.assign(store, patch);
          }
        }
      }
    };
    return store;
  }

  it('defaults distill prefs when chrome.storage.local is empty', async () => {
    installChromeStorageMock();
    const settings = await loadSettings();
    expect(settings).toMatchObject({
      receiverUrl: 'http://127.0.0.1:47821',
      token: '',
      syncAudioWithDistill: true,
      smartFrameDedup: true,
      autoPromoteOnStop: true,
      dedupSensitivity: 'medium',
      autoIntervalSeconds: 6
    });
    expect(DEFAULT_DISTILL_SETTINGS.autoIntervalSeconds).toBe(6);
  });

  it('persists distill prefs and clamps interval 3..120 + sensitivity enum', async () => {
    installChromeStorageMock();
    const token = 'tok-abc';
    const saved = await saveSettings({
      receiverUrl: 'http://127.0.0.1:47821',
      token,
      syncAudioWithDistill: false,
      smartFrameDedup: false,
      autoPromoteOnStop: false,
      dedupSensitivity: 'high',
      autoIntervalSeconds: 1
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.settings).toMatchObject({
        syncAudioWithDistill: false,
        smartFrameDedup: false,
        autoPromoteOnStop: false,
        dedupSensitivity: 'high',
        autoIntervalSeconds: 3
      });
    }
    const loaded = await loadSettings();
    expect(loaded.token).toBe(token);
    expect(loaded.autoIntervalSeconds).toBe(3);
    const clamped = await saveSettings({ autoIntervalSeconds: 999, dedupSensitivity: 'warp' });
    expect(clamped.ok).toBe(true);
    const after = await loadSettings();
    expect(after.autoIntervalSeconds).toBe(120);
    expect(after.dedupSensitivity).toBe('medium');
    expect(after.receiverUrl).toBe('http://127.0.0.1:47821');
    expect(after.token).toBe(token);
  });

  it('keeps connection + distill prefs intact when either side saves a partial patch', async () => {
    const store = installChromeStorageMock();
    const token = 'tok-abc';
    await saveSettings({ receiverUrl: 'http://127.0.0.1:47821', token });
    await saveSettings({ syncAudioWithDistill: false, autoIntervalSeconds: 8 });
    const loaded = await loadSettings();
    expect(loaded.receiverUrl).toBe('http://127.0.0.1:47821');
    expect(loaded.token).toBe(token);
    expect(loaded.syncAudioWithDistill).toBe(false);
    expect(loaded.autoIntervalSeconds).toBe(8);
    await saveSettings({ receiverUrl: 'http://localhost:47900', token: 'next-tok' });
    const reloaded = await loadSettings();
    expect(reloaded.receiverUrl).toBe('http://localhost:47900');
    expect(reloaded.token).toBe('next-tok');
    expect(reloaded.syncAudioWithDistill).toBe(false);
    expect(reloaded.autoIntervalSeconds).toBe(8);
    expect(JSON.parse(JSON.stringify(store.sd_settings))).toMatchObject({
      dedupSensitivity: 'medium',
      autoPromoteOnStop: true
    });
  });

  it('normalizes corrupt stored distill prefs and rejects non-local receiver URLs', async () => {
    expect(
      normalizeDistillSettings({
        syncAudioWithDistill: 'yes',
        smartFrameDedup: 1,
        dedupSensitivity: 'HIGH',
        autoIntervalSeconds: -9
      })
    ).toEqual({
      syncAudioWithDistill: true,
      smartFrameDedup: true,
      autoPromoteOnStop: true,
      dedupSensitivity: 'high',
      autoIntervalSeconds: 3
    });
    expect(clampAutoIntervalSeconds('nope')).toBe(6);
    expect(clampAutoIntervalSeconds(7.6)).toBe(8);
    expect(validateReceiverUrl('https://example.com:1234').ok).toBe(false);
  });
});

describe('v0.8 单屏 Popup 结构与统一蒸馏接线', () => {
  const popupHtml = read('extension/popup.html');
  const flatHtml = popupHtml.replace(/\s+/g, ' ');
  const popupCss = read('extension/popup.css');
  const popupSrc = read('extension/popup.js');
  const backgroundSrc = read('extension/background.js');

  it('ships a 380px single-screen popup with a default-hidden config drawer and settings toggle', () => {
    expect(popupCss).toMatch(/body\s*\{[^}]*width:\s*380px/s);
    expect(popupHtml).toMatch(/id="configDrawer"[^>]*\shidden/);
    expect(popupHtml).toContain('id="settingsToggleBtn"');
    expect(popupHtml).toMatch(/id="connBadge"[\s\S]*?id="connBadgeText"/);
    expect(popupHtml).toMatch(/id="settingsToggleBtn"[\s\S]*?<svg/);
    expect(popupHtml).toContain('id="previewStrip"');
    expect(popupHtml).toContain('id="previewGrid"');
    expect(popupHtml).toContain('id="previewGuide"');
    expect(popupHtml).toContain('id="previewTitle"');
    expect(flatHtml).toContain('本次已捕获');
    expect(flatHtml).toContain(
      '① 点「一键蒸馏当前视频」自动抓画面与声音 → ② 停止后自动进入 StudyDesk 待蒸馏 → ③ 或用上方快捷按钮随手框选'
    );
    expect(popupHtml).not.toContain('id="pageUrl"');
    expect(popupHtml).toContain('id="pageHost"');
    expect(popupHtml).toContain('class="page-host"');
  });

  it('preserves all legacy DOM contracts, shortcut titles and password-only token input', () => {
    for (const id of [
      'connBadge',
      'connBadgeText',
      'receiverUrl',
      'receiverToken',
      'saveConfigBtn',
      'autoInterval',
      'promoteBtn',
      'toolsBtn',
      'cookieBtn',
      'lastAction',
      'connDetail',
      'connOfflineGuide',
      'retryConnBtn',
      'pendingAudioBar',
      'retryPendingBtn',
      'autoBtn',
      'regionBtn',
      'recordBtn',
      'recordTitle',
      'autoTitle',
      'autoSub',
      'pageName',
      'pageChip',
      'videoState'
    ]) {
      expect(popupHtml, `missing #${id}`).toContain(`id="${id}"`);
    }
    expect(popupHtml).toMatch(/id="receiverToken"[^>]*type="password"/);
    expect(popupHtml).not.toMatch(/id="receiverToken"[^>]*value="[^"]+"/);
    expect(popupHtml).toMatch(/id="autoBtn"[\s\S]*?title="[^"]*Alt\+Shift\+D/);
    expect(popupHtml).toMatch(/id="regionBtn"[\s\S]*?title="[^"]*Alt\+Shift\+S/);
    expect(popupHtml).toMatch(/id="recordBtn"[\s\S]*?title="[^"]*Alt\+Shift\+R/);
    expect(flatHtml).toContain('一键蒸馏当前视频');
    expect(flatHtml).toContain('框选截图');
    expect(flatHtml).toContain('单独录音');
    expect(popupSrc).toContain('停止蒸馏并归档');
    expect(flatHtml).toContain('页面高亮/批注');
    expect(flatHtml).toContain('同步登录态');
  });

  it('keeps every distill capture strategy configurable inside the drawer with correct defaults', () => {
    for (const id of [
      'syncAudioWithDistill',
      'smartFrameDedup',
      'autoPromoteOnStop',
      'dedupSensitivity'
    ]) {
      expect(popupHtml).toContain(`id="${id}"`);
    }
    expect(popupHtml).toMatch(/id="syncAudioWithDistill"[^>]*checked/);
    expect(popupHtml).toMatch(/id="smartFrameDedup"[^>]*checked/);
    expect(popupHtml).toMatch(/id="autoPromoteOnStop"[^>]*checked/);
    expect(popupHtml).toMatch(/<option value="low"/);
    expect(popupHtml).toMatch(/<option value="medium" selected/);
    expect(popupHtml).toMatch(/<option value="high"/);
    expect(popupHtml).toMatch(/id="autoInterval"[\s\S]*?min="3"[\s\S]*?max="120"[\s\S]*?value="6"/);
    expect(flatHtml).toContain('检测/截帧间隔（秒）');
    expect(flatHtml).toContain('画面变化灵敏度');
    expect(flatHtml).toContain('蒸馏时同步录制标签页声音（本地回放不静音）');
    expect(flatHtml).toContain('智能跳过静止重复画面（仅在画面明显变化时落帧）');
    expect(flatHtml).toContain('停止蒸馏后自动生成 StudyDesk 待蒸馏任务');
    expect(flatHtml).toContain('Alt+Shift+S 框选 · Alt+Shift+R 录音 · Alt+Shift+D 一键蒸馏');
  });

  it('auto-collapses the drawer when ready, expands on trouble and toggles from badge/gear', () => {
    for (const needle of [
      'applyConfigAutoCollapse',
      "state.health.state === 'ready'",
      'configTouched',
      'drawer.hidden = !drawer.hidden',
      "$('connBadge').addEventListener('click'",
      "$('settingsToggleBtn').addEventListener('click'",
      'void refreshHealth().catch',
      'void refreshPendingAudio().catch',
      'void refreshPage().catch',
      'void init().catch',
      'setInterval('
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    expect(popupCss).toContain('.config-drawer[hidden]');
    expect(popupCss).toContain('.preview-grid');
    expect(popupCss).toContain('.thumb-time');
    expect(popupCss).toContain(".hero-action[data-active='true']");
  });

  it('renders clean course titles, compact telemetry and live previews without raw URLs', () => {
    for (const needle of [
      'extractLessonMeta',
      'cleanPageTitle',
      'hostOf(pageUrl)',
      'formatVideoStamp',
      'recentThumbs',
      'FRAME_PREVIEW_MAX',
      'previewEntries',
      'renderPreview',
      'previewGrid',
      'previewGuide',
      'previewTitle',
      '跳过'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    expect(popupSrc).not.toContain("setText('pageUrl'");
    for (const needle of [
      'syncAudioWithDistill',
      'smartFrameDedup',
      'autoPromoteOnStop',
      'dedupSensitivity',
      'clampAutoIntervalSeconds',
      'persistDistillSettings',
      "type: 'SD_BG_AUTO_START'",
      "type: 'SD_BG_AUTO_STOP'",
      'withAudio',
      'smartDedup',
      'sensitivity',
      'autoPromote',
      '已归档至 StudyDesk「待蒸馏」'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
  });

  it('wires unified distill (frames + audio + dedup + auto promote) and keeps E01/E11/D11 guarantees', () => {
    for (const needle of [
      "import { loadSettings } from './lib/settings.js'",
      "from './lib/frameDiff.js'",
      'buildFramePreview',
      'createImageBitmap',
      'OffscreenCanvas',
      'computeSignatureFromRgba',
      'shouldCaptureFrame',
      'seekJumped',
      'skippedDuplicates',
      'recentThumbs',
      'FRAME_PREVIEW_MAX',
      'withAudio',
      'smartFrameDedup',
      'dedupSensitivity',
      'autoPromote',
      'handleRecordStart({',
      'handleRecordStop()',
      'handleAutoPromote()',
      "kind: 'web_distill'",
      'alreadyPromoted',
      'promotedFrameCount',
      'LAST_REGION_PREVIEW_KEY',
      "track: 'distill'",
      'capturedAt',
      'completedSessions',
      'cardIds',
      'SD_OFFSCREEN_SEGMENT',
      'resetSegmentClock'
    ]) {
      expect(backgroundSrc, `background.js missing ${needle}`).toContain(needle);
    }
  });
});

describe('v0.8 文档同步：单屏统一蒸馏 + 可折叠配置', () => {
  const docs = read('docs/Chrome扩展使用指南.md');

  it('documents the 1-screen unified distill workflow, preview strip and settings drawer', () => {
    for (const needle of [
      '一键蒸馏本课',
      '停止蒸馏并归档',
      '已抓 12 帧 · 跳过 18 静帧 · 录音 02:14',
      '#previewStrip',
      '#configDrawer',
      'syncAudioWithDistill',
      'smartFrameDedup',
      'autoPromoteOnStop',
      'dedupSensitivity',
      'autoIntervalSeconds',
      'lib/frameDiff.js',
      '画面变化灵敏度',
      '检测/截帧间隔',
      '已归档至 StudyDesk「待蒸馏」',
      '① 点「一键蒸馏本课」自动抓画面与声音'
    ]) {
      expect(docs, `docs missing ${needle}`).toContain(needle);
    }
  });
});

describe('v0.8 extension 全量语法门禁', () => {
  it('passes node --check for every extension/**/*.js file including frameDiff', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(REPO_ROOT, 'extension'));
    expect(files.map((file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/'))).toContain(
      'extension/lib/frameDiff.js'
    );
    for (const file of files) {
      const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      expect(check.status, `${file}: ${check.stderr}`).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// v0.7.5 Astra Round-5 closures — P0-6 / P1-3 / P2-3 / P2-1
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, attempts = 600, stepMs = 5): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error('waitUntil timeout');
}

function extractBackgroundHelpers<T>(names: string[], prelude = ''): T {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'extension/background.js'), 'utf8');
  const parts: string[] = [];
  for (const name of names) {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`background.js is missing ${name}`);
    // Skip the parameter list first: defaults such as `overrides = {}` must
    // not be mistaken for the function body.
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
  read('extension/lib/session.js').replace(/\bexport\s+/g, '')
].join('\n');

interface CaptionCue {
  from: number;
  to?: number;
  text: string;
}

interface BackgroundSliceHelpers {
  clockRound: (value: unknown) => number | null;
  clipCaptionIntervalsForSlice: (
    intervals: unknown,
    videoStart: unknown,
    videoEnd: unknown
  ) => Array<[number, number]>;
  clipCaptionsToWindow: (captions: unknown, startSec: unknown, endSec: unknown) => CaptionCue[];
  captionCoverageSecondsFor: (captions: unknown) => number | null;
  emptySliceCaptionPatch: () => {
    captions: CaptionCue[];
    captionIntervals: Array<[number, number]>;
    captionCoverageSeconds: null;
  };
  summarizeSliceClock: (rateSegments: unknown) => {
    videoStartSeconds: number;
    videoEndSeconds: number;
    wallStartMs: number;
    wallEndMs: number;
  } | null;
  buildSliceMetaPatch: (input: {
    rateSegments?: unknown;
    captions?: unknown;
    captionIntervals?: unknown;
  }) => {
    startedAtSeconds: number;
    endedAtSeconds: number;
    videoStartSeconds: number;
    videoEndSeconds: number;
    t: number;
    captionIntervals: Array<[number, number]>;
    rateSegments: Array<Record<string, unknown>>;
  } | null;
  withSliceCaptions: (
    patch: unknown,
    captions: unknown
  ) => {
    captions: CaptionCue[];
    captionIntervals: Array<[number, number]>;
    captionCoverageSeconds: number | null;
  };
}

const bgSlice = extractBackgroundHelpers<BackgroundSliceHelpers>([
  'clockRound',
  'playbackRateFor',
  'clipCaptionIntervalsForSlice',
  'summarizeSliceClock',
  'clipCaptionsToWindow',
  'captionCoverageSecondsFor',
  'emptySliceCaptionPatch',
  'withSliceCaptions',
  'buildSliceMetaPatch'
]);

interface BackgroundAudioHelpers {
  compactPageInfo: (info: unknown) => unknown;
  lessonMetaFromPageInfo: (info: unknown, overrides?: Record<string, unknown>) => unknown;
  lessonAudioIdentity: (info: unknown) => Record<string, unknown>;
  mergeCardIds: (...lists: unknown[]) => string[];
  audioCardIdsForEntry: (entry: unknown) => string[];
  collectAudioCardIds: (result: unknown) => string[];
  autoSessionIdFromKey: (key: unknown) => number | null;
  mergeAudioCardIdsIntoAutoState: (
    state: unknown,
    sessionKey: unknown,
    cardIds: unknown
  ) => Record<string, unknown> | null;
  autoTickResultAcceptable: (
    latest: unknown,
    sessionId: unknown,
    stoppingSessionId: unknown
  ) => boolean;
  autoSessionSnapshot: (state: unknown, stoppedAt: unknown) => Record<string, unknown>;
  captureSessionKeyForEntry: (entry: unknown) => string;
  newAutoCaptureSessionKey: (localSessionId?: number | null) => string;
  buildLessonSwitchState: (
    state: unknown,
    input: Record<string, unknown>
  ) => {
    completed: Array<Record<string, unknown>>;
    sealedSession: Record<string, unknown>;
    state: Record<string, unknown>;
  };
}

const bgAudio = extractBackgroundHelpers<BackgroundAudioHelpers>(
  [
    'compactPageInfo',
    'lessonMetaFromPageInfo',
    'normalizeVideoDurationSeconds',
    'sessionVideoDurationSeconds',
    'lessonAudioIdentity',
    'mergeCardIds',
    'audioCardIdsForEntry',
    'collectAudioCardIds',
    'autoSessionIdFromKey',
    'mergeAudioCardIdsIntoAutoState',
    'autoTickResultAcceptable',
    'newAutoCaptureSessionKey',
    'captureSessionKeyForEntry',
    'autoSessionSnapshot',
    'hasSealedMaterial',
    'buildLessonSwitchState'
  ],
  LESSON_PRELUDE
);

function makeLessonPageInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    url: 'https://www.bilibili.com/video/BV1?p=1',
    title: '动手学深度学习v2_哔哩哔哩_bilibili',
    rawTitle: '动手学深度学习v2_哔哩哔哩_bilibili',
    course: '动手学深度学习v2',
    lessonTitle: 'P1 卷积神经网络',
    t: 12,
    captions: [
      { from: 12, to: 16, text: 'A-cue-1' },
      { from: 20, to: 24, text: 'A-cue-2' }
    ],
    captionIntervals: [
      [12, 16],
      [20, 24]
    ],
    captionsTruncated: false,
    captionCoverageSeconds: 12,
    lessonHints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' },
    ...overrides
  };
}

describe('v0.7.5 P2-1 manifest 版本对齐', () => {
  it('ships extension/manifest.json version 0.7.11 on MV3', () => {
    const manifest = JSON.parse(read('extension/manifest.json')) as {
      version: string;
      manifest_version: number;
    };
    expect(manifest.version).toBe('0.7.11');
    expect(manifest.manifest_version).toBe(3);
  });
});

describe('v0.7.5 P2-3 回环地址/端口变更必须显式重绑令牌', () => {
  function installChromeStorage(initial: Record<string, unknown> = {}) {
    const store: Record<string, unknown> = { ...initial };
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          async get(key: string) {
            return { [key]: store[key] };
          },
          async set(patch: Record<string, unknown>) {
            Object.assign(store, patch);
          }
        }
      }
    };
    return store;
  }

  it('normalizes receiver origins to protocol//host:port and rejects non-loopback input', () => {
    expect(normalizeReceiverOrigin('http://127.0.0.1:47821')).toBe('http://127.0.0.1:47821');
    expect(normalizeReceiverOrigin('http://127.0.0.1:47821/')).toBe('http://127.0.0.1:47821');
    expect(normalizeReceiverOrigin('http://LOCALHOST:47900')).toBe('http://localhost:47900');
    expect(normalizeReceiverOrigin('https://127.0.0.1:47821')).toBe('');
    expect(normalizeReceiverOrigin('http://127.0.0.1')).toBe('');
    const lanHost = [192, 168, 1, 8].join('.');
    expect(normalizeReceiverOrigin(`http://${lanHost}:47821`)).toBe('');
  });

  it('changing the loopback port with a blank token never reuses the old port token', async () => {
    const store = installChromeStorage();
    const oldToken = 'port-47821-token';
    await saveSettings({ receiverUrl: 'http://127.0.0.1:47821', token: oldToken });

    const rejected = await saveSettings({ receiverUrl: 'http://127.0.0.1:47999' });
    expect(rejected.ok).toBe(false);
    expect(rejected).toMatchObject({
      code: 'token_required_for_new_origin',
      error: RECEIVER_ORIGIN_TOKEN_ERROR
    });
    expect(RECEIVER_ORIGIN_TOKEN_ERROR).toBe(
      '接收端地址/端口已变更，请重新粘贴该端口对应的本地令牌'
    );

    const blankToken = await saveSettings({ receiverUrl: 'http://127.0.0.1:47999', token: '   ' });
    expect(blankToken.ok).toBe(false);

    const loaded = await loadSettings();
    expect(loaded.receiverUrl).toBe('http://127.0.0.1:47821');
    expect(loaded.token).toBe(oldToken);
    expect((store.sd_settings as { receiverUrl: string }).receiverUrl).toBe(
      'http://127.0.0.1:47821'
    );

    const rebound = await saveSettings({
      receiverUrl: 'http://127.0.0.1:47999',
      token: 'port-47999-token'
    });
    expect(rebound.ok).toBe(true);
    const reloaded = await loadSettings();
    expect(reloaded.receiverUrl).toBe('http://127.0.0.1:47999');
    expect(reloaded.token).toBe('port-47999-token');
  });

  it('same-origin saves and distill-pref patches still keep the stored token', async () => {
    installChromeStorage();
    const token = 'port-47821-token';
    await saveSettings({ receiverUrl: 'http://127.0.0.1:47821', token });
    const sameOrigin = await saveSettings({ receiverUrl: 'http://127.0.0.1:47821/' });
    expect(sameOrigin.ok).toBe(true);
    const prefOnly = await saveSettings({ autoIntervalSeconds: 9 });
    expect(prefOnly.ok).toBe(true);
    const loaded = await loadSettings();
    expect(loaded.receiverUrl).toBe('http://127.0.0.1:47821');
    expect(loaded.token).toBe(token);
    expect(loaded.autoIntervalSeconds).toBe(9);
  });

  it('popup requires explicit token re-entry when the receiver origin changes', () => {
    const popupSrc = read('extension/popup.js');
    for (const needle of [
      'normalizeReceiverOrigin',
      '接收端地址/端口已变更，请重新粘贴该端口对应的本地令牌',
      'originChanged && !typed && state.settings.token',
      "const token = typed || (originChanged ? '' : state.settings.token)",
      'tokenInput.focus()',
      "saved.code === 'token_required_for_new_origin'",
      '地址/端口已变更，请重新粘贴该端口的本地令牌'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
  });
});

describe('v0.7.5 P1-3 字幕 cue 按分片窗口真实裁剪', () => {
  it('clipCaptionsToWindow slices cues to [start, end] and clips boundary cues', () => {
    const captions: CaptionCue[] = [
      { from: 0, to: 5, text: 'intro' },
      { from: 9, to: 14, text: 'straddles start' },
      { from: 14, to: 22, text: 'inside' },
      { from: 20, to: 30, text: 'straddles end' },
      { from: 30, to: 34, text: 'after' }
    ];
    expect(bgSlice.clipCaptionsToWindow(captions, 10, 24)).toEqual([
      { from: 10, to: 14, text: 'straddles start' },
      { from: 14, to: 22, text: 'inside' },
      { from: 20, to: 24, text: 'straddles end' }
    ]);
  });

  it('clipCaptionsToWindow infers missing cue ends (cap +6s) like content.js', () => {
    const captions: CaptionCue[] = [
      { from: 10, text: 'no-end-1' },
      { from: 14, text: 'no-end-2' },
      { from: 30, text: 'far' }
    ];
    expect(bgSlice.clipCaptionsToWindow(captions, 8, 12)).toEqual([
      { from: 10, to: 12, text: 'no-end-1' }
    ]);
    expect(bgSlice.clipCaptionsToWindow(captions, 8, 24)).toEqual([
      { from: 10, to: 14, text: 'no-end-1' },
      { from: 14, to: 20, text: 'no-end-2' }
    ]);
  });

  it('clipCaptionsToWindow returns [] for empty overlaps or invalid windows', () => {
    const captions: CaptionCue[] = [{ from: 100, to: 105, text: 'later' }];
    expect(bgSlice.clipCaptionsToWindow(captions, 0, 10)).toEqual([]);
    expect(bgSlice.clipCaptionsToWindow(captions, 10, 10)).toEqual([]);
    expect(bgSlice.clipCaptionsToWindow(captions, 20, 10)).toEqual([]);
    expect(bgSlice.clipCaptionsToWindow(captions, Number.NaN, 10)).toEqual([]);
    expect(bgSlice.clipCaptionsToWindow(null, 0, 10)).toEqual([]);
  });

  it('buildSliceMetaPatch clips captions AND captionIntervals to the slice window', () => {
    const captions: CaptionCue[] = [
      { from: 121, to: 127, text: 'old slice' },
      { from: 201, to: 204, text: 'in slice 1' },
      { from: 210, to: 216, text: 'in slice 2' },
      { from: 238, to: 260, text: 'tail' },
      { from: 300, to: 305, text: 'next slice' }
    ];
    const patch = bgSlice.buildSliceMetaPatch({
      rateSegments: [
        { videoStart: 200, videoEnd: 240, wallStartMs: 0, wallEndMs: 20000, playbackRate: 1 }
      ],
      captionIntervals: [
        [121, 127],
        [201, 204],
        [210, 216],
        [238, 260],
        [300, 305]
      ]
    });
    expect(patch).not.toBeNull();
    expect(patch!.captionIntervals).toEqual([
      [201, 204],
      [210, 216],
      [238, 240]
    ]);
    const captioned = bgSlice.withSliceCaptions(patch, captions);
    expect(captioned.captions).toEqual([
      { from: 201, to: 204, text: 'in slice 1' },
      { from: 210, to: 216, text: 'in slice 2' },
      { from: 238, to: 240, text: 'tail' }
    ]);
    expect(captioned.captionCoverageSeconds).toBe(39);
  });

  it('buildSliceMetaPatch keeps an empty clipped caption list as [] (never the full list)', () => {
    const patch = bgSlice.buildSliceMetaPatch({
      rateSegments: [
        { videoStart: 200, videoEnd: 240, wallStartMs: 0, wallEndMs: 20000, playbackRate: 1 }
      ],
      captions: [
        { from: 10, to: 20, text: 'far before' },
        { from: 400, to: 420, text: 'far after' }
      ],
      captionIntervals: [
        [10, 20],
        [400, 420]
      ]
    });
    expect(patch).not.toBeNull();
    expect(patch!.captionIntervals).toEqual([]);
    const captioned = bgSlice.withSliceCaptions(patch, [
      { from: 10, to: 20, text: 'far before' },
      { from: 400, to: 420, text: 'far after' }
    ]);
    expect(captioned.captions).toEqual([]);
    expect(captioned.captionCoverageSeconds).toBeNull();
    // A clock-less (null) patch never falls back to the recording-wide cues.
    expect(bgSlice.withSliceCaptions(null, [{ from: 0, to: 5, text: 'stale' }])).toEqual({
      captions: [],
      captionIntervals: [],
      captionCoverageSeconds: null
    });
  });

  it('emptySliceCaptionPatch overrides recording-wide captions for clock-less slices', () => {
    expect(bgSlice.emptySliceCaptionPatch()).toEqual({
      captions: [],
      captionIntervals: [],
      captionCoverageSeconds: null
    });
    const backgroundSrc = read('extension/background.js');
    expect(backgroundSrc).toContain(
      'if (rawSegments.length === 0) {\n        return {\n          ok: true,\n          patch: {\n            ...emptySliceCaptionPatch(),'
    );
    expect(backgroundSrc).toContain(
      'if (rawSegments.length === 0) {\n            return {\n              ...emptySliceCaptionPatch(),'
    );
  });

  it('segmentMetaFor never falls back to recording-wide captions on a null/plain patch', () => {
    const source = {
      meta: {
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'Lesson A',
        captions: [
          { from: 0, to: 999, text: 'A taint' },
          { from: 0, to: 999, text: 'A taint 2' }
        ],
        captionIntervals: [[0, 999]],
        t: 120
      },
      operationId: 'op-a',
      segmentPrefix: 'op-a',
      startedAt: Date.parse('2026-12-25T10:00:00.000Z')
    };
    const nullPatch = segmentMetaFor(source, 0, 1, null) as {
      captions: unknown[];
      captionIntervals: unknown[];
    };
    expect(nullPatch.captions).toEqual([]);
    expect(nullPatch.captionIntervals).toEqual([]);

    const plainPatch = segmentMetaFor(source, 0, 1, { t: 200 }) as {
      captions: unknown[];
      captionIntervals: unknown[];
    };
    expect(plainPatch.captions).toEqual([]);
    expect(plainPatch.captionIntervals).toEqual([]);

    const clipped = segmentMetaFor(source, 0, 1, {
      captions: [{ from: 200, to: 204, text: 'in-window' }],
      captionIntervals: [[200, 204]]
    }) as { captions: unknown[]; captionIntervals: unknown[] };
    expect(clipped.captions).toEqual([{ from: 200, to: 204, text: 'in-window' }]);
    expect(clipped.captionIntervals).toEqual([[200, 204]]);
  });
});

describe('v0.7.5 P0-6 换讲封口旧讲音频（音频元数据隔离）', () => {
  it('lessonAudioIdentity builds Lesson B identity and never inherits Lesson A captions/title', () => {
    const pageA = makeLessonPageInfo();
    const pageB = makeLessonPageInfo({
      url: 'https://www.bilibili.com/video/BV1?p=2',
      lessonTitle: 'P2 反向传播',
      captions: [{ from: 100, to: 104, text: 'B-cue-1' }],
      captionIntervals: [[100, 104]],
      lessonHints: { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' }
    });
    const identityA = bgAudio.lessonAudioIdentity(pageA);
    const identityB = bgAudio.lessonAudioIdentity(pageB);
    expect(identityB.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(identityB.title).toBe('P2 反向传播 · 动手学深度学习v2');
    expect(identityB.course).toBe('动手学深度学习v2');
    expect(identityB.lessonTitle).toBe('P2 反向传播');
    expect(identityB.captions).toEqual([{ from: 100, to: 104, text: 'B-cue-1' }]);
    expect(identityB.captions).not.toEqual(identityA.captions);

    const noCaptions = bgAudio.lessonAudioIdentity(
      makeLessonPageInfo({ url: 'https://example.com/b', captions: [], captionIntervals: [] })
    );
    expect(noCaptions.captions).toBeNull();
    expect(noCaptions.title).not.toBe(identityA.title);
  });

  it('buildLessonSwitchState seals Lesson A (frames + ALL audio cardIds) and opens clean Lesson B', () => {
    const state = {
      active: true,
      sessionId: 3,
      url: 'https://www.bilibili.com/video/BV1?p=1',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P1 卷积神经网络',
      startedAt: '2026-12-25T10:00:00.000Z',
      capturedFrames: 4,
      skippedDuplicates: 2,
      cardIds: ['frame-1', 'frame-2'],
      completedSessions: [{ sessionId: 1, url: 'https://old.example/1', cardIds: ['old-frame'] }],
      audio: { active: true, label: 'distill-audio-1', ownerId: 'owner-1', operationId: 'op-a' },
      audioCardId: null,
      audioCardIds: [],
      audioError: null
    };
    const switched = bgAudio.buildLessonSwitchState(state, {
      sealedAt: '2026-12-25T10:10:00.000Z',
      url: 'https://www.bilibili.com/video/BV1?p=2',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
      title: 'P2 反向传播 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P2 反向传播',
      audioCardIds: ['audio-a1', 'audio-a2'],
      audioDurationMs: 91000,
      audioAnchor: '1:31',
      audioOperationId: 'op-b'
    });
    expect(switched.completed).toHaveLength(2);
    expect(switched.completed[0]).toMatchObject({ sessionId: 1 });
    const sealed = switched.completed[1]!;
    expect(sealed).toMatchObject({
      sessionId: 3,
      url: 'https://www.bilibili.com/video/BV1?p=1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: 4,
      audioCardIds: ['audio-a1', 'audio-a2'],
      audioCardId: 'audio-a1',
      audioDurationMs: 91000,
      audioAnchor: '1:31'
    });
    expect(sealed.cardIds).toEqual(['frame-1', 'frame-2', 'audio-a1', 'audio-a2']);

    const next = switched.state;
    expect(next.sessionId).toBe(4);
    expect(next.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(next.title).toBe('P2 反向传播 · 动手学深度学习v2');
    expect(next.cardIds).toEqual([]);
    expect(next.audioCardIds).toEqual([]);
    expect(next.audioCardId).toBeNull();
    expect(next.audioDurationMs).toBeNull();
    expect(next.capturedFrames).toBe(0);
    expect(next.completedSessions).toHaveLength(2);
    expect(next.audio).toMatchObject({ label: 'distill-audio-1', operationId: 'op-b' });
    expect(next.lastError).toContain('换讲');
  });

  it('buildLessonSwitchState stops audio when the recorder rotation fails', () => {
    const state = {
      active: true,
      sessionId: 1,
      url: 'https://example.com/a',
      lessonUrl: 'https://example.com/a',
      title: 'Lesson A',
      capturedFrames: 1,
      cardIds: ['frame-a'],
      completedSessions: [],
      audio: { active: true, label: 'distill-audio-1', ownerId: 'owner-1', operationId: 'op-a' }
    };
    const switched = bgAudio.buildLessonSwitchState(state, {
      sealedAt: '2026-12-25T10:10:00.000Z',
      url: 'https://example.com/b',
      lessonUrl: 'https://example.com/b',
      title: 'Lesson B',
      audioCardIds: ['audio-stopped'],
      audioStopped: true,
      audioError: '讲次切换时录音处理失败：boom'
    });
    expect(switched.state.audio).toBeNull();
    expect(switched.state.audioError).toContain('boom');
    expect(switched.completed[0]!.audioCardIds).toEqual(['audio-stopped']);
    expect(switched.completed[0]!.cardIds).toEqual(['frame-a', 'audio-stopped']);
    expect(switched.state.audioCardIds).toEqual([]);
  });

  it('mergeAudioCardIdsIntoAutoState attributes cardIds to the owning lesson session only', () => {
    const current = {
      sessionId: 2,
      cardIds: ['frame-2'],
      audioCardId: null,
      audioCardIds: [],
      completedSessions: [
        { sessionId: 1, cardIds: ['frame-1'], audioCardId: null, audioCardIds: [] }
      ]
    };
    const forLessonA = bgAudio.mergeAudioCardIdsIntoAutoState(current, 'auto-1', [
      'audio-a1',
      'audio-a2',
      'audio-a1'
    ]);
    expect(forLessonA).not.toBeNull();
    expect(forLessonA!.sessionId).toBe(2);
    expect(forLessonA!.audioCardIds).toEqual([]);
    expect(forLessonA!.cardIds).toEqual(['frame-2']);
    const completed = forLessonA!.completedSessions as Array<Record<string, unknown>>;
    expect(completed[0]!.audioCardIds).toEqual(['audio-a1', 'audio-a2']);
    expect(completed[0]!.cardIds).toEqual(['frame-1', 'audio-a1', 'audio-a2']);

    const forCurrent = bgAudio.mergeAudioCardIdsIntoAutoState(forLessonA, 'auto-2', ['audio-b1']);
    expect(forCurrent!.audioCardIds).toEqual(['audio-b1']);
    expect(forCurrent!.cardIds).toEqual(['frame-2', 'audio-b1']);

    expect(bgAudio.mergeAudioCardIdsIntoAutoState(current, null, ['audio-x'])).toBeNull();
    expect(bgAudio.mergeAudioCardIdsIntoAutoState(current, 'auto-99', ['audio-x'])).toBeNull();
  });

  it('collectAudioCardIds returns every successful roll cardId in segment order, deduped', () => {
    const result = {
      cardId: 'audio-a3',
      segments: [
        { segmentIndex: 2, ok: true, cardId: 'audio-a3' },
        { segmentIndex: 0, ok: true, cardId: 'audio-a1' },
        { segmentIndex: 1, ok: false, cardId: 'audio-failed', error: 'HTTP 500' },
        { segmentIndex: 1, ok: true, cardId: 'audio-a2' },
        { segmentIndex: 3, ok: true, cardId: 'audio-a1' }
      ]
    };
    expect(bgAudio.collectAudioCardIds(result)).toEqual(['audio-a1', 'audio-a2', 'audio-a3']);
    expect(bgAudio.audioCardIdsForEntry({ audioCardId: 'old', audioCardIds: ['new-1'] })).toEqual([
      'new-1',
      'old'
    ]);
    expect(bgAudio.mergeCardIds(['a', 'b'], ['b', 'c'], 'd')).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('v0.7.5 P0-6/P1-3 source wiring 门禁', () => {
  const backgroundSrc = read('extension/background.js');
  const offscreenSrc = read('extension/offscreen.js');

  it('P0-6: SPA switch rotates offscreen audio and rebinds Lesson B meta on the live stream', () => {
    for (const needle of [
      'SD_OFFSCREEN_ROTATE_LESSON',
      'minimalLessonPageInfo',
      'switchAutoLessonSession',
      'enrichSwitchedLessonContext',
      'async function rotateLessonAudioForSwitch(',
      'buildLessonSwitchState(latest, {',
      'lessonAudioIdentity(info)',
      'frozenLessonMeta',
      'finalMetaPatch',
      'currentRecordingCaptions',
      'currentRecordingLessonUrl'
    ]) {
      expect(backgroundSrc, `background.js missing ${needle}`).toContain(needle);
    }
    const switchStart = backgroundSrc.indexOf('async function switchAutoLessonSession(');
    const switchBody = backgroundSrc.slice(
      switchStart,
      backgroundSrc.indexOf('async function enrichSwitchedLessonContext(', switchStart)
    );
    const rotateCallIndex = switchBody.indexOf('rotateLessonAudioForSwitch(');
    const switchWriteIndex = switchBody.indexOf('buildLessonSwitchState(latest, {');
    expect(rotateCallIndex).toBeGreaterThan(0);
    expect(switchWriteIndex).toBeGreaterThan(rotateCallIndex);
    const runTickStart = backgroundSrc.indexOf('async function runAutoTick(');
    const runTickBody = backgroundSrc.slice(
      runTickStart,
      backgroundSrc.indexOf('async function handleAutoStart(')
    );
    expect(runTickBody.indexOf('switchAutoLessonSession(')).toBeGreaterThan(0);
    expect(runTickBody.indexOf('switchAutoLessonSession(')).toBeLessThan(
      runTickBody.indexOf('const pageInfo = await getPageInfo(')
    );
    expect(backgroundSrc).toContain('SD_BG_AUDIO_UPLOAD_SETTLED');
    expect(backgroundSrc).toContain('settleAudioUploadIntoAutoState');
    for (const needle of [
      "case 'SD_OFFSCREEN_ROTATE_LESSON'",
      'async function rotateLesson(',
      'snapshotRecordingUploadSource',
      'const lessonUploadChain = record.uploadChain',
      'record.uploadChain = Promise.resolve()',
      'record.segmentUploads = []',
      'record.segmentIndex = 0',
      'startNextRecorder(record)',
      'trackBackgroundUpload(',
      "type: 'SD_BG_AUDIO_UPLOAD_SETTLED'",
      'stale_lesson',
      'operationId !== active.operationId'
    ]) {
      expect(offscreenSrc, `offscreen.js missing ${needle}`).toContain(needle);
    }
    const rotateStart = offscreenSrc.indexOf('async function rotateLesson(');
    const rotateBody = offscreenSrc.slice(rotateStart, offscreenSrc.indexOf('function getState()'));
    expect(rotateBody).not.toContain('await record.uploadChain');
    expect(rotateBody.indexOf('startNextRecorder(record)')).toBeGreaterThan(0);
    expect(rotateBody.indexOf('startNextRecorder(record)')).toBeLessThan(
      rotateBody.indexOf('trackBackgroundUpload(')
    );
  });

  it('P1-3: stop drains in-flight ticks and promote blocks/collects all audio cardIds', () => {
    for (const needle of [
      'inFlightAutoTickPromise',
      'AUTO_STOP_DRAIN_TIMEOUT_MS',
      'autoFrameUploadsBySession',
      'lastStoppedAutoSession',
      'pendingFrameUploads',
      'pendingFrameCountForAutoState',
      "code: 'frame_upload_pending'",
      'drainInFlightAutoTick',
      'stoppingAutoSessionId = state.sessionId ?? null',
      'autoTickResultAcceptable(latest, sessionState.sessionId, stoppingAutoSessionId)',
      'settleAudioUploadIntoAutoState(latest, targetSessionId',
      'audioCardIds: sessionAudioCardIds',
      'audioCardIds: sessionAudioCardIds,',
      'withSliceCaptions(',
      "code: 'audio_upload_pending'",
      '仍有 ${pendingFrameCount} 张截图上传确认中',
      '立即重传'
    ]) {
      expect(backgroundSrc, `background.js missing ${needle}`).toContain(needle);
    }
    const stopStart = backgroundSrc.indexOf('async function handleAutoStop()');
    const stopBody = backgroundSrc.slice(
      stopStart,
      backgroundSrc.indexOf('async function handleAutoState()')
    );
    expect(stopBody.indexOf('await drainInFlightAutoTick()')).toBeGreaterThan(0);
    expect(stopBody.indexOf('await drainInFlightAutoTick()')).toBeLessThan(
      stopBody.indexOf('await handleRecordStop()')
    );
    for (const needle of [
      'uploadedCardIds(segments)',
      'sessionId: lessonSessionId',
      'uploaded: results'
    ]) {
      expect(offscreenSrc, `offscreen.js missing ${needle}`).toContain(needle);
    }
  });
});

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

function sessionLocalOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const matched = /^auto-(\d+)(?:-[A-Za-z0-9._-]+)?$/.exec(value.trim());
  return matched ? Number(matched[1]) : null;
}

function expectSessionLocal(value: unknown, localId: number): void {
  expect(sessionLocalOf(value)).toBe(localId);
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  };
}

interface PageInfoFixture {
  url: string;
  title: string;
  rawTitle: string;
  course: string;
  lessonTitle: string;
  t: number;
  duration: number;
  paused: boolean;
  playbackRate: number;
  captions: CaptionCue[];
  captionIntervals: Array<[number, number]>;
  captionsTruncated: boolean;
  captionCoverageSeconds: number;
  viewport: { width: number; height: number };
  dpr: number;
  videoCount: number;
  hasEmbeddedPlayer?: boolean;
  lessonHints: Record<string, unknown>;
}

interface OffscreenFixture {
  recording: JsonRecord | null;
  pendingUploads: number;
  pendingError: string | null;
  backgroundUploads: number;
  remainingBySessionId: Record<string, number> | null;
  backgroundUploadsBySessionId: Record<string, number> | null;
  lastCompleted: JsonRecord | null;
  stopResult: JsonRecord;
  rotateCardIds: string[];
  rotateSegments: JsonRecord[];
  retryResult: JsonRecord;
}

interface BackgroundModuleApi {
  autoTick: (expectedSessionId?: number | null) => Promise<unknown>;
  ensureFrameJournalReconciled: (
    options?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
}

interface TestGate {
  promise: Promise<void>;
  release: () => void;
  isPending: () => boolean;
}

interface BackgroundHarness {
  store: JsonRecord;
  tab: {
    id: number;
    url?: string;
    title: string;
    windowId: number;
    active: boolean;
  };
  page: PageInfoFixture;
  offscreen: OffscreenFixture;
  offscreenMessages: JsonRecord[];
  promoteBodies: JsonRecord[];
  captureBodies: JsonRecord[];
  contexts: JsonRecord[];
  captureCalls: number;
  storageSetCalls: number;
  fetchMock: ReturnType<typeof vi.fn>;
  send: (message: JsonRecord) => Promise<JsonRecord>;
  autoTick: BackgroundModuleApi['autoTick'];
  ensureFrameJournalReconciled: BackgroundModuleApi['ensureFrameJournalReconciled'];
  deferNextPageInfo: () => TestGate;
  deferNextRotate: () => TestGate;
  deferNextStop: () => TestGate;
  emitTabUpdated: (tabId: number, changeInfo: JsonRecord, tab?: JsonRecord) => void;
  emitTabRemoved: (tabId: number) => void;
  setPromoteOffline: (offline: boolean) => void;
  setContentAvailable: (available: boolean) => void;
  failNextStorageSets: (count: number, key?: string) => void;
  failNextStorageGets: (count: number, key?: string) => void;
  failStorageGetAtCall: (key: string, ordinal: number) => void;
  getStorageGetCount: (key: string) => number;
  loseNextRotate: () => void;
}

interface HarnessOptions {
  seed?: JsonRecord;
  pendingUploads?: number;
  pendingError?: string | null;
  offscreenContexts?: JsonRecord[];
  stopResult?: JsonRecord;
  backgroundUploads?: number;
  remainingBySessionId?: Record<string, number> | null;
  backgroundUploadsBySessionId?: Record<string, number> | null;
  promoteOffline?: boolean;
  idempotentCaptures?: Record<string, { cardId?: string; anchor?: string }>;
  failFirstJournalGets?: number;
  failFirstAutoStateGets?: number;
}

function defaultStopResult(overrides: JsonRecord = {}): JsonRecord {
  return {
    ok: true,
    label: 'distill-audio-test',
    operationId: 'op-stop',
    sessionId: 'auto-1',
    durationMs: 30000,
    segments: [],
    pendingUploads: 0,
    pendingError: null,
    upload: { ok: true, transport: 'websocket', cardId: null, anchor: null },
    error: null,
    ...overrides
  };
}

async function createBackgroundHarness(options: HarnessOptions = {}): Promise<BackgroundHarness> {
  const store: JsonRecord = {
    sd_settings: {
      receiverUrl: 'http://127.0.0.1:47821',
      token: 'tok-test',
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
    title: '动手学深度学习v2_哔哩哔哩_bilibili',
    windowId: 1,
    active: true
  };
  const page: PageInfoFixture = {
    url: tab.url,
    title: tab.title,
    rawTitle: tab.title,
    course: '动手学深度学习v2',
    lessonTitle: 'P1 卷积神经网络',
    t: 12,
    duration: 600,
    paused: false,
    playbackRate: 1,
    captions: [
      { from: 50, to: 54, text: 'A-cue-before' },
      { from: 110, to: 114, text: 'A-cue-1' },
      { from: 115, to: 119, text: 'A-cue-2' },
      { from: 125, to: 130, text: 'A-cue-after' }
    ],
    captionIntervals: [
      [50, 54],
      [110, 114],
      [115, 119],
      [125, 130]
    ],
    captionsTruncated: false,
    captionCoverageSeconds: 135,
    viewport: { width: 1280, height: 720 },
    dpr: 1,
    videoCount: 1,
    lessonHints: { partTitle: '卷积神经网络', collectionTitle: '动手学深度学习v2' }
  };
  const offscreen: OffscreenFixture = {
    recording: null,
    pendingUploads: options.pendingUploads ?? 0,
    pendingError: options.pendingError ?? null,
    backgroundUploads: options.backgroundUploads ?? 0,
    remainingBySessionId: options.remainingBySessionId ?? null,
    backgroundUploadsBySessionId: options.backgroundUploadsBySessionId ?? null,
    lastCompleted: null,
    stopResult: options.stopResult || defaultStopResult(),
    rotateCardIds: [],
    rotateSegments: [],
    retryResult: {
      ok: true,
      retried: 0,
      succeeded: 0,
      uploaded: [],
      pendingUploads: 0,
      pendingError: null
    }
  };
  const contexts = [...(options.offscreenContexts || [])];
  const offscreenMessages: JsonRecord[] = [];
  const promoteBodies: JsonRecord[] = [];
  const captureBodies: JsonRecord[] = [];
  const idempotentCaptures = options.idempotentCaptures || {};
  let captureCalls = 0;
  let storageSetCalls = 0;
  const storageSetFailureQueue: Array<{ key: string | null; remaining: number }> = [];
  const storageGetFailureQueue: Array<{ key: string | null; remaining: number }> = [
    ...(options.failFirstJournalGets
      ? [{ key: 'sd_auto_frame_journal', remaining: options.failFirstJournalGets }]
      : []),
    ...(options.failFirstAutoStateGets
      ? [{ key: 'sd_auto_capture', remaining: options.failFirstAutoStateGets }]
      : [])
  ];
  const storageGetCallCounts = new Map<string, number>();
  const storageGetOrdinalFailures = new Map<string, Set<number>>();
  let contentAvailable = true;
  let loseRotateOnce = false;
  const makeGate = (): TestGate => {
    let release = () => undefined;
    let pending = true;
    const promise = new Promise<void>((resolve) => {
      release = () => {
        pending = false;
        resolve();
      };
    });
    return {
      promise,
      release,
      isPending: () => pending
    };
  };
  let pageInfoGate: TestGate | null = null;
  let rotateGate: TestGate | null = null;
  let stopGate: TestGate | null = null;
  const updatedListeners: Array<(tabId: number, changeInfo: JsonRecord, tab: JsonRecord) => void> =
    [];
  const removedListeners: Array<(tabId: number) => void> = [];
  let promoteOffline = options.promoteOffline === true;

  const handleOffscreen = async (message: JsonRecord): Promise<JsonRecord> => {
    offscreenMessages.push(message);
    const type = String(message.type || '');
    if (type === 'SD_OFFSCREEN_PING') {
      return {
        ok: true,
        active: null,
        pendingUploads: offscreen.pendingUploads,
        remainingBySessionId: offscreen.remainingBySessionId,
        backgroundUploads: offscreen.backgroundUploads,
        backgroundUploadsBySessionId: offscreen.backgroundUploadsBySessionId
      };
    }
    if (type === 'SD_OFFSCREEN_START') {
      const meta = asRecord(message.meta);
      offscreen.recording = {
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
        // Start ten wall-seconds earlier so the first rotate slice covers a
        // stable, broad video-time window in these fake-clock tests.
        startedAt: new Date(Date.now() - 10000).toISOString(),
        mimeType: 'audio/webm;codecs=opus',
        monitor: { enabled: true },
        track: { kind: 'audio', readyState: 'live' }
      };
    }
    if (type === 'SD_OFFSCREEN_PATCH_META') return { ok: true };
    if (type === 'SD_OFFSCREEN_ROTATE_LESSON') {
      const previous = offscreen.recording || {};
      const nextOperationId = String(message.operationId || 'op-next');
      const nextMeta = asRecord(message.meta);
      offscreen.recording = {
        label: nextMeta.label,
        ownerId: message.ownerId,
        operationId: nextOperationId,
        meta: nextMeta,
        sessionId: nextMeta.sessionId || null
      };
      if (loseRotateOnce) {
        loseRotateOnce = false;
        throw new Error('ROTATE 回复丢失（模拟超时/断连）');
      }
      if (rotateGate) {
        const gate = rotateGate;
        rotateGate = null;
        await gate.promise;
      }
      return {
        ok: true,
        rotated: true,
        sessionId: previous.sessionId || null,
        previousOperationId: previous.operationId || null,
        nextOperationId,
        durationMs: 5000,
        anchor: '0:20',
        cardIds: offscreen.rotateCardIds,
        segments: offscreen.rotateSegments,
        allSegmentsOk: true,
        audioPending: offscreen.backgroundUploads > 0 || offscreen.pendingUploads > 0,
        backgroundUploads: offscreen.backgroundUploads,
        backgroundUploadsBySessionId: offscreen.backgroundUploadsBySessionId,
        pendingUploads: offscreen.pendingUploads,
        remainingBySessionId: offscreen.remainingBySessionId,
        pendingError: offscreen.pendingError
      };
    }
    if (type === 'SD_OFFSCREEN_STOP') {
      if (stopGate) {
        const gate = stopGate;
        stopGate = null;
        await gate.promise;
      }
      offscreen.recording = null;
      return {
        ...offscreen.stopResult,
        pendingUploads: offscreen.pendingUploads,
        remainingBySessionId: offscreen.remainingBySessionId,
        backgroundUploadsBySessionId: offscreen.backgroundUploadsBySessionId,
        pendingError: offscreen.pendingError
      };
    }
    if (type === 'SD_OFFSCREEN_STATE') {
      const active = offscreen.recording
        ? {
            label: offscreen.recording.label,
            ownerId: offscreen.recording.ownerId,
            tabId: 7,
            operationId: offscreen.recording.operationId,
            sessionId: offscreen.recording.sessionId,
            autoTrack: true,
            elapsedMs: 1000,
            bytesSoFar: 1000,
            segmentBytes: 0,
            segmentIndex: 0,
            recorderState: 'recording',
            trackReadyState: 'live',
            mimeType: 'audio/webm;codecs=opus',
            monitor: { enabled: true },
            uploading: false
          }
        : null;
      return {
        ok: true,
        starting: null,
        active,
        pendingUploads: offscreen.pendingUploads,
        remainingBySessionId: offscreen.remainingBySessionId,
        pendingError: offscreen.pendingError,
        backgroundUploads: offscreen.backgroundUploads,
        backgroundUploadsBySessionId: offscreen.backgroundUploadsBySessionId,
        lastCompleted: offscreen.lastCompleted
      };
    }
    if (type === 'SD_OFFSCREEN_RETRY_PENDING') {
      offscreen.pendingUploads = Number(offscreen.retryResult.pendingUploads) || 0;
      if (offscreen.retryResult.remainingBySessionId !== undefined) {
        offscreen.remainingBySessionId =
          (offscreen.retryResult.remainingBySessionId as Record<string, number> | null) ?? null;
      }
      offscreen.pendingError =
        typeof offscreen.retryResult.pendingError === 'string'
          ? offscreen.retryResult.pendingError
          : null;
      return {
        ...offscreen.retryResult,
        pendingUploads: offscreen.pendingUploads,
        remainingBySessionId: offscreen.remainingBySessionId,
        backgroundUploads: offscreen.backgroundUploads,
        backgroundUploadsBySessionId: offscreen.backgroundUploadsBySessionId,
        pendingError: offscreen.pendingError
      };
    }
    if (type === 'SD_OFFSCREEN_ABORT') return { ok: true };
    return { ok: false, error: `unknown offscreen message ${type}` };
  };

  const handleContent = (message: JsonRecord): JsonRecord => {
    const type = String(message.type || '');
    if (!contentAvailable) throw new Error('content script unavailable');
    if (type === 'SD_CONTENT_PING') return { ok: true };
    if (type === 'SD_CONTENT_PAGE_INFO') {
      const includeCaptions = message.includeCaptions === true;
      return {
        ok: true,
        info: {
          ...page,
          ...(includeCaptions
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
            videoStart: 0,
            videoEnd: 1000,
            wallStartMs: now - 120000,
            wallEndMs: now + 60000,
            playbackRate: 1,
            paused: false
          }
        ]
      };
    }
    if (type === 'SD_CONTENT_EXTRACT_CAPTIONS') {
      return {
        ok: true,
        url: page.url,
        captions: page.captions,
        captionIntervals: page.captionIntervals,
        captionsTruncated: page.captionsTruncated,
        captionCoverageSeconds: page.captionCoverageSeconds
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
      const operationId = typeof body.operationId === 'string' ? body.operationId : '';
      const replay = operationId ? idempotentCaptures[operationId] : null;
      if (replay) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            cardId: replay.cardId || `frame-${captureCalls}`,
            anchor: replay.anchor || `0:${10 + captureCalls}`,
            idempotent_replay: true
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          ok: true,
          cardId: `frame-${captureCalls}`,
          anchor: `0:${10 + captureCalls}`
        })
      );
    }
    if (url.endsWith('/api/tasks/promote')) {
      const body =
        init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
      promoteBodies.push(body);
      if (promoteOffline) return Promise.reject(new Error('StudyDesk offline'));
      return Promise.resolve(
        jsonResponse({
          ok: true,
          task: { id: `task-${promoteBodies.length}`, title: 'web distill' }
        })
      );
    }
    return Promise.resolve(jsonResponse({ ok: true }));
  });

  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
  > = [];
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
      sendMessage: async (_tabId: number, message: JsonRecord) => {
        if (message && message.type === 'SD_CONTENT_PAGE_INFO' && pageInfoGate) {
          const gate = pageInfoGate;
          pageInfoGate = null;
          await gate.promise;
        }
        return handleContent(message);
      },
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAAA',
      onUpdated: {
        addListener: (fn: (tabId: number, changeInfo: JsonRecord, tab: JsonRecord) => void) => {
          updatedListeners.push(fn);
        }
      },
      onRemoved: {
        addListener: (fn: (tabId: number) => void) => {
          removedListeners.push(fn);
        }
      }
    },
    windows: { get: async () => ({ focused: true }) },
    scripting: {
      executeScript: async () => {
        if (!contentAvailable) throw new Error('Cannot access contents of the page');
        return [{ result: null }];
      }
    },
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
        get: async (key: string) => {
          const ordinal = (storageGetCallCounts.get(key) || 0) + 1;
          storageGetCallCounts.set(key, ordinal);
          const forcedOrdinals = storageGetOrdinalFailures.get(key);
          if (forcedOrdinals && forcedOrdinals.has(ordinal)) {
            forcedOrdinals.delete(ordinal);
            throw new Error(`storage.get failed (${key})`);
          }
          const failure = storageGetFailureQueue.find(
            (item) => item.remaining > 0 && (item.key === null || item.key === key)
          );
          if (failure) {
            failure.remaining -= 1;
            throw new Error(`storage.get failed (${key})`);
          }
          return { [key]: store[key] };
        },
        set: async (patch: JsonRecord) => {
          storageSetCalls += 1;
          const keys = Object.keys(patch);
          const failure = storageSetFailureQueue.find(
            (rule) => rule.remaining > 0 && (rule.key === null || keys.includes(rule.key))
          );
          if (failure) {
            failure.remaining -= 1;
            throw new Error('QUOTA_BYTES quota exceeded');
          }
          Object.assign(store, patch);
        }
      }
    }
  };

  vi.resetModules();
  vi.stubGlobal('chrome', chromeMock);
  vi.stubGlobal('fetch', fetchMock);
  const moduleApi =
    (await import('../../extension/background.js')) as unknown as BackgroundModuleApi;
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

  const deferNextPageInfo = () => {
    const gate = makeGate();
    pageInfoGate = gate;
    return gate;
  };
  const deferNextRotate = () => {
    const gate = makeGate();
    rotateGate = gate;
    return gate;
  };
  const deferNextStop = () => {
    const gate = makeGate();
    stopGate = gate;
    return gate;
  };
  const emitTabUpdated = (tabId: number, changeInfo: JsonRecord, updatedTab?: JsonRecord) => {
    const payload = updatedTab || { ...tab };
    for (const listener of updatedListeners) listener(tabId, changeInfo, payload);
  };
  const emitTabRemoved = (tabId: number) => {
    for (const listener of removedListeners) listener(tabId);
  };

  return {
    store,
    tab,
    page,
    offscreen,
    offscreenMessages,
    promoteBodies,
    captureBodies,
    contexts,
    get captureCalls() {
      return captureCalls;
    },
    get storageSetCalls() {
      return storageSetCalls;
    },
    fetchMock,
    send,
    autoTick: moduleApi.autoTick,
    ensureFrameJournalReconciled: moduleApi.ensureFrameJournalReconciled,
    deferNextPageInfo,
    deferNextRotate,
    deferNextStop,
    emitTabUpdated,
    emitTabRemoved,
    setPromoteOffline: (offline: boolean) => {
      promoteOffline = offline;
    },
    setContentAvailable: (available: boolean) => {
      contentAvailable = available;
    },
    failNextStorageSets: (count: number, key?: string) => {
      const numeric = Math.max(0, Math.floor(Number(count) || 0));
      if (numeric === 0) {
        if (key) {
          for (let index = storageSetFailureQueue.length - 1; index >= 0; index -= 1) {
            if (storageSetFailureQueue[index]!.key === key) {
              storageSetFailureQueue.splice(index, 1);
            }
          }
        } else {
          storageSetFailureQueue.length = 0;
        }
        return;
      }
      storageSetFailureQueue.push({ key: key || null, remaining: numeric });
    },
    failNextStorageGets: (count: number, key?: string) => {
      storageGetFailureQueue.push({
        key: key || null,
        remaining: Math.max(0, Math.floor(Number(count) || 0))
      });
    },
    failStorageGetAtCall: (key: string, ordinal: number) => {
      const set = storageGetOrdinalFailures.get(key) || new Set<number>();
      set.add(Math.floor(Number(ordinal) || 0));
      storageGetOrdinalFailures.set(key, set);
    },
    getStorageGetCount: (key: string) => storageGetCallCounts.get(key) || 0,
    loseNextRotate: () => {
      loseRotateOnce = true;
    }
  };
}

interface OffscreenTestMediaRecorder {
  state: string;
  mimeType: string;
  startCount: number;
  chunks: string[];
  emitChunk: (text: string) => void;
}

interface OffscreenTestSocket {
  url: string;
  startMeta: JsonRecord | null;
  pendingEnd: boolean;
  responded: boolean;
  respondSaved: (cardId: string, anchor?: string) => void;
}

interface OffscreenTestHarness {
  send: (message: JsonRecord) => Promise<JsonRecord>;
  state: () => Promise<JsonRecord>;
  messages: JsonRecord[];
  recorders: OffscreenTestMediaRecorder[];
  sockets: OffscreenTestSocket[];
  uploadBehavior: Map<string, 'defer' | 'success' | 'fail'>;
  uploadCardIds: Map<string, string>;
  emitChunk: (recorderIndex: number, text: string) => void;
  waitFor: (predicate: () => boolean) => Promise<void>;
}

function createOffscreenHarness(): OffscreenTestHarness {
  const listeners: Array<
    (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown
  > = [];
  const messages: JsonRecord[] = [];
  const sockets: OffscreenTestSocket[] = [];
  const uploadBehavior = new Map<string, 'defer' | 'success' | 'fail'>();
  const uploadCardIds = new Map<string, string>();
  let liveUploadConfig: JsonRecord | null = null;

  class TestMediaRecorder {
    static isTypeSupported() {
      return true;
    }

    state = 'inactive';
    mimeType: string;
    startCount = 0;
    chunks: string[] = [];
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor(_stream: unknown, options?: { mimeType?: string }) {
      this.mimeType = options?.mimeType || 'audio/webm;codecs=opus';
      recorders.push(this);
    }

    start() {
      this.state = 'recording';
      this.startCount += 1;
    }

    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      queueMicrotask(() => this.onstop?.());
    }

    emitChunk(text: string) {
      const blob = new Blob([text], { type: this.mimeType });
      this.chunks.push(text);
      this.ondataavailable?.({ data: blob });
    }
  }
  const recorders: TestMediaRecorder[] = [];

  class TestWebSocket {
    url: string;
    readyState = 0;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    startMeta: JsonRecord | null = null;
    pendingEnd = false;
    responded = false;
    sessionId = '';

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
      });
    }

    private emitMessage(payload: JsonRecord) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }

    private finishUpload() {
      const behavior = uploadBehavior.get(this.sessionId) || 'success';
      if (behavior === 'defer') {
        this.pendingEnd = true;
        return;
      }
      this.pendingEnd = false;
      this.responded = true;
      if (behavior === 'fail') {
        this.emitMessage({ type: 'error', error: '慢上传失败' });
        return;
      }
      this.emitMessage({
        type: 'saved',
        cardId: uploadCardIds.get(this.sessionId) || `audio-${this.sessionId}`,
        anchor: '0:01'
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
        this.sessionId = String(this.startMeta.sessionId || '');
        queueMicrotask(() => this.emitMessage({ type: 'started' }));
        return;
      }
      if (parsed.type === 'end') {
        this.pendingEnd = true;
        queueMicrotask(() => this.finishUpload());
      }
    }

    respondSaved(cardId: string, anchor = '0:01') {
      this.pendingEnd = false;
      this.responded = true;
      this.emitMessage({ type: 'saved', cardId, anchor });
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
        messages.push(message);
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
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => stream
    }
  });
  vi.stubGlobal('MediaRecorder', TestMediaRecorder);
  vi.stubGlobal('AudioContext', TestAudioContext);
  vi.stubGlobal('WebSocket', TestWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ error: 'binary fallback failed' })
    }))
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

  const state = () => send({ type: 'SD_OFFSCREEN_STATE' });
  const emitChunk = (recorderIndex: number, text: string) => {
    recorders[recorderIndex]!.emitChunk(text);
  };
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (predicate()) return;
      await sleep(5);
    }
    throw new Error('offscreen condition timeout');
  };

  return {
    send,
    state,
    messages,
    recorders,
    sockets,
    uploadBehavior,
    uploadCardIds,
    emitChunk,
    waitFor
  };
}

function makeCompletedAutoState(overrides: JsonRecord = {}): JsonRecord {
  return {
    active: false,
    sessionId: 4,
    tabId: 7,
    windowId: 1,
    url: 'https://www.bilibili.com/video/BV1?p=1',
    lessonUrl: 'https://www.bilibili.com/video/BV1?p=1',
    title: 'P1 卷积神经网络 · 动手学深度学习v2',
    course: '动手学深度学习v2',
    lessonTitle: 'P1 卷积神经网络',
    intervalSeconds: 3,
    withAudio: true,
    smartFrameDedup: true,
    dedupSensitivity: 'medium',
    autoPromote: true,
    audio: null,
    audioLabel: 'distill-audio-1',
    audioError: null,
    audioCardId: 'audio-1',
    audioCardIds: ['audio-1'],
    audioAnchor: null,
    audioDurationMs: 12000,
    audioPending: true,
    audioStoppedAt: '2026-12-25T10:00:00.000Z',
    startedAt: '2026-12-25T09:59:00.000Z',
    stoppedAt: '2026-12-25T10:00:00.000Z',
    lastCaptureAt: '2026-12-25T09:59:50.000Z',
    lastTickAt: '2026-12-25T09:59:50.000Z',
    lastCaptureT: 12,
    lastFrameSignature: null,
    capturedFrames: 2,
    skippedDuplicates: 0,
    failedFrames: 0,
    discardedFrames: 0,
    recentThumbs: [],
    cardIds: ['frame-1', 'frame-2'],
    completedSessions: [],
    lastError: null,
    lastCardId: 'frame-2',
    lastAnchor: '0:12',
    promotedAt: null,
    promotedTaskId: null,
    promotedTaskIds: [],
    promotedTask: null,
    promotedFrameCount: 0,
    promotedSessionId: null,
    ...overrides
  };
}

describe('v0.7.5 统一蒸馏行为回归（background 消息级）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('P0-6 SPA switch seals Lesson A audio under A metadata and tags Lesson B audio under B', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-1',
      intervalSeconds: 3,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const sessionA = Number(asRecord(started.state).sessionId);
    expect(sessionA).toBe(1);
    expect(Number(asRecord(started.state).capturedFrames)).toBe(1);

    // Let background's delayed caption patch fetch Lesson A's caption cues.
    await sleep(1250);
    const lessonACaptions = harness.page.captions;

    // SPA switch: tab + page are now Lesson B.
    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [
      { from: 100, to: 104, text: 'B-cue-1' },
      { from: 110, to: 114, text: 'B-cue-2' }
    ];
    harness.page.captionIntervals = [
      [100, 104],
      [110, 114]
    ];
    harness.offscreen.rotateCardIds = ['audio-a1', 'audio-a2'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' },
      { segmentIndex: 1, ok: true, cardId: 'audio-a2', anchor: '0:20' }
    ];
    harness.offscreen.stopResult = defaultStopResult({
      operationId: 'op-b',
      sessionId: 'auto-2',
      durationMs: 4000,
      segments: [
        { segmentIndex: 0, ok: true, cardId: 'audio-b1', anchor: '0:30' },
        { segmentIndex: 1, ok: true, cardId: 'audio-b2', anchor: '0:35' }
      ],
      upload: { ok: true, transport: 'websocket', cardId: 'audio-b2', anchor: '0:35' }
    });

    await harness.autoTick(sessionA);
    // Lesson A is settled (no audio pending) -> auto-archive immediately
    // promotes it into StudyDesk's pending-distill queue while B records.
    await waitUntil(() => harness.promoteBodies.length === 1);
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return Array.isArray(current.completedSessions) && current.completedSessions.length === 0;
    });

    const rotate = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON'
    );
    expect(rotate).toBeTruthy();
    const rotateMeta = asRecord(rotate && rotate.meta);
    expect(rotateMeta.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(rotateMeta.title).toBe('P2 · 动手学深度学习v2');
    expect(rotateMeta.course).toBe('动手学深度学习v2');
    expect(rotateMeta.lessonTitle).toBe('P2 · 动手学深度学习v2');
    expect(rotateMeta.captions).toBeNull();
    expectSessionLocal(rotateMeta.sessionId, 2);
    const frozenLesson = asRecord(rotate && rotate.frozenLessonMeta);
    expectSessionLocal(frozenLesson.sessionId, 1);
    expect(frozenLesson.url).toBe('https://www.bilibili.com/video/BV1');
    expect(frozenLesson.captions).toEqual(lessonACaptions);
    const finalPatch = asRecord(rotate && rotate.finalMetaPatch);
    expect(finalPatch.captions).toEqual(lessonACaptions);
    expect(JSON.stringify(finalPatch.captions)).not.toContain('B-cue');
    const bPatch = harness.offscreenMessages.find(
      (message) =>
        message.type === 'SD_OFFSCREEN_PATCH_META' &&
        message.operationId === (rotate && rotate.operationId)
    );
    expect(bPatch).toBeTruthy();
    const bPatchBody = asRecord(bPatch && bPatch.patch);
    expect(bPatchBody.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(bPatchBody.title).toBe('P2 反向传播 · 动手学深度学习v2');
    expect(bPatchBody.captions).toEqual(harness.page.captions);

    const afterSwitch = asRecord(harness.store.sd_auto_capture);
    expect(afterSwitch.sessionId).toBe(2);
    expect(afterSwitch.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(afterSwitch.title).toBe('P2 反向传播 · 动手学深度学习v2');
    expect(afterSwitch.audioCardIds).toEqual([]);
    expect(asRecord(afterSwitch.audio).operationId).toBe(rotate && rotate.operationId);
    expect(afterSwitch.completedSessions).toEqual([]);
    const sealedSessions = Array.isArray(afterSwitch.sealedSessions)
      ? afterSwitch.sealedSessions
      : [];
    expect(sealedSessions).toHaveLength(1);
    const sealed = asRecord(sealedSessions[0]);
    expect(sealed.sessionId).toBe(1);
    expect(sealed.url).toBe('https://www.bilibili.com/video/BV1?p=1');
    expect(sealed.audioCardIds).toEqual(['audio-a1', 'audio-a2']);
    expect(sealed.cardIds).toEqual(['frame-1', 'audio-a1', 'audio-a2']);
    expect(sealed.archiveStatus).toBe('promoted');
    expect(sealed.archiveTaskId).toBe('task-1');

    const stopRes = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopRes.ok).toBe(true);
    const finalState = asRecord(stopRes.state);
    expect(finalState.audioCardIds).toEqual(['audio-b1', 'audio-b2']);
    expect(finalState.cardIds).toEqual(['frame-2', 'audio-b1', 'audio-b2']);
    expect(finalState.completedSessions).toEqual([]);

    expect(harness.promoteBodies).toHaveLength(2);
    const [lessonABody, lessonBBody] = harness.promoteBodies;
    expectSessionLocal(lessonABody!.sessionId, 1);
    expect(lessonABody!.courseUrl).toBe('https://www.bilibili.com/video/BV1');
    expect(lessonABody!.cardIds).toEqual(['frame-1', 'audio-a1', 'audio-a2']);
    expect(lessonABody!.audioCardIds).toEqual(['audio-a1', 'audio-a2']);
    expect(asRecord(lessonABody!.autoCapture).audioCardIds).toEqual(['audio-a1', 'audio-a2']);
    expectSessionLocal(lessonBBody!.sessionId, 2);
    expect(lessonBBody!.courseUrl).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(lessonBBody!.cardIds).toEqual(['frame-2', 'audio-b1', 'audio-b2']);
    expect(lessonBBody!.audioCardIds).toEqual(['audio-b1', 'audio-b2']);
    expect(asRecord(lessonBBody!.autoCapture).audioCardIds).toEqual(['audio-b1', 'audio-b2']);
    expect(asRecord(lessonBBody!.autoCapture).withAudio).toBe(true);
  });

  it('P0-6 sends ROTATE_LESSON before a slow Lesson B page/caption query resolves', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-immediate-rotate',
      intervalSeconds: 3,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const sessionA = Number(asRecord(started.state).sessionId);
    await sleep(1250);
    const lessonACaptions = harness.page.captions;

    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
    harness.tab.title = '动手学深度学习v2_哔哩哔哩_bilibili';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-slow-page' }];
    harness.page.captionIntervals = [[100, 104]];

    const pageInfoGate = harness.deferNextPageInfo();
    const tickPromise = harness.autoTick(sessionA);
    let rotate: JsonRecord | undefined;
    for (let attempt = 0; attempt < 200 && !rotate; attempt += 1) {
      rotate = harness.offscreenMessages.find(
        (message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON'
      );
      if (!rotate) await sleep(5);
    }
    expect(rotate).toBeTruthy();
    expect(pageInfoGate.isPending()).toBe(true);
    expectSessionLocal(harness.offscreen.recording?.sessionId, 2);
    const rotateMeta = asRecord(rotate && rotate.meta);
    expect(rotateMeta.title).toBe('P2 · 动手学深度学习v2');
    expect(rotateMeta.captions).toBeNull();
    const frozenA = asRecord(rotate && rotate.frozenLessonMeta);
    expectSessionLocal(frozenA.sessionId, 1);
    expect(frozenA.captions).toEqual(lessonACaptions);
    expect(JSON.stringify(frozenA.captions)).not.toContain('B-cue-slow-page');
    expect(
      harness.offscreenMessages.some(
        (message) =>
          message.type === 'SD_OFFSCREEN_PATCH_META' &&
          message.operationId === (rotate && rotate.operationId)
      )
    ).toBe(false);

    let switched = asRecord(harness.store.sd_auto_capture);
    for (let attempt = 0; attempt < 100 && Number(switched.sessionId) !== 2; attempt += 1) {
      await sleep(5);
      switched = asRecord(harness.store.sd_auto_capture);
    }
    expect(Number(switched.sessionId)).toBe(2);
    expect(switched.title).toBe('P2 · 动手学深度学习v2');

    pageInfoGate.release();
    await tickPromise;
    const bPatch = harness.offscreenMessages.find(
      (message) =>
        message.type === 'SD_OFFSCREEN_PATCH_META' &&
        message.operationId === (rotate && rotate.operationId)
    );
    expect(asRecord(bPatch && bPatch.patch).captions).toEqual(harness.page.captions);
    expect(asRecord(harness.store.sd_auto_capture).title).toBe('P2 反向传播 · 动手学深度学习v2');
    await harness.send({ type: 'SD_BG_AUTO_STOP' });
  });

  it('P0-6 delayed Lesson A upload settlement stays on A while Lesson B is active', async () => {
    const harness = await createBackgroundHarness({ backgroundUploads: 1 });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-delayed-a-upload',
      intervalSeconds: 3,
      withAudio: true,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const sessionA = Number(asRecord(started.state).sessionId);
    await sleep(1250);

    harness.tab.url = 'https://www.bilibili.com/video/BV1?p=2';
    harness.page.url = harness.tab.url;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    await harness.autoTick(sessionA);

    const duringA = asRecord(harness.store.sd_auto_capture);
    const completedA = asRecord(
      (Array.isArray(duringA.completedSessions) ? duringA.completedSessions : [])[0]
    );
    expect(duringA.sessionId).toBe(2);
    expect(completedA.sessionId).toBe(1);
    expect(completedA.audioPending).toBe(true);
    expect(duringA.cardIds).toEqual(['frame-2']);
    expect(duringA.audioCardIds).toEqual([]);

    harness.offscreen.backgroundUploads = 0;
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: true,
        sessionId: 'auto-1',
        operationId: 'op-a-delayed',
        durationMs: 5100,
        anchor: '0:05',
        allSegmentsOk: true,
        pendingUploads: 0,
        pendingError: null,
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a-delayed', anchor: '0:05' }]
      },
      pendingUploads: 0,
      pendingError: null,
      backgroundUploads: 0
    });

    const afterA = asRecord(harness.store.sd_auto_capture);
    const settledA = asRecord(
      (Array.isArray(afterA.completedSessions) ? afterA.completedSessions : [])[0]
    );
    expect(afterA.sessionId).toBe(2);
    expect(afterA.cardIds).toEqual(['frame-2']);
    expect(afterA.audioCardIds).toEqual([]);
    expect(settledA.audioPending).toBe(false);
    expect(settledA.audioCardIds).toEqual(['audio-a-delayed']);
    expect(settledA.cardIds).toEqual(['frame-1', 'audio-a-delayed']);
    expect(settledA.audioDurationMs).toBe(5100);
    harness.offscreen.stopResult = defaultStopResult({
      sessionId: 'auto-2',
      operationId: 'op-b',
      segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-b-after-a', anchor: '0:09' }],
      upload: { ok: true, transport: 'websocket', cardId: 'audio-b-after-a', anchor: '0:09' }
    });
    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    const finalState = asRecord(stopped.state);
    expect(finalState.sessionId).toBe(2);
    expect(finalState.audioCardIds).toEqual(['audio-b-after-a']);
    expect(finalState.cardIds).toEqual(['frame-2', 'audio-b-after-a']);
    const finalA = asRecord(
      (Array.isArray(finalState.completedSessions) ? finalState.completedSessions : [])[0]
    );
    expect(finalA.audioCardIds).toEqual(['audio-a-delayed']);
    expect(finalA.cardIds).toEqual(['frame-1', 'audio-a-delayed']);
  });

  it('P0-6 failed Lesson A background upload enters pending audio without touching Lesson B', async () => {
    const lessonA = {
      sessionId: 1,
      url: 'https://www.bilibili.com/video/BV1?p=1',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P1 卷积神经网络',
      capturedFrames: 1,
      cardIds: ['frame-a'],
      audioCardIds: [],
      audioCardId: null,
      audioPending: true
    };
    const seeded = makeCompletedAutoState({
      sessionId: 2,
      url: 'https://www.bilibili.com/video/BV1?p=2',
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
      title: 'P2 反向传播 · 动手学深度学习v2',
      lessonTitle: 'P2 反向传播',
      audio: null,
      audioPending: false,
      audioCardId: null,
      audioCardIds: [],
      audioDurationMs: null,
      cardIds: ['frame-b'],
      capturedFrames: 1,
      completedSessions: [lessonA]
    });
    const harness = await createBackgroundHarness({
      seed: { sd_auto_capture: seeded },
      offscreenContexts: [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      pendingUploads: 1,
      pendingError: '慢上传失败'
    });

    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: false,
        sessionId: 'auto-1',
        operationId: 'op-a-failed',
        durationMs: 5000,
        anchor: null,
        allSegmentsOk: false,
        pendingForSession: 1,
        pendingUploads: 1,
        pendingError: '慢上传失败',
        segments: [{ segmentIndex: 0, ok: false, error: '慢上传失败' }]
      },
      pendingUploads: 1,
      pendingError: '慢上传失败',
      backgroundUploads: 0
    });

    const pending = asRecord(harness.store.sd_pending_audio_segments);
    expect(pending.count).toBe(1);
    expect(pending.lastError).toBe('慢上传失败');
    const afterFailure = asRecord(harness.store.sd_auto_capture);
    expect(afterFailure.sessionId).toBe(2);
    expect(afterFailure.cardIds).toEqual(['frame-b']);
    const failedA = asRecord(
      (Array.isArray(afterFailure.completedSessions) ? afterFailure.completedSessions : [])[0]
    );
    expect(failedA.audioPending).toBe(true);
    expect(failedA.cardIds).toEqual(['frame-a']);
    expect(failedA.audioError).toBe('慢上传失败');

    const blocked = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(blocked.ok).toBe(false);
    expect(blocked.code, JSON.stringify(blocked)).toBe('audio_upload_pending');
    expect(blocked.pendingUploads).toBe(1);
    expect(harness.promoteBodies).toHaveLength(0);
  });

  it('P0-6 offscreen starts Lesson B recorder while Lesson A upload is still deferred', async () => {
    const off = createOffscreenHarness();
    off.uploadBehavior.set('auto-1', 'defer');
    off.uploadCardIds.set('auto-2', 'audio-b-fast');
    const captionsA = [{ from: 10, to: 14, text: 'A-frozen-cue' }];
    const captionsB = [{ from: 200, to: 204, text: 'B-fresh-cue' }];

    const started = await off.send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-1',
      tabId: 7,
      label: 'distill-audio-test',
      ownerId: 'owner-7',
      operationId: 'op-a',
      segmentOperationIdPrefix: 'op-a',
      meta: {
        sessionId: 'auto-1',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1 卷积神经网络 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 卷积神经网络',
        captions: captionsA,
        captionIntervals: [[10, 14]],
        t: 10
      },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-test' }
    });
    expect(started.ok).toBe(true);
    off.emitChunk(0, 'AUDIO-A-MARKER');

    const rotated = await off.send({
      type: 'SD_OFFSCREEN_ROTATE_LESSON',
      ownerId: 'owner-7',
      tabId: 7,
      url: 'https://www.bilibili.com/video/BV1?p=2',
      frozenLessonMeta: {
        sessionId: 'auto-1',
        operationId: 'op-a',
        label: 'distill-audio-test',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1 卷积神经网络 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 卷积神经网络',
        captions: captionsA,
        captionIntervals: [[10, 14]]
      },
      finalMetaPatch: {
        captions: captionsA,
        captionIntervals: [[10, 14]],
        captionCoverageSeconds: 4
      },
      operationId: 'op-b',
      segmentOperationIdPrefix: 'op-b',
      meta: {
        label: 'distill-audio-test',
        sessionId: 'auto-2',
        url: 'https://www.bilibili.com/video/BV1?p=2',
        title: 'P2 反向传播 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P2 反向传播',
        captions: captionsB,
        captionIntervals: [[200, 204]],
        t: 200
      }
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.rotated).toBe(true);
    expect(rotated.audioPending).toBe(true);
    expect(off.recorders).toHaveLength(2);
    expect(off.recorders[0]!.state).toBe('inactive');
    expect(off.recorders[1]!.state).toBe('recording');
    expect(off.recorders[1]!.startCount).toBe(1);

    await off.waitFor(() =>
      off.sockets.some((socket) => socket.startMeta && socket.startMeta.sessionId === 'auto-1')
    );
    const aSocket = off.sockets.find(
      (socket) => socket.startMeta && socket.startMeta.sessionId === 'auto-1'
    )!;
    await off.waitFor(() => aSocket.pendingEnd);
    expect(aSocket.responded).toBe(false);
    expect(aSocket.startMeta!.url).toBe('https://www.bilibili.com/video/BV1?p=1');
    expect(aSocket.startMeta!.captions).toEqual(captionsA);

    off.emitChunk(1, 'AUDIO-B-MARKER');
    expect(off.recorders[1]!.chunks).toContain('AUDIO-B-MARKER');
    expect(off.recorders[1]!.state).toBe('recording');
    expect(aSocket.responded).toBe(false);

    aSocket.respondSaved('audio-a-slow', '0:10');
    await off.waitFor(() =>
      off.messages.some(
        (message) =>
          message.type === 'SD_BG_AUDIO_UPLOAD_SETTLED' &&
          asRecord(message.result).sessionId === 'auto-1'
      )
    );
    const settledA = off.messages.find(
      (message) =>
        message.type === 'SD_BG_AUDIO_UPLOAD_SETTLED' &&
        asRecord(message.result).sessionId === 'auto-1'
    );
    expect(asRecord(settledA && settledA.result).cardIds).toEqual(['audio-a-slow']);

    const stopped = await off.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-7',
      finalMetaPatch: {
        captions: captionsB,
        captionIntervals: [[200, 204]],
        captionCoverageSeconds: 4
      }
    });
    expect(stopped.ok).toBe(true);
    expect(stopped.sessionId).toBe('auto-2');
    expect(asRecord(stopped.upload).cardId).toBe('audio-b-fast');
    const bSocket = off.sockets.find(
      (socket) => socket.startMeta && socket.startMeta.sessionId === 'auto-2'
    )!;
    expect(bSocket.startMeta!.url).toBe('https://www.bilibili.com/video/BV1?p=2');
    expect(bSocket.startMeta!.captions).toEqual(captionsB);
  });

  it('P0-6 offscreen keeps a failed Lesson A slice in pending retry with frozen metadata', async () => {
    const off = createOffscreenHarness();
    off.uploadBehavior.set('auto-1', 'fail');
    const captionsA = [{ from: 10, to: 14, text: 'A-frozen-retry-cue' }];
    const captionsB = [{ from: 300, to: 304, text: 'B-active-cue' }];

    await off.send({
      type: 'SD_OFFSCREEN_START',
      streamId: 'stream-2',
      tabId: 7,
      label: 'distill-audio-retry',
      ownerId: 'owner-7',
      operationId: 'op-a-fail',
      segmentOperationIdPrefix: 'op-a-fail',
      meta: {
        sessionId: 'auto-1',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1 冻结失败讲次 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 冻结失败讲次',
        captions: captionsA,
        captionIntervals: [[10, 14]],
        t: 10
      },
      config: { receiverUrl: 'http://127.0.0.1:47821', token: 'tok-test' }
    });
    off.emitChunk(0, 'AUDIO-A-FAIL-MARKER');
    await off.send({
      type: 'SD_OFFSCREEN_ROTATE_LESSON',
      ownerId: 'owner-7',
      tabId: 7,
      url: 'https://www.bilibili.com/video/BV1?p=2',
      frozenLessonMeta: {
        sessionId: 'auto-1',
        operationId: 'op-a-fail',
        label: 'distill-audio-retry',
        url: 'https://www.bilibili.com/video/BV1?p=1',
        title: 'P1 冻结失败讲次 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 冻结失败讲次',
        captions: captionsA,
        captionIntervals: [[10, 14]]
      },
      finalMetaPatch: {
        captions: captionsA,
        captionIntervals: [[10, 14]],
        captionCoverageSeconds: 4
      },
      operationId: 'op-b',
      segmentOperationIdPrefix: 'op-b',
      meta: {
        label: 'distill-audio-retry',
        sessionId: 'auto-2',
        url: 'https://www.bilibili.com/video/BV1?p=2',
        title: 'P2 正在录制 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P2 正在录制',
        captions: captionsB,
        captionIntervals: [[300, 304]],
        t: 300
      }
    });
    expect(off.recorders[1]!.state).toBe('recording');

    let stateAfterFailure = await off.state();
    for (
      let attempt = 0;
      attempt < 200 && Number(stateAfterFailure.pendingUploads) !== 1;
      attempt += 1
    ) {
      await sleep(5);
      stateAfterFailure = await off.state();
    }
    expect(stateAfterFailure.pendingUploads).toBe(1);
    expect(asRecord(stateAfterFailure.active).sessionId).toBe('auto-2');
    expect(off.recorders[1]!.state).toBe('recording');
    const settledFailure = off.messages.find(
      (message) =>
        message.type === 'SD_BG_AUDIO_UPLOAD_SETTLED' &&
        asRecord(message.result).sessionId === 'auto-1'
    );
    expect(asRecord(settledFailure && settledFailure.result).pendingForSession).toBe(1);

    const firstA = off.sockets.find(
      (socket) => socket.startMeta && socket.startMeta.sessionId === 'auto-1'
    )!;
    expect(firstA.startMeta!.captions).toEqual(captionsA);
    expect(firstA.startMeta!.url).toBe('https://www.bilibili.com/video/BV1?p=1');

    off.uploadBehavior.set('auto-1', 'success');
    off.uploadCardIds.set('auto-1', 'audio-a-retry');
    const retried = await off.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retried.ok).toBe(true);
    expect(retried.pendingUploads).toBe(0);
    const uploaded = asRecord((Array.isArray(retried.uploaded) ? retried.uploaded : [])[0]);
    expect(uploaded.sessionId).toBe('auto-1');
    expect(uploaded.cardId).toBe('audio-a-retry');
    const retrySocket = off.sockets.filter(
      (socket) => socket.startMeta && socket.startMeta.sessionId === 'auto-1'
    )[1]!;
    expect(retrySocket.startMeta!.url).toBe('https://www.bilibili.com/video/BV1?p=1');
    expect(retrySocket.startMeta!.title).toBe('P1 冻结失败讲次 · 动手学深度学习v2');
    expect(retrySocket.startMeta!.captions).toEqual(captionsA);
    expect(retrySocket.startMeta!.operationId).toBe(firstA.startMeta!.operationId);
    const stateAfterRetry = await off.state();
    expect(stateAfterRetry.pendingUploads).toBe(0);
    expect(asRecord(stateAfterRetry.active).sessionId).toBe('auto-2');
    expect(off.recorders[1]!.state).toBe('recording');

    const stopped = await off.send({
      type: 'SD_OFFSCREEN_STOP',
      ownerId: 'owner-7',
      finalMetaPatch: {
        captions: captionsB,
        captionIntervals: [[300, 304]],
        captionCoverageSeconds: 4
      }
    });
    expect(stopped.ok).toBe(true);
    expect(stopped.sessionId).toBe('auto-2');
  });

  it('P1-3 delayed in-flight frame completes before stop finalization', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      withAudio: false,
      autoPromote: false,
      intervalSeconds: 3
    });
    expect(started.ok).toBe(true);
    const sessionId = Number(asRecord(started.state).sessionId);
    expect(Number(asRecord(started.state).capturedFrames)).toBe(1);

    let pendingCaptures = 0;
    let resolveCapture: ((value: unknown) => void) | null = null;
    harness.fetchMock.mockImplementation((input: unknown) => {
      if (String(input).endsWith('/api/capture')) {
        pendingCaptures += 1;
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });

    const tickPromise = harness.autoTick(sessionId);
    for (let attempt = 0; attempt < 400 && pendingCaptures === 0; attempt += 1) {
      await sleep(5);
    }
    expect(pendingCaptures).toBe(1);

    const stopPromise = harness.send({ type: 'SD_BG_AUTO_STOP' });
    await sleep(40);
    expect(resolveCapture).not.toBeNull();
    resolveCapture!(jsonResponse({ ok: true, cardId: 'late-frame', anchor: '0:20' }));
    const stopRes = await stopPromise;
    await tickPromise;

    expect(stopRes.ok).toBe(true);
    const finalState = asRecord(stopRes.state);
    expect(finalState.active).toBe(false);
    expect(finalState.capturedFrames).toBe(2);
    expect(finalState.cardIds).toEqual(['frame-1', 'late-frame']);
  });

  it('P1-3 keeps a frame confirmed at 7s pending after the 6s drain and includes it on promote', async () => {
    vi.useFakeTimers();
    const harness = await createBackgroundHarness();
    const startPromise = harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      withAudio: false,
      autoPromote: false,
      intervalSeconds: 3
    });
    await vi.advanceTimersByTimeAsync(1000);
    const started = await startPromise;
    expect(started.ok).toBe(true);
    const sessionId = Number(asRecord(started.state).sessionId);
    expect(asRecord(started.state).capturedFrames).toBe(1);

    let pendingCaptures = 0;
    let resolveCapture: ((value: unknown) => void) | null = null;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        pendingCaptures += 1;
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      if (String(input).endsWith('/api/tasks/promote')) {
        if (init && typeof init.body === 'string') {
          harness.promoteBodies.push(JSON.parse(init.body) as JsonRecord);
        }
        return Promise.resolve(jsonResponse({ ok: true, task: { id: 'task-late-frame-7s' } }));
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });

    const tickPromise = harness.autoTick(sessionId);
    for (let attempt = 0; attempt < 60 && pendingCaptures === 0; attempt += 1) {
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(pendingCaptures).toBe(1);

    const stopPromise = harness.send({ type: 'SD_BG_AUTO_STOP' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(6000);
    const stopRes = await stopPromise;
    expect(stopRes.ok).toBe(true);
    const stateAfterDrain = asRecord(stopRes.state);
    expect(stateAfterDrain.active).toBe(false);
    expect(stateAfterDrain.pendingFrameUploads).toBe(1);
    expect(stateAfterDrain.pendingFrameCount).toBe(1);
    expect(stateAfterDrain.capturedFrames).toBe(1);

    const blocked = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('frame_upload_pending');
    expect(blocked.pendingFrameCount).toBe(1);
    expect(String(blocked.error)).toContain('仍有 1 张截图上传确认中');
    expect(harness.promoteBodies).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(resolveCapture).not.toBeNull();
    resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-late-7s', anchor: '0:07' }));
    await vi.advanceTimersByTimeAsync(0);
    await tickPromise;

    const stateAfterFrame = asRecord(harness.store.sd_auto_capture);
    expect(stateAfterFrame.pendingFrameUploads).toBe(0);
    expect(stateAfterFrame.pendingFrameCount).toBe(0);
    expect(stateAfterFrame.capturedFrames).toBe(2);
    expect(stateAfterFrame.cardIds).toEqual(['frame-1', 'frame-late-7s']);

    const promoted = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(promoted.ok, JSON.stringify(promoted)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(harness.promoteBodies[0]!.cardIds).toEqual(['frame-1', 'frame-late-7s']);
  });

  it('P1-3 pending audio uploads block promote until retry succeeds, then promote includes all cardIds', async () => {
    const harness = await createBackgroundHarness({
      seed: { sd_auto_capture: makeCompletedAutoState() },
      offscreenContexts: [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      pendingUploads: 4,
      pendingError: 'WS 上传超时'
    });

    const blocked = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('audio_upload_pending');
    expect(String(blocked.error)).toContain('4');
    expect(String(blocked.error)).toContain('立即重传');
    expect(harness.promoteBodies).toHaveLength(0);
    expect(harness.captureCalls).toBe(0);

    harness.offscreen.retryResult = {
      ok: true,
      retried: 2,
      succeeded: 2,
      uploaded: [
        { ok: true, cardId: 'audio-2', sessionId: 'auto-4', segmentIndex: 1 },
        { ok: true, cardId: 'audio-3', sessionId: 'auto-4', segmentIndex: 2 }
      ],
      pendingUploads: 0,
      pendingError: null
    };
    const retried = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retried.ok).toBe(true);
    expect(retried.pendingUploads).toBe(0);

    const stateAfterRetry = asRecord(harness.store.sd_auto_capture);
    expect(stateAfterRetry.audioPending).toBe(false);
    expect(stateAfterRetry.audioCardIds).toEqual(['audio-1', 'audio-2', 'audio-3']);
    expect(stateAfterRetry.cardIds).toEqual([
      'frame-1',
      'frame-2',
      'audio-1',
      'audio-2',
      'audio-3'
    ]);

    const promoted = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(promoted.ok, JSON.stringify(promoted)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
    const body = harness.promoteBodies[0]!;
    expect(body.cardIds).toEqual(['frame-1', 'frame-2', 'audio-1', 'audio-2', 'audio-3']);
    expect(body.audioCardIds).toEqual(['audio-1', 'audio-2', 'audio-3']);
    const autoCapture = asRecord(body.autoCapture);
    expect(autoCapture.audioCardIds).toEqual(['audio-1', 'audio-2', 'audio-3']);
    expect(autoCapture.audioCardId).toBe('audio-1');
  });
});

describe('v0.7.6 Astra 11 项审阅闭合回归', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const LESSON_A_URL = 'https://www.bilibili.com/video/BV1?p=1';
  const LESSON_B_URL = 'https://www.bilibili.com/video/BV1?p=2';

  function switchToLessonB(harness: BackgroundHarness): void {
    harness.tab.url = LESSON_B_URL;
    harness.page.url = LESSON_B_URL;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-1' }];
    harness.page.captionIntervals = [[100, 104]];
  }

  function seedFrames(harness: BackgroundHarness, frames: number): string[] {
    const state = asRecord(harness.store.sd_auto_capture);
    const frameIds = Array.from({ length: frames }, (_, index) => `frame-s-${index + 1}`);
    harness.store.sd_auto_capture = {
      ...state,
      capturedFrames: frames,
      cardIds: [...frameIds],
      recentThumbs: [],
      lastCardId: frames > 0 ? frameIds[frames - 1] : null,
      lastAnchor: frames > 0 ? '0:10' : null
    };
    return frameIds;
  }

  function createBitmapGate() {
    let release: (bitmap: unknown) => void = () => undefined;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    return {
      promise,
      release: (bitmap: unknown) => release(bitmap)
    };
  }

  class PreviewCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return {
        drawImage: () => undefined,
        getImageData: () => ({
          data: new Uint8ClampedArray(this.width * this.height * 4).fill(120)
        })
      };
    }
    async convertToBlob() {
      return {
        size: 4,
        type: 'image/jpeg',
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
      };
    }
  }

  it('P0-1 预览期间切课：占位阻断提前封口，createImageBitmap 恢复后晚到 cardId 不丢', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    seedFrames(harness, 0);

    const bitmapGate = createBitmapGate();
    vi.stubGlobal('createImageBitmap', () => bitmapGate.promise);
    vi.stubGlobal('OffscreenCanvas', PreviewCanvas);
    const capturesBefore = harness.captureCalls;
    const tickPromise = harness.autoTick(1);
    await waitUntil(
      () => Number(asRecord(harness.store.sd_auto_capture).pendingFrameUploads) === 1
    );
    expect(harness.captureCalls).toBe(capturesBefore);

    switchToLessonB(harness);
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return (
        current.sessionId === 2 &&
        Array.isArray(current.completedSessions) &&
        current.completedSessions.length === 1
      );
    });
    await sleep(30);

    // The in-flight preview placeholder blocks promote and keeps A visible.
    expect(harness.promoteBodies).toHaveLength(0);
    let state = asRecord(harness.store.sd_auto_capture);
    const stagedA = asRecord((state.completedSessions as unknown[])[0]);
    expect(stagedA.sessionId).toBe(1);
    expect(stagedA.pendingFrameUploads).toBe(1);
    expect(asRecord((state.sealedSessions as unknown[])[0]).archiveStatus).toBe('pending');

    bitmapGate.release({ width: 1280, height: 720, close: () => undefined });
    await tickPromise;
    await waitUntil(() => harness.promoteBodies.length === 1);

    state = asRecord(harness.store.sd_auto_capture);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(Array.isArray(body.cardIds)).toBe(true);
    expect(body.cardIds).toHaveLength(1);
    const sealedA = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealedA.archiveStatus).toBe('promoted');
    expect(sealedA.pendingFrameUploads).toBe(0);
    expect(sealedA.capturedFrames).toBe(1);
    expect(sealedA.cardIds).toEqual(body.cardIds);
    expect((state.completedSessions as unknown[]).length).toBe(0);
  });

  it('P0-2 SW 重启后按原 operationId 幂等重放第 13 帧并完整 promote 13 帧', async () => {
    const operationId = 'ext-frame-1-13-restart';
    const cardIds = Array.from({ length: 12 }, (_, index) => `frame-r-${index + 1}`);
    const journalBody = {
      label: 'web-auto-distill',
      source: 'extension',
      transport: 'http-json',
      operationId,
      capturedAt: '2026-12-25T10:10:00.000Z',
      track: 'distill',
      sessionId: 1,
      url: 'https://www.bilibili.com/video/BV1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      course: '动手学深度学习v2',
      lessonTitle: 'P1 卷积神经网络',
      t: 600,
      autoDistill: { kind: 'web_distill', sessionId: 1, seq: 13, withAudio: false }
    };
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          completedSessions: [],
          autoPromote: true,
          promotedAt: null
        }),
        sd_auto_frame_journal: [
          {
            operationId,
            sessionId: 1,
            seq: 13,
            createdAt: '2026-12-25T10:10:00.000Z',
            targetOrigin: 'http://127.0.0.1:47821',
            replayable: true,
            body: journalBody
          }
        ]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-r-13', anchor: '0:13' }
      }
    });
    await waitUntil(() => harness.promoteBodies.length === 1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(harness.captureBodies).toHaveLength(1);
    expect(harness.captureBodies[0]!.operationId).toBe(operationId);
    expect(harness.captureBodies[0]!.url).toBe('https://www.bilibili.com/video/BV1');
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(Array.isArray(body.cardIds)).toBe(true);
    expect(body.cardIds).toHaveLength(13);
    expect(body.cardIds).toContain('frame-r-13');
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.capturedFrames).toBe(13);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P0-2 无载荷降级分支禁止静默清零，sealedSession 记缺口并由 Popup 诚实提示', async () => {
    const cardIds = Array.from({ length: 12 }, (_, index) => `frame-d-${index + 1}`);
    const snapshot = {
      sessionId: 1,
      url: LESSON_A_URL,
      lessonUrl: 'https://www.bilibili.com/video/BV1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: 12,
      cardIds,
      pendingFrameUploads: 1,
      pendingFrameCount: 1,
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: '2026-12-25T10:10:00.000Z'
    };
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          completedSessions: [snapshot],
          autoPromote: true,
          promotedAt: null
        }),
        sd_auto_frame_journal: [
          {
            operationId: 'ext-frame-1-13-dead',
            sessionId: 1,
            seq: 13,
            createdAt: '2026-12-25T10:10:00.000Z',
            replayable: false,
            body: null
          }
        ]
      }
    });
    await waitUntil(() => harness.promoteBodies.length === 1);

    expect(harness.captureBodies.some((body) => body.operationId === 'ext-frame-1-13-dead')).toBe(
      false
    );
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.pendingFrameCount).toBe(0);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.sessionId).toBe(1);
    expect(sealed.unreconciledFrameCount).toBe(1);
    expect(sealed.pendingFrameUploads).toBe(0);
    expect(sealedArchiveStatusLabel(sealed)).toBe('已入待蒸馏');
    expect(sealedUnreconciledNote(sealed)).toBe(
      '有 1 帧在重启中断期间未确认，可能已在 StudyDesk 本地库中'
    );
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P1-1 ROTATE 延迟返回期间关标签：B 尾音落 B 且旧旋转不覆盖停录态', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-rotate-close-race',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    seedFrames(harness, 3);
    harness.offscreen.rotateCardIds = ['audio-a-race'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a-race', anchor: '0:10' }
    ];

    switchToLessonB(harness);
    const rotateGate = harness.deferNextRotate();
    const tickPromise = harness.autoTick(1);
    await waitUntil(() =>
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_ROTATE_LESSON')
    );
    expect(rotateGate.isPending()).toBe(true);
    // Offscreen has already rebased to Lesson B while the ROTATE response hangs.
    expectSessionLocal(harness.offscreen.recording?.sessionId, 2);

    harness.offscreen.stopResult = defaultStopResult({
      sessionId: 'auto-2',
      operationId: 'op-b-tail',
      durationMs: 3000,
      segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-b-tail', anchor: '0:03' }],
      upload: { ok: true, transport: 'websocket', cardId: 'audio-b-tail', anchor: '0:03' }
    });
    harness.emitTabRemoved(7);
    await sleep(20);
    rotateGate.release();
    await tickPromise;
    await waitUntil(() => harness.promoteBodies.length >= 2);
    await waitUntil(() => asRecord(harness.store.sd_auto_capture).active === false);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    const bodies = new Map(
      harness.promoteBodies.map((body) => [sessionLocalOf(body.sessionId), body])
    );
    const bodyA = bodies.get(1);
    const bodyB = bodies.get(2);
    expect(bodyA).toBeTruthy();
    expect(bodyB).toBeTruthy();
    expect(bodyA!.cardIds).toContain('audio-a-race');
    expect(bodyA!.cardIds).not.toContain('audio-b-tail');
    expect(bodyB!.cardIds).toContain('audio-b-tail');
    expect(bodyB!.audioCardIds).toEqual(['audio-b-tail']);
    const sealedB = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 2);
    expect(sealedB).toBeTruthy();
    expect(sealedB!.audioCardIds).toEqual(['audio-b-tail']);
    expect(sealedB!.archiveStatus).toBe('promoted');
  });

  it('P1-2 A/B 各自失败一段：按 sessionId 分别重传与结清，A 先入池、B 等待第二次重传', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-multi-lesson-retry',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    seedFrames(harness, 3);
    harness.offscreen.backgroundUploads = 1;
    harness.offscreen.backgroundUploadsBySessionId = { 'auto-1': 1 };
    harness.offscreen.pendingUploads = 1;
    harness.offscreen.remainingBySessionId = { 'auto-1': 1 };
    harness.offscreen.rotateCardIds = ['audio-a1'];
    harness.offscreen.rotateSegments = [
      { segmentIndex: 0, ok: true, cardId: 'audio-a1', anchor: '0:10' }
    ];
    switchToLessonB(harness);
    await harness.autoTick(1);
    await sleep(40);
    expect(harness.promoteBodies).toHaveLength(0);

    // Stop B while both lessons still have one unconfirmed audio segment.
    harness.offscreen.backgroundUploads = 0;
    harness.offscreen.backgroundUploadsBySessionId = {};
    harness.offscreen.pendingUploads = 2;
    harness.offscreen.remainingBySessionId = { 'auto-1': 1, 'auto-2': 1 };
    harness.offscreen.stopResult = {
      ok: false,
      pending: true,
      error: '后台仍在上传：分片尚未确认'
    };
    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    expect(harness.promoteBodies).toHaveLength(0);

    harness.offscreen.retryResult = {
      ok: true,
      retried: 2,
      succeeded: 1,
      uploaded: [
        { ok: true, cardId: 'audio-a-retry', segmentIndex: 0, sessionId: 'auto-1' },
        { ok: false, error: 'B 仍失败', segmentIndex: 0, sessionId: 'auto-2' }
      ],
      pendingUploads: 1,
      remainingBySessionId: { 'auto-2': 1 },
      pendingError: 'B 仍失败'
    };
    const retriedA = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retriedA.ok).toBe(true);
    await waitUntil(() => harness.promoteBodies.length === 1);
    const bodyA = harness.promoteBodies[0]!;
    expectSessionLocal(bodyA.sessionId, 1);
    expect(bodyA.audioCardIds).toEqual(['audio-a1', 'audio-a-retry']);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.completedSessions).toEqual([]);
    expect(state.audioPending).toBe(true);
    expect(state.audioCardIds).not.toContain('audio-b-retry');

    harness.offscreen.retryResult = {
      ok: true,
      retried: 1,
      succeeded: 1,
      uploaded: [{ ok: true, cardId: 'audio-b-retry', segmentIndex: 0, sessionId: 'auto-2' }],
      pendingUploads: 0,
      remainingBySessionId: {},
      pendingError: null
    };
    const retriedB = await harness.send({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
    expect(retriedB.ok).toBe(true);
    await waitUntil(() => harness.promoteBodies.length === 2);
    const bodyB = harness.promoteBodies[1]!;
    expectSessionLocal(bodyB.sessionId, 2);
    expect(bodyB.audioCardIds).toEqual(['audio-b-retry']);
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.audioPending).toBe(false);
    expect(state.audioCardIds).toEqual(['audio-b-retry']);
    expect(state.promotedAt).toBeTruthy();
  });

  it('P1-2 offscreen 已销毁导致分片缓存丢失：清除全部 audioPending 并写入明确 audioError', async () => {
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 3,
          autoPromote: true,
          audioPending: true,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          completedSessions: [
            {
              sessionId: 3,
              url: LESSON_B_URL,
              lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
              title: 'P3',
              capturedFrames: 2,
              cardIds: ['frame-b3-1', 'frame-b3-2'],
              audioPending: true,
              audioCardIds: [],
              stoppedAt: '2026-12-25T10:10:00.000Z'
            }
          ]
        })
      },
      pendingUploads: 2,
      offscreenContexts: []
    });
    await sleep(30);
    const promoted = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(promoted.ok, JSON.stringify(promoted)).toBe(true);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.audioPending).toBe(false);
    expect(String(state.audioError)).toContain('丢失');
    const sealed3 = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 3);
    expect(sealed3).toBeTruthy();
    expect(sealed3!.audioPending).toBe(false);
    expect(String(sealed3!.audioError)).toContain('丢失');
    expect(sealed3!.archiveStatus).toBe('promoted');
    const everyEntry = [
      asRecord(state),
      ...(state.completedSessions as unknown[]).map(asRecord),
      ...(state.sealedSessions as unknown[]).map(asRecord)
    ];
    for (const entry of everyEntry) {
      expect(entry.audioPending !== true).toBe(true);
    }
    expect(harness.promoteBodies.length).toBeGreaterThanOrEqual(1);
  });

  it('P1-3 单录 A → 离线关标签 → 按 targetSessionId 补交停止的顶层会话', async () => {
    const harness = await createBackgroundHarness({ promoteOffline: true });
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const frameIds = seedFrames(harness, 4);
    harness.emitTabRemoved(7);
    await waitUntil(() => {
      const state = asRecord(harness.store.sd_auto_capture);
      const sealed = asRecord((state.sealedSessions as unknown[])[0]);
      return state.active === false && sealed.archiveStatus === 'failed';
    });

    harness.setPromoteOffline(false);
    const res = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.sessionId).toBe(1);
    expect(res.promotedSessionIds).toEqual([1]);
    expect(harness.promoteBodies).toHaveLength(2);
    expectSessionLocal(harness.promoteBodies[1]!.sessionId, 1);
    expect(harness.promoteBodies[1]!.cardIds).toEqual(frameIds);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.promotedAt).toBeTruthy();
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.archiveStatus).toBe('promoted');
  });

  it('P1-3 存在旧课 + A 关标签离线：点 A 只补交 A，绝不误交旧课或误报成功', async () => {
    const oldLesson = {
      sessionId: 1,
      url: 'https://www.bilibili.com/video/BV0',
      lessonUrl: 'https://www.bilibili.com/video/BV0',
      title: '旧课',
      capturedFrames: 2,
      cardIds: ['old-1', 'old-2'],
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: '2026-12-25T09:00:00.000Z'
    };
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: true,
          sessionId: 2,
          url: LESSON_B_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
          title: 'A 课',
          capturedFrames: 3,
          cardIds: ['a-1', 'a-2', 'a-3'],
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          completedSessions: [oldLesson],
          autoPromote: false,
          promotedAt: null
        })
      }
    });
    await sleep(30);
    harness.emitTabRemoved(7);
    await waitUntil(() => asRecord(harness.store.sd_auto_capture).active === false);
    expect(harness.promoteBodies).toHaveLength(0);

    const res = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 2
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.sessionId).toBe(2);
    expect(harness.promoteBodies).toHaveLength(1);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 2);
    expect(harness.promoteBodies[0]!.cardIds).toEqual(['a-1', 'a-2', 'a-3']);
    const state = asRecord(harness.store.sd_auto_capture);
    const completed = (state.completedSessions as unknown[]).map(asRecord);
    expect(completed.some((session) => Number(session.sessionId) === 1)).toBe(true);
    expect(completed.some((session) => Number(session.sessionId) === 2)).toBe(false);
    const sealed2 = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 2);
    expect(sealed2!.archiveStatus).toBe('promoted');
    const sealed1 = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1);
    expect(sealed1!.archiveStatus).not.toBe('promoted');
  });

  it('P1-4 历史 A 失败、当前 B 成功 → 再次 scope:all 不重复 POST 已成功的 B', async () => {
    const lessonA = {
      sessionId: 1,
      url: LESSON_A_URL,
      lessonUrl: 'https://www.bilibili.com/video/BV1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: 1,
      cardIds: ['frame-a-history'],
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: '2026-12-25T10:00:00.000Z'
    };
    const harness = await createBackgroundHarness();
    await sleep(30);
    harness.store.sd_auto_capture = makeCompletedAutoState({
      active: false,
      sessionId: 2,
      url: LESSON_B_URL,
      lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
      title: 'P2 反向传播 · 动手学深度学习v2',
      capturedFrames: 1,
      cardIds: ['frame-b-current'],
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      audioCardId: null,
      audio: null,
      completedSessions: [lessonA],
      stoppedAt: '2026-12-25T10:20:00.000Z',
      autoPromote: true,
      promotedAt: null
    });
    const baseImpl = harness.fetchMock.getMockImplementation();
    let attempt = 0;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/tasks/promote')) {
        attempt += 1;
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        harness.promoteBodies.push(body);
        if (attempt === 1) {
          return Promise.resolve(jsonResponse({ ok: false, error: 'promote A failed' }, 500));
        }
        return Promise.resolve(
          jsonResponse({ ok: true, task: { id: `task-rev-${attempt}`, title: 'web' } })
        );
      }
      return baseImpl!(input, init);
    });

    const first = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(first.ok).toBe(true);
    expect(harness.promoteBodies).toHaveLength(2);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 1);
    expectSessionLocal(harness.promoteBodies[1]!.sessionId, 2);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.promotedAt).toBeTruthy();
    expect((state.completedSessions as unknown[]).length).toBe(1);

    attempt = 10;
    const retried = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(3);
    expectSessionLocal(harness.promoteBodies[2]!.sessionId, 1);
    expect(
      harness.promoteBodies.filter((body) => sessionLocalOf(body.sessionId) === 2)
    ).toHaveLength(1);
    state = asRecord(harness.store.sd_auto_capture);
    expect((state.completedSessions as unknown[]).length).toBe(0);
  });

  it('P1-5 跨端 URL 规范化：web_location/share_from/w_rid/wts 归为单一分组，capture 发规范化 URL 并汇总 extraTasks', async () => {
    const pairs: Array<[string, string]> = [
      [
        'https://www.bilibili.com/video/BV1?web_location=1',
        'https://www.bilibili.com/video/BV1?web_location=2'
      ],
      [
        'https://www.bilibili.com/video/BV1?share_from=1',
        'https://www.bilibili.com/video/BV1?share_from=2'
      ],
      ['https://www.bilibili.com/video/BV1?w_rid=1', 'https://www.bilibili.com/video/BV1?w_rid=2'],
      ['https://www.bilibili.com/video/BV1?wts=1', 'https://www.bilibili.com/video/BV1?wts=2']
    ];
    for (const [left, right] of pairs) {
      expect(normalizeLessonUrl(left)).toBe(normalizeLessonUrl(right));
      const desktopLeft = canonicalizeLessonUrl(normalizeLessonUrl(left));
      const desktopRight = canonicalizeLessonUrl(normalizeLessonUrl(right));
      expect(new Set([desktopLeft, desktopRight]).size).toBe(1);
      // Non-vacuous: the released desktop filter alone would split raw URLs.
      expect(new Set([canonicalizeLessonUrl(left), canonicalizeLessonUrl(right)]).size).toBe(2);
    }

    const harness = await createBackgroundHarness();
    harness.page.url = pairs[0][0];
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-url-canonical',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    harness.tab.url = pairs[0][1];
    harness.page.url = harness.tab.url;
    await harness.autoTick(1);

    const lastCapture = harness.captureBodies[harness.captureBodies.length - 1]!;
    const expectedCanonical = normalizeLessonUrl(pairs[0][0]);
    expect(lastCapture.url).toBe(expectedCanonical);
    expect(canonicalizeLessonUrl(String(lastCapture.url))).toBe(
      canonicalizeLessonUrl(normalizeLessonUrl(pairs[0][1]))
    );
    const startMessage = harness.offscreenMessages.find(
      (message) => message.type === 'SD_OFFSCREEN_START'
    );
    expect(asRecord(startMessage && startMessage.meta).url).toBe(expectedCanonical);

    const baseImpl = harness.fetchMock.getMockImplementation();
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/tasks/promote')) {
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        harness.promoteBodies.push(body);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            task: { id: 'task-primary', title: 'primary' },
            extraTasks: [{ id: 'task-extra', title: 'extra' }]
          })
        );
      }
      return baseImpl!(input, init);
    });
    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    const promoted = asRecord(stopped.promote);
    expect(promoted.ok).toBe(true);
    expect((promoted.tasks as unknown[]).length).toBe(2);
    expect((promoted.extraTasks as unknown[]).length).toBe(1);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.promotedTaskIds).toEqual(expect.arrayContaining(['task-primary', 'task-extra']));
  });

  it('P1-6 URL 精准黑名单：未知域名/嵌入播放器默认放行，仅明确非课程页拒绝', () => {
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/account')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/search?keyword=x')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/space/123')).toBe(false);
    expect(isLikelyLessonPageUrl('https://space.bilibili.com/123')).toBe(false);
    expect(isLikelyLessonPageUrl('https://search.bilibili.com/all?keyword=x')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/video/BV1')).toBe(true);
    expect(isLikelyLessonPageUrl('https://player.bilibili.com/player.html?bvid=BV1')).toBe(true);
    expect(isLikelyLessonPageUrl('https://www.bilibili.com/course/X')).toBe(true);
    expect(isLikelyLessonPageUrl('https://www.youtube.com/')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.youtube.com/results?search_query=x')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.youtube.com/feed/subscriptions')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.youtube.com/watch?v=x')).toBe(true);
    expect(isLikelyLessonPageUrl('https://www.icourse163.org/')).toBe(false);
    expect(isLikelyLessonPageUrl('https://www.icourse163.org/learn/PKU-1')).toBe(true);
    expect(isLikelyLessonPageUrl('https://www.icourse163.org/#/learn/content?cid=1')).toBe(true);
    expect(
      isLikelyLessonPageUrl('https://www.icourse163.org/spoc/learn/PKU-1#/learn/content')
    ).toBe(true);
    expect(isLikelyLessonPageUrl('chrome://extensions/')).toBe(false);
    expect(isLikelyLessonPageUrl('about:blank')).toBe(false);
    expect(isLikelyLessonPageUrl('http://localhost:8080/?lesson=1')).toBe(true);
    expect(isLikelyLessonPageUrl('https://school.example/user/course/1')).toBe(true);
    expect(isLikelyLessonPageUrl('https://school.example/course/X')).toBe(true);
    expect(
      isLikelyLessonPageUrl('https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=1')
    ).toBe(true);
    expect(isLikelyLessonPageUrl('https://www.yuketang.cn/v2/web/student/1')).toBe(true);
    const contentSrc = read('extension/content.js');
    for (const needle of [
      'scanDeepMedia',
      'detectEmbeddedPlayerFromFrames',
      'DEEP_MEDIA_SCAN_TTL_MS',
      'shadowRoot',
      'contentDocument',
      'hasEmbeddedPlayer',
      'width < 160 || height < 90'
    ]) {
      expect(contentSrc, `content.js missing ${needle}`).toContain(needle);
    }
  });

  it('P1-6 未知域名根路径 / 嵌入播放器可正常启动并持续截帧；B 站首页仍封口停采', async () => {
    for (const url of [
      'http://localhost:8080/?lesson=1',
      'https://school.example/user/course/1',
      'https://player.bilibili.com/player.html?bvid=BV1'
    ]) {
      const harness = await createBackgroundHarness();
      harness.tab.url = url;
      harness.page.url = url;
      const started = await harness.send({
        type: 'SD_BG_AUTO_START',
        tabId: 7,
        intervalSeconds: 120,
        withAudio: false,
        autoPromote: true
      });
      expect(started.ok, url).toBe(true);
      const capturesBefore = harness.captureCalls;
      await harness.autoTick(1);
      expect(harness.captureCalls, url).toBeGreaterThan(capturesBefore);
      expect(asRecord(harness.store.sd_auto_capture).active).toBe(true);
      await harness.send({ type: 'SD_BG_AUTO_STOP' });
    }

    const homeHarness = await createBackgroundHarness();
    const started = await homeHarness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    seedFrames(homeHarness, 2);
    homeHarness.tab.url = 'https://www.bilibili.com/';
    homeHarness.page.url = homeHarness.tab.url;
    const capturesBefore = homeHarness.captureCalls;
    await homeHarness.autoTick(1);
    await waitUntil(() => homeHarness.promoteBodies.length === 1);
    expect(asRecord(homeHarness.store.sd_auto_capture).active).toBe(false);
    expect(homeHarness.captureCalls).toBe(capturesBefore);
  });

  it('P1-6 跨源 iframe 播放器（顶层 videoCount=0）超过 3 次 tick / 10 秒仍继续截帧，不误封口', async () => {
    vi.useFakeTimers();
    const harness = await createBackgroundHarness();
    harness.tab.url = 'https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=1';
    harness.page.url = harness.tab.url;
    const startPromise = harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    await vi.advanceTimersByTimeAsync(1000);
    const started = await startPromise;
    expect(started.ok).toBe(true);
    // 超星/学堂/雨课堂父页仅含跨源 iframe：顶层 videoCount=0，但继续截帧。
    harness.page.videoCount = 0;
    harness.page.hasEmbeddedPlayer = true;
    const capturesBefore = harness.captureCalls;
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(3000);
      const tickPromise = harness.autoTick(1);
      await vi.advanceTimersByTimeAsync(1000);
      await tickPromise;
    }
    await vi.advanceTimersByTimeAsync(0);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(true);
    expect(harness.captureCalls).toBeGreaterThan(capturesBefore);
    expect(harness.promoteBodies).toHaveLength(0);
    expect(String(state.lastError)).toContain('嵌入播放器');
    vi.useRealTimers();
  });

  it('P1-6 缺失 tab.url 且 probe 失败（status complete）：立刻封口旧课并停止采集', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const frameIds = seedFrames(harness, 6);
    const capturesBefore = harness.captureCalls;
    harness.setContentAvailable(false);
    (harness.tab as { url?: string }).url = undefined;
    harness.emitTabUpdated(7, { status: 'complete' }, { ...harness.tab });
    await waitUntil(() => harness.promoteBodies.length === 1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    expect(state.sessionId).toBe(1);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 1);
    expect(harness.promoteBodies[0]!.cardIds).toEqual(frameIds);
    expect(harness.captureCalls).toBe(capturesBefore);
    await harness.autoTick(1);
    expect(harness.captureCalls).toBe(capturesBefore);
  });

  it('P1-7 storage.set 连续拒绝两次：调用感知失败并保留待确认追踪，恢复后不丢 cardId', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const before = asRecord(harness.store.sd_auto_capture);
    harness.store.sd_auto_capture = {
      ...before,
      recentThumbs: [
        {
          cardId: 'frame-1',
          t: 10,
          anchor: '0:10',
          thumbUrl: 'data:image/jpeg;base64,AAA',
          capturedAt: '2026-12-25T10:00:00.000Z',
          seq: 1
        }
      ]
    };

    const baseImpl = harness.fetchMock.getMockImplementation();
    let resolveCapture: ((value: unknown) => void) | null = null;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      return baseImpl!(input, init);
    });
    const tickPromise = harness.autoTick(1);
    await waitUntil(() => resolveCapture !== null);
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 1;
    });
    const failStart = harness.storageSetCalls;
    harness.failNextStorageSets(2);
    resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-late-7', anchor: '0:07' }));
    await expect(tickPromise).rejects.toThrow(/QUOTA|quota/i);
    expect(harness.storageSetCalls).toBe(failStart + 2);

    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual(['frame-1']);
    expect(state.pendingFrameUploads).toBe(1);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);

    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual(['frame-1', 'frame-late-7']);
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.pendingFrameCount).toBe(0);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P1-7 completedSessions 安全裁剪：保留全部未 promote 会话，仅限制已成功 promote 的历史', async () => {
    const promotedMap: Record<string, string> = {};
    const promotedSessions = Array.from({ length: 16 }, (_, index) => {
      const sessionId = index + 1;
      const fingerprint = JSON.stringify({
        cardIds: [`fp-${sessionId}`],
        audioCardIds: [],
        capturedFrames: 1
      });
      promotedMap[String(sessionId)] = fingerprint;
      return {
        sessionId,
        url: `https://www.bilibili.com/video/BV1?p=${sessionId}`,
        lessonUrl: `https://www.bilibili.com/video/BV1?p=${sessionId}`,
        title: `历史 ${sessionId}`,
        capturedFrames: 1,
        cardIds: [`fp-${sessionId}`],
        withAudio: false,
        audioPending: false,
        audioCardIds: [],
        promotedFingerprint: fingerprint,
        stoppedAt: `2026-12-25T10:${String(sessionId).padStart(2, '0')}:00.000Z`
      };
    });
    const unpromoted = [101, 102, 103].map((sessionId) => ({
      sessionId,
      url: `https://www.bilibili.com/video/BV2?p=${sessionId}`,
      lessonUrl: `https://www.bilibili.com/video/BV2?p=${sessionId}`,
      title: `未入池 ${sessionId}`,
      capturedFrames: 2,
      cardIds: [`keep-${sessionId}-1`, `keep-${sessionId}-2`],
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      stoppedAt: `2026-12-25T11:${String(sessionId - 100).padStart(2, '0')}:00.000Z`
    }));
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: {
          ...makeCompletedAutoState({
            active: true,
            sessionId: 200,
            capturedFrames: 0,
            cardIds: [],
            withAudio: false,
            audioPending: false,
            audioCardIds: [],
            audioCardId: null,
            audio: null,
            autoPromote: false,
            completedSessions: [...promotedSessions, ...unpromoted],
            promotedFingerprints: promotedMap,
            stoppedAt: null,
            promotedAt: null
          })
        }
      }
    });
    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    const state = asRecord(harness.store.sd_auto_capture);
    const completed = (state.completedSessions as unknown[]).map(asRecord);
    const keptIds = new Set(completed.map((session) => Number(session.sessionId)));
    for (const sessionId of [101, 102, 103]) {
      expect(keptIds.has(sessionId)).toBe(true);
    }
    let promotedKept = 0;
    for (let index = 1; index <= 16; index += 1) {
      if (keptIds.has(index)) promotedKept += 1;
    }
    expect(promotedKept).toBeLessThanOrEqual(12);
    expect(promotedKept).toBeGreaterThan(0);
  });

  it('P2-1 七条旧 completedSessions 连续 3 次 syncSealedArchive 结果完全一致且不循环移位', async () => {
    const sources = Array.from({ length: 7 }, (_, index) => ({
      sessionId: index + 1,
      url: `https://www.bilibili.com/video/BV1?p=${index + 1}`,
      title: `P${index + 1}`,
      capturedFrames: 1,
      cardIds: [`frame-${index + 1}`],
      stoppedAt: `2026-12-25T10:0${index}:00.000Z`,
      sealedAt: `2026-12-25T10:0${index}:00.000Z`
    }));
    let list: Array<{ sessionId: number }> = [];
    let firstSnapshot = '';
    for (let round = 0; round < 3; round += 1) {
      const result = syncSealedArchive(list, sources, {
        addMissing: true,
        defaultStatus: SEALED_STATUS.PENDING
      });
      list = result.list as Array<{ sessionId: number }>;
      const snapshot = JSON.stringify(result.list);
      if (round === 0) firstSnapshot = snapshot;
      else expect(snapshot).toBe(firstSnapshot);
      expect(list.map((entry) => entry.sessionId)).toEqual([2, 3, 4, 5, 6, 7]);
    }

    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 7,
          capturedFrames: 1,
          cardIds: ['frame-7'],
          autoPromote: false,
          completedSessions: sources,
          sealedSessions: [],
          promotedAt: null
        })
      }
    });
    let previous = '';
    for (let round = 0; round < 3; round += 1) {
      const res = await harness.send({ type: 'SD_BG_AUTO_STATE' });
      const sealed = JSON.stringify(asRecord(res.state).sealedSessions);
      if (round > 0) expect(sealed).toBe(previous);
      previous = sealed;
    }
    const sealedList = JSON.parse(previous) as JsonRecord[];
    expect(sealedList).toHaveLength(6);
    expect(sealedList.map((entry) => entry.sessionId)).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('P2-2 Popup 优先未入池会话、标注另有 N 节、严格校验 data:image 缩略图并逐条传 targetSessionId', () => {
    const now = Date.parse('2026-12-26T10:00:00.000Z');
    const promotedNew = buildSealedArchiveEntry(
      {
        sessionId: 1,
        capturedFrames: 5,
        cardIds: ['f1'],
        stoppedAt: '2026-12-26T09:50:00.000Z'
      },
      {
        archiveStatus: SEALED_STATUS.PROMOTED,
        archivedAt: '2026-12-26T09:55:00.000Z'
      }
    )!;
    const failedOld = buildSealedArchiveEntry(
      {
        sessionId: 2,
        capturedFrames: 3,
        cardIds: ['f2'],
        stoppedAt: '2026-12-26T09:00:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.FAILED, archiveError: 'offline' }
    )!;
    const pendingMid = buildSealedArchiveEntry(
      {
        sessionId: 3,
        capturedFrames: 4,
        cardIds: ['f3'],
        stoppedAt: '2026-12-26T09:30:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.PENDING }
    )!;

    const auto = {
      active: false,
      capturedFrames: 0,
      sealedSessions: [promotedNew, failedOld, pendingMid]
    };
    const recap = selectSealedRecap(auto, now);
    expect(recap.entry?.sessionId).toBe(3);
    expect(recap.pendingCount).toBe(2);
    expect(sealedPendingRecapSuffix(recap.pendingCount)).toBe('另有 1 节待补交');

    const allPromoted = {
      active: false,
      capturedFrames: 0,
      sealedSessions: [
        promotedNew,
        {
          ...pendingMid,
          archiveStatus: SEALED_STATUS.PROMOTED,
          archivedAt: '2026-12-26T09:40:00.000Z'
        }
      ]
    };
    const recapAll = selectSealedRecap(allPromoted, now);
    expect(recapAll.entry?.sessionId).toBe(1);
    expect(recapAll.pendingCount).toBe(0);

    const withThumbs = normalizeSealedSession({
      ...failedOld,
      recentThumbs: [
        { thumbUrl: 'javascript:alert(1)', cardId: 'bad' },
        { thumbUrl: 'data:image/jpeg;base64,AAA', cardId: 'good' }
      ]
    });
    expect(withThumbs?.recentThumbs.map((entry) => entry.thumbUrl)).toEqual([
      'data:image/jpeg;base64,AAA'
    ]);
    const unreconciled = normalizeSealedSession({ ...pendingMid, unreconciledFrameCount: 2 })!;
    expect(unreconciled.unreconciledFrameCount).toBe(2);
    expect(sealedUnreconciledNote(unreconciled)).toBe(
      '有 2 帧在重启中断期间未确认，可能已在 StudyDesk 本地库中'
    );

    const popupSrc = read('extension/popup.js');
    for (const needle of [
      'targetSessionId',
      "startsWith('data:image/')",
      'selectSealedRecap',
      'sealedPendingRecapSuffix',
      'sealedUnreconciledNote',
      'dataset.sessionId'
    ]) {
      expect(popupSrc, `popup.js missing ${needle}`).toContain(needle);
    }
    const docs = read('docs/Chrome扩展使用指南.md');
    for (const needle of [
      '录音分片重传',
      '待蒸馏任务补交',
      '本地原图',
      '待蒸馏任务清单',
      '另有 N 节待补交',
      '有 N 帧在重启中断期间未确认'
    ]) {
      expect(docs, `docs missing ${needle}`).toContain(needle);
    }
  });

  it('P1-2 offscreen 返回按 sessionId 聚合的 remainingBySessionId 并保留兼容总数', () => {
    const offscreenSrc = read('extension/offscreen.js');
    for (const needle of [
      'pendingRemainingBySessionId',
      'remainingBySessionId',
      'backgroundUploadsBySessionId',
      'backgroundUploadSessionByJob'
    ]) {
      expect(offscreenSrc, `offscreen.js missing ${needle}`).toContain(needle);
    }
    const withBreakdown = pendingAudioRemainingForSession(
      {
        count: 2,
        remainingBySessionId: { 'auto-1': 1, 'auto-2': 1 }
      },
      'auto-1'
    );
    expect(withBreakdown).toBe(1);
    expect(
      pendingAudioRemainingForSession(
        {
          count: 1,
          remainingBySessionId: { 'auto-2': 1 },
          backgroundUploadsBySessionId: { 'auto-2': 1 }
        },
        'auto-1'
      )
    ).toBe(0);
    expect(
      pendingAudioBackgroundForSession(
        { count: 1, backgroundUploadsBySessionId: { 'auto-2': 1 } },
        'auto-1'
      )
    ).toBe(0);
    // Legacy snapshot without per-session breakdown still blocks by global count.
    expect(pendingAudioRemainingForSession({ count: 4 }, 'auto-1')).toBe(4);
  });
});

describe('v0.7.6 Astra 第二轮审阅闭合回归（故障注入）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const LESSON_A_URL = 'https://www.bilibili.com/video/BV1?p=1';
  const LESSON_B_URL = 'https://www.bilibili.com/video/BV1?p=2';
  const TOKEN = '{{SECRET_7mzn4tyq}}';

  function switchToLessonB(harness: BackgroundHarness): void {
    harness.tab.url = LESSON_B_URL;
    harness.page.url = LESSON_B_URL;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-1' }];
    harness.page.captionIntervals = [[100, 104]];
  }

  function seedFrames(harness: BackgroundHarness, frames: number, prefix = 'frame-r2'): string[] {
    const state = asRecord(harness.store.sd_auto_capture);
    const frameIds = Array.from({ length: frames }, (_, index) => `${prefix}-${index + 1}`);
    harness.store.sd_auto_capture = {
      ...state,
      capturedFrames: frames,
      cardIds: [...frameIds],
      recentThumbs: [],
      lastCardId: frames > 0 ? frameIds[frames - 1] : null,
      lastAnchor: frames > 0 ? '0:10' : null
    };
    return frameIds;
  }

  function makeJournalEntry(overrides: JsonRecord = {}): JsonRecord {
    const sessionId = Number(overrides.sessionId) || 1;
    const operationId = String(overrides.operationId || `ext-frame-${sessionId}-13-r2`);
    const seq = Number(overrides.seq) || 13;
    return {
      operationId,
      sessionId,
      seq,
      createdAt: '2026-12-25T10:10:00.000Z',
      targetOrigin: 'http://127.0.0.1:47821',
      replayable: true,
      body: {
        label: 'web-auto-distill',
        source: 'extension',
        transport: 'http-json',
        operationId,
        capturedAt: '2026-12-25T10:10:00.000Z',
        track: 'distill',
        sessionId,
        url: 'https://www.bilibili.com/video/BV1',
        title: 'P1 卷积神经网络 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 卷积神经网络',
        t: 600,
        image: 'data:image/jpeg;base64,AAAA',
        autoDistill: { kind: 'web_distill', sessionId, seq, withAudio: false }
      },
      ...overrides
    };
  }

  function stoppedLessonSnapshot(
    sessionId: number,
    cardIds: string[],
    overrides: JsonRecord = {}
  ): JsonRecord {
    return {
      sessionId,
      url: LESSON_A_URL,
      lessonUrl: 'https://www.bilibili.com/video/BV1',
      title: 'P1 卷积神经网络 · 动手学深度学习v2',
      capturedFrames: cardIds.length,
      cardIds,
      pendingFrameUploads: 0,
      pendingFrameCount: 0,
      withAudio: false,
      audioPending: false,
      audioCardIds: [],
      audioCardId: null,
      stoppedAt: '2026-12-25T10:10:00.000Z',
      ...overrides
    };
  }

  it('P0 结果未知（断连/超时）不删 journal：保留原 operationId，重放找回第 13 帧并完整 promote', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const frameIds = seedFrames(harness, 12, 'frame-u');
    const baseImpl = harness.fetchMock.getMockImplementation();
    let captureAttempts = 0;
    const postedBodies: JsonRecord[] = [];
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        captureAttempts += 1;
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        postedBodies.push(body);
        if (captureAttempts === 1) return Promise.reject(new Error('socket hang up'));
        return Promise.resolve(
          jsonResponse({
            ok: true,
            cardId: 'frame-u-13',
            anchor: '0:13',
            idempotent_replay: true
          })
        );
      }
      return baseImpl!(input, init);
    });

    await harness.autoTick(1);
    const journal = harness.store.sd_auto_frame_journal as JsonRecord[];
    expect(Array.isArray(journal)).toBe(true);
    expect(journal).toHaveLength(1);
    const operationId = String(journal[0]!.operationId);
    expect(operationId).toMatch(/^ext-frame-1-13-/);
    expect(postedBodies[0]!.operationId).toBe(operationId);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.capturedFrames).toBe(12);
    expect(state.cardIds).toEqual(frameIds);
    expect(state.pendingFrameUploads).toBe(1);
    expect(harness.promoteBodies).toHaveLength(0);
    expect(String(state.lastError)).toContain('无法连接');

    // SW stays alive; stop→promote explicitly reconciles and replays the same op.
    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    await waitUntil(() => harness.promoteBodies.length === 1);
    expect(postedBodies).toHaveLength(2);
    expect(postedBodies[1]!.operationId).toBe(operationId);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(Array.isArray(body.cardIds)).toBe(true);
    expect(body.cardIds).toHaveLength(13);
    expect(body.cardIds).toContain('frame-u-13');
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.capturedFrames).toBe(13);
    expect(state.pendingFrameUploads).toBe(0);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P0 ok:true 但缺少 cardId 同样按未知保留原 journal，不当作失败删日志', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    seedFrames(harness, 12, 'frame-nocard');
    const baseImpl = harness.fetchMock.getMockImplementation();
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      return baseImpl!(input, init);
    });
    await harness.autoTick(1);
    const journal = harness.store.sd_auto_frame_journal as JsonRecord[];
    expect(journal).toHaveLength(1);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.capturedFrames).toBe(12);
    expect(state.pendingFrameUploads).toBe(1);
    expect(harness.promoteBodies).toHaveLength(0);
    expect(String(state.lastError)).toContain('缺少 cardId');
  });

  it('P0 storage.get 读失败不删 journal：首次读不标记已加载、重放确认前保留、恢复后清理', async () => {
    const frameIds = Array.from({ length: 12 }, (_, index) => `frame-g-${index + 1}`);
    const operationId = 'ext-frame-1-13-readfail';
    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: TOKEN,
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: false,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds: frameIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: false,
          completedSessions: []
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-g-13', anchor: '0:13' }
      },
      failFirstJournalGets: 1
    });
    await sleep(40);
    // Boot's first journal read rejected → loaded stays false, no replay, old log intact.
    expect(harness.captureBodies).toHaveLength(0);
    expect((harness.store.sd_auto_frame_journal as JsonRecord[]).length).toBe(1);
    expect((harness.store.sd_auto_frame_journal as JsonRecord[])[0]!.operationId).toBe(operationId);

    // Reading autoState fails once right after the replay response: the journal
    // must survive instead of being deleted with an unconfirmed state.
    const baseImpl = harness.fetchMock.getMockImplementation();
    let injectReadFailure = true;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture') && injectReadFailure) {
        injectReadFailure = false;
        harness.failNextStorageGets(1, 'sd_auto_capture');
      }
      return baseImpl!(input, init);
    });
    const first = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(first.ok).toBe(false);
    expect(harness.captureBodies.length).toBeGreaterThanOrEqual(1);
    expect(harness.captureBodies[0]!.operationId).toBe(operationId);
    expect((harness.store.sd_auto_frame_journal as JsonRecord[]).length).toBe(1);

    const second = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(harness.promoteBodies[0]!.cardIds).toHaveLength(13);
    expect(harness.promoteBodies[0]!.cardIds).toContain('frame-g-13');
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P0 正常上传拿到 cardId 后 storage.get 失败：journal 保留，恢复后由待确认结算持久化并清理', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const baseImpl = harness.fetchMock.getMockImplementation();
    let resolveCapture: ((value: unknown) => void) | null = null;
    let captureRequests = 0;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        captureRequests += 1;
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      return baseImpl!(input, init);
    });
    const tickPromise = harness.autoTick(1);
    await waitUntil(() => resolveCapture !== null);
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 1;
    });
    harness.failNextStorageGets(1, 'sd_auto_capture');
    resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-late-read', anchor: '0:07' }));
    await expect(tickPromise).rejects.toThrow(/storage\.get failed/i);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual(['frame-1']);
    expect(state.pendingFrameUploads).toBe(1);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);

    const stopped = await harness.send({ type: 'SD_BG_AUTO_STOP' });
    expect(stopped.ok).toBe(true);
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual(['frame-1', 'frame-late-read']);
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.pendingFrameCount).toBe(0);
    expect(captureRequests).toBe(1);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
  });

  it('P0 cardId 已写入 autoState 后校验读失败：journal 保留不被删，恢复后对账去重并清理', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    const baseImpl = harness.fetchMock.getMockImplementation();
    let resolveCapture: ((value: unknown) => void) | null = null;
    let captureCalls = 0;
    let autoReconcileAttempted = false;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        captureCalls += 1;
        if (captureCalls === 1) {
          return new Promise((resolve) => {
            resolveCapture = resolve;
          });
        }
        autoReconcileAttempted = true;
        return Promise.reject(new Error('reconcile offline'));
      }
      return baseImpl!(input, init);
    });
    const tickPromise = harness.autoTick(1);
    await waitUntil(() => resolveCapture !== null);
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 1;
    });
    // +1 commit readAutoState, +2 refreshBadge, +3 verification readAutoState.
    const verifyReadOrdinal = harness.getStorageGetCount('sd_auto_capture') + 3;
    harness.failStorageGetAtCall('sd_auto_capture', verifyReadOrdinal);
    resolveCapture!(jsonResponse({ ok: true, cardId: 'frame-verify-fail', anchor: '0:05' }));
    await expect(tickPromise).rejects.toThrow(/storage\.get failed/i);
    await waitUntil(() => autoReconcileAttempted);

    let state = asRecord(harness.store.sd_auto_capture);
    // The cardId write succeeded, but the verification read failed → journal MUST survive.
    expect(state.cardIds).toEqual(['frame-1', 'frame-verify-fail']);
    expect(state.capturedFrames).toBe(2);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);

    // Read recovers: a later reconcile replays the same operationId, dedupes by
    // cardId (frame count stays 2) and finally deletes the journal.
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            cardId: 'frame-verify-fail',
            anchor: '0:05',
            idempotent_replay: true
          })
        );
      }
      return baseImpl!(input, init);
    });
    // A failed replay (verify-read) now enters the same no-progress backoff as
    // other zero-progress rounds; a manual promote forces past it.
    await harness.send({ type: 'SD_BG_AUTO_PROMOTE', scope: 'sealed' });
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 0;
    });
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual(['frame-1', 'frame-verify-fail']);
    expect(state.capturedFrames).toBe(2);
  });

  it('P0 首次占位 pending 写失败不永久锁死：释放占位，恢复后 pending 归零，切 B 后 A 正常封口入池', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    const frameIds = seedFrames(harness, 1, 'frame-a');
    const before = asRecord(harness.store.sd_auto_capture);
    harness.store.sd_auto_capture = {
      ...before,
      recentThumbs: [
        {
          cardId: frameIds[0],
          t: 10,
          anchor: '0:10',
          thumbUrl: 'data:image/jpeg;base64,AAA',
          capturedAt: '2026-12-25T10:00:00.000Z',
          seq: 1
        }
      ]
    };
    const captureBodiesBefore = harness.captureBodies.length;
    harness.failNextStorageSets(2);
    await expect(harness.autoTick(1)).rejects.toThrow(/QUOTA|quota/i);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(true);
    expect(state.capturedFrames).toBe(1);
    expect(state.pendingFrameUploads).toBe(0);
    expect(harness.captureBodies.length).toBe(captureBodiesBefore);

    switchToLessonB(harness);
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await waitUntil(() => harness.promoteBodies.length === 1);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual(frameIds);
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(2);
    expect(state.active).toBe(true);
  });

  it('P0 停定时器后写失败不留 active=true 无定时器僵尸态：恢复定时器并可继续 tick', async () => {
    vi.useFakeTimers();
    const harness = await createBackgroundHarness();
    const startPromise = harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 3,
      withAudio: false,
      autoPromote: false
    });
    await vi.advanceTimersByTimeAsync(1000);
    const started = await startPromise;
    expect(started.ok).toBe(true);
    const before = asRecord(harness.store.sd_auto_capture);
    harness.store.sd_auto_capture = {
      ...before,
      recentThumbs: [
        {
          cardId: 'frame-1',
          t: 10,
          anchor: '0:10',
          thumbUrl: 'data:image/jpeg;base64,AAA',
          capturedAt: '2026-12-25T10:00:00.000Z',
          seq: 1
        }
      ]
    };
    harness.failNextStorageSets(2);
    const stopPromise = harness.send({ type: 'SD_BG_AUTO_STOP' });
    await vi.advanceTimersByTimeAsync(500);
    const stopRes = await stopPromise;
    expect(stopRes.ok).toBe(false);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(true);
    const capturesBefore = harness.captureCalls;
    await vi.advanceTimersByTimeAsync(3500);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    state = asRecord(harness.store.sd_auto_capture);
    expect(harness.captureCalls).toBeGreaterThan(capturesBefore);
    expect(Number(state.capturedFrames)).toBeGreaterThan(1);
    vi.useRealTimers();
  });

  it('P1 重放本地幂等：cardId 已在会话内时不重复累加 capturedFrames/指纹/序号，并清理 journal', async () => {
    const cardIds = Array.from({ length: 13 }, (_, index) => `frame-i-${index + 1}`);
    const snapshot = stoppedLessonSnapshot(1, cardIds, {
      lastFrameSignature: 'sig-13',
      lastCardId: 'frame-i-13',
      lastCaptureAt: '2026-12-25T10:09:00.000Z'
    });
    const operationId = 'ext-frame-1-13-idem';
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          ...snapshot,
          active: false,
          autoPromote: false,
          completedSessions: [snapshot]
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-i-13', anchor: '0:13' }
      }
    });
    await waitUntil(() => harness.captureBodies.length === 1);
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 0;
    });
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.capturedFrames).toBe(13);
    expect(state.cardIds).toEqual(cardIds);
    expect(state.lastFrameSignature).toBe('sig-13');
    expect(state.lastCardId).toBe('frame-i-13');
    expect(state.lastCaptureAt).toBe('2026-12-25T10:09:00.000Z');
    expect((state.recentThumbs as unknown[]).length).toBe(0);
    const sealed = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealed.capturedFrames).toBe(13);
    expect(sealed.cardIds).toEqual(cardIds);
  });

  it('P1 journal 满载（条数或 4 MiB 字节）不挤掉旧未结清项：暂停新截帧并告警', async () => {
    for (const scenario of ['count', 'bytes'] as const) {
      const entryCount = scenario === 'count' ? 4 : 2;
      const imagePadding = scenario === 'count' ? 8 : 2_200_000;
      const entries = Array.from({ length: entryCount }, (_, index) => {
        const entry = makeJournalEntry({
          operationId: `ext-frame-1-${10 + index}-old-${index}`,
          sessionId: 1,
          seq: 10 + index
        });
        (entry.body as JsonRecord).image = `data:image/jpeg;base64,${'A'.repeat(imagePadding)}`;
        return entry;
      });
      const operationIds = entries.map((entry) => String(entry.operationId));
      const harness = await createBackgroundHarness({
        seed: {
          sd_auto_capture: makeCompletedAutoState({
            active: true,
            sessionId: 1,
            url: LESSON_A_URL,
            lessonUrl: 'https://www.bilibili.com/video/BV1',
            capturedFrames: 12,
            cardIds: Array.from({ length: 12 }, (_, index) => `frame-old-${index + 1}`),
            pendingFrameUploads: entryCount,
            pendingFrameCount: entryCount,
            withAudio: false,
            audioPending: false,
            audioCardIds: [],
            audioCardId: null,
            audio: null,
            autoPromote: false,
            completedSessions: [],
            stoppedAt: null
          }),
          sd_auto_frame_journal: entries
        }
      });
      const baseImpl = harness.fetchMock.getMockImplementation();
      const attemptedOperationIds: string[] = [];
      harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
        if (String(input).endsWith('/api/capture')) {
          const body =
            init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
          attemptedOperationIds.push(String(body.operationId));
          return Promise.reject(new Error('offline during reconcile'));
        }
        return baseImpl!(input, init);
      });
      await harness.autoTick(1);
      const journal = harness.store.sd_auto_frame_journal as JsonRecord[];
      expect(journal.map((entry) => entry.operationId)).toEqual(operationIds);
      const state = asRecord(harness.store.sd_auto_capture);
      expect(state.capturedFrames).toBe(12);
      expect(state.pendingFrameUploads).toBe(entryCount);
      expect(String(state.lastError)).toContain('已满');
      // Only reconcile replays of the old operations happened; the new frame was not sent.
      expect(attemptedOperationIds.length).toBeGreaterThan(0);
      expect(attemptedOperationIds.every((op) => operationIds.includes(op))).toBe(true);
    }
  });

  it('P1 仅首帧缺口条目仍可见；切 B 后 B 的 unreconciledFrameCount 显式清零', async () => {
    const gapEntry = buildSealedArchiveEntry(
      {
        sessionId: 9,
        capturedFrames: 0,
        cardIds: [],
        unreconciledFrameCount: 1,
        stoppedAt: '2026-12-25T10:00:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.PROMOTED }
    )!;
    expect(gapEntry.unreconciledFrameCount).toBe(1);
    expect(
      shouldShowSealedRecap(
        { active: false, capturedFrames: 0, sealedSessions: [gapEntry] },
        gapEntry,
        Date.parse('2026-12-25T10:05:00.000Z')
      )
    ).toBe(true);
    const noGap = { ...gapEntry, unreconciledFrameCount: 0 };
    expect(
      shouldShowSealedRecap(
        { active: false, capturedFrames: 0, sealedSessions: [noGap] },
        noGap,
        Date.parse('2026-12-25T10:05:00.000Z')
      )
    ).toBe(false);

    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    seedFrames(harness, 2, 'frame-gap');
    const before = asRecord(harness.store.sd_auto_capture);
    harness.store.sd_auto_capture = { ...before, unreconciledFrameCount: 2 };
    switchToLessonB(harness);
    await harness.autoTick(1);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(2);
    expect(state.unreconciledFrameCount).toBe(0);
    const sealedA = asRecord((state.sealedSessions as unknown[])[0]);
    expect(sealedA.sessionId).toBe(1);
    expect(sealedA.unreconciledFrameCount).toBe(2);
  });

  it('P1 手动补交（scope sealed + targetSessionId）显式对账重放，停止态 + 自动归档关闭也能一次成功', async () => {
    const frameIds = Array.from({ length: 12 }, (_, index) => `frame-m-${index + 1}`);
    const operationId = 'ext-frame-1-13-manual';
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds: frameIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: false,
          completedSessions: []
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-m-13', anchor: '0:13' }
      },
      failFirstJournalGets: 1
    });
    await sleep(40);
    expect(harness.captureBodies).toHaveLength(0);
    const res = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(harness.captureBodies.some((body) => body.operationId === operationId)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(harness.promoteBodies[0]!.cardIds).toHaveLength(13);
    expect(harness.promoteBodies[0]!.cardIds).toContain('frame-m-13');
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(0);
  });

  it('P1 ROTATE 回复丢失/超时后关标签：stop 返回 auto-2 的 B 尾音绝不落入 A', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      streamId: 'stream-rotate-lost',
      intervalSeconds: 120,
      withAudio: true,
      autoPromote: true
    });
    expect(started.ok).toBe(true);
    await sleep(1250);
    seedFrames(harness, 2, 'frame-rot');
    harness.offscreen.stopResult = defaultStopResult({
      sessionId: 'auto-2',
      operationId: 'op-b-tail',
      durationMs: 3000,
      segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-b-lost-tail', anchor: '0:03' }],
      upload: { ok: true, transport: 'websocket', cardId: 'audio-b-lost-tail', anchor: '0:03' }
    });
    switchToLessonB(harness);
    harness.loseNextRotate();
    const tickPromise = harness.autoTick(1);
    await waitUntil(() =>
      harness.offscreenMessages.some((message) => message.type === 'SD_OFFSCREEN_STOP')
    );
    harness.emitTabRemoved(7);
    await tickPromise;
    await waitUntil(() => harness.promoteBodies.length >= 1);
    await sleep(40);

    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.active).toBe(false);
    const bodyB = harness.promoteBodies
      .map(asRecord)
      .find((body) => sessionLocalOf(body.sessionId) === 2);
    expect(bodyB).toBeTruthy();
    expect(bodyB!.cardIds).toContain('audio-b-lost-tail');
    const sealedA = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1);
    expect(sealedA).toBeTruthy();
    expect(sealedA!.cardIds).not.toContain('audio-b-lost-tail');
    expect(sealedA!.audioCardIds).not.toContain('audio-b-lost-tail');
    // A's own audio confirmation is still unknown/lost — never silently complete.
    expect(sealedA!.audioPending === true || Boolean(sealedA!.audioError)).toBe(true);
    const sealedB = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 2);
    if (sealedB) {
      expect(sealedB.cardIds).toContain('audio-b-lost-tail');
    }

    // A's own background upload settles later → A promotes with its own audio only.
    await harness.send({
      type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
      result: {
        ok: true,
        sessionId: 'auto-1',
        allSegmentsOk: true,
        pendingForSession: 0,
        pendingUploads: 0,
        pendingError: null,
        durationMs: 2000,
        anchor: '0:02',
        segments: [{ segmentIndex: 0, ok: true, cardId: 'audio-a-late', anchor: '0:02' }]
      },
      pendingUploads: 0,
      pendingError: null,
      backgroundUploads: 0
    });
    await waitUntil(
      () => harness.promoteBodies.filter((body) => sessionLocalOf(body.sessionId) === 1).length >= 2
    );
    const bodyA = harness.promoteBodies
      .map(asRecord)
      .filter((body) => sessionLocalOf(body.sessionId) === 1)
      .pop()!;
    expect(bodyA.cardIds).toContain('audio-a-late');
    expect(bodyA.cardIds).not.toContain('audio-b-lost-tail');
    state = asRecord(harness.store.sd_auto_capture);
    expect((state.sealedSessions as JsonRecord[]).length).toBeGreaterThanOrEqual(2);
  });

  it('P1 已有指纹时只以指纹为准：13 帧入池后晚到 1 张音频卡仍可重新补交', async () => {
    const frameIds = Array.from({ length: 13 }, (_, index) => `frame-fp-${index + 1}`);
    const fingerprint = JSON.stringify({
      cardIds: [...frameIds].sort(),
      audioCardIds: [],
      capturedFrames: 13
    });
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: true,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 13,
          cardIds: [...frameIds],
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: true,
          promotedAt: '2026-12-25T10:11:00.000Z',
          promotedSessionId: 1,
          promotedFrameCount: 13,
          promotedFingerprints: { '1': fingerprint }
        })
      }
    });
    await sleep(40);
    const before = asRecord(harness.store.sd_auto_capture);
    harness.store.sd_auto_capture = {
      ...before,
      audioCardIds: ['audio-late-fp'],
      audioCardId: 'audio-late-fp',
      cardIds: [...frameIds, 'audio-late-fp']
    };
    // Auto-archive path (requestAutoArchive → stoppedCurrentPending) must see
    // the fingerprint mismatch even though capturedFrames is still 13.
    await harness.send({ type: 'SD_BG_AUTO_STATE' });
    await waitUntil(() => harness.promoteBodies.length === 1);
    const body = harness.promoteBodies[0]!;
    expectSessionLocal(body.sessionId, 1);
    expect(body.cardIds).toEqual([...frameIds, 'audio-late-fp']);
    expect(body.audioCardIds).toEqual(['audio-late-fp']);

    const again = await harness.send({ type: 'SD_BG_AUTO_PROMOTE' });
    expect(again.ok).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
  });

  it('P1/P2 封口条展示历史 audioError；可操作失败项严格优先于已入池缺口项；持久化 archiveExtraTaskIds', async () => {
    const popupSrc = read('extension/popup.js');
    expect(popupSrc).toContain('sealed.audioError');
    expect(popupSrc).toContain('录音告警');

    const now = Date.parse('2026-12-26T10:00:00.000Z');
    const failedA = buildSealedArchiveEntry(
      {
        sessionId: 1,
        capturedFrames: 4,
        cardIds: ['a-1'],
        stoppedAt: '2026-12-26T09:00:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.FAILED, archiveError: 'offline' }
    )!;
    const gapB = buildSealedArchiveEntry(
      {
        sessionId: 2,
        capturedFrames: 5,
        cardIds: ['b-1'],
        unreconciledFrameCount: 1,
        stoppedAt: '2026-12-26T09:50:00.000Z'
      },
      {
        archiveStatus: SEALED_STATUS.PROMOTED,
        archivedAt: '2026-12-26T09:55:00.000Z'
      }
    )!;
    const recap = selectSealedRecap(
      { active: false, capturedFrames: 0, sealedSessions: [failedA, gapB] },
      now
    );
    expect(recap.entry?.sessionId).toBe(1);
    expect(recap.pendingCount).toBe(1);
    expect(sealedPromoteButtonLabel(recap.entry)).toBe('重试入池');
    const gapOnly = selectSealedRecap(
      { active: false, capturedFrames: 0, sealedSessions: [gapB] },
      now
    );
    expect(gapOnly.entry?.sessionId).toBe(2);
    expect(gapOnly.pendingCount).toBe(0);
    expect(shouldShowSealedRecap({ active: false, capturedFrames: 0 }, gapB, now)).toBe(true);

    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    seedFrames(harness, 2, 'frame-extra');
    switchToLessonB(harness);
    await harness.autoTick(1);
    await sleep(30);
    const baseImpl = harness.fetchMock.getMockImplementation();
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/tasks/promote')) {
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        harness.promoteBodies.push(body);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            task: { id: 'task-a', title: 'A' },
            extraTasks: [{ id: 'task-a-extra-1', title: 'extra' }]
          })
        );
      }
      return baseImpl!(input, init);
    });
    const res = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const state = asRecord(harness.store.sd_auto_capture);
    const sealedA = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1)!;
    expect(sealedA.archiveTaskId).toBe('task-a');
    expect(sealedA.archiveExtraTaskIds).toEqual(['task-a-extra-1']);
    expect(state.sessionId).toBe(2);
    expect(state.active).toBe(true);
  });
});

describe('v0.7.6 Astra 第三轮终审闭合回归（故障注入）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const LESSON_A_URL = 'https://www.bilibili.com/video/BV1?p=1';
  const LESSON_B_URL = 'https://www.bilibili.com/video/BV1?p=2';
  const TOKEN = '{{SECRET_7mzn4tyq}}';

  function switchToLessonB(harness: BackgroundHarness): void {
    harness.tab.url = LESSON_B_URL;
    harness.page.url = LESSON_B_URL;
    harness.page.lessonTitle = 'P2 反向传播';
    harness.page.lessonHints = { partTitle: '反向传播', collectionTitle: '动手学深度学习v2' };
    harness.page.captions = [{ from: 100, to: 104, text: 'B-cue-1' }];
    harness.page.captionIntervals = [[100, 104]];
  }

  function makeJournalEntry(overrides: JsonRecord = {}): JsonRecord {
    const sessionId = Number(overrides.sessionId) || 1;
    const operationId = String(overrides.operationId || `ext-frame-${sessionId}-13-r3`);
    const seq = Number(overrides.seq) || 13;
    return {
      operationId,
      sessionId,
      seq,
      createdAt: '2026-12-25T10:10:00.000Z',
      targetOrigin: 'http://127.0.0.1:47821',
      replayable: true,
      body: {
        label: 'web-auto-distill',
        source: 'extension',
        transport: 'http-json',
        operationId,
        capturedAt: '2026-12-25T10:10:00.000Z',
        track: 'distill',
        sessionId,
        url: 'https://www.bilibili.com/video/BV1',
        title: 'P1 卷积神经网络 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 卷积神经网络',
        t: 600,
        image: 'data:image/jpeg;base64,AAAA',
        autoDistill: { kind: 'web_distill', sessionId, seq, withAudio: false }
      },
      ...overrides
    };
  }

  it('P1-A journal 删除持续失败：单次触发 capture ≤ 1 次、无自激循环，恢复后仅本地清理', async () => {
    const frameIds = Array.from({ length: 12 }, (_, index) => `frame-del-${index + 1}`);
    const operationId = 'ext-frame-1-13-delete-fail';
    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: '',
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: true,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds: frameIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: true,
          promotedAt: null
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-del-13', anchor: '0:13' }
      }
    });
    await sleep(200);
    expect(harness.captureCalls).toBe(0);
    expect(harness.promoteBodies).toHaveLength(0);
    harness.store.sd_settings.token = TOKEN;
    // autoState read/write stays healthy; only journal persistence is rejected.
    harness.failNextStorageSets(1000, 'sd_auto_frame_journal');

    const first = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(first.ok).toBe(false);
    expect(first.code).toBe('frame_upload_pending');
    expect(harness.captureCalls).toBe(1);
    await sleep(150);
    expect(harness.captureCalls).toBe(1);

    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toEqual([...frameIds, 'frame-del-13']);
    expect(state.capturedFrames).toBe(13);
    expect(state.pendingFrameUploads).toBe(1);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);
    expect(harness.promoteBodies).toHaveLength(0);

    // A second manual retry knows the cardId is already confirmed: local delete only.
    const second = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(second.ok).toBe(false);
    expect(harness.captureCalls).toBe(1);
    // Auto-state triggers must respect the bounded no-progress backoff.
    await harness.send({ type: 'SD_BG_AUTO_STATE' });
    await sleep(60);
    expect(harness.captureCalls).toBe(1);

    harness.failNextStorageSets(0, 'sd_auto_frame_journal');
    const third = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(third.ok, JSON.stringify(third)).toBe(true);
    expect(harness.captureCalls).toBe(1);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(harness.promoteBodies[0]!.cardIds).toHaveLength(13);
    expect(harness.promoteBodies[0]!.cardIds).toContain('frame-del-13');
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(0);
  });

  it('P1-B 活跃会话启动首次读 journal 失败：立即恢复定时器并按退避重试对账后继续 tick', async () => {
    vi.useFakeTimers();
    const operationId = 'ext-frame-1-2-boot-retry';
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: true,
          sessionId: 1,
          tabId: 7,
          windowId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 1,
          cardIds: ['frame-boot-1'],
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          intervalSeconds: 3,
          autoPromote: false,
          stoppedAt: null
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1, seq: 2 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-boot-2', anchor: '0:02' }
      },
      failFirstJournalGets: 1
    });
    await vi.advanceTimersByTimeAsync(50);
    // Timer restore is independent from the failed journal read.
    expect(asRecord(harness.store.sd_auto_capture).active).toBe(true);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);

    // First backoff retry (1.5s) re-reads the journal, replays and clears it.
    await vi.advanceTimersByTimeAsync(1600);
    let state = asRecord(harness.store.sd_auto_capture);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(0);
    expect(state.capturedFrames).toBe(2);
    expect(state.cardIds).toEqual(['frame-boot-1', 'frame-boot-2']);
    expect(state.pendingFrameUploads).toBe(0);

    // The restored autoTick timer keeps running with no Popup/external event.
    const capturesBefore = harness.captureCalls;
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(1000);
    state = asRecord(harness.store.sd_auto_capture);
    expect(harness.captureCalls).toBeGreaterThan(capturesBefore);
    expect(Number(state.capturedFrames)).toBeGreaterThanOrEqual(3);
    vi.useRealTimers();
  });

  it('P1-C A 首帧无载荷降级为 unreconciledFrameCount=1 后真实切 B：A 保留在 completed/sealed，B 缺口清零', async () => {
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: true,
          sessionId: 1,
          tabId: 7,
          windowId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 0,
          cardIds: [],
          recentThumbs: [],
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          intervalSeconds: 120,
          autoPromote: false,
          completedSessions: [],
          sealedSessions: [],
          stoppedAt: null
        }),
        sd_auto_frame_journal: [
          {
            operationId: 'ext-frame-1-1-degraded',
            sessionId: 1,
            seq: 1,
            createdAt: '2026-12-25T10:00:00.000Z',
            replayable: false,
            body: null
          }
        ]
      }
    });
    await waitUntil(
      () => Number(asRecord(harness.store.sd_auto_capture).unreconciledFrameCount) === 1
    );
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.capturedFrames).toBe(0);
    expect(state.cardIds).toEqual([]);
    expect(state.pendingFrameUploads).toBe(0);
    expect(state.unreconciledFrameCount).toBe(1);
    expect(harness.store.sd_auto_frame_journal).toEqual([]);

    switchToLessonB(harness);
    harness.emitTabUpdated(7, { url: harness.tab.url, status: 'complete' }, { ...harness.tab });
    await waitUntil(() => {
      const current = asRecord(harness.store.sd_auto_capture);
      return (
        current.sessionId === 2 &&
        Array.isArray(current.completedSessions) &&
        current.completedSessions.length === 1
      );
    });
    state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(2);
    expect(state.unreconciledFrameCount).toBe(0);
    const completedA = asRecord((state.completedSessions as unknown[])[0]);
    expect(completedA.sessionId).toBe(1);
    expect(completedA.unreconciledFrameCount).toBe(1);
    expect(completedA.capturedFrames).toBe(0);
    expect(completedA.cardIds).toEqual([]);
    const sealedA = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1);
    expect(sealedA).toBeTruthy();
    expect(sealedA!.unreconciledFrameCount).toBe(1);
    expect(sealedA!.archiveStatus).toBe('ready');
    const recap = selectSealedRecap(state);
    expect(recap.entry?.sessionId).toBe(1);
  });

  it('P1-D 结果未知后重放遇 401：完整保留 journal 不计缺口不提前单交，换新令牌后找回第 13 帧', async () => {
    const frameIds = Array.from({ length: 12 }, (_, index) => `frame-auth-${index + 1}`);
    const operationId = 'ext-frame-1-13-auth';
    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: '',
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: true,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds: frameIds,
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: true,
          promotedAt: null
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1 })]
      }
    });
    await sleep(30);
    expect(harness.captureCalls).toBe(0);
    expect(harness.promoteBodies).toHaveLength(0);
    harness.store.sd_settings.token = 'old-token';
    const baseImpl = harness.fetchMock.getMockImplementation();
    let rejectedWithOldToken = 0;
    harness.fetchMock.mockImplementation(
      (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
        if (String(input).endsWith('/api/capture')) {
          const headers = (init && init.headers) || {};
          const values = Object.values(headers);
          if (!values.includes('new-token')) {
            rejectedWithOldToken += 1;
            return Promise.resolve(
              jsonResponse({ ok: false, error: 'unauthorized: invalid token' }, 401)
            );
          }
          const body =
            init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
          harness.captureBodies.push(body);
          return Promise.resolve(
            jsonResponse({
              ok: true,
              cardId: 'frame-auth-13',
              anchor: '0:13',
              idempotent_replay: true
            })
          );
        }
        if (String(input).endsWith('/api/tasks/promote')) {
          const body =
            init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
          harness.promoteBodies.push(body);
          return Promise.resolve(
            jsonResponse({
              ok: true,
              task: { id: `task-auth-${harness.promoteBodies.length}`, title: 'auth' }
            })
          );
        }
        return baseImpl!(input, init);
      }
    );

    const blocked = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('frame_upload_pending');
    expect(rejectedWithOldToken).toBe(1);
    expect(harness.captureBodies).toHaveLength(0);
    let state = asRecord(harness.store.sd_auto_capture);
    const keptJournal = harness.store.sd_auto_frame_journal as JsonRecord[];
    expect(keptJournal).toHaveLength(1);
    expect(keptJournal[0]!.operationId).toBe(operationId);
    expect(keptJournal[0]!.replayable).toBe(true);
    expect(Number(state.unreconciledFrameCount) || 0).toBe(0);
    expect(harness.promoteBodies).toHaveLength(0);

    // Auth backoff stops auto-state from hammering the desktop with 401s.
    await harness.send({ type: 'SD_BG_AUTO_STATE' });
    await sleep(60);
    expect(rejectedWithOldToken).toBe(1);
    expect(harness.promoteBodies).toHaveLength(0);

    harness.store.sd_settings.token = 'new-token';
    await harness.send({ type: 'SD_BG_AUTO_STATE' });
    await waitUntil(() => harness.promoteBodies.length === 1);
    state = asRecord(harness.store.sd_auto_capture);
    expect(harness.captureBodies).toHaveLength(1);
    expect(harness.captureBodies[0]!.operationId).toBe(operationId);
    expect(harness.promoteBodies[0]!.cardIds).toHaveLength(13);
    expect(harness.promoteBodies[0]!.cardIds).toContain('frame-auth-13');
    expect(harness.store.sd_auto_frame_journal).toEqual([]);
    expect(Number(state.unreconciledFrameCount) || 0).toBe(0);
  });

  it('P2 历史已完成会话的重复 cardId 成功结算不重标 pending、不复活到 completed', async () => {
    const sealedPromoted = buildSealedArchiveEntry(
      {
        sessionId: 1,
        url: LESSON_B_URL,
        lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
        title: 'A 历史课',
        capturedFrames: 2,
        cardIds: ['frame-dup-1', 'frame-dup-2'],
        withAudio: false,
        audioPending: false,
        audioCardIds: [],
        stoppedAt: '2026-12-25T10:00:00.000Z'
      },
      {
        archiveStatus: SEALED_STATUS.PROMOTED,
        archiveTaskId: 'task-old',
        archivedAt: '2026-12-25T10:01:00.000Z'
      }
    )!;
    const operationId = 'ext-frame-1-2-duplicate';
    const harness = await createBackgroundHarness({
      seed: {
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 2,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 0,
          cardIds: [],
          completedSessions: [],
          sealedSessions: [sealedPromoted],
          stoppedAt: '2026-12-25T10:20:00.000Z',
          autoPromote: false,
          promotedAt: null
        }),
        sd_auto_frame_journal: [makeJournalEntry({ operationId, sessionId: 1, seq: 2 })]
      },
      idempotentCaptures: {
        [operationId]: { cardId: 'frame-dup-2', anchor: '0:02' }
      }
    });
    await waitUntil(() => {
      const journal = harness.store.sd_auto_frame_journal;
      return Array.isArray(journal) && journal.length === 0;
    });
    const state = asRecord(harness.store.sd_auto_capture);
    const sealed = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1)!;
    expect(sealed.archiveStatus).toBe('promoted');
    expect(sealed.archiveTaskId).toBe('task-old');
    expect(sealed.archiveError).toBeNull();
    expect(sealed.capturedFrames).toBe(2);
    expect(state.completedSessions).toEqual([]);
  });

  it('P2 journal 4 MiB 容量按完整 JSON 数组字节数判断（含括号与逗号）', async () => {
    const entries = [1, 2, 3].map((seq) =>
      makeJournalEntry({ operationId: `ext-frame-1-${seq}-budget`, sessionId: 1, seq })
    );
    for (const entry of entries) (entry.body as JsonRecord).image = '';
    const encoder = new TextEncoder();
    const sizeOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
    const budget = 4 * 1024 * 1024;
    const baseSum = entries.reduce((sum, entry) => sum + sizeOf(entry), 0);
    const padding = budget - 1 - baseSum;
    expect(padding).toBeGreaterThan(0);
    (entries[1]!.body as JsonRecord).image = 'A'.repeat(padding);
    expect(sizeOf(entries[0]) + sizeOf(entries[1]) + sizeOf(entries[2])).toBe(budget - 1);

    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: '',
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: false,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          autoPromote: false,
          completedSessions: []
        }),
        sd_auto_frame_journal: [entries[0], entries[1]]
      }
    });
    await sleep(30);
    const moduleApi = (await import('../../extension/background.js')) as unknown as {
      frameJournalSerializedBytes: (value: unknown) => number;
      writeFrameJournalEntry: (entry: unknown) => Promise<Record<string, unknown>>;
    };
    expect(moduleApi.frameJournalSerializedBytes(entries)).toBe(budget + 3);
    const result = await moduleApi.writeFrameJournalEntry(entries[2]);
    expect(result.full).toBe(true);
    expect(result.reason).toBe('bytes');
    expect(result.persisted).toBe(false);
    const journal = harness.store.sd_auto_frame_journal as JsonRecord[];
    expect(journal.map((entry) => entry.operationId)).toEqual([
      entries[0]!.operationId,
      entries[1]!.operationId
    ]);
  });

  it('P2 content.js 单次 DOM 遍历 + 无视频短缓存 + iframe 可视尺寸门槛', () => {
    const contentSrc = read('extension/content.js');
    for (const needle of [
      'DEEP_MEDIA_SCAN_TTL_MS',
      'scanDeepMedia',
      'detectEmbeddedPlayerFromFrames',
      'deepMediaScanCache',
      'width < 160 || height < 90',
      'hasEmbeddedPlayer: mediaScan.hasEmbeddedPlayer'
    ]) {
      expect(contentSrc, `content.js missing ${needle}`).toContain(needle);
    }
    const starQueries = contentSrc.match(/querySelectorAll\('\*'\)/g) || [];
    expect(starQueries).toHaveLength(1);
  });
});

describe('v0.7.6 Astra 第四轮终审闭合回归（故障注入）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const LESSON_A_URL = 'https://www.bilibili.com/video/BV1?p=1';
  const LESSON_B_URL = 'https://www.bilibili.com/video/BV1?p=2';
  const TOKEN = '{{SECRET_7mzn4tyq}}';

  function makeJournalEntry(overrides: JsonRecord = {}): JsonRecord {
    const sessionId = Number(overrides.sessionId) || 1;
    const operationId = String(overrides.operationId || `ext-frame-${sessionId}-13-r4`);
    const seq = Number(overrides.seq) || 13;
    return {
      operationId,
      sessionId,
      seq,
      createdAt: '2026-12-25T10:10:00.000Z',
      targetOrigin: 'http://127.0.0.1:47821',
      replayable: true,
      body: {
        label: 'web-auto-distill',
        source: 'extension',
        transport: 'http-json',
        operationId,
        capturedAt: '2026-12-25T10:10:00.000Z',
        track: 'distill',
        sessionId,
        url: 'https://www.bilibili.com/video/BV1',
        title: 'P1 卷积神经网络 · 动手学深度学习v2',
        course: '动手学深度学习v2',
        lessonTitle: 'P1 卷积神经网络',
        t: 600,
        image: 'data:image/jpeg;base64,AAAA',
        autoDistill: { kind: 'web_distill', sessionId, seq, withAudio: false }
      },
      ...overrides
    };
  }

  async function countZeroProgressReplays(
    rejectCapture: (attempt: number) => unknown
  ): Promise<number> {
    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: '',
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: true,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: false,
          sessionId: 1,
          url: LESSON_A_URL,
          lessonUrl: 'https://www.bilibili.com/video/BV1',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 12,
          cardIds: Array.from({ length: 12 }, (_, index) => `frame-z-${index + 1}`),
          pendingFrameUploads: 1,
          pendingFrameCount: 1,
          stoppedAt: '2026-12-25T10:10:00.000Z',
          autoPromote: true,
          promotedAt: null
        }),
        sd_auto_frame_journal: [makeJournalEntry({ sessionId: 1 })]
      }
    });
    await sleep(200);
    expect(harness.captureCalls).toBe(0);
    harness.store.sd_settings.token = TOKEN;
    harness.store.sd_auto_capture = {
      ...asRecord(harness.store.sd_auto_capture),
      autoPromote: true
    };
    const baseImpl = harness.fetchMock.getMockImplementation();
    let attempt = 0;
    let rejectMode = true;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        attempt += 1;
        if (!rejectMode) {
          return Promise.resolve(
            jsonResponse({
              ok: true,
              cardId: 'frame-z-13',
              anchor: '0:13',
              idempotent_replay: true
            })
          );
        }
        return Promise.resolve(rejectCapture(attempt));
      }
      if (String(input).endsWith('/api/tasks/promote')) {
        const body =
          init && typeof init.body === 'string' ? (JSON.parse(init.body) as JsonRecord) : {};
        harness.promoteBodies.push(body);
        return Promise.resolve(
          jsonResponse({
            ok: true,
            task: { id: `task-z-${harness.promoteBodies.length}`, title: 'z' }
          })
        );
      }
      return baseImpl!(input, init);
    });
    // First non-forced reconcile actually attempts the capture once.
    await harness.ensureFrameJournalReconciled();
    expect(attempt).toBe(1);
    for (let round = 0; round < 5; round += 1) {
      // Mirror Popup polling: every status refresh re-enters auto-archive
      // (which itself reconciles the journal).
      await harness.send({ type: 'SD_BG_AUTO_STATE' });
      await sleep(150);
      if (attempt > 0) {
        break;
      }
      await sleep(80);
    }
    expect(attempt).toBe(1);
    // Direct journal reconcile (same entry the status path uses). Backoff must
    // have already started after the first failed capture, so this still does
    // not send a second request.
    const reconciled = await harness.ensureFrameJournalReconciled();
    expect(reconciled.deferred).toBe(true);
    expect(attempt).toBe(1);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);
    expect(Number(asRecord(harness.store.sd_auto_capture).unreconciledFrameCount) || 0).toBe(0);
    expect(harness.promoteBodies).toHaveLength(0);
    // force: true (manual) replays immediately past the backoff.
    rejectMode = false;
    const forced = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(forced.ok, JSON.stringify(forced)).toBe(true);
    expect(attempt).toBe(2);
    expect(harness.promoteBodies).toHaveLength(1);
    expect(harness.promoteBodies[0]!.cardIds).toHaveLength(13);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(0);
    return attempt;
  }

  it('P1-A 三类零进展重放（断连 / 503 / 缺 cardId）均进入退避：5 次自动对账只发 1 次 capture，force 立即重放', async () => {
    const callsDisconnect = await countZeroProgressReplays(() =>
      jsonResponse({ ok: false, error: 'network down' }, 0)
    );
    expect(callsDisconnect).toBe(2);
    const calls503 = await countZeroProgressReplays(() =>
      jsonResponse({ ok: false, error: 'service unavailable' }, 503)
    );
    expect(calls503).toBe(2);
    const callsNoCard = await countZeroProgressReplays(() => jsonResponse({ ok: true }));
    expect(callsNoCard).toBe(2);
  });

  it('P1-B 三课组合：旧失败有卡课优先于纯缺口课；补交课 1 成功后才展示课 2 缺口且隐藏按钮', async () => {
    const failedA = buildSealedArchiveEntry(
      {
        sessionId: 1,
        url: LESSON_A_URL,
        lessonUrl: 'https://www.bilibili.com/video/BV1',
        title: '课 1 有卡失败',
        capturedFrames: 3,
        cardIds: ['a-1', 'a-2', 'a-3'],
        withAudio: false,
        audioPending: false,
        audioCardIds: [],
        stoppedAt: '2026-12-25T10:00:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.FAILED, archiveError: 'offline' }
    )!;
    const gapB = buildSealedArchiveEntry(
      {
        sessionId: 2,
        url: LESSON_B_URL,
        lessonUrl: 'https://www.bilibili.com/video/BV1?p=2',
        title: '课 2 仅缺口',
        capturedFrames: 0,
        cardIds: [],
        audioCardIds: [],
        unreconciledFrameCount: 1,
        stoppedAt: '2026-12-25T10:10:00.000Z'
      },
      { archiveStatus: SEALED_STATUS.READY }
    )!;
    const current = {
      sessionId: 3,
      capturedFrames: 0,
      cardIds: [],
      active: true
    };
    const auto = { ...current, sealedSessions: [failedA, gapB] };
    const recap = selectSealedRecap(auto, Date.parse('2026-12-25T10:20:00.000Z'));
    expect(recap.entry?.sessionId).toBe(1);
    expect(recap.pendingCount).toBe(1);
    expect(hasPromotableMaterial(recap.entry)).toBe(true);
    expect(sealedPromoteButtonLabel(recap.entry)).toBe('重试入池');

    const gapOnly = selectSealedRecap(
      { ...current, sealedSessions: [gapB] },
      Date.parse('2026-12-25T10:20:00.000Z')
    );
    expect(gapOnly.entry?.sessionId).toBe(2);
    expect(gapOnly.pendingCount).toBe(0);
    expect(hasPromotableMaterial(gapOnly.entry)).toBe(false);

    // Real background path: promote lesson 1 only, then lesson 2's gap is the
    // remaining recap with the button hidden.
    const harness = await createBackgroundHarness({
      seed: {
        sd_settings: {
          receiverUrl: 'http://127.0.0.1:47821',
          token: TOKEN,
          syncAudioWithDistill: false,
          smartFrameDedup: true,
          autoPromoteOnStop: false,
          dedupSensitivity: 'medium',
          autoIntervalSeconds: 3
        },
        sd_auto_capture: makeCompletedAutoState({
          active: true,
          sessionId: 3,
          tabId: 7,
          windowId: 1,
          url: 'https://www.bilibili.com/video/BV1?p=3',
          lessonUrl: 'https://www.bilibili.com/video/BV1?p=3',
          withAudio: false,
          audioPending: false,
          audioCardIds: [],
          audioCardId: null,
          audio: null,
          capturedFrames: 0,
          cardIds: [],
          completedSessions: [],
          sealedSessions: [failedA, gapB],
          autoPromote: false,
          stoppedAt: null
        })
      }
    });
    await sleep(30);
    const res = await harness.send({
      type: 'SD_BG_AUTO_PROMOTE',
      scope: 'sealed',
      targetSessionId: 1
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(harness.promoteBodies).toHaveLength(1);
    expectSessionLocal(harness.promoteBodies[0]!.sessionId, 1);
    expect(harness.promoteBodies[0]!.cardIds).toEqual(['a-1', 'a-2', 'a-3']);
    const state = asRecord(harness.store.sd_auto_capture);
    expect(state.sessionId).toBe(3);
    expect(state.active).toBe(true);
    const sealed1 = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 1);
    expect(sealed1!.archiveStatus).toBe('promoted');
    const sealed2 = (state.sealedSessions as JsonRecord[])
      .map(asRecord)
      .find((entry) => Number(entry.sessionId) === 2);
    expect(sealed2!.unreconciledFrameCount).toBe(1);
    const recapAfter = selectSealedRecap(state);
    expect(recapAfter.entry?.sessionId).toBe(2);
    expect(recapAfter.pendingCount).toBe(0);
    expect(hasPromotableMaterial(recapAfter.entry)).toBe(false);
    // A pure-gap entry (no frames/cards) hides the submit button in Popup; its
    // status label stays informational ("已入待蒸馏" or gap note), never a
    // clickable "重试入池".
    expect(sealedPromoteButtonLabel(recapAfter.entry)).toBe('入待蒸馏');
    expect(Boolean(recapAfter.entry?.unreconciledFrameCount)).toBe(true);
    const popupSrc = read('extension/popup.js');
    expect(popupSrc).toContain('hasPromotableMaterial');
    expect(popupSrc).toContain('!hasPromotableMaterial(sealed)');
    expect(popupSrc).toContain('button.dataset.sessionId = String(sealed.sessionId)');
  });

  it('P2 完整写失败降级元数据 + 上传确认 + 删日志失败：下一轮仅本地清理，不计缺口、不重复 capture', async () => {
    const harness = await createBackgroundHarness();
    const started = await harness.send({
      type: 'SD_BG_AUTO_START',
      tabId: 7,
      intervalSeconds: 120,
      withAudio: false,
      autoPromote: false
    });
    expect(started.ok).toBe(true);
    // Existing frame 1 is already settled; the next tick uploads frame 2.
    const baseImpl = harness.fetchMock.getMockImplementation();
    let resolveCapture: ((value: unknown) => void) | null = null;
    let captureAttempts = 0;
    harness.fetchMock.mockImplementation((input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/api/capture')) {
        captureAttempts += 1;
        return new Promise((resolve) => {
          resolveCapture = resolve;
        });
      }
      return baseImpl!(input, init);
    });
    // Full-body journal write fails once → metadata-only (replayable:false) row.
    harness.failNextStorageSets(1, 'sd_auto_frame_journal');
    const tickPromise = harness.autoTick(1);
    await waitUntil(() => resolveCapture !== null);
    const degradedJournal = harness.store.sd_auto_frame_journal as JsonRecord[];
    expect(degradedJournal).toHaveLength(1);
    expect(degradedJournal[0]!.replayable).toBe(false);
    expect(degradedJournal[0]!.body).toBeNull();

    // Upload succeeds and persists the cardId, but the confirmed cleanup delete
    // fails twice (tick finalize + immediate auto follow-up), so the row and the
    // in-memory confirmed marker survive until the next explicit reconcile.
    harness.failNextStorageSets(2, 'sd_auto_frame_journal');
    resolveCapture!(
      jsonResponse({ ok: true, cardId: 'frame-deg-13', anchor: '0:13', idempotent_replay: true })
    );
    await tickPromise;
    await sleep(40);
    let state = asRecord(harness.store.sd_auto_capture);
    expect(state.cardIds).toContain('frame-deg-13');
    expect(Number(state.unreconciledFrameCount) || 0).toBe(0);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(1);
    const capturesAfterTick = captureAttempts;

    // Next reconcile: the confirmed marker is checked BEFORE the metadata gap
    // branch, so this is a local delete only (no capture POST, no new gap).
    const reconciled = await harness.ensureFrameJournalReconciled({ force: true });
    expect(reconciled.removed).toBe(1);
    expect(captureAttempts).toBe(capturesAfterTick);
    state = asRecord(harness.store.sd_auto_capture);
    expect(Number(state.unreconciledFrameCount) || 0).toBe(0);
    expect((harness.store.sd_auto_frame_journal as unknown[]).length).toBe(0);

    // Nothing left to replay on a follow-up round.
    const again = await harness.ensureFrameJournalReconciled({ force: true });
    expect(again.removed).toBe(0);
    expect(captureAttempts).toBe(capturesAfterTick);
  });
});
