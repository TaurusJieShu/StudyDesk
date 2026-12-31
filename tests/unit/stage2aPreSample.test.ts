import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginKernelContext } from '../../src/core/contracts';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { buildPacks } from '../../src/entities/vpm/pack';
import {
  ForegroundDistillController,
  ForegroundDistillError
} from '../../src/main/foregroundDistillController';
import {
  cleanupPreviewArtifacts,
  isOwnedStagedSourcePath,
  readPreviewPage,
  resolvePreviewDir,
  stageDownloadedSourceFile,
  validatePreviewTaskId,
  writePreviewArtifacts
} from '../../src/main/previewStore';
import { isFramePoolEntryLocked } from '../../src/plugins/video-distill/framePool';
import { buildTaskMaterialLedger } from '../../src/plugins/video-distill/materialVersion';
import { PrepareQueueScheduler } from '../../src/plugins/video-distill/prepareQueue';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import type { PlaybackState } from '../../src/shared/ipc';
import {
  computePreSampleTargetSeconds,
  resolvePreSampleWindow
} from '../../src/shared/tasks';

function makePng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    png.data[i * 4] = (r + (i % 17)) & 255;
    png.data[i * 4 + 1] = (g + ((i >> 3) % 19)) & 255;
    png.data[i * 4 + 2] = (b + ((i >> 5) % 23)) & 255;
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

function makeJpeg(width: number, height: number, r: number, g: number, b: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 80).data);
}

