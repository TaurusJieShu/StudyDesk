import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain ESM MCP server has no TypeScript declarations.
import { createNoteTools, handleRequest } from '../../scripts/notes-mcp-server.mjs';
// @ts-expect-error -- plain ESM MCP tool module has no TypeScript declarations.
import { validateStartVideoMcpArgs } from '../../scripts/video-mcp-tools.mjs';
import { AnnotationStore } from '../../src/core/annotationStore';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { createReceiver, redactSensitiveText, type ReceiverHandle } from '../../src/main/receiver';
import { createVideoMcpDeskAdapter } from '../../src/main/videoMcpContext';
import {
  CAPABILITY_NAMES,
  type VideoMcpContext,
  type VideoMcpDeskApi
} from '../../src/main/videoMcpRoutes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import { sanitizeUserErrorSummary } from '../../src/shared/sanitizeError';
import { redactUrlsForLog } from '../../src/shared/urlPrivacy';
import type { DistillTaskActionResult } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const TOKEN = 'edge-issue23-mock-token';
const PRIVATE_IPV4_A = ['192', '168', '1', '10'].join('.');
const PRIVATE_IPV4_B = ['10', '0', '0', '5'].join('.');
const PRIVATE_IPV4_C = ['172', '16', '0', '5'].join('.');
const LINK_LOCAL_IPV4 = ['169', '254', '169', '254'].join('.');
const CGNAT_IPV4 = ['100', '64', '0', '1'].join('.');
const LOOPBACK_IPV4 = ['127', '0', '0', '1'].join('.');

interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: string; text?: string }>;
}

let root = '';
let tasks: TaskStore | null = null;
let desk: StudyDeskHomeService | null = null;
let notesVault: NotesVault | null = null;
let receiver: ReceiverHandle | null = null;
let ctx: VideoMcpContext;
let startSpy: ReturnType<typeof vi.fn>;
let retrySpy: ReturnType<typeof vi.fn>;
let loggerSpy: ReturnType<typeof vi.fn>;

async function callMcp(
  tools: ReturnType<typeof createNoteTools>,
  name: string,
  args: Record<string, unknown> = {}
): Promise<McpToolResult> {
  const response = (await handleRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    tools
  )) as { result: McpToolResult };
  return response.result;
}

