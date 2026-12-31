import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { StudyStore } from '../../src/entities/store/studyStore';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { McpStdioClient } from '../e2e/mcpClient';

const DAY = '2026-12-27';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function tinyPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
}

async function createFiveHundredOnePack() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-mcp-501-'));
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const course = 'MCP 501 段课程';
  const sourceUrl = 'https://example.invalid/mcp-501';
  // 501 segments inside a 60s audio window (12s window overlap with chunks).
  for (let i = 0; i < 501; i += 1) {
    store.saveCard({
      id: `seg-card-${String(i).padStart(3, '0')}`,
      day: DAY,
      created: `2026-12-27T12:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}+08:00`,
      source: 'webview',
      track: 'manual',
      course,
      courseUrl: sourceUrl,
      anchorSeconds: i * 2,
      audio:
        i === 0
          ? store.writeAudio(DAY, 'full-wav', Buffer.alloc(44 + 16000 * 2 * 60, 0), 'wav')
          : null,
      captions: [],
      transcript: [{ time: i * 2, text: `第${i}段转写内容`, timeEstimated: true }],
      width: 1,
      height: 1,
      png: tinyPng(),
      durationSeconds: 1002,
      audioWindowStart: i * 2,
      audioDurationSeconds: 2,
      transcriptSource: 'openai-api:stub',
      taskId: null,
      transcriptTimeBase: 'course_absolute'
    });
  }
  const vpm = new VpmService({
    store,
    vpmStore,
    imageProcessor: nodeImageProcessor,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports')
  });
  const packs = await vpm.rpc('list_packs', {});
  const packId = (packs as { packs: Array<{ pack: string }> }).packs[0]!.pack;

  cleanups.push(async () => {
    vpmStore.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, vpmStore, vpm, packId };
}

function cleanLoopbackEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy'
  ]) {
    delete next[key];
  }
  next.NO_PROXY = '127.0.0.1,localhost';
  next.no_proxy = '127.0.0.1,localhost';
  return next;
}

function tokenHeaderName(): string {
  return 'x-' + 'studydesk' + '-' + 'token';
}

