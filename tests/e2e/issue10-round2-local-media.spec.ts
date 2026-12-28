import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { launchApp, REPO_ROOT, waitForSnapshot } from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'issue-10-round2');
const SHOTS_DIR = path.join(EVIDENCE_DIR, 'screenshots');

function toolData(result: McpToolResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content?.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result had no text');
  return JSON.parse(text) as Record<string, unknown>;
}

function cleanLoopbackEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') next[k] = v;
  }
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

interface EndpointState {
  asrFiles: string[];
  statuses: Array<{ file: string; format: string; status: number }>;
}

async function startIsolatedCompatibleEndpoint(failChunkOne: { value: boolean }): Promise<{
  baseUrl: string;
  state: EndpointState;
  close: () => Promise<void>;
}> {
  const state: EndpointState = { asrFiles: [], statuses: [] };
  const server = http.createServer((req, res) => {
    req.resume();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }));
        return;
      }
      if (req.method !== 'POST' || url.pathname !== '/v1/audio/transcriptions') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const body = Buffer.concat(chunks).toString('latin1');
      const filename = /name="file"; filename="([^"]*)"/.exec(body)?.[1] ?? '';
      const format = /name="response_format"\r\n\r\n([^\r\n]+)/.exec(body)?.[1]?.trim() ?? '';
      const idxMatch = /(?:asr-chunk-|asr-)(\d{3})\.wav/.exec(filename);
      const chunkIndex = idxMatch ? Number(idxMatch[1]) : -1;
      state.asrFiles.push(filename);
      const respond = (status: number, payload: string, contentType: string) => {
        state.statuses.push({ file: filename, format, status });
        res.writeHead(status, { 'content-type': contentType });
        res.end(payload);
      };
      if (format === 'verbose_json' || format === 'json') {
        respond(501, JSON.stringify({ error: 'unsupported format' }), 'application/json');
        return;
      }
      if (chunkIndex === 1 && failChunkOne.value) {
        respond(500, 'isolated chunk-1 failure', 'text/plain');
        return;
      }
      respond(200, `第${chunkIndex + 1}窗口合成转写内容`, 'text/plain; charset=utf-8');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

test.describe.configure({ timeout: 58_000 });

