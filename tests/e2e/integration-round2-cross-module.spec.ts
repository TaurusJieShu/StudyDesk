import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { PNG } from 'pngjs';
import { launchApp, REPO_ROOT, snapshot, waitForSnapshot, windowVisibility } from './helpers';
import { McpStdioClient, type McpToolResult } from './mcpClient';

const PREVIOUS_EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', 'integration-round2-final');
const EVIDENCE_ROOT = process.env.STUDYDESK_EVIDENCE_DIR || PREVIOUS_EVIDENCE_DIR;
const EVIDENCE_DIR = path.join(EVIDENCE_ROOT, 'repro', 'cross-module');
const SHOTS_DIR = path.join(EVIDENCE_ROOT, 'screenshots');
const FAKE_LLM_KEY = 'fake-llm-e2e-key';

process.env.NO_PROXY = '127.0.0.1,localhost';

function writeEvidence(name: string, value: unknown): void {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const serialized = JSON.stringify(
    value,
    (_key, item) => {
      if (typeof item === 'string' && item.length > 160 && /^[A-Za-z0-9+/=]+$/.test(item)) {
        return `[base64:${item.length} chars]`;
      }
      return item;
    },
    2
  );
  fs.writeFileSync(path.join(EVIDENCE_DIR, name), `${serialized}\n`, 'utf8');
}

function toolData(result: McpToolResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content?.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result had no text content');
  return JSON.parse(text) as Record<string, unknown>;
}

interface McpSession {
  client: McpStdioClient;
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function connectLauncherMcp(
  userDataDir: string,
  homeDir: string,
  options: { useLauncher?: boolean } = {}
): Promise<McpSession> {
  const cleanEnv: Record<string, string> = {
    HOME: homeDir,
    STUDYDESK_USER_DATA: userDataDir,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    all_proxy: '',
    STUDYDESK_API_URL: '',
    STUDYDESK_TOKEN: ''
  };
  const scriptPath =
    options.useLauncher === false
      ? path.join(REPO_ROOT, 'scripts', 'notes-mcp-server.mjs')
      : path.join(REPO_ROOT, 'scripts', 'mcp.mjs');
  const client = new McpStdioClient(scriptPath, cleanEnv);
  await client.rawRequest(
    'initialize',
    {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'integration-round2-client', version: '1.0' }
    },
    15_000
  );
  return {
    client,
    callTool: async (name, args) => {
      const res = (await client.rawRequest('tools/call', { name, arguments: args }, 15_000)) as {
        result: McpToolResult;
      };
      return toolData(res.result);
    },
    close: () => {
      client.close();
      return new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  };
}

interface ControlledServices {
  baseUrl: string;
  asrFiles: string[];
  chatCalls: number;
  pendingChatCount: () => number;
  setAsrFailure: (fail: boolean) => void;
  setHoldNextChat: (hold: boolean) => void;
  releaseNextChat: () => boolean;
  close: () => Promise<void>;
}

async function startControlledServices(
  draftRevision: (call: number) => number = (call) => call
): Promise<ControlledServices> {
  const asrFiles: string[] = [];
  let chatCalls = 0;
  let failAsr = true;
  let holdNext = false;
  const pending: Array<() => void> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status: number, payload: string, contentType: string) => {
        res.writeHead(status, { 'content-type': contentType });
        res.end(payload);
      };
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        send(200, JSON.stringify({ data: [{ id: 'stub-model' }] }), 'application/json');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/audio/transcriptions') {
        const body = Buffer.concat(chunks).toString('latin1');
        const filename = /name="file"; filename="([^"]*)"/.exec(body)?.[1] ?? '';
        const format = /name="response_format"\r\n\r\n([^\r\n]+)/.exec(body)?.[1]?.trim() ?? '';
        asrFiles.push(filename);
        if (format === 'verbose_json' || format === 'json') {
          send(501, JSON.stringify({ error: 'unsupported format' }), 'application/json');
          return;
        }
        const match = /(?:asr-chunk-|asr-)(\d{3})\.wav/.exec(filename);
        const index = match ? Number(match[1]) : -1;
        if (index === 1 && failAsr) {
          send(200, '', 'text/plain');
          return;
        }
        send(200, `第${index + 1}块合成转写句`, 'text/plain; charset=utf-8');
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        if (String(req.headers.authorization ?? '') !== `Bearer ${FAKE_LLM_KEY}`) {
          send(401, JSON.stringify({ error: { message: 'unauthorized' } }), 'application/json');
          return;
        }
        chatCalls += 1;
        const seq = draftRevision(chatCalls);
        const respond = () => {
          const content = [
            `# 跨模块合成初稿第${seq}版`,
            '',
            '## 核心要点',
            '',
            '- 第1块到第11块覆盖完整时间轴 [待证]',
            '- 用于集成二轮跨模块验证 [待证]',
            '',
            ''
          ].join('\n');
          send(200, JSON.stringify({ choices: [{ message: { content } }] }), 'application/json');
        };
        if (holdNext) {
          holdNext = false;
          pending.push(respond);
          return;
        }
        respond();
        return;
      }
      send(404, JSON.stringify({ error: { message: 'not found' } }), 'application/json');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    asrFiles,
    get chatCalls() {
      return chatCalls;
    },
    pendingChatCount: () => pending.length,
    setAsrFailure: (fail) => {
      failAsr = fail;
    },
    setHoldNextChat: (hold) => {
      holdNext = hold;
    },
    releaseNextChat: () => {
      const next = pending.shift();
      if (!next) return false;
      next();
      return true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const release of pending.splice(0)) release();
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function generateSynthetic22mVideo(targetPath: string): void {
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
      targetPath
    ],
    { timeout: 30_000, encoding: 'utf8' }
  );
  if (ff.status !== 0) throw new Error(`ffmpeg failed: ${ff.stderr}`);
}

async function configureLoopbackModels(page: Page, baseUrl: string): Promise<void> {
  const result = await page.evaluate(
    async ({ base, key }) => {
      const asr = await window.studydesk.updateSettings({
        asr: {
          provider: 'openai-api',
          mode: 'offline',
          openai: { enabled: true, baseUrl: base, model: 'stub-model' }
        }
      });
      const llm = await window.studydesk.updateSettings({
        llm: { enabled: true, baseUrl: base, model: 'stub-model', apiKey: key }
      });
      return { asrOk: asr.ok, llmOk: llm.ok };
    },
    { base: baseUrl, key: FAKE_LLM_KEY }
  );
  expect(result).toEqual({ asrOk: true, llmOk: true });
}

async function setContentSize(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number
): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === size.url);
      if (win) win.setContentSize(size.width, size.height);
    },
    { width, height, url: page.url() }
  );
  await waitForSnapshot(
    app,
    (snap) =>
      Math.abs((snap.diagnostics.bounds?.window[0] ?? 0) - width) <= 2 &&
      snap.diagnostics.bounds?.hasDomBounds === true,
    { timeoutMs: 6_000, label: `window width ${width}` }
  );
}

