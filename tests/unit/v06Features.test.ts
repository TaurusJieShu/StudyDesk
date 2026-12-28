import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KbStore, stripYamlFrontmatter } from '../../src/core/kbStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import { packIdFor } from '../../src/entities/vpm/pack';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { saveLessonNoteToVault } from '../../src/main/lessonNoteVault';
import { enrichGuiPath, resolvePackagedAssetRoot } from '../../src/main/pathEnv';
import {
  AI_DRAFT_TIMEOUT_MS,
  generateAiDraftForTask,
  type AiDraftVpmServiceLike
} from '../../src/plugins/video-distill/aiDraft';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-25';
const COURSE = '数据结构（第 3 版）';
const LESSON = '12.2 二叉树的中序遍历';
const COURSE_URL = 'https://www.bilibili.com/video/BV1v06test';

let tmpRoot: string;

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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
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

function cloneSettings(): StudyDeskSettings {
  return JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
}

function makeTask(overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id: 'task_v06_ai_draft',
    packId: null,
    kind: 'manual_notes',
    status: 'ready_for_agent',
    title: LESSON,
    subject: '数据结构',
    course: COURSE,
    lesson: LESSON,
    sourceUrl: COURSE_URL,
    localPath: null,
    day: DAY,
    progress: 100,
    progressLabel: '等待整理',
    frameCount: 1,
    segmentCount: 1,
    durationSeconds: 30,
    coverageNote: '测试素材',
    asrMode: 'realtime',
    pendingAudioChunks: 0,
    error: null,
    createdAt: '2026-12-25T09:00:00.000Z',
    updatedAt: '2026-12-25T09:00:00.000Z',
    ...overrides
  };
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v06-'));
});

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.6 GUI PATH enrichment and packaged asset roots', () => {
  it('prepends standard macOS tool dirs without duplicates and is idempotent', () => {
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: '/usr/bin:/bin:/opt/homebrew/bin:/opt/homebrew/bin'
    };
    const first = enrichGuiPath(env);
    const entries = first.split(':');
    expect(entries).toContain('/opt/homebrew/bin');
    expect(entries).toContain('/opt/homebrew/sbin');
    expect(entries).toContain('/usr/local/bin');
    expect(entries).toContain(path.join(home, '.local', 'bin'));
    expect(entries).toContain('/Library/TeX/texbin');
    expect(new Set(entries).size).toBe(entries.length);
    expect(env.PATH).toBe(first);
    expect(enrichGuiPath(env)).toBe(first);
  });

  it('adds the latest installed nvm node bin only', () => {
    const home = path.join(tmpRoot, 'home-nvm');
    fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', 'v18.19.0', 'bin'), {
      recursive: true
    });
    fs.mkdirSync(path.join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'), {
      recursive: true
    });
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin' };
    const entries = enrichGuiPath(env).split(':');
    expect(entries).toContain(path.join(home, '.nvm', 'versions', 'node', 'v20.11.0', 'bin'));
    expect(entries).not.toContain(path.join(home, '.nvm', 'versions', 'node', 'v18.19.0', 'bin'));
  });

  it('resolves dev and packaged StudyDesk.app asset roots', () => {
    const devRoot = path.join(tmpRoot, 'dev');
    fs.mkdirSync(path.join(devRoot, 'dist', 'main'), { recursive: true });
    fs.writeFileSync(path.join(devRoot, 'package.json'), '{}');
    expect(resolvePackagedAssetRoot(devRoot)).toEqual({ appDir: devRoot, extraDir: devRoot });

    const resources = path.join(tmpRoot, 'StudyDesk.app', 'Contents', 'Resources');
    const appDir = path.join(resources, 'app');
    fs.mkdirSync(path.join(appDir, 'dist', 'main'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), '{}');
    expect(resolvePackagedAssetRoot(appDir, resources)).toEqual({
      appDir,
      extraDir: resources
    });
    expect(resolvePackagedAssetRoot(resources, resources)).toEqual({
      appDir,
      extraDir: resources
    });
  });
});

