import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { KbStore } from '../../src/core/kbStore';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { exportMaterialPack } from '../../src/entities/store/exportPack';
import { buildSessionMaterial } from '../../src/entities/store/sessionMaterial';
import { StudyStore } from '../../src/entities/store/studyStore';
import { buildPacks, packIdFor } from '../../src/entities/vpm/pack';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import {
  loadSettings,
  saveSettings,
  settingsPath,
  testOpenAiEndpoint,
  toPublicSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';
import { OpenAiApiTranscriber, createTranscriber } from '../../src/main/transcriber';
import { createVideoDistillPlugin, type VideoDistillPlugin } from '../../src/plugins/video-distill';
import { createWebCapturePlugin } from '../../src/plugins/web-capture';
import type { KbReindexResult } from '../../src/shared/kb';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';

const DAY = '2026-12-25';

function cloneSettings(): StudyDeskSettings {
  return JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
}

function makePng(red: number, green: number, blue: number, width = 96, height = 64): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = red;
      png.data[offset + 1] = green;
      png.data[offset + 2] = blue;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeWav(payloadBytes = 1024): Buffer {
  const data = Buffer.alloc(payloadBytes);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void
): Promise<TestServer> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      handler(req, res, Buffer.concat(chunks));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const handle: TestServer = {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
  servers.push(handle);
  return handle;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v05-'));
  vi.stubEnv('STUDYDESK_CONFIG_DIR', path.join(tmpRoot, 'settings-a'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.5 settings store + OpenAI-compatible endpoints', () => {
  it('deep-merges defaults, preserves/clears secrets and masks public keys', () => {
    const userDataDir = path.join(tmpRoot, 'settings-a');
    const firstKey = 'sk-first-key-123456';
    const llmKey = 'sk-second-key-abcdef';
    const embeddingKey = 'sk-third-key-ghijkl';
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      settingsPath(userDataDir),
      JSON.stringify({
        asr: {
          provider: 'openai-api',
          openai: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: firstKey }
        }
      })
    );
    const loaded = loadSettings(userDataDir);
    expect(loaded.asr.mode).toBe('realtime');
    expect(loaded.asr.provider).toBe('openai-api');
    expect(loaded.distill.defaultDetectionMode).toBe('scene');
    expect(loaded.embedding.dimensions).toBe(1536);
    expect(loaded.asr.customTerms).toEqual([]);

    let next = saveSettings(userDataDir, { asr: { openai: { apiKey: undefined } } });
    expect(next.asr.openai.apiKey).toBe(firstKey);
    next = saveSettings(userDataDir, { asr: { openai: { apiKey: '' } } });
    expect(next.asr.openai.apiKey).toBe('');
    const publicCleared = toPublicSettings(next, '/vault');
    expect(publicCleared.asr.openai.hasApiKey).toBe(false);
    expect(publicCleared.asr.openai.apiKeyPreview).toBe('');

    next = saveSettings(userDataDir, {
      asr: { customTerms: [' 二叉树 ', '', '遍历'] },
      llm: { enabled: true, apiKey: llmKey },
      embedding: { enabled: true, apiKey: embeddingKey, dimensions: 256 }
    });
    const publicNext = toPublicSettings(next, '/vault');
    expect(publicNext.asr.customTerms).toEqual(['二叉树', '遍历']);
    expect(publicNext.llm.hasApiKey).toBe(true);
    expect(publicNext.llm.apiKeyPreview).not.toContain(llmKey);
    expect(publicNext.embedding.dimensions).toBe(256);
    const summary = toSettingsSummary(next, 12);
    expect(summary).toMatchObject({
      asrProvider: 'openai-api',
      hasLlmConfigured: true,
      hasEmbeddingConfigured: true,
      kbChunkCount: 12
    });
    expect((fs.statSync(settingsPath(userDataDir)).mode & 0o777).toString(8)).toBe('600');
    const persisted = fs.readFileSync(settingsPath(userDataDir), 'utf8');
    expect(persisted).toContain(llmKey);
    expect(persisted).not.toContain(firstKey);
  });

  it('tests /models with bearer auth and returns clean errors without leaking keys', async () => {
    const goodKey = 'test-key-models';
    const server = await startServer((req, res) => {
      if (req.url !== '/v1/models') {
        send(res, 404, { error: 'not found' });
        return;
      }
      if (req.headers.authorization !== `Bearer ${goodKey}`) {
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      send(res, 200, { data: [{ id: 'model-a' }, { id: 'model-b' }] });
    });
    const settings = cloneSettings();
    settings.asr.openai = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: goodKey,
      model: 'whisper-1'
    };
    const ok = await testOpenAiEndpoint(settings, 'asr');
    expect(ok.ok).toBe(true);
    expect(ok.kind).toBe('asr');
    expect(ok.detail).toContain('2 个模型');
    expect(typeof ok.latencyMs).toBe('number');

    settings.asr.openai.apiKey = 'wrong-key';
    const unauthorized = await testOpenAiEndpoint(settings, 'asr');
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.error).toContain('HTTP 401');
    expect(JSON.stringify(unauthorized)).not.toContain('wrong-key');

    // Public ASR still requires an API key (local/LAN ASR is allowed keyless per Item 246 / P1-5).
    settings.asr.openai.baseUrl = 'https://api.openai.com/v1';
    settings.asr.openai.apiKey = '';
    const missing = await testOpenAiEndpoint(settings, 'asr');
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('API Key');

    settings.asr.openai.baseUrl = 'ftp://example.test/v1';
    settings.asr.openai.apiKey = 'test-key-models';
    const badUrl = await testOpenAiEndpoint(settings, 'asr');
    expect(badUrl.ok).toBe(false);
    expect(badUrl.error).toContain('http/https');
  });

  it('posts multipart OpenAI-compatible ASR and parses verbose_json segments', async () => {
    const apiKey = 'test-key-transcribe';
    let seenBody = '';
    let seenAuth = '';
    let mode: 'verbose' | 'text' = 'verbose';
    const server = await startServer((req, res, body) => {
      if (req.url !== '/v1/audio/transcriptions') {
        send(res, 404, { error: 'not found' });
        return;
      }
      seenAuth = String(req.headers.authorization ?? '');
      seenBody = body.toString('utf8');
      if (mode === 'verbose') {
        send(res, 200, {
          text: '第一句 第二句',
          segments: [
            { start: 0, text: '第一句' },
            { start: 2.5, text: '第二句' }
          ]
        });
      } else {
        send(res, 200, { text: '只有纯文本' });
      }
    });
    const wavPath = path.join(tmpRoot, 'sample.wav');
    fs.writeFileSync(wavPath, makeWav());
    const config = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey,
      model: 'whisper-1'
    };

    const dynamic = createTranscriber({
      helperPath: path.join(tmpRoot, 'missing-helper'),
      env: { PATH: '' },
      getSettings: () => {
        const settings = cloneSettings();
        settings.asr.provider = 'openai-api';
        settings.asr.openai = config;
        return settings;
      }
    });
    expect(dynamic.name).toBe('openai-api');
    const result = await dynamic.transcribe(wavPath, { course: '数据结构' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments).toEqual([
      { time: 0, text: '第一句' },
      { time: 2.5, text: '第二句' }
    ]);
    expect(result.engine).toBe('openai-api');
    expect(seenAuth).toBe(`Bearer ${apiKey}`);
    expect(seenBody).toContain('name="file"');
    expect(seenBody).toContain('name="model"');
    expect(seenBody).toContain('whisper-1');
    expect(seenBody).toContain('name="response_format"');
    expect(seenBody).toContain('verbose_json');

    mode = 'text';
    const plain = new OpenAiApiTranscriber(() => config);
    const fallback = await plain.transcribe(wavPath);
    expect(fallback.ok).toBe(true);
    if (fallback.ok) expect(fallback.segments).toEqual([{ time: 0, text: '只有纯文本' }]);

    // Item 246: loopback/LAN endpoints allow empty keys; public hosts still require a key.
    const missingKey = new OpenAiApiTranscriber(() => ({
      ...config,
      baseUrl: 'https://asr.example.test/v1',
      apiKey: ''
    }));
    const missing = await missingKey.transcribe(wavPath);
    expect(missing).toEqual({
      ok: false,
      error: '未配置 OpenAI 兼容 ASR API 地址或 Key，请在「设置 → ASR 与转写」配置'
    });
  });
});