test('Issue #10 round-2 silent Electron: 22-minute local video 11 windows, failed gap not misquoted in UI or MCP, exact single-chunk retry, stale cursor re-pagination', async () => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-e2e-r2-media-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
  const vaultDir = path.join(tmpRoot, 'vault');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  const videoPath = path.join(tmpRoot, 'synthetic-22m.mp4');
  const ff = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x180:r=1:d=1320',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=16000:duration=1320',
      '-vf',
      "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,4),2)'",
      '-c:v',
      'mpeg4',
      '-q:v',
      '8',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '32k',
      '-shortest',
      videoPath
    ],
    { timeout: 30_000, encoding: 'utf8' }
  );
  expect(ff.status, ff.stderr).toBe(0);

  const failChunkOne = { value: true };
  const endpoint = await startIsolatedCompatibleEndpoint(failChunkOne);
  let appRef: Awaited<ReturnType<typeof launchApp>>['app'] | null = null;
  const evidence: Record<string, unknown> = {};
  try {
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { NO_PROXY: '127.0.0.1,localhost' }
    });
    appRef = app;
    await page.setViewportSize({ width: 1360, height: 860 });

    // Point ASR at the isolated loopback OpenAI-compatible endpoint.
    const settingsResult = await page.evaluate(async (baseUrl) => {
      return (
        window as unknown as { studydesk: { updateSettings: (input: unknown) => Promise<unknown> } }
      ).studydesk.updateSettings({
        asr: {
          provider: 'openai-api',
          mode: 'realtime',
          openai: { enabled: true, baseUrl, model: 'stub-model' }
        }
      });
    }, endpoint.baseUrl);
    expect(JSON.stringify(settingsResult)).toContain('"ok":true');

    // Submit the local video through the real queue UI form.
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('open-local-video-drawer').click();
    await expect(page.getByTestId('local-video-modal')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('local-video-path').fill(videoPath);
    await page.getByTestId('submit-local-video').click();

    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const api = (
              window as unknown as {
                studydesk: {
                  listTasks: () => Promise<
                    Array<{
                      status: string;
                      audioChunkCount?: number;
                      failedAudioChunks?: number;
                      segmentCount?: number;
                    }>
                  >;
                };
              }
            ).studydesk;
            const tasks = await api.listTasks();
            return tasks[0]
              ? {
                  status: tasks[0].status,
                  chunks: tasks[0].audioChunkCount ?? 0,
                  failed: tasks[0].failedAudioChunks ?? 0,
                  segments: tasks[0].segmentCount ?? 0
                }
              : null;
          }),
        { timeout: 20_000, intervals: [200, 400] }
      )
      .toEqual({ status: 'ready_for_agent', chunks: 11, failed: 1, segments: 10 });

    const partialSnapshot = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          studydesk: {
            listTasks: () => Promise<Array<{ id: string; packId: string | null }>>;
            tasks: {
              inspect: (id: string) => Promise<{
                totalTranscripts: number;
                transcripts: Array<{ text: string; timeSeconds?: number | null }>;
              }>;
            };
          };
        }
      ).studydesk;
      const task = (await api.listTasks())[0]!;
      const inspected = await api.tasks.inspect(task.id);
      return {
        task,
        totalTranscripts: inspected.totalTranscripts,
        transcripts: inspected.transcripts
      };
    });
    expect(partialSnapshot.totalTranscripts).toBe(10);
    expect(partialSnapshot.transcripts.map((t) => t.text)).toHaveLength(10);
    expect(partialSnapshot.transcripts.some((t) => t.text.includes('第2窗口'))).toBe(false);
    evidence.partialUiSnapshot = {
      taskId: partialSnapshot.task.id,
      packId: partialSnapshot.task.packId,
      totalTranscripts: partialSnapshot.totalTranscripts,
      times: partialSnapshot.transcripts.map((t) => t.timeSeconds)
    };

    // Open the real Material Inspector drawer on the transcripts tab.
    await page.getByTestId('btn-inspect-task').first().click();
    await expect(page.getByTestId('task-material-drawer')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('inspector-tab-transcripts').click();
    const transcriptList = page.getByTestId('inspector-transcript-list');
    await expect(transcriptList.locator('.material-transcript-row')).toHaveCount(10, {
      timeout: 10_000
    });
    await page.screenshot({ path: path.join(SHOTS_DIR, '01-gap-ui-drawer-10-segments.png') });
    await page.keyboard.press('Escape');
    await page
      .getByTestId('task-material-drawer')
      .waitFor({ state: 'hidden', timeout: 5_000 })
      .catch(() => undefined);

    // Connect real MCP stdio server against the live Electron receiver.
    const config = JSON.parse(fs.readFileSync(path.join(userDataDir, 'config.json'), 'utf8')) as {
      receiverUrl: string;
      receiverToken: string;
    };
    const cleanEnv = cleanLoopbackEnv(process.env);
    cleanEnv.STUDYDESK_API_URL = config.receiverUrl;
    cleanEnv.STUDYDESK_TOKEN = config.receiverToken;
    cleanEnv.STUDYDESK_USER_DATA = userDataDir;
    fs.writeFileSync(path.join(userDataDir, 'config.json'), JSON.stringify({ ...config }, null, 2));
    // Ensure no global proxy env breaks loopback inside the stdio child.
    const mcp = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs'), {
      STUDYDESK_API_URL: config.receiverUrl,
      STUDYDESK_TOKEN: config.receiverToken,
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      all_proxy: '',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    });
    try {
      await mcp.rawRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'issue10-e2e-client', version: '1.0' }
      });
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = (await mcp.rawRequest('tools/call', { name, arguments: args }, 15_000)) as {
          result: McpToolResult;
        };
        expect(res.result.isError).toBeFalsy();
        return toolData(res.result);
      };

      const packId = String(partialSnapshot.task.packId);
      const manifest = await callTool('get_manifest', { pack: packId });
      expect(
        (manifest.coverage as { transcript: { full: boolean; missing_ranges: number[][] } })
          .transcript.missing_ranges
      ).toEqual([[120, 240]]);

      const gapPage = (await callTool('get_transcript', {
        pack: packId,
        start: 125,
        end: 239,
        limit: 50
      })) as { segments: unknown[]; total: number };
      expect(gapPage.segments).toEqual([]);
      expect(gapPage.total).toBe(0);

      const beforeGap = (await callTool('get_transcript', {
        pack: packId,
        start: 0,
        end: 120,
        limit: 50
      })) as { segments: Array<{ start: number; end: number; text: string }> };
      expect(beforeGap.segments).toHaveLength(1);
      expect(beforeGap.segments[0]!.text).toContain('第1窗口');
      expect(beforeGap.segments[0]!.end).toBeLessThanOrEqual(120);

      const firstPage = (await callTool('get_transcript', { pack: packId, limit: 3 })) as {
        cursor: string;
        transcript_version: string;
      };

      // Delete the failed chunk's slice WAV, then click the real UI retry button.
      const sliceRel = await page.evaluate(async (taskId) => {
        const api = (
          window as unknown as {
            studydesk: { tasks: { inspect: (id: string) => Promise<Record<string, unknown>> } };
          }
        ).studydesk;
        const snap = await api.tasks.inspect(taskId);
        const audioChunks = (snap.audioChunks ?? snap.chunks ?? []) as Array<{
          chunkIndex?: number;
          audioRelPath?: string;
          startSec?: number;
        }>;
        const row = audioChunks.find((c) => c.chunkIndex === 1 || c.startSec === 120);
        return row?.audioRelPath ?? null;
      }, partialSnapshot.task.id);
      // Find the slice WAV deterministically inside the store audio directory.
      const audioDir = path.join(userDataDir, 'store', 'audio');
      let deletedRel: string | null = sliceRel;
      for (const day of fs.readdirSync(audioDir)) {
        const dayDir = path.join(audioDir, day);
        for (const name of fs.readdirSync(dayDir)) {
          if (name.includes('-asr-001') && name.endsWith('.wav')) {
            fs.unlinkSync(path.join(dayDir, name));
            deletedRel = `audio/${day}/${name}`;
          }
        }
      }
      expect(deletedRel).not.toBeNull();
      evidence.deletedSliceWav = deletedRel ? path.basename(deletedRel) : null;

      const requestsBeforeRetry = endpoint.state.asrFiles.length;
      failChunkOne.value = false;
      await page.getByTestId('btn-run-offline-asr').click();
      await expect(page.getByTestId('btn-run-offline-asr')).toHaveCount(0, { timeout: 20_000 });

      await expect
        .poll(
          async () =>
            page.evaluate(async () => {
              const api = (
                window as unknown as {
                  studydesk: {
                    listTasks: () => Promise<
                      Array<{ failedAudioChunks?: number; segmentCount?: number }>
                    >;
                  };
                }
              ).studydesk;
              const t = (await api.listTasks())[0]!;
              return { failed: t.failedAudioChunks ?? 0, segments: t.segmentCount ?? 0 };
            }),
          { timeout: 15_000, intervals: [200, 300] }
        )
        .toEqual({ failed: 0, segments: 11 });

      expect(endpoint.state.asrFiles.length - requestsBeforeRetry).toBe(1);
      evidence.retryNewAsrFiles = endpoint.state.asrFiles.slice(requestsBeforeRetry);

      // Old cursor must be stale; re-paginating with cursor yields 11 segments ending at 1320s.
      const staleRes = (await callTool('get_transcript', {
        pack: packId,
        cursor: firstPage.cursor,
        limit: 3
      })) as {
        stale_cursor: boolean;
      };
      expect(staleRes.stale_cursor).toBe(true);

      let cursor: string | null = null;
      let nextOffset: number | null = 0;
      const collected: Array<{ start: number; end: number; text: string }> = [];
      do {
        const pageData = (await callTool('get_transcript', {
          pack: packId,
          limit: 3,
          ...(cursor ? { cursor } : { offset: nextOffset ?? 0 })
        })) as {
          stale_cursor: boolean;
          cursor: string | null;
          next_offset: number | null;
          segments: Array<{ start: number; end: number; text: string }>;
        };
        expect(pageData.stale_cursor).toBe(false);
        collected.push(...pageData.segments);
        nextOffset = pageData.next_offset;
        cursor = pageData.cursor;
      } while (nextOffset !== null || cursor !== null);

      expect(collected).toHaveLength(11);
      expect(collected.map((s) => s.start)).toEqual(Array.from({ length: 11 }, (_, i) => i * 120));
      expect(collected[10]!.end).toBe(1320);
      expect(collected[1]!.text).toContain('第2窗口');

      const fullManifest = await callTool('get_manifest', { pack: packId });
      expect(
        (fullManifest.coverage as { transcript: { full: boolean; covered_ranges: number[][] } })
          .transcript.full
      ).toBe(true);
      evidence.afterRetryMcp = {
        staleCursorAfterMutation: staleRes.stale_cursor,
        segmentCount: collected.length,
        first: { start: collected[0]!.start, end: collected[0]!.end },
        second: { start: collected[1]!.start, end: collected[1]!.end },
        last: { start: collected[10]!.start, end: collected[10]!.end },
        coveredRanges: (fullManifest.coverage as { transcript: { covered_ranges: number[][] } })
          .transcript.covered_ranges,
        gapQuerySegments: gapPage.segments.length
      };
    } finally {
      mcp.close();
    }

    // Re-open UI drawer to verify refreshed 11-segment display in Electron.
    await page.getByTestId('btn-inspect-task').first().click();
    await expect(page.getByTestId('task-material-drawer')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('inspector-tab-transcripts').click();
    await expect(
      page.getByTestId('inspector-transcript-list').locator('.material-transcript-row')
    ).toHaveCount(11, {
      timeout: 10_000
    });
    await page.screenshot({
      path: path.join(SHOTS_DIR, '02-retry-complete-ui-drawer-11-segments.png')
    });

    // Check main log has no uncaught exceptions.
    const logPath = path.join(userDataDir, 'studydesk.log');
    if (fs.existsSync(logPath)) {
      const logText = fs.readFileSync(logPath, 'utf8');
      expect(logText).not.toContain('uncaughtException');
      expect(logText).not.toContain('unhandledRejection');
      evidence.studydeskLogClean = true;
    }
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, 'issue10-round2-electron-e2e.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
      'utf8'
    );
  } finally {
    if (appRef) await appRef.close().catch(() => undefined);
    await endpoint.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('short AAC tail keeps chunk ownership in UI, VPM API and MCP before and after retry', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-e2e-short-tail-'));
  const video = path.join(temp, 'short-tail.mp4');
  const userDataDir = path.join(temp, 'userdata');
  const vaultDir = path.join(temp, 'vault');
  const cut = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=96x64:r=50',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=120.027',
      '-t',
      '120.239',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      video
    ],
    { timeout: 12_000, encoding: 'utf8' }
  );
  expect(cut.status, cut.stderr).toBe(0);
  const requests: number[] = [];
  const endpoint = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const filename = /name="file"; filename="([^"]*)"/.exec(
      Buffer.concat(chunks).toString('latin1')
    )?.[1];
    const index = Number(/(?:asr-chunk-|asr-)(\d{3})\.wav/.exec(filename ?? '')?.[1]);
    requests.push(index);
    res.setHeader('content-type', 'application/json');
    if (index === 1 && requests.length === 2) {
      res.writeHead(503).end('{"error":"isolated tail failure"}');
      return;
    }
    const segments =
      index === 0
        ? [
            { start: 119.9, text: '嗯' },
            { start: 120.013, text: 'out of chunk' }
          ]
        : [
            { start: 0.005, text: '嗯' },
            { start: 0.047, text: 'out of tail' }
          ];
    res.end(JSON.stringify({ segments }));
  });
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  let app: Awaited<ReturnType<typeof launchApp>>['app'] | undefined;
  let mcp: McpStdioClient | undefined;
  try {
    const launched = await launchApp({ userDataDir, vaultDir });
    app = launched.app;
    const { page } = launched;
    const port = (endpoint.address() as AddressInfo).port;
    expect(
      await page.evaluate(
        (baseUrl) =>
          window.studydesk.updateSettings({
            asr: {
              provider: 'openai-api',
              mode: 'realtime',
              openai: { enabled: true, baseUrl, model: 'short-tail-stub' }
            }
          }),
        `http://127.0.0.1:${port}/v1`
      )
    ).toMatchObject({ ok: true });
    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-local-video-drawer').click();
    await page.getByTestId('local-video-path').fill(video);
    await page.getByTestId('submit-local-video').click();
    const partial = await waitForSnapshot(
      app,
      (snap) => snap.state.tasks[0]?.status === 'ready_for_agent',
      { timeoutMs: 15_000 }
    );
    const task = partial.state.tasks[0]!;
    expect(task).toMatchObject({ audioChunkCount: 2, failedAudioChunks: 1, segmentCount: 1 });
    const audioCard = partial.cards.find((card) => card.audio);
    expect(audioCard?.transcript).toMatchObject([{ time: 119.9, text: '嗯' }]);
    const { url, token } = partial.diagnostics.receiver!;
    const params = { pack: task.packId, start: 120.02, end: 120.03 };
    mcp = new McpStdioClient(path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs'), {
      STUDYDESK_API_URL: url,
      STUDYDESK_TOKEN: token
    });
    await mcp.rawRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'short-tail-test', version: '1.0' }
      },
      10_000
    );
    const apiQuery = async () => {
      const response = await fetch(`${url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method: 'get_transcript', params }),
        signal: AbortSignal.timeout(8_000)
      });
      expect(response.ok).toBe(true);
      return ((await response.json()) as { result: { segments: unknown[] } }).result.segments;
    };
    const mcpQuery = async () => {
      const reply = (await mcp!.rawRequest(
        'tools/call',
        {
          name: 'get_transcript',
          arguments: params
        },
        8_000
      )) as { result: McpToolResult };
      expect(reply.result.isError).toBeFalsy();
      return toolData(reply.result).segments;
    };
    expect(await apiQuery()).toEqual([]);
    expect(await mcpQuery()).toEqual([]);

    await page.getByTestId('btn-run-offline-asr').click();
    const complete = await waitForSnapshot(
      app,
      (snap) =>
        snap.state.tasks[0]?.failedAudioChunks === 0 && snap.state.tasks[0]?.segmentCount === 2,
      { timeoutMs: 15_000 }
    );
    expect(requests).toEqual([0, 1, 1]);
    expect(complete.cards.find((card) => card.id === audioCard?.id)?.transcript).toMatchObject([
      { time: 119.9, text: '嗯' },
      { time: 120.005, text: '嗯' }
    ]);

    const sidecar = path.join(userDataDir, 'store', `${audioCard!.audio}.meta.json`);
    expect(fs.existsSync(sidecar)).toBe(true);
    const tail = [{ start: 120.005, end: 120.047, text: '嗯' }];
    for (const state of ['valid', 'missing', 'corrupt']) {
      if (state === 'missing') fs.unlinkSync(sidecar);
      if (state === 'corrupt') fs.writeFileSync(sidecar, '{invalid');
      const apiSegments = await apiQuery();
      const mcpSegments = await mcpQuery();
      expect(apiSegments, state).toMatchObject(tail);
      expect(mcpSegments, state).toEqual(apiSegments);
    }
  } finally {
    await mcp?.close();
    await app?.close();
    endpoint.closeAllConnections();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
