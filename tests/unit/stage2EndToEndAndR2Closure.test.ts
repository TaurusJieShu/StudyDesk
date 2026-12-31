import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const commandMockState = vi.hoisted(() => ({
  handler: null as
    | ((
        cmd: string,
        args: string[],
        options?: unknown
      ) => Promise<{ stdout: string; stderr: string }>)
    | null
}));

vi.mock('../../src/plugins/video-distill/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugins/video-distill/commands')>();
  return {
    ...actual,
    runCommand: (cmd: string, args: string[], options?: unknown) => {
      if (commandMockState.handler) {
        return commandMockState.handler(cmd, args, options);
      }
      return actual.runCommand(cmd, args, options as Parameters<typeof actual.runCommand>[2]);
    }
  };
});

import { computeBuildInfo } from '../../scripts/build-info.mjs';
import { validateWindowsReleaseWorkflow } from '../../scripts/release-lib.mjs';
import type { CapturedCourseFrame, PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore, taskAudioChunkStoreOf } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { prepareMarkdownExport } from '../../src/entities/notes/noteExportAssets';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { frontmatterCodec } from '../../src/entities/notes/frontmatterCodec';
import * as vaultAssetMigrator from '../../src/entities/notes/vaultAssetMigrator';
import { VaultRelPathMigration } from '../../src/entities/notes/vaultRelPathMigration';
import { VaultWorkspace } from '../../src/entities/notes/vaultWorkspace';
import { VaultPublishLock } from '../../src/entities/notes/vaultPublishLock';
import { StudyStore } from '../../src/entities/store/studyStore';
import { BackgroundWebPrepareHost, type BgHiddenWindowHandle } from '../../src/main/bgRecorder/host';
import { ForegroundDistillController } from '../../src/main/foregroundDistillController';
import { writePreviewArtifacts, readPreviewPage } from '../../src/main/previewStore';
import { createStudyPlayerController } from '../../src/main/studyPlayerController';
import { removeVideoTask } from '../../src/main/taskRemoval';
import { resolveEffectiveWhisperModelPath } from '../../src/main/transcriber';
import { executeManageVault } from '../../src/main/vaultWorkspaceIpc';
import { createVideoMcpContext, createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import {
  handleVideoMcpRoute,
  isOwnedVideoMcpRoute,
  type VideoMcpContext
} from '../../src/main/videoMcpRoutes';
import { CommandError } from '../../src/plugins/video-distill/commands';
import { extractFrameRefsWithMeta } from '../../src/plugins/video-distill/localSplit';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { deriveAudioGate } from '../../src/renderer/src/features/audio/useCourseAudio';
import {
  createSharedUserSeekTracker,
  detectRectCaptureMediaDrift
} from '../../src/shared/captureBoundary';
import { sanitizeSettings } from '../../src/main/settingsStore';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'studydesk-s2-r2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePng(width = 64, height = 48, rgb: [number, number, number] = [40, 110, 180]): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      png.data[idx] = (rgb[0] + x * 2) & 255;
      png.data[idx + 1] = (rgb[1] + y * 3) & 255;
      png.data[idx + 2] = rgb[2];
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeJpeg(width = 64, height = 48, rgb: [number, number, number] = [50, 120, 160]): Buffer {
  const frameData = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    frameData[i * 4] = rgb[0];
    frameData[i * 4 + 1] = rgb[1];
    frameData[i * 4 + 2] = rgb[2];
    frameData[i * 4 + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data: frameData, width, height }, 80).data);
}

function makeWavBuffer(seconds: number, sampleRate = 16_000): Buffer {
  const samples = Math.max(1, Math.floor(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i * 0.1) * 4000), 44 + i * 2);
  }
  return buf;
}