describe('v0.5 dual-track cards, lesson notes and canonical VPM packs', () => {
  it('persists manual vs distill tracks and keeps lesson notes isolated by canonical URL', () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-a'));
    store.init();
    try {
      store.saveCard({
        id: '20261225-090000-man1',
        day: DAY,
        created: '2026-12-25T09:00:00+08:00',
        course: '数据结构',
        courseUrl: 'https://www.bilibili.com/video/BV1manual/',
        anchorSeconds: 3,
        width: 96,
        height: 64,
        png: makePng(200, 60, 60)
      });
      store.saveCard({
        id: '20261225-090100-dis1',
        day: DAY,
        created: '2026-12-25T09:01:00+08:00',
        track: 'distill',
        course: '数据结构',
        courseUrl: 'https://www.bilibili.com/video/BV1manual/',
        anchorSeconds: 4,
        width: 96,
        height: 64,
        png: makePng(60, 60, 200)
      });
      const cards = store.listDay(DAY);
      expect(cards.map((card) => card.track)).toEqual(['manual', 'distill']);

      const rawUrl = 'https://www.bilibili.com/video/BV1note/?spm_id_from=333.999&p=1';
      const first = store.saveLessonNote({
        courseUrl: rawUrl,
        courseTitle: '二叉树课程',
        day: DAY,
        markdown: '# 我的笔记\n先左后根'
      });
      expect(first.lessonKey).toBe('https://www.bilibili.com/video/BV1note');
      expect(store.getLessonNote('https://www.bilibili.com/video/BV1note/')?.markdown).toContain(
        '先左后根'
      );
      expect(store.getLessonNote('https://www.bilibili.com/video/BV1other')).toBeNull();
      store.setLessonNoteVaultPath('https://www.bilibili.com/video/BV1note', 'notes/x/y/z.md');
      const updated = store.saveLessonNote({
        courseUrl: rawUrl,
        courseTitle: '二叉树课程',
        day: DAY,
        markdown: '# 更新\n先左后根'
      });
      expect(updated.vaultRelPath).toBe('notes/x/y/z.md');
      expect(store.listLessonNotes(DAY)).toHaveLength(1);
      expect(store.listLessonNotes('2026-12-24')).toHaveLength(0);
    } finally {
      store.close();
    }
    const reopened = new StudyStore(path.join(tmpRoot, 'store-a'));
    reopened.init();
    try {
      expect(reopened.listDay(DAY)[0]?.track).toBe('manual');
      expect(reopened.getLessonNote('https://www.bilibili.com/video/BV1note')?.courseTitle).toBe(
        '二叉树课程'
      );
    } finally {
      reopened.close();
    }
  });

  it('merges tracking-param URLs into one canonical pack and attaches foreground_note', () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-vpm'));
    store.init();
    const vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
    try {
      const canonical = 'https://www.bilibili.com/video/BV1canon';
      store.saveCard({
        id: '20261225-100000-aaaa',
        day: DAY,
        created: '2026-12-25T10:00:00+08:00',
        course: '中序遍历',
        courseUrl: `${canonical}/?spm_id_from=333.999&t=15`,
        anchorSeconds: 1,
        width: 96,
        height: 64,
        png: makePng(10, 20, 30)
      });
      store.saveCard({
        id: '20261225-100100-bbbb',
        day: DAY,
        created: '2026-12-25T10:01:00+08:00',
        course: '中序遍历',
        courseUrl: canonical,
        anchorSeconds: 2,
        width: 96,
        height: 64,
        png: makePng(30, 40, 50)
      });
      expect(packIdFor(DAY, '中序遍历', `${canonical}/?spm_id_from=1`)).toBe(
        packIdFor(DAY, '中序遍历', canonical)
      );
      const builds = buildPacks(store.listAllWithMeta());
      expect(builds).toHaveLength(1);
      expect(builds[0]?.manifest.pack).toBe(packIdFor(DAY, '中序遍历', canonical));
      expect(builds[0]?.manifest.capture.course_url).toBe(canonical);
      expect(builds[0]?.cards).toHaveLength(2);

      store.saveLessonNote({
        courseUrl: canonical,
        courseTitle: '中序遍历',
        day: DAY,
        markdown: '# 用户笔记\n中序：左 → 根 → 右'
      });
      const service = new VpmService({
        store,
        vpmStore,
        imageProcessor: nodeImageProcessor,
        baseUrl: () => 'http://127.0.0.1:1',
        exportRoot: path.join(tmpRoot, 'exports')
      });
      const packs = service.listPacks().packs;
      expect(packs).toHaveLength(1);
      expect(packs[0]?.foreground_note).toMatchObject({
        lesson_key: canonical,
        markdown: '# 用户笔记\n中序：左 → 根 → 右'
      });
      expect(packs[0]?.foreground_note?.chars).toBeGreaterThan(5);
    } finally {
      vpmStore.close();
      store.close();
    }
  });

  it('scopes session material by courseUrl and includes the foreground note', () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-material'));
    store.init();
    const vaultRoot = path.join(tmpRoot, 'vault-material');
    new NotesVault(vaultRoot).init();
    try {
      store.saveCard({
        id: '20261225-110000-aaaa',
        day: DAY,
        created: '2026-12-25T11:00:00+08:00',
        course: '课程 A',
        courseUrl: 'https://www.youtube.com/watch?v=aaa&t=30',
        anchorSeconds: 10,
        width: 96,
        height: 64,
        png: makePng(10, 20, 30)
      });
      store.saveCard({
        id: '20261225-110100-bbbb',
        day: DAY,
        created: '2026-12-25T11:01:00+08:00',
        course: '课程 B',
        courseUrl: 'https://www.youtube.com/watch?v=bbb',
        anchorSeconds: 20,
        width: 96,
        height: 64,
        png: makePng(30, 40, 50)
      });
      store.saveLessonNote({
        courseUrl: 'https://www.youtube.com/watch?v=aaa',
        courseTitle: '课程 A',
        day: DAY,
        markdown: '# 课程 A 前台笔记'
      });
      const material = buildSessionMaterial({
        store,
        vaultRoot,
        day: DAY,
        subject: '测试',
        course: '课程 A',
        lesson: '第一讲',
        courseUrl: 'https://www.youtube.com/watch?v=aaa'
      });
      expect(material.cards).toHaveLength(1);
      expect(material.cards[0]?.id).toBe('20261225-110000-aaaa');
      expect(material.foregroundNote).toBe('# 课程 A 前台笔记');
      const unscoped = buildSessionMaterial({
        store,
        vaultRoot,
        day: DAY,
        subject: '测试',
        course: '',
        lesson: ''
      });
      expect(unscoped.cards).toHaveLength(2);
      const exported = exportMaterialPack({
        store,
        vaultRoot,
        day: DAY,
        subject: '测试',
        course: '课程 A',
        lesson: '第一讲',
        courseUrl: 'https://www.youtube.com/watch?v=aaa',
        exportRoot: path.join(tmpRoot, 'exports'),
        apiBase: 'http://127.0.0.1:47821'
      });
      expect(exported).toMatchObject({ ok: true, cardCount: 1 });
    } finally {
      store.close();
    }
  });
});