async function httpJson(
  route: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = { 'x-studydesk-token': TOKEN };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${receiver!.url}${route}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('timed out waiting for condition');
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue23-edge-'));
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
  startSpy = vi.fn(async (): Promise<DistillTaskActionResult> => ({ ok: false, error: 'stub' }));
  retrySpy = vi.fn(async (): Promise<DistillTaskActionResult> => ({ ok: false, error: 'stub' }));
  loggerSpy = vi.fn();

  ctx = {
    appVersion: '0.7.9',
    platform: process.platform,
    probes: {
      ytDlp: () => ({ state: 'ready' }),
      ffmpeg: () => ({ state: 'ready' }),
      ffprobe: () => ({ state: 'ready' }),
      asr: () => ({
        state: 'configured',
        provider: 'local-whisper',
        effective_provider: 'local-whisper',
        mode: 'realtime'
      })
    },
    plugins: {
      videoDistill: { version: '0.4.0', state: 'active' },
      transcriber: { version: '0.4.0', state: 'active' }
    },
    taskStore: tasks as never,
    service: {
      startWebDistill: startSpy as never,
      resumeDownloadTask: retrySpy as never,
      runOfflineAsr: vi.fn(async () => ({ ok: false, error: 'stub' })) as never,
      cancelTask: vi.fn(() => ({ ok: false, error: 'stub' })) as never,
      isRunningTask: () => false
    },
    desk: createVideoMcpDeskAdapter(desk) as unknown as VideoMcpDeskApi,
    notesVault,
    notes: { readNote: (input) => notesVault!.readNote(input) },
    settings: () => ({ distill: {}, asr: { mode: 'realtime', provider: 'local-whisper' } }),
    resolveCapabilities: () => [...CAPABILITY_NAMES],
    logger: loggerSpy
  };
  receiver = await createReceiver({
    token: TOKEN,
    port: 0,
    onCapture: () => ({ cardId: 'x', anchor: '0' }),
    notes: { readNote: (input) => notesVault!.readNote(input) } as never,
    desk: createVideoMcpDeskAdapter(desk),
    videoMcp: ctx,
    logger: loggerSpy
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

describe('4 · Issue #23 dual-end input validation (MCP + Receiver)', () => {
  it('rejects key-presence mutual exclusion even when competing keys hold false, "", 0, or null', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('MCP validation must reject before fetch');
    });
    const tools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: false,
      fetchImpl: fetchSpy
    });

    const conflictingBodies: Array<Record<string, unknown>> = [
      {},
      { url: false, desk_item_id: 'desk-1' },
      { url: '', desk_item_id: 'desk-1' },
      { url: 0, desk_item_id: 'desk-1' },
      { url: null, desk_item_id: 'desk-1' },
      { url: 'https://example.test/watch?v=1', desk_item_id: false },
      { url: 'https://example.test/watch?v=1', desk_item_id: '' },
      { url: 'https://example.test/watch?v=1', desk_item_id: 0 },
      { url: 'https://example.test/watch?v=1', desk_item_id: null },
      { url: false },
      { url: '' },
      { url: 0 },
      { desk_item_id: false },
      { desk_item_id: '' },
      { desk_item_id: 0 },
      { url: 'https://example.test/watch?v=1', mode: 'download' }
    ];

    for (const body of conflictingBodies) {
      const mcpResult = await callMcp(tools, 'start_video_distill', body);
      expect(mcpResult.isError, `MCP ${JSON.stringify(body)}`).toBe(true);
      expect(mcpResult.structuredContent?.code, `MCP ${JSON.stringify(body)}`).toBe(
        'INVALID_ARGUMENT'
      );

      const receiverRes = await httpJson('/api/tasks/start-video', { body });
      expect(receiverRes.status, `Receiver ${JSON.stringify(body)}`).toBe(400);
      expect(receiverRes.json.code, `Receiver ${JSON.stringify(body)}`).toBe('INVALID_ARGUMENT');
    }

    // Inherited prototype keys must not satisfy own-key presence.
    const protoArgs = Object.create({ url: 'https://example.test/watch?v=proto' }) as Record<
      string,
      unknown
    >;
    expect(() => validateStartVideoMcpArgs(protoArgs)).toThrow(/url 或 desk_item_id/);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('rejects conflicting/invalid mode parameters and unknown keys on retry_task and /retry', async () => {
    tasks!.createTask({
      id: 'task_mode_check',
      kind: 'web_distill',
      status: 'failed',
      title: 'Mode test',
      sourceUrl: 'https://example.test/watch?v=mode',
      day: DAY,
      source: 'download_url'
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error('MCP validation must reject before fetch');
    });
    const tools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: false,
      fetchImpl: fetchSpy
    });

    const badRetryBodies: Array<Record<string, unknown>> = [
      {},
      { mode: '' },
      { mode: false },
      { mode: 0 },
      { mode: 'auto' },
      { mode: 'download', extra: true },
      { mode: 'asr', url: 'https://example.test/watch?v=mode' }
    ];

    for (const body of badRetryBodies) {
      const mcpResult = await callMcp(tools, 'retry_task', { task_id: 'task_mode_check', ...body });
      expect(mcpResult.isError, `MCP retry ${JSON.stringify(body)}`).toBe(true);
      expect(mcpResult.structuredContent?.code).toBe('INVALID_ARGUMENT');

      const receiverRes = await httpJson('/api/tasks/task_mode_check/retry', { body });
      expect(receiverRes.status, `Receiver retry ${JSON.stringify(body)}`).toBe(400);
      expect(receiverRes.json.code).toBe('INVALID_ARGUMENT');
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(retrySpy).not.toHaveBeenCalled();
  });

  it('rejects non-public addresses and playlist/container URLs on both MCP and Receiver with structured codes', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('MCP validation must reject before fetch');
    });
    const tools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: false,
      fetchImpl: fetchSpy
    });

    const rejectedUrls = [
      'file:///tmp/demo.mp4',
      'file:///C:/Videos/demo.mp4',
      `http://${LOOPBACK_IPV4}/video.mp4`,
      `http://${LOOPBACK_IPV4}:47821/api/health`,
      'http://localhost/video.mp4',
      'http://localhost./video.mp4',
      'http://sub.localhost/video.mp4',
      `http://${PRIVATE_IPV4_A}/video.mp4`,
      `http://${PRIVATE_IPV4_B}/video.mp4`,
      `http://${PRIVATE_IPV4_C}/video.mp4`,
      `http://${LINK_LOCAL_IPV4}/video.mp4`,
      `http://${CGNAT_IPV4}/video.mp4`,
      'http://0.0.0.0/video.mp4',
      'http://[::1]/video.mp4',
      `http://[::ffff:${LOOPBACK_IPV4}]/video.mp4`,
      'http://[fc00::1]/video.mp4',
      'http://[fe80::1]/video.mp4',
      'ftp://example.test/video.mp4',
      'data:text/html,<h1>x</h1>',
      'https://www.youtube.com/playlist?list=PL12345',
      'https://www.youtube.com/watch?list=PL12345',
      'https://www.youtube.com/channel/UC12345',
      'https://www.bilibili.com/video',
      'https://www.bilibili.com/list/12345',
      'https://www.bilibili.com/medialist/play/ml12345'
    ];

    for (const url of rejectedUrls) {
      const mcpResult = await callMcp(tools, 'start_video_distill', { url });
      expect(mcpResult.isError, `MCP ${url}`).toBe(true);
      expect(mcpResult.structuredContent?.code, `MCP ${url}`).toBe('INVALID_ARGUMENT');

      const receiverRes = await httpJson('/api/tasks/start-video', { body: { url } });
      expect(receiverRes.status, `Receiver ${url}`).toBe(400);
      expect(receiverRes.json.code, `Receiver ${url}`).toBe('INVALID_URL');
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });
});

