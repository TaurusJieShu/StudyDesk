import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-wave1-course-jump-mock',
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
  class FakeWebContents {
    static fromFrame = () => undefined;
  }
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    WebContents: FakeWebContents,
    webContents: new FakeWebContents(),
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

import {
  createCourseJumpController,
  normalizeCardSeekPayload,
  normalizeCourseOpenPayload,
  type CourseJumpControllerDeps
} from '../../src/main/main';
import {
  createCourseOpenFlow,
  isLegacyCourseOpenHandled,
  VAULT_SWITCH_BLOCK_MESSAGE,
  type CourseOpenFlowDeps
} from '../../src/renderer/src/features/studyDesk/useStudyDesk';
import {
  activeTranscriptSearchQuery,
  buildTranscriptClipboardText,
  filterTranscriptLines,
  formatTranscriptScopeLabel,
  formatTranscriptSearchEmptyMessage,
  formatTranscriptTimestampLabel,
  INITIAL_TRANSCRIPT_SEARCH_STATE,
  invokeTranscriptCopy,
  invokeTranscriptJump,
  isVerifiedWebTranscriptTask,
  reduceTranscriptSearch,
  resolveTranscriptJumpPlan,
  sanitizeTranscriptTaskTitle,
  TranscriptTabView,
  type TranscriptSearchState
} from '../../src/renderer/src/ui/TaskMaterialDrawer';
import type {
  CourseOpenPositionRequest,
  CourseOpenResult,
  PlaybackState
} from '../../src/shared/ipc';
import type { TaskMaterialSnapshot, TaskTranscriptLine } from '../../src/shared/taskInspector';

const REPO_ROOT = path.resolve(__dirname, '../..');
const URL_A = 'https://www.bilibili.com/video/BV1lessonA';
const URL_B = 'https://www.bilibili.com/video/BV1lessonB';
const URL_C = 'https://www.bilibili.com/video/BV1lessonC';

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makePlaybackState(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return {
    found: true,
    currentTime: 0,
    duration: 600,
    paused: true,
    error: null,
    playbackRate: 1,
    seeking: false,
    readyState: 4,
    ...overrides
  };
}

function makeJumpHarness(overrides: Partial<CourseJumpControllerDeps> = {}) {
  let currentUrl = URL_A;
  let generation = 1;
  let playbackSeconds = 0;
  const navigateCourse = vi.fn(async (url: string) => {
    currentUrl = url;
    generation += 1;
    return { ok: true };
  });
  const waitForVideoReady = vi.fn(async () => true);
  const seekTo = vi.fn(async (seconds: number) => {
    playbackSeconds = seconds;
    return true;
  });
  const probePlaybackNow = vi.fn(async (): Promise<PlaybackState> =>
    makePlaybackState({ currentTime: playbackSeconds })
  );
  const deps: CourseJumpControllerDeps = {
    getCurrentUrl: () => currentUrl,
    getNavigationGeneration: () => generation,
    isCourseViewAvailable: () => true,
    navigateCourse,
    waitForVideoReady,
    seekTo,
    probePlaybackNow,
    now: () => 0,
    sleep: async () => undefined,
    verifyTimeoutMs: 0,
    seekToleranceSeconds: 1,
    ...overrides
  };
  const controller = createCourseJumpController(deps);
  return {
    deps,
    controller,
    navigateCourse,
    waitForVideoReady,
    seekTo,
    probePlaybackNow,
    setCurrentUrl: (url: string) => {
      currentUrl = url;
    },
    setPlaybackSeconds: (seconds: number) => {
      playbackSeconds = seconds;
    },
    bumpGeneration: () => {
      generation += 1;
    }
  };
}

