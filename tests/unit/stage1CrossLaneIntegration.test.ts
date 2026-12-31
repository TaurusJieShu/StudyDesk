import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { readAppBuildInfo, type AppBuildInfo } from '../../src/main/buildInfo';
import { createVideoMcpContext } from '../../src/main/videoMcpContext';
import {
  CAPABILITY_NAMES,
  handleVideoMcpRoute,
  projectVideoTask,
  type VideoMcpContext,
  type VideoMcpDeskApi,
  type VideoMcpServiceApi
} from '../../src/main/videoMcpRoutes';
import * as localSplitModule from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM helper script has no TypeScript declarations.
import { decorateAppStatus } from '../../scripts/video-mcp-tools.mjs';

const DAY = '2026-12-31';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeWavFile(filePath: string, durationSeconds: number): string {
  const sampleRate = 16_000;
  const bytesPerSample = 2;
  const dataBytes = Math.round(durationSeconds * sampleRate * bytesPerSample);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(dataBytes)]));
  return filePath;
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const png = new PNG({ width: 64, height: 36 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeBuildInfo(overrides: Partial<AppBuildInfo> = {}): AppBuildInfo {
  const version = overrides.version ?? '0.7.10';
  const channel = overrides.channel ?? 'local';
  const buildNumber = overrides.buildNumber ?? 12;
  const gitCommit = overrides.gitCommit ?? 'abcdef12';
  const localNumber = overrides.localNumber ?? 12;
  return {
    schema: 1,
    version,
    channel,
    localNumber,
    buildNumber,
    displayVersion: overrides.displayVersion ?? `${version}.${localNumber}`,
    gitCommit,
    buildId: overrides.buildId ?? `${version}+${channel}.${buildNumber}.${gitCommit}`
  };
}

function makeDeskStub(): VideoMcpDeskApi {
  return {
    lookupItem: () => ({ ok: true, item: null }),
    lookupItemInternal: () => ({ ok: true, item: null }),
    listItems: () => ({ ok: true, items: [] }),
    upsertItems: () => ({ ok: true, results: [], created_project_id: null }),
    resolveStartDistill: () => ({ ok: false, error: 'unused' }),
    attachTaskToItem: () => ({ ok: true, item_id: null, task_id: null, pack_id: null })
  };
}

function makeSettings(overrides?: Partial<StudyDeskSettings['distill']>): StudyDeskSettings {
  return {
    ...DEFAULT_STUDYDESK_SETTINGS,
    distill: {
      ...DEFAULT_STUDYDESK_SETTINGS.distill,
      ...overrides
    }
  };
}

function createServiceHarness(opts: {
  transcriber?: TranscriberLike;
  getDefaultMaxFrames?: () => number | undefined;
}) {
  const root = makeTmp('sd-s1-int-');
  const userDataDir = path.join(root, 'userData');
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(userDataDir, 'store'));
  store.init();
  const tasks = new TaskStore({ dbPath: store.dbPath });
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = opts.transcriber ?? {
    name: 'openai-api',
    detail: 'mock',
    transcribe: vi.fn(async () => ({ ok: true as const, engine: 'openai-api', segments: [] }))
  };
  const ctx: PluginKernelContext = {
    userDataDir,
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
  const service = new VideoDistillServiceImpl({
    getDefaultAsrMode: () => 'offline',
    getDefaultAsrProvider: () => 'openai-api',
    getDefaultCaptureAudio: () => true,
    getDefaultDetectionMode: () => 'scene',
    getDefaultMaxFrames: opts.getDefaultMaxFrames
  });
  service.setContext(ctx);
  return { root, userDataDir, vaultRoot, store, tasks, service, ctx };
}

function makeMcpContext(opts: {
  buildInfo?: AppBuildInfo | null;
  service?: VideoMcpServiceApi | null;
  taskStore?: TaskStore | null;
  settings?: StudyDeskSettings;
  hasVpmPack?: boolean;
}): VideoMcpContext {
  const settings = opts.settings ?? makeSettings();
  return createVideoMcpContext({
    appVersion: '0.7.10',
    platform: 'darwin',
    resourcesDir: REPO_ROOT,
    buildInfo: opts.buildInfo,
    getKernelHealth: (id) => ({
      id,
      name: id,
      version: '0.4.0',
      state: 'active',
      optional: true,
      capabilities: [],
      failures: 0,
      lastError: null
    }),
    getSettings: () => settings,
    isPluginActive: () => true,
    hasVpmPack: opts.hasVpmPack ?? true,
    context: {
      probes: {
        ytDlp: () => ({ state: 'ready' }),
        ffmpeg: () => ({ state: 'ready' }),
        ffprobe: () => ({ state: 'ready' }),
        asr: () => ({
          state: 'configured',
          provider: 'openai-api',
          effective_provider: 'openai-api',
          mode: 'offline'
        })
      },
      taskStore: (opts.taskStore ?? null) as unknown as VideoMcpContext['taskStore'],
      service: opts.service ?? null,
      desk: makeDeskStub(),
      notesVault: {
        root: '/tmp/unused-vault',
        validateNoteRelPath: (rel) => rel,
        readNote: () => {
          throw new Error('unused');
        }
      },
      notes: {
        readNote: () => {
          throw new Error('unused');
        }
      }
    }
  });
}

describe('Stage 1 cross-lane integration', () => {
  it('wires buildInfo through createVideoMcpContext -> /api/app/status -> decorateAppStatus', async () => {
    const appDir = makeTmp('sd-s1-build-');
    const appBuild = makeBuildInfo({ buildNumber: 21, localNumber: 21, gitCommit: '11223344' });
    fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'dist', 'build-info.json'), JSON.stringify(appBuild));

    const loaded = readAppBuildInfo(appDir);
    expect(loaded).toEqual(appBuild);

    const stubService: VideoMcpServiceApi = {
      startWebDistill: async () => ({ ok: false, error: 'unused' }),
      runOfflineAsr: async () => ({ ok: false, error: 'unused' }),
      cancelTask: () => ({ ok: false, error: 'unused' })
    };
    const stubTaskStore = {
      getTask: () => null,
      updateTask: () => null
    } as unknown as TaskStore;
    const ctxMatch = makeMcpContext({
      buildInfo: loaded,
      service: stubService,
      taskStore: stubTaskStore
    });
    const resMatch = await handleVideoMcpRoute(ctxMatch, 'GET', '/api/app/status', null);
    expect(resMatch?.status).toBe(200);
    expect(resMatch?.body.build).toEqual(appBuild);

    const decoratedMatch = decorateAppStatus(resMatch?.body, '0.7.10', appBuild);
    expect(decoratedMatch.capabilities).toEqual([...CAPABILITY_NAMES]);
    expect(decoratedMatch.build).toEqual(appBuild);
    expect(decoratedMatch.mcp_build).toEqual(appBuild);
    expect(decoratedMatch.build_match).toBe(true);
    expect(decoratedMatch.version_match).toBe(true);
    expect(decoratedMatch.compatible).toBe(true);

    const otherBuild = makeBuildInfo({ buildNumber: 22, localNumber: 22, gitCommit: '55667788' });
    const decoratedMismatch = decorateAppStatus(resMatch?.body, '0.7.10', otherBuild);
    expect(decoratedMismatch.build_match).toBe(false);
    expect(decoratedMismatch.version_match).toBe(true);
    expect(decoratedMismatch.compatible).toBe(true);

    const ctxMissing = makeMcpContext({
      buildInfo: null,
      service: stubService,
      taskStore: stubTaskStore
    });
    const resMissing = await handleVideoMcpRoute(ctxMissing, 'GET', '/api/app/status', null);
    expect(resMissing?.status).toBe(200);
    expect(resMissing?.body.build).toBeNull();
    const decoratedMissing = decorateAppStatus(resMissing?.body, '0.7.10', appBuild);
    expect(decoratedMissing.build_match).toBeNull();
    expect(decoratedMissing.version_match).toBe(true);
    expect(decoratedMissing.compatible).toBe(true);
  });

  it('persists bisected asr_parts_json on timeout, skips succeeded leaves on retry, clears checkpoint, and propagates cancel_task AbortSignal', async () => {
    const calls: Array<{ file: string; signal?: AbortSignal }> = [];
    let mode: 'bisect-partial-fail' | 'retry-leaf' = 'bisect-partial-fail';
    const transcriber: TranscriberLike = {
      name: 'openai-api',
      detail: 'mock-bisect',
      transcribe: vi.fn(async (filePath, context) => {
        calls.push({ file: path.basename(filePath), signal: context?.abortSignal });
        if (mode === 'bisect-partial-fail') {
          if (calls.length === 1) {
            return {
              ok: false as const,
              engine: 'openai-api',
              error: 'request timeout',
              timedOut: true,
              errorKind: 'timeout' as const
            };
          }
          if (calls.length === 2) {
            return {
              ok: true as const,
              engine: 'openai-api',
              detail: 'openai-api · mock',
              segments: [{ time: 2.5, text: '前半段已完成' }]
            };
          }
          return {
            ok: false as const,
            engine: 'openai-api',
            error: 'leaf timeout',
            timedOut: true,
            errorKind: 'timeout' as const
          };
        }
        return {
          ok: true as const,
          engine: 'openai-api',
          detail: 'openai-api · mock',
          segments: [{ time: 3.0, text: '后半段重试完成' }]
        };
      })
    };

    const h = createServiceHarness({ transcriber });
    const audioAbs = path.join(h.store.root, 'audio', DAY, 'chunk-0.wav');
    makeWavFile(audioAbs, 60);
    const audioRel = path.posix.join('audio', DAY, 'chunk-0.wav');
    const cardId = '20261231-120000-s101';
    const { card } = h.store.saveCard({
      id: cardId,
      day: DAY,
      created: '2026-12-31T12:00:00+08:00',
      course: 'Stage1 集成课',
      courseUrl: 'https://example.test/lesson-1',
      anchorSeconds: 0,
      width: 64,
      height: 36,
      source: 'local-video-split',
      png: makeSolidPng(20, 40, 60),
      note: 'frame 0'
    });
    const task = h.tasks.createTask({
      kind: 'local_video',
      status: 'ready_for_agent',
      title: 'Stage1 ASR 断点续传',
      subject: '',
      course: 'Stage1 集成课',
      lesson: '第一讲',
      sourceUrl: 'file:///tmp/stage1-asr.mp4',
      localPath: '/tmp/stage1-asr.mp4',
      day: DAY,
      progress: 100,
      progressLabel: '待转写',
      asrMode: 'offline',
      asrProvider: 'openai-api',
      cardIds: [card.id],
      audioCardIds: [card.id],
      pendingAudioChunks: 1,
      failedAudioChunks: 0,
      audioChunkCount: 1,
      frameLimitReached: false
    });
    h.store.setCardTaskId(DAY, card.id, task.id);
    h.store.setTranscript(DAY, card.id, [], audioRel, {
      audioDurationSeconds: 60,
      transcriptStatus: 'pending'
    });
    const chunk = h.tasks.recordAudioChunk({
      taskId: task.id,
      cardId: card.id,
      chunkIndex: 0,
      audioRelPath: audioRel,
      startSec: 120,
      endSec: 180,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: 'pending',
      segments: [],
      source: 'local-video-split'
    });

    // Attempt 1: whole chunk times out -> bisects [0,30) ok + [30,60) timeout -> depth 2 [30,45) failed + [45,60) failed
    const first = await h.service.runOfflineAsr(task.id);
    expect(first.ok).toBe(false);
    expect(calls.length).toBe(5);
    expect(calls.every((entry) => entry.signal instanceof AbortSignal)).toBe(true);

    const afterFirst = h.tasks.getAudioChunk(chunk.id);
    expect(afterFirst?.status).toBe('failed');
    expect(afterFirst?.asrPartsJson).toBeTruthy();
    const persistedCheckpoints = JSON.parse(afterFirst!.asrPartsJson!) as {
      v: number;
      provider: string;
      audioIdentity: string;
      configFingerprint: string;
      checkpoints: Array<{
        key: string;
        status: string;
        startSec: number;
        endSec: number;
        timedOut?: boolean;
      }>;
    };
    expect(persistedCheckpoints.v).toBe(2);
    expect(persistedCheckpoints.provider).toBe('openai-api');
    expect(persistedCheckpoints.audioIdentity).toMatch(/^sha256:/);
    expect(persistedCheckpoints.configFingerprint).toBeTruthy();
    expect(persistedCheckpoints.checkpoints).toHaveLength(3);
    expect(persistedCheckpoints.checkpoints[0]).toMatchObject({
      key: '0.0',
      status: 'ok',
      startSec: 0,
      endSec: 30
    });
    expect(persistedCheckpoints.checkpoints[1]).toMatchObject({
      key: '0.1.0',
      status: 'failed',
      startSec: 30,
      endSec: 45,
      timedOut: true
    });
    expect(persistedCheckpoints.checkpoints[2]).toMatchObject({
      key: '0.1.1',
      status: 'failed',
      startSec: 45,
      endSec: 60,
      timedOut: true
    });

    // Attempt 2: resumes checkpoint, calls transcriber ONLY for failed leaves [30,45) & [45,60), clears asr_parts_json
    calls.length = 0;
    mode = 'retry-leaf';
    const second = await h.service.runOfflineAsr(task.id);
    expect(second.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.file).toContain('asr-leaf-0.1.0.wav');
    expect(calls[1]?.file).toContain('asr-leaf-0.1.1.wav');

    const afterSecond = h.tasks.getAudioChunk(chunk.id);
    expect(afterSecond?.status).toBe('ok');
    expect(afterSecond?.asrPartsJson).toBeNull();
    expect(afterSecond?.segments).toEqual([
      { time: 122.5, text: '前半段已完成' },
      { time: 153, text: '后半段重试完成' },
      { time: 168, text: '后半段重试完成' }
    ]);

    // Cancel path: cancelTask aborts the live AbortSignal passed to transcriber.transcribe
    let observedAbort: AbortSignal | undefined;
    let signalAbortedDuringCall = false;
    let resolveStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const cancellableTranscriber: TranscriberLike = {
      name: 'openai-api',
      detail: 'mock-cancel',
      transcribe: vi.fn(async (_filePath, context) => {
        observedAbort = context?.abortSignal;
        resolveStarted();
        await new Promise<void>((resolve) => {
          if (!context?.abortSignal || context.abortSignal.aborted) {
            signalAbortedDuringCall = Boolean(context?.abortSignal?.aborted);
            resolve();
            return;
          }
          context.abortSignal.addEventListener(
            'abort',
            () => {
              signalAbortedDuringCall = true;
              resolve();
            },
            { once: true }
          );
        });
        return { ok: false as const, engine: 'openai-api', error: 'aborted' };
      })
    };
    const hCancel = createServiceHarness({ transcriber: cancellableTranscriber });
    const cancelAudioAbs = path.join(hCancel.store.root, 'audio', DAY, 'cancel-0.wav');
    makeWavFile(cancelAudioAbs, 20);
    const cancelAudioRel = path.posix.join('audio', DAY, 'cancel-0.wav');
    const cancelCardId = '20261231-120100-s102';
    const { card: cancelCard } = hCancel.store.saveCard({
      id: cancelCardId,
      day: DAY,
      created: '2026-12-31T12:01:00+08:00',
      course: '取消课',
      courseUrl: 'https://example.test/cancel',
      anchorSeconds: 0,
      width: 64,
      height: 36,
      source: 'local-video-split',
      png: makeSolidPng(10, 20, 30),
      note: 'cancel frame'
    });
    const cancelTask = hCancel.tasks.createTask({
      kind: 'local_video',
      status: 'ready_for_agent',
      title: 'Cancel ASR Task',
      subject: '',
      course: '取消课',
      lesson: '第一讲',
      sourceUrl: 'file:///tmp/cancel.mp4',
      localPath: '/tmp/cancel.mp4',
      day: DAY,
      progress: 100,
      progressLabel: '待转写',
      asrMode: 'offline',
      asrProvider: 'openai-api',
      cardIds: [cancelCard.id],
      audioCardIds: [cancelCard.id],
      pendingAudioChunks: 1,
      failedAudioChunks: 0,
      audioChunkCount: 1,
      frameLimitReached: false
    });
    hCancel.store.setCardTaskId(DAY, cancelCard.id, cancelTask.id);
    hCancel.store.setTranscript(DAY, cancelCard.id, [], cancelAudioRel, {
      audioDurationSeconds: 20,
      transcriptStatus: 'pending'
    });
    const cancelChunk = hCancel.tasks.recordAudioChunk({
      taskId: cancelTask.id,
      cardId: cancelCard.id,
      chunkIndex: 0,
      audioRelPath: cancelAudioRel,
      startSec: 0,
      endSec: 20,
      playbackRate: 1,
      asrProvider: 'openai-api',
      status: 'pending',
      segments: [],
      source: 'local-video-split'
    });

    const runningPromise = hCancel.service.runOfflineAsr(cancelTask.id);
    await startedPromise;
    expect(observedAbort?.aborted).toBe(false);
    const cancelRes = hCancel.service.cancelTask(cancelTask.id);
    expect(cancelRes.ok).toBe(true);
    const finished = await runningPromise;
    expect(signalAbortedDuringCall).toBe(true);
    expect(observedAbort?.aborted).toBe(true);
    expect(finished.task?.status).toBe('cancelled');
    expect(hCancel.tasks.getAudioChunk(cancelChunk.id)?.status).toBe('pending');
  }, 30_000);

  it('omits 媒体 label from coverage_note and refuses recommendation title when titleVerified is false or identityConflict is true', async () => {
    const h = createServiceHarness({});
    const detailUrl = 'https://www.douyin.com/video/7723875293237204451';
    const started = await h.service.startWebDistill(
      {
        mode: 'auto_capture',
        url: detailUrl,
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        detectionMode: 'scene',
        captureAudio: false
      },
      async () => null
    );
    expect(started.ok).toBe(true);
    const taskId = started.task!.id;

    expect(
      h.service.bindActiveSessionMedia({
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        title: '推荐栏错误标题不应写入',
        author: '错误作者',
        titleVerified: false,
        identityConflict: false
      })
    ).toBe(true);

    const taskAfterUnverified = h.tasks.getTask(taskId)!;
    expect(taskAfterUnverified.title).not.toContain('推荐栏错误标题不应写入');
    expect(taskAfterUnverified.course).not.toContain('推荐栏错误标题不应写入');
    expect(taskAfterUnverified.coverageNote ?? '').not.toContain('媒体 ');
    expect(taskAfterUnverified.coverageNote ?? '').not.toContain('推荐栏错误标题不应写入');
    const mcpCtx = makeMcpContext({ taskStore: h.tasks });
    const projected = projectVideoTask(taskAfterUnverified, mcpCtx);
    expect(projected.coverage_note ?? '').not.toContain('媒体 ');

    expect(
      h.service.bindActiveSessionMedia({
        mediaKey: 'douyin:7723875293237204451',
        videoId: '7723875293237204451',
        title: '冲突视频标题不应写入',
        identityConflict: true
      })
    ).toBe(true);
    const taskAfterConflict = h.tasks.getTask(taskId)!;
    expect(taskAfterConflict.title).not.toContain('冲突视频标题不应写入');
    expect(taskAfterConflict.coverageNote ?? '').not.toContain('媒体 ');

    await h.service.stopWebDistill({ expectedTaskId: taskId });

    // Confirm main.ts retains all Stage 1 cross-lane wiring guards.
    const mainSource = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
    expect(mainSource).toContain('appDataDir: userDataDir');
    expect(mainSource).toContain('readAppBuildInfo(app.getAppPath())');
    expect(mainSource).toContain('buildInfo: appBuildInfo');
    expect(mainSource).toContain('getDefaultMaxFrames: () => settings.distill.defaultMaxFrames ?? 0');
    expect(mainSource).toContain('function verifiedMediaTitleOf');
    expect(mainSource).toContain('media.titleVerified === false || media.identityConflict === true');
  });

  it('forwards start_video_distill(download_url, max_frames: 0) and defaultMaxFrames to runLocalVideoSplitSafe', async () => {
    const binDir = makeTmp('sd-s1-bin-');
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      `#!/usr/bin/env bash
set -euo pipefail
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out="$2"
    shift 2
  elif [ "$1" = "--dump-json" ]; then
    echo '{"title":"Mock Download","duration":60}'
    exit 0
  else
    shift
  fi
done
if [ -n "$out" ]; then
  target="\${out//%(ext)s/mp4}"
  mkdir -p "$(dirname "$target")"
  printf 'fake-mp4' > "$target"
fi
`,
      { mode: 0o755 }
    );
    const origPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${origPath}`;
    try {
      const splitCalls: Array<{ maxFrames?: number; taskId: string }> = [];
      let resolveSplit!: () => void;
      let splitDone = new Promise<void>((resolve) => {
        resolveSplit = resolve;
      });
      vi.spyOn(localSplitModule, 'runLocalVideoSplitSafe').mockImplementation(async (input) => {
        splitCalls.push({ maxFrames: input.maxFrames, taskId: input.task.id });
        resolveSplit();
      });

      const settings = makeSettings({ defaultMaxFrames: 42 });
      const h = createServiceHarness({
        getDefaultMaxFrames: () => settings.distill.defaultMaxFrames ?? 0
      });
      const mcpCtx = makeMcpContext({
        settings,
        taskStore: h.tasks,
        service: h.service as unknown as VideoMcpServiceApi
      });

      // Explicit max_frames: 0 must override settings.distill.defaultMaxFrames (42)
      const explicitZero = await handleVideoMcpRoute(
        mcpCtx,
        'POST',
        '/api/tasks/start-video',
        Buffer.from(
          JSON.stringify({
            url: 'https://www.bilibili.com/video/BV1xx411c7mD',
            mode: 'download_url',
            max_frames: 0
          })
        )
      );
      expect(explicitZero?.status, JSON.stringify(explicitZero?.body)).toBe(202);
      await splitDone;
      expect(splitCalls).toHaveLength(1);
      expect(splitCalls[0]?.maxFrames).toBe(0);
      expect(h.tasks.getTask(splitCalls[0]!.taskId)?.maxFrames).toBe(0);

      // Omitting max_frames falls back to settings.distill.defaultMaxFrames (42)
      splitDone = new Promise<void>((resolve) => {
        resolveSplit = resolve;
      });
      const fromDefault = await handleVideoMcpRoute(
        mcpCtx,
        'POST',
        '/api/tasks/start-video',
        Buffer.from(
          JSON.stringify({
            url: 'https://www.bilibili.com/video/BV1yy411c7mE',
            mode: 'download_url'
          })
        )
      );
      expect(fromDefault?.status).toBe(202);
      await splitDone;
      expect(splitCalls).toHaveLength(2);
      expect(splitCalls[1]?.maxFrames).toBe(42);
      expect(h.tasks.getTask(splitCalls[1]!.taskId)?.maxFrames).toBe(42);
    } finally {
      process.env.PATH = origPath;
    }
  }, 20_000);
});