describe('5 · Issue #23 download error redaction of URL query credentials and userinfo', () => {
  it('strips query credentials (token, auth_key, sig, key) and user:pass across yt-dlp stderr, task store, logs, Receiver API and MCP', async () => {
    const queryUrl = 'https://cdn.example.test/stream/v1?token=secret123&auth_key=abc&sig=xyz';
    const bareQuery = '?token=secret123&auth_key=abc&sig=xyz';
    const userinfoUrl = 'https://user:pass@example.com/video?key=topsecret';
    const bareUserinfo = 'user:pass@example.com/video?key=topsecret';
    const forbidden = [
      'secret123',
      'auth_key=abc',
      'sig=xyz',
      'user:pass',
      'topsecret',
      'key=topsecret'
    ];

    // Direct helper checks across shared redaction layers.
    for (const raw of [queryUrl, bareQuery, userinfoUrl, bareUserinfo]) {
      for (const output of [
        redactUrlsForLog(raw),
        sanitizeUserErrorSummary(raw),
        redactSensitiveText(raw, TOKEN)
      ]) {
        for (const leak of forbidden) {
          expect(output, `leak=${leak} raw=${raw}`).not.toContain(leak);
        }
      }
    }

    // End-to-end offline fake yt-dlp download failure -> persisted task.error + ctx.log + Receiver + MCP.
    const fixtureRoot = path.join(root, 'download-leak-fixture');
    const fixtureVault = path.join(fixtureRoot, 'vault');
    const binDir = path.join(fixtureRoot, 'bin');
    fs.mkdirSync(fixtureVault, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2026.01.01"; exit 0; fi',
        `echo "ERROR: unable to fetch ${queryUrl} fallback ${userinfoUrl} query ${bareQuery} host ${bareUserinfo}" 1>&2`,
        'exit 1'
      ].join('\n'),
      { mode: 0o755 }
    );
    const savedPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;

    const store = new StudyStore(path.join(fixtureRoot, 'store'));
    store.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const serviceLogs: Array<{ type: string; data?: object }> = [];
    const service = new VideoDistillServiceImpl({});
    service.setContext({
      userDataDir: fixtureRoot,
      vaultRoot: fixtureVault,
      store,
      tasks: tasks!,
      annotations,
      transcriber: {
        name: 'stub',
        detail: 'stub',
        transcribe: async () => ({ ok: false, error: 'offline' })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => receiver!.url,
      log: (type, data) => serviceLogs.push({ type, data }),
      safeRun: async (_id, _label, fn) => fn()
    });
    ctx.service = service as never;

    try {
      const tools = createNoteTools({
        apiUrl: receiver!.url,
        token: TOKEN,
        frameFeedbackEnabled: false
      });

      const started = await callMcp(tools, 'start_video_distill', {
        url: 'https://cdn.example.test/watch?v=cred-fail'
      });
      expect(started.isError).toBeUndefined();
      const taskId = String((started.structuredContent?.task as { task_id: string }).task_id);

      await waitFor(() => tasks!.getTask(taskId)?.status === 'failed');
      const persisted = tasks!.getTask(taskId)!;
      const receiverStatus = await httpJson(`/api/tasks/${taskId}/status`);
      expect(receiverStatus.status).toBe(200);
      const mcpTask = await callMcp(tools, 'get_task', { task_id: taskId });
      expect(mcpTask.isError).toBeUndefined();

      for (const [label, serialized] of [
        ['persisted task.error', persisted.error ?? ''],
        ['service logs', JSON.stringify(serviceLogs)],
        ['receiver status', receiverStatus.text],
        ['receiver logs', JSON.stringify(loggerSpy.mock.calls)],
        ['mcp get_task', JSON.stringify(mcpTask)]
      ] as const) {
        for (const leak of forbidden) {
          expect(serialized, `${label} leaked ${leak}`).not.toContain(leak);
        }
      }

      // Also verify direct service error return through start_video_distill and retry_task.
      ctx.service = {
        startWebDistill: async () => ({
          ok: false,
          error: `download boom ${queryUrl} and ${userinfoUrl} ${bareQuery} ${bareUserinfo}`
        }),
        resumeDownloadTask: async () => ({
          ok: false,
          error: `retry boom ${queryUrl} and ${userinfoUrl} ${bareQuery} ${bareUserinfo}`
        }),
        runOfflineAsr: async () => ({ ok: false, error: 'stub' }),
        cancelTask: () => ({ ok: false, error: 'stub' })
      } as never;

      const startFail = await callMcp(tools, 'start_video_distill', {
        url: 'https://cdn.example.test/watch?v=start-fail-leak'
      });
      expect(startFail.isError).toBe(true);
      const retryFail = await callMcp(tools, 'retry_task', {
        task_id: taskId,
        mode: 'download'
      });
      expect(retryFail.isError).toBe(true);

      for (const payload of [JSON.stringify(startFail), JSON.stringify(retryFail)]) {
        for (const leak of forbidden) {
          expect(payload).not.toContain(leak);
        }
      }
    } finally {
      process.env.PATH = savedPath;
      await service.dispose().catch(() => undefined);
      annotations.close();
      store.close();
    }
  });
});