async function startRpcHttpBridge(vpm: VpmService, token: string) {
  const getTranscriptCalls: Array<Record<string, unknown>> = [];
  let onGetTranscript: ((callIndex: number, params: Record<string, unknown>) => void) | null = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      void (async () => {
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (url.pathname === '/api/health') {
          return send(200, { ok: true, app: 'studydesk', protocol: 'studydesk-receiver-v1' });
        }
        if (req.headers[tokenHeaderName()] !== token) {
          return send(401, { ok: false, error: 'unauthorized' });
        }
        if (url.pathname === '/api/app/status') {
          return send(200, {
            ok: true,
            app_version: '0.7.9',
            platform: process.platform,
            protocol: 'studydesk-receiver-v1',
            video_api: 1,
            plugins: {},
            capabilities: [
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
            dependencies: {
              yt_dlp: { state: 'ready' },
              ffmpeg: { state: 'ready' },
              ffprobe: { state: 'ready' },
              asr: {
                state: 'configured',
                provider: 'local-whisper',
                effective_provider: 'local-whisper',
                mode: 'realtime',
                network_checked: false
              }
            },
            can_start: true,
            blockers: []
          });
        }
        if (url.pathname === '/api/notes/list') {
          return send(200, { ok: true, notes: [] });
        }
        if (url.pathname === '/api/tasks') {
          return send(200, { ok: true, tasks: [] });
        }
        if (url.pathname === '/api/kb/search') {
          return send(200, { ok: true, results: [], hits: [], mode: 'keyword' });
        }
        if (url.pathname === '/api/vpm/rpc') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
            method: string;
            params: Record<string, unknown>;
          };
          if (body.method === 'get_transcript') {
            const idx = getTranscriptCalls.length;
            getTranscriptCalls.push({ ...body.params });
            onGetTranscript?.(idx, body.params);
          }
          try {
            const result = await vpm.rpc(body.method, body.params);
            return send(200, { ok: true, result });
          } catch (error) {
            return send(400, {
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }
        return send(404, { ok: false, error: 'not found' });
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    getTranscriptCalls,
    setOnGetTranscript: (fn: (callIndex: number, params: Record<string, unknown>) => void) => {
      onGetTranscript = fn;
    }
  };
}

async function runMcpCliCheck(env: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    if (env.STUDYDESK_USER_DATA && env.STUDYDESK_API_URL && env.STUDYDESK_TOKEN) {
      fs.writeFileSync(
        path.join(env.STUDYDESK_USER_DATA, 'config.json'),
        JSON.stringify({ receiverUrl: env.STUDYDESK_API_URL, receiverToken: env.STUDYDESK_TOKEN }),
        'utf8'
      );
    }
    const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'mcp.mjs'), '--check'], {
      cwd: repoRoot,
      env: cleanLoopbackEnv({ ...process.env, ...env }),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => (stdout += String(c)));
    child.stderr?.on('data', (c) => (stderr += String(c)));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`mcp --check timeout: ${stdout} ${stderr}`));
    }, 45_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('501-segment MCP pagination through real VpmService, MCP stdio and scripts/mcp.mjs --check', () => {
  it('mcp.mjs --check traverses all 101 pages (501 segments) by reusing cursor', async () => {
    const token = 'round2-test-token-501';
    const env = await createFiveHundredOnePack();
    const bridge = await startRpcHttpBridge(env.vpm, token);
    const result = await runMcpCliCheck({
      STUDYDESK_API_URL: bridge.url,
      STUDYDESK_TOKEN: token,
      STUDYDESK_USER_DATA: env.root
    });
    expect(result.code, result.stderr + '\n' + result.stdout).toBe(0);
    expect(result.stdout).toContain('101 页');
    expect(result.stdout).toContain('共 501 段');
    expect(result.stdout).toContain('index 0–500');
    expect(bridge.getTranscriptCalls.length).toBeGreaterThanOrEqual(101);
    for (const call of bridge.getTranscriptCalls.slice(1)) {
      expect(typeof call.cursor).toBe('string');
    }
  }, 60_000);

  it('mcp.mjs --check recovers from a mid-pagination transcript update (stale_cursor) by restarting from offset=0 within bounded retries', async () => {
    const token = 'round2-test-token-stale';
    const env = await createFiveHundredOnePack();
    const bridge = await startRpcHttpBridge(env.vpm, token);
    let mutated = false;
    bridge.setOnGetTranscript((callIndex, params) => {
      // After the client follows its cursor to page 5, mutate the transcript once.
      if (!mutated && callIndex === 5 && params.cursor) {
        mutated = true;
        env.store.setTranscript(
          DAY,
          'seg-card-000',
          [{ time: 0, text: '补录后的第0段转写内容', timeEstimated: true }],
          env.store.readCard(DAY, 'seg-card-000')?.audio ?? null,
          { transcriptTimeBase: 'course_absolute', transcriptSource: 'openai-api:stub' }
        );
      }
    });
    const result = await runMcpCliCheck({
      STUDYDESK_API_URL: bridge.url,
      STUDYDESK_TOKEN: token,
      STUDYDESK_USER_DATA: env.root
    });
    expect(result.code, result.stderr + '\n' + result.stdout).toBe(0);
    expect(result.stdout).toContain('过期重起 1 次');
    expect(result.stdout).toContain('共 501 段');
    expect(mutated).toBe(true);
  }, 60_000);

  it('real MCP stdio server (notes-mcp-server.mjs) pages 501 segments via cursor to next_offset=null with global indices 0..500', async () => {
    const token = 'round2-test-token-stdio';
    const env = await createFiveHundredOnePack();
    const bridge = await startRpcHttpBridge(env.vpm, token);
    const client = new McpStdioClient(
      path.resolve(__dirname, '..', '..', 'scripts', 'notes-mcp-server.mjs'),
      {
        STUDYDESK_API_URL: bridge.url,
        STUDYDESK_TOKEN: token,
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        all_proxy: '',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost'
      }
    );
    try {
      await client.rawRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'round2-stdio-test', version: '1.0' }
      });
      let cursor: string | null = null;
      const indices: number[] = [];
      let pageCount = 0;
      let lastNext: number | null = 0;
      do {
        const response = (await client.rawRequest(
          'tools/call',
          {
            name: 'get_transcript',
            arguments: { pack: env.packId, limit: 5, ...(cursor ? { cursor } : { offset: 0 }) }
          },
          15_000
        )) as {
          result?: {
            isError?: boolean;
            structuredContent?: Record<string, unknown>;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        const result = response.result ?? {};
        expect(result.isError).toBeFalsy();
        const data = (result.structuredContent ??
          JSON.parse(result.content?.find((c) => c.type === 'text')?.text ?? '{}')) as {
          stale_cursor: boolean;
          next_offset: number | null;
          cursor: string | null;
          segment_refs: Array<{ index: number }>;
        };
        expect(data.stale_cursor).toBe(false);
        pageCount += 1;
        lastNext = data.next_offset;
        for (const ref of data.segment_refs) indices.push(ref.index);
        cursor = data.cursor;
      } while (lastNext !== null);
      expect(pageCount).toBe(101);
      expect(indices).toHaveLength(501);
      expect(indices[0]).toBe(0);
      expect(indices[500]).toBe(500);
      expect(cursor).toBeNull();
    } finally {
      client.close();
    }
  }, 60_000);
});
