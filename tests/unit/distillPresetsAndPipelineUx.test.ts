import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { inspectTaskMaterials, listTaskFrameThumbs } from '../../src/entities/store/taskInspector';
import { loadSettings, saveSettingsWithResult } from '../../src/main/settingsStore';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  extractAudioCover,
  extractAudioWav,
  probeVideo,
  runLocalVideoSplit,
  wavDurationSeconds
} from '../../src/plugins/video-distill/localSplit';
import {
  BLOCK_COUNT,
  LUMA_CELLS,
  evaluateFrameJump,
  type VisualSignature
} from '../../src/plugins/video-distill/sceneDetector';
import {
  DISTILL_PRESETS,
  PIPELINE_QUICK_PRESETS,
  mergeAutoCaptureStartInput,
  resolveDistillPresetParams,
  resolveEffectiveDistillParams,
  type DistillContentPresetId
} from '../../src/shared/distillPolicy';
import {
  pipelineSelfHealActions,
  validatePipelineForTask,
  type PipelineStep
} from '../../src/shared/pipeline';
import type { DistillTask } from '../../src/shared/tasks';
import { buildPacks } from '../../src/entities/vpm/pack';

const roots: string[] = [];
function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-profiles-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const signature = (value = 0): VisualSignature => ({
  width: 32,
  height: 18,
  luma: new Uint8Array(LUMA_CELLS).fill(value),
  blockMeans: new Float32Array(BLOCK_COUNT),
  blockVariances: new Float32Array(BLOCK_COUNT),
  dHash: 0n
});
const context = { anchorSeconds: 4, prevCheckedAnchor: 3, lastCaptureAnchor: 0 };
const terminalSignature = (): VisualSignature => {
  const value = signature();
  for (let y = 14; y < 18; y += 1) {
    for (let x = 26; x < 32; x += 1) value.luma[y * 32 + x] = 90;
  }
  return value;
};

