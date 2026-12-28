import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { launchApp, snapshot, waitForSnapshot } from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

test.describe.configure({ timeout: 58_000 });

function toolData(result: McpToolResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content?.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result had no text');
  return JSON.parse(text) as Record<string, unknown>;
}

function makeVideo(target: string, durationSeconds: string): void {
  const cut = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=96x64:r=50',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=44100:duration=${durationSeconds}`,
      '-t',
      durationSeconds,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'aac',
      target
    ],
    { timeout: 12_000, encoding: 'utf8' }
  );
  expect(cut.status, cut.stderr).toBe(0);
}

test('defect 6 E2E: explicit invalid timestamps leave retryable gaps consistent across SQLite, VPM and MCP, then heal on retry', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-e2e-ts-invalid-'));
  const videoA = path.join(temp, 'invalid-a.mp4');
  const videoB = path.join(temp, 'invalid-b.mp4');
  makeVideo(videoA, '10');
  makeVideo(videoB, '10');
  const userDataDir = path.join(temp, 'userdata');
  const vaultDir = path.join(temp, 'vault');

  type Mode =
    'invalid_string' | 'invalid_object' | 'malformed_empty' | 'missing_compatible' | 'empty';
  let currentMode: Mode = 'invalid_string';
  const bodyFor = (mode: Mode): Record<string, unknown> => {
    if (mode === 'invalid_string')
      return { segments: [{ start: 'invalid-time', text: '非法字符串句' }] };
    if (mode === 'invalid_object')
      return { segments: [{ start: { seconds: 0.1 }, text: '非法对象句' }] };
    if (mode === 'malformed_empty') return { segments: [{ start: 'invalid-time', text: '' }] };
    if (mode === 'missing_compatible') return { segments: [{ text: '兼容纯文本句' }] };
    return { segments: [] };
  };
  const endpoint = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(bodyFor(currentMode)));
    });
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
              openai: { enabled: true, baseUrl, model: 'ts-stub' }
            }
          }),
        `http://127.0.0.1:${port}/v1`
      )
    ).toMatchObject({ ok: true });

    currentMode = 'invalid_string';
    const submitA = await page.evaluate(
      (filePath) =>
        window.studydesk.submitLocalVideo({ filePath, title: '时间校验A', course: '时间校验课A' }),
      videoA
    );
    expect(submitA.ok).toBe(true);
    const taskAId = submitA.task!.id;
    await waitForSnapshot(
      app,
      (snap) =>
        snap.state.tasks.find((t) => t.id === taskAId)?.status === 'ready_for_agent' &&
        (snap.state.tasks.find((t) => t.id === taskAId)?.audioChunkCount ?? 0) >= 1,
      { timeoutMs: 20_000 }
    );

    const { url, token } = (await snapshot(app)).diagnostics.receiver!;
    const taskRowDb = (id: string) => {
      const db = new DatabaseSync(path.join(userDataDir, 'store', 'studydesk.db'), {
        readOnly: true
      });
      try {
        return db
          .prepare('SELECT status, segments_json, error FROM task_audio_chunks WHERE task_id = ?')
          .all(id) as Array<{ status: string; segments_json: string; error: string | null }>;
      } finally {
        db.close();
      }
    };

    const snapA = await snapshot(app);
    const taskA = snapA.state.tasks.find((t) => t.id === taskAId)!;
    expect(
      taskA.failedAudioChunks,
      'invalid initial chunk must be a retryable gap, not estimated text or silence'
    ).toBe(1);
    expect(taskA.segmentCount).toBe(0);
    const rowsA = taskRowDb(taskAId);
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]!.status).toBe('failed');
    expect(JSON.parse(rowsA[0]!.segments_json)).toEqual([]);

    mcp = new McpStdioClient(path.join(process.cwd(), 'scripts', 'notes-mcp-server.mjs'), {
      STUDYDESK_API_URL: url,
      STUDYDESK_TOKEN: token
    });
    await mcp.rawRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ts-invalid-test', version: '1.0' }
      },
      10_000
    );
    const queryTranscript = async (packId: string) => {
      const apiRes = await fetch(`${url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method: 'get_transcript', params: { pack: packId } }),
        signal: AbortSignal.timeout(8_000)
      });
      const apiSegments = ((await apiRes.json()) as { result: { segments: unknown[] } }).result
        .segments;
      const mcpReply = (await mcp!.rawRequest(
        'tools/call',
        { name: 'get_transcript', arguments: { pack: packId } },
        8_000
      )) as { result: McpToolResult };
      expect(mcpReply.result.isError).toBeFalsy();
      const mcpSegments = toolData(mcpReply.result).segments;
      expect(mcpSegments).toEqual(apiSegments);
      return { apiSegments, mcpSegments };
    };
    const manifestRpc = async (packId: string) => {
      const res = await fetch(`${url}/api/vpm/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method: 'get_manifest', params: { pack: packId } }),
        signal: AbortSignal.timeout(8_000)
      });
      return (
        (await res.json()) as {
          result: { coverage: { transcript: { full: boolean; missing_ranges: number[][] } } };
        }
      ).result;
    };
    expect((await queryTranscript(taskA.packId!)).apiSegments).toEqual([]);
    expect((await manifestRpc(taskA.packId!)).coverage.transcript.full).toBe(false);

    currentMode = 'invalid_object';
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), taskAId);
    expect(taskRowDb(taskAId)[0]!.status).toBe('failed');
    expect((await queryTranscript(taskA.packId!)).apiSegments).toEqual([]);
    expect((await manifestRpc(taskA.packId!)).coverage.transcript.full).toBe(false);

    currentMode = 'malformed_empty';
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), taskAId);
    expect(taskRowDb(taskAId)[0]!.status).toBe('failed');
    expect((await queryTranscript(taskA.packId!)).apiSegments).toEqual([]);

    currentMode = 'missing_compatible';
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), taskAId);
    await waitForSnapshot(
      app,
      (snap) => {
        const t = snap.state.tasks.find((item) => item.id === taskAId);
        return t?.failedAudioChunks === 0 && t?.segmentCount === 1;
      },
      { timeoutMs: 15_000 }
    );
    expect(taskRowDb(taskAId)[0]!.status).toBe('ok');
    expect((await manifestRpc(taskA.packId!)).coverage.transcript.full).toBe(true);
    const healedA = await queryTranscript(taskA.packId!);
    expect(healedA.apiSegments).toHaveLength(1);
    expect(healedA.apiSegments[0]).toMatchObject({ text: '兼容纯文本句', time_estimated: true });

    currentMode = 'malformed_empty';
    const submitB = await page.evaluate(
      (filePath) =>
        window.studydesk.submitLocalVideo({ filePath, title: '时间校验B', course: '时间校验课B' }),
      videoB
    );
    expect(submitB.ok).toBe(true);
    const taskBId = submitB.task!.id;
    await waitForSnapshot(
      app,
      (snap) => snap.state.tasks.find((t) => t.id === taskBId)?.failedAudioChunks === 1,
      {
        timeoutMs: 20_000
      }
    );
    const taskB = (await snapshot(app)).state.tasks.find((t) => t.id === taskBId)!;
    expect(taskB.segmentCount).toBe(0);
    expect((await queryTranscript(taskB.packId!)).apiSegments).toEqual([]);

    currentMode = 'invalid_string';
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), taskBId);
    expect(taskRowDb(taskBId)[0]!.status).toBe('failed');
    expect((await queryTranscript(taskB.packId!)).apiSegments).toEqual([]);

    currentMode = 'empty';
    await page.evaluate((id) => window.studydesk.runOfflineAsr(id), taskBId);
    await waitForSnapshot(
      app,
      (snap) => snap.state.tasks.find((item) => item.id === taskBId)?.failedAudioChunks === 0,
      { timeoutMs: 15_000 }
    );
    expect(taskRowDb(taskBId)[0]!.status).toBe('ok');
    expect((await queryTranscript(taskB.packId!)).apiSegments).toEqual([]);
    expect((await manifestRpc(taskB.packId!)).coverage.transcript.full).toBe(true);
  } finally {
    await mcp?.close();
    await app?.close();
    endpoint.closeAllConnections();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('settings P2 E2E: failed settings save rolls back IPC result, getSettings, broadcast summary, and next recording defaults', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-e2e-settings-rollback-'));
  const userDataDir = path.join(temp, 'userdata');
  const vaultDir = path.join(temp, 'vault');
  const courseServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><body style="background:#244"><h1>synthetic course</h1></body></html>'
    );
  });
  await new Promise<void>((resolve) => courseServer.listen(0, '127.0.0.1', resolve));
  const courseUrl = `http://127.0.0.1:${(courseServer.address() as AddressInfo).port}/lesson/1`;

  let app: Awaited<ReturnType<typeof launchApp>>['app'] | undefined;
  try {
    const launched = await launchApp({ userDataDir, vaultDir, courseUrl });
    app = launched.app;
    const { page } = launched;
    await waitForSnapshot(app, (snap) => snap.state.plugins.every((p) => p.state === 'active'), {
      timeoutMs: 15_000
    });
    const saved = await page.evaluate(() =>
      window.studydesk.updateSettings({
        distill: {
          defaultIntervalSeconds: 56,
          defaultDetectionMode: 'interval',
          defaultSensitivity: 'high',
          captureAudio: false
        }
      })
    );
    expect(saved.ok).toBe(true);
    const configPath = path.join(userDataDir, 'config.yaml');
    const diskBefore = fs.readFileSync(configPath);

    fs.chmodSync(userDataDir, 0o500);
    let failed;
    try {
      failed = await page.evaluate(() =>
        window.studydesk.updateSettings({
          distill: {
            defaultIntervalSeconds: 33,
            defaultDetectionMode: 'scene',
            defaultSensitivity: 'low',
            captureAudio: true
          }
        })
      );
    } finally {
      fs.chmodSync(userDataDir, 0o700);
    }
    expect(failed.ok).toBe(false);
    expect(failed.persisted).toBe(false);
    expect(failed.settings?.distill.defaultIntervalSeconds).toBe(56);

    const live = await page.evaluate(() => window.studydesk.getSettings());
    expect(live.distill.defaultIntervalSeconds).toBe(56);
    expect(live.distill.defaultDetectionMode).toBe('interval');
    expect(live.distill.defaultSensitivity).toBe('high');
    expect(live.distill.captureAudio).toBe(false);
    expect(live.persistError).toBeTruthy();

    const snap = await waitForSnapshot(
      app,
      (s) =>
        s.state.settingsSummary?.defaultIntervalSeconds === 56 &&
        s.state.settingsSummary?.defaultDetectionMode === 'interval',
      { timeoutMs: 5_000 }
    );
    expect(snap.state.settingsSummary?.defaultSensitivity).toBe('high');
    expect(snap.state.settingsSummary?.captureAudio).toBe(false);
    expect(fs.readFileSync(configPath)).toEqual(diskBefore);

    const started = await page.evaluate(
      (url) => window.studydesk.startWebDistill({ mode: 'auto_capture', url, asrMode: 'offline' }),
      courseUrl
    );
    expect(started.ok, started.error).toBe(true);
    const activeSnap = await waitForSnapshot(
      app,
      (s) =>
        s.state.autoCapture.active &&
        s.state.autoCapture.intervalSeconds === 56 &&
        s.state.autoCapture.mode === 'interval' &&
        s.state.autoCapture.sensitivity === 'high' &&
        s.state.autoCapture.captureAudio === false,
      { timeoutMs: 15_000 }
    );
    expect(activeSnap.state.autoCapture).toMatchObject({
      active: true,
      intervalSeconds: 56,
      mode: 'interval',
      sensitivity: 'high',
      captureAudio: false
    });
    await page.evaluate(() => window.studydesk.stopWebDistill());
    await waitForSnapshot(app, (s) => !s.state.autoCapture.active, { timeoutMs: 15_000 });

    await app.close();
    app = undefined;
    const relaunched = await launchApp({ userDataDir, vaultDir, courseUrl });
    app = relaunched.app;
    const afterRestart = await relaunched.page.evaluate(() => window.studydesk.getSettings());
    expect(afterRestart.distill.defaultIntervalSeconds).toBe(56);
    expect(afterRestart.distill.defaultDetectionMode).toBe('interval');
  } finally {
    await app?.close();
    courseServer.closeAllConnections();
    await new Promise<void>((resolve) => courseServer.close(() => resolve()));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