describe('v0.5 web speed step + output mute', () => {
  it('reports the actual rate when the page clamps a requested speed', async () => {
    const fake = {
      on: () => undefined,
      isDestroyed: () => false,
      getURL: () => 'https://example.test/lesson',
      getTitle: () => 'Lesson',
      reload: () => undefined,
      insertCSS: async () => 'css',
      executeJavaScript: async () => ({ ok: true, rate: 2 })
    };
    const plugin = createWebCapturePlugin({
      getWebContents: () => fake,
      getSession: () => null,
      getExtensionDir: () => ''
    });
    plugin.attach();
    expect(await plugin.runWebOp({ op: 'set-rate', rate: 3 })).toMatchObject({
      ok: true,
      message: '2x'
    });
    expect(plugin.getBrowserNavState().playbackRate).toBe(2);
  });

  it('clamps playback-rate steps to 0.5–3.0 and mirrors speaker mute state', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const fake = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return undefined;
      },
      isDestroyed: () => false,
      getURL: () => 'https://example.test/lesson',
      getTitle: () => '示例课程',
      reload: () => undefined,
      insertCSS: async () => 'css',
      executeJavaScript: async (script: string) => ({
        ok: true,
        rate: Number(script.match(/defaultPlaybackRate = ([\d.]+)/)?.[1] ?? 1)
      })
    };
    let muted = false;
    const plugin = createWebCapturePlugin({
      getWebContents: () => fake,
      getSession: () => null,
      getExtensionDir: () => '',
      onSetOutputMuted: (value) => {
        muted = value;
        return muted;
      },
      getOutputMuted: () => muted
    });
    plugin.attach();
    const stepped = await plugin.runWebOp({ op: 'step-rate', delta: 0.25 });
    expect(stepped).toEqual({ ok: true, message: '播放倍速 1.25x' });
    expect(plugin.getBrowserNavState().playbackRate).toBe(1.25);
    const tooFast = await plugin.runWebOp({ op: 'step-rate', delta: 5 });
    expect(tooFast).toEqual({ ok: true, message: '播放倍速 3x' });
    expect(plugin.getBrowserNavState().playbackRate).toBe(3);
    const tooSlow = await plugin.runWebOp({ op: 'step-rate', delta: -5 });
    expect(tooSlow).toEqual({ ok: true, message: '播放倍速 0.5x' });
    expect(plugin.getBrowserNavState().playbackRate).toBe(0.5);
    const mutedResult = await plugin.runWebOp({ op: 'set-output-muted', muted: true });
    expect(mutedResult.ok).toBe(true);
    expect(plugin.getBrowserNavState().outputMuted).toBe(true);
    const toggled = await plugin.runWebOp({ op: 'toggle-output-mute' });
    expect(toggled.ok).toBe(true);
    expect(plugin.getBrowserNavState().outputMuted).toBe(false);
  });
});

