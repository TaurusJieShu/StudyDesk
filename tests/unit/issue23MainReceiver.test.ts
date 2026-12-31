import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { probeMediaBinary } from '../../src/plugins/video-distill/commands';
import { VideoDistillServiceImpl, probeYtDlp } from '../../src/plugins/video-distill/service';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { createVideoMcpContext, createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import { resolveMediaBinary } from '../../src/main/pathEnv';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  VIDEO_MCP_ROUTE_BODY_LIMIT,
  createReceiver,
  type ReceiverHandle
} from '../../src/main/receiver';
import {
  CAPABILITY_NAMES,
  buildVideoMcpStatus,
  isOwnedVideoMcpRoute,
  type DependencyProbeApi,
  type VideoMcpContext,
  type VideoMcpDeskApi
} from '../../src/main/videoMcpRoutes';
import type { AsrProvider, StudyDeskSettings } from '../../src/shared/settings';
import type { DistillTask, DistillTaskActionResult } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const TOKEN = 'issue23-secret-token';
const NOTE_REL = 'notes/数学/线性代数/第一讲 矩阵.md';
const PRIVATE_VIDEO_PATH = path.join(path.sep, 'Users', 'private', 'video.mp4');
let root = '';
let tasks: TaskStore | null = null;
let desk: StudyDeskHomeService | null = null;
let notesVault: NotesVault | null = null;
let receiver: ReceiverHandle | null = null;
let ctx: VideoMcpContext;
let calls: {
  start: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
  asr: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
};
let probes: {
  ytDlp: { state: 'ready' | 'missing' | 'error'; hint?: string };
  ffmpeg: { state: 'ready' | 'missing' | 'error'; hint?: string };
  ffprobe: { state: 'ready' | 'missing' | 'error'; hint?: string };
  asr: {
    state: 'configured' | 'unavailable';
    provider: AsrProvider | 'auto';
    effective_provider: AsrProvider | null;
    mode: 'realtime' | 'offline';
    hint?: string;
  };
};
let logger: ReturnType<typeof vi.fn>;
let deskChanged: ReturnType<typeof vi.fn>;

function makeSettings(): StudyDeskSettings {
  return {
    vaultDir: path.join(root, 'vault'),
    frameFeedbackEnabled: false,
    frameFeedbackMaxMb: 64,
    asr: {
      mode: 'realtime',
      provider: 'local-whisper',
      customTerms: [],
      openai: { enabled: false, baseUrl: '', apiKey: '', model: 'whisper-1' }
    },
    distill: {
      contentProfile: 'slides',
      contentUseAdvanced: false,
      defaultDetectionMode: 'scene',
      defaultSensitivity: 'medium',
      defaultIntervalSeconds: 10,
      captureAudio: true,
      autoFinalizeOnLessonSwitch: true,
      localVideoHostingMode: 'move'
    },
    llm: { enabled: false, baseUrl: '', apiKey: '', model: '' },
    embedding: { enabled: false, baseUrl: '', apiKey: '', model: '', dimensions: 8 },
    appearance: { brandLogo: 'owl', defaultSplitOrientation: 'horizontal' },
    plugins: { hiddenModules: [] },
    shortcuts: {}
  };
}

function fakeTask(overrides: Partial<DistillTask>): DistillTask {
  return {
    id: 'task_a',
    packId: 'pack_a',
    kind: 'web_distill',
    status: 'failed',
    title: '视频',
    subject: '',
    course: '',
    lesson: '',
    sourceUrl: 'https://example.test/watch?v=abc',
    localPath: PRIVATE_VIDEO_PATH,
    day: DAY,
    progress: 0,
    progressLabel: '',
    frameCount: 0,
    segmentCount: 0,
    durationSeconds: null,
    coverageNote: '',
    asrMode: 'realtime',
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    source: 'download_url',
    frameLimitReached: false,
    projectId: null,
    archivedAt: null,
    error: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides
  };
}

