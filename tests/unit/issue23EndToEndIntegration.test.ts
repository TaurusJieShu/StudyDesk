import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { createReceiver, type ReceiverHandle } from '../../src/main/receiver';
import { createVideoMcpContext, createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import { CAPABILITY_NAMES, type VideoMcpContext } from '../../src/main/videoMcpRoutes';
import type { DistillTaskActionResult } from '../../src/shared/tasks';
import { McpStdioClient, type McpToolResult } from '../e2e/mcpClient';

const DAY = '2026-12-30';
const TOKEN = '{{SECRET_issue23_e2e_token}}';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MCP_SERVER = path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs');
const MCP_LAUNCHER = path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
const PRIVATE_PATH = path.join(path.sep, 'Users', 'private', 'lecture.mp4');
const NOTE_REL = 'notes/数学/线性代数/矩阵与变换.md';

let root = '';
let vaultRoot = '';
let dbPath = '';
let store: StudyStore | null = null;
let receiver: ReceiverHandle | null = null;
let tasks: TaskStore | null = null;
let desk: StudyDeskHomeService | null = null;
let notesVault: NotesVault | null = null;
let notes: ReturnType<typeof createNotesApi>;
let ctx: VideoMcpContext;
let mcp: McpStdioClient | null = null;
let startCalls = 0;
let downloaded = false;
let ytDlpState: 'ready' | 'missing' = 'ready';
const runningTaskIds = new Set<string>();

function makeSettings() {
  return {
    vaultDir: vaultRoot,
    frameFeedbackEnabled: false,
    frameFeedbackMaxMb: 64,
    asr: {
      mode: 'realtime' as const,
      provider: 'local-whisper' as const,
      customTerms: [],
      openai: { enabled: false, baseUrl: '', apiKey: '', model: 'whisper-1' }
    },
    distill: {
      contentProfile: 'slides' as const,
      contentUseAdvanced: false,
      defaultDetectionMode: 'scene' as const,
      defaultSensitivity: 'medium' as const,
      defaultIntervalSeconds: 10,
      captureAudio: true,
      autoFinalizeOnLessonSwitch: true,
      localVideoHostingMode: 'move' as const
    },
    llm: { enabled: false, baseUrl: '', apiKey: '', model: '' },
    embedding: { enabled: false, baseUrl: '', apiKey: '', model: '', dimensions: 8 },
    appearance: { brandLogo: 'owl' as const, defaultSplitOrientation: 'horizontal' as const },
    plugins: { hiddenModules: [] },
    shortcuts: {}
  };
}

function fakeStart(input: { url?: string; title?: string }): DistillTaskActionResult {
  startCalls += 1;
  downloaded = true;
  const task = tasks!.createTask({
    id: `task_start_${startCalls}`,
    packId: `${'b'.repeat(31)}${startCalls}`,
    kind: 'web_distill',
    status: 'preparing',
    title: String(input.title ?? '视频'),
    sourceUrl: String(input.url ?? ''),
    day: DAY,
    source: 'download_url',
    progressLabel: '调用 yt-dlp 下载视频（≤45s）'
  });
  return { ok: true, task };
}

function toolJson<T = Record<string, unknown>>(result: McpToolResult): T {
  if (result.isError) {
    throw new Error(`MCP tool error: ${JSON.stringify(result.structuredContent)}`);
  }
  return (result.structuredContent ?? JSON.parse(result.content[0]?.text ?? '{}')) as T;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

function writeNoteFile(relPath: string, content: string | Buffer): string {
  const abs = path.join(vaultRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

async function startMcp(): Promise<McpStdioClient> {
  return new McpStdioClient(MCP_SERVER, {
    STUDYDESK_API_URL: receiver!.url,
    STUDYDESK_TOKEN: TOKEN,
    STUDYDESK_USER_DATA: root
  });
}

async function rawRequest(
  route: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${receiver!.url}${route}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: {
      'x-studydesk-token': TOKEN,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

async function startReceiver(options: { withVpm?: boolean; withKbRoute?: boolean } = {}) {
  const base = {
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    onCapture: () => ({ cardId: 'x', anchor: '0' }),
    notes: notes as never,
    notesVault,
    desk: createVideoMcpDeskAdapter(desk!) as never,
    tasks: tasks as never,
    videoMcp: ctx,
    ...(options.withVpm
      ? {
          vpm: {
            async rpc(method: string) {
              if (method === 'list_packs') return { packs: [] };
              return { ok: true, method };
            },
            getPackFrameBinary() {
              return {
                buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
                mimeType: 'image/jpeg',
                width: 1,
                height: 1
              };
            },
            artifactFile() {
              return {
                buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
                mimeType: 'image/jpeg',
                filename: 'x.jpg'
              };
            },
            exportZip() {
              return { buffer: Buffer.alloc(0), filename: 'x.zip' };
            },
            transcriptText() {
              return '';
            },
            async createReviewBundle() {
              return { ok: true };
            }
          }
        }
      : {}),
    ...(options.withKbRoute
      ? {
          routes: {
            list: () => [
              {
                pluginId: 'kb-test',
                handler: async (
                  req: {
                    method?: string;
                    on: (event: string, cb: (chunk?: Buffer) => void) => void;
                  },
                  res: {
                    writeHead: (status: number, headers: object) => void;
                    end: (text: string) => void;
                  },
                  url: URL
                ) => {
                  if (url.pathname !== '/api/kb/search') return false;
                  await new Promise<void>((resolve) => {
                    req.on('data', () => undefined);
                    req.on('end', () => resolve());
                  });
                  const text = JSON.stringify({ ok: true, mode: 'keyword', hits: [], total: 0 });
                  res.writeHead(200, {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(text)
                  });
                  res.end(text);
                  return true;
                }
              }
            ]
          }
        }
      : {})
  };
  const handle = await createReceiver(base as never);
  if (options.withVpm || options.withKbRoute) {
    const health = await fetch(`${handle.url}/api/health`, {
      signal: AbortSignal.timeout(2_000)
    });
    expect(health.status).toBe(200);
  }
  return handle;
}

async function runMcpCliAsync(
  args: string[],
  env: Record<string, string | undefined>
): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_LAUNCHER, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP CLI timeout: ${output.slice(-2000)}`));
    }, 55_000);
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
  });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'issue23-e2e-'));
  vaultRoot = path.join(root, 'vault');
  dbPath = path.join(root, 'store', 'studydesk.db');
  fs.mkdirSync(vaultRoot, { recursive: true });
  notesVault = new NotesVault(vaultRoot);
  notesVault.init();
  desk = new StudyDeskHomeService({
    dbPath,
    vaultRoot,
    backfillOnInit: false,
    fetcher: (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch
  });
  desk.init();
  store = new StudyStore(path.join(root, 'store'));
  store.init();
  tasks = new TaskStore(dbPath);
  tasks.init();
  notes = createNotesApi({
    store,
    vaultRoot,
    defaultDay: () => DAY,
    exportRoot: path.join(root, 'exports'),
    apiBase: () => receiver?.url ?? 'http://127.0.0.1:1',
    getTask: (id) => tasks!.getTask(id)
  });
  startCalls = 0;
  downloaded = false;
  ytDlpState = 'ready';
  runningTaskIds.clear();

  const deskApi = createVideoMcpDeskAdapter(desk);
  ctx = createVideoMcpContext({
    appVersion: '0.7.11',
    platform: process.platform,
    resourcesDir: root,
    getKernelHealth: (id) => ({
      id,
      name: id,
      version: '0.4.0',
      description: '',
      state: 'active',
      optional: false,
      error: null,
      capabilities: [],
      updatedAt: '2026-12-30T00:00:00.000Z'
    }),
    context: {
      probes: {
        ytDlp: () => ({
          state: ytDlpState,
          ...(ytDlpState === 'missing' ? { hint: 'brew install yt-dlp' } : {})
        }),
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
      service: {
        startWebDistill: async (input) => fakeStart(input),
        resumeDownloadTask: async (taskId) => {
          const task = tasks!.updateTask({ id: taskId, status: 'queued', error: null });
          return { ok: Boolean(task), task: task ?? undefined };
        },
        isRunningTask: (taskId) => runningTaskIds.has(taskId),
        runOfflineAsr: async (taskId) => {
          await new Promise((resolve) => setTimeout(resolve, 80));
          const task = tasks!.updateTask({
            id: taskId,
            status: 'ready_for_agent',
            pendingAudioChunks: 0
          });
          return { ok: Boolean(task), task: task ?? undefined };
        },
        cancelTask: (taskId) => {
          const task = tasks!.updateTask({ id: taskId, status: 'cancelled' });
          return { ok: true, task: task ?? undefined };
        }
      } as never,
      desk: deskApi,
      notesVault,
      notes,
      settings: () =>
        ({
          vaultDir: vaultRoot,
          distill: {},
          asr: { mode: 'realtime', provider: 'local-whisper' }
        }) as never,
      hasMaterial: () => downloaded
    },
    getSettings: () => makeSettings() as never,
    hasVpmPack: true,
    isPluginActive: () => true
  });
  receiver = await startReceiver();
  mcp = await startMcp();
});

afterEach(async () => {
  mcp?.close();
  mcp = null;
  await receiver?.close();
  receiver = null;
  tasks?.close();
  tasks = null;
  desk?.close();
  desk = null;
  store?.close();
  store = null;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Issue #23 real Receiver + real stdio MCP 6-tool integration', () => {
  it('get_app_status reports the complete backend contract and tools/list switches 53↔55 live', async () => {
    const client = mcp!;
    const init = await client.requestResult<{
      serverInfo: { name: string; version: string };
      capabilities: { tools: object; resources: object };
    }>('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'issue23-e2e', version: '1.0.0' }
    });
    expect(init.serverInfo).toMatchObject({ name: 'studydesk-notes', version: '0.7.11' });
    expect(init.capabilities).toHaveProperty('tools');
    expect(init.capabilities).toHaveProperty('resources');

    const status = toolJson<Record<string, unknown>>(await client.callTool('get_app_status'));
    expect(status).toMatchObject({
      ok: true,
      protocol: 'studydesk-receiver-v1',
      video_api: 1,
      compatible: true,
      missing_capabilities: []
    });
    expect(status.capabilities).toEqual(expect.arrayContaining([...CAPABILITY_NAMES]));
    expect(status).toMatchObject({
      mcp_version: '0.7.11',
      version_match: true
    });
    expect(status.dependencies).toMatchObject({
      yt_dlp: { state: 'ready' },
      ffmpeg: { state: 'ready' },
      ffprobe: { state: 'ready' },
      asr: {
        state: 'configured',
        provider: 'local-whisper',
        effective_provider: 'local-whisper',
        mode: 'realtime'
      }
    });

    const initial = await client.requestResult<{ tools: Array<{ name: string }> }>(
      'tools/list',
      {}
    );
    expect(initial.tools).toHaveLength(56);
    expect(initial.tools.map((tool) => tool.name)).not.toContain('mark_frame_feedback');
    fs.writeFileSync(path.join(root, 'config.yaml'), 'frameFeedbackEnabled: true\n', 'utf8');
    const enabled = await client.requestResult<{ tools: Array<{ name: string }> }>(
      'tools/list',
      {}
    );
    expect(enabled.tools).toHaveLength(58);
    expect(enabled.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['mark_frame_feedback', 'get_frame_feedback'])
    );
    fs.writeFileSync(path.join(root, 'config.yaml'), 'frameFeedbackEnabled: false\n', 'utf8');
    const disabled = await client.requestResult<{ tools: Array<{ name: string }> }>(
      'tools/list',
      {}
    );
    expect(disabled.tools).toHaveLength(56);
  });

  it('start_video_distill handles URL idempotency, already_distilled, desk items, todo rejection and dependency gaps', async () => {
    const client = mcp!;
    const url = 'https://example.test/watch?v=e2e-start';
    const first = toolJson<{
      outcome: string;
      task: { task_id: string };
      desk_item_id: string;
    }>(await client.callTool('start_video_distill', { url }));
    expect(first.outcome).toBe('started');
    expect(first.task.task_id).toBe('task_start_1');
    expect(first.desk_item_id).toBeTruthy();
    expect(startCalls).toBe(1);
    expect((await rawRequest('/api/tasks/start-video', { body: { url } })).status).toBe(200);

    const toolNames = (
      await client.requestResult<{ tools: Array<{ name: string }> }>('tools/list', {})
    ).tools.map((tool) => tool.name);
    for (const name of [
      'get_app_status',
      'start_video_distill',
      'get_task',
      'retry_task',
      'cancel_task',
      'read_note'
    ]) {
      expect(toolNames).toContain(name);
    }

    const repeated = toolJson<{ outcome: string; task: { task_id: string } }>(
      await client.callTool('start_video_distill', { url })
    );
    expect(repeated).toMatchObject({ outcome: 'existing', task: { task_id: 'task_start_1' } });
    expect(startCalls).toBe(1);

    const distilledPack = 'c'.repeat(32);
    tasks!.createTask({
      id: 'task_already_distilled',
      packId: distilledPack,
      kind: 'web_distill',
      status: 'distilled',
      title: '已完成',
      sourceUrl: 'https://example.test/watch?v=done',
      day: DAY,
      source: 'download_url'
    });
    writeNoteFile(
      'notes/数学/线性代数/已成品.md',
      [
        '---',
        'studydesk: note',
        `distill_task_id: task_already_distilled`,
        `distill_pack_id: ${distilledPack}`,
        '---',
        '# 已成品 😀',
        '正文'
      ].join('\n')
    );
    const already = toolJson<Record<string, unknown>>(
      await client.callTool('start_video_distill', {
        url: 'https://example.test/watch?v=done'
      })
    );
    expect(already).toMatchObject({
      outcome: 'already_distilled',
      note_rel_path: 'notes/数学/线性代数/已成品.md',
      note_missing: false
    });

    const deskUrl = 'https://example.test/watch?v=desk';
    const upsert = await desk!.upsertItems({
      items: [{ kind: 'web_video', title: '案头视频', sourceUrl: deskUrl }]
    });
    expect(upsert.ok).toBe(true);
    const deskItemId = upsert.ok ? upsert.results[0]?.id : undefined;
    expect(deskItemId).toBeTruthy();
    const viaDesk = toolJson<{ outcome: string; desk_item_id: string }>(
      await client.callTool('start_video_distill', { desk_item_id: deskItemId })
    );
    expect(viaDesk.outcome).toBe('started');
    expect(viaDesk.desk_item_id).toBe(deskItemId);
    expect(startCalls).toBe(2);
    expect(
      (
        await rawRequest('/api/tasks/start-video', {
          body: {
            url: 'https://example.test/watch?v=fresh-http-202'
          }
        })
      ).status
    ).toBe(202);
    expect(startCalls).toBe(3);

    const todo = await desk!.upsertItems({ items: [{ kind: 'todo', title: 'Todo 项' }] });
    const todoId = todo.ok ? todo.results[0]?.id : undefined;
    const rejected = await client.callTool('start_video_distill', { desk_item_id: todoId });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({ code: 'UNSUPPORTED_TASK' });
    expect(startCalls).toBe(3);

    const beforeGap = tasks!.listTasks().length;
    ytDlpState = 'missing';
    const gap = await client.callTool('start_video_distill', {
      url: 'https://example.test/watch?v=dependency-gap'
    });
    expect(gap.isError).toBe(true);
    expect(gap.structuredContent).toMatchObject({
      code: 'DEPENDENCY_MISSING',
      missing: ['yt_dlp']
    });
    expect(startCalls).toBe(3);
    expect(tasks!.listTasks()).toHaveLength(beforeGap);
  });

  it('get_task, retry_task and cancel_task keep exact projections and background contracts', async () => {
    const client = mcp!;
    const privateTask = tasks!.createTask({
      id: 'task_private',
      packId: 'd'.repeat(32),
      kind: 'web_distill',
      status: 'failed',
      title: '私有路径任务',
      sourceUrl: 'https://example.test/watch?v=private',
      localPath: PRIVATE_PATH,
      day: DAY,
      source: 'download_url',
      error: `下载失败 ${PRIVATE_PATH} sk-123`
    });
    const getTask = toolJson<{ task: Record<string, unknown> }>(
      await client.callTool('get_task', { task_id: privateTask.id })
    );
    expect(Object.keys(getTask.task).sort()).toEqual(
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
        'segment_count',
        'stage',
        'status',
        'task_id',
        'updated_at'
      ].sort()
    );
    expect(JSON.stringify(getTask)).not.toContain(PRIVATE_PATH);
    expect(JSON.stringify(getTask)).not.toContain('localPath');
    expect(JSON.stringify(getTask)).not.toContain('sk-123');

    const retryDownload = tasks!.createTask({
      id: 'task_retry_download',
      packId: 'e'.repeat(32),
      kind: 'web_distill',
      status: 'failed',
      title: '下载重试',
      sourceUrl: 'https://example.test/watch?v=retry-download',
      day: DAY,
      source: 'download_url'
    });
    const download = toolJson<{ outcome: string; mode: string; task: Record<string, unknown> }>(
      await client.callTool('retry_task', { task_id: retryDownload.id, mode: 'download' })
    );
    expect(download).toMatchObject({
      outcome: 'accepted',
      mode: 'download',
      task: { task_id: retryDownload.id, status: 'queued' }
    });
    expect(
      (
        await rawRequest(`/api/tasks/${retryDownload.id}/retry`, {
          body: { mode: 'download' }
        })
      ).status
    ).toBe(200);

    const asrTask = tasks!.createTask({
      id: 'task_retry_asr',
      packId: 'f'.repeat(32),
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '转写重试',
      sourceUrl: 'https://example.test/watch?v=retry-asr',
      day: DAY,
      source: 'download_url',
      pendingAudioChunks: 1
    });
    const startedAt = Date.now();
    const asr = toolJson<{ outcome: string; mode: string }>(
      await client.callTool('retry_task', { task_id: asrTask.id, mode: 'asr' })
    );
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(asr).toMatchObject({ outcome: 'accepted', mode: 'asr' });
    expect(
      (
        await rawRequest(`/api/tasks/${asrTask.id}/retry`, {
          body: { mode: 'asr' }
        })
      ).json.outcome
    ).toBe('running');
    await waitFor(() => tasks!.getTask(asrTask.id)?.pendingAudioChunks === 0);

    const cancelTask = tasks!.createTask({
      id: 'task_cancel',
      packId: '1'.repeat(32),
      kind: 'web_distill',
      status: 'preparing',
      title: '取消',
      sourceUrl: 'https://example.test/watch?v=cancel',
      day: DAY,
      source: 'download_url'
    });
    runningTaskIds.add(cancelTask.id);
    const cancelled = toolJson<{ outcome: string; task: { status: string } }>(
      await client.callTool('cancel_task', { task_id: cancelTask.id })
    );
    expect(cancelled).toMatchObject({ outcome: 'cancelled', task: { status: 'cancelled' } });
    const again = toolJson<{ outcome: string }>(
      await client.callTool('cancel_task', { task_id: cancelTask.id })
    );
    expect(again.outcome).toBe('already_cancelled');
    expect((await rawRequest(`/api/tasks/${cancelTask.id}/cancel`, { body: {} })).status).toBe(200);
  });

  it('read_note paginates Chinese/emoji losslessly and rejects traversal, non-md and >2 MiB', async () => {
    const client = mcp!;
    const text = '# 矩阵 😀\n行 1 👩‍👩‍👧‍👦\n行 2 中文。\n尾 🚀\n';
    const abs = writeNoteFile(NOTE_REL, text);
    const whole = toolJson<{
      markdown: string;
      bytes: number;
      sha256: string;
      next_offset: number | null;
      truncated: boolean;
      rel_path: string;
    }>(await client.callTool('read_note', { rel_path: NOTE_REL, limit: 3 }));
    expect(whole.rel_path).toBe(NOTE_REL);
    expect(whole.bytes).toBe(Buffer.byteLength(text));
    expect(whole.sha256).toBe(
      crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
    );
    expect(whole.truncated).toBe(true);
    let offset = whole.next_offset;
    let rebuilt = whole.markdown;
    let guard = 0;
    while (offset !== null && guard < 100) {
      const page = toolJson<{ markdown: string; next_offset: number | null }>(
        await client.callTool('read_note', { rel_path: NOTE_REL, offset, limit: 3 })
      );
      rebuilt += page.markdown;
      offset = page.next_offset;
      guard += 1;
    }
    expect(guard).toBeLessThan(100);
    expect(rebuilt).toBe(text);
    for (const pageUnit of rebuilt) {
      expect(
        pageUnit.length === 1 || (pageUnit.length === 2 && pageUnit.codePointAt(0)! > 0xffff)
      ).toBe(true);
    }

    for (const bad of [
      '../outside.md',
      'notes/数学/线性代数/../../secret.md',
      'notes/数学/线性代数/note.txt',
      '/notes/数学/线性代数/absolute.md',
      'notes\\数学\\线性代数\\windows.md'
    ]) {
      const result = await client.callTool('read_note', { rel_path: bad });
      expect(result.isError, bad).toBe(true);
      expect(result.structuredContent).toMatchObject({
        code: 'INVALID_NOTE_PATH',
        status: 400
      });
    }

    writeNoteFile('notes/数学/线性代数/过大.md', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    const tooLarge = await client.callTool('read_note', {
      rel_path: 'notes/数学/线性代数/过大.md'
    });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.structuredContent).toMatchObject({
      code: 'NOTE_TOO_LARGE',
      status: 413
    });
  });

  it('node scripts/mcp.mjs --demo --check exits 0 and labels registration-only mode', () => {
    const demoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'issue23-e2e-demo-'));
    const result = spawnSync(process.execPath, [MCP_LAUNCHER, '--demo', '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 55_000,
      env: {
        ...process.env,
        STUDYDESK_USER_DATA: path.join(demoRoot, 'userdata'),
        STUDYDESK_DEMO_DIR: path.join(demoRoot, 'demo'),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost'
      }
    });
    try {
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      expect(result.status, output.slice(-3000)).toBe(0);
      expect(output).toContain('MCP 工具：56 个（全部带 annotations）');
      expect(output).toContain('离线演示模式仅验证工具注册（56 工具），未连接桌面端');
      const workflowLine = output.split('\n').find((line) => line.startsWith('单视频工具：')) ?? '';
      for (const name of [
        'get_app_status',
        'start_video_distill',
        'get_task',
        'retry_task',
        'cancel_task',
        'read_note',
        'control_video_distill',
        'control_study_player',
        'remove_task',
        'manage_vault'
      ]) {
        expect(workflowLine).toContain(name);
      }
      expect(workflowLine).not.toContain('mark_task_distilled');
    } finally {
      fs.rmSync(demoRoot, { recursive: true, force: true });
    }
  });
});

describe('Issue #23 real-mode MCP self check', () => {
  it('calls get_app_status against the running receiver and never starts a download', async () => {
    await receiver?.close();
    receiver = null;
    receiver = await startReceiver({ withVpm: true, withKbRoute: true });
    fs.writeFileSync(
      path.join(root, 'config.json'),
      JSON.stringify({ receiverUrl: receiver.url, receiverToken: TOKEN }),
      'utf8'
    );
    const result = await runMcpCliAsync(['--check'], {
      STUDYDESK_USER_DATA: root,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    });
    const output = result.output;
    expect(result.status, output.slice(-4000)).toBe(0);
    expect(output).toContain('单视频后端：compatible=true');
    expect(output).toContain('missing=无');
    expect(output).toContain(
      '单视频闭环工具：get_app_status, start_video_distill, get_task, retry_task, cancel_task, read_note, control_video_distill'
    );
    expect(startCalls).toBe(0);
    expect(tasks!.listTasks()).toHaveLength(0);
  });

  it('fails --check with the real missing capabilities when the backend is old', async () => {
    await receiver?.close();
    receiver = null;
    receiver = await createReceiver({
      token: TOKEN,
      port: 0,
      onCapture: () => ({ cardId: 'x', anchor: '0' }),
      notes: notes as never,
      desk: createVideoMcpDeskAdapter(desk!) as never,
      videoMcp: {
        ...ctx,
        resolveCapabilities: () => ['get_task', 'read_note']
      },
      vpm: {
        async rpc() {
          return { packs: [] };
        },
        getPackFrameBinary() {
          return {
            buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
            mimeType: 'image/jpeg',
            width: 1,
            height: 1
          };
        },
        artifactFile() {
          return {
            buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
            mimeType: 'image/jpeg',
            filename: 'x.jpg'
          };
        },
        exportZip() {
          return { buffer: Buffer.alloc(0), filename: 'x.zip' };
        },
        transcriptText() {
          return '';
        },
        async createReviewBundle() {
          return { ok: true };
        }
      }
    });
    fs.writeFileSync(
      path.join(root, 'config.json'),
      JSON.stringify({ receiverUrl: receiver.url, receiverToken: TOKEN }),
      'utf8'
    );
    const result = await runMcpCliAsync(['--check'], {
      STUDYDESK_USER_DATA: root,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('单视频后端不兼容');
    expect(result.output).toContain('start_video_distill');
    expect(startCalls).toBe(0);
  });
});