interface DistillFixture {
  root: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  plugin: VideoDistillPlugin;
  ctx: PluginKernelContext;
  transcribeCalls: () => number;
}

function setupDistillFixture(name: string): DistillFixture {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(root, 'vault'), { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  let transcribeCalls = 0;
  const transcriber = {
    name: 'unit-offline-stub',
    detail: 'unit-offline-stub',
    transcribe: async () => {
      transcribeCalls += 1;
      return {
        ok: true as const,
        segments: [{ time: 0, text: '离线转写句子' }],
        engine: 'unit-offline-stub',
        detail: 'unit-offline-stub'
      };
    }
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot: path.join(root, 'vault'),
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => undefined,
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const plugin = createVideoDistillPlugin();
  plugin.init(ctx);
  return {
    root,
    store,
    tasks,
    annotations,
    plugin,
    ctx,
    transcribeCalls: () => transcribeCalls
  };
}

async function waitForTask(
  tasks: TaskStore,
  taskId: string,
  predicate: (task: NonNullable<ReturnType<TaskStore['getTask']>>) => boolean,
  timeoutMs = 10_000
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const task = tasks.getTask(taskId);
    if (task && predicate(task)) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`task ${taskId} did not reach expected state`);
}

function closeDistillFixture(fixture: DistillFixture): void {
  fixture.plugin.dispose();
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
}

describe('v0.5 offline background ASR', () => {
  it('idempotently migrates legacy distill_tasks with asr mode + pending chunk columns', () => {
    const dbPath = path.join(tmpRoot, 'legacy-tasks.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE distill_tasks (
        id TEXT PRIMARY KEY,
        pack_id TEXT,
        kind TEXT NOT NULL DEFAULT 'manual_notes',
        status TEXT NOT NULL DEFAULT 'queued',
        title TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        course TEXT NOT NULL DEFAULT '',
        lesson TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT,
        day TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        progress_label TEXT NOT NULL DEFAULT '',
        frame_count INTEGER NOT NULL DEFAULT 0,
        segment_count INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL,
        coverage_note TEXT NOT NULL DEFAULT '',
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO distill_tasks (id, status, day, created_at, updated_at)
      VALUES ('legacy-task', 'ready_for_agent', '2026-12-25', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    `);
    db.close();
    const tasks = new TaskStore(dbPath);
    tasks.init();
    tasks.init();
    try {
      expect(tasks.getTask('legacy-task')).toMatchObject({
        asrMode: 'realtime',
        pendingAudioChunks: 0
      });
      const updated = tasks.updateTask({
        id: 'legacy-task',
        asrMode: 'offline',
        pendingAudioChunks: 3
      });
      expect(updated).toMatchObject({ asrMode: 'offline', pendingAudioChunks: 3 });
    } finally {
      tasks.close();
    }
    const reopened = new TaskStore(dbPath);
    reopened.init();
    try {
      expect(reopened.getTask('legacy-task')).toMatchObject({
        asrMode: 'offline',
        pendingAudioChunks: 3
      });
    } finally {
      reopened.close();
    }
  });

  it('queues WAV chunks without invoking ASR, then batch-transcribes via runOfflineAsr', async () => {
    const fixture = setupDistillFixture('offline');
    try {
      let frame = 0;
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: 'http://127.0.0.1:9/lesson-offline.html?spm_id_from=1',
          title: '离线蒸馏',
          course: '离线课程',
          lesson: '第 1 讲',
          intervalSeconds: 3,
          asrMode: 'offline'
        },
        async () => {
          frame += 1;
          return {
            png: makePng(10 + frame, 40, 80),
            anchorSeconds: frame,
            durationSeconds: 30,
            title: '离线蒸馏',
            url: 'http://127.0.0.1:9/lesson-offline.html?spm_id_from=1'
          };
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('missing task id');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);

      const ingested = await fixture.plugin.service.ingestAudioChunk?.({
        taskId,
        wav: makeWav(),
        durationSeconds: 2,
        windowEndSeconds: 4,
        sampleRate: 16000
      });
      expect(ingested?.ok).toBe(true);
      expect(fixture.transcribeCalls()).toBe(0);
      await waitForTask(fixture.tasks, taskId, (task) => task.pendingAudioChunks === 1);
      const task = fixture.tasks.getTask(taskId);
      expect(task).toMatchObject({ asrMode: 'offline', pendingAudioChunks: 1 });
      expect(task?.coverageNote).toContain('待离线提交 ASR');
      const audioCards = fixture.store
        .listDay(DAY)
        .filter((card) => card.track === 'distill' && card.audio);
      expect(audioCards).toHaveLength(1);
      expect(audioCards[0]?.transcript).toEqual([]);

      const stopped = await fixture.plugin.service.stopWebDistill();
      expect(stopped.ok).toBe(true);
      expect(fixture.tasks.getTask(taskId)?.pendingAudioChunks).toBe(1);

      const result = await fixture.plugin.service.runOfflineAsr?.(taskId);
      expect(result?.ok).toBe(true);
      expect(fixture.transcribeCalls()).toBe(1);
      const updatedTask = fixture.tasks.getTask(taskId);
      expect(updatedTask).toMatchObject({
        status: 'ready_for_agent',
        pendingAudioChunks: 0,
        segmentCount: 1
      });
      expect(updatedTask?.coverageNote).toContain('离线 ASR 完成');
      const transcribed = fixture.store.listDay(DAY).find((card) => card.id === audioCards[0]?.id);
      expect(transcribed?.transcript).toEqual([{ time: 0, text: '离线转写句子' }]);
    } finally {
      closeDistillFixture(fixture);
    }
  }, 30_000);

  it('finalizes the old lesson on canonical URL switch without capturing new lesson frames', async () => {
    const fixture = setupDistillFixture('switch');
    try {
      let calls = 0;
      const oldUrl = 'http://127.0.0.1:9/lesson-old.html?spm_id_from=333';
      const started = await fixture.plugin.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: oldUrl,
          title: '旧课',
          course: '旧课',
          lesson: '第 1 讲',
          intervalSeconds: 3,
          asrMode: 'offline'
        },
        async () => {
          calls += 1;
          return {
            png: makePng(90, calls * 10, 10),
            anchorSeconds: calls,
            durationSeconds: 30,
            title: '旧课',
            url: oldUrl
          };
        }
      );
      expect(started.ok).toBe(true);
      const taskId = started.task?.id;
      if (!taskId) throw new Error('missing task id');
      await waitForTask(fixture.tasks, taskId, (task) => task.frameCount >= 1);
      const callsBeforeSwitch = calls;

      const result = await fixture.plugin.service.finalizeIfLessonSwitched?.(
        'http://127.0.0.1:9/lesson-new.html?spm_id_from=999'
      );
      expect(result?.stopped).toBe(true);
      expect(result?.taskId).toBe(taskId);
      expect(calls).toBe(callsBeforeSwitch);
      expect(fixture.tasks.getTask(taskId)?.status).toBe('ready_for_agent');
      const cards = fixture.store.listDay(DAY);
      expect(cards.length).toBeGreaterThan(0);
      expect(cards.every((card) => card.courseUrl.includes('lesson-old'))).toBe(true);
      expect(cards.some((card) => card.courseUrl.includes('lesson-new'))).toBe(false);

      const again = await fixture.plugin.service.finalizeIfLessonSwitched?.(
        'http://127.0.0.1:9/lesson-another.html'
      );
      expect(again).toEqual({ stopped: false, taskId: null, title: null });
    } finally {
      closeDistillFixture(fixture);
    }
  }, 30_000);
});

describe('v0.5 local knowledge base', () => {
  it('indexes vault notes, lesson notes and transcripts, then supports keyword + embedding search', async () => {
    const store = new StudyStore(path.join(tmpRoot, 'store-kb'));
    store.init();
    const vaultRoot = path.join(tmpRoot, 'vault-kb');
    const vault = new NotesVault(vaultRoot);
    vault.init();
    try {
      const written = vault.writeNote({
        subject: '数据结构',
        course: '数据结构（第 3 版）',
        lesson: '二叉树的遍历',
        kind: 'preview',
        body: '# 二叉树遍历\n前序、中序、后序三种遍历方式。',
        organizedBy: 'unit-test'
      });
      expect(written.ok).toBe(true);
      store.saveLessonNote({
        courseUrl: 'https://www.bilibili.com/video/BV1kb/',
        courseTitle: '二叉树专题',
        day: DAY,
        markdown: '# 前台笔记\n中序遍历：先左子树，再根节点，最后右子树。'
      });
      store.saveCard({
        id: '20261225-120000-aaaa',
        day: DAY,
        created: '2026-12-25T12:00:00+08:00',
        course: '二叉树专题',
        courseUrl: 'https://www.bilibili.com/video/BV1kb/',
        anchorSeconds: 1,
        width: 96,
        height: 64,
        png: makePng(10, 20, 30),
        transcript: [{ time: 0, text: '中序遍历先访问左子树再访问根节点' }],
        transcriptSource: 'unit-test'
      });
      const kb = new KbStore(store.dbPath);
      kb.init();
      const keywordConfig = {
        enabled: false,
        baseUrl: '',
        apiKey: '',
        model: 'keyword-only',
        dimensions: 4
      };
      try {
        const reindexed = await kb.reindex({
          store,
          vaultRoot,
          embeddingConfig: keywordConfig
        });
        expect(reindexed.ok).toBe(true);
        expect(reindexed.status.chunkCount).toBeGreaterThan(0);
        expect(reindexed.status.noteCount).toBeGreaterThanOrEqual(1);
        expect(reindexed.status.lessonNoteCount).toBe(1);
        expect(reindexed.status.transcriptCount).toBe(1);
        const keyword = await kb.search('中序遍历', 5, keywordConfig);
        expect(keyword.ok).toBe(true);
        expect(keyword.mode).toBe('keyword');
        expect(keyword.hits.length).toBeGreaterThan(0);
        expect(keyword.hits[0]?.snippet.length).toBeLessThanOrEqual(162);

        const embeddingServer = await startServer((req, res, body) => {
          if (req.url !== '/v1/embeddings') {
            send(res, 404, { error: 'not found' });
            return;
          }
          const parsed = JSON.parse(body.toString('utf8')) as {
            model?: string;
            input?: string[];
          };
          const inputs = Array.isArray(parsed.input) ? parsed.input : [];
          const vectors = inputs.map((input) =>
            /二叉树|中序|遍历/.test(input) ? [1, 0, 0] : [0, 1, 0]
          );
          send(res, 200, {
            data: vectors.map((embedding, index) => ({ index, embedding }))
          });
        });
        const embeddingConfig = {
          enabled: true,
          baseUrl: `${embeddingServer.url}/v1`,
          apiKey: 'test-key-embed',
          model: 'mock-embed',
          dimensions: 3
        };
        const embeddedReindex: KbReindexResult = await kb.reindex({
          store,
          vaultRoot,
          embeddingConfig
        });
        expect(embeddedReindex.ok).toBe(true);
        expect(embeddedReindex.warning).toBeUndefined();
        expect(embeddedReindex.embeddedNew).toBeGreaterThan(0);
        expect(embeddedReindex.status.embeddedChunkCount).toBeGreaterThan(0);
        const embedded = await kb.search('二叉树', 5, embeddingConfig);
        expect(embedded.ok).toBe(true);
        expect(embedded.mode).toBe('embedding');
        expect(embedded.hits.length).toBeGreaterThan(0);
        expect(embedded.hits[0]?.score).toBeGreaterThanOrEqual(embedded.hits[1]?.score ?? 0);

        const fallback = await kb.search('中序遍历', 5, {
          ...embeddingConfig,
          baseUrl: 'http://127.0.0.1:1/v1'
        });
        expect(fallback.mode).toBe('keyword');
        expect(fallback.hits.length).toBeGreaterThan(0);
      } finally {
        kb.close();
      }
    } finally {
      store.close();
    }
  });
});