function writeNote(content: string | Buffer, relPath = NOTE_REL): void {
  const abs = path.join(root, 'vault', ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function addWebVideo(url: string, title = '网页视频'): string {
  void desk!.upsertItems({ items: [{ kind: 'web_video', title, sourceUrl: url }] });
  const found = desk!.listItems({ hidden: null });
  if (!found.ok) throw new Error(found.error);
  const parsed = new URL(url);
  const item = found.items.find(
    (entry) =>
      entry.kind === 'web_video' &&
      typeof entry.sourceUrl === 'string' &&
      entry.sourceUrl.includes(parsed.pathname)
  );
  if (!item) throw new Error(`desk item not found for ${url}`);
  return item.id;
}

async function request(
  route: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string | null;
    origin?: string;
    raw?: string;
  } = {}
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers['x-studydesk-token'] = token;
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined || options.raw !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${receiver!.url}${route}`, {
    method:
      options.method ?? (options.body === undefined && options.raw === undefined ? 'GET' : 'POST'),
    headers,
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {})
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue23-receiver-'));
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  notesVault = new NotesVault(vaultRoot);
  notesVault.init();
  const dbPath = path.join(root, 'studydesk.db');
  desk = new StudyDeskHomeService({
    dbPath,
    vaultRoot,
    backfillOnInit: false,
    fetcher: (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch
  });
  desk.init();
  tasks = new TaskStore(dbPath);
  tasks.init();
  probes = {
    ytDlp: { state: 'ready' },
    ffmpeg: { state: 'ready' },
    ffprobe: { state: 'ready' },
    asr: {
      state: 'configured',
      provider: 'local-whisper',
      effective_provider: 'local-whisper',
      mode: 'realtime'
    }
  };
  logger = vi.fn();
  deskChanged = vi.fn();
  calls = {
    start: vi.fn(async (input: Record<string, unknown>) => {
      const task = tasks!.createTask({
        id: 'task_started',
        kind: 'web_distill',
        status: 'preparing',
        title: String(input.title ?? '视频'),
        sourceUrl: String(input.url ?? ''),
        day: DAY,
        source: 'download_url',
        progressLabel: '调用 yt-dlp 下载视频（≤45s）',
        packId: 'pack_started'
      });
      return { ok: true, task } satisfies DistillTaskActionResult;
    }),
    retry: vi.fn(async (id: string) => {
      const task = tasks!.updateTask({
        id,
        status: 'queued',
        error: null,
        progressLabel: '排队下载视频（yt-dlp）'
      });
      return { ok: Boolean(task), task: task ?? undefined } satisfies DistillTaskActionResult;
    }),
    asr: vi.fn(async (id: string) => {
      const task = tasks!.updateTask({
        id,
        status: 'ready_for_agent',
        pendingAudioChunks: 0,
        failedAudioChunks: 0
      });
      return { ok: true, task: task ?? undefined } satisfies DistillTaskActionResult;
    }),
    cancel: vi.fn((id: string) => {
      const task = tasks!.updateTask({ id, status: 'cancelled', progressLabel: '已取消' });
      return { ok: Boolean(task), task: task ?? undefined } satisfies DistillTaskActionResult;
    })
  };
  const deskAdapter = createVideoMcpDeskAdapter(desk);
  const deskApi: VideoMcpDeskApi = deskAdapter as unknown as VideoMcpDeskApi;
  ctx = {
    appVersion: '0.7.10',
    platform: process.platform,
    probes: {
      ytDlp: () => probes.ytDlp,
      ffmpeg: () => probes.ffmpeg,
      ffprobe: () => probes.ffprobe,
      asr: () => probes.asr
    },
    plugins: {
      videoDistill: { version: '0.4.0', state: 'active' },
      transcriber: { version: '0.4.0', state: 'active' }
    },
    taskStore: tasks as never,
    service: {
      startWebDistill: calls.start as never,
      resumeDownloadTask: calls.retry as never,
      runOfflineAsr: calls.asr as never,
      cancelTask: calls.cancel as never,
      isRunningTask: () => false
    },
    desk: deskApi,
    notesVault,
    notes: { readNote: (input) => notesVault!.readNote(input) },
    settings: () => ({ distill: {}, asr: { mode: 'realtime', provider: 'local-whisper' } }),
    resolveCapabilities: () => [
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note',
      'control_video_distill',
      'get_task_coverage',
      'write_note',
      'mark_task_distilled',
      'vpm_pack'
    ],
    notifyDeskChanged: () => deskChanged(),
    logger
  };
  receiver = await createReceiver({
    token: TOKEN,
    port: 0,
    onCapture: () => ({ cardId: 'x', anchor: '0' }),
    notes: {
      readNote: (input) => notesVault!.readNote(input)
    } as never,
    desk: createVideoMcpDeskAdapter(desk!),
    videoMcp: ctx,
    logger
  });
});

afterEach(async () => {
  await receiver?.close();
  receiver = null;
  tasks?.close();
  tasks = null;
  desk?.close();
  desk = null;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Issue #23 main receiver routes', () => {
  it('lists only mounted capabilities and reflects plugin health in status', async () => {
    const makeContext = (overrides: {
      service?: boolean;
      desk?: boolean;
      active?: boolean;
      health?: string;
    }): VideoMcpContext =>
      createVideoMcpContext({
        appVersion: '0.7.10',
        platform: process.platform,
        resourcesDir: root,
        getKernelHealth: (id) =>
          id === 'video-distill'
            ? {
                id,
                version: '9.9.9',
                state: (overrides.health ?? 'active') as never,
                detail: '',
                lastError: null
              }
            : null,
        context: {
          probes: {
            ytDlp: () => ({ state: 'missing' }),
            ffmpeg: () => ({ state: 'ready' }),
            ffprobe: () => ({ state: 'ready' }),
            asr: () => ({
              state: 'configured',
              provider: 'local-whisper',
              effective_provider: 'local-whisper',
              mode: 'realtime'
            })
          },
          taskStore: tasks as never,
          service: overrides.service === false ? null : (ctx.service as never),
          desk: overrides.desk === false ? null : (ctx.desk as never),
          notesVault,
          notes: { readNote: (input) => notesVault!.readNote(input) },
          settings: () => ({ distill: {}, asr: { mode: 'realtime', provider: 'local-whisper' } })
        },
        getSettings: () => makeSettings(),
        hasVpmPack: true,
        isPluginActive: () => overrides.active !== false
      });
    const full = makeContext({});
    expect(full.resolveCapabilities()).toEqual(
      expect.arrayContaining([
        'start_video_distill',
        'get_task',
        'retry_task',
        'cancel_task',
        'read_note',
        'control_video_distill',
        'get_task_coverage',
        'write_note',
        'mark_task_distilled',
        'vpm_pack'
      ])
    );
    const noDesk = makeContext({ desk: false });
    expect(noDesk.resolveCapabilities()).not.toContain('start_video_distill');
    const noService = makeContext({ service: false });
    expect(noService.resolveCapabilities()).not.toContain('retry_task');
    expect(noService.resolveCapabilities()).toContain('get_task');
    const inactive = makeContext({ active: false });
    expect(inactive.resolveCapabilities()).toEqual(
      expect.arrayContaining(['get_task', 'read_note', 'write_note', 'mark_task_distilled'])
    );
    expect(inactive.resolveCapabilities()).not.toContain('cancel_task');
    expect(inactive.plugins.videoDistill.version).toBe('9.9.9');
    expect(makeContext({ health: 'failed' }).plugins.videoDistill.state).toBe('failed');
  });

  it('enforces token, origin and 64 KiB body limits on the new routes', async () => {
    expect((await request('/api/app/status', { token: null })).status).toBe(401);
    expect((await request('/api/app/status', { token: 'wrong' })).status).toBe(401);
    expect(
      (await request('/api/app/status', { origin: 'https://evil.example', token: TOKEN })).status
    ).toBe(403);
    const oversized = await request('/api/notes/read', {
      body: { rel_path: NOTE_REL, padding: 'x'.repeat(VIDEO_MCP_ROUTE_BODY_LIMIT) }
    });
    expect(oversized.status).toBe(413);
    expect(oversized.json.ok).toBe(false);
  });

  it('reports app/plugin/dependency status with ready/missing/error and platform hints', async () => {
    probes.ytDlp = { state: 'missing', hint: 'brew install yt-dlp' };
    probes.ffprobe = { state: 'error', hint: 'ffprobe 权限错误 /usr/local/private' };
    const response = await request('/api/app/status');
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      ok: true,
      app_version: '0.7.10',
      platform: process.platform,
      protocol: 'studydesk-receiver-v1',
      video_api: 1,
      plugins: {
        'video-distill': { version: '0.4.0', state: 'active' },
        transcriber: { version: '0.4.0', state: 'active' }
      },
      dependencies: {
        yt_dlp: { state: 'missing' },
        ffprobe: { state: 'error' },
        asr: { state: 'configured', network_checked: false }
      },
      can_start: false
    });
    expect(response.json.capabilities).toEqual(
      expect.arrayContaining(['start_video_distill', 'read_note'])
    );
    expect(JSON.stringify(response.json.blockers)).toContain('brew install yt-dlp');
    expect(JSON.stringify(response.json)).not.toContain('/usr/local/private');
  });

  it('rejects invalid start bodies, hidden/todo/local desk items and dependency gaps', async () => {
    expect((await request('/api/tasks/start-video', { body: {} })).status).toBe(400);
    expect(
      (
        await request('/api/tasks/start-video', {
          body: { url: 'https://a.test/x', desk_item_id: 'd' }
        })
      ).status
    ).toBe(400);
    expect(
      (await request('/api/tasks/start-video', { body: { url: 'https://a.test/x', extra: 1 } }))
        .status
    ).toBe(400);
    expect(
      (await request('/api/tasks/start-video', { body: { url: 'file:///tmp/x.mp4' } })).status
    ).toBe(400);
    expect(
      (await request('/api/tasks/start-video', { body: { url: 'https://b23.tv/abc' } })).status
    ).toBe(400);
    const hiddenId = addWebVideo('https://example.test/watch?v=hidden');
    void desk!.upsertItems({ items: [{ kind: 'todo', title: 'Todo 项' }] });
    const todoId = desk!.listItems({ kind: 'todo', hidden: null }).ok
      ? (desk!.listItems({ kind: 'todo', hidden: null }) as { items: Array<{ id: string }> })
          .items[0]?.id
      : undefined;
    desk!.updateItem({ id: hiddenId, hidden: true } as never);
    expect(
      (await request('/api/tasks/start-video', { body: { desk_item_id: hiddenId } })).status
    ).toBe(409);
    expect(
      (await request('/api/tasks/start-video', { body: { desk_item_id: todoId } })).json
    ).toMatchObject({ ok: false, code: 'UNSUPPORTED_TASK' });
    probes.ffmpeg = { state: 'missing' };
    const missing = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/watch?v=deps' }
    });
    expect(missing.status).toBe(422);
    expect(missing.json).toMatchObject({
      ok: false,
      code: 'DEPENDENCY_MISSING',
      missing: ['ffmpeg']
    });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('starts and binds a new source once, returns existing on replay, and hides write failure races', async () => {
    const first = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/watch?v=abc' }
    });
    expect(first.status).toBe(202);
    expect(first.json).toMatchObject({
      ok: true,
      outcome: 'started',
      note_rel_path: null,
      note_missing: false
    });
    expect(calls.start).toHaveBeenCalledTimes(1);
    expect(deskChanged).toHaveBeenCalled();
    const itemId = String(first.json.desk_item_id);
    const bound = await ctx.desk!.lookupItem!({ itemId });
    expect((bound.item as { task_id?: string | null } | null)?.task_id).toBe('task_started');

    const second = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/watch?v=abc' }
    });
    expect(second.status).toBe(200);
    expect(second.json.outcome).not.toBe('started');
    expect(calls.start).toHaveBeenCalledTimes(1);
  });

  it('repairs an empty desk binding on replay and reports a failed attachment', async () => {
    const url = 'https://example.test/watch?v=repair';
    const itemId = addWebVideo(url);
    const task = tasks!.createTask({ id: 'task_repair', packId: 'd'.repeat(32), kind: 'web_distill', status: 'preparing', title: '课', sourceUrl: url, day: DAY, source: 'download_url' });
    const attach = vi.spyOn(ctx.desk!, 'attachTaskToItem').mockReturnValueOnce({ ok: false, code: 'ATTACH_FAILED' });
    const first = await request('/api/tasks/start-video', { body: { desk_item_id: itemId } });
    expect(first.json.outcome).toBe('existing');
    expect(first.json.warnings).toEqual(expect.arrayContaining([expect.stringContaining('DESK_ATTACH_FAILED')]));
    const second = await request('/api/tasks/start-video', { body: { desk_item_id: itemId } });
    expect(second.json.outcome).toBe('existing');
    expect(attach).toHaveBeenCalledTimes(2);
    const item = (await ctx.desk!.lookupItem!({ itemId })).item as { task_id: string; pack_id: string };
    expect(item).toMatchObject({ task_id: task.id, pack_id: task.packId });
  });

  it('forwards UI distill/asr settings into a fresh startWebDistill download', async () => {
    const settings = makeSettings();
    settings.distill.contentProfile = 'slides';
    settings.distill.defaultDetectionMode = 'interval';
    settings.distill.defaultIntervalSeconds = 25;
    settings.distill.captureAudio = false;
    settings.asr.mode = 'offline';
    ctx.settings = () => ({
      vaultDir: settings.vaultDir,
      distill: settings.distill,
      asr: { mode: settings.asr.mode, provider: settings.asr.provider }
    });
    calls.start.mockImplementationOnce(async (input: Record<string, unknown>) => {
      const task = tasks!.createTask({
        id: 'task_settings',
        kind: 'web_distill',
        status: 'preparing',
        title: String(input.title ?? '视频'),
        sourceUrl: String(input.url ?? ''),
        day: DAY,
        source: 'download_url',
        asrMode: 'offline',
        captureAudio: false
      });
      return { ok: true, task } satisfies DistillTaskActionResult;
    });
    const response = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/watch?v=settings' }
    });
    expect(response.status).toBe(202);
    expect(calls.start).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'download_url',
        url: 'https://example.test/watch?v=settings',
        frameMode: 'interval',
        intervalSeconds: 25,
        captureAudio: false,
        asrMode: 'offline'
      })
    );
  });

  it('keeps query credentials out of the title and course sent to the download service', async () => {
    const response = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/video?token=DEMO_MARKER' }
    });
    expect(response.status).toBe(202);
    const input = calls.start.mock.calls[0][0] as Record<string, unknown>;
    expect(input.url).toContain('DEMO_MARKER');
    expect(JSON.stringify([input.title, input.course, input.lesson, response.json, logger.mock.calls])).not.toContain('DEMO_MARKER');
  });

  it('uses desk_item_id for existing/needs_mark/already_distilled and 409 ambiguity', async () => {
    const itemId = addWebVideo('https://example.test/watch?v=mark', '课');
    const ready = tasks!.createTask({
      id: 'task_ready',
      packId: 'pack_ready',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '课',
      sourceUrl: 'https://example.test/watch?v=mark',
      day: DAY,
      source: 'download_url'
    });
    desk!.attachTaskToItem(itemId, ready.id, ready.packId);
    writeNote(
      [
        '---',
        'studydesk: note',
        'distill_task_id: task_ready',
        'distill_pack_id: pack_ready',
        '---',
        '# 成稿',
        '正文'
      ].join('\n')
    );
    const needsMark = await request('/api/tasks/start-video', { body: { desk_item_id: itemId } });
    expect(needsMark.status).toBe(200);
    expect(needsMark.json).toMatchObject({ outcome: 'needs_mark', note_rel_path: NOTE_REL });

    tasks!.updateTask({ id: ready.id, status: 'distilled', progress: 100 });
    const already = await request('/api/tasks/start-video', { body: { desk_item_id: itemId } });
    expect(already.status).toBe(200);
    expect(already.json.outcome).toBe('already_distilled');

    fs.rmSync(path.join(root, 'vault', ...NOTE_REL.split('/')));
    const missingNote = await request('/api/tasks/start-video', { body: { desk_item_id: itemId } });
    expect(missingNote.status).toBe(200);
    expect(missingNote.json).toMatchObject({ outcome: 'already_distilled', note_missing: true });
  });

  it('get_task projects only the safe whitelist and rejects invalid/alias ids', async () => {
    const task = fakeTask({
      id: 'task_visible',
      progressLabel: '',
      error: `下载失败 ${PRIVATE_VIDEO_PATH} ${['sk', '1234567890'].join('-')} Bearer abcdef`
    });
    tasks!.createTask({
      id: task.id!,
      packId: task.packId,
      kind: 'web_distill',
      status: 'failed',
      title: task.title,
      sourceUrl: task.sourceUrl,
      day: DAY,
      source: 'download_url',
      error: task.error
    });
    const response = await request(`/api/tasks/${task.id}/status`);
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      ok: true,
      task: {
        task_id: 'task_visible',
        status: 'failed',
        stage: 'failed',
        progress_label: '',
        retry_mode: 'download',
        can_cancel: false,
        error: { code: 'DOWNLOAD_FAILED', message: '视频下载失败' }
      }
    });
    expect(JSON.stringify(response.json)).not.toContain('secret');
    const serialized = JSON.stringify(response.json);
    expect(serialized).not.toContain(PRIVATE_VIDEO_PATH);
    expect(serialized).not.toContain('sk-');
    expect((await request('/api/tasks/by-pack/pack_a/status')).status).toBe(404);
    expect((await request('/api/tasks/no-such/status')).status).toBe(404);
  });

  it('retries only empty same-id download failures and protects partial material', async () => {
    const task = tasks!.createTask({
      id: 'task_retry',
      packId: 'pack_retry',
      kind: 'web_distill',
      status: 'failed',
      title: 'R',
      sourceUrl: 'https://example.test/watch?v=retry',
      day: DAY,
      source: 'download_url'
    });
    const retried = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'download' } });
    expect(retried.status).toBe(202);
    expect(retried.json).toMatchObject({ outcome: 'accepted', mode: 'download' });
    expect(calls.retry).toHaveBeenCalledWith(task.id);
    expect(tasks!.getTask(task.id)!.packId).toBe('pack_retry');

    tasks!.updateTask({ id: task.id, status: 'failed', frameCount: 1 });
    const partial = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'download' } });
    expect(partial.status).toBe(409);
    expect(partial.json.code).toBe('PARTIAL_MATERIAL');
  });

  it('accepts ASR retry in the background and does not block the request', async () => {
    const task = tasks!.createTask({
      id: 'task_asr',
      packId: 'pack_asr',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'A',
      sourceUrl: 'https://example.test/watch?v=asr',
      day: DAY,
      source: 'download_url',
      pendingAudioChunks: 2
    });
    let release!: () => void;
    calls.asr.mockImplementationOnce(
      async (id: string) =>
        new Promise((resolve) => {
          release = () => {
            const live = tasks!.getTask(id)!;
            tasks!.updateTask({ id, status: 'ready_for_agent', pendingAudioChunks: 0 });
            resolve({ ok: true, task: tasks!.getTask(id)! ?? live });
          };
        })
    );
    const startedAt = Date.now();
    const response = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(response.status).toBe(202);
    expect(response.json).toMatchObject({ outcome: 'accepted', mode: 'asr' });
    expect(calls.asr).toHaveBeenCalledWith(task.id);
    release();
    await waitFor(() => tasks!.getTask(task.id)!.pendingAudioChunks === 0);
  });

  it('lands an async offline ASR rejection in a failed task and notifies the UI', async () => {
    const task = tasks!.createTask({
      id: 'task_asr_reject',
      packId: 'pack_asr_reject',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'AR',
      sourceUrl: 'https://example.test/watch?v=asr-reject',
      day: DAY,
      source: 'download_url',
      failedAudioChunks: 1
    });
    const taskChanged = vi.fn();
    ctx.onTasksChanged = taskChanged;
    calls.asr.mockImplementationOnce(async () => {
      throw new Error(`离线 ASR 崩溃：${PRIVATE_VIDEO_PATH}`);
    });
    const response = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } });
    expect(response.status).toBe(202);
    await waitFor(() => tasks!.getTask(task.id)?.status === 'failed');
    const live = tasks!.getTask(task.id)!;
    expect(live.error).toContain('离线转写异常');
    expect(live.error).not.toContain(PRIVATE_VIDEO_PATH);
    expect(taskChanged).toHaveBeenCalledWith(task.id);
    // A second retry after the rejection is still accepted (failed + pending).
    const again = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } });
    expect(again.status).toBe(202);
  });

  it('cancels idempotently and rejects unsupported/non-running tasks', async () => {
    ctx.service!.isRunningTask = (id: string) => id === 'task_cancel';
    const running = tasks!.createTask({
      id: 'task_cancel',
      kind: 'web_distill',
      status: 'preparing',
      title: 'C',
      sourceUrl: 'https://example.test/watch?v=cancel',
      day: DAY,
      source: 'download_url'
    });
    const first = await request(`/api/tasks/${running.id}/cancel`, { body: {} });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ outcome: 'cancelled', task: { status: 'cancelled' } });
    ctx.service!.isRunningTask = () => false;
    const second = await request(`/api/tasks/${running.id}/cancel`, { body: {} });
    expect(second.status).toBe(200);
    expect(second.json.outcome).toBe('already_cancelled');

    const local = tasks!.createTask({
      id: 'task_local',
      kind: 'local_video',
      status: 'preparing',
      title: 'L',
      day: DAY
    });
    expect((await request(`/api/tasks/${local.id}/cancel`, { body: {} })).json.code).toBe(
      'UNSUPPORTED_TASK'
    );

    // A queued task whose background runner has not registered an AbortController
    // yet is not advertised as cancellable and returns INVALID_STATE, not a 500.
    const queued = tasks!.createTask({
      id: 'task_queued_no_handle',
      kind: 'web_distill',
      status: 'queued',
      title: 'Q',
      sourceUrl: 'https://example.test/watch?v=queued',
      day: DAY,
      source: 'download_url'
    });
    const queuedStatus = await request(`/api/tasks/${queued.id}/status`);
    expect((queuedStatus.json.task as { can_cancel: boolean }).can_cancel).toBe(false);
    expect((await request(`/api/tasks/${queued.id}/cancel`, { body: {} })).status).toBe(409);
  });

  it('reads notes safely with 2 MiB/UTF-8/path traversal/symlink checks and code-point pagination', async () => {
    const text = '前😀中👩‍👩‍👧‍👦后\n'; // includes surrogate pairs + ZWJ sequence
    writeNote(text);
    const whole = await request('/api/notes/read', { body: { rel_path: NOTE_REL, limit: 4 } });
    expect(whole.status).toBe(200);
    const first = whole.json as {
      markdown: string;
      next_offset: number;
      truncated: boolean;
      bytes: number;
      sha256: string;
    };
    const second = await request('/api/notes/read', {
      body: { rel_path: NOTE_REL, offset: first.next_offset, limit: 4 }
    });
    const joined = first.markdown + String(second.json.markdown);
    expect(joined).toBe(Array.from(text).slice(0, 8).join(''));
    expect(Array.from(first.markdown)).toHaveLength(4);
    expect(first.truncated).toBe(true);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.bytes).toBe(Buffer.byteLength(text));
    const last = await request('/api/notes/read', {
      body: { rel_path: NOTE_REL, offset: Array.from(text).length }
    });
    expect(last.json).toMatchObject({ markdown: '', next_offset: null, truncated: false });

    for (const bad of [
      '../outside.md',
      'notes/.hidden/c/a.md',
      'notes/c/a/assets/x.md',
      '/notes/c/a.md',
      'C:/notes/c/a.md',
      'notes\\c\\a.md',
      'notes/c/a.txt',
      'notes/c/a.md '
    ]) {
      expect((await request('/api/notes/read', { body: { rel_path: bad } })).status).toBe(400);
    }

    fs.symlinkSync(
      path.join(root, 'vault', ...NOTE_REL.split('/')),
      path.join(root, 'vault', 'notes', '数学', '线性代数', 'link.md')
    );
    expect(
      (await request('/api/notes/read', { body: { rel_path: 'notes/数学/线性代数/link.md' } }))
        .status
    ).toBe(400);
    fs.rmSync(path.join(root, 'vault', 'notes', '数学', '线性代数', 'link.md'));

    writeNote('x'.repeat(2 * 1024 * 1024 + 1), 'notes/数学/线性代数/big.md');
    expect(
      (await request('/api/notes/read', { body: { rel_path: 'notes/数学/线性代数/big.md' } }))
        .status
    ).toBe(413);
    writeNote(Buffer.from([0xff, 0xfe, 0xfd]), 'notes/数学/线性代数/bad.md');
    expect(
      (await request('/api/notes/read', { body: { rel_path: 'notes/数学/线性代数/bad.md' } }))
        .status
    ).toBe(422);
    expect(JSON.stringify(whole.json)).toContain('前😀');
    expect(logger.mock.calls.some((call) => JSON.stringify(call).includes('前😀'))).toBe(false);

    // Frontmatter is returned verbatim, CRLF pagination never splits a
    // surrogate pair, and a tiny window composes back byte-for-byte.
    const withFrontmatter = [
      '---',
      'studydesk: note',
      'distill_task_id: task_front',
      '---',
      '# 标题 😀',
      '正文 emoji 👩‍👩‍👧‍👦'
    ].join('\r\n');
    writeNote(withFrontmatter, 'notes/数学/线性代数/分页.md');
    let offset: number | null = 0;
    let rebuilt = '';
    while (offset !== null) {
      const page = await request('/api/notes/read', {
        body: { rel_path: 'notes/数学/线性代数/分页.md', offset, limit: 1 }
      });
      expect(page.status).toBe(200);
      const body = page.json as { markdown: string; next_offset: number | null };
      for (const char of Array.from(body.markdown)) {
        expect(char.length === 1 || (char.length === 2 && char.codePointAt(0)! > 0xffff)).toBe(
          true
        );
      }
      rebuilt += body.markdown;
      offset = body.next_offset;
    }
    expect(rebuilt).toBe(withFrontmatter);
    const none = await request('/api/notes/read', {
      body: { rel_path: 'notes/数学/线性代数/不存在.md' }
    });
    expect(none.status).toBe(404);
    expect(none.json.code).toBe('NOTE_NOT_FOUND');
    expect(
      (
        await request('/api/notes/read', {
          body: { rel_path: NOTE_REL, offset: Array.from(text).length + 1 }
        })
      ).status
    ).toBe(400);
  });

  it('returns FEATURE_UNAVAILABLE instead of sanitizing a business 503 to internal_error', async () => {
    ctx.service = null;
    const response = await request('/api/tasks/start-video', {
      body: { url: 'https://example.test/watch?v=unavailable' }
    });
    expect(response.status).toBe(503);
    expect(response.json).toMatchObject({ ok: false, code: 'FEATURE_UNAVAILABLE' });
    // 5xx responses carry only the allow-listed code; error/hint text is fixed
    // and any task id is format-checked, so upstream text cannot leak.
    expect(response.json.hint).toBeUndefined();
  });

  it('projects ASR failures and redacts quoted paths with spaces in readable fields', async () => {
    const spacedPath = `${path.sep}Users${path.sep}private${path.sep}Application Support${path.sep}x.wav`;
    const task = tasks!.createTask({
      id: 'task_asr_failed',
      kind: 'web_distill',
      status: 'failed',
      title: 'A',
      sourceUrl: 'https://example.test/watch?v=asr-failed',
      day: DAY,
      source: 'download_url',
      progressLabel: `转写失败 "${spacedPath}"`,
      error: '离线转写失败 openai-api HTTP 429',
      hasAudio: true,
      pendingAudioChunks: 1,
      failedAudioChunks: 1
    });
    tasks!.recordAudioChunk({
      taskId: task.id,
      cardId: 'card_asr_failed',
      chunkIndex: 0,
      chunkSeq: 0,
      audioRelPath: 'audio/2026-12-30/failed.wav',
      startSec: 0,
      endSec: 5,
      playbackRate: 1,
      asrProvider: 'local-whisper',
      status: 'failed',
      segments: [],
      error: `ffmpeg exited with UNC \\\\fileserver\\share\\private dir\\chunk.wav and C:\\Users\\SecretName\\My Documents\\audio.wav`,
      source: 'local-video-split'
    });
    const response = await request(`/api/tasks/${task.id}/status`);
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      task: {
        status: 'failed',
        stage: 'failed',
        retry_mode: 'asr',
        failed_audio_chunks: 1,
        error: {
          code: 'ASR_FAILED',
          message: '音频转写失败，已保留素材，可重试离线转写'
        },
        progress_label: '转写失败 [本地路径]'
      }
    });
    expect(JSON.stringify(response.json)).not.toContain('Application Support');
    const projected = response.json.task as { progress_label: string; error: { message: string } };
    for (const field of [projected.progress_label, projected.error.message]) {
      expect(field).not.toContain('fileserver');
      expect(field).not.toContain('SecretName');
      expect(field).not.toContain('My Documents');
      expect(field).not.toContain('chunk.wav');
      expect(field).not.toContain('C:\\');
      expect(field).not.toContain('\\\\');
    }
    // Projection and retry acceptance share the same chunk-table predicate.
    const retried = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } });
    expect(retried.status).toBe(202);
    expect(retried.json.outcome).toBe('accepted');
  });

  it('serializes concurrent ASR retries after asynchronous preflight', async () => {
    const task = tasks!.createTask({
      id: 'task_asr_concurrent', kind: 'web_distill', status: 'failed', title: 'A',
      sourceUrl: 'https://example.test/watch?v=concurrent-asr', day: DAY,
      source: 'download_url', asrProvider: 'openai-api', pendingAudioChunks: 1
    });
    tasks!.recordAudioChunk({
      taskId: task.id, cardId: 'card_concurrent', chunkIndex: 0, chunkSeq: 0,
      audioRelPath: 'audio/chunk.wav', startSec: 0, endSec: 5, playbackRate: 1,
      asrProvider: 'openai-api', status: 'failed', segments: [], error: 'failed',
      source: 'local-video-split'
    });
    const observedProviders: unknown[] = [];
    ctx.probes.asr = async (provider) => { observedProviders.push(provider); await new Promise(resolve => setTimeout(resolve, 20)); return probes.asr; };
    let finish!: (value: DistillTaskActionResult) => void;
    calls.asr.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const [a, b] = await Promise.all([
      request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } }),
      request(`/api/tasks/${task.id}/retry`, { body: { mode: 'asr' } })
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 202]);
    expect([a.json.outcome, b.json.outcome].sort()).toEqual(['accepted', 'running']);
    expect(calls.asr).toHaveBeenCalledTimes(1);
    expect(observedProviders).toEqual(['openai-api', 'openai-api']);
    expect(tasks!.getTask(task.id)?.status).toBe('failed');
    finish({ ok: true, task: tasks!.getTask(task.id)! });
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('rejects non-public and container links and empty competing source keys', async () => {
    for (const url of ['http://localhost/a', 'http://127.0.0.1/a', 'http://[::1]/a', `http://${[192, 168, 1, 2].join('.')}/a`, 'file:///tmp/a', 'data:text/plain,a', 'https://www.youtube.com/playlist?list=PL123', 'https://www.youtube.com/channel/UC123']) {
      expect((await request('/api/tasks/start-video', { body: { url } })).status).toBe(400);
    }
    expect((await request('/api/tasks/start-video', { body: { url: 'https://example.test/a', desk_item_id: '' } })).status).toBe(400);
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('rejects source selection with unknown fields and raw JSON type confusion', async () => {
    const raw = await request('/api/tasks/start-video', { raw: '"x"' });
    expect(raw.status).toBe(400);
    expect((await request('/api/tasks/start-video', { raw: '{' })).status).toBe(400);
    expect((await request('/api/tasks/start-video', { body: { desk_item_id: 123 } })).status).toBe(
      400
    );
    expect(
      (await request('/api/notes/read', { body: { rel_path: NOTE_REL, limit: 0 } })).status
    ).toBe(400);
    expect(
      (await request('/api/notes/read', { body: { rel_path: NOTE_REL, offset: '1' } })).status
    ).toBe(400);
    expect(
      (await request('/api/notes/read', { body: { rel_path: NOTE_REL, limit: '3' } })).status
    ).toBe(400);
  });

  it('does not retry a download when coverage reveals uncounted material', async () => {
    const task = tasks!.createTask({
      id: 'task_hidden_material',
      kind: 'web_distill',
      status: 'failed',
      title: 'H',
      sourceUrl: 'https://example.test/watch?v=hidden-material',
      day: DAY,
      source: 'download_url'
    });
    ctx.hasMaterial = () => true;
    const response = await request(`/api/tasks/${task.id}/retry`, { body: { mode: 'download' } });
    expect(response.status).toBe(409);
    expect(response.json.code).toBe('PARTIAL_MATERIAL');
  });

  it('probes ffmpeg/ffprobe as ready/missing/error instead of swallowing failures', async () => {
    const ready = await probeMediaBinary('ffmpeg', {
      resolve: () => '/fake/bin/ffmpeg',
      run: async () => ({ stdout: 'ffmpeg version', stderr: '' })
    });
    expect(ready).toMatchObject({ state: 'ready', executable: '/fake/bin/ffmpeg' });
    const missing = await probeMediaBinary('ffprobe', { resolve: () => null });
    expect(missing.state).toBe('missing');
    const errored = await probeMediaBinary('ffprobe', {
      resolve: () => '/fake/bin/ffprobe',
      run: async () => {
        const { CommandError } = await import('../../src/plugins/video-distill/commands');
        throw new CommandError('ffprobe', 'timeout', '超过 3s 硬超时被终止');
      }
    });
    expect(errored.state).toBe('error');

    const previousPath = process.env.PATH;
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousLocalAppData = process.env.LOCALAPPDATA;
    process.env.PATH = '';
    const emptyHome = path.join(root, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.LOCALAPPDATA = emptyHome;
    try {
      expect((await probeMediaBinary('ffmpeg')).state).toBe('missing');
    } finally {
      process.env.PATH = previousPath;
      process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousLocalAppData;
    }

    // Real spawns: a local executable that exits non-zero is `error`, a path
    // that disappears before spawn is `missing`, and neither exposes stderr.
    const binDir = path.join(root, 'probe-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const failing = path.join(
      binDir,
      process.platform === 'win32' ? 'failing-ffprobe.cmd' : 'failing-ffprobe'
    );
    if (process.platform === 'win32') {
      fs.writeFileSync(
        failing,
        ['@echo off', 'echo stderr %PRIVATE_PROBE% 1>&2', 'exit /b 7'].join('\r\n')
      );
    } else {
      fs.writeFileSync(failing, `#!/bin/sh\necho 'stderr ${PRIVATE_VIDEO_PATH}' >&2\nexit 7\n`, {
        mode: 0o755
      });
    }
    const failedSpawn = await probeMediaBinary('ffprobe', { resolve: () => failing });
    expect(failedSpawn.state).toBe('error');
    expect(JSON.stringify(failedSpawn)).not.toContain(PRIVATE_VIDEO_PATH);
    const vanished = await probeMediaBinary('ffmpeg', {
      resolve: () => path.join(binDir, 'does-not-exist-ffmpeg')
    });
    expect(vanished.state).toBe('missing');
  });

  it('probes yt-dlp ready/missing/error and gives both macOS and Windows hints', async () => {
    const { CommandError } = await import('../../src/plugins/video-distill/commands');
    expect(
      (await probeYtDlp({ fresh: true, run: async () => ({ stdout: '2026.1', stderr: '' }) })).state
    ).toBe('ready');
    expect(
      (
        await probeYtDlp({
          fresh: true,
          run: async () => {
            throw new CommandError('yt-dlp', 'timeout', '超过 3s 硬超时被终止');
          }
        })
      ).state
    ).toBe('error');
    expect(
      (
        await probeYtDlp({
          fresh: true,
          run: async () => {
            throw new CommandError('yt-dlp', 'not_found', '未找到 yt-dlp');
          }
        })
      ).state
    ).toBe('missing');
    expect(
      (
        await probeYtDlp({
          fresh: true,
          run: async () => {
            throw new CommandError(
              'yt-dlp',
              'failed',
              `权限不足 ${PRIVATE_VIDEO_PATH} ${['sk', 'abcdefghijkl'].join('-')}`
            );
          }
        })
      ).state
    ).toBe('error');
    const sanitized = await probeYtDlp({
      fresh: true,
      run: async () => {
        throw new CommandError(
          'yt-dlp',
          'failed',
          `权限不足 ${PRIVATE_VIDEO_PATH} ${['sk', 'abcdefghijkl'].join('-')}`
        );
      }
    });
    expect(JSON.stringify(sanitized)).not.toContain(PRIVATE_VIDEO_PATH);
    expect(JSON.stringify(sanitized)).not.toContain('sk-abcdefghijkl');

    const missingProbes = (): DependencyProbeApi => ({
      ytDlp: () => ({ state: 'missing' }),
      ffmpeg: () => ({ state: 'missing' }),
      ffprobe: () => ({ state: 'missing' }),
      asr: () => ({
        state: 'configured',
        provider: 'local-whisper',
        effective_provider: 'local-whisper',
        mode: 'realtime'
      })
    });
    const darwin = await buildVideoMcpStatus({
      appVersion: '0.7.10',
      platform: 'darwin',
      probes: missingProbes(),
      plugins: { videoDistill: null, transcriber: null },
      capabilities: [...CAPABILITY_NAMES]
    });
    const win32 = await buildVideoMcpStatus({
      appVersion: '0.7.10',
      platform: 'win32',
      probes: missingProbes(),
      plugins: { videoDistill: null, transcriber: null },
      capabilities: [...CAPABILITY_NAMES]
    });
    const lookup = (status: typeof darwin, component: string) =>
      status.blockers.find((blocker) => blocker.component === component)?.hint ?? '';
    expect(lookup(darwin, 'yt_dlp')).toContain('brew install yt-dlp');
    expect(lookup(darwin, 'ffmpeg')).toContain('brew install ffmpeg');
    expect(lookup(darwin, 'ffprobe')).toContain('brew install ffmpeg');
    expect(lookup(win32, 'yt_dlp')).toContain('winget install yt-dlp.yt-dlp');
    expect(lookup(win32, 'ffmpeg')).toContain('winget install Gyan.FFmpeg');
    expect(lookup(win32, 'ffprobe')).toContain('winget install Gyan.FFmpeg');
  });

  it('returns existing with retry_mode, and reports ambiguity and note conflicts', async () => {
    const url = 'https://example.test/watch?v=ambiguous';
    const firstTask = tasks!.createTask({
      id: 'task_amb_a',
      kind: 'web_distill',
      status: 'failed',
      title: 'A',
      sourceUrl: url,
      day: DAY,
      source: 'download_url'
    });
    const existing = await request('/api/tasks/start-video', { body: { url } });
    expect(existing.status).toBe(200);
    expect(existing.json).toMatchObject({ outcome: 'existing', retry_mode: 'download' });
    expect(calls.start).not.toHaveBeenCalled();
    tasks!.createTask({
      id: 'task_amb_b',
      kind: 'web_distill',
      status: 'cancelled',
      title: 'B',
      sourceUrl: url,
      day: DAY,
      source: 'download_url'
    });
    const ambiguous = await request('/api/tasks/start-video', { body: { url } });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.json.code).toBe('TASK_AMBIGUOUS');
    expect(ambiguous.json.candidate_task_ids).toEqual(
      expect.arrayContaining([firstTask.id, 'task_amb_b'])
    );

    const conflictUrl = 'https://example.test/watch?v=note-conflict';
    tasks!.createTask({
      id: 'task_conflict',
      packId: 'pack_conflict',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'C',
      sourceUrl: conflictUrl,
      day: DAY,
      source: 'download_url'
    });
    const frontmatter = [
      '---',
      'studydesk: note',
      'distill_task_id: task_conflict',
      'distill_pack_id: pack_conflict',
      '---',
      '# 重复稿'
    ].join('\n');
    writeNote(frontmatter, 'notes/数学/线性代数/冲突一.md');
    writeNote(frontmatter, 'notes/数学/线性代数/冲突二.md');
    const conflict = await request('/api/tasks/start-video', { body: { url: conflictUrl } });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe('NOTE_CONFLICT');
  });

  it('serves get_task by exact id without scanning the task list or Vault', async () => {
    tasks!.createTask({
      id: 'task_exact',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'Exact',
      sourceUrl: 'https://example.test/watch?v=exact',
      day: DAY,
      source: 'download_url'
    });
    const listSpy = vi.spyOn(tasks!, 'listTasks').mockImplementation(() => {
      throw new Error('get_task must not enumerate tasks');
    });
    const savedVault = ctx.notesVault;
    const savedNotes = ctx.notes;
    ctx.notesVault = null;
    ctx.notes = null;
    try {
      const response = await request('/api/tasks/task_exact/status');
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({
        ok: true,
        task: { task_id: 'task_exact', status: 'ready_for_agent', stage: 'ready' }
      });
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      ctx.notesVault = savedVault;
      ctx.notes = savedNotes;
    }
  });

  it('does not let wrong-method task/status paths reach the legacy pack-alias handler', async () => {
    tasks!.createTask({
      id: 'task_method',
      packId: 'pack_method',
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: 'M',
      sourceUrl: 'https://example.test/watch?v=method',
      day: DAY,
      source: 'download_url'
    });
    expect(isOwnedVideoMcpRoute('/api/tasks/task_method/status')).toBe(true);
    expect(isOwnedVideoMcpRoute('/api/tasks/task_method/retry')).toBe(true);
    expect(isOwnedVideoMcpRoute('/api/tasks/task_method')).toBe(false);
    const response = await request('/api/tasks/task_method/retry', { method: 'GET' });
    expect(response.status).toBe(404);
    expect(response.json.code).toBe('FEATURE_ROUTE_UNAVAILABLE');
    expect(response.json.task).toBeUndefined();
  });

  it('blocks a deleted-task URL when a persisted distilled credential remains', async () => {
    const url = 'https://example.test/watch?v=persisted-credential';
    const recorded = desk!.recordDistilledCredential({
      taskId: 'task_deleted',
      packId: 'pack_deleted',
      kind: 'web_video',
      sourceUrl: url,
      title: '已删除的成品',
      distilled: true
    });
    expect(recorded.ok).toBe(true);
    const response = await request('/api/tasks/start-video', { body: { url } });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      ok: true,
      outcome: 'already_distilled',
      note_missing: true
    });
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('returns already_distilled and existing without running dependency probes', async () => {
    const url = 'https://example.test/watch?v=lost-deps';
    let probesRun = 0;
    ctx.probes = {
      ytDlp: () => {
        probesRun += 1;
        return { state: 'missing' };
      },
      ffmpeg: () => {
        probesRun += 1;
        return { state: 'missing' };
      },
      ffprobe: () => {
        probesRun += 1;
        return { state: 'missing' };
      },
      asr: () => {
        probesRun += 1;
        return {
          state: 'unavailable',
          provider: 'local-whisper',
          effective_provider: null,
          mode: 'realtime'
        };
      }
    };
    const done = tasks!.createTask({
      id: 'task_done_lost_deps',
      packId: 'pack_done_lost_deps',
      kind: 'web_distill',
      status: 'distilled',
      title: 'D',
      sourceUrl: url,
      day: DAY,
      source: 'download_url'
    });
    writeNote(
      [
        '---',
        'studydesk: note',
        'distill_task_id: task_done_lost_deps',
        'distill_pack_id: pack_done_lost_deps',
        '---',
        '# 成稿'
      ].join('\n'),
      'notes/数学/线性代数/无依赖成稿.md'
    );
    const already = await request('/api/tasks/start-video', { body: { url } });
    expect(already.status).toBe(200);
    expect(already.json).toMatchObject({
      outcome: 'already_distilled',
      note_rel_path: 'notes/数学/线性代数/无依赖成稿.md'
    });
    expect(probesRun).toBe(0);
    fs.rmSync(path.join(root, 'vault', ...'notes/数学/线性代数/无依赖成稿.md'.split('/')));
    tasks!.updateTask({ id: done.id, status: 'failed', error: '下载失败' });
    const existing = await request('/api/tasks/start-video', { body: { url } });
    expect(existing.status).toBe(200);
    expect(existing.json).toMatchObject({ outcome: 'existing', retry_mode: 'download' });
    expect(probesRun).toBe(0);
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('never restores a hidden same-source desk item by URL or by rebinding', async () => {
    const url = 'https://example.test/watch?v=restore-hidden';
    const itemId = addWebVideo(url, '用户原来的标题');
    desk!.updateItem({ id: itemId, hidden: true } as never);
    const beforeItem = desk!.lookupStartItem({ itemId });
    const beforeTaskIds = tasks!.listTasks().map((task) => task.id);

    const byUrl = await request('/api/tasks/start-video', { body: { url } });
    expect(byUrl.status).toBe(409);
    expect(byUrl.json).toMatchObject({ ok: false, code: 'ITEM_HIDDEN' });
    expect(calls.start).not.toHaveBeenCalled();

    // Concurrent URL + desk_item_id attempts must also stay hidden with no new tasks.
    const [urlAgain, byId] = await Promise.all([
      request('/api/tasks/start-video', { body: { url: `${url}&utm_source=test` } }),
      request('/api/tasks/start-video', { body: { desk_item_id: itemId } })
    ]);
    expect(urlAgain.status).toBe(409);
    expect(byId.status).toBe(409);
    expect(byId.json.code).toBe('ITEM_HIDDEN');
    expect(calls.start).not.toHaveBeenCalled();
    expect(tasks!.listTasks().map((task) => task.id)).toEqual(beforeTaskIds);

    const afterItem = desk!.lookupStartItem({ itemId });
    expect(afterItem.ok && afterItem.item).toMatchObject({
      hidden: true,
      title: '用户原来的标题',
      taskId: beforeItem.ok && beforeItem.item ? beforeItem.item.taskId : null
    });
    expect(
      desk!.listItems({ hidden: false }).ok &&
        desk!.listItems({ hidden: false }).items.some((item) => item.id === itemId)
    ).toBe(false);
  });

  it('refuses an existing task rebind for a hidden item and returns 409 ITEM_HIDDEN', async () => {
    const url = 'https://example.test/watch?v=hidden-existing';
    const itemId = addWebVideo(url, 'Hidden custom title');
    const running = tasks!.createTask({
      id: 'task_hidden_existing',
      kind: 'web_distill',
      status: 'queued',
      title: 'Hidden existing',
      sourceUrl: url,
      day: DAY,
      source: 'download_url'
    });
    desk!.updateItem({ id: itemId, hidden: true } as never);
    const response = await request('/api/tasks/start-video', { body: { url } });
    expect(response.status).toBe(409);
    expect(response.json).toMatchObject({ ok: false, code: 'ITEM_HIDDEN' });
    const lookup = desk!.lookupStartItem({ itemId });
    expect(lookup.ok && lookup.item).toMatchObject({
      hidden: true,
      title: 'Hidden custom title',
      taskId: null
    });
    expect(tasks!.listTasks()).toHaveLength(1);
    expect(calls.start).not.toHaveBeenCalled();
  });

  it('keeps a download task terminal when its temp dir cannot be created', async () => {
    const service = new VideoDistillServiceImpl({});
    const brokenRoot = path.join(root, 'tempdir-permission');
    fs.mkdirSync(path.join(brokenRoot, 'store'), { recursive: true });
    fs.writeFileSync(path.join(brokenRoot, 'store', 'downloads'), 'not a directory');
    const downloadTask = tasks!.createTask({
      id: 'task_tempdir',
      kind: 'web_distill',
      status: 'preparing',
      title: 'T',
      sourceUrl: 'https://example.test/watch?v=tempdir',
      day: DAY,
      source: 'download_url'
    });
    const ctx = {
      userDataDir: brokenRoot,
      tasks: tasks as never,
      events: { emit: vi.fn() },
      getDay: () => DAY,
      store: { listAllWithMeta: () => [] },
      vaultRoot: path.join(root, 'vault'),
      annotations: {},
      transcriber: {
        name: 'stub',
        detail: '',
        transcribe: async () => ({ ok: false, error: 'x' })
      },
      routes: {},
      getReceiverUrl: () => 'http://127.0.0.1:0',
      log: () => undefined,
      safeRun: async (_id: string, _label: string, fn: () => Promise<unknown>) => fn()
    };
    service.setContext(ctx as never);
    const run = (
      service as unknown as {
        runDownloadAndSplit: (
          task: DistillTask,
          url: string,
          options: Record<string, unknown>
        ) => Promise<void>;
      }
    ).runDownloadAndSplit(downloadTask, downloadTask.sourceUrl, {
      day: DAY,
      title: 'T',
      explicitTitle: true,
      subject: '',
      course: '',
      lesson: '',
      intervalSeconds: 10,
      frameMode: 'scene',
      asrMode: 'realtime',
      asrProvider: 'local-whisper',
      captureAudio: true,
      signal: new AbortController().signal
    });
    void run.catch(() => undefined);
    await waitFor(() => tasks!.getTask(downloadTask.id)?.status === 'failed');
    expect(tasks!.getTask(downloadTask.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('下载目录')
    });
    const status = await request(`/api/tasks/${downloadTask.id}/status`);
    expect(status.json).toMatchObject({
      task: {
        status: 'failed',
        error: {
          code: 'DOWNLOAD_MEDIA_FAILED',
          message: '视频下载的临时目录或本地磁盘写入失败'
        }
      }
    });
  });

  it('starts a real download_url run, binds the desk item, reports existing afterwards and cancels it', async () => {
    const fixtureRoot = path.join(root, 'service-fixture');
    const fixtureVault = path.join(fixtureRoot, 'vault');
    fs.mkdirSync(fixtureVault, { recursive: true });
    const store = new StudyStore(path.join(fixtureRoot, 'store'));
    store.init();
    const fixtureTasks = new TaskStore(store.dbPath);
    fixtureTasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const events = new EventBus();
    const ffmpegDir = path.join(root, 'ffmpeg outside path');
    fs.mkdirSync(ffmpegDir, { recursive: true });
    const ffmpegBin = path.join(ffmpegDir, 'ffmpeg');
    fs.writeFileSync(ffmpegBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const actualFfmpeg = resolveMediaBinary('ffmpeg');
    const service = new VideoDistillServiceImpl({ ffmpegBin, getDefaultCaptureAudio: () => true });
    const slowYtDlp = path.join(root, 'bin', 'yt-dlp');
    fs.mkdirSync(path.dirname(slowYtDlp), { recursive: true });
    fs.writeFileSync(
      slowYtDlp,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then exit 0; fi',
        'printf "%s\\n" "$@" > "$STUDYDESK_TEST_YTDLP_ARGS.tmp" && mv "$STUDYDESK_TEST_YTDLP_ARGS.tmp" "$STUDYDESK_TEST_YTDLP_ARGS"',
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
        '  shift',
        'done',
        'dir=$(dirname "$out")',
        'printf x > "$dir/video.mp4.part"',
        'sleep 3',
        'printf "download ok"'
      ].join('\n'),
      { mode: 0o755 }
    );
    const savedPath = process.env.PATH ?? '';
    const savedArgsPath = process.env.STUDYDESK_TEST_YTDLP_ARGS;
    const savedFfmpeg = process.env.STUDYDESK_FFMPEG_PATH;
    const savedRealFfmpeg = process.env.STUDYDESK_TEST_REAL_FFMPEG;
    const savedFfmpegLog = process.env.STUDYDESK_TEST_FFMPEG_LOG;
    const savedVideo = process.env.STUDYDESK_TEST_VIDEO;
    const transcribe = vi.fn(async () => ({ ok: true, segments: [], engine: 'stub', detail: 'stub' }));
    const argsPath = path.join(root, 'yt-dlp-args.txt');
    process.env.STUDYDESK_TEST_YTDLP_ARGS = argsPath;
    process.env.PATH = `${path.dirname(slowYtDlp)}${path.delimiter}${savedPath}`;
    service.setContext({
      userDataDir: fixtureRoot,
      vaultRoot: fixtureVault,
      store,
      tasks: fixtureTasks,
      annotations,
      transcriber: {
        name: 'stub',
        detail: 'stub',
        transcribe
      },
      events,
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => 'http://127.0.0.1:0',
      log: () => undefined,
      safeRun: async (_id: string, _label: string, fn: () => Promise<unknown>) => fn()
    } as never);
    const fixtureDesk = new StudyDeskHomeService({
      dbPath: store.dbPath,
      vaultRoot: fixtureVault,
      backfillOnInit: false,
      fetcher: (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch
    });
    fixtureDesk.init();
    const fixtureDeskAdapter = createVideoMcpDeskAdapter(fixtureDesk);
    const fixtureCtx = {
      ...ctx,
      taskStore: fixtureTasks as never,
      service: service as never,
      desk: fixtureDeskAdapter as unknown as VideoMcpDeskApi,
      notesVault: null,
      notes: null,
      probes: {
        ytDlp: () => ({ state: 'ready' }) as const,
        ffmpeg: () => ({ state: 'ready' }) as const,
        ffprobe: () => ({ state: 'ready' }) as const,
        asr: () => probes.asr
      },
      settings: () => ({
        distill: { defaultIntervalSeconds: 10, defaultDetectionMode: 'scene', captureAudio: false },
        asr: { mode: 'realtime', provider: 'local-whisper' }
      })
    } as VideoMcpContext;
    const fixtureReceiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => ({ cardId: 'x', anchor: '0' }),
      notes: { readNote: (input) => notesVault!.readNote(input) } as never,
      desk: fixtureDeskAdapter,
      videoMcp: fixtureCtx,
      logger: () => undefined
    });
    const direct = async (
      route: string,
      options: { method?: string; body?: unknown } = {}
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
      const headers: Record<string, string> = { 'x-studydesk-token': TOKEN };
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(`${fixtureReceiver.url}${route}`, {
        method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
      });
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
    try {
      const [started, concurrent] = await Promise.all([
        direct('/api/tasks/start-video', { body: { url: 'https://example.test/watch?v=real-run' } }),
        direct('/api/tasks/start-video', { body: { url: 'https://example.test/watch?v=real-run&t=12' } })
      ]);
      expect(started.status).toBe(202);
      expect(concurrent.status).toBe(200);
      expect(concurrent.json.outcome).toBe('existing');
      expect(started.json).toMatchObject({ outcome: 'started', note_rel_path: null });
      const taskId = (started.json.task as { task_id: string }).task_id;
      expect(fixtureTasks.getTask(taskId)).toMatchObject({ source: 'download_url', captureAudio: false });
      await waitFor(
        () =>
          fs.existsSync(argsPath) &&
          fs.readFileSync(argsPath, 'utf8').includes('--ffmpeg-location')
      );
      const downloadArgs = fs.readFileSync(argsPath, 'utf8').trim().split('\n');
      expect(downloadArgs[downloadArgs.indexOf('--ffmpeg-location') + 1]).toBe(ffmpegDir);
      const itemId = String(started.json.desk_item_id);
      await waitFor(() => {
        const lookup = fixtureDeskAdapter.lookupItem({ itemId }) as {
          ok: boolean;
          item: { task_id?: string } | null;
        };
        return lookup.ok && lookup.item?.task_id === taskId;
      });
      const status = await direct(`/api/tasks/${taskId}/status`);
      expect(status.json).toMatchObject({ task: { task_id: taskId, status: 'preparing' } });
      expect(Object.keys(status.json.task as Record<string, unknown>).sort()).toEqual(
        [
          'asr_mode',
          'asr_provider',
          'audio_recorded_seconds',
          'can_cancel',
          'can_remove',
          'coverage_note',
          'created_at',
          'duration_seconds',
          'error',
          'failed_audio_chunks',
          'frame_count',
          'frame_limit_reached',
          'kind',
          'mutable_until',
          'pack_id',
          'pending_audio_chunks',
          'progress',
          'progress_label',
          'retry_mode',
          'sampling',
          'segment_count',
          'stage',
          'status',
          'task_id',
          'updated_at'
        ].sort()
      );
      const serialized = JSON.stringify(status.json);
      expect(serialized).not.toContain(fixtureRoot);
      expect(serialized).not.toContain('localPath');
      expect(serialized).not.toContain('aiDraftPath');
      const replay = await direct('/api/tasks/start-video', {
        body: { url: 'https://example.test/watch?v=real-run' }
      });
      expect(replay.status).toBe(200);
      expect(replay.json).toMatchObject({ outcome: 'existing' });
      const cancelled = await direct(`/api/tasks/${taskId}/cancel`, { body: {} });
      expect(cancelled.status).toBe(200);
      expect(cancelled.json).toMatchObject({
        outcome: 'cancelled',
        task: { task_id: taskId, status: 'cancelled' }
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(fixtureTasks.getTask(taskId)?.status).toBe('cancelled');
      const again = await direct(`/api/tasks/${taskId}/cancel`, { body: {} });
      expect(again.json.outcome).toBe('already_cancelled');
      for (const [firstUrl, secondUrl] of [
        ['https://example.test/watch?v=tracking', 'https://example.test/watch?v=tracking&utm_source=demo'],
        ['https://www.bilibili.com/video/BV1xx411c7mD?p=2', 'https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=demo&p=2']
      ]) {
        const pair = await Promise.all([
          direct('/api/tasks/start-video', { body: { url: firstUrl } }),
          direct('/api/tasks/start-video', { body: { url: secondUrl } })
        ]);
        expect(pair.map(result => result.status).sort()).toEqual([200, 202]);
        expect(pair.map(result => result.json.outcome).sort()).toEqual(['existing', 'started']);
        const created = pair.find(result => result.status === 202)!;
        const createdId = (created.json.task as { task_id: string }).task_id;
        expect((await direct(`/api/tasks/${createdId}/cancel`, { body: {} })).status).toBe(200);
      }
      if (!actualFfmpeg) throw new Error('ffmpeg is required for the offline retry integration');
      const ffmpegLog = path.join(root, 'ffmpeg-calls.txt');
      fs.writeFileSync(ffmpegBin, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$STUDYDESK_TEST_FFMPEG_LOG"\nexec "$STUDYDESK_TEST_REAL_FFMPEG" "$@"\n', { mode: 0o755 });
      fs.writeFileSync(slowYtDlp, '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nwhile [ "$#" -gt 0 ]; do\n if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi\n shift\ndone\n[ -n "$out" ] || exit 1\ncp "$STUDYDESK_TEST_VIDEO" "$(dirname "$out")/video.mp4"\n', { mode: 0o755 });
      process.env.STUDYDESK_FFMPEG_PATH = ffmpegBin;
      process.env.STUDYDESK_TEST_REAL_FFMPEG = actualFfmpeg;
      process.env.STUDYDESK_TEST_FFMPEG_LOG = ffmpegLog;
      process.env.STUDYDESK_TEST_VIDEO = path.resolve('tests/fixtures/course-fixture.mp4');
      fixtureCtx.settings = () => ({ distill: { captureAudio: true }, asr: { mode: 'realtime', provider: 'openai-api' } });
      for (const initialStatus of ['failed', 'cancelled'] as const) {
        const seeded = fixtureTasks.createTask({
          id: `task_retry_${initialStatus}`, packId: initialStatus === 'failed' ? 'a'.repeat(32) : 'b'.repeat(32),
          kind: 'web_distill', status: initialStatus, title: '离线测试',
          sourceUrl: `https://example.test/watch?v=retry-${initialStatus}`, day: DAY,
          source: 'download_url', contentProfile: 'slides', captureAudio: false,
          asrMode: 'realtime', asrProvider: 'openai-api'
        });
        const result = await direct(`/api/tasks/${seeded.id}/retry`, { body: { mode: 'download' } });
        expect(result.status).toBe(202);
        await waitFor(() => ['ready_for_agent', 'failed'].includes(fixtureTasks.getTask(seeded.id)?.status ?? ''), 12000);
        const retried = fixtureTasks.getTask(seeded.id)!;
        expect(retried.status, retried.error ?? '').toBe('ready_for_agent');
        expect(retried).toMatchObject({ id: seeded.id, packId: seeded.packId, captureAudio: false });
      }
      expect(transcribe).not.toHaveBeenCalled();
      expect(fs.readFileSync(ffmpegLog, 'utf8').split('\n')).not.toContain('-vn');
      const asrTask = fixtureTasks.createTask({
        id: 'task_real_asr_race', packId: 'c'.repeat(32), kind: 'web_distill',
        status: 'ready_for_agent', title: '离线重试', sourceUrl: 'https://example.test/v?race=asr',
        day: DAY, source: 'download_url', asrMode: 'offline', asrProvider: 'openai-api',
        hasAudio: true, failedAudioChunks: 1
      });
      const cardId = '20261230-120000-race';
      const audioRel = store.writeAudio(DAY, cardId, fs.readFileSync('tests/fixtures/vault-sample/audio/2026-12-24/20261224-224421-092f.wav'), 'wav');
      store.saveCard({
        id: cardId, day: DAY, created: '2026-12-30T12:00:00+08:00', source: 'extension',
        track: 'distill', course: '离线重试', courseUrl: asrTask.sourceUrl, anchorSeconds: 0,
        audio: audioRel, taskId: asrTask.id, transcript: [], note: '', width: 32, height: 18,
        png: fs.readFileSync('tests/fixtures/vault-sample/assets/2026-12-24/20261224-224421-092f.png')
      });
      fixtureTasks.recordAudioChunk({
        taskId: asrTask.id, cardId, chunkIndex: 0, chunkSeq: 0, audioRelPath: audioRel,
        startSec: 0, endSec: 5, playbackRate: 1, asrProvider: 'openai-api',
        status: 'failed', segments: [], error: 'synthetic error', source: 'local-video-split'
      });
      let finishAsr!: (value: { ok: boolean; segments: never[]; engine: string; detail: string }) => void;
      transcribe.mockImplementationOnce(() => new Promise(resolve => { finishAsr = resolve; }));
      fixtureCtx.probes.asr = async () => { await new Promise(resolve => setTimeout(resolve, 20)); return probes.asr; };
      const retries = await Promise.all([
        direct(`/api/tasks/${asrTask.id}/retry`, { body: { mode: 'asr' } }),
        direct(`/api/tasks/${asrTask.id}/retry`, { body: { mode: 'asr' } })
      ]);
      expect(retries.map(result => result.status).sort()).toEqual([200, 202]);
      await waitFor(() => transcribe.mock.calls.length === 1);
      expect(fixtureTasks.getTask(asrTask.id)?.status).not.toBe('failed');
      finishAsr({ ok: true, segments: [], engine: 'stub', detail: 'stub' });
      await waitFor(() => fixtureTasks.listAudioChunks(asrTask.id)[0]?.status === 'ok');
      expect(transcribe).toHaveBeenCalledTimes(1);
    } finally {
      process.env.PATH = savedPath;
      if (savedArgsPath === undefined) delete process.env.STUDYDESK_TEST_YTDLP_ARGS;
      else process.env.STUDYDESK_TEST_YTDLP_ARGS = savedArgsPath;
      for (const [name, value] of Object.entries({ STUDYDESK_FFMPEG_PATH: savedFfmpeg, STUDYDESK_TEST_REAL_FFMPEG: savedRealFfmpeg, STUDYDESK_TEST_FFMPEG_LOG: savedFfmpegLog, STUDYDESK_TEST_VIDEO: savedVideo })) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      await fixtureReceiver.close();
      fixtureTasks.close();
      fixtureDesk.close();
      store.close();
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 40_000);
});