describe('v0.6 knowledge base frontmatter stripping', () => {
  it('strips leading YAML frontmatter and returns clean prose snippets', async () => {
    expect(stripYamlFrontmatter('---\r\nstudydesk: note\r\n---\r\n\r\n# 正文')).toBe('# 正文');
    const store = new StudyStore(path.join(tmpRoot, 'kb-store'));
    store.init();
    const vaultRoot = path.join(tmpRoot, 'kb-vault');
    const vault = new NotesVault(vaultRoot);
    vault.init();
    const kb = new KbStore(store.dbPath);
    kb.init();
    try {
      const written = vault.writeNote({
        subject: '数据结构',
        course: COURSE,
        lesson: '二叉树的遍历',
        kind: 'preview',
        body: '# 二叉树遍历\n\n中序遍历的顺序是左子树、根节点、右子树。',
        organizedBy: 'unit-test'
      });
      expect(written.ok).toBe(true);
      const keywordConfig = { enabled: false, baseUrl: '', apiKey: '', model: 'keyword-only' };
      const reindexed = await kb.reindex({
        store,
        vaultRoot,
        embeddingConfig: keywordConfig
      });
      expect(reindexed.ok).toBe(true);
      expect(reindexed.status.noteCount).toBe(1);

      const hit = await kb.search('中序遍历', 5, keywordConfig);
      expect(hit.ok).toBe(true);
      expect(hit.hits.length).toBeGreaterThan(0);
      expect(hit.hits[0]?.snippet).toContain('中序遍历');
      expect(hit.hits[0]?.snippet).not.toContain('studydesk: note');
      expect(hit.hits[0]?.snippet).not.toContain('organized_by');
      expect(hit.hits[0]?.snippet).not.toContain('---');

      const metadataSearch = await kb.search('organized_by', 5, keywordConfig);
      expect(metadataSearch.hits).toHaveLength(0);
    } finally {
      kb.close();
      store.close();
    }
  });
});

describe('v0.6 Vault embedded card image rewrite', () => {
  it('copies studydesk-card screenshots into Vault assets and rewrites links', () => {
    const store = new StudyStore(path.join(tmpRoot, 'vault-store'));
    store.init();
    const notesVault = new NotesVault(path.join(tmpRoot, 'vault-notes'));
    notesVault.init();
    const png = makePng(200, 60, 60);
    const cardId = '20261225-090000-v06c';
    store.saveCard({
      id: cardId,
      day: DAY,
      created: '2026-12-25T09:00:00+08:00',
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: 4,
      note: '',
      width: 96,
      height: 64,
      png
    });
    try {
      const input = {
        courseUrl: COURSE_URL,
        subject: '数据结构',
        course: COURSE,
        lesson: LESSON,
        markdown: `# 随堂笔记\n\n![0:04 截图](studydesk-card:${cardId})\n\n正文`
      };
      const result = saveLessonNoteToVault({ store, notesVault }, input);
      expect(result.ok).toBe(true);
      expect(result.relPath).toBe(`notes/数据结构/${COURSE}/${LESSON}.md`);
      expect(result.absPath).toBe(path.join(notesVault.root, ...result.relPath!.split('/')));

      const noteText = fs.readFileSync(result.absPath!, 'utf8');
      expect(noteText).toContain(`![0:04 截图](assets/${cardId}.png)`);
      expect(noteText).not.toContain('studydesk-card:');
      const assetPath = path.join(
        notesVault.root,
        'notes',
        '数据结构',
        COURSE,
        'assets',
        `${cardId}.png`
      );
      expect(fs.existsSync(assetPath)).toBe(true);
      expect(fs.readFileSync(assetPath).equals(png)).toBe(true);

      const storedNote = store.getLessonNote(COURSE_URL);
      expect(storedNote?.vaultRelPath).toBe(result.relPath);
      expect(storedNote?.markdown).toContain(`studydesk-card:${cardId}`);

      const second = saveLessonNoteToVault({ store, notesVault }, input);
      expect(second.ok).toBe(true);
      expect(fs.readFileSync(assetPath).equals(png)).toBe(true);

      const missing = saveLessonNoteToVault(
        { store, notesVault },
        {
          ...input,
          lesson: `${LESSON}（缺图）`,
          markdown: '![缺图](studydesk-card:20261225-000000-missing)'
        }
      );
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain('找不到卡片图片');
    } finally {
      store.close();
    }
  });
});