function makeToneWav(durationSeconds: number, sampleRate = 16000): Buffer {
  const numSamples = Math.max(1, Math.floor(durationSeconds * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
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
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function generateSyntheticMp4(outPath: string, durationSeconds: number): void {
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc=duration=${durationSeconds}:size=320x240:rate=10`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSeconds}:sample_rate=16000`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      outPath
    ],
    { timeout: 30_000 }
  );
}

async function waitFor<T>(
  predicate: () => T | null | undefined | false,
  timeoutMs = 20_000,
  stepMs = 40
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface TestHarness {
  rootDir: string;
  userDataDir: string;
  store: StudyStore;
  tasks: TaskStore;
  events: Array<{ name: string; payload: unknown }>;
  transcribeCalls: number;
  ctx: PluginKernelContext;
}

function createHarness(options: {
  transcriberMode?: 'ok' | 'fail';
  transcriptText?: string;
} = {}): TestHarness {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-stage2a-'));
  const userDataDir = path.join(rootDir, 'userData');
  const storeRoot = path.join(userDataDir, 'store');
  fs.mkdirSync(storeRoot, { recursive: true });
  const store = new StudyStore(storeRoot);
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const events: Array<{ name: string; payload: unknown }> = [];
  const harness: TestHarness = {
    rootDir,
    userDataDir,
    store,
    tasks,
    events,
    transcribeCalls: 0,
    ctx: null as unknown as PluginKernelContext
  };
  const transcriberService = {
    name: 'mock-asr',
    detail: 'local-whisper mock',
    available: () => true,
    transcribe: async () => {
      harness.transcribeCalls += 1;
      if (options.transcriberMode === 'fail') {
        return {
          ok: false,
          segments: [],
          error: `mock asr failure at ${path.join(userDataDir, 'secret-model.bin')}`,
          errorKind: 'transient'
        };
      }
      return {
        ok: true,
        engine: 'mock-asr',
        detail: 'mock',
        segments: [
          {
            time: 0.5,
            text: options.transcriptText ?? '大家好，今天我们讲解预采样策略'
          }
        ]
      };
    }
  };
  harness.ctx = {
    pluginId: 'video-distill',
    userDataDir,
    store,
    tasks,
    transcriber: transcriberService,
    getDay: () => '2026-12-31',
    log: () => undefined,
    safeRun: (_pluginId: string, _label: string, fn: () => Promise<unknown>) =>
      Promise.resolve().then(fn),
    events: {
      emit: (name: string, payload?: unknown) => {
        events.push({ name, payload });
      },
      on: () => () => undefined
    },
    getService: (id: string) => (id === 'transcriber' ? transcriberService : undefined),
    getPluginService: (id: string) => (id === 'transcriber' ? transcriberService : undefined),
    plugins: {
      get: (id: string) =>
        id === 'transcriber' ? { service: transcriberService } : undefined
    }
  } as unknown as PluginKernelContext;
  return harness;
}

describe('Stage 2A: pre_sample core & appendSupplementalFrame', () => {
  const cleanups: Array<() => void> = [];
  let originalPath = process.env.PATH ?? '';

  beforeEach(() => {
    originalPath = process.env.PATH ?? '';
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('computes pre-sample target window accurately across short, medium, long, and unknown durations', () => {
    expect(resolvePreSampleWindow(10)).toEqual({
      targetSeconds: 10,
      shortFull: true,
      durationKnown: true
    });
    expect(computePreSampleTargetSeconds(10)).toBe(10);

    expect(resolvePreSampleWindow(16)).toEqual({
      targetSeconds: 16,
      shortFull: true,
      durationKnown: true
    });
    expect(computePreSampleTargetSeconds(16)).toBe(16);

    expect(resolvePreSampleWindow(292.4)).toEqual({
      targetSeconds: 16,
      shortFull: false,
      durationKnown: true
    });
    expect(computePreSampleTargetSeconds(292.4)).toBe(16);

    expect(resolvePreSampleWindow(1200)).toEqual({
      targetSeconds: 60,
      shortFull: false,
      durationKnown: true
    });
    expect(computePreSampleTargetSeconds(1200)).toBe(60);

    expect(resolvePreSampleWindow(7200)).toEqual({
      targetSeconds: 60,
      shortFull: false,
      durationKnown: true
    });
    expect(computePreSampleTargetSeconds(7200)).toBe(60);

    for (const unknown of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolvePreSampleWindow(unknown)).toEqual({
        targetSeconds: 20,
        shortFull: false,
        durationKnown: false
      });
      expect(computePreSampleTargetSeconds(unknown)).toBe(20);
    }
  });

  it('validates taskId, paginates preview JPEGs without exposing paths, and manages staged-source lifecycle', () => {
    const h = createHarness();
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', 'task:1', ' lead', 'a'.repeat(129)]) {
      expect(() => validatePreviewTaskId(bad)).toThrow();
    }

    const taskId = 'task_preview_01';
    const fakeDownload = path.join(h.rootDir, 'raw-download.mp4');
    fs.writeFileSync(fakeDownload, Buffer.from('video-bytes'));
    const staged = stageDownloadedSourceFile(h.userDataDir, taskId, fakeDownload);
    expect(fs.existsSync(fakeDownload)).toBe(false);
    expect(fs.existsSync(staged)).toBe(true);
    expect(isOwnedStagedSourcePath(h.userDataDir, taskId, staged)).toBe(true);
    expect(isOwnedStagedSourcePath(h.userDataDir, taskId, path.join(h.rootDir, 'staged-source.mp4'))).toBe(false);

    // Write 10 frames -> capped at MAX_PREVIEW_FRAMES (8), staged-source preserved.
    const frames = Array.from({ length: 10 }, (_, idx) => ({
      timeSeconds: idx * 2,
      buffer: makePng(120, 80, idx * 20, 100, 180)
    }));
    const manifest = writePreviewArtifacts(h.userDataDir, taskId, {
      frames,
      transcriptSegments: [{ time: 0.5, text: 'hello preview' }],
      transcriptError: `ASR error ${h.userDataDir}/private/key.txt`,
      capturedSeconds: 18,
      targetSeconds: 20,
      shortFull: false
    });
    expect(manifest.frames).toHaveLength(8);
    expect(fs.existsSync(staged)).toBe(true);

    const page1 = readPreviewPage(h.userDataDir, taskId, { offset: 0, limit: 4 })!;
    expect(page1.frames).toHaveLength(4);
    expect(page1.total).toBe(8);
    expect(page1.offset).toBe(0);
    expect(page1.next_offset).toBe(4);
    expect(page1.frames[0]!.mime_type).toBe('image/jpeg');
    expect(() => jpeg.decode(Buffer.from(page1.frames[0]!.data_base64, 'base64'))).not.toThrow();
    expect(JSON.stringify(page1)).not.toContain(h.userDataDir);
    expect(JSON.stringify(page1)).not.toContain(h.rootDir);

    const page2 = readPreviewPage(h.userDataDir, taskId, { offset: 4, limit: 20 })!;
    expect(page2.frames).toHaveLength(4);
    expect(page2.next_offset).toBeNull();

    // Keep staged source when handing over to formal split.
    cleanupPreviewArtifacts(h.userDataDir, taskId, { keepStagedSource: true });
    expect(readPreviewPage(h.userDataDir, taskId)).toBeNull();
    expect(fs.existsSync(staged)).toBe(true);

    // Full cleanup deletes staged source too.
    cleanupPreviewArtifacts(h.userDataDir, taskId);
    expect(fs.existsSync(resolvePreviewDir(h.userDataDir, taskId))).toBe(false);
    expect(fs.existsSync(staged)).toBe(false);
  });

  it('migrates legacy distill_tasks without preview_json column safely via PRAGMA table_info', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-migrate-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const dbPath = path.join(tmpDir, 'studydesk.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        kind TEXT NOT NULL DEFAULT 'web_distill',
        status TEXT NOT NULL DEFAULT 'preparing',
        title TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT,
        day TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        progress_label TEXT NOT NULL DEFAULT '',
        frame_count INTEGER NOT NULL DEFAULT 0,
        segment_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL,
        coverage_note TEXT NOT NULL DEFAULT '',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO distill_tasks (id, title, created_at, updated_at)
      VALUES ('legacy_1', 'Old Task', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    `);
    raw.close();

    const store = new TaskStore(dbPath);
    store.init();
    cleanups.push(() => store.close());

    expect(store.getTask('legacy_1')?.title).toBe('Old Task');
    expect(store.getTask('legacy_1')?.preview).toBeUndefined();
    const updated = store.updateTask({
      id: 'legacy_1',
      preview: {
        phase: 'awaiting_strategy',
        targetSeconds: 20,
        capturedSeconds: 18,
        sourceMode: 'download_url',
        stagedSourcePath: '/private/staged-source.mp4',
        frameCount: 4,
        transcriptReady: true,
        updatedAt: '2026-12-31T08:00:00Z'
      }
    });
    expect(updated?.preview?.phase).toBe('awaiting_strategy');
    expect(store.updateTask({ id: 'legacy_1', preview: null })?.preview).toBeUndefined();
  });

  it('runs download_url pre_sample once, excludes awaiting_strategy from recovery/queue/finish, then continuePreSample reuses staged file without re-download', async () => {
    const h = createHarness({ transcriberMode: 'ok', transcriptText: '下载课预采样转写内容' });
    const fixtureVideo = path.join(h.rootDir, 'fixture-dl.mp4');
    generateSyntheticMp4(fixtureVideo, 8);

    const binDir = path.join(h.rootDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const countFile = path.join(h.rootDir, 'ytdlp-count.txt');
    const ytDlpScript = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      ytDlpScript,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--version" ]]; then
  echo "2026.12.01"
  exit 0
fi
COUNT=0
if [[ -f "${countFile}" ]]; then COUNT=$(cat "${countFile}"); fi
COUNT=$((COUNT + 1))
echo -n "$COUNT" > "${countFile}"
OUT=""
PREV=""
for arg in "$@"; do
  if [[ "$PREV" == "-o" ]]; then OUT="$arg"; fi
  PREV="$arg"
done
DEST="$(printf '%s' "$OUT" | sed 's/%(ext)s/mp4/')"
mkdir -p "$(dirname "$DEST")"
cp "${fixtureVideo}" "$DEST"
echo "$DEST"
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;

    const service = new VideoDistillServiceImpl();
    service.setContext(h.ctx);
    cleanups.push(async () => {
      await service.dispose();
    });
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const started = await service.startWebDistill({
      mode: 'download_url',
      url: 'https://example.com/courses/dl-lesson-1',
      title: '下载预采样测试',
      preSample: true,
      captureAudio: true,
      asrMode: 'realtime'
    });
    expect(started.ok).toBe(true);
    const taskId = started.task!.id;

    const awaiting = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      if (t?.status === 'failed') {
        throw new Error(`download_url task failed unexpectedly: ${t.error}`);
      }
      return t?.preview?.phase === 'awaiting_strategy' ? t : false;
    });
    expect(awaiting.status).toBe('preparing');
    expect(awaiting.frameCount).toBe(0);
    expect(h.store.listCardsByTaskId(taskId)).toHaveLength(0);
    expect(h.tasks.listAudioChunks(taskId)).toHaveLength(0);
    expect(service.isRunningTask(taskId)).toBe(false);
    expect(service.getCaptureLifecycle(taskId).phase).toBe('awaiting_strategy');
    expect(fs.readFileSync(countFile, 'utf8')).toBe('1');
    const stagedPath = awaiting.preview?.stagedSourcePath;
    expect(stagedPath && fs.existsSync(stagedPath)).toBe(true);

    const previewPage = readPreviewPage(h.userDataDir, taskId, { offset: 0, limit: 4 })!;
    expect(previewPage.frames.length).toBeGreaterThanOrEqual(1);
    expect(previewPage.transcript).toContain('下载课预采样转写内容');
    expect(JSON.stringify(previewPage)).not.toContain(h.userDataDir);
    expect(JSON.stringify(previewPage)).not.toContain(stagedPath!);

    // Startup recovery MUST skip awaiting_strategy.
    const recovery = service.recoverInterruptedTasksOnStartup();
    expect(recovery.pausedWebAuto).toBe(0);
    expect(recovery.failedOffline).toBe(0);
    expect(h.tasks.getTask(taskId)?.preview?.phase).toBe('awaiting_strategy');

    // finishInterruptedPreparation MUST refuse awaiting_strategy.
    const finishRes = await service.finishInterruptedPreparation(taskId);
    expect(finishRes.ok).toBe(false);
    expect(finishRes.code).toBe('AWAITING_STRATEGY');

    // PrepareQueueScheduler MUST treat awaiting_strategy as non-running paused waiting state.
    const downloadSpy = vi.fn();
    const asrSpy = vi.fn();
    const scheduler = new PrepareQueueScheduler({
      taskStore: h.tasks,
      downloadAndSplit: downloadSpy,
      runOfflineAsr: asrSpy
    });
    const enq = scheduler.enqueue({ source: 'tasks', itemIds: [taskId] });
    expect(enq.ok).toBe(true);
    expect(enq.batch?.status).toBe('paused');
    expect(enq.batch?.items[0]?.status).toBe('paused');
    expect(enq.batch?.items[0]?.reasonCode).toBe('awaiting_strategy');
    scheduler.resume(enq.batch!.id);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(asrSpy).not.toHaveBeenCalled();
    expect(scheduler.retryItem(enq.batch!.items[0]!.id).ok).toBe(false);

    // Startup reconcile also preserves awaiting_strategy waiting state even if corrupted to queued.
    h.tasks.updatePrepareBatchItem(enq.batch!.items[0]!.id, { status: 'queued' });
    scheduler.reconcileOnStartup();
    expect(h.tasks.getPrepareBatchItem(enq.batch!.items[0]!.id)?.status).toBe('paused');
    expect(h.tasks.getPrepareBatchItem(enq.batch!.items[0]!.id)?.reasonCode).toBe('awaiting_strategy');

    // Concurrent continuePreSample must reject the duplicate call cleanly.
    const [cont1, cont2] = await Promise.all([
      service.continuePreSample(taskId, {
        contentProfile: 'slides',
        detectionMode: 'interval',
        intervalSeconds: 2,
        captureAudio: true,
        asrMode: 'realtime'
      }),
      service.continuePreSample(taskId, {
        detectionMode: 'scene'
      })
    ]);
    expect(cont1.ok).toBe(true);
    expect(cont2.ok).toBe(false);
    expect(['TASK_BUSY', 'INVALID_STATE']).toContain(cont2.code);

    const ready = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      return t?.status === 'ready_for_agent' ? t : false;
    });
    expect(ready.preview).toBeUndefined();
    expect(ready.contentProfile).toBe('slides');
    expect(ready.contentUseAdvanced).toBe(true);
    expect(ready.detectionMode).toBe('interval');
    expect(ready.intervalSeconds).toBe(2);
    expect(ready.frameCount).toBeGreaterThanOrEqual(1);
    expect(h.store.listCardsByTaskId(taskId).length).toBeGreaterThanOrEqual(1);
    // Zero duplicate yt-dlp download!
    expect(fs.readFileSync(countFile, 'utf8')).toBe('1');
    // Staged download & preview dir cleaned up after formal split completes!
    expect(fs.existsSync(stagedPath!)).toBe(false);
    expect(fs.existsSync(resolvePreviewDir(h.userDataDir, taskId))).toBe(false);
  }, 40_000);

  it('cleans up staged download on cancelTask and restores awaiting_strategy when staged source is missing', async () => {
    const h = createHarness();
    const service = new VideoDistillServiceImpl();
    service.setContext(h.ctx);
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const task = h.tasks.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Cancelled PreSample',
      sourceUrl: 'https://example.com/cancel-pre',
      source: 'download_url',
      day: '2026-12-31'
    });
    const rawFile = path.join(h.rootDir, 'src.mp4');
    fs.writeFileSync(rawFile, Buffer.from('abc'));
    const staged = stageDownloadedSourceFile(h.userDataDir, task.id, rawFile);
    writePreviewArtifacts(h.userDataDir, task.id, {
      frames: [{ timeSeconds: 0, buffer: makePng(64, 64, 10, 20, 30) }],
      capturedSeconds: 10,
      targetSeconds: 16
    });
    h.tasks.updateTask({
      id: task.id,
      preview: {
        phase: 'awaiting_strategy',
        targetSeconds: 16,
        capturedSeconds: 10,
        sourceMode: 'download_url',
        stagedSourcePath: staged,
        frameCount: 1,
        transcriptReady: false,
        updatedAt: new Date().toISOString()
      }
    });

    // Missing file restores awaiting_strategy instead of failing permanently.
    const taskMissing = h.tasks.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Missing Staged',
      sourceUrl: 'https://example.com/missing-pre',
      source: 'download_url',
      day: '2026-12-31',
      preview: {
        phase: 'awaiting_strategy',
        targetSeconds: 16,
        capturedSeconds: 10,
        sourceMode: 'download_url',
        stagedSourcePath: path.join(resolvePreviewDir(h.userDataDir, 'task_missing'), 'staged-source.mp4'),
        frameCount: 1,
        transcriptReady: false,
        updatedAt: new Date().toISOString()
      }
    });
    const missRes = await service.continuePreSample(taskMissing.id, { detectionMode: 'interval', intervalSeconds: 2 });
    expect(missRes.ok).toBe(false);
    expect(missRes.code).toBe('SOURCE_MISSING');
    expect(h.tasks.getTask(taskMissing.id)?.preview?.phase).toBe('awaiting_strategy');

    const cancelRes = service.cancelTask(task.id);
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.task?.status).toBe('cancelled');
    expect(cancelRes.task?.preview).toBeUndefined();
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(resolvePreviewDir(h.userDataDir, task.id))).toBe(false);
  });

  it('runs local_video pre_sample with honest ASR error reporting and continues to formal split without deleting original file', async () => {
    const h = createHarness({ transcriberMode: 'fail' });
    const localMp4 = path.join(h.rootDir, 'local-short.mp4');
    generateSyntheticMp4(localMp4, 6);

    const service = new VideoDistillServiceImpl();
    service.setContext(h.ctx);
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const submitted = await service.submitLocalVideo({
      filePath: localMp4,
      title: '本地短片预采样',
      preSample: true,
      runAsr: true
    });
    expect(submitted.ok).toBe(true);
    const taskId = submitted.task!.id;

    const awaiting = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      if (t?.status === 'failed') {
        throw new Error(`download_url task failed unexpectedly: ${t.error}`);
      }
      return t?.preview?.phase === 'awaiting_strategy' ? t : false;
    });
    expect(awaiting.status).toBe('preparing');
    expect(awaiting.preview?.sourceMode).toBe('local_video');
    expect(awaiting.preview?.transcriptReady).toBe(false);
    expect(awaiting.preview?.transcriptError).toBeTruthy();
    // Never leaks raw userDataDir path into preview error!
    const page = readPreviewPage(h.userDataDir, taskId, { offset: 0, limit: 2 })!;
    expect(page.frames.length).toBeGreaterThanOrEqual(1);
    expect(page.transcript).toBe('');
    expect(page.transcript_error).toBeTruthy();
    expect(JSON.stringify(page)).not.toContain(h.userDataDir);
    expect(JSON.stringify(page)).not.toContain(localMp4);
    expect(h.store.listCardsByTaskId(taskId)).toHaveLength(0);

    const cont = await service.continuePreSample(taskId, {
      detectionMode: 'interval',
      intervalSeconds: 2,
      captureAudio: false
    });
    expect(cont.ok).toBe(true);
    const ready = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      return t?.status === 'ready_for_agent' ? t : false;
    });
    expect(ready.frameCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(localMp4)).toBe(true);
  }, 40_000);

  it('handles foreground auto_capture pre_sample pause -> awaiting_strategy (never ready_for_agent) -> continuePreSample from 0s', async () => {
    const h = createHarness({ transcriberMode: 'ok', transcriptText: '前台预采样语音' });
    const url = 'https://example.com/course/fg-pre-1';
    const mediaKey = 'example:vid-123';
    const webOps: Array<Record<string, unknown>> = [];
    const seekCalls: number[] = [];
    let currentTime = 0;
    const duration = 200;
    let paused = false;
    let ended = false;
    let frameIdx = 0;

    const makePlayback = (): PlaybackState => ({
      found: true,
      currentTime,
      duration,
      paused,
      ended,
      seeking: false,
      playbackRate: 1,
      readyState: 4,
      mediaKey,
      videoId: 'vid-123',
      mediaTitle: '前台预采样课',
      media: {
        mediaKey,
        videoId: 'vid-123',
        src: 'https://example.com/stream.mp4',
        title: '前台预采样课',
        durationSeconds: duration,
        pageUrl: url,
        stable: true
      }
    });

    let controller!: ForegroundDistillController;
    const service = new VideoDistillServiceImpl({
      finalChunkGraceMs: 20,
      onPreSampleBoundary: (event) => controller.handlePreSampleBoundary(event),
      continueForegroundPreSample: async ({ taskId, task, strategy }) => {
        const res = await controller.continuePreSample({ taskId, task, strategy });
        return { ok: res.ok, task: res.task };
      }
    });
    service.setContext(h.ctx);

    controller = new ForegroundDistillController({
      getService: () => service,
      getTaskStore: () => h.tasks,
      isCourseViewVisible: () => true,
      ensureWorkbench: async () => ({ ok: true }),
      navigateCourse: async () => ({ ok: true }),
      getCurrentCourseUrl: () => url,
      probePlayback: async () => makePlayback(),
      getPlaybackSnapshot: () => makePlayback(),
      runWebOp: async (cmd) => {
        webOps.push(cmd as unknown as Record<string, unknown>);
        if (cmd.op === 'ensure-paused') paused = true;
        if (cmd.op === 'ensure-playing') paused = false;
        return { ok: true };
      },
      seekToStart: async () => {
        seekCalls.push(0);
        currentTime = 0;
        ended = false;
        return { ok: true };
      },
      setOutputMuted: () => true,
      getOutputMuted: () => true,
      getPlaybackRate: () => 1,
      captureCourseFrame: async () => {
        frameIdx += 1;
        return {
          png: makePng(120, 80, frameIdx * 30, 80, 120),
          anchorSeconds: currentTime,
          durationSeconds: duration,
          playbackRate: 1,
          url,
          mediaKey,
          mediaTitle: '前台预采样课',
          captureSource: 'video'
        };
      },
      requestAudioFlush: async () => ({ ok: true }),
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
      pollIntervalMs: 10
    });

    cleanups.push(async () => {
      await service.dispose();
    });
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const started = await controller.start({
      url,
      title: '前台预采样课',
      preSample: true,
      captureAudio: true,
      asrMode: 'realtime'
    });
    expect(started.ok).toBe(true);
    const taskId = started.task.id;
    const initialPackId = started.task.packId;
    expect(started.task.preview?.phase).toBe('sampling');
    expect(started.task.preview?.targetSeconds).toBe(16);

    // Wait for initial preview frame capture before advancing playback time.
    await waitFor(
      () => (h.tasks.getTask(taskId)?.preview?.frameCount ?? 0) >= 1,
      4000,
      10
    ).catch((err) => {
      throw new Error(
        `${err.message}; task=${JSON.stringify(h.tasks.getTask(taskId))}; state=${JSON.stringify(service.getAutoCaptureState())}; frameIdx=${frameIdx}`
      );
    });

    // Feed audio chunk during pre-sample — must NOT persist to cards or task_audio_chunks.
    const audioRes = await service.ingestAudioChunk({
      taskId,
      wav: makeToneWav(1.0),
      durationSeconds: 1.0,
      windowEndSeconds: 5,
      videoStartSeconds: 4,
      videoEndSeconds: 5,
      playbackRate: 1,
      chunkSeq: 1,
      courseUrl: url,
      mediaKey
    });
    expect(audioRes.ok).toBe(true);
    expect(h.store.listCardsByTaskId(taskId)).toHaveLength(0);
    expect(h.tasks.listAudioChunks(taskId)).toHaveLength(0);

    // Advance video time past 16s threshold -> pause + awaiting_strategy (NEVER ready_for_agent).
    currentTime = 16.5;
    controller.observePlayback(makePlayback());

    const awaiting = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      if (t?.status === 'failed') {
        throw new Error(`download_url task failed unexpectedly: ${t.error}`);
      }
      return t?.preview?.phase === 'awaiting_strategy' ? t : false;
    });
    expect(awaiting.status).toBe('preparing');
    expect(awaiting.status).not.toBe('ready_for_agent');
    expect(paused).toBe(true);
    expect(webOps.some((op) => op.op === 'ensure-paused')).toBe(true);
    expect(service.getAutoCaptureState().active).toBe(false);
    expect(h.store.listCardsByTaskId(taskId)).toHaveLength(0);
    expect(h.tasks.listAudioChunks(taskId)).toHaveLength(0);

    const preview = readPreviewPage(h.userDataDir, taskId, { offset: 0, limit: 4 })!;
    expect(preview.frames.length).toBeGreaterThanOrEqual(1);
    expect(preview.transcript).toContain('前台预采样语音');

    await expect(
      controller.control({ action: 'finish_preparation', taskId })
    ).rejects.toMatchObject({ code: 'AWAITING_STRATEGY' } as Partial<ForegroundDistillError>);

    // Continue from 0s with new strategy on the EXACT same taskId & packId.
    const continued = await service.continuePreSample(taskId, {
      contentProfile: 'code_demo',
      detectionMode: 'interval',
      intervalSeconds: 3,
      captureAudio: false
    });
    expect(continued.ok).toBe(true);
    expect(continued.task?.id).toBe(taskId);
    expect(continued.task?.packId).toBe(initialPackId);
    expect(continued.task?.preview).toBeUndefined();
    expect(continued.task?.contentUseAdvanced).toBe(true);
    expect(seekCalls).toEqual([0, 0]);
    expect(readPreviewPage(h.userDataDir, taskId)).toBeNull();
    expect(service.getAutoCaptureState().active).toBe(true);
  });

  it('finalizes foreground auto_capture pre_sample to awaiting_strategy on early ended when duration is unknown', async () => {
    const h = createHarness({ transcriberMode: 'ok', transcriptText: '短片全片转写' });
    const url = 'https://example.com/course/fg-short-unknown';
    const mediaKey = 'example:vid-short';
    let currentTime = 0;
    let paused = false;
    let ended = false;
    const makePlayback = (): PlaybackState => ({
      found: true,
      currentTime,
      duration: 0,
      paused,
      ended,
      seeking: false,
      playbackRate: 1,
      readyState: 4,
      mediaKey,
      videoId: 'vid-short',
      mediaTitle: '未知时长短片',
      media: {
        mediaKey,
        videoId: 'vid-short',
        src: 'https://example.com/short.mp4',
        title: '未知时长短片',
        pageUrl: url,
        stable: true
      }
    });
    let controller!: ForegroundDistillController;
    const service = new VideoDistillServiceImpl({
      finalChunkGraceMs: 20,
      onPreSampleBoundary: (event) => controller.handlePreSampleBoundary(event)
    });
    service.setContext(h.ctx);
    controller = new ForegroundDistillController({
      getService: () => service,
      getTaskStore: () => h.tasks,
      isCourseViewVisible: () => true,
      ensureWorkbench: async () => ({ ok: true }),
      navigateCourse: async () => ({ ok: true }),
      getCurrentCourseUrl: () => url,
      probePlayback: async () => makePlayback(),
      getPlaybackSnapshot: () => makePlayback(),
      runWebOp: async (cmd) => {
        if (cmd.op === 'ensure-paused') paused = true;
        return { ok: true };
      },
      setOutputMuted: () => true,
      getOutputMuted: () => true,
      getPlaybackRate: () => 1,
      captureCourseFrame: async () => ({
        png: makePng(96, 64, 90, 120, 150),
        anchorSeconds: currentTime,
        playbackRate: 1,
        url,
        mediaKey,
        captureSource: 'video'
      }),
      requestAudioFlush: async () => ({ ok: true }),
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 }),
      pollIntervalMs: 10
    });
    cleanups.push(async () => {
      await service.dispose();
    });
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const started = await controller.start({ url, title: '未知时长短片', preSample: true, captureAudio: true });
    const taskId = started.task.id;
    expect(started.task.preview?.targetSeconds).toBe(20);

    currentTime = 3;
    controller.observePlayback(makePlayback());
    await service.ingestAudioChunk({
      taskId,
      wav: makeToneWav(1.0),
      durationSeconds: 1.0,
      windowEndSeconds: 6,
      videoStartSeconds: 5,
      videoEndSeconds: 6,
      playbackRate: 1,
      chunkSeq: 1,
      courseUrl: url,
      mediaKey
    });
    currentTime = 6;
    ended = true;
    controller.observePlayback(makePlayback());

    const awaiting = await waitFor(() => {
      const t = h.tasks.getTask(taskId);
      if (t?.status === 'failed') {
        throw new Error(`download_url task failed unexpectedly: ${t.error}`);
      }
      return t?.preview?.phase === 'awaiting_strategy' ? t : false;
    });
    expect(awaiting.status).toBe('preparing');
    expect(paused).toBe(true);
    expect(h.store.listCardsByTaskId(taskId)).toHaveLength(0);
    expect(readPreviewPage(h.userDataDir, taskId)?.captured_seconds).toBeGreaterThanOrEqual(6);
  });

  it('appends supplemental frames atomically outside eviction pool/training labels and rejects invalid targets', async () => {
    const h = createHarness();
    const service = new VideoDistillServiceImpl();
    service.setContext(h.ctx);
    cleanups.push(() => {
      h.tasks.close();
      h.store.close();
      fs.rmSync(h.rootDir, { recursive: true, force: true });
    });

    const url = 'https://www.douyin.com/video/1234567890';
    const mediaKey = 'douyin:1234567890';
    const task = h.tasks.createTask({
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: '0123456789abcdef0123456789abcdef',
      title: '补帧测试课',
      course: '补帧测试课',
      sourceUrl: url,
      mediaKey,
      day: '2026-12-31',
      durationSeconds: 120,
      frameCount: 0
    });

    const versionBefore = buildTaskMaterialLedger(h.store, h.tasks, h.tasks.getTask(task.id)!).version;
    const validJpeg = makeJpeg(160, 120, 40, 140, 200);

    // Reject cross-source / missing mediaKey.
    const badMedia = await service.appendSupplementalFrame({
      taskId: task.id,
      jpeg: validJpeg,
      anchorSeconds: 42.5,
      mediaIdentity: { mediaKey: 'douyin:9999999999' }
    });
    expect(badMedia.ok).toBe(false);
    expect(badMedia.code).toBe('MEDIA_MISMATCH');

    const missingMedia = await service.appendSupplementalFrame({
      taskId: task.id,
      jpeg: validJpeg,
      anchorSeconds: 42.5
    });
    expect(missingMedia.ok).toBe(false);
    expect(missingMedia.code).toBe('MEDIA_MISMATCH');

    // Reject non-JPEG bytes.
    const badJpeg = await service.appendSupplementalFrame({
      taskId: task.id,
      jpeg: makePng(32, 32, 1, 2, 3),
      anchorSeconds: 10,
      mediaIdentity: { mediaKey }
    });
    expect(badJpeg.ok).toBe(false);
    expect(badJpeg.code).toBe('INVALID_ARGUMENT');

    // Happy path.
    const okRes = await service.appendSupplementalFrame({
      taskId: task.id,
      jpeg: validJpeg,
      anchorSeconds: 42.5,
      mediaIdentity: { mediaKey, pageUrl: url },
      note: '板书关键推导'
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.taskId).toBe(task.id);
    expect(okRes.packId).toBe(task.packId);
    expect(okRes.frameCount).toBe(1);
    expect(okRes.cardId).toBeTruthy();

    const savedCard = h.store.getCardById(okRes.cardId!)!;
    expect(savedCard.captureSource).toBe('supplemental_frame');
    expect(h.store.readAutoFrameMeta(okRes.cardId!)).toBeNull();
    expect(h.store.readUserFrameValues([okRes.cardId!]).size).toBe(0);
    expect(fs.existsSync(h.store.resolveAsset(savedCard.image))).toBe(true);
    expect(
      isFramePoolEntryLocked({
        captureSource: savedCard.captureSource,
        userFrameValue: null,
        hasAudio: false,
        hasTranscript: false,
        hasCaptions: false,
        hasReferences: false,
        isStart: false
      })
    ).toBe(true);

    // Immediately visible in list_scenes (VPM pack) & materialVersion changed!
    const refreshedTask = h.tasks.getTask(task.id)!;
    expect(refreshedTask.frameCount).toBe(1);
    const versionAfter = buildTaskMaterialLedger(h.store, h.tasks, refreshedTask).version;
    expect(versionAfter).not.toBe(versionBefore);
    const packs = buildPacks(h.store.listAllWithMeta(), {
      resolveTaskPackId: (tid) => (tid === task.id ? task.packId : null)
    });
    const pack = packs.find((p) => p.manifest.pack === task.packId);
    expect(pack?.scenes.some((s) => s.card_id === okRes.cardId)).toBe(true);
    expect(h.events.some((e) => e.name === 'cards:changed')).toBe(true);
    expect(h.events.some((e) => e.name === 'tasks:changed')).toBe(true);

    // Reject awaiting_strategy target.
    const awaitingTask = h.tasks.createTask({
      kind: 'web_distill',
      status: 'preparing',
      title: 'Awaiting',
      sourceUrl: 'https://example.com/await',
      day: '2026-12-31',
      preview: {
        phase: 'awaiting_strategy',
        targetSeconds: 20,
        sourceMode: 'download_url',
        frameCount: 2,
        transcriptReady: false,
        updatedAt: new Date().toISOString()
      }
    });
    const awaitRes = await service.appendSupplementalFrame({
      taskId: awaitingTask.id,
      jpeg: validJpeg,
      anchorSeconds: 5
    });
    expect(awaitRes.ok).toBe(false);
    expect(awaitRes.code).toBe('AWAITING_STRATEGY');

    // Reject already distilled target.
    h.tasks.updateTask({ id: task.id, status: 'distilled' });
    const distilledRes = await service.appendSupplementalFrame({
      taskId: task.id,
      jpeg: validJpeg,
      anchorSeconds: 50,
      mediaIdentity: { mediaKey }
    });
    expect(distilledRes.ok).toBe(false);
    expect(distilledRes.code).toBe('ALREADY_DISTILLED');
  });
});
