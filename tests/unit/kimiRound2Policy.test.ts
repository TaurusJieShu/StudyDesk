import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import type { StartWebDistillInput } from '../../src/shared/tasks';
import {
  mergeAutoCaptureStartInput,
  resolveLessonSwitchAutoFinalize
} from '../../src/shared/distillPolicy';
import { PNG } from 'pngjs';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';

describe('distill start input merge & lesson-switch policy snapshot', () => {
  it('preserves explicit scene/hybrid even when intervalSeconds is also passed', () => {
    const defaults = DEFAULT_STUDYDESK_SETTINGS;
    const sceneInput = mergeAutoCaptureStartInput(
      { mode: 'auto_capture', url: 'http://127.0.0.1/course?p=2', intervalSeconds: 56 },
      defaults
    );
    expect(sceneInput.detectionMode).toBe('scene');
    expect(sceneInput.intervalSeconds).toBe(56);

    const hybridInput = mergeAutoCaptureStartInput(
      { mode: 'auto_capture', detectionMode: 'hybrid', intervalSeconds: 45 },
      defaults
    );
    expect(hybridInput.detectionMode).toBe('hybrid');
    expect(hybridInput.intervalSeconds).toBe(45);
  });

  it('uses settings defaults only for omitted fields and never invents autoFinalize override', () => {
    const custom = {
      ...DEFAULT_STUDYDESK_SETTINGS,
      distill: {
        ...DEFAULT_STUDYDESK_SETTINGS.distill,
        defaultDetectionMode: 'hybrid' as const,
        defaultIntervalSeconds: 23,
        defaultSensitivity: 'low' as const,
        captureAudio: false,
        autoFinalizeOnLessonSwitch: false
      }
    };
    const merged = mergeAutoCaptureStartInput({ mode: 'auto_capture' }, custom);
    expect(merged).toMatchObject({
      detectionMode: 'hybrid',
      intervalSeconds: 23,
      sensitivity: 'low',
      captureAudio: false
    });
    expect(merged).not.toHaveProperty('autoFinalizeOnLessonSwitch');

    const download = mergeAutoCaptureStartInput(
      { mode: 'download_url', url: 'https://example.test/v.mp4', frameMode: 'scene' },
      custom
    );
    expect(download.intervalSeconds).toBeUndefined();
  });

  it('resolves lesson-switch behavior from session snapshot (only subsequent tasks use new toggle)', () => {
    expect(resolveLessonSwitchAutoFinalize(true, false)).toBe(true);
    expect(resolveLessonSwitchAutoFinalize(false, true)).toBe(false);
    expect(resolveLessonSwitchAutoFinalize(undefined, false)).toBe(false);
  });

  it('locks autoFinalizeOnLessonSwitch and defaultIntervalSeconds on startWebDistill session', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-policy-unit-'));
    tmpDirs.push(root);
    const vaultRoot = path.join(root, 'vault');
    fs.mkdirSync(vaultRoot, { recursive: true });
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const { createVideoDistillPlugin: createPlugin } =
      await import('../../src/plugins/video-distill');
    let liveAutoFinalize = true;
    let liveDefaultInterval = 42;
    const plugin = createPlugin({
      scenePollMs: 60_000,
      getAutoFinalizeOnLessonSwitch: () => liveAutoFinalize,
      getDefaultIntervalSeconds: () => liveDefaultInterval
    });
    const ctx = {
      userDataDir: root,
      vaultRoot,
      store,
      tasks,
      annotations,
      transcriber: {
        name: 'unit-stub',
        detail: 'unit-stub',
        transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub' })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => '2026-12-27',
      getReceiverUrl: () => 'http://127.0.0.1:47821',
      log: () => undefined,
      safeRun: async (_pluginId: string, _label: string, fn: () => Promise<unknown>) => {
        try {
          return await fn();
        } catch {
          return null;
        }
      }
    };
    plugin.init(ctx as never);
    try {
      const makeFramePng = (color: number): Buffer => {
        const png = new PNG({ width: 32, height: 20 });
        png.data.fill(color);
        for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
        return PNG.sync.write(png);
      };
      const input: StartWebDistillInput = {
        mode: 'auto_capture',
        url: 'http://127.0.0.1:9/policy-snap.html',
        captureAudio: false,
        detectionMode: 'hybrid'
      };
      const started = await plugin.service.startWebDistill(input, async () => ({
        png: makeFramePng(120),
        anchorSeconds: 0,
        durationSeconds: 10,
        title: 'snap',
        url: input.url ?? ''
      }));
      expect(started.ok).toBe(true);
      expect(plugin.service.getAutoCaptureState()).toMatchObject({
        intervalSeconds: 42,
        mode: 'hybrid',
        autoFinalizeOnLessonSwitch: true
      });

      liveAutoFinalize = false;
      liveDefaultInterval = 9;
      expect(
        resolveLessonSwitchAutoFinalize(
          plugin.service.getAutoCaptureState().autoFinalizeOnLessonSwitch,
          liveAutoFinalize
        )
      ).toBe(true);

      await plugin.service.stopWebDistill();
      const second = await plugin.service.startWebDistill(
        { ...input, url: 'http://127.0.0.1:9/policy-snap-2.html' },
        async () => ({
          png: makeFramePng(180),
          anchorSeconds: 0,
          durationSeconds: 10,
          title: 'snap2',
          url: 'http://127.0.0.1:9/policy-snap-2.html'
        })
      );
      expect(second.ok).toBe(true);
      expect(plugin.service.getAutoCaptureState()).toMatchObject({
        intervalSeconds: 9,
        autoFinalizeOnLessonSwitch: false
      });
      await plugin.service.stopWebDistill();
    } finally {
      await plugin.dispose();
      tasks.close();
      annotations.close();
      store.close();
    }
  });
});

let tmpDirs: string[] = [];
beforeEach(() => {
  tmpDirs = [];
});
afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});