describe('content profiles', () => {
  it('resolves each profile, budget, sensitivity and local width', () => {
    const expected = {
      slides: [0.28, 1280, 150, 50],
      talking_head: [0.45, 960, 12, 10],
      short_action: [0.2, 1280, 60, 70],
      code_demo: [0.12, 1920, 180, 65],
      long_lecture: [0.35, 1280, 72, 35],
      audio_only: [0.3, 1280, 0, 0]
    };
    for (const id of Object.keys(expected) as DistillContentPresetId[]) {
      const p = resolveDistillPresetParams(id, { durationSeconds: 3600 });
      expect([p.sceneThreshold, p.maxFrameWidth, p.maxFrames, p.weights.visual]).toEqual(
        expected[id]
      );
      const first = evaluateFrameJump(null, signature(), { ...context, contentProfile: id });
      expect(first.action).toBe(id === 'audio_only' ? 'skip' : 'capture');
    }
    expect(Object.keys(DISTILL_PRESETS)).toHaveLength(6);
  });
  it('evaluates all six scenario presets with their own detection thresholds', () => {
    const cases: Array<{
      profile: DistillContentPresetId;
      delta: number;
      reason: string;
    }> = [
      { profile: 'slides', delta: 12, reason: 'scene_jump' },
      { profile: 'talking_head', delta: 12, reason: 'duplicate_skip' },
      { profile: 'short_action', delta: 8, reason: 'scene_jump' },
      { profile: 'code_demo', delta: 8, reason: 'scene_jump' },
      { profile: 'long_lecture', delta: 12, reason: 'duplicate_skip' },
      { profile: 'audio_only', delta: 0, reason: 'audio_only_skip' }
    ];
    for (const item of cases) {
      const decision = evaluateFrameJump(signature(), signature(item.delta), {
        anchorSeconds: 20,
        prevCheckedAnchor: 19,
        lastCaptureAnchor: null,
        contentProfile: item.profile
      });
      expect(decision.reason, item.profile).toBe(item.reason);
    }
    expect(
      evaluateFrameJump(signature(), signature(18), {
        anchorSeconds: 20,
        prevCheckedAnchor: 19,
        lastCaptureAnchor: null,
        contentProfile: 'long_lecture'
      }).reason
    ).toBe('scene_jump');
  });
  it('honours talking-head thresholds and includes the lower right corner for code', () => {
    expect(
      evaluateFrameJump(signature(), signature(12), { ...context, contentProfile: 'talking_head' })
        .action
    ).toBe('skip');
    const terminal = terminalSignature();
    expect(
      evaluateFrameJump(signature(), terminal, { ...context, contentProfile: 'code_demo' }).reason
    ).toBe('scene_jump');
    expect(
      evaluateFrameJump(signature(), terminal, { ...context, contentProfile: 'slides' }).action
    ).toBe('skip');
    const advanced = evaluateFrameJump(signature(), signature(12), {
      ...context,
      anchorSeconds: 16,
      prevCheckedAnchor: 15,
      contentProfile: 'talking_head',
      useAdvanced: true,
      sensitivity: 'high'
    });
    expect(advanced.reason).toBe('scene_jump');
    const revisit = {
      anchorSeconds: 4,
      prevCheckedAnchor: 15,
      lastCaptureAnchor: 0,
      capturedFrames: [{ anchorSeconds: 4, signature: signature() }]
    };
    expect(
      evaluateFrameJump(signature(), terminal, { ...revisit, contentProfile: 'code_demo' }).reason
    ).toBe('seek_jump');
    expect(
      evaluateFrameJump(signature(), terminal, { ...revisit, contentProfile: 'slides' }).reason
    ).toBe('revisit_skip');
    expect(
      evaluateFrameJump(null, signature(), { ...context, contentProfile: 'audio_only' }).reason
    ).toBe('audio_only_skip');
  });
  it('overlays advanced choices only when 高级微调 is enabled', () => {
    const preset = resolveDistillPresetParams('talking_head');
    expect(
      resolveEffectiveDistillParams(
        'talking_head',
        { useAdvanced: true },
        { detectionMode: 'interval', sensitivity: 'high', intervalSeconds: 7 }
      )
    ).toMatchObject({
      detectionMode: 'interval',
      sensitivity: 'high',
      intervalSeconds: 7,
      madThreshold: 6.5,
      blockThreshold: 0.1,
      dHashThreshold: 7
    });
    expect(
      resolveEffectiveDistillParams(
        'talking_head',
        { useAdvanced: false },
        { detectionMode: 'interval', sensitivity: 'high', intervalSeconds: 7 }
      )
    ).toEqual(preset);
    const terminal = terminalSignature();
    const revisitContext = {
      anchorSeconds: 4,
      prevCheckedAnchor: 15,
      lastCaptureAnchor: 0,
      contentProfile: 'code_demo' as const,
      capturedFrames: [{ anchorSeconds: 4, signature: signature() }]
    };
    const advancedRevisit = evaluateFrameJump(signature(), terminal, {
      ...revisitContext,
      pipMaskEnabled: true
    });
    const unmaskedRevisit = evaluateFrameJump(signature(), terminal, {
      ...revisitContext,
      pipMaskEnabled: false
    });
    expect(advancedRevisit.reason).toBe('revisit_skip');
    expect(unmaskedRevisit.reason).toBe('seek_jump');
  });
  it('persists settings to YAML and keeps old settings compatible', () => {
    const root = tempRoot();
    const options = { env: {}, homeDir: root };
    fs.mkdirSync(path.join(root, 'data'));
    const saved = saveSettingsWithResult(
      path.join(root, 'data'),
      {
        distill: {
          contentProfile: 'code_demo',
          contentUseAdvanced: true,
          defaultDetectionMode: 'interval',
          defaultSensitivity: 'high',
          defaultIntervalSeconds: 15
        }
      },
      options
    );
    expect(saved.persisted).toBe(true);
    const savedYaml = fs.readFileSync(path.join(root, 'data', 'config.yaml'), 'utf8');
    expect(savedYaml).toContain('contentProfile: code_demo');
    expect(savedYaml).toContain('contentUseAdvanced: true');
    const loaded = loadSettings(path.join(root, 'data'), options);
    expect(loaded.distill).toMatchObject({
      contentProfile: 'code_demo',
      contentUseAdvanced: true,
      defaultIntervalSeconds: 15
    });
    expect(mergeAutoCaptureStartInput({ mode: 'auto_capture' }, loaded)).toMatchObject({
      contentProfile: 'code_demo',
      contentUseAdvanced: true,
      detectionMode: 'interval',
      intervalSeconds: 15
    });
    fs.writeFileSync(
      path.join(root, 'data', 'config.yaml'),
      'distill:\n  defaultDetectionMode: scene\n  defaultSensitivity: low\n  defaultIntervalSeconds: 22\n'
    );
    expect(loadSettings(path.join(root, 'data'), options).distill).toMatchObject({
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'low',
      defaultIntervalSeconds: 22
    });
    const yamlPath = path.join(root, 'data', 'config.yaml');
    fs.writeFileSync(
      yamlPath,
      'distill:\n  contentProfile: long_lecture\n  contentUseAdvanced: true\n  defaultDetectionMode: hybrid\n  defaultSensitivity: medium\n  defaultIntervalSeconds: 30\n'
    );
    const roundTripped = loadSettings(path.join(root, 'data'), options);
    expect(roundTripped.distill).toMatchObject({
      contentProfile: 'long_lecture',
      contentUseAdvanced: true,
      defaultDetectionMode: 'hybrid',
      defaultIntervalSeconds: 30
    });
  });
  it('persists and updates profile through SQLite reopen', () => {
    const root = tempRoot();
    const db = path.join(root, 'tasks.db');
    let tasks = new TaskStore(db);
    tasks.init();
    const task = tasks.createTask({
      kind: 'local_video',
      title: 'audio',
      day: '2026-01-01',
      contentProfile: 'audio_only'
    });
    expect(tasks.getTask(task.id)?.contentProfile).toBe('audio_only');
    expect(tasks.updateTask({ id: task.id, contentProfile: 'code_demo' })?.contentProfile).toBe(
      'code_demo'
    );
    tasks.close();
    tasks = new TaskStore(db);
    tasks.init();
    expect(tasks.getTask(task.id)?.contentProfile).toBe('code_demo');
    tasks.close();
  });
  it('migrates legacy task tables without losing existing records', () => {
    const root = tempRoot();
    const dbPath = path.join(root, 'legacy.db');
    let tasks = new TaskStore(dbPath);
    tasks.init();
    const task = tasks.createTask({ kind: 'local_video', title: 'legacy', day: '2026-01-01' });
    tasks.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('ALTER TABLE distill_tasks DROP COLUMN content_profile');
    raw.close();
    tasks = new TaskStore(dbPath);
    tasks.init();
    expect(tasks.getTask(task.id)).toMatchObject({ title: 'legacy' });
    expect(tasks.updateTask({ id: task.id, contentProfile: 'long_lecture' })?.contentProfile).toBe(
      'long_lecture'
    );
    tasks.close();
  });
  it('extracts audio and a paper cover for a real audio-only file', async () => {
    const root = tempRoot();
    const file = path.join(root, 'audio.wav');
    const result = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-ar',
        '44100',
        '-y',
        file
      ],
      { timeout: 20_000 }
    );
    expect(result.status).toBe(0);
    const probe = await probeVideo(file);
    expect(probe.hasAudio).toBe(true);
    const cover = await extractAudioCover(file, probe, root);
    expect(cover).toHaveLength(1);
    expect(cover[0]?.syntheticAudioCover).toBe(true);
    expect(PNG.sync.read(cover[0]!.png)).toMatchObject({ width: 640, height: 360 });
    const out = path.join(root, 'converted.wav');
    await extractAudioWav(file, out);
    const wav = fs.readFileSync(out);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wavDurationSeconds(wav)).toBeCloseTo(1, 1);
  });
  it('extracts a real video cover and the full-length audio track for audio-only work', async () => {
    const root = tempRoot();
    const video = path.resolve('tests/fixtures/course-fixture.mp4');
    const probe = await probeVideo(video);
    expect(probe.width).toBe(1280);
    expect(probe.hasAudio).toBe(true);
    const cover = await extractAudioCover(video, probe, root);
    expect(cover).toHaveLength(1);
    expect(cover[0]?.syntheticAudioCover).toBeUndefined();
    expect(PNG.sync.read(cover[0]!.png)).toMatchObject({ width: 1280, height: 720 });
    const out = path.join(root, 'full.wav');
    await extractAudioWav(video, out);
    const wav = fs.readFileSync(out);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wavDurationSeconds(wav)).toBeGreaterThan(35);
  });
  it('splits an audio-only task into a cover, audio and usable pack', async () => {
    const root = tempRoot();
    const file = path.join(root, 'audio.wav');
    expect(
      spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=330:duration=1',
          '-y',
          file
        ],
        { timeout: 20_000 }
      ).status
    ).toBe(0);
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    try {
      const task = tasks.createTask({
        kind: 'local_video',
        status: 'preparing',
        title: 'Audio',
        course: 'Audio',
        day: '2026-01-01',
        contentProfile: 'audio_only'
      });
      const ctx: PluginKernelContext = {
        userDataDir: root,
        vaultRoot: path.join(root, 'vault'),
        store,
        tasks,
        annotations,
        transcriber: {
          name: 'fake',
          detail: 'fake',
          transcribe: async () => ({ ok: true, segments: [] })
        },
        events: new EventBus(),
        routes: new PluginRouteRegistry(),
        getDay: () => '2026-01-01',
        getReceiverUrl: () => '',
        log: () => {},
        safeRun: async (_plugin, _label, fn) => fn()
      };
      const done = await runLocalVideoSplit({
        ctx,
        task,
        filePath: file,
        sourceUrl: 'file:///audio.wav',
        day: '2026-01-01',
        title: 'Audio',
        subject: '',
        course: 'Audio',
        lesson: 'Audio',
        frameMode: 'hybrid',
        intervalSeconds: 10,
        runAsr: false,
        asrMode: 'offline'
      });
      expect(done).toMatchObject({
        status: 'ready_for_agent',
        contentProfile: 'audio_only',
        frameCount: 0,
        pendingAudioChunks: 1
      });
      expect(done?.packId).toBeTruthy();
      expect(store.listAllWithMeta().some((card) => card.taskId === task.id && card.audio)).toBe(
        true
      );
      expect(tasks.listAudioChunks(task.id)).toHaveLength(1);
      const cover = store.listAllWithMeta().find((card) => card.taskId === task.id);
      expect(cover).toBeTruthy();
      expect(PNG.sync.read(fs.readFileSync(store.resolveAsset(cover!.image)))).toMatchObject({
        width: 640,
        height: 360
      });
      const pack = buildPacks(store.listAllWithMeta()).find(
        (item) => item.manifest.pack === done?.packId
      );
      expect(pack?.manifest.counts.scenes).toBe(0);
      expect(pack?.manifest.coverage.frames.count).toBe(0);
      expect(pack?.segments).toHaveLength(0);
      const detail = store.listAllWithMeta().filter((card) => card.taskId === task.id);
      expect(detail).toHaveLength(1);
      expect(detail[0]).toMatchObject({ audioOnly: true, hasImage: false });
      const inspectorDeps = {
        store,
        tasks,
        resolveAssetUrl: (relPath: string) => `asset://${relPath}`
      };
      const snapshot = inspectTaskMaterials(inspectorDeps, task.id);
      expect(snapshot.frames).toHaveLength(0);
      expect(snapshot.hasAudio).toBe(true);
      expect(listTaskFrameThumbs(inspectorDeps, [task.id])[task.id]).toHaveLength(0);
      const service = new VideoDistillServiceImpl({ getVaultRoot: () => path.join(root, 'vault') });
      service.setContext(ctx);
      try {
        const submitted = await service.submitLocalVideo({
          filePath: file,
          title: 'Second audio',
          contentProfile: 'audio_only',
          asrMode: 'offline'
        });
        expect(submitted.ok).toBe(true);
        expect(submitted.task?.contentProfile).toBe('audio_only');
        await vi.waitFor(
          () => expect(tasks.getTask(submitted.task!.id)?.status).toBe('ready_for_agent'),
          { timeout: 10_000 }
        );
        expect(tasks.getTask(submitted.task!.id)).toMatchObject({
          contentProfile: 'audio_only',
          frameCount: 0,
          videoStorage: 'external'
        });
        expect(fs.existsSync(file)).toBe(true);
      } finally {
        await service.dispose();
      }
    } finally {
      annotations.close();
      tasks.close();
      store.close();
    }
  });
  it('persists download_url contentProfile through reload and media split', async () => {
    const root = tempRoot();
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const out = args[args.indexOf('-o') + 1];
const dir = path.dirname(out);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'video.mp4'), fs.readFileSync(process.env.SD_TEST_VIDEO));
fs.writeFileSync(path.join(dir, 'video.info.json'), JSON.stringify({ title: '下载课程' }));
process.stdout.write('downloaded\\n');
`
    );
    fs.chmodSync(fakeYtDlp, 0o755);
    const savedPath = process.env.PATH;
    const savedVideo = process.env.SD_TEST_VIDEO;
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
    process.env.SD_TEST_VIDEO = path.resolve('tests/fixtures/course-fixture.mp4');
    const ctx: PluginKernelContext = {
      userDataDir: root,
      vaultRoot,
      store,
      tasks,
      annotations,
      transcriber: {
        name: 'fake',
        detail: 'fake',
        transcribe: async () => ({ ok: true, segments: [] })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => '2026-01-01',
      getReceiverUrl: () => '',
      log: () => {},
      safeRun: async (_plugin, _label, fn) => fn()
    };
    const service = new VideoDistillServiceImpl({ getVaultRoot: () => vaultRoot });
    service.setContext(ctx);
    try {
      const submitted = await service.startWebDistill({
        mode: 'download_url',
        url: 'http://127.0.0.1/lesson-page',
        contentProfile: 'code_demo',
        asrMode: 'offline',
        captureAudio: true
      });
      expect(submitted.ok).toBe(true);
      expect(submitted.task?.contentProfile).toBe('code_demo');
      await vi.waitFor(
        () => expect(tasks.getTask(submitted.task!.id)?.status).toBe('ready_for_agent'),
        { timeout: 45_000 }
      );
      await service.dispose();
      tasks.close();
      const reloadTasks = new TaskStore(store.dbPath);
      reloadTasks.init();
      const reloaded = reloadTasks.getTask(submitted.task!.id)!;
      reloadTasks.close();
      expect(reloaded.contentProfile).toBe('code_demo');
      expect(reloaded.packId).toBeTruthy();
      expect(reloaded.frameCount).toBeGreaterThan(0);
      expect(reloaded.coverageNote).toContain('抽帧模式=hybrid');
      expect(reloaded.pendingAudioChunks).toBe(1);
      const cards = store.listAllWithMeta().filter((card) => card.taskId === reloaded.id);
      expect(cards.length).toBeGreaterThan(0);
      expect(cards.some((card) => card.audio)).toBe(true);
      const pack = buildPacks(store.listAllWithMeta(), {
        resolveTaskPackId: (taskId) => (taskId === reloaded.id ? reloaded.packId : null)
      }).find((item) => item.manifest.pack === reloaded.packId);
      expect(pack?.manifest.counts.scenes).toBeGreaterThan(0);
      expect(pack?.manifest.asr.source).toBeTruthy();
    } finally {
      await service.dispose();
      annotations.close();
      tasks.close();
      store.close();
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedVideo === undefined) delete process.env.SD_TEST_VIDEO;
      else process.env.SD_TEST_VIDEO = savedVideo;
    }
  }, 60_000);
  it('saves a dirty pipeline before running it from the primary button', async () => {
    const tasks = new TaskStore(':memory:');
    tasks.init();
    const task = tasks.createTask({
      kind: 'local_video',
      title: 'test',
      day: '2026-01-01',
      status: 'ready_for_agent'
    });
    const steps: PipelineStep[] = [
      { kind: 'ai_draft', enabled: true },
      { kind: 'write_vault', enabled: false }
    ];
    const pipeline = { id: 'scheme', name: 'Private', steps, createdAt: '', updatedAt: '' };
    let stateIndex = 0;
    let activeSteps = steps;
    let activeValidation: unknown = null;
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        useRef: (value: unknown) => ({ current: value }),
        useEffect: () => undefined,
        useMemo: (factory: () => unknown) => factory(),
        useState: (initial: unknown) => {
          const index = stateIndex++;
          const value =
            index === 0
              ? { id: pipeline.id, name: pipeline.name, steps: activeSteps, dirty: true }
              : index === 1
                ? task.id
                : index === 9
                  ? activeValidation
                  : typeof initial === 'function'
                    ? (initial as () => unknown)()
                    : initial;
          return [value, vi.fn()];
        }
      };
    });
    vi.doMock('react-dom', () => ({ createPortal: (child: unknown) => child }));
    vi.stubGlobal('document', { body: {} });
    const save = vi.fn(async (input: { steps: PipelineStep[] }) => ({
      ok: true,
      pipeline: { ...pipeline, steps: input.steps }
    }));
    const run = vi.fn(async () => ({ ok: true }));
    try {
      const { PipelineModal } = await import('../../src/renderer/src/ui/PipelineModal');
      const noop = async () => ({ ok: true });
      const tree = PipelineModal({
        open: true,
        onClose: () => {},
        pipelines: [pipeline],
        selectedPipelineId: pipeline.id,
        runs: [],
        tasks: [task],
        hasLlmConfigured: true,
        onSavePipeline: save,
        onDeletePipeline: noop,
        onSelectPipeline: noop,
        onRunPipeline: run,
        onRetryRun: noop
      });
      const find = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
          for (const child of node) {
            const found = find(child);
            if (found) return found;
          }
          return undefined;
        }
        const props = (node as { props?: Record<string, unknown> }).props;
        if (props?.['data-testid'] === 'pipeline-run') return props;
        return find(props?.children);
      };
      const button = find(tree);
      expect(button?.disabled).toBe(false);
      (button?.onClick as () => void)();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]!);
      expect(run.mock.calls[0]?.[0]).toMatchObject({ pipelineId: 'scheme', taskId: task.id });
      stateIndex = 0;
      activeSteps = steps.map((step) =>
        step.kind === 'write_vault' ? { ...step, enabled: true } : step
      );
      const taskSig = `${task.id}:${task.status}:${task.packId ?? ''}:${task.updatedAt}:${task.pendingAudioChunks ?? 0}:${task.failedAudioChunks ?? 0}`;
      activeValidation = {
        key: JSON.stringify({
          name: pipeline.name,
          steps: activeSteps,
          taskId: task.id,
          taskSig,
          llm: true
        }),
        result: { ok: false, issues: [{ code: 'existing_note', message: '已有笔记' }] }
      };
      save.mockClear();
      run.mockClear();
      const validate = vi.fn(async () => ({ ok: true, issues: [] }));
      const conflictTree = PipelineModal({
        open: true,
        onClose: () => {},
        pipelines: [pipeline],
        selectedPipelineId: pipeline.id,
        runs: [],
        tasks: [task],
        hasLlmConfigured: true,
        onSavePipeline: save,
        onDeletePipeline: noop,
        onSelectPipeline: noop,
        onValidatePipeline: validate,
        onRunPipeline: run,
        onRetryRun: noop
      });
      const findRecovery = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
          for (const child of node) {
            const found = findRecovery(child);
            if (found) return found;
          }
          return undefined;
        }
        const props = (node as { props?: Record<string, unknown> }).props;
        if (typeof props?.children === 'string' && props.children.includes('关闭写入 Vault'))
          return props;
        return findRecovery(props?.children);
      };
      const recovery = findRecovery(conflictTree);
      expect(recovery).toBeDefined();
      (recovery?.onClick as () => void)();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(
        save.mock.calls[0]?.[0].steps.find((step) => step.kind === 'write_vault')?.enabled
      ).toBe(false);
      expect(save.mock.invocationCallOrder[0]).toBeLessThan(validate.mock.invocationCallOrder[0]!);
      expect(validate.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]!);

      stateIndex = 0;
      activeSteps = steps;
      activeValidation = null;
      save.mockClear();
      run.mockClear();
      const quickTree = PipelineModal({
        open: true,
        onClose: () => {},
        pipelines: [pipeline],
        selectedPipelineId: pipeline.id,
        runs: [],
        tasks: [task],
        hasLlmConfigured: true,
        onSavePipeline: save,
        onDeletePipeline: noop,
        onSelectPipeline: noop,
        onRunPipeline: run,
        onRetryRun: noop
      });
      const findQuick = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== 'object') return undefined;
        if (Array.isArray(node)) {
          for (const child of node) {
            const found = findQuick(child);
            if (found) return found;
          }
          return undefined;
        }
        const props = (node as { props?: Record<string, unknown> }).props;
        if (props?.['data-testid'] === 'pipeline-quick-private') return props;
        return findQuick(props?.children);
      };
      const quickPill = findQuick(quickTree);
      expect(quickPill?.children).toBe('仅生成私有初稿');
      (quickPill?.onClick as () => void)();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save.mock.calls[0]?.[0]).toMatchObject({
        name: '仅生成私有初稿',
        steps: [
          { kind: 'transcribe', enabled: false },
          { kind: 'ai_draft', enabled: true },
          { kind: 'write_vault', enabled: false }
        ]
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('react');
      vi.doUnmock('react-dom');
      vi.unstubAllGlobals();
      vi.resetModules();
      tasks.close();
    }
  });
  it('turning off Vault write resolves a conflict and leaves the draft runnable', () => {
    const tasks = new TaskStore(':memory:');
    tasks.init();
    try {
      const task = tasks.createTask({
        kind: 'local_video',
        title: 'test',
        day: '2026-01-01',
        status: 'ready_for_agent'
      });
      const steps: PipelineStep[] = [
        { kind: 'ai_draft', enabled: true },
        { kind: 'write_vault', enabled: true }
      ];
      const validate = (candidate: PipelineStep[]) =>
        validatePipelineForTask({ name: 'test', steps: candidate }, task, {
          llm: { configured: true },
          existingVaultNote: 'note.md'
        });
      expect(validate(steps).map((issue) => issue.code)).toContain('existing_note');
      expect(
        validate(
          steps.map((step) => (step.kind === 'write_vault' ? { ...step, enabled: false } : step))
        )
      ).toEqual([]);
      const existingNoteIssues = validate(steps);
      const heal = pipelineSelfHealActions(steps, existingNoteIssues, task);
      expect(heal).toMatchObject([
        { id: 'disable-write', label: '仅生成私有初稿（关闭写入 Vault）' }
      ]);
      expect(
        validatePipelineForTask({ name: 'test', steps: heal[0]!.steps }, task, {
          llm: { configured: true },
          existingVaultNote: 'note.md'
        })
      ).toEqual([]);

      const audioTask: DistillTask = {
        ...task,
        status: 'failed',
        pendingAudioChunks: 2,
        segmentCount: 0
      };
      const draftOnly: PipelineStep[] = [
        { kind: 'ai_draft', enabled: true },
        { kind: 'write_vault', enabled: false }
      ];
      const audioIssues = validatePipelineForTask({ name: 'test', steps: draftOnly }, audioTask, {
        llm: { configured: true }
      });
      expect(audioIssues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(['task_failed_requires_transcribe', 'transcription_required'])
      );
      const transcribeHeal = pipelineSelfHealActions(draftOnly, audioIssues, audioTask);
      expect(transcribeHeal.map((action) => action.id)).toContain('enable-transcribe');
      const withTranscribe = transcribeHeal.find((action) => action.id === 'enable-transcribe')!;
      expect(withTranscribe.steps[0]).toEqual({ kind: 'transcribe', enabled: true });
      expect(
        validatePipelineForTask({ name: 'test', steps: withTranscribe.steps }, audioTask, {
          llm: { configured: true }
        })
      ).toEqual([]);

      const noLlmIssues = validatePipelineForTask(
        { name: 'test', steps: draftOnly },
        { ...task, status: 'ready_for_agent', pendingAudioChunks: 0, segmentCount: 4 },
        { llm: { configured: false } }
      );
      expect(noLlmIssues.map((issue) => issue.code)).toContain('llm_missing');
      const noLlmHeal = pipelineSelfHealActions(draftOnly, noLlmIssues, task);
      expect(noLlmHeal).toMatchObject([{ id: 'disable-llm-draft' }]);
      expect(
        noLlmHeal[0]!.steps
          .filter((step) => step.kind !== 'transcribe')
          .every((step) => !step.enabled)
      ).toBe(true);
      expect(noLlmHeal[0]!.steps.some((step) => step.enabled)).toBe(true);
      expect(
        validatePipelineForTask({ name: 'test', steps: noLlmHeal[0]!.steps }, task, {
          llm: { configured: false }
        })
      ).toEqual([]);

      const quickPills = PIPELINE_QUICK_PRESETS.map((preset) => [
        preset.name,
        preset.transcribe,
        preset.writeVault
      ]);
      expect(quickPills).toEqual([
        ['仅生成私有初稿', false, false],
        ['转写 + 私有初稿', true, false],
        ['全自动写入 Vault', true, true]
      ]);
    } finally {
      tasks.close();
    }
  });

  it('gives all six content profiles distinct 1.6px semantic icons', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/ui/DistillStrategyModal.tsx'),
      'utf8'
    );
    expect(source).toContain('function profileIcon(');
    for (const profile of [
      'slides',
      'talking_head',
      'short_action',
      'code_demo',
      'long_lecture',
      'audio_only'
    ]) {
      expect(source).toContain(`case '${profile}':`);
    }
    // No shared generic glyph: the switch has one branch per profile, plus
    // a trailing safety branch, and every icon keeps the 1.6px stroke.
    const profileIconBlock = source.slice(
      source.indexOf('function profileIcon('),
      source.indexOf('const STRATEGY_FIELD_LABELS')
    );
    expect(profileIconBlock.match(/case '[a-z_]+':/g)).toHaveLength(6);
    expect(source).toContain('strokeWidth={1.6}');
  });

  it('keeps the quick-preset row to exactly three exclusive pills', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/src/ui/PipelineModal.tsx'),
      'utf8'
    );
    const quickBlock = source.slice(
      source.indexOf('className="pipeline-quick-schemes"'),
      source.indexOf('className="pipeline-quick-hint"')
    );
    expect(quickBlock).toContain('PIPELINE_QUICK_PRESETS.map(');
    expect(quickBlock).not.toContain('pipelines.map(');
    // Saved custom schemes live only in the collapsed management section.
    const managementBlock = source.slice(
      source.indexOf('className="pipeline-management"'),
      source.indexOf('className="pipeline-scheme-bar"')
    );
    expect(managementBlock).toContain('自定义与管理方案');
    const savedBlock = source.slice(source.indexOf('className="pipeline-saved-schemes"'));
    expect(savedBlock).toContain('pipelines.map(');
    expect(PIPELINE_QUICK_PRESETS).toHaveLength(3);
  });
});