describe('v0.6 optional AI pre-organize draft', () => {
  interface CapturedChatRequest {
    auth: string;
    body: {
      model?: string;
      messages?: Array<{ role?: string; content?: string }>;
    };
  }

  interface AiFixture {
    store: StudyStore;
    vpmStore: VpmStore;
    notesVault: NotesVault;
    vpmService: AiDraftVpmServiceLike;
    task: DistillTask;
  }

  function setupAiFixture(name: string): AiFixture {
    const root = path.join(tmpRoot, name);
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const vpmStore = new VpmStore(store.dbPath);
    vpmStore.init();
    const vaultRoot = path.join(root, 'vault');
    const notesVault = new NotesVault(vaultRoot);
    notesVault.init();
    const cardId = '20261225-090000-v06a';
    store.saveCard({
      id: cardId,
      day: DAY,
      created: '2026-12-25T09:00:00+08:00',
      track: 'manual',
      course: COURSE,
      courseUrl: COURSE_URL,
      anchorSeconds: 4,
      note: '手动卡片要点：先访问左子树',
      transcript: [{ time: 0, text: '中序遍历先访问左子树，再访问根节点。' }],
      transcriptSource: 'unit-test',
      width: 96,
      height: 64,
      png: makePng(10, 20, 30)
    });
    store.saveLessonNote({
      courseUrl: COURSE_URL,
      courseTitle: COURSE,
      day: DAY,
      markdown: '# 我的随堂笔记\n\n- 用户要点：左 → 根 → 右\n- [待证] 右子树细节'
    });
    const vpmService = new VpmService({
      store,
      vpmStore,
      imageProcessor: nodeImageProcessor,
      baseUrl: () => 'http://127.0.0.1:1',
      exportRoot: path.join(root, 'exports')
    });
    const task = makeTask({
      packId: packIdFor(DAY, COURSE, COURSE_URL),
      frameCount: 1,
      segmentCount: 1
    });
    return { store, vpmStore, notesVault, vpmService, task };
  }

  it('posts transcripts + foreground note to /chat/completions and saves a labeled draft', async () => {
    const fixture = setupAiFixture('ai-ok');
    let captured: CapturedChatRequest | null = null;
    const server = await startServer((req, res, body) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      captured = {
        auth: String(req.headers.authorization ?? ''),
        body: JSON.parse(body.toString('utf8')) as CapturedChatRequest['body']
      };
      sendJson(res, 200, {
        choices: [
          {
            message: {
              role: 'assistant',
              content:
                '```markdown\n# 二叉树中序遍历 · AI 预整理\n\n- 先左子树，再根节点。\n- 用户要点：左 → 根 → 右。\n- [待证] 右子树细节。\n```'
            }
          }
        ]
      });
    });
    const settings = cloneSettings();
    settings.llm = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: 'sk-test-v06',
      model: 'mock-chat-model'
    };
    try {
      const finished = fixture.notesVault.writeNote({
        subject: '数据结构',
        course: COURSE,
        lesson: LESSON,
        kind: 'other',
        body: '# 用户完整笔记\n\n不要覆盖',
        organizedBy: 'user'
      });
      expect(finished.ok).toBe(true);
      const result = await generateAiDraftForTask({
        task: fixture.task,
        store: fixture.store,
        vpmService: fixture.vpmService,
        notesVault: fixture.notesVault,
        settings
      });
      expect(AI_DRAFT_TIMEOUT_MS).toBe(45_000);
      expect(result.ok).toBe(true);
      expect(result.taskId).toBe(fixture.task.id);
      expect(result.model).toBe('mock-chat-model');
      expect(result.chars).toBeGreaterThan(0);
      expect(result.relPath).toBe(`notes/数据结构/${COURSE}/${LESSON}-AI预整理.md`);
      expect(result.absPath).toBe(
        path.join(fixture.notesVault.root, ...result.relPath!.split('/'))
      );
      expect(captured).not.toBeNull();
      expect(captured!.auth).toBe('Bearer sk-test-v06');
      expect(captured!.body.model).toBe('mock-chat-model');
      const messages = captured!.body.messages ?? [];
      expect(messages).toHaveLength(2);
      const system = messages[0]?.content ?? '';
      const user = messages[1]?.content ?? '';
      expect(system).toContain('一篇供用户核对的私有 Markdown 草稿');
      expect(system).toContain('[待证]');
      expect(system).toContain('只能使用输入实际提供的内容');
      expect(user).not.toContain('末尾用「缺口与待证」');
      expect(user).toContain('中序遍历先访问左子树');
      expect(user).toContain('用户要点：左 → 根 → 右');
      expect(user).toContain('手动卡片要点：先访问左子树');

      const draft = fs.readFileSync(result.absPath!, 'utf8');
      expect(draft).toContain('organized_by: "ai-draft"');
      expect(draft).toContain('# 二叉树中序遍历 · AI 预整理');
      expect(draft).not.toContain('```');

      const finishedAbs = path.join(fixture.notesVault.root, ...finished.path!.split('/'));
      expect(fs.readFileSync(finishedAbs, 'utf8')).toContain('# 用户完整笔记');

      const refreshed = await generateAiDraftForTask({
        task: fixture.task,
        store: fixture.store,
        vpmService: fixture.vpmService,
        notesVault: fixture.notesVault,
        settings
      });
      expect(refreshed.ok).toBe(true);
      expect(refreshed.relPath).toBe(result.relPath);
      expect(fs.readFileSync(finishedAbs, 'utf8')).toContain('# 用户完整笔记');
    } finally {
      fixture.vpmStore.close();
      fixture.store.close();
    }
  });

  it('returns clear errors when the LLM is unconfigured or material is empty', async () => {
    const fixture = setupAiFixture('ai-errors');
    let calls = 0;
    const server = await startServer((_req, res) => {
      calls += 1;
      sendJson(res, 200, { choices: [{ message: { content: '# 不应调用' } }] });
    });
    const settings = cloneSettings();
    settings.llm = {
      enabled: true,
      baseUrl: `${server.url}/v1`,
      apiKey: 'sk-test-v06',
      model: 'mock-chat-model'
    };
    try {
      const disabled = cloneSettings();
      disabled.llm.enabled = false;
      const disabledResult = await generateAiDraftForTask({
        task: fixture.task,
        store: fixture.store,
        vpmService: fixture.vpmService,
        notesVault: fixture.notesVault,
        settings: disabled
      });
      expect(disabledResult).toEqual({
        ok: false,
        taskId: fixture.task.id,
        error:
          '未配置 OpenAI 兼容 AI 模型：请在「设置 → AI 模型与蒸馏」开启并填写，或继续通过外部 Agent MCP 整理'
      });

      const missingKey = cloneSettings();
      missingKey.llm.enabled = true;
      missingKey.llm.baseUrl = `${server.url}/v1`;
      missingKey.llm.apiKey = '';
      const missingKeyResult = await generateAiDraftForTask({
        task: fixture.task,
        store: fixture.store,
        vpmService: fixture.vpmService,
        notesVault: fixture.notesVault,
        settings: missingKey
      });
      expect(missingKeyResult.ok).toBe(false);
      expect(missingKeyResult.error).toContain('未配置 OpenAI 兼容 AI 模型');
      expect(calls).toBe(0);

      const emptyRoot = path.join(tmpRoot, 'ai-empty');
      const emptyStore = new StudyStore(path.join(emptyRoot, 'store'));
      emptyStore.init();
      const emptyVpmStore = new VpmStore(emptyStore.dbPath);
      emptyVpmStore.init();
      const emptyVault = new NotesVault(path.join(emptyRoot, 'vault'));
      emptyVault.init();
      const emptyService = new VpmService({
        store: emptyStore,
        vpmStore: emptyVpmStore,
        imageProcessor: nodeImageProcessor,
        baseUrl: () => 'http://127.0.0.1:1',
        exportRoot: path.join(emptyRoot, 'exports')
      });
      try {
        const emptyResult = await generateAiDraftForTask({
          task: makeTask({ id: 'task_empty', packId: null }),
          store: emptyStore,
          vpmService: emptyService,
          notesVault: emptyVault,
          settings
        });
        expect(emptyResult).toEqual({
          ok: false,
          taskId: 'task_empty',
          error: '该任务尚无可用转写或伴看笔记，请先完成转写或填写笔记'
        });
        expect(calls).toBe(0);
      } finally {
        emptyVpmStore.close();
        emptyStore.close();
      }
    } finally {
      fixture.vpmStore.close();
      fixture.store.close();
    }
  });
});