describe('Wave 1 D — trusted course jump controller', () => {
  it('does not reload the same lesson, waits for readiness, seeks 0:00 and verifies the real position', async () => {
    const harness = makeJumpHarness();
    const result = await harness.controller.jump({ url: URL_A, seconds: 0 });

    expect(result).toMatchObject({
      ok: true,
      status: 'located',
      url: URL_A,
      seconds: 0,
      requestId: 1,
      navigated: false
    });
    expect(harness.navigateCourse).not.toHaveBeenCalled();
    expect(harness.waitForVideoReady).toHaveBeenCalledTimes(1);
    expect(harness.seekTo).toHaveBeenCalledExactlyOnceWith(0);
    expect(harness.probePlaybackNow).toHaveBeenCalledTimes(1);
  });

  it('navigates a different lesson once, then reuses waitForVideoReady and seekTo', async () => {
    const harness = makeJumpHarness();
    const result = await harness.controller.jump({ url: URL_B, seconds: 612.5 });

    expect(result).toMatchObject({
      ok: true,
      status: 'located',
      url: URL_B,
      seconds: 612.5,
      requestId: 1,
      navigated: true
    });
    expect(harness.navigateCourse).toHaveBeenCalledExactlyOnceWith(URL_B);
    expect(harness.waitForVideoReady).toHaveBeenCalledTimes(1);
    expect(harness.seekTo).toHaveBeenCalledExactlyOnceWith(612.5);
  });

  it('reports openedOnly (never success) when the video is not ready', async () => {
    const harness = makeJumpHarness();
    harness.waitForVideoReady.mockResolvedValue(false);

    const result = await harness.controller.jump({ url: URL_B, seconds: 45 });

    expect(result).toMatchObject({
      ok: false,
      status: 'openedOnly',
      url: URL_B,
      seconds: 45,
      navigated: true
    });
    expect(result.error).toContain('视频尚未就绪');
    expect(harness.navigateCourse).toHaveBeenCalledTimes(1);
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('reports openedOnly when seekTo returns false and does not navigate again', async () => {
    const harness = makeJumpHarness();
    harness.seekTo.mockResolvedValue(false);

    const result = await harness.controller.jump({ url: URL_A, seconds: 45 });

    expect(result).toMatchObject({
      ok: false,
      status: 'openedOnly',
      seconds: 45,
      navigated: false
    });
    expect(result.error).toContain('位置设置失败');
    expect(harness.navigateCourse).not.toHaveBeenCalled();
  });

  it('reports openedOnly when the player is not actually at the requested position', async () => {
    const harness = makeJumpHarness();
    harness.probePlaybackNow.mockResolvedValue(makePlaybackState({ currentTime: 7 }));

    const result = await harness.controller.jump({ url: URL_B, seconds: 300 });

    expect(result).toMatchObject({ ok: false, status: 'openedOnly', seconds: 300 });
    expect(result.error).toContain('未能确认');
    expect(harness.navigateCourse).toHaveBeenCalledTimes(1);
    expect(harness.seekTo).toHaveBeenCalledTimes(1);
  });

  it('never reports located when an out-of-range target is clamped to the video end', async () => {
    const harness = makeJumpHarness();
    harness.probePlaybackNow.mockResolvedValue(
      makePlaybackState({ currentTime: 100, duration: 100 })
    );
    const result = await harness.controller.jump({ url: URL_B, seconds: 612 });

    expect(result).toMatchObject({
      ok: false,
      status: 'openedOnly',
      seconds: 612,
      actualSeconds: 100
    });
    expect(result.error).toContain('超出视频时长');
    expect(result.status).not.toBe('located');
  });

  it('supports plain URL open without waiting, seeking, or reporting success for an unrequested locate', async () => {
    const harness = makeJumpHarness();
    const result = await harness.controller.jump({ url: URL_B });

    expect(result).toMatchObject({
      ok: true,
      status: 'openedOnly',
      url: URL_B,
      seconds: null,
      navigated: true
    });
    expect(harness.navigateCourse).toHaveBeenCalledExactlyOnceWith(URL_B);
    expect(harness.waitForVideoReady).not.toHaveBeenCalled();
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('rejects file:// and non-http(s) targets before any navigation or seek', async () => {
    const harness = makeJumpHarness();

    const fileParsed = normalizeCourseOpenPayload({
      url: 'file:///Users/example/private/lecture.mp4',
      seconds: 12
    });
    expect(fileParsed.ok).toBe(true);
    if (!fileParsed.ok) return;
    const fileResult = await harness.controller.jump(fileParsed.request);
    expect(fileResult).toMatchObject({ ok: false, status: 'blocked' });
    expect(fileResult.error).toContain('本地文件');

    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,hello',
      'ftp://example.test/video',
      'chrome://settings'
    ]) {
      const parsed = normalizeCourseOpenPayload(badUrl);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      const blocked = await harness.controller.jump(parsed.request);
      expect(blocked.status, badUrl).toBe('blocked');
    }

    expect(harness.navigateCourse).not.toHaveBeenCalled();
    expect(harness.waitForVideoReady).not.toHaveBeenCalled();
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('rejects file:// CardSeek targets instead of seeking the currently open course', async () => {
    const harness = makeJumpHarness();
    const parsed = normalizeCardSeekPayload({
      seconds: 88,
      courseUrl: 'file:///tmp/local-video.mp4'
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await harness.controller.jump(parsed.request);
    expect(result).toMatchObject({ ok: false, status: 'blocked' });
    expect(harness.navigateCourse).not.toHaveBeenCalled();
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('resolves CardSeek cardId targets through the shared controller without duplicate navigation', async () => {
    const harness = makeJumpHarness({
      resolveCardCourseUrl: (cardId) => (cardId === 'card-b' ? URL_B : null),
      getCurrentUrl: () => URL_B
    });
    const parsed = normalizeCardSeekPayload({ seconds: 95, cardId: 'card-b' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await harness.controller.jump(parsed.request);
    expect(result).toMatchObject({ ok: true, status: 'located', seconds: 95, navigated: false });
    expect(harness.navigateCourse).not.toHaveBeenCalled();
    expect(harness.seekTo).toHaveBeenCalledExactlyOnceWith(95);
  });

  it('reports unavailable when the course view is not ready or navigation fails', async () => {
    const unavailable = makeJumpHarness({ isCourseViewAvailable: () => false });
    const unavailableResult = await unavailable.controller.jump({ url: URL_A, seconds: 12 });
    expect(unavailableResult).toMatchObject({ ok: false, status: 'unavailable' });
    expect(unavailable.seekTo).not.toHaveBeenCalled();

    const failedNav = makeJumpHarness({
      navigateCourse: vi.fn(async () => ({ ok: false, error: '加载失败' }))
    });
    const failedResult = await failedNav.controller.jump({ url: URL_B, seconds: 12 });
    expect(failedResult).toMatchObject({
      ok: false,
      status: 'unavailable',
      error: '加载失败',
      navigated: false
    });
    expect(failedNav.seekTo).not.toHaveBeenCalled();
  });

  it('supersedes a pending A -> B request so A never seeks after B starts', async () => {
    const navA = deferred<{ ok: boolean }>();
    const navB = deferred<{ ok: boolean }>();
    let currentUrl = URL_C;
    let generation = 1;
    let playbackSeconds = 0;
    const navigateCourse = vi.fn((url: string) => {
      if (url === URL_A) return navA.promise;
      if (url === URL_B) return navB.promise;
      return Promise.resolve({ ok: true });
    });
    const seekTo = vi.fn(async (seconds: number) => {
      playbackSeconds = seconds;
      return true;
    });
    const controller = createCourseJumpController({
      getCurrentUrl: () => currentUrl,
      getNavigationGeneration: () => generation,
      isCourseViewAvailable: () => true,
      navigateCourse,
      waitForVideoReady: vi.fn(async () => true),
      seekTo,
      probePlaybackNow: vi.fn(async () =>
        makePlaybackState({ currentTime: playbackSeconds, duration: 900 })
      ),
      now: () => 0,
      sleep: async () => undefined,
      verifyTimeoutMs: 0
    });

    const requestA = controller.jump({ url: URL_A, seconds: 111 });
    expect(navigateCourse).toHaveBeenCalledWith(URL_A);
    const requestB = controller.jump({ url: URL_B, seconds: 222 });
    expect(navigateCourse).toHaveBeenCalledWith(URL_B);
    expect(controller.getSequence()).toBe(2);
    expect(controller.getActiveTarget()).toContain('BV1lessonB');

    currentUrl = URL_B;
    generation += 1;
    navB.resolve({ ok: true });
    const resultB = await requestB;

    navA.resolve({ ok: true });
    const resultA = await requestA;

    expect(resultA).toMatchObject({ ok: false, status: 'superseded', requestId: 1 });
    expect(resultB).toMatchObject({
      ok: true,
      status: 'located',
      requestId: 2,
      seconds: 222
    });
    expect(seekTo).toHaveBeenCalledTimes(1);
    expect(seekTo).toHaveBeenCalledExactlyOnceWith(222);
  });

  it('invalidates a pending same-lesson wait when a newer request starts', async () => {
    const waitA = deferred<boolean>();
    let currentUrl = URL_A;
    let generation = 1;
    let playbackSeconds = 0;
    let waitCalls = 0;
    const seekTo = vi.fn(async (seconds: number) => {
      playbackSeconds = seconds;
      return true;
    });
    const controller = createCourseJumpController({
      getCurrentUrl: () => currentUrl,
      getNavigationGeneration: () => generation,
      isCourseViewAvailable: () => true,
      navigateCourse: vi.fn(async (url: string) => {
        currentUrl = url;
        generation += 1;
        return { ok: true };
      }),
      waitForVideoReady: vi.fn(() => {
        waitCalls += 1;
        return waitCalls === 1 ? waitA.promise : Promise.resolve(true);
      }),
      seekTo,
      probePlaybackNow: vi.fn(async () =>
        makePlaybackState({ currentTime: playbackSeconds, duration: 900 })
      ),
      now: () => 0,
      sleep: async () => undefined,
      verifyTimeoutMs: 0
    });

    const requestA = controller.jump({ url: URL_A, seconds: 111 });
    const requestB = controller.jump({ url: URL_B, seconds: 222 });
    const resultB = await requestB;
    expect(resultB.status).toBe('located');

    waitA.resolve(true);
    const resultA = await requestA;
    expect(resultA).toMatchObject({ ok: false, status: 'superseded', requestId: 1 });
    expect(seekTo).toHaveBeenCalledTimes(1);
    expect(seekTo).toHaveBeenCalledExactlyOnceWith(222);
  });

  it('invalidates a pending jump when the course view navigates elsewhere', async () => {
    const harness = makeJumpHarness();
    const wait = deferred<boolean>();
    harness.waitForVideoReady.mockReturnValue(wait.promise);

    const pending = harness.controller.jump({ url: URL_A, seconds: 30 });
    harness.setCurrentUrl(URL_C);
    harness.bumpGeneration();
    wait.resolve(true);

    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: 'superseded' });
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight jump when explicitly cancelled (for example CourseReload)', async () => {
    const harness = makeJumpHarness();
    const wait = deferred<boolean>();
    harness.waitForVideoReady.mockReturnValue(wait.promise);

    const pending = harness.controller.jump({ url: URL_A, seconds: 30 });
    harness.controller.invalidatePending();
    wait.resolve(true);

    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: 'superseded' });
    expect(harness.controller.getActiveTarget()).toBeNull();
    expect(harness.seekTo).not.toHaveBeenCalled();
  });

  it('breaks position verification out of a fake-clock timeout when the player never moves', async () => {
    let clock = 0;
    const probePlaybackNow = vi.fn(async () => makePlaybackState({ currentTime: 3 }));
    const harness = makeJumpHarness({
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      verifyTimeoutMs: 250,
      verifyIntervalMs: 100,
      probePlaybackNow
    });

    const result = await harness.controller.jump({ url: URL_A, seconds: 90 });
    expect(result).toMatchObject({ ok: false, status: 'openedOnly', seconds: 90 });
    expect(probePlaybackNow).toHaveBeenCalledTimes(4);
    expect(clock).toBe(300);
  });

  it('normalizes legacy and positioned payloads strictly', () => {
    expect(normalizeCourseOpenPayload(URL_A)).toEqual({
      ok: true,
      request: { url: URL_A, allowCurrentPage: false }
    });
    expect(normalizeCourseOpenPayload({ url: URL_A, seconds: -1 })).toEqual({
      ok: false,
      error: '无效的定位时刻'
    });
    expect(normalizeCourseOpenPayload({ url: URL_A, seconds: Number.NaN })).toMatchObject({
      ok: false
    });
    expect(normalizeCourseOpenPayload({ url: URL_A, seconds: 0 })).toEqual({
      ok: true,
      request: { url: URL_A, seconds: 0, allowCurrentPage: false }
    });
    expect(normalizeCourseOpenPayload({})).toEqual({
      ok: false,
      error: '缺少目标网页地址'
    });

    expect(normalizeCardSeekPayload(12)).toEqual({
      ok: true,
      request: { seconds: 12, allowCurrentPage: true }
    });
    expect(normalizeCardSeekPayload({ seconds: 12, cardId: 'card-1' })).toEqual({
      ok: true,
      request: { seconds: 12, cardId: 'card-1', allowCurrentPage: false }
    });
    expect(normalizeCardSeekPayload({ seconds: -2 })).toEqual({
      ok: false,
      error: '无效的跳转时刻',
      silent: true
    });
    expect(normalizeCardSeekPayload({ seconds: 12, courseUrl: 'file:///tmp/a.mp4' })).toEqual({
      ok: true,
      request: { seconds: 12, url: 'file:///tmp/a.mp4', allowCurrentPage: false }
    });
  });

  it('refuses numeric CardSeek while the course view is still the local start page', async () => {
    const harness = makeJumpHarness({ getCurrentUrl: () => 'file:///app/start.html' });
    const parsed = normalizeCardSeekPayload(12);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const result = await harness.controller.jump(parsed.request);
    expect(result).toMatchObject({ ok: false, status: 'blocked' });
    expect(harness.seekTo).not.toHaveBeenCalled();
  });
});

describe('Wave 1 D — WorkbenchPage gated flow and trusted IPC wiring', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeFlowHarness(overrides: Partial<CourseOpenFlowDeps> = {}) {
    const order: string[] = [];
    const notify = vi.fn();
    const flushVault = vi.fn(async () => {
      order.push('flush');
      return true;
    });
    const showWorkbench = vi.fn(() => {
      order.push('show-workbench');
      return true;
    });
    const openCourseAt = vi.fn(
      async (request: CourseOpenPositionRequest): Promise<CourseOpenResult> => {
        order.push(`open:${request.url}:${request.seconds ?? 'none'}`);
        return {
          ok: true,
          status: 'located',
          url: request.url,
          seconds: request.seconds ?? null,
          requestId: 1,
          navigated: false
        };
      }
    );
    const deps: CourseOpenFlowDeps = {
      standalone: false,
      getActiveModule: () => 'vault',
      flushVault,
      showWorkbench,
      openCourseAt,
      notify,
      ...overrides
    };
    return {
      deps,
      order,
      notify,
      flushVault: deps.flushVault,
      showWorkbench: deps.showWorkbench,
      openCourseAt: deps.openCourseAt
    };
  }

  it('awaits the Vault flush before switching to the visible workbench and opening the course', async () => {
    vi.useFakeTimers();
    const flushGate = deferred<boolean>();
    const harness = makeFlowHarness({
      flushVault: vi.fn(async () => {
        harness.order.push('flush-start');
        const ok = await flushGate.promise;
        harness.order.push('flush-end');
        return ok;
      })
    });
    const flow = createCourseOpenFlow(harness.deps);

    const pending = flow.open(URL_A, 0);
    await tick();
    expect(harness.order).toEqual(['flush-start']);
    expect(harness.showWorkbench).not.toHaveBeenCalled();
    expect(harness.openCourseAt).not.toHaveBeenCalled();

    flushGate.resolve(true);
    const result = await pending;

    expect(result).toMatchObject({ ok: true, status: 'located', seconds: 0 });
    expect(harness.order).toEqual([
      'flush-start',
      'flush-end',
      'show-workbench',
      `open:${URL_A}:0`
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not switch modules or navigate when the Vault flush fails', async () => {
    const harness = makeFlowHarness({
      flushVault: vi.fn(async () => false)
    });
    const flow = createCourseOpenFlow(harness.deps);

    const result = await flow.open(URL_A, 12);

    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      error: VAULT_SWITCH_BLOCK_MESSAGE
    });
    expect(harness.flushVault).toHaveBeenCalledTimes(1);
    expect(harness.showWorkbench).not.toHaveBeenCalled();
    expect(harness.openCourseAt).not.toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledWith('error', VAULT_SWITCH_BLOCK_MESSAGE);
  });

  it('blocks standalone module windows and invalid/file URLs before any side effect', async () => {
    const standalone = makeFlowHarness({ standalone: true });
    const standaloneFlow = createCourseOpenFlow(standalone.deps);
    const standaloneResult = await standaloneFlow.open(URL_A, 12);
    expect(standaloneResult.status).toBe('blocked');
    expect(standalone.flushVault).not.toHaveBeenCalled();
    expect(standalone.showWorkbench).not.toHaveBeenCalled();
    expect(standalone.openCourseAt).not.toHaveBeenCalled();

    const invalid = makeFlowHarness();
    const invalidFlow = createCourseOpenFlow(invalid.deps);
    const fileResult = await invalidFlow.open('file:///Users/example/secret.mp4', 12);
    expect(fileResult.status).toBe('blocked');
    expect(fileResult.error).toContain('本地文件');
    expect(invalid.flushVault).not.toHaveBeenCalled();
    expect(invalid.showWorkbench).not.toHaveBeenCalled();
    expect(invalid.openCourseAt).not.toHaveBeenCalled();

    const badTime = await invalidFlow.open(URL_A, Number.NaN);
    expect(badTime.status).toBe('blocked');
    expect(invalid.openCourseAt).not.toHaveBeenCalled();
  });

  it('supersedes A when B finishes the Vault flush first (A never opens or toasts)', async () => {
    const flushA = deferred<boolean>();
    const flushB = deferred<boolean>();
    let flushCalls = 0;
    const harness = makeFlowHarness({
      flushVault: vi.fn(() => {
        flushCalls += 1;
        return flushCalls === 1 ? flushA.promise : flushB.promise;
      })
    });
    const flow = createCourseOpenFlow(harness.deps);

    const requestA = flow.open(URL_A, 11);
    const requestB = flow.open(URL_B, 22);

    flushB.resolve(true);
    const resultB = await requestB;
    expect(resultB).toMatchObject({ ok: true, status: 'located', seconds: 22 });
    expect(harness.openCourseAt).toHaveBeenCalledTimes(1);
    expect(harness.openCourseAt).toHaveBeenCalledWith({ url: URL_B, seconds: 22 });

    flushA.resolve(true);
    const resultA = await requestA;
    expect(resultA).toMatchObject({ ok: false, status: 'superseded' });
    expect(harness.openCourseAt).toHaveBeenCalledTimes(1);
    expect(harness.showWorkbench).toHaveBeenCalledTimes(1);
    expect(harness.notify).not.toHaveBeenCalledWith('success', expect.stringContaining('0:11'));
  });

  it('suppresses a late A completion after B starts even when A already reached the IPC', async () => {
    const ipcA = deferred<CourseOpenResult>();
    let ipcCalls = 0;
    const harness = makeFlowHarness({
      getActiveModule: () => 'tasks',
      openCourseAt: vi.fn((request: CourseOpenPositionRequest) => {
        ipcCalls += 1;
        if (ipcCalls === 1) return ipcA.promise;
        return Promise.resolve({
          ok: true,
          status: 'located',
          url: request.url,
          seconds: request.seconds ?? null,
          requestId: 2,
          navigated: false
        } satisfies CourseOpenResult);
      })
    });
    const flow = createCourseOpenFlow(harness.deps);

    const requestA = flow.open(URL_A, 11);
    await tick();
    expect(ipcCalls).toBe(1);

    const requestB = flow.open(URL_B, 22);
    const resultB = await requestB;
    expect(resultB).toMatchObject({ ok: true, status: 'located', seconds: 22 });

    ipcA.resolve({
      ok: true,
      status: 'located',
      url: URL_A,
      seconds: 11,
      requestId: 1,
      navigated: false
    });
    const resultA = await requestA;
    expect(resultA).toMatchObject({ ok: false, status: 'superseded' });
    expect(harness.notify).not.toHaveBeenCalledWith('success', expect.stringContaining('0:11'));
    expect(harness.notify).toHaveBeenCalledWith('success', expect.stringContaining('0:22'));
  });

  it('distinguishes openedOnly, blocked, and unavailable responses without claiming success', async () => {
    const notify = vi.fn();
    const openedOnlyFlow = createCourseOpenFlow({
      standalone: false,
      getActiveModule: () => 'tasks',
      flushVault: vi.fn(async () => true),
      showWorkbench: vi.fn(() => true),
      openCourseAt: vi.fn(async (request): Promise<CourseOpenResult> => ({
        ok: false,
        status: 'openedOnly',
        url: request.url,
        seconds: request.seconds ?? null,
        error: '已打开网页，但视频尚未就绪，暂时无法定位',
        requestId: 1
      })),
      notify
    });

    const openedOnly = await openedOnlyFlow.open(URL_A, 612);
    expect(openedOnly).toMatchObject({ ok: false, status: 'openedOnly', seconds: 612 });
    expect(notify).toHaveBeenCalledWith('info', expect.stringContaining('未能定位到 10:12'));
    expect(notify).not.toHaveBeenCalledWith('success', expect.anything());

    const clampedNotify = vi.fn();
    const clampedFlow = createCourseOpenFlow({
      standalone: false,
      getActiveModule: () => 'tasks',
      flushVault: vi.fn(async () => true),
      showWorkbench: vi.fn(() => true),
      openCourseAt: vi.fn(async (request): Promise<CourseOpenResult> => ({
        ok: false,
        status: 'openedOnly',
        url: request.url,
        seconds: request.seconds ?? null,
        actualSeconds: 100,
        error: '目标时刻 10:12 超出视频时长 1:40',
        requestId: 2
      })),
      notify: clampedNotify
    });
    const clamped = await clampedFlow.open(URL_A, 612);
    expect(clamped).toMatchObject({
      ok: false,
      status: 'openedOnly',
      seconds: 612,
      actualSeconds: 100
    });
    expect(clampedNotify).toHaveBeenCalledWith('info', expect.stringContaining('实际停在 1:40'));
    expect(clampedNotify).not.toHaveBeenCalledWith('success', expect.anything());
    expect(
      clampedNotify.mock.calls.map(([tone, text]) => `${String(tone)}:${String(text)}`).join('\n')
    ).not.toContain('已打开网页并定位到 10:12');

    const blockedFlow = createCourseOpenFlow({
      standalone: false,
      getActiveModule: () => 'tasks',
      flushVault: vi.fn(async () => true),
      showWorkbench: vi.fn(() => true),
      openCourseAt: vi.fn(async () => {
        throw new Error('IPC 断开');
      }),
      notify
    });
    const unavailable = await blockedFlow.open(URL_A, 12);
    expect(unavailable).toMatchObject({
      ok: false,
      status: 'unavailable',
      error: 'IPC 断开'
    });
    expect(notify).toHaveBeenCalledWith('error', 'IPC 断开');
  });

  it('maps legacy booleans honestly (openedOnly with a requested seek is not success)', () => {
    expect(isLegacyCourseOpenHandled({ ok: true, status: 'located', seconds: 12 })).toBe(true);
    expect(isLegacyCourseOpenHandled({ ok: false, status: 'openedOnly', seconds: 12 })).toBe(false);
    expect(isLegacyCourseOpenHandled({ ok: true, status: 'openedOnly', seconds: null })).toBe(true);
    expect(isLegacyCourseOpenHandled({ ok: false, status: 'superseded' })).toBe(true);
    expect(isLegacyCourseOpenHandled({ ok: false, status: 'blocked' })).toBe(false);
    expect(isLegacyCourseOpenHandled({ ok: false, status: 'unavailable' })).toBe(false);
  });

  it('removes the 900 ms blind jump and keeps one trusted CourseOpen/CardSeek path', () => {
    const workbenchSource = readSource('src/renderer/src/pages/WorkbenchPage.tsx');
    expect(workbenchSource).not.toContain('900');
    expect(workbenchSource).not.toContain('window.setTimeout');
    expect(workbenchSource).not.toContain('targetSeconds > 0');
    expect(workbenchSource).toContain('createCourseOpenFlow');
    expect(workbenchSource).toContain("setActiveModuleState('workbench')");
    expect(workbenchSource).toContain('vaultHostRef.current.flushAll()');
    expect(workbenchSource).toContain('openCourseAtRef.current');
    expect(workbenchSource).toContain('isLegacyCourseOpenHandled');

    const studyDeskSource = readSource('src/renderer/src/features/studyDesk/useStudyDesk.ts');
    expect(studyDeskSource).toContain('export function createCourseOpenFlow');
    expect(studyDeskSource).toContain('openCourseAt');
    expect(studyDeskSource).toContain('window.studydesk?.seek(target)');
    expect(studyDeskSource).not.toContain('isSameLessonUrl(target.courseUrl');

    const mainSource = readSource('src/main/main.ts');
    expect(mainSource).toContain('const courseJumpController = createCourseJumpController');
    expect(mainSource).toContain('trustedIpc.on(IPC.CardSeek');
    expect(mainSource).toContain('trustedIpc.handle(IPC.CourseOpen');
    expect(mainSource.match(/courseJumpController\.jump/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(mainSource).not.toContain('trustedIpc.handle(IPC.CourseSeek');

    const apiSource = readSource('src/shared/api.ts');
    expect(apiSource).toContain('openCourse(input: CourseOpenRequest): Promise<CourseOpenResult>');
    expect(apiSource).toContain('export type {\n  CourseOpenPositionRequest');

    const preloadSource = readSource('src/preload/app.ts');
    expect(preloadSource).toContain('openCourse: (input: CourseOpenRequest)');
    expect(preloadSource).toContain('ipcRenderer.invoke(IPC.CourseOpen, input)');
    expect(preloadSource).not.toContain('CourseSeek');
  });
});

function makeTranscript(
  overrides: Partial<TaskTranscriptLine> & { id: string }
): TaskTranscriptLine {
  return {
    cardId: 'card-1',
    timeSeconds: 612,
    timeLabel: '10:12',
    text: '也就是说这一步用到了链式法则',
    sourceLabel: 'bilibili.com',
    ...overrides
  };
}

function makeSnapshot(overrides: Partial<TaskMaterialSnapshot> = {}): TaskMaterialSnapshot {
  return {
    ok: true,
    taskId: 'task-web',
    title: '凸优化第 3 讲',
    day: '2026-12-28',
    sourceUrl: URL_A,
    packId: null,
    kind: 'web_distill',
    status: 'distilled',
    summary: {
      headline: '凸优化第 3 讲',
      statusLabel: '已完成',
      pills: [],
      metaParts: [],
      stats: {
        frames: 0,
        transcripts: 0,
        audioRecordedSeconds: 0,
        durationSeconds: 0
      }
    } as unknown as TaskMaterialSnapshot['summary'],
    frames: [],
    totalFrames: 0,
    transcripts: [],
    totalTranscripts: 0,
    audioChunksCount: 0,
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    foregroundNote: null,
    webJumpSupported: true,
    videoStorage: 'external',
    sourceDisplayName: 'bilibili.com',
    ...overrides
  };
}

describe('Wave 1 E — transcript jump eligibility, range search, and timestamped copy', () => {
  const startLine = makeTranscript({
    id: 'line-start',
    timeSeconds: 0,
    timeLabel: '0:00',
    text: '开场先回顾一下上一讲的结论'
  });
  const estimatedLine = makeTranscript({
    id: 'line-est',
    timeSeconds: 612,
    timeLabel: '10:12',
    timeEstimated: true,
    text: '也就是说这一步用到了链式法则'
  });
  const timedLine = makeTranscript({
    id: 'line-timed',
    timeSeconds: 65,
    timeLabel: '1:05',
    text: '这里给出梯度下降的更新式'
  });
  const emptyLine = makeTranscript({
    id: 'line-empty',
    timeSeconds: null,
    timeLabel: '时间未知',
    timeEstimated: true,
    text: '没有时间标记的一句补充'
  });

  it('allows verified web jumps for 0:00 and estimated times, and degrades local/unverified/empty honestly', async () => {
    const webSnapshot = makeSnapshot();
    expect(isVerifiedWebTranscriptTask(webSnapshot)).toBe(true);

    const startPlan = resolveTranscriptJumpPlan(webSnapshot, startLine);
    expect(startPlan).toMatchObject({
      ok: true,
      url: URL_A,
      seconds: 0,
      label: '0:00'
    });
    const estimatedPlan = resolveTranscriptJumpPlan(webSnapshot, estimatedLine);
    expect(estimatedPlan).toMatchObject({
      ok: true,
      url: URL_A,
      seconds: 612,
      label: '10:12 ≈'
    });

    const localSnapshot = makeSnapshot({
      kind: 'local_video',
      sourceUrl: 'file:///Users/example/private/lecture.mp4',
      sourceDisplayName: 'lecture.mp4',
      webJumpSupported: false
    });
    expect(isVerifiedWebTranscriptTask(localSnapshot)).toBe(false);
    const localPlan = resolveTranscriptJumpPlan(localSnapshot, timedLine);
    expect(localPlan.ok).toBe(false);
    expect(localPlan.reason).toContain('本地视频暂不支持');

    const unverifiedWeb = makeSnapshot({ webJumpSupported: false });
    expect(resolveTranscriptJumpPlan(unverifiedWeb, timedLine).ok).toBe(false);

    const forgedFileWeb = makeSnapshot({ sourceUrl: 'file:///Users/example/lecture.mp4' });
    expect(resolveTranscriptJumpPlan(forgedFileWeb, timedLine).ok).toBe(false);

    const emptyPlan = resolveTranscriptJumpPlan(webSnapshot, emptyLine);
    expect(emptyPlan.ok).toBe(false);
    expect(emptyPlan.reason).toContain('没有可定位的时间');

    const openCourse = vi.fn(async () => true);
    const startJump = await invokeTranscriptJump({
      snapshot: webSnapshot,
      line: startLine,
      onOpenCourse: openCourse
    });
    expect(startJump.handled).toBe(true);
    expect(openCourse).toHaveBeenCalledExactlyOnceWith(URL_A, 0);

    const localJump = await invokeTranscriptJump({
      snapshot: localSnapshot,
      line: timedLine,
      onOpenCourse: openCourse
    });
    expect(localJump.handled).toBe(false);
    expect(openCourse).toHaveBeenCalledTimes(1);
  });

  it('preserves the ≈ marker in displayed timestamps and clipboard citations', () => {
    expect(formatTranscriptTimestampLabel(startLine)).toBe('0:00');
    expect(formatTranscriptTimestampLabel(estimatedLine)).toBe('10:12 ≈');
    expect(formatTranscriptTimestampLabel(emptyLine)).toBe('时间未知');

    const webSnapshot = makeSnapshot();
    expect(buildTranscriptClipboardText(webSnapshot, timedLine)).toBe(
      '[1:05] 这里给出梯度下降的更新式'
    );
    expect(buildTranscriptClipboardText(webSnapshot, estimatedLine)).toBe(
      '[10:12 ≈] 也就是说这一步用到了链式法则'
    );
    expect(buildTranscriptClipboardText(webSnapshot, startLine)).toBe(
      '[0:00] 开场先回顾一下上一讲的结论'
    );
    expect(buildTranscriptClipboardText(webSnapshot, emptyLine)).toBe(
      '《凸优化第 3 讲》 没有时间标记的一句补充'
    );

    const localSnapshot = makeSnapshot({
      kind: 'local_video',
      sourceUrl: 'file:///Users/example/private/lecture.mp4',
      title: '/Users/example/private/lecture.mp4',
      sourceDisplayName: 'lecture.mp4',
      webJumpSupported: false
    });
    const localTimed = buildTranscriptClipboardText(localSnapshot, estimatedLine);
    expect(localTimed).toContain('[10:12 ≈]');
    expect(localTimed).toContain('lecture.mp4');
    expect(localTimed).not.toContain('/Users');
    expect(localTimed).not.toContain('file://');
    expect(buildTranscriptClipboardText(localSnapshot, emptyLine)).toBe(
      '《lecture.mp4》 没有时间标记的一句补充'
    );
  });

  it('sanitizes absolute paths from readable task titles without dropping the readable basename', () => {
    expect(sanitizeTranscriptTaskTitle('/Users/example/secret/lecture 1.mp4')).toBe(
      'lecture 1.mp4'
    );
    expect(sanitizeTranscriptTaskTitle('Lecture (/Users/example/private/a.mp4)')).toBe(
      'Lecture (a.mp4)'
    );
    expect(sanitizeTranscriptTaskTitle('C:\\Users\\example\\video.mp4')).toBe('video.mp4');
    const fileUrlTitle = sanitizeTranscriptTaskTitle('file:///tmp/private/notes.md');
    expect(fileUrlTitle).toBe('notes.md');
    expect(fileUrlTitle).not.toContain('/tmp');
    expect(sanitizeTranscriptTaskTitle(null, '')).toBe('未命名任务');
  });

  it('copies only through the provided clipboard bridge and reports failures honestly', async () => {
    const copyText = vi.fn(async () => true);
    const ok = await invokeTranscriptCopy({
      snapshot: makeSnapshot(),
      line: estimatedLine,
      copyText
    });
    expect(ok).toEqual({
      ok: true,
      text: '[10:12 ≈] 也就是说这一步用到了链式法则'
    });
    expect(copyText).toHaveBeenCalledExactlyOnceWith('[10:12 ≈] 也就是说这一步用到了链式法则');

    const failed = await invokeTranscriptCopy({
      snapshot: makeSnapshot(),
      line: timedLine,
      copyText: vi.fn(async () => false)
    });
    expect(failed).toMatchObject({ ok: false });
    expect(failed.error).toContain('复制失败');
  });

  it('filters only loaded transcripts and labels the loaded/total scope without claiming full-course emptiness', () => {
    const lines = [startLine, estimatedLine, timedLine, emptyLine];
    expect(filterTranscriptLines(lines, '链式法则').map((line) => line.id)).toEqual(['line-est']);
    expect(filterTranscriptLines(lines, '梯度下降').map((line) => line.id)).toEqual(['line-timed']);
    expect(filterTranscriptLines(lines, '').map((line) => line.id)).toEqual([
      'line-start',
      'line-est',
      'line-timed',
      'line-empty'
    ]);

    expect(formatTranscriptScopeLabel(1000, 1001)).toBe(
      '已载入 1,000 / 1,001 条 · 仅查找当前载入范围'
    );
    expect(formatTranscriptScopeLabel(1001, 1001)).toBe('已载入 1,001 / 1,001 条');

    const truncatedEmpty = formatTranscriptSearchEmptyMessage({
      loaded: 1000,
      total: 1001,
      query: '不存在的词'
    });
    expect(truncatedEmpty).toContain('已载入的 1,000 / 1,001 条');
    expect(truncatedEmpty).toContain('未载入的 1 条不参与本次查找');
    expect(truncatedEmpty).not.toContain('全课');

    const completeEmpty = formatTranscriptSearchEmptyMessage({
      loaded: 1001,
      total: 1001,
      query: '不存在的词'
    });
    expect(completeEmpty).toContain('当前已载入的全部 1,001 条');
    expect(completeEmpty).not.toContain('未载入');
  });

  it('clears transcript search state when switching tasks and keeps it on same-task refresh', () => {
    let state: TranscriptSearchState = INITIAL_TRANSCRIPT_SEARCH_STATE;
    state = reduceTranscriptSearch(state, { type: 'sync-task', taskId: 'task-a' });
    state = reduceTranscriptSearch(state, {
      type: 'set-query',
      taskId: 'task-a',
      query: '链式'
    });
    expect(activeTranscriptSearchQuery(state, 'task-a')).toBe('链式');

    const refreshed = reduceTranscriptSearch(state, { type: 'sync-task', taskId: 'task-a' });
    expect(refreshed).toBe(state);
    expect(activeTranscriptSearchQuery(refreshed, 'task-a')).toBe('链式');

    const switched = reduceTranscriptSearch(state, { type: 'sync-task', taskId: 'task-b' });
    expect(switched).toEqual({ taskId: 'task-b', query: '' });
    expect(activeTranscriptSearchQuery(switched, 'task-b')).toBe('');
    expect(activeTranscriptSearchQuery(state, 'task-b')).toBe('');
  });

  it('renders web transcript rows with keyboard-focusable jump buttons, copy actions, and loaded/total scope', () => {
    const html = renderToStaticMarkup(
      createElement(TranscriptTabView, {
        snapshot: makeSnapshot({
          transcripts: [startLine, estimatedLine, emptyLine],
          totalTranscripts: 1240
        }),
        transcripts: [startLine, estimatedLine, emptyLine],
        loadedCount: 1000,
        totalCount: 1240,
        query: '',
        onQueryChange: () => undefined,
        onJump: () => undefined,
        onCopy: () => undefined
      })
    );

    expect(html).toContain('data-testid="transcript-search-input"');
    expect(html).toContain('type="search"');
    expect(html).toContain('已载入 1,000 / 1,240 条');
    expect(html).toContain('仅查找当前载入范围');
    expect(html).toContain('data-testid="transcript-jump-line-start"');
    expect(html).toContain('data-testid="transcript-jump-line-est"');
    expect(html).toContain('0:00');
    expect(html).toContain('10:12 ≈');
    expect(html).toContain('data-testid="transcript-time-static-line-empty"');
    expect(html).not.toContain('data-testid="transcript-jump-line-empty"');
    expect(html).toContain('data-testid="transcript-copy-line-start"');
    expect(html).toContain('data-testid="transcript-copy-line-est"');
    expect(html).toContain('data-testid="transcript-copy-line-empty"');
    expect(html).toContain('复制带时刻引用');
    expect(html).toContain(
      '<span class="material-transcript-text">开场先回顾一下上一讲的结论</span>'
    );
    expect(html).not.toContain('onclick=');
    expect(html).not.toContain('全课');
  });

  it('renders honest degraded transcripts for local video and shows truncated search-empty copy', () => {
    const localSnapshot = makeSnapshot({
      kind: 'local_video',
      sourceUrl: 'file:///Users/example/private/lecture.mp4',
      sourceDisplayName: 'lecture.mp4',
      webJumpSupported: false
    });
    const localHtml = renderToStaticMarkup(
      createElement(TranscriptTabView, {
        snapshot: localSnapshot,
        transcripts: [timedLine, emptyLine],
        loadedCount: 2,
        totalCount: 2,
        query: '',
        onQueryChange: () => undefined,
        onJump: () => undefined,
        onCopy: () => undefined
      })
    );
    expect(localHtml).not.toContain('data-testid="transcript-jump-');
    expect(localHtml).toContain('data-testid="transcript-time-static-line-timed"');
    expect(localHtml).toContain('本地视频暂不支持从转写直跳');
    expect(localHtml).toContain('data-testid="transcript-copy-line-timed"');

    const truncatedHtml = renderToStaticMarkup(
      createElement(TranscriptTabView, {
        snapshot: makeSnapshot(),
        transcripts: [],
        loadedCount: 1000,
        totalCount: 1001,
        query: '不存在的词',
        onQueryChange: () => undefined,
        onJump: () => undefined,
        onCopy: () => undefined
      })
    );
    expect(truncatedHtml).toContain('已载入 1,000 / 1,001 条');
    expect(truncatedHtml).toContain('未载入的 1 条不参与本次查找');
    expect(truncatedHtml).not.toContain('全课');
  });

  it('keeps text selection inert and does not hijack global Cmd/Ctrl+F', () => {
    const drawerSource = readSource('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    expect(drawerSource).not.toContain('metaKey');
    expect(drawerSource).not.toContain('ctrlKey');
    expect(drawerSource).not.toMatch(/material-transcript-row[^>]*onClick/);
    expect(drawerSource).not.toMatch(/material-transcript-text[^>]*onClick/);
    expect(drawerSource).toContain('data-testid="transcript-search-input"');
    expect(drawerSource).toContain("dispatchTranscriptSearch({ type: 'sync-task'");
    expect(drawerSource).toContain('resolveTranscriptJumpPlan(snapshot, line)');
    expect(drawerSource).toContain('buildTranscriptClipboardText');

    const cssSource = readSource('src/renderer/src/styles/distill-subview.css');
    expect(cssSource).toContain('.distill-subview .material-transcript-jump');
    expect(cssSource).toContain('.distill-subview .material-transcript-search');
  });
});