describe('6 · Issue #23 Windows drive and UNC path redaction in task progress and status', () => {
  it('redacts Windows local paths and UNC paths across /api/tasks/:id/status, MCP get_task, and shared sanitizers', async () => {
    const winA = 'C:\\Users\\alice\\Videos\\demo.mp4';
    const winB = 'D:\\private\\clip.wav';
    const winSpaced = 'C:\\Users\\alice\\My Videos\\demo.mp4';
    const uncA = '\\\\fileserver\\share\\secret\\a.mp4';
    const uncExtended = '\\\\?\\UNC\\fileserver\\share\\secret\\b.mp4';
    const uncSpaced = '\\\\fileserver\\share\\secret dir\\c.mp4';
    const forbidden = [
      'C:\\Users',
      'D:\\private',
      'alice',
      'demo.mp4',
      'clip.wav',
      'My Videos',
      'fileserver',
      'secret',
      'a.mp4',
      'b.mp4',
      'c.mp4',
      '\\\\'
    ];

    // Verify shared sanitizers on every path shape (including fullwidth colon boundary).
    for (const raw of [
      `读取 ${winA} 失败`,
      `无法读取 ${winB}：权限不足`,
      `打开 "${winSpaced}" 失败`,
      `访问 ${uncA} 被拒`,
      `扩展路径 ${uncExtended} 失败`,
      `空格共享 ${uncSpaced} 失败`
    ]) {
      for (const output of [sanitizeUserErrorSummary(raw), redactSensitiveText(raw, TOKEN)]) {
        for (const leak of forbidden) {
          expect(output, `leak=${leak} raw=${raw}`).not.toContain(leak);
        }
      }
    }

    // Verify Receiver /api/tasks/:id/status and MCP get_task both scrub Windows + UNC paths.
    const task = tasks!.createTask({
      id: 'task_win_unc_redact',
      kind: 'web_distill',
      status: 'failed',
      title: 'Windows path test',
      sourceUrl: 'https://example.test/watch?v=win-unc',
      day: DAY,
      source: 'download_url',
      localPath: winA,
      progressLabel: `下载失败 ${winA} / ${winB}：权限不足 / ${uncA} / ${uncExtended} / ${uncSpaced}`,
      error: `yt-dlp failed reading ${winSpaced} and ${uncA}`
    });
    tasks!.recordAudioChunk({
      taskId: task.id,
      cardId: 'card_win_unc',
      chunkIndex: 0,
      chunkSeq: 0,
      audioRelPath: 'audio/2026-12-30/chunk.wav',
      startSec: 0,
      endSec: 10,
      playbackRate: 1,
      asrProvider: 'local-whisper',
      status: 'failed',
      segments: [],
      error: `ffmpeg error on ${winB} and ${uncExtended}`,
      source: 'local-video-split'
    });

    const statusRes = await httpJson(`/api/tasks/${task.id}/status`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.ok).toBe(true);

    const tools = createNoteTools({
      apiUrl: receiver!.url,
      token: TOKEN,
      frameFeedbackEnabled: false
    });
    const mcpRes = await callMcp(tools, 'get_task', { task_id: task.id });
    expect(mcpRes.isError).toBeUndefined();

    for (const [label, serialized] of [
      ['receiver status', statusRes.text],
      ['mcp get_task', JSON.stringify(mcpRes)]
    ] as const) {
      for (const leak of forbidden) {
        expect(serialized, `${label} leaked ${leak}`).not.toContain(leak);
      }
      expect(serialized).toContain('[本地路径]');
    }
    expect(
      (statusRes.json.task as { progress_label: string }).progress_label
    ).toContain('：权限不足');

    // Also verify spaced Windows/UNC paths emitted by yt-dlp stderr do not leak into task.error.
    const fixtureRoot = path.join(root, 'win-unc-stderr-fixture');
    const fixtureVault = path.join(fixtureRoot, 'vault');
    const binDir = path.join(fixtureRoot, 'bin');
    fs.mkdirSync(fixtureVault, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const fakeYtDlp = path.join(binDir, 'yt-dlp');
    fs.writeFileSync(
      fakeYtDlp,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2026.01.01"; exit 0; fi',
        `printf '%s\\n' 'ERROR: ${winSpaced} and ${uncSpaced}' >&2`,
        'exit 1'
      ].join('\n'),
      { mode: 0o755 }
    );
    const savedPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
    const store = new StudyStore(path.join(fixtureRoot, 'store'));
    store.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const serviceLogs: Array<{ type: string; data?: object }> = [];
    const service = new VideoDistillServiceImpl({});
    service.setContext({
      userDataDir: fixtureRoot,
      vaultRoot: fixtureVault,
      store,
      tasks: tasks!,
      annotations,
      transcriber: {
        name: 'stub',
        detail: 'stub',
        transcribe: async () => ({ ok: false, error: 'offline' })
      },
      events: new EventBus(),
      routes: new PluginRouteRegistry(),
      getDay: () => DAY,
      getReceiverUrl: () => receiver!.url,
      log: (type, data) => serviceLogs.push({ type, data }),
      safeRun: async (_id, _label, fn) => fn()
    });
    ctx.service = service as never;
    try {
      const started = await callMcp(tools, 'start_video_distill', {
        url: 'https://cdn.example.test/watch?v=win-unc-stderr'
      });
      expect(started.isError).toBeUndefined();
      const stderrTaskId = String(
        (started.structuredContent?.task as { task_id: string }).task_id
      );
      await waitFor(() => tasks!.getTask(stderrTaskId)?.status === 'failed');
      const persisted = tasks!.getTask(stderrTaskId)!;
      for (const output of [persisted.error ?? '', JSON.stringify(serviceLogs)]) {
        for (const leak of forbidden) {
          expect(output).not.toContain(leak);
        }
      }
    } finally {
      process.env.PATH = savedPath;
      await service.dispose().catch(() => undefined);
      annotations.close();
      store.close();
    }
  });
});