function makeServiceEnv(
  serviceOptions: ConstructorParameters<typeof VideoDistillServiceImpl>[0] = {},
  transcriberOverride?: TranscriberLike
) {
  const root = makeTempDir();
  const storeRoot = path.join(root, 'store');
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(vaultRoot, 'media', 'videos'), { recursive: true });
  const store = new StudyStore(storeRoot);
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const desk = new StudyDeskHomeService({
    dbPath: store.dbPath,
    vaultRoot: () => vaultRoot,
    backfillOnInit: false
  });
  desk.init();
  const vault = new NotesVault(vaultRoot);
  vault.init();
  const events = new EventBus();
  const transcriber: TranscriberLike = transcriberOverride ?? {
    name: 'mock-whisper',
    kind: 'whisper',
    detail: 'mock-whisper · ggml-base.bin',
    async transcribe() {
      return { ok: true, text: 'hello world', segments: [{ time: 0, text: 'hello world' }] };
    }
  };
  const service = new VideoDistillServiceImpl(serviceOptions);
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations: {} as PluginKernelContext['annotations'],
    transcriber,
    events,
    routes: new PluginRouteRegistry(),
    getDay: () => '2026-12-31',
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_id, _label, fn) => {
      return await fn();
    }
  };
  service.setContext(ctx);
  const db = new DatabaseSync(store.dbPath);
  db.exec('PRAGMA busy_timeout = 5000');

  return {
    root,
    storeRoot,
    vaultRoot,
    store,
    tasks,
    desk,
    vault,
    events,
    service,
    db,
    cleanup: () => {
      db.close();
      desk.close();
      tasks.close();
      store.close();
    }
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(() => {
  commandMockState.handler = null;
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Stage 2 end-to-end route & context wiring', () => {
  it('wires include_player, local_video/pre_sample, include_preview, continue_capture, player capture_frame+append, remove_task, and manage_vault', async () => {
    const env = makeServiceEnv();
    try {
      const settings = sanitizeSettings({});
      settings.vaultDir = env.vaultRoot;
      settings.agent.mutableWindowHours = 1;
      settings.agent.vaultOrganizeEnabled = false;

      const draftsDir = path.join(env.storeRoot, 'drafts');
      fs.mkdirSync(draftsDir, { recursive: true });
      const vaultWorkspace = new VaultWorkspace({
        getVaultRoot: () => env.vaultRoot,
        draftsDir,
        codec: frontmatterCodec,
        protection: new VaultPublishLock({
          draftsDir,
          getTaskStatus: () => null,
          hasActiveRun: () => false,
          getBoundTaskId: () => null
        }),
        relPathMigration: new VaultRelPathMigration(env.store.dbPath),
        assetMigrator: {
          resolveMarkdownRelativeTarget: vaultAssetMigrator.resolveMarkdownRelativeTarget,
          applyOffsetReplacements: vaultAssetMigrator.applyOffsetReplacements,
          planMarkdownAssetMigration: ({ markdown, sourceRelPath, targetRelPath }) =>
            vaultAssetMigrator.planMarkdownAssetMigration({
              body: markdown,
              sourceNoteRelPath: sourceRelPath,
              targetNoteRelPath: targetRelPath,
              resolveExistingFile: () => null,
              existingTargetAssets: {}
            })
        },
        systemActions: {
          trashItem: async (abs) => fs.rmSync(abs, { recursive: true, force: true }),
          revealInFileManager: async () => undefined
        },
        getAssetVersion: () => 1,
        incrementAssetVersion: () => undefined
      });
      const sampleVideoAbs = path.join(env.root, 'sample-local.mp4');
      fs.writeFileSync(sampleVideoAbs, 'fake-video-bytes');
      const pickToken = env.desk.issueLocalPickToken('test-sender', [sampleVideoAbs]);
      expect(pickToken).toBeTruthy();
      const localDeskAdded = await env.desk.addBatch(
        {
          entries: [{ kind: 'local_video', title: 'Local Lesson', localPickToken: pickToken! }]
        },
        'test-sender'
      );
      expect(localDeskAdded.ok).toBe(true);
      const listedLocal = env.desk.listItems({ hidden: null, kind: 'local_video' });
      expect(listedLocal.ok).toBe(true);
      const localDeskItemId = listedLocal.items[0]!.id;

      const submitLocalSpy = vi
        .spyOn(env.service, 'submitLocalVideo')
        .mockImplementation(async (input) => {
          const created = env.tasks.createTask({
            kind: 'local_video',
            title: input.title ?? 'Local Lesson',
            source: 'local-video-split',
            sourceUrl: '',
            localPath: input.filePath,
            status: 'preparing',
            day: '2026-12-31',
            durationSeconds: 120,
            preview: {
              phase: 'awaiting_strategy',
              targetSeconds: 20,
              capturedSeconds: 20,
              sourceMode: 'local_video',
              sourceRef: input.filePath,
              frameCount: 4,
              transcriptReady: true,
              updatedAt: new Date().toISOString()
            }
          });
          writePreviewArtifacts(env.root, created.id, {
            sourceMode: 'local_video',
            targetSeconds: 20,
            capturedSeconds: 20,
            shortFull: false,
            transcriptText: 'opening transcript',
            transcriptSegments: [{ time: 0, text: 'opening transcript' }],
            frames: [0, 5, 10, 15].map((t, i) => ({
              timeSeconds: t,
              buffer: makePng(64, 48, [30 + i * 20, 90, 140])
            }))
          });
          return { ok: true, task: created };
        });

      const continueSpy = vi
        .spyOn(env.service, 'continuePreSample')
        .mockImplementation(async (taskId) => {
          const updated = env.tasks.updateTask({
            id: taskId,
            status: 'preparing',
            progressLabel: '正式拆分中',
            preview: null
          });
          return { ok: true, task: updated! };
        });

      const readyWebTask = env.tasks.createTask({
        kind: 'web_distill',
        title: 'Supplemental Target',
        source: 'web-auto-capture',
        sourceUrl: 'https://example.test/lesson/1',
        mediaKey: 'example:1',
        status: 'ready_for_agent',
        day: '2026-12-31',
        durationSeconds: 120,
        frameCount: 0
      });
      const oldWebTask = env.tasks.createTask({
        kind: 'web_distill',
        title: 'Expired Task',
        source: 'download_url',
        sourceUrl: 'https://example.test/lesson/old',
        status: 'failed',
        day: '2026-12-31'
      });
      env.db
        .prepare('UPDATE distill_tasks SET created_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 3 * 3_600_000).toISOString(), oldWebTask.id);
      const distilledTask = env.tasks.createTask({
        kind: 'web_distill',
        title: 'Distilled Task',
        source: 'download_url',
        sourceUrl: 'https://example.test/lesson/done',
        status: 'distilled',
        day: '2026-12-31'
      });
      const manualTask = env.tasks.createTask({
        kind: 'manual_notes',
        title: 'Manual Notes',
        source: 'manual',
        sourceUrl: '',
        status: 'ready_for_agent',
        day: '2026-12-31'
      });

      const playerController = createStudyPlayerController({
        openUrl: async () => undefined,
        execOp: async (cmd) => ({ ok: true, actualTime: cmd.op === 'seek-absolute' ? cmd.seconds : 12 }),
        captureVideoFrame: async () => ({
          ok: true,
          buffer: makePng(64, 48, [120, 80, 40]),
          mimeType: 'image/png',
          width: 64,
          height: 48,
          currentTime: 42,
          duration: 120,
          paused: true,
          readyState: 4,
          sourceKind: 'video-canvas',
          pageUrl: 'https://example.test/lesson/1',
          mediaIdentity: {
            mediaKey: 'example:1',
            title: 'Supplemental Target',
            pageUrl: 'https://example.test/lesson/1'
          }
        }),
        getActiveCapture: () => ({ active: false }),
        appendSupplementalFrame: async (input) => {
          const res = await env.service.appendSupplementalFrame({
            taskId: input.taskId,
            jpeg: input.jpeg,
            anchorSeconds: input.anchorSeconds,
            mediaIdentity: {
              mediaKey: input.mediaIdentity.mediaKey ?? undefined,
              title: input.mediaIdentity.title ?? undefined,
              pageUrl: input.mediaIdentity.pageUrl ?? undefined
            }
          });
          if (!res.ok || !res.cardId) {
            throw Object.assign(new Error(res.error || 'append failed'), {
              code: res.code,
              status: 409
            });
          }
          return {
            card_id: res.cardId,
            task_id: res.taskId ?? input.taskId,
            pack_id: res.packId ?? null,
            frame_count: res.frameCount
          };
        }
      });

      const ctx: VideoMcpContext = createVideoMcpContext({
        appVersion: '0.7.10',
        platform: process.platform,
        resourcesDir: env.root,
        getKernelHealth: () => null,
        getSettings: () => settings,
        isPluginActive: () => true,
        context: {
          probes: {
            ytDlp: () => ({ state: 'ready' }),
            ffmpeg: () => ({ state: 'ready' }),
            ffprobe: () => ({ state: 'ready' }),
            asr: () => ({
              state: 'configured',
              provider: 'local-whisper',
              effective_provider: 'local-whisper',
              mode: 'offline'
            })
          },
          taskStore: env.tasks as unknown as VideoMcpContext['taskStore'],
          service: env.service as unknown as VideoMcpContext['service'],
          foreground: null,
          desk: createVideoMcpDeskAdapter(env.desk),
          notesVault: env.vault,
          readPlayerStatus: () => ({
            player: {
              found: true,
              visible: true,
              url: 'https://example.test/lesson/1',
              title: 'Lesson 1',
              video_id: '1',
              media_key: 'example:1',
              paused: true,
              ended: false,
              current_time_s: 42,
              duration_s: 120,
              playback_rate: 1.5,
              output_muted: true,
              element_muted: false,
              stale: false
            },
            foreground: {
              kind: 'none',
              taskId: null,
              captureSessionId: null,
              generation: 0,
              phase: 'idle',
              acceptingFrames: false,
              acceptingAudio: false,
              stopReason: null,
              tailConfirmed: null,
              allowedActions: []
            }
          }),
          controlStudyPlayer: (body) => playerController.control(body),
          readPreviewPage: (taskId, opts) => readPreviewPage(env.root, taskId, opts),
          removeTask: async ({ taskId, deleteVideo }) => {
            const res = await removeVideoTask(
              {
                db: env.db,
                storeRoot: env.storeRoot,
                vaultRoot: () => env.vaultRoot,
                agentMutableWindowHours: () => settings.agent.mutableWindowHours
              },
              { taskId, actor: 'agent', deleteVideo }
            );
            if (!res.ok) {
              return {
                status: res.status,
                body: {
                  ok: false,
                  code: res.code,
                  error: res.error,
                  ...(res.mutable_until !== undefined ? { mutable_until: res.mutable_until } : {})
                }
              };
            }
            return { status: 200, body: res as unknown as Record<string, unknown> };
          },
          manageVault: (body) =>
            executeManageVault(vaultWorkspace, body, { getVaultRoot: () => env.vaultRoot })
        }
      });

      expect(isOwnedVideoMcpRoute('/api/player/control')).toBe(true);
      expect(isOwnedVideoMcpRoute('/api/tasks/abc/remove')).toBe(true);
      expect(isOwnedVideoMcpRoute('/api/notes/manage')).toBe(true);

      // 1. Backward-compatible /api/app/status vs ?include_player=true
      const baseStatus = await handleVideoMcpRoute(ctx, 'GET', '/api/app/status', null);
      expect(baseStatus?.status).toBe(200);
      expect(baseStatus?.body.player).toBeUndefined();
      expect(baseStatus?.body.permissions).toBeUndefined();

      const richStatus = await handleVideoMcpRoute(
        ctx,
        'GET',
        '/api/app/status',
        null,
        new URLSearchParams('include_player=true')
      );
      expect(richStatus?.status).toBe(200);
      expect((richStatus?.body.player as Record<string, unknown>).media_key).toBe('example:1');
      expect((richStatus?.body.permissions as Record<string, unknown>)).toEqual({
        agent_mutable_window_hours: 1,
        agent_vault_organize_enabled: false
      });

      // 2. start-video rejects local_video with external url, accepts valid desk_item_id + pre_sample
      const badLocal = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/tasks/start-video',
        Buffer.from(JSON.stringify({ mode: 'local_video', url: 'https://example.test/v.mp4' }))
      );
      expect(badLocal?.status).toBe(400);

      const startedLocal = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/tasks/start-video',
        Buffer.from(JSON.stringify({ mode: 'local_video', desk_item_id: localDeskItemId, pre_sample: true }))
      );
      expect(startedLocal?.status).toBe(202);
      expect(submitLocalSpy).toHaveBeenCalledTimes(1);
      const preSampleTaskId = String((startedLocal?.body.task as Record<string, unknown>).task_id);

      // 3. get_task with include_preview=true&offset=0&limit=2
      const taskStatus = await handleVideoMcpRoute(
        ctx,
        'GET',
        `/api/tasks/${preSampleTaskId}/status`,
        null,
        new URLSearchParams('include_preview=true&offset=0&limit=2')
      );
      expect(taskStatus?.status).toBe(200);
      const projected = taskStatus?.body.task as Record<string, unknown>;
      expect(projected.stage).toBe('awaiting_strategy');
      expect(projected.can_remove).toBe(true);
      expect(typeof projected.created_at).toBe('string');
      expect(typeof projected.mutable_until).toBe('string');
      const preview = taskStatus?.body.preview as Record<string, unknown>;
      expect(preview.total).toBe(4);
      expect(preview.next_offset).toBe(2);
      expect((preview.frames as unknown[]).length).toBe(2);
      expect(JSON.stringify(preview)).not.toContain(env.root);

      // 4. continue_capture works even with foreground: null
      const continued = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/tasks/control-video',
        Buffer.from(
          JSON.stringify({
            action: 'continue_capture',
            task_id: preSampleTaskId,
            strategy: { content_profile: 'slides', max_frames: 0 }
          })
        )
      );
      expect(continued?.status).toBe(200);
      expect(continueSpy).toHaveBeenCalledWith(preSampleTaskId, {
        contentProfile: 'slides',
        maxFrames: 0
      });

      // 5. control_study_player capture_frame + append_to_task_id
      const captured = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/player/control',
        Buffer.from(
          JSON.stringify({
            action: 'capture_frame',
            append_to_task_id: readyWebTask.id
          })
        )
      );
      expect(captured?.status).toBe(200);
      expect(captured?.body.mime_type).toBe('image/jpeg');
      expect((captured?.body.appended as Record<string, unknown>).task_id).toBe(readyWebTask.id);
      expect((captured?.body.appended as Record<string, unknown>).frame_count).toBe(1);

      // 6. remove_task policy checks
      const removeExpired = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${oldWebTask.id}/remove`,
        Buffer.from('{}')
      );
      expect(removeExpired?.status).toBe(403);
      expect(removeExpired?.body.code).toBe('AGENT_WINDOW_EXPIRED');

      const removeManual = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${manualTask.id}/remove`,
        Buffer.from('{}')
      );
      expect(removeManual?.status).toBe(409);
      expect(removeManual?.body.code).toBe('UNSUPPORTED_TASK_KIND');

      const removeDistilled = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${distilledTask.id}/remove`,
        Buffer.from('{}')
      );
      expect(removeDistilled?.status).toBe(409);
      expect(removeDistilled?.body.code).toBe('TASK_DISTILLED');

      const removeBusyPreparing = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${preSampleTaskId}/remove`,
        Buffer.from(JSON.stringify({ delete_video: false }))
      );
      expect(removeBusyPreparing?.status).toBe(409);
      expect(removeBusyPreparing?.body.code).toBe('TASK_BUSY');

      const removeFresh = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${readyWebTask.id}/remove`,
        Buffer.from(JSON.stringify({ delete_video: false }))
      );
      expect(removeFresh?.status).toBe(200);
      expect(removeFresh?.body.removed).toBe(true);

      // Idle awaiting_strategy pre-sample task is also directly removable (matches can_remove=true).
      const idlePreSample = env.tasks.createTask({
        kind: 'web_distill',
        title: 'Discardable PreSample',
        source: 'download_url',
        sourceUrl: 'https://example.test/lesson/discard',
        status: 'preparing',
        day: '2026-12-31',
        preview: {
          phase: 'awaiting_strategy',
          targetSeconds: 20,
          capturedSeconds: 20,
          sourceMode: 'download_url',
          frameCount: 4,
          transcriptReady: true,
          updatedAt: new Date().toISOString()
        }
      });
      const removeIdlePreSample = await handleVideoMcpRoute(
        ctx,
        'POST',
        `/api/tasks/${idlePreSample.id}/remove`,
        Buffer.from(JSON.stringify({ delete_video: false }))
      );
      expect(removeIdlePreSample?.status).toBe(200);
      expect(removeIdlePreSample?.body.removed).toBe(true);

      // 7. manage_vault disabled -> 403, enabled -> mkdir + move 200
      const deniedVault = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/notes/manage',
        Buffer.from(JSON.stringify({ action: 'mkdir', parent_rel_path: 'notes', name: 'TopicA' }))
      );
      expect(deniedVault?.status).toBe(403);
      expect(deniedVault?.body.code).toBe('AGENT_VAULT_ORGANIZE_DISABLED');

      settings.agent.vaultOrganizeEnabled = true;
      const mkdirRes = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/notes/manage',
        Buffer.from(JSON.stringify({ action: 'mkdir', parent_rel_path: 'notes', name: 'TopicA' }))
      );
      expect(mkdirRes?.body).toMatchObject({ ok: true, action: 'mkdir', rel_path: 'notes/TopicA' });
      expect(mkdirRes?.status).toBe(200);
      const sourceNote = path.join(env.vaultRoot, 'notes', 'intro.md');
      fs.writeFileSync(sourceNote, '# Intro\n');
      const moveRes = await handleVideoMcpRoute(
        ctx,
        'POST',
        '/api/notes/manage',
        Buffer.from(
          JSON.stringify({
            action: 'move',
            source_rel_path: 'notes/intro.md',
            target_parent_rel_path: 'notes/TopicA'
          })
        )
      );
      expect(moveRes?.status, JSON.stringify(moveRes?.body)).toBe(200);
      expect(moveRes?.body).toMatchObject({ ok: true, action: 'move' });
      expect(fs.existsSync(path.join(env.vaultRoot, 'notes', 'TopicA', 'intro.md'))).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});

describe('Astra R2 closure regressions (7 P1 + 3 P2)', () => {
  it('P1-02: blocks audio accumulation while quarantined and rejects cross-quarantine epoch packets', async () => {
    const blockedGate = deriveAudioGate({
      found: true,
      paused: false,
      ended: false,
      seeking: false,
      autoActive: true,
      captureAudio: true,
      mediaKey: 'douyin:1',
      taskMediaKey: 'douyin:1',
      quarantined: true
    });
    expect(blockedGate.allowAuto).toBe(false);
    expect(blockedGate.allowRing).toBe(false);

    const env = makeServiceEnv();
    try {
      const frameA = makePng(64, 48, [10, 80, 150]);
      const started = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://www.douyin.com/video/111222333',
          mediaKey: 'douyin:111222333',
          videoId: '111222333',
          title: 'Video A',
          captureAudio: true,
          asrMode: 'offline'
        },
        async () => ({
          png: frameA,
          anchorSeconds: 10,
          durationSeconds: 120,
          title: 'Video A',
          url: 'https://www.douyin.com/video/111222333',
          mediaKey: 'douyin:111222333',
          videoId: '111222333',
          mediaSrc: 'https://cdn.example.test/a.mp4',
          paused: false,
          ended: false,
          captureSource: 'video-canvas'
        })
      );
      expect(started.ok).toBe(true);
      const taskId = started.task!.id;
      const sid = env.service.getAutoCaptureState().captureSessionId!;
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(0);

      // Enter quarantine (A -> brief B with same URL/key) and then exit quarantine (B -> A).
      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:111222333',
        identityConflict: true,
        titleVerified: false
      });
      expect(env.service.getAutoCaptureState().audioQuarantined).toBe(true);
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(1);

      env.service.bindActiveSessionMedia({
        mediaKey: 'douyin:111222333',
        identityConflict: false,
        titleVerified: true
      });
      expect(env.service.getAutoCaptureState().audioQuarantined).toBe(false);
      expect(env.service.getAutoCaptureState().audioQuarantineEpoch).toBe(1);

      // Late packet accumulated in epoch 0 crossing quarantine must be rejected even after recovery.
      const staleEpochRes = await env.service.ingestAudioChunk({
        taskId,
        captureSessionId: sid,
        wav: new Uint8Array(makeWavBuffer(2)),
        durationSeconds: 2,
        videoStartSeconds: 10,
        videoEndSeconds: 12,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 1,
        courseUrl: 'https://www.douyin.com/video/111222333',
        mediaKey: 'douyin:111222333',
        quarantineEpoch: 0,
        splitReason: 'interval',
        final: false
      });
      expect(staleEpochRes.ok).toBe(false);

      // Fresh packet accumulated in epoch 1 is accepted.
      const freshEpochRes = await env.service.ingestAudioChunk({
        taskId,
        captureSessionId: sid,
        wav: new Uint8Array(makeWavBuffer(2)),
        durationSeconds: 2,
        videoStartSeconds: 12,
        videoEndSeconds: 14,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 2,
        courseUrl: 'https://www.douyin.com/video/111222333',
        mediaKey: 'douyin:111222333',
        quarantineEpoch: 1,
        splitReason: 'interval',
        final: false
      });
      expect(freshEpochRes.ok).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('P1-03: drops Tier-2 rect screenshot when same-URL/same-docGen media swaps during await', async () => {
    expect(
      detectRectCaptureMediaDrift(
        {
          found: true,
          url: 'https://www.douyin.com/jingxuan',
          mediaKey: 'douyin:1',
          videoId: '1',
          mediaSrc: 'https://cdn.example.test/a.mp4',
          generation: 2
        },
        {
          found: true,
          url: 'https://www.douyin.com/jingxuan',
          mediaKey: 'douyin:2',
          videoId: '2',
          mediaSrc: 'https://cdn.example.test/b.mp4',
          generation: 2
        }
      )
    ).toBe('post_video_id_changed');
    expect(detectRectCaptureMediaDrift({ found: true, url: 'https://x.test/1' }, null)).toBe(
      'post_probe_missing'
    );

    let swapped = false;
    let capturedFramesReturned = 0;
    let reprobeCount = 0;
    const urlA = 'https://www.douyin.com/video/111222333';
    const fakeWin: BgHiddenWindowHandle = {
      webContentsId: 77,
      setAudioMuted: () => undefined,
      loadURL: async () => undefined,
      getURL: () => urlA,
      getTitle: () => 'Lesson',
      getContentBounds: () => ({ width: 800, height: 600 }),
      getZoomFactor: () => 1,
      getDocumentGeneration: () => 1,
      isDestroyed: () => false,
      destroy: () => undefined,
      executeJavaScript: async <T = unknown>(script: string): Promise<T> => {
        if (script.includes('/* dataUrl contentRect */')) {
          return {
            found: true,
            ok: false,
            reason: 'tainted',
            currentTime: 5,
            duration: 120,
            paused: false,
            ended: false,
            videoWidth: 1280,
            videoHeight: 720,
            playbackRate: 1,
            readyState: 4,
            contentRect: { x: 0, y: 0, width: 640, height: 360 },
            media: {
              mediaKey: 'douyin:111222333',
              videoId: '111222333',
              src: 'https://cdn.example.test/a.mp4',
              pageUrl: urlA,
              stable: true,
              identityConflict: false
            }
          } as T;
        }
        if (script.includes('__sdBgPickVideo') && !script.includes('video.play')) {
          // BG_IDENTITY_CHECK_SCRIPT runs AFTER capturePageRect (same URL, same docGen=1!)
          if (swapped) reprobeCount += 1;
          return {
            found: true,
            hasPlayableVideo: true,
            readyState: 4,
            videoWidth: 1280,
            videoHeight: 720,
            currentTime: 5,
            duration: 120,
            paused: false,
            ended: false,
            playbackRate: 1,
            preservesPitch: true,
            mozPreservesPitch: true,
            webkitPreservesPitch: true,
            url: urlA,
            mediaKey: swapped ? 'douyin:999888777' : 'douyin:111222333',
            videoId: swapped ? '999888777' : '111222333',
            mediaSrc: swapped
              ? 'https://cdn.example.test/b.mp4'
              : 'https://cdn.example.test/a.mp4',
            mediaStable: true,
            identityConflict: false,
            rect: { x: 0, y: 0, width: 640, height: 360 }
          } as T;
        }
        if (script.includes('video.play')) {
          return { ok: true } as T;
        }
        if (script.includes('seeked')) {
          return { ok: true, currentTime: 0, seeked: true } as T;
        }
        return {
          found: true,
          hasPlayableVideo: true,
          readyState: 4,
          videoWidth: 1280,
          videoHeight: 720,
          currentTime: 5,
          duration: 120,
          paused: false,
          ended: false,
          playbackRate: 1,
          preservesPitch: true,
          mozPreservesPitch: true,
          webkitPreservesPitch: true,
          url: urlA,
          mediaSrc: 'https://cdn.example.test/a.mp4',
          mediaKey: 'douyin:111222333',
          mediaStable: true,
          videoId: '111222333',
          rect: { x: 0, y: 0, width: 640, height: 360 }
        } as T;
      },
      capturePageRect: async () => {
        // SPA swaps media A -> B during async capturePageRect without changing URL or docGen.
        swapped = true;
        return makePng(64, 48, [200, 40, 40]);
      }
    };

    const host = new BackgroundWebPrepareHost({
      createWindow: async () => fakeWin,
      recorder: {
        getWebContentsId: async () => 88,
        start: async () => ({ ok: true, trackLive: true }),
        stop: async () => null,
        setHandlers: () => undefined,
        dispose: async () => undefined
      },
      service: {
        startBackgroundWebSession: async (_input, captureFrame) => {
          const frame = await captureFrame();
          if (frame) capturedFramesReturned += 1;
          return { ok: false, error: 'stop-after-probe' };
        },
        ingestBackgroundAudioChunk: async () => ({ ok: true }),
        sealBackgroundWebSession: async () => ({ ok: true, task: null, needsOfflineAsr: false })
      },
      intentRegistry: {
        setIntent: () => undefined,
        getIntent: () => null,
        getActiveTargetWebContents: () => null,
        setActiveTargetWebContents: () => undefined
      },
      videoFrameProbeScript: '/* dataUrl contentRect */',
      getCaptureAudio: () => false,
      pollIntervalMs: 10
    });
    const runResult = await host.runItem(
      {
        id: 'bg-1',
        batchId: 'b1',
        deskItemId: 'd1',
        title: 'Lesson',
        sourceKind: 'web_video',
        platformKey: 'douyin',
        platformLabel: 'Douyin',
        sourceUrl: urlA,
        localPath: null,
        status: 'preparing',
        orderIndex: 0,
        taskId: null,
        reasonCode: null,
        reasonText: null,
        attempts: 0,
        nextRetryAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        rawSourceUrl: urlA
      },
      new AbortController().signal
    );
    expect(runResult).toBeTruthy();
    expect(swapped).toBe(true);
    expect(reprobeCount).toBeGreaterThanOrEqual(1);
    expect(capturedFramesReturned).toBe(0);
  });

  it('P1-05: drains pre-freeze queued tail chunk and persists full tail audio duration', async () => {
    const env = makeServiceEnv();
    try {
      const started = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://example.test/lesson/eof',
          mediaKey: 'example:eof',
          title: 'EOF Tail',
          captureAudio: true,
          asrMode: 'offline'
        },
        async () => null
      );
      expect(started.ok).toBe(true);
      const taskId = started.task!.id;
      const sid = env.service.getAutoCaptureState().captureSessionId!;

      expect(env.service.freezeSessionWrites(taskId, sid, { cutoffAnchorSeconds: 99 })).toBe(true);

      // Post-cutoff chunk (videoEnd=105 > 99+0.5) must be rejected.
      const overflowRes = await env.service.ingestAudioChunk({
        taskId,
        captureSessionId: sid,
        wav: new Uint8Array(makeWavBuffer(2)),
        durationSeconds: 2,
        videoStartSeconds: 103,
        videoEndSeconds: 105,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 1,
        courseUrl: 'https://example.test/lesson/eof',
        mediaKey: 'example:eof',
        splitReason: 'pause',
        final: false
      });
      expect(overflowRes.ok).toBe(false);

      // Pre-freeze queued pause tail within cutoff anchor MUST drain and persist full 2s duration.
      const drainedTail = await env.service.ingestAudioChunk({
        taskId,
        captureSessionId: sid,
        wav: new Uint8Array(makeWavBuffer(2.5)),
        durationSeconds: 2.5,
        videoStartSeconds: 96.5,
        videoEndSeconds: 99,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 2,
        courseUrl: 'https://example.test/lesson/eof',
        mediaKey: 'example:eof',
        splitReason: 'pause',
        final: false
      });
      expect(drainedTail.ok).toBe(true);
      expect(drainedTail.persisted).toBe(true);

      const finalAck = await env.service.ingestAudioChunk({
        taskId,
        captureSessionId: sid,
        wav: new Uint8Array(0),
        durationSeconds: 0,
        videoStartSeconds: 99,
        videoEndSeconds: 99,
        playbackRate: 1,
        sampleRate: 16_000,
        chunkSeq: 3,
        courseUrl: 'https://example.test/lesson/eof',
        mediaKey: 'example:eof',
        splitReason: 'stop',
        final: true
      });
      expect(finalAck.ok).toBe(true);
      const chunks = taskAudioChunkStoreOf(env.tasks)?.listAudioChunks(taskId) ?? [];
      expect(chunks.length).toBe(1);
      expect((chunks[0]!.endSec ?? 0) - (chunks[0]!.startSec ?? 0)).toBeCloseTo(2.5, 1);
      expect(env.service.getAutoCaptureState().audioSeconds ?? 0).toBeGreaterThanOrEqual(2.5);
    } finally {
      env.cleanup();
    }
  });

  it('P1-06: never issues bare ensure-paused after losing session ownership and drops in-flight frame after freeze', async () => {
    const webOps: Array<Record<string, unknown>> = [];
    let activeSession = true;
    const fakeService = {
      getAutoCaptureState: () =>
        activeSession
          ? {
              active: true,
              taskId: 't-a',
              captureSessionId: 's-a',
              sourceUrl: 'https://www.douyin.com/video/1',
              pageUrl: 'https://www.douyin.com/video/1',
              mediaKey: 'douyin:1',
              captureAudio: false
            }
          : { active: false, taskId: null },
      startWebDistill: async () => ({ ok: true }),
      stopWebDistill: async () => ({ ok: true, stoppedTaskId: 't-a' }),
      freezeSessionWrites: () => true
    };
    const controller = new ForegroundDistillController({
      getService: () => fakeService,
      getTaskStore: () => ({
        getTask: () => null
      }),
      isCourseViewVisible: () => true,
      ensureWorkbench: async () => ({ ok: true }),
      navigateCourse: async () => ({ ok: true }),
      getCurrentCourseUrl: () => 'https://www.douyin.com/video/1',
      probePlayback: async () => null,
      runWebOp: async (cmd) => {
        webOps.push(cmd as unknown as Record<string, unknown>);
        if (cmd.op === 'ensure-paused' && cmd.expectedMediaKey) {
          // Active session disappears during pause await on the same URL/navGen.
          activeSession = false;
          return { ok: false, code: 'MEDIA_MISMATCH' };
        }
        return { ok: true };
      },
      setOutputMuted: () => true,
      getOutputMuted: () => true,
      captureCourseFrame: async () => null,
      requestAudioFlush: async () => ({ ok: true }),
      waitForDrain: async () => ({ drained: true, timedOut: false, pendingChunks: 0 })
    });
    controller.registerExternalSession('t-a', {
      autoFinalizeOnEnded: true,
      autoRunOfflineAsr: false,
      startSeq: 1
    });
    controller.observePlayback({
      found: true,
      currentTime: 50,
      duration: 60,
      paused: false,
      ended: false,
      error: null,
      mediaKey: 'douyin:1'
    });
    controller.observePlayback({
      found: true,
      currentTime: 60,
      duration: 60,
      paused: true,
      ended: true,
      error: null,
      mediaKey: 'douyin:1'
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(webOps.filter((op) => op.op === 'ensure-paused')).toHaveLength(1);
    expect(webOps[0]!.expectedMediaKey).toBe('douyin:1');

    // In-flight captureFrame completing after freezeSessionWrites must NOT write a card.
    const env = makeServiceEnv();
    try {
      let resolveSecondFrame!: (f: CapturedCourseFrame) => void;
      let frameCall = 0;
      const started = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://example.test/freeze-frame',
          mediaKey: 'example:freeze',
          title: 'Freeze Test',
          detectionMode: 'interval',
          intervalSeconds: 1,
          captureAudio: false
        },
        async () => {
          frameCall += 1;
          if (frameCall === 1) {
            return {
              png: makePng(64, 48, [10, 20, 30]),
              anchorSeconds: 1,
              durationSeconds: 120,
              title: 'Freeze Test',
              url: 'https://example.test/freeze-frame',
              mediaKey: 'example:freeze',
              paused: false,
              ended: false,
              captureSource: 'video-canvas'
            };
          }
          return new Promise<CapturedCourseFrame>((resolve) => {
            resolveSecondFrame = resolve;
          });
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task!.id;
      const sid = env.service.getAutoCaptureState().captureSessionId!;
      const session = (env.service as unknown as { session: { timer: NodeJS.Timeout } }).session;
      clearTimeout(session.timer);
      await waitFor(() => env.store.listCardsByTaskId(taskId).length === 1);

      const tickPromise = (
        env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }
      ).captureTick(session, 1000);
      await waitFor(() => typeof resolveSecondFrame === 'function');
      env.service.freezeSessionWrites(taskId, sid);
      resolveSecondFrame({
        png: makePng(64, 48, [220, 20, 20]),
        anchorSeconds: 10,
        durationSeconds: 120,
        title: 'Freeze Test',
        url: 'https://example.test/freeze-frame',
        mediaKey: 'example:freeze',
        paused: false,
        ended: false,
        captureSource: 'video-canvas'
      });
      await tickPromise;
      expect(env.store.listCardsByTaskId(taskId)).toHaveLength(1);
    } finally {
      env.cleanup();
    }
  });

  it('P1-11: auto-discovers Whisper model, preserves URL path case in fingerprint, and snapshots fingerprint before async ASR failure', async () => {
    const modelDir = makeTempDir('studydesk-model-');
    const discoveredModel = path.join(modelDir, 'ggml-custom-test.gguf');
    const header = Buffer.alloc(64);
    header.write('GGUF', 0, 'latin1');
    header.writeUInt32LE(3, 4);
    header.writeBigUInt64LE(1n, 8);
    const fd = fs.openSync(discoveredModel, 'w');
    try {
      fs.writeSync(fd, header, 0, header.length, 0);
      const size = 16 * 1024 * 1024 + 4096;
      const tail = Buffer.alloc(4096, 1);
      fs.writeSync(fd, tail, 0, tail.length, size - tail.length);
    } finally {
      fs.closeSync(fd);
    }
    expect(resolveEffectiveWhisperModelPath({ env: {}, config: {}, modelDirs: [modelDir] })).toBe(
      discoveredModel
    );

    let liveBaseUrl = 'https://API.Example.test/CourseA/';
    let runCount = 0;
    const env = makeServiceEnv(
      {
        getAsrConfigFingerprint: (provider) => ({
          provider,
          normalizedBase: liveBaseUrl,
          model: 'whisper-1',
          language: 'zh'
        })
      },
      {
        name: 'openai-api',
        kind: 'openai-api',
        detail: 'openai-api · whisper-1',
        async transcribe() {
          runCount += 1;
          // Mutate live settings mid-flight before failing.
          liveBaseUrl = 'https://API.Example.test/coursea/';
          return { ok: false, error: 'timeout' };
        }
      }
    );
    try {
      const task = env.tasks.createTask({
        kind: 'web_distill',
        title: 'ASR Fingerprint',
        source: 'web-auto-capture',
        sourceUrl: 'https://example.test/asr',
        status: 'ready_for_agent',
        day: '2026-12-31',
        asrMode: 'offline',
        asrProvider: 'openai-api'
      });
      const audioRel = 'audio/2026-12-31/test-p111.wav';
      const audioAbs = path.join(env.storeRoot, audioRel);
      fs.mkdirSync(path.dirname(audioAbs), { recursive: true });
      fs.writeFileSync(audioAbs, makeWavBuffer(3));
      const chunkStore = taskAudioChunkStoreOf(env.tasks)!;
      const chunk = chunkStore.recordAudioChunk({
        taskId: task.id,
        chunkSeq: 1,
        audioRelPath: audioRel,
        startSec: 0,
        endSec: 3,
        durationSeconds: 3,
        playbackRate: 1,
        status: 'pending',
        asrProvider: 'openai-api'
      });
      await env.service.runOfflineAsr(task.id);
      expect(runCount).toBe(1);
      const savedAfterFail = chunkStore.getAudioChunk(chunk.id);
      const expectedStartFp = crypto
        .createHash('sha256')
        .update('openai-api\u0000https://api.example.test/CourseA\u0000whisper-1\u0000zh', 'utf8')
        .digest('hex')
        .slice(0, 24);
      const wrongLowerFp = crypto
        .createHash('sha256')
        .update('openai-api\u0000https://api.example.test/coursea\u0000whisper-1\u0000zh', 'utf8')
        .digest('hex')
        .slice(0, 24);
      expect(expectedStartFp).not.toBe(wrongLowerFp);
      // Even though liveBaseUrl mutated to /coursea mid-flight, failed checkpoint must not adopt /coursea.
      if (savedAfterFail?.asrPartsJson) {
        expect(savedAfterFail.asrPartsJson).toContain(expectedStartFp);
        expect(savedAfterFail.asrPartsJson).not.toContain(wrongLowerFp);
      }
    } finally {
      env.cleanup();
    }
  });

  it('P1-A: interval windowed extraction throws on final-window timeout and on unexpected empty window', async () => {
    const workDir = makeTempDir('studydesk-p1a-');
    let call = 0;
    commandMockState.handler = async (_cmd, args) => {
      call += 1;
      const outPattern = args[args.length - 1]!;
      const outDir = path.dirname(outPattern);
      if (call === 1) {
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'frame-0000.png'), makePng(16, 12));
        return { stdout: '', stderr: 'pts_time:0.000' };
      }
      throw new CommandError('timed out', 'timeout');
    };
    await expect(
      extractFrameRefsWithMeta('/fake/long.mp4', {
        frameMode: 'interval',
        intervalSeconds: 1,
        durationSeconds: 1100,
        workDir,
        maxFrames: 0
      })
    ).rejects.toThrow(/timed out|超时|失败/i);
    expect(call).toBe(3);

    // Unexpected empty final window (500s span) must also throw.
    const workDir2 = makeTempDir('studydesk-p1a-empty-');
    let call2 = 0;
    commandMockState.handler = async (_cmd, args) => {
      call2 += 1;
      const outDir = path.dirname(args[args.length - 1]!);
      fs.mkdirSync(outDir, { recursive: true });
      if (call2 === 1) {
        fs.writeFileSync(path.join(outDir, 'frame-0000.png'), makePng(16, 12));
        return { stdout: '', stderr: 'pts_time:0.000' };
      }
      return { stdout: '', stderr: '' };
    };
    await expect(
      extractFrameRefsWithMeta('/fake/long.mp4', {
        frameMode: 'interval',
        intervalSeconds: 1,
        durationSeconds: 1100,
        workDir: workDir2,
        maxFrames: 0
      })
    ).rejects.toThrow(/空窗口/);
  });

  it('P1-B: removeVideoTask refuses manual_notes with 409 and preserves task row and draft', async () => {
    const env = makeServiceEnv();
    try {
      const manual = env.tasks.createTask({
        kind: 'manual_notes',
        title: 'Quick Note',
        source: 'manual',
        sourceUrl: '',
        status: 'ready_for_agent',
        day: '2026-12-31'
      });
      const draftPath = path.join(env.storeRoot, 'drafts', `${manual.id}.json`);
      fs.mkdirSync(path.dirname(draftPath), { recursive: true });
      fs.writeFileSync(draftPath, '{"draft":true}');

      const res = await removeVideoTask(
        { db: env.db, storeRoot: env.storeRoot, agentMutableWindowHours: 1 },
        { taskId: manual.id, actor: 'agent', deleteVideo: false }
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(409);
        expect(res.code).toBe('UNSUPPORTED_TASK_KIND');
      }
      expect(env.tasks.getTask(manual.id)).not.toBeNull();
      expect(fs.existsSync(draftPath)).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it('P2-01: shared userSeekTracker prevents tail_rewind when poll saw seeking=true but frame capture missed it', async () => {
    const tracker = createSharedUserSeekTracker();
    const stopSpy = vi.fn();
    const env = makeServiceEnv({
      userSeekTracker: tracker,
      onConfirmedBoundary: stopSpy
    });
    try {
      const frames: CapturedCourseFrame[] = [
        {
          png: makePng(64, 48, [10, 40, 120]),
          anchorSeconds: 99,
          durationSeconds: 100,
          title: 'Seek Video',
          url: 'https://example.test/seek',
          mediaKey: 'example:seek',
          paused: false,
          ended: false,
          seeking: false,
          captureSource: 'video-canvas'
        },
        {
          png: makePng(64, 48, [20, 90, 160]),
          anchorSeconds: 20,
          durationSeconds: 100,
          title: 'Seek Video',
          url: 'https://example.test/seek',
          mediaKey: 'example:seek',
          paused: false,
          ended: false,
          seeking: false, // frame probe missed the brief seeking=true!
          captureSource: 'video-canvas'
        }
      ];
      let idx = 0;
      const started = await env.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'https://example.test/seek',
          mediaKey: 'example:seek',
          title: 'Seek Video',
          detectionMode: 'interval',
          intervalSeconds: 1,
          captureAudio: false
        },
        async () => frames[Math.min(idx++, frames.length - 1)]!
      );
      expect(started.ok).toBe(true);
      const taskId = started.task!.id;
      const session = (env.service as unknown as { session: { timer: NodeJS.Timeout } }).session;
      clearTimeout(session.timer);
      await waitFor(() => env.store.listCardsByTaskId(taskId).length === 1);

      // Poll observed seeking=true and settled at 20s BEFORE captureTick ran.
      const seq = tracker.markSeeking(20);
      expect(tracker.intentFor('poll').kind).toBe('user_seek');
      tracker.consume('poll', seq);
      // Frame consumer must STILL observe the user seek intent.
      await (
        env.service as unknown as { captureTick: (s: unknown, ms: number) => Promise<void> }
      ).captureTick(session, 1000);
      expect(stopSpy).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
    }
  });

  it('P2-08: Windows public workflow and build-info use HEAD^{tree} and unified build number 1', () => {
    const repo = makeTempDir('studydesk-git-');
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.7.10' }));
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    const treeShort = execFileSync('git', ['rev-parse', '--short=8', 'HEAD^{tree}'], {
      cwd: repo,
      encoding: 'utf8'
    }).trim();
    const info = computeBuildInfo({ repoRoot: repo, env: {}, channel: 'public' });
    expect(info.gitCommit).toBe(treeShort);
    expect(info.buildNumber).toBe(1);
    expect(info.buildId).toBe(`0.7.10+public.1.${treeShort}`);

    const workflow = fs.readFileSync(
      path.resolve(process.cwd(), '.github/workflows/build-windows.yml'),
      'utf8'
    );
    expect(validateWindowsReleaseWorkflow(workflow)).toEqual([]);
    expect(workflow).toContain("HEAD^{tree}");
    expect(workflow).toContain('STUDYDESK_BUILD_COMMIT=');
    expect(workflow).toContain('STUDYDESK_BUILD_NUMBER=');
  });

  it('P2-11: enforces cumulative raw read byte budget across 20 distinct paths even when content deduplicates', () => {
    const tinyPng = makePng(12, 12, [90, 140, 180]);
    const padded = Buffer.concat([tinyPng, Buffer.alloc(Math.max(0, 1024 - tinyPng.length))]);
    expect(padded.byteLength).toBe(1024);
    const md = Array.from({ length: 20 }, (_, i) => `![img${i}](assets/dup-${i}.png)`).join('\n');
    let readCalls = 0;
    expect(() =>
      prepareMarkdownExport({
        source: md,
        noteRelPath: 'notes/demo.md',
        outputFileStem: 'demo',
        maxTotalBytes: 1024,
        maxAssetCount: 1,
        resolveVaultImage: () => {
          readCalls += 1;
          return { bytes: Buffer.from(padded) };
        }
      })
    ).toThrow(/原始读取总大小超出上限/);
    expect(readCalls).toBe(2);
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/entities/notes/noteExportAssets.ts'),
      'utf8'
    );
    expect(src).not.toContain('rawVaultCache');
  });
});