async function readDraftPointer(
  userDataDir: string,
  taskId: string
): Promise<{ draftHash: string; draftGenerationSeq?: number; packId?: string | null } | null> {
  const file = path.join(userDataDir, 'store', 'drafts', `${taskId}.latest.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as {
    draftHash: string;
    draftGenerationSeq?: number;
    packId?: string | null;
  };
}

test.describe.configure({ timeout: 54_000 });

test('Round-2 integration 1: two entry buttons, policy coexistence, native occlusion modals, cross-window field merge and active lesson-switch snapshot', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-ui-policy-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const course = await (async () => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const lesson = u.searchParams.get('lesson') || '第 1 讲';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${lesson} · 跨模块合成课</title></head>
<body style="margin:0;background:#18253a;color:#f5efe6;font:24px sans-serif;padding:24px"><h2>${lesson}</h2>
<video id="v" muted loop autoplay playsinline></video>
<script>
const v=document.getElementById('v');
Object.defineProperty(v,'duration',{value:600,configurable:true});
v.currentTime=12; v.paused=false; v.play=()=>Promise.resolve();
</script></body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
      url: (lesson: string) =>
        `http://127.0.0.1:${port}/lesson?lesson=${encodeURIComponent(lesson)}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
    };
  })();
  const evidence: Record<string, unknown> = {};
  let app: ElectronApplication | null = null;
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      courseUrl: course.url('第 1 讲'),
      env: { HOME: path.join(tmpRoot, 'home'), NO_PROXY: '127.0.0.1,localhost' }
    });
    app = launched.app;
    const page = launched.page;
    page.setDefaultTimeout(8_000);
    await waitForSnapshot(
      app,
      (s) => s.state.plugins.length > 0 && s.state.plugins.every((p) => p.state === 'active'),
      { timeoutMs: 12_000, label: 'plugins active' }
    );

    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId('tasks-module')).toBeVisible();
    await expect(page.getByTestId('open-pipeline-modal')).toBeVisible();
    await expect(page.getByTestId('open-distill-strategy')).toBeVisible();

    await page.getByTestId('open-pipeline-modal').click();
    await expect(page.getByTestId('pipeline-modal')).toBeVisible();
    await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === false, {
      timeoutMs: 5_000,
      label: 'pipeline modal hides native view'
    });
    await page.screenshot({ path: path.join(SHOTS_DIR, 'int-r2-01-pipeline-modal-occlusion.png') });
    await page.getByTestId('pipeline-close').click();
    await expect(page.getByTestId('pipeline-modal')).toHaveCount(0);

    await page.getByTestId('open-distill-strategy').click();
    await expect(page.getByTestId('distill-strategy-modal')).toBeVisible();
    await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === false, {
      timeoutMs: 5_000,
      label: 'strategy modal hides native view'
    });
    await page.getByTestId('strategy-cancel').click();
    await expect(page.getByTestId('distill-strategy-modal')).toHaveCount(0);

    const detachPromise = app.waitForEvent('window', { timeout: 8_000 });
    await page.getByRole('button', { name: '独立窗口打开蒸馏池页' }).click();
    const queueWin = await detachPromise;
    await queueWin.waitForLoadState('domcontentloaded');
    queueWin.setDefaultTimeout(8_000);
    await queueWin.getByTestId('open-distill-strategy').waitFor({ state: 'visible' });

    await queueWin.getByTestId('open-distill-strategy').click();
    await queueWin.getByTestId('strategy-interval').fill('56');
    await queueWin.getByTestId('strategy-save').click();
    await expect(queueWin.getByTestId('distill-strategy-modal')).toHaveCount(0, { timeout: 5_000 });

    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-tab-ai').click();
    await page.getByTestId('open-advanced-distill').click();
    await expect(page.getByTestId('advanced-distill-modal')).toBeVisible();
    await page
      .locator('[data-testid="advanced-distill-modal"]')
      .getByLabel('帧跳灵敏度')
      .selectOption('high');
    await page
      .locator('[data-testid="advanced-distill-modal"]')
      .getByRole('button', { name: '完成' })
      .click();
    await page.getByTestId('save-ai-settings').click();
    await expect
      .poll(async () => {
        const s = await page.evaluate(() => window.studydesk.getSettings());
        return {
          interval: s.distill.defaultIntervalSeconds,
          sensitivity: s.distill.defaultSensitivity
        };
      })
      .toEqual({ interval: 56, sensitivity: 'high' });

    await queueWin.getByTestId('open-distill-strategy').click();
    await queueWin.getByTestId('strategy-interval').fill('24');
    await queueWin.getByTestId('strategy-save').click();
    await expect(queueWin.getByTestId('distill-strategy-modal')).toHaveCount(0, { timeout: 5_000 });
    await page.getByTestId('setting-auto-start-on-play').check();
    await page.getByTestId('save-ai-settings').click();
    await expect
      .poll(async () => {
        const s = await page.evaluate(() => window.studydesk.getSettings());
        return { interval: s.distill.defaultIntervalSeconds, autoStart: s.distill.autoStartOnPlay };
      })
      .toEqual({ interval: 24, autoStart: true });

    for (const pair of [
      ['asr', 'endpoint-test-button-asr', 'save-asr-settings'],
      ['ai', 'endpoint-test-button-llm', 'save-ai-settings'],
      ['kb', 'endpoint-test-button-embedding-footer', 'save-embedding-settings']
    ] as const) {
      await page.getByTestId(`settings-tab-${pair[0]}`).click();
      if (pair[0] === 'asr') {
        await page.getByTestId('asr-provider-openai-api').click();
      }
      const geometry = await page.evaluate(
        ({ testId, saveId }) => {
          const t = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
          const s = document.querySelector(`[data-testid="${saveId}"]`) as HTMLElement | null;
          if (!t || !s) return { found: false };
          const tb = t.getBoundingClientRect();
          const sb = s.getBoundingClientRect();
          return {
            found: true,
            heightDelta: Math.abs(tb.height - sb.height),
            centerDelta: Math.abs(tb.top + tb.height / 2 - (sb.top + sb.height / 2)),
            gap: sb.left - tb.right
          };
        },
        { testId: pair[1], saveId: pair[2] }
      );
      evidence[pair[1]] = geometry;
      expect(geometry.found).toBe(true);
      expect(geometry.heightDelta).toBeLessThanOrEqual(1);
      expect(geometry.centerDelta).toBeLessThanOrEqual(1);
    }

    await page.getByTestId('nav-workbench').click();
    await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === true, {
      timeoutMs: 6_000,
      label: 'native course restored on workbench'
    });
    await setContentSize(app, page, 980, 720);
    await page.getByTestId('btn-recent-lesson-notes').click();
    const notesOverlay = page.locator('.notes-modal-overlay').first();
    await expect(notesOverlay).toBeVisible({ timeout: 5_000 });
    await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === false, {
      timeoutMs: 5_000,
      label: 'notes modal hides native course in split view'
    });
    await page.screenshot({
      path: path.join(SHOTS_DIR, 'int-r2-02-notes-modal-narrow-occlusion.png')
    });
    await page.getByTestId('notes-modal-close').click();
    await expect(notesOverlay).toHaveCount(0, { timeout: 5_000 });
    await waitForSnapshot(app, (s) => s.diagnostics.bounds?.courseVisible === true, {
      timeoutMs: 6_000,
      label: 'native course restored after modal close'
    });

    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: false } })
    );
    const startA = await page.evaluate(
      (url) =>
        window.studydesk.startWebDistill({
          mode: 'auto_capture',
          url,
          detectionMode: 'scene',
          intervalSeconds: 56,
          captureAudio: false
        }),
      course.url('第 1 讲')
    );
    expect(startA.ok).toBe(true);
    const taskAId = startA.task!.id;
    await waitForSnapshot(
      app,
      (s) => s.state.autoCapture.active && s.state.autoCapture.taskId === taskAId,
      {
        timeoutMs: 6_000,
        label: 'auto capture A active'
      }
    );
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: true } })
    );
    await page.evaluate((url) => window.studydesk.openCourse(url), course.url('第 2 讲'));
    await page.waitForTimeout(800);
    const activeAfterSwitch = (await snapshot(app)).state.autoCapture;
    expect(activeAfterSwitch.active).toBe(true);
    expect(activeAfterSwitch.taskId).toBe(taskAId);
    expect(activeAfterSwitch.autoFinalizeOnLessonSwitch).toBe(false);

    await page.evaluate(() => window.studydesk.stopWebDistill());
    await waitForSnapshot(app, (s) => !s.state.autoCapture.active, { timeoutMs: 6_000 });
    await page.evaluate((url) => window.studydesk.openCourse(url), course.url('第 1 讲'));
    await page.waitForTimeout(300);
    const startB = await page.evaluate(
      (url) =>
        window.studydesk.startWebDistill({
          mode: 'auto_capture',
          url,
          detectionMode: 'hybrid',
          intervalSeconds: 56,
          captureAudio: false
        }),
      course.url('第 1 讲')
    );
    expect(startB.ok).toBe(true);
    const taskBId = startB.task!.id;
    await waitForSnapshot(
      app,
      (s) => s.state.autoCapture.active && s.state.autoCapture.taskId === taskBId,
      {
        timeoutMs: 6_000,
        label: 'auto capture B active with new snapshot'
      }
    );
    const snapB = (await snapshot(app)).state.autoCapture;
    expect(snapB.autoFinalizeOnLessonSwitch).toBe(true);
    expect(snapB.mode).toBe('hybrid');
    expect(snapB.intervalSeconds).toBe(56);
    await page.evaluate(() =>
      window.studydesk.updateSettings({ distill: { autoFinalizeOnLessonSwitch: false } })
    );
    await page.evaluate((url) => window.studydesk.openCourse(url), course.url('第 3 讲'));
    await waitForSnapshot(
      app,
      (s) => !s.state.autoCapture.active || s.state.autoCapture.taskId !== taskBId,
      { timeoutMs: 10_000, label: 'session B follows ON snapshot despite global OFF' }
    );

    evidence.coexistence = {
      buttonsBothVisible: true,
      intervalMergeResult: 24,
      sessionAStayedBoundOnGlobalFlip: activeAfterSwitch.taskId === taskAId,
      sessionBSnapshotMode: snapB.mode,
      sessionBIntervalSeconds: snapB.intervalSeconds,
      sessionBAutoFinalizedOnGlobalOff: true
    };
    writeEvidence('01-ui-policy-evidence.json', evidence);
    expect((await windowVisibility(app)).every((w) => !w.visible)).toBe(true);
    expect((await snapshot(app)).diagnostics.crashReports).toEqual([]);
    await queueWin.close().catch(() => undefined);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await course.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Round-2 integration 2: same 22-min task gap/retry/pipeline coexisting entries, private by default, explicit Vault single note, retry/manual race protection and draft versions', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-22m-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const videoPath = path.join(tmpRoot, 'synthetic-22m.mp4');
  generateSynthetic22mVideo(videoPath);
  const services = await startControlledServices((call) => (call === 3 ? 1 : call));
  let app: ElectronApplication | null = null;
  const evidence: Record<string, unknown> = {};
  let mcp: McpSession | null = null;
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: path.join(tmpRoot, 'home'), NO_PROXY: '127.0.0.1,localhost' }
    });
    app = launched.app;
    const page = launched.page;
    page.setDefaultTimeout(8_000);
    await waitForSnapshot(
      app,
      (s) => s.state.plugins.length > 0 && s.state.plugins.every((p) => p.state === 'active'),
      { timeoutMs: 12_000 }
    );
    await configureLoopbackModels(page, services.baseUrl);

    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-local-video-drawer').click();
    await page.getByTestId('local-video-path').fill(videoPath);
    await page.getByTestId('submit-local-video').click();

    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const tasks = await window.studydesk.listTasks();
            const task = tasks[0];
            if (!task) return null;
            return {
              status: task.status,
              chunks: task.audioChunkCount ?? 0,
              failed: task.failedAudioChunks ?? 0,
              segments: task.segmentCount ?? 0
            };
          }),
        { timeout: 20_000, intervals: [200, 400] }
      )
      .toEqual({ status: 'ready_for_agent', chunks: 11, failed: 1, segments: 10 });
    const taskId = await page.evaluate(async () => (await window.studydesk.listTasks())[0]!.id);
    const packId = await page.evaluate(
      async (id) => (await window.studydesk.listTasks()).find((t) => t.id === id)!.packId!,
      taskId
    );

    mcp = await connectLauncherMcp(userDataDir, path.join(tmpRoot, 'home-mcp'));
    const manifestGap = await mcp.callTool('get_manifest', { pack: packId });
    expect(
      (manifestGap.coverage as { transcript: { missing_ranges: number[][] } }).transcript
        .missing_ranges
    ).toEqual([[120, 240]]);
    const gapQuery = (await mcp.callTool('get_transcript', {
      pack: packId,
      start: 125,
      end: 239,
      limit: 50
    })) as unknown as { segments: unknown[]; total: number };
    expect(gapQuery.segments).toEqual([]);
    expect(gapQuery.total).toBe(0);
    const firstPage = (await mcp.callTool('get_transcript', {
      pack: packId,
      limit: 3
    })) as unknown as { cursor: string; transcript_version: string };

    await page.getByTestId('btn-inspect-task').first().click();
    await page.getByTestId('inspector-tab-transcripts').click();
    await expect(
      page.getByTestId('inspector-transcript-list').locator('.material-transcript-row')
    ).toHaveCount(10, { timeout: 6_000 });
    await page.screenshot({
      path: path.join(SHOTS_DIR, 'int-r2-03-22m-gap-10-segments.png')
    });
    await page.keyboard.press('Escape');
    await page
      .getByTestId('task-material-drawer')
      .waitFor({ state: 'hidden', timeout: 5_000 })
      .catch(() => undefined);

    const partialPipeline = await page.evaluate(() =>
      window.studydesk.savePipeline({
        name: '带缺口的私有初稿',
        steps: [
          { kind: 'ai_draft', enabled: true },
          { kind: 'write_vault', enabled: true }
        ]
      })
    );
    expect(partialPipeline.ok).toBe(true);
    await app.evaluate(() => {
      const mainFs = process.mainModule!.require('node:fs') as typeof fs;
      const link = mainFs.linkSync;
      mainFs.linkSync = (from, to) => {
        if (String(to).endsWith('.md')) {
          mainFs.linkSync = link;
          throw new Error('E2E exclusive link interrupted before write');
        }
        link(from, to);
      };
    });
    const partialRun = await page.evaluate((input) => window.studydesk.runPipeline(input), {
      taskId,
      pipelineId: partialPipeline.pipeline!.id
    });
    expect(partialRun.ok).toBe(false);
    expect(partialRun.error).toContain('E2E exclusive link interrupted before write');
    const partialDraft = await page.evaluate((id) => window.studydesk.readAiDraft(id), taskId);
    expect(partialDraft.requiresConfirm).toBe(true);
    expect(partialRun.run?.stepRuns.find((step) => step.kind === 'ai_draft')).toMatchObject({
      draftId: partialDraft.draftId,
      draftGenerationSeq: partialDraft.draftGenerationSeq
    });

    const audioDir = path.join(userDataDir, 'store', 'audio');
    let deletedSliceCount = 0;
    for (const day of fs.readdirSync(audioDir)) {
      const dayDir = path.join(audioDir, day);
      for (const name of fs.readdirSync(dayDir)) {
        if (name.includes('-asr-001') && name.endsWith('.wav')) {
          fs.unlinkSync(path.join(dayDir, name));
          deletedSliceCount += 1;
        }
      }
    }
    expect(deletedSliceCount).toBeGreaterThan(0);
    const asrBeforeRetry = services.asrFiles.length;
    services.setAsrFailure(false);
    await page.getByTestId('btn-run-offline-asr').click();
    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const t = (await window.studydesk.listTasks()).find((item) => item.id === id)!;
            return { failed: t.failedAudioChunks ?? 0, segments: t.segmentCount ?? 0 };
          }, taskId),
        { timeout: 15_000, intervals: [200, 300] }
      )
      .toEqual({ failed: 0, segments: 11 });
    const retryAsrCalls = services.asrFiles.slice(asrBeforeRetry);
    expect(retryAsrCalls).toHaveLength(1);
    const refreshed = await page.evaluate(async (id) => {
      const task = (await window.studydesk.listTasks()).find((row) => row.id === id)!;
      return { packId: task.packId, generationSeq: task.draftGenerationSeq ?? 0 };
    }, taskId);
    expect(refreshed.packId).toBe(packId);
    expect(refreshed.generationSeq).toBeGreaterThan(partialDraft.draftGenerationSeq!);
    const stale = await page.evaluate(
      async ({ id, preview, runId }) => {
        const publish = await window.studydesk.publishAiDraft({
          taskId: id,
          expectedDraftHash: preview.draftHash,
          expectedDraftId: preview.draftId
        });
        const retry = await window.studydesk.retryPipelineRun(runId);
        return { publish, retry };
      },
      { id: taskId, preview: partialDraft, runId: partialRun.run!.id }
    );
    expect(stale.publish).toMatchObject({ ok: false, staleDraft: true });
    expect(stale.retry.ok).toBe(false);
    expect(stale.retry.error).toContain('草稿已失效');
    expect(services.chatCalls).toBe(1);

    const staleAfterManual = (await mcp.callTool('get_transcript', {
      pack: packId,
      cursor: firstPage.cursor,
      limit: 3
    })) as unknown as { stale_cursor: boolean };
    expect(staleAfterManual.stale_cursor).toBe(true);

    let cursor: string | null = null;
    let nextOffset: number | null = 0;
    const afterManualSegments: Array<{ start: number; end: number; text: string }> = [];
    do {
      const pageData = (await mcp.callTool('get_transcript', {
        pack: packId,
        limit: 4,
        ...(cursor ? { cursor } : { offset: nextOffset ?? 0 })
      })) as unknown as {
        stale_cursor: boolean;
        cursor: string | null;
        next_offset: number | null;
        segments: Array<{ start: number; end: number; text: string }>;
      };
      expect(pageData.stale_cursor).toBe(false);
      afterManualSegments.push(...pageData.segments);
      nextOffset = pageData.next_offset;
      cursor = pageData.cursor;
    } while (nextOffset !== null || cursor !== null);
    expect(afterManualSegments).toHaveLength(11);
    expect(afterManualSegments.map((s) => s.start)).toEqual(
      Array.from({ length: 11 }, (_, i) => i * 120)
    );
    expect(afterManualSegments[10]!.end).toBe(1320);

    await page.getByTestId('open-pipeline-modal').click();
    await expect(page.getByTestId('pipeline-modal')).toBeVisible();
    await page.getByTestId('pipeline-select').selectOption('pipeline-private-draft');
    await page.getByTestId('pipeline-task-select').selectOption(taskId);
    await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过', {
      timeout: 6_000
    });
    await expect(page.getByTestId('pipeline-private-note')).toBeVisible();
    await page.getByTestId('pipeline-run').click();
    await expect(page.getByTestId('pipeline-run-status')).toHaveText('已完成', {
      timeout: 15_000
    });
    const vaultMdFiles = (dir: string): string[] => {
      if (!fs.existsSync(dir)) return [];
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...vaultMdFiles(full));
        else if (entry.name.endsWith('.md')) out.push(full);
      }
      return out;
    };
    expect(vaultMdFiles(vaultDir)).toHaveLength(0);
    const ptrPrivate = await readDraftPointer(userDataDir, taskId);
    expect(ptrPrivate?.draftHash).toBeTruthy();

    await page.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
    await expect(page.getByTestId('pipeline-write-warning')).toBeVisible();
    await page.getByTestId('pipeline-task-select').selectOption(taskId);
    await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过', {
      timeout: 6_000
    });

    const opened = await page.evaluate(() => window.studydesk.openModuleWindow('tasks'));
    expect(opened.ok).toBe(true);
    let secondWindow: Page | undefined;
    for (let i = 0; i < 80; i += 1) {
      const found = app.windows().find((w) => w !== page && w.url().includes('index.html'));
      if (found) {
        await found.waitForLoadState('domcontentloaded');
        secondWindow = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!secondWindow) throw new Error('second window did not appear');
    secondWindow.setDefaultTimeout(8_000);

    const chatsBeforeWriteRun = services.chatCalls;
    services.setHoldNextChat(true);
    const writeRunPromise = page.evaluate(
      ({ pipelineId, taskId: id }) => window.studydesk.runPipeline({ pipelineId, taskId: id }),
      { pipelineId: 'pipeline-write-vault', taskId }
    );
    for (let i = 0; i < 100 && services.pendingChatCount() < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(services.pendingChatCount()).toBe(1);
    const runningRunId = (await snapshot(app)).state.pipelineRuns?.find(
      (r) => r.taskId === taskId && r.status === 'running'
    )?.id;
    expect(runningRunId).toBeTruthy();

    const concurrentManual = await secondWindow.evaluate(
      async (input) => {
        const [draft, asr, pub, run, retry] = await Promise.all([
          window.studydesk.generateAiDraft(input.taskId),
          window.studydesk.runOfflineAsr(input.taskId),
          window.studydesk.publishAiDraft({
            taskId: input.taskId,
            expectedDraftHash: 'b'.repeat(64)
          }),
          window.studydesk.runPipeline({
            pipelineId: 'pipeline-write-vault',
            taskId: input.taskId
          }),
          window.studydesk.retryPipelineRun(input.activeRunId)
        ]);
        return {
          draftOk: draft.ok,
          asrOk: asr.ok,
          pubOk: pub.ok,
          runOk: run.ok,
          retryOk: retry.ok,
          errors: [draft.error, asr.error, pub.error, run.error, retry.error]
        };
      },
      { taskId, activeRunId: runningRunId! }
    );
    expect(concurrentManual.draftOk).toBe(false);
    expect(concurrentManual.asrOk).toBe(false);
    expect(concurrentManual.pubOk).toBe(false);
    expect(concurrentManual.runOk).toBe(false);

    expect(services.releaseNextChat()).toBe(true);
    const writeRunResult = await writeRunPromise;
    expect(writeRunResult.ok).toBe(true);
    expect(writeRunResult.run?.status).toBe('succeeded');
    expect(writeRunResult.run?.packId).toBe(packId);
    const publishedDraft = writeRunResult.run?.stepRuns.find((step) => step.kind === 'ai_draft');
    expect(publishedDraft?.draftHash).toBe(partialDraft.draftHash);
    expect(publishedDraft?.draftId).toBeTruthy();
    expect(publishedDraft?.draftId).not.toBe(partialDraft.draftId);

    const notesAfterFirstWrite = vaultMdFiles(vaultDir);
    expect(notesAfterFirstWrite).toHaveLength(1);
    const writtenNoteBytes = fs.readFileSync(notesAfterFirstWrite[0]!);
    const chatsAfterFirstWrite = services.chatCalls;
    expect(chatsAfterFirstWrite).toBe(chatsBeforeWriteRun + 1);
    const ptrAfterWrite = await readDraftPointer(userDataDir, taskId);
    expect(ptrAfterWrite?.draftHash).not.toBe(ptrPrivate!.draftHash);

    const postWriteRaces = await Promise.all([
      secondWindow.evaluate(
        async (input) => {
          const r1 = await window.studydesk.retryPipelineRun(input.runId);
          const r2 = await window.studydesk.generateAiDraft(input.taskId);
          const r3 = await window.studydesk.runOfflineAsr(input.taskId);
          const r4 = await window.studydesk.publishAiDraft({
            taskId: input.taskId,
            expectedDraftHash: input.hash
          });
          return {
            retryOk: r1.ok,
            draftOk: r2.ok,
            asrOk: r3.ok,
            pubOk: r4.ok,
            pubRelPath: r4.relPath ?? null
          };
        },
        {
          runId: writeRunResult.run!.id,
          taskId,
          hash: ptrAfterWrite!.draftHash
        }
      ),
      page.evaluate(async (id) => {
        const r = await window.studydesk.runPipeline({
          pipelineId: 'pipeline-write-vault',
          taskId: id
        });
        return r.ok;
      }, taskId)
    ]);
    const [manualPost, pipelinePostOk] = postWriteRaces;
    expect(pipelinePostOk).toBe(false);
    expect(typeof manualPost).not.toBe('boolean');
    if (typeof manualPost !== 'boolean') {
      expect(manualPost.retryOk).toBe(false);
      expect(manualPost.draftOk).toBe(false);
      expect(manualPost.asrOk).toBe(false);
      if (manualPost.pubOk) {
        expect(manualPost.pubRelPath).toBeTruthy();
        expect(vaultMdFiles(vaultDir).some((p) => p.endsWith(manualPost.pubRelPath!))).toBe(true);
      }
    }
    expect(vaultMdFiles(vaultDir)).toHaveLength(1);
    expect(fs.readFileSync(notesAfterFirstWrite[0]!).equals(writtenNoteBytes)).toBe(true);
    expect(services.chatCalls).toBe(chatsAfterFirstWrite);
    expect(
      await page.evaluate(
        async (id) => (await window.studydesk.listTasks()).find((t) => t.id === id)?.status,
        taskId
      )
    ).toBe('distilled');

    const staleCheck2 = (await mcp.callTool('get_transcript', {
      pack: packId,
      cursor: firstPage.cursor,
      limit: 3
    })) as unknown as { stale_cursor: boolean };
    expect(staleCheck2.stale_cursor).toBe(true);

    evidence.summary = {
      taskId,
      packId,
      gapMissingRanges: [[120, 240]],
      gapQuery125to239Total: gapQuery.total,
      retryNewAsrCalls: retryAsrCalls,
      samePackAfterRetry: refreshed.packId === packId,
      draftGenerationBeforeRetry: partialDraft.draftGenerationSeq,
      draftGenerationAfterRetry: refreshed.generationSeq,
      stalePreviewRejected: stale.publish.staleDraft,
      stalePipelineRejected: !stale.retry.ok,
      sameBodyNewDraftPublished: publishedDraft?.draftHash === partialDraft.draftHash,
      staleCursorAfterManualRetry: staleAfterManual.stale_cursor,
      segmentsAfterManualRetry: afterManualSegments.length,
      lastSegmentEnd: afterManualSegments[10]!.end,
      vaultNotesAfterPrivatePipeline: 0,
      draftHashPrivate: ptrPrivate!.draftHash,
      draftHashExplicitWrite: ptrAfterWrite!.draftHash,
      draftGenerationSeqPrivate: ptrPrivate!.draftGenerationSeq ?? null,
      draftGenerationSeqExplicitWrite: ptrAfterWrite!.draftGenerationSeq ?? null,
      concurrentManualDuringPipeline: concurrentManual,
      postWriteRaces,
      vaultNotesAfterAllRaces: vaultMdFiles(vaultDir).length,
      noteBytesUnchangedAfterRaces: true,
      llmCallsForSingleExplicitPublish: chatsAfterFirstWrite - chatsBeforeWriteRun
    };
    writeEvidence('02-22m-pipeline-race-evidence.json', evidence);
    expect((await snapshot(app)).diagnostics.crashReports).toEqual([]);
    await secondWindow.close().catch(() => undefined);
    await mcp.close();
    mcp = null;
  } finally {
    if (mcp) await mcp.close();
    if (app) await app.close().catch(() => undefined);
    await services.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Round-2 integration 3: static 22-min dedup keeps surviving card frames readable after UI frame deletion, and same-content external notes are not overwritten', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-dedup-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const videoPath = path.join(tmpRoot, 'static-22m.mp4');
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
      'color=c=navy:s=320x180:r=1:d=1320',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=16000:cl=mono:d=1320',
      '-c:v',
      'mpeg4',
      '-q:v',
      '8',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      videoPath
    ],
    { timeout: 30_000, encoding: 'utf8' }
  );
  expect(ff.status).toBe(0);
  let app: ElectronApplication | null = null;
  let mcp: McpSession | null = null;
  try {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: path.join(tmpRoot, 'home'), NO_PROXY: '127.0.0.1,localhost' }
    });
    app = launched.app;
    const page = launched.page;
    page.setDefaultTimeout(8_000);
    await waitForSnapshot(
      app,
      (s) => s.state.plugins.length > 0 && s.state.plugins.every((p) => p.state === 'active'),
      { timeoutMs: 12_000 }
    );
    await page.evaluate(async () => {
      await window.studydesk.updateSettings({
        asr: {
          provider: 'openai-api',
          mode: 'offline',
          openai: { enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'none' }
        }
      });
    });

    // Submit static video through UI with runAsr=false so it settles without ASR errors.
    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-local-video-drawer').click();
    await page.getByTestId('local-video-path').fill(videoPath);
    await page.locator('[data-testid="local-video-modal"] select').selectOption('interval');
    await page.locator('[data-testid="local-video-modal"] input[type="checkbox"]').uncheck();
    await page.getByTestId('submit-local-video').click();

    const taskId = await (async () => {
      for (let i = 0; i < 80; i += 1) {
        const t = await page.evaluate(async () => {
          const tasks = await window.studydesk.listTasks();
          const first = tasks[0];
          return first && (first.audioChunkCount ?? 0) === 11 && first.status !== 'preparing'
            ? first.id
            : null;
        });
        if (t) return t;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('static task did not reach 11 chunks');
    })();

    const frameSnapshot = await page.evaluate(async (id) => {
      const snap = await window.studydesk.tasks.inspect(id);
      return {
        frames: (snap.frames ?? []).map((f: { cardId: string; anchorSeconds?: number }) => ({
          cardId: f.cardId,
          anchorSeconds: f.anchorSeconds ?? 0
        })),
        total: snap.totalFrames ?? (snap.frames ?? []).length
      };
    }, taskId);
    expect(frameSnapshot.frames.length).toBeGreaterThan(100);

    const { DatabaseSync } = await import('node:sqlite');
    const dbRead = new DatabaseSync(path.join(userDataDir, 'store', 'studydesk.db'), {
      readOnly: true
    });
    const imageRels = dbRead
      .prepare('SELECT DISTINCT image FROM cards ORDER BY image')
      .all()
      .map((row) => String((row as { image: string }).image));
    dbRead.close();
    expect(imageRels.length).toBe(1);
    const sharedImageAbs = path.join(userDataDir, 'store', imageRels[0]!);
    expect(fs.existsSync(sharedImageAbs)).toBe(true);
    const sharedPngHashBefore = fs.readFileSync(sharedImageAbs);
    const decodedPng = PNG.sync.read(sharedPngHashBefore);
    expect(decodedPng.width).toBeGreaterThan(0);

    // Delete the first card through the real TaskMaterialDrawer UI (two-step delete).
    const victimId = frameSnapshot.frames[0]!.cardId;
    await page.getByTestId('btn-inspect-task').first().click();
    await page.getByTestId('inspector-tab-frames').click();
    await expect(page.getByTestId(`gallery-frame-card`).first()).toBeVisible();
    await page
      .getByRole('button', { name: /移除 .* 画面/ })
      .first()
      .click();
    const popover = page.locator('[data-testid^="delete-popover-"]').first();
    await expect(popover).toBeVisible();
    await popover.getByRole('button', { name: '确认删帧' }).click();
    await expect
      .poll(async () =>
        page.evaluate(async (id) => {
          const cards = (await window.studydesk.getSnapshot()).cards;
          return cards.some((c: { id: string }) => c.id === id);
        }, victimId)
      )
      .toBe(false);

    expect(fs.existsSync(sharedImageAbs)).toBe(true);
    expect(fs.readFileSync(sharedImageAbs).equals(sharedPngHashBefore)).toBe(true);

    // Verify remaining cards' frame bytes are retrievable over real MCP stdio get_frame_at / artifact.
    const packId = await page.evaluate(
      async (id) => (await window.studydesk.listTasks()).find((t) => t.id === id)!.packId!,
      taskId
    );
    mcp = await connectLauncherMcp(userDataDir, path.join(tmpRoot, 'home-mcp'));
    const scenes = (await mcp.callTool('list_scenes', { pack: packId })) as {
      scenes: Array<{ card_id: string; sampled_at: number }>;
    };
    expect(scenes.scenes.length).toBe(frameSnapshot.frames.length - 1);
    const secondTarget = scenes.scenes[1]!;
    const frameAt = (await mcp.callTool('get_frame_at', {
      pack: packId,
      t: secondTarget.sampled_at,
      card_id: secondTarget.card_id
    })) as { card_id: string; artifact?: { sha256: string } };
    expect(frameAt.card_id).toBe(secondTarget.card_id);
    const lastFrame = (await mcp.callTool('get_frame_at', {
      pack: packId,
      t: 1318,
      card_id: scenes.scenes[scenes.scenes.length - 1]!.card_id
    })) as { card_id: string };
    expect(lastFrame.card_id).toBe(scenes.scenes[scenes.scenes.length - 1]!.card_id);
    await mcp.close();
    mcp = null;

    // Same-content external note in the same target path: external write then pipeline must not overwrite.
    const extRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-ext-'));
    let task2App: ElectronApplication | null = null;
    try {
      // Use current app with a pre-existing note at its target path via a fresh task seeded into a new temp instance.
      await app.close();
      app = null;
      const { StudyStore } = await import('../../src/entities/store/studyStore');
      const { TaskStore } = await import('../../src/core/taskStore');
      const seedStore = new StudyStore(path.join(userDataDir, 'store'));
      seedStore.init();
      const seedTasks = new TaskStore(seedStore.dbPath);
      seedTasks.init();
      const day = new Date().toISOString().slice(0, 10);
      const subject = '合成外部';
      const courseTitle = '同内容保护课';
      const lesson = '外部同内容讲次';
      const sourceUrl = 'https://example.invalid/external-same-content';
      const { packIdFor } = await import('../../src/entities/vpm/pack');
      const packB = packIdFor(day, courseTitle, sourceUrl);
      const seededTask = seedTasks.createTask({
        id: 'task_external_same_content',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        subject,
        course: courseTitle,
        title: lesson,
        lesson,
        packId: packB,
        day,
        sourceUrl,
        durationSeconds: 60,
        frameCount: 1,
        segmentCount: 1
      });
      seedStore.saveCard({
        id: 'external-same-card-1',
        day,
        created: `${day}T10:00:00+08:00`,
        course: courseTitle,
        courseUrl: sourceUrl,
        anchorSeconds: 5,
        width: 320,
        height: 180,
        png: sharedPngHashBefore,
        durationSeconds: 60,
        transcript: [{ time: 5, text: '外部笔记保护测试转写' }],
        transcriptSource: 'captions',
        transcriptTimeBase: 'course_absolute'
      });
      seedTasks.close();
      seedStore.close();
      expect(seededTask.id).toBe('task_external_same_content');

      const fakeLlm = await startControlledServices();
      try {
        const relaunch = await launchApp({ vaultDir, userDataDir });
        app = relaunch.app;
        task2App = app;
        const page2 = relaunch.page;
        page2.setDefaultTimeout(8_000);
        const targetRel = `notes/${subject}/${courseTitle}/${lesson}.md`;
        const targetAbs = path.join(vaultDir, ...targetRel.split('/'));
        const externalMarkdown = [
          '---',
          'studydesk: note',
          'subject: 合成外部',
          'course: 同内容保护课',
          '---',
          '',
          '# 外部同内容保护正文',
          '',
          '这是外部已存在的笔记正文，不能被流水线自动覆盖。外部标记行 001。',
          ''
        ].join('\n');
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.writeFileSync(targetAbs, externalMarkdown, 'utf8');
        const beforeBytes = fs.readFileSync(targetAbs);

        await configureLoopbackModels(page2, fakeLlm.baseUrl);
        await page2.getByTestId('nav-tasks').click();
        await page2.getByTestId('open-pipeline-modal').click();
        await page2.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
        await page2.getByTestId('pipeline-task-select').selectOption('task_external_same_content');
        await expect(page2.getByTestId('pipeline-issue').first()).toContainText('目标笔记已存在');
        await expect(page2.getByTestId('pipeline-run')).toBeDisabled();

        // Attempt direct MCP / pipeline publish against an existing external note at target path.
        const mcp2 = await connectLauncherMcp(userDataDir, path.join(extRoot, 'home-mcp'));
        const writeAttempt = await mcp2.callTool('write_note', {
          subject,
          course: courseTitle,
          lesson,
          taskId: 'task_external_same_content',
          packId: packB,
          body: '外部尝试改写后的正文，绝不应落盘覆盖。',
          organizedBy: 'external-agent'
        });
        expect(writeAttempt.ok).toBe(false);
        expect(String(writeAttempt.error ?? '')).toContain('exists');
        // Even identical body must not overwrite (no distill_task_id binding on external note).
        const identicalBodyAttempt = await mcp2.callTool('write_note', {
          subject,
          course: courseTitle,
          lesson,
          taskId: 'task_external_same_content',
          packId: packB,
          body: '这是外部已存在的笔记正文，不能被流水线自动覆盖。外部标记行 001。',
          organizedBy: 'external-agent'
        });
        expect(identicalBodyAttempt.ok).toBe(false);
        await mcp2.close();
        expect(fs.readFileSync(targetAbs).equals(beforeBytes)).toBe(true);
        expect(fakeLlm.chatCalls).toBe(0);

        writeEvidence('03-static-dedup-and-external-note-evidence.json', {
          staticCardFramesBefore: frameSnapshot.frames.length,
          uniqueImageFilesOnDisk: imageRels.length,
          deletedCardId: victimId,
          sharedPngStillOnDiskAfterDelete: fs.existsSync(sharedImageAbs),
          remainingSceneCountAfterDelete: scenes.scenes.length,
          survivingFrameFetchCardId: frameAt.card_id,
          lastFrameFetchCardId: lastFrame.card_id,
          externalNoteBytesPreserved: true,
          pipelineRefusedByVaultTargetExists: true,
          llmCallsForRefusedExternalNote: fakeLlm.chatCalls
        });
        await fakeLlm.close();
        await app.close();
        app = null;
        task2App = null;
      } finally {
        if (task2App) await task2App.close().catch(() => undefined);
      }
    } finally {
      fs.rmSync(extRoot, { recursive: true, force: true });
    }
  } finally {
    if (mcp) await mcp.close();
    if (app) await app.close().catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

async function runMcpCliCheckInTemp(
  userDataDir: string,
  homeDir: string
): Promise<{ code: number | null; output: string }> {
  const result = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'mcp.mjs'), '--check'],
    {
      cwd: tmpCwd(),
      encoding: 'utf8',
      timeout: 45_000,
      env: {
        HOME: homeDir,
        STUDYDESK_USER_DATA: userDataDir,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        all_proxy: ''
      }
    }
  );
  return {
    code: result.status,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  };
}

function tmpCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-mcp-cwd-'));
  return dir;
}

test('Round-2 integration 4: real Electron SIGKILL before Vault write and after Vault write then restart UI recovery; 501-segment MCP stdio pagination', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-sigkill-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const homeDir = path.join(tmpRoot, 'home');
  const services = await startControlledServices();
  services.setAsrFailure(false);
  let app: ElectronApplication | null = null;
  const evidence: Record<string, unknown> = { cases: [] };
  const cases = evidence.cases as Array<Record<string, unknown>>;

  const listVaultNotes = (): string[] => {
    if (!fs.existsSync(vaultDir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
      const full = path.join(vaultDir, entry.name);
      if (entry.isDirectory()) out.push(...listDirNotes(full));
      else if (entry.name.endsWith('.md')) out.push(full);
    }
    return out;
  };
  const listDirNotes = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listDirNotes(full));
      else if (entry.name.endsWith('.md')) out.push(full);
    }
    return out;
  };

  const seedTaskAndCard = async (taskId: string, lesson: string, with501?: boolean) => {
    return seedTaskAndCardIn(userDataDir, taskId, lesson, with501 ?? false);
  };
  const seedTaskAndCardIn = async (
    targetUserDataDir: string,
    taskId: string,
    lesson: string,
    with501 = true
  ) => {
    const { StudyStore } = await import('../../src/entities/store/studyStore');
    const { TaskStore } = await import('../../src/core/taskStore');
    const { packIdFor } = await import('../../src/entities/vpm/pack');
    const store = new StudyStore(path.join(targetUserDataDir, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const day = new Date().toISOString().slice(0, 10);
    const subject = '强杀恢复';
    const course = 'SIGKILL 恢复合成课';
    const sourceUrl = `https://example.invalid/${taskId}`;
    const packId = packIdFor(day, course, sourceUrl);
    tasks.createTask({
      id: taskId,
      kind: 'manual_notes',
      status: 'ready_for_agent',
      subject,
      course,
      title: lesson,
      lesson,
      packId,
      day,
      sourceUrl,
      durationSeconds: with501 ? 1320 : 60,
      frameCount: 1,
      segmentCount: with501 ? 501 : 1
    });
    const p = new PNG({ width: 32, height: 24 });
    p.data.fill(180);
    const png = PNG.sync.write(p);
    if (with501) {
      const wavRel = store.writeAudio(
        day,
        `${taskId}-full-wav`,
        Buffer.alloc(44 + 16000 * 2 * 60, 0),
        'wav'
      );
      for (let i = 0; i < 501; i += 1) {
        store.saveCard({
          id: `${taskId}-card-${String(i).padStart(3, '0')}`,
          day,
          created: `${day}T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}+08:00`,
          course,
          courseUrl: sourceUrl,
          anchorSeconds: i * 2,
          width: 32,
          height: 24,
          png,
          durationSeconds: 1002,
          audio: i === 0 ? wavRel : null,
          audioWindowStart: i * 2,
          audioDurationSeconds: 2,
          transcript: [{ time: i * 2, text: `第${i + 1}段合成转写`, timeEstimated: true }],
          transcriptSource: 'openai-api:stub',
          transcriptTimeBase: 'course_absolute',
          transcriptStatus: 'ok'
        });
      }
    } else {
      store.saveCard({
        id: `${taskId}-card-0`,
        day,
        created: `${day}T10:00:00+08:00`,
        course,
        courseUrl: sourceUrl,
        anchorSeconds: 0,
        width: 32,
        height: 24,
        png,
        durationSeconds: 60,
        audio: null,
        transcript: [{ time: 5, text: '正常已转写内容，流水线转写步骤直接跳过' }],
        transcriptSource: 'captions',
        transcriptTimeBase: 'course_absolute',
        transcriptStatus: 'ok'
      });
    }
    tasks.close();
    store.close();
    return { taskId, packId, lesson, subject, course };
  };

  const launchMain = async () => {
    const launched = await launchApp({
      vaultDir,
      userDataDir,
      env: { HOME: homeDir, NO_PROXY: '127.0.0.1,localhost' }
    });
    app = launched.app;
    launched.page.setDefaultTimeout(8_000);
    await waitForSnapshot(
      app,
      (s) => s.state.plugins.length > 0 && s.state.plugins.every((p) => p.state === 'active'),
      { timeoutMs: 12_000 }
    );
    await configureLoopbackModels(launched.page, services.baseUrl);
    return launched;
  };

  const triggerKillDuringPipeline = async (
    taskId: string,
    mode: 'before_write' | 'after_write'
  ) => {
    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      app!.process().once('exit', (code, signal) => resolve({ code, signal }));
    });
    await app!.evaluate(
      (_electron, params) => {
        const p = process as unknown as {
          mainModule?: {
            require: (id: string) => unknown;
            constructor: { _cache: Record<string, { exports: Record<string, unknown> }> };
          };
        };
        const cache = p.mainModule!.constructor._cache;
        const journalKey = Object.keys(cache).find((k) =>
          k.endsWith('plugins/video-distill/vaultPublishJournal.js')
        );
        if (!journalKey) throw new Error('journal module missing in cache');
        const journal = cache[journalKey]!.exports as {
          writeVaultPublishIntent: (...args: unknown[]) => unknown;
          writeVaultPublishReceipt: (...args: unknown[]) => unknown;
        };
        if (params.mode === 'before_write') {
          const original = journal.writeVaultPublishIntent;
          journal.writeVaultPublishIntent = function (...args: unknown[]) {
            const out = original.apply(this, args);
            const intent = args[1] as { taskId: string };
            if (intent?.taskId === params.taskId) {
              process.kill(process.pid, 'SIGKILL');
            }
            return out;
          };
        } else {
          const originalReceipt = journal.writeVaultPublishReceipt;
          journal.writeVaultPublishReceipt = function (...args: unknown[]) {
            // Vault file has already been written before receipt is persisted.
            process.kill(process.pid, 'SIGKILL');
            return originalReceipt.apply(this, args);
          };
        }
      },
      { taskId, mode }
    );

    const page = app!.windows().find((w) => w.url().includes('index.html'))!;
    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('open-pipeline-modal').click();
    await page.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
    await page.getByTestId('pipeline-task-select').selectOption(taskId);
    await expect(page.getByTestId('pipeline-validation')).toContainText('前置条件通过', {
      timeout: 6_000
    });
    await page.getByTestId('pipeline-run').click();
    const exitInfo = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`SIGKILL did not occur for ${mode}`)), 15_000)
      )
    ]);
    app = null;
    return exitInfo;
  };

  try {
    // Case A: kill AFTER intent persisted, BEFORE Vault file written.
    await seedTaskAndCard('task_kill_before', '写入前强杀讲次');
    await launchMain();
    const beforeExit = await triggerKillDuringPipeline('task_kill_before', 'before_write');
    expect(beforeExit.signal).toBe('SIGKILL');
    expect(listVaultNotes()).toHaveLength(0);

    const relaunchA = await launchMain();
    const pageA = relaunchA.page;
    await pageA.getByTestId('nav-tasks').click();
    await pageA.getByTestId('open-pipeline-modal').click();
    await pageA.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
    await pageA.getByTestId('pipeline-task-select').selectOption('task_kill_before');
    await expect(pageA.getByTestId('pipeline-retry')).toBeVisible({ timeout: 6_000 });
    const llmBeforeRetryA = services.chatCalls;
    await pageA.getByTestId('pipeline-retry').click();
    await expect(pageA.getByTestId('pipeline-run-status')).toHaveText('已完成', {
      timeout: 15_000
    });
    expect(listVaultNotes()).toHaveLength(1);
    const notesAfterA = await pageA.evaluate(async (id) => {
      const tasks = await window.studydesk.listTasks();
      return tasks.find((t) => t.id === id)?.status;
    }, 'task_kill_before');
    expect(notesAfterA).toBe('distilled');
    cases.push({
      name: 'SIGKILL after publish intent before Vault write',
      signal: beforeExit.signal,
      vaultFilesImmediatelyAfterKill: 0,
      uiRetryStatus: '已完成',
      llmCallsDuringRetry: services.chatCalls - llmBeforeRetryA,
      taskStatusAfterRetry: notesAfterA,
      vaultNoteCountAfterRetry: 1
    });

    // Case B: kill AFTER Vault link() persisted, BEFORE publish receipt persisted.
    await seedTaskAndCard('task_kill_after', '写入后强杀讲次');
    await pageA.keyboard.press('Escape').catch(() => undefined);
    const beforeExitB = await triggerKillDuringPipeline('task_kill_after', 'after_write');
    expect(beforeExitB.signal).toBe('SIGKILL');
    const notesRightAfterKillB = listVaultNotes();
    expect(notesRightAfterKillB).toHaveLength(2);
    const noteBPath = notesRightAfterKillB.find((p) => p.includes('写入后强杀讲次'))!;
    const noteBBytes = fs.readFileSync(noteBPath);

    const relaunchB = await launchMain();
    const pageB = relaunchB.page;
    const llmBeforeRetryB = services.chatCalls;
    await pageB.getByTestId('nav-tasks').click();
    await pageB.getByTestId('open-pipeline-modal').click();
    await pageB.getByTestId('pipeline-select').selectOption('pipeline-write-vault');
    await pageB.getByTestId('pipeline-task-select').selectOption('task_kill_after');
    await expect(pageB.getByTestId('pipeline-retry')).toBeVisible({ timeout: 6_000 });
    await pageB.getByTestId('pipeline-retry').click();
    await expect(pageB.getByTestId('pipeline-run-status')).toHaveText('已完成', {
      timeout: 15_000
    });
    const statusAfterB = await pageB.evaluate(async () => {
      const tasks = await window.studydesk.listTasks();
      return tasks.find((t) => t.id === 'task_kill_after')?.status;
    });
    expect(statusAfterB).toBe('distilled');
    expect(fs.readFileSync(noteBPath).equals(noteBBytes)).toBe(true);
    expect(listVaultNotes()).toHaveLength(2);
    expect(services.chatCalls).toBe(llmBeforeRetryB);
    cases.push({
      name: 'SIGKILL after Vault link() before receipt write',
      signal: beforeExitB.signal,
      vaultFileAlreadyPresentAtKill: true,
      uiRetryStatus: '已完成',
      llmCallsDuringRetry: services.chatCalls - llmBeforeRetryB,
      noteBytesUnchanged: true,
      taskStatusAfterRetry: statusAfterB,
      vaultNoteCountAfterRetry: 2
    });
    // Case C: 501 segments paged via real mcp.mjs stdio launcher and notes-mcp-server.
    await app!.close();
    app = null;
    const root501 = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-int-r2-501-only-'));
    try {
      const seeded501 = await seedTaskAndCardIn(
        path.join(root501, 'userdata'),
        'task_501_pack',
        '501段分页讲次'
      );
      const launched501 = await launchApp({
        vaultDir: path.join(root501, 'vault'),
        userDataDir: path.join(root501, 'userdata'),
        env: { HOME: path.join(root501, 'home'), NO_PROXY: '127.0.0.1,localhost' }
      });
      app = launched501.app;
      await waitForSnapshot(
        app,
        (s) => s.state.plugins.length > 0 && s.state.plugins.every((p) => p.state === 'active'),
        { timeoutMs: 12_000 }
      );
      const mcp501 = await connectLauncherMcp(
        path.join(root501, 'userdata'),
        path.join(root501, 'home')
      );
      let cursor: string | null = null;
      let nextOffset: number | null = 0;
      let pageCount = 0;
      const indices: number[] = [];
      do {
        const res = (await mcp501.callTool('get_transcript', {
          pack: seeded501.packId,
          limit: 5,
          ...(cursor ? { cursor } : { offset: nextOffset ?? 0 })
        })) as unknown as {
          next_offset: number | null;
          cursor: string | null;
          stale_cursor: boolean;
          segment_refs: Array<{ index: number }>;
        };
        expect(res.stale_cursor).toBe(false);
        pageCount += 1;
        for (const ref of res.segment_refs) indices.push(ref.index);
        nextOffset = res.next_offset;
        cursor = nextOffset !== null ? res.cursor : null;
      } while (nextOffset !== null);
      expect(pageCount).toBe(101);
      expect(indices).toHaveLength(501);
      expect(indices[0]).toBe(0);
      expect(indices[500]).toBe(500);
      await mcp501.close();

      const checkResult = await runMcpCliCheckInTemp(
        path.join(root501, 'userdata'),
        path.join(root501, 'home')
      );
      expect(checkResult.code, checkResult.output.slice(-1200)).toBe(0);
      expect(checkResult.output).toContain('101 页');
      expect(checkResult.output).toContain('共 501 段');
      evidence.mcp501 = {
        stdioLauncherPages: pageCount,
        segmentCount: indices.length,
        firstIndex: indices[0],
        lastIndex: indices[500],
        mcpCheckExitCode: checkResult.code,
        mcpCheckTail: checkResult.output.split('\n').filter(Boolean).slice(-8)
      };
      writeEvidence('04-sigkill-and-501-mcp-evidence.json', evidence);
    } finally {
      fs.rmSync(root501, { recursive: true, force: true });
    }
  } finally {
    if (app) await app.close().catch(() => undefined);
    await services.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
