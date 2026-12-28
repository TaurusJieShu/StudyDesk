import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type {
  CapturedCourseFrame,
  PluginKernelContext,
  TranscriberLike
} from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { writeDistillNote } from '../../src/entities/notes/distillNote';
import { createNotesApi } from '../../src/entities/notes/notesApi';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { StudyStore } from '../../src/entities/store/studyStore';
import {
  createLocalOcrProvider,
  DEFAULT_OCR_TIMEOUT_MS,
  OCR_COLD_START_TIMEOUT_MS,
  OCR_WARM_TIMEOUT_MS,
  resolveOcrTimeoutMs
} from '../../src/entities/vpm/localOcr';
import {
  VpmError,
  VpmService,
  type ImageProcessor,
  type RenderedImage
} from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { createReceiver } from '../../src/main/receiver';
import { taskDurationSeconds } from '../../src/plugins/video-distill/coverageBackfill';
import { createVideoDistillRoutes } from '../../src/plugins/video-distill/routes';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import {
  verifyVaultCompletionForTask,
  vaultPublishIntentPath
} from '../../src/plugins/video-distill/vaultPublishJournal';
import { resolveAuthoritativeDurationSeconds } from '../../src/shared/duration';
import { buildUnifiedTaskSummary, formatTaskDurationLabel } from '../../src/shared/taskSummary';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-24';
const SOURCE_URL = 'https://www.douyin.com/jingxuan';
const TINY_PNG = PNG.sync.write(new PNG({ width: 32, height: 18 }));

const fakeImages: ImageProcessor = {
  size() {
    return { width: 32, height: 18 };
  },
  renderFrame(_buffer, targetWidth): RenderedImage {
    const width = targetWidth;
    const height = Math.max(1, Math.round((width * 18) / 32));
    return {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, width & 0xff, height & 0xff, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width,
      height
    };
  },
  renderRegion(_buffer, region, maxWidth) {
    const sourceSize = { width: 32, height: 18 };
    const x = Math.floor(region.x * sourceSize.width);
    const y = Math.floor(region.y * sourceSize.height);
    const cropWidth = Math.max(1, Math.ceil(region.width * sourceSize.width));
    const cropHeight = Math.max(1, Math.ceil(region.height * sourceSize.height));
    const outputWidth = Math.min(cropWidth, maxWidth);
    const outputHeight = Math.max(1, Math.round((cropHeight * outputWidth) / cropWidth));
    return {
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, outputWidth & 0xff, outputHeight & 0xff]),
      mimeType: 'image/png',
      width: outputWidth,
      height: outputHeight,
      pixelBox: { x, y, width: cropWidth, height: cropHeight },
      sourceSize,
      outputSize: { width: outputWidth, height: outputHeight }
    };
  }
};

function makePng(red: number, green: number, blue: number, width = 32, height = 18): Buffer {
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

function writeExecutableNodeScript(filePath: string, body: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!${process.execPath}\n${body}\n`, 'utf8');
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

async function waitForTask(
  tasks: TaskStore,
  id: string,
  predicate: (task: DistillTask) => boolean,
  timeoutMs = 10_000
): Promise<DistillTask> {
  const deadline = Date.now() + timeoutMs;
  let last: DistillTask | null = null;
  while (Date.now() < deadline) {
    last = tasks.getTask(id);
    if (last && predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `task ${id} did not match within ${timeoutMs}ms (status=${last?.status ?? 'missing'} frames=${
      last?.frameCount ?? -1
    })`
  );
}

interface Harness {
  root: string;
  vaultRoot: string;
  draftsDir: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  events: EventBus;
  routes: PluginRouteRegistry;
  ctx: PluginKernelContext;
  service: VideoDistillServiceImpl;
  vpmStore: VpmStore;
  vpm: VpmService;
  setDay: (day: string) => void;
  cleanup: () => Promise<void>;
}

function createHarness(
  name: string,
  options: {
    ocrProvider?: ReturnType<typeof createLocalOcrProvider>;
    resolveTaskPackId?: (taskId: string) => string | null | undefined;
  } = {}
): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `studydesk-gh-${name}-`));
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'whisper-cli · test',
    transcribe: async () => ({
      ok: true,
      segments: [],
      engine: 'whisper-cli',
      detail: 'whisper-cli · test'
    })
  };
  let currentDay = DAY;
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => currentDay,
    getReceiverUrl: () => 'http://127.0.0.1:47821',
    log: () => {},
    safeRun: async (_plugin, _label, fn) => fn()
  };
  const service = new VideoDistillServiceImpl({ scenePollMs: 10 });
  service.setContext(ctx);
  const vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
  const vpm = new VpmService({
    store,
    vpmStore,
    imageProcessor: fakeImages,
    baseUrl: () => 'http://127.0.0.1:47821',
    exportRoot: path.join(root, 'exports'),
    ocrProvider:
      options.ocrProvider ??
      createLocalOcrProvider({ binaryPath: path.join(root, 'missing-ocr'), env: {} }),
    resolveTaskPackId:
      options.resolveTaskPackId ?? ((taskId) => tasks.getTask(taskId)?.packId ?? null)
  });
  return {
    root,
    vaultRoot,
    draftsDir: path.join(store.root, 'drafts'),
    store,
    tasks,
    annotations,
    events,
    routes,
    ctx,
    service,
    vpmStore,
    vpm,
    setDay: (day) => {
      currentDay = day;
    },
    cleanup: async () => {
      await service.dispose().catch(() => undefined);
      vpmStore.close();
      tasks.close();
      annotations.close();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeNotesApi(h: Harness) {
  return createNotesApi({
    store: h.store,
    vaultRoot: h.vaultRoot,
    defaultDay: () => DAY,
    exportRoot: path.join(h.root, 'exports'),
    apiBase: () => 'http://127.0.0.1:47821',
    getTask: (id) => h.tasks.getTask(id)
  });
}

function captureFrameSequence(
  frames: Array<{ png: Buffer; anchorSeconds: number; durationSeconds: number }>,
  url = SOURCE_URL,
  title = '捕获测试'
): () => Promise<CapturedCourseFrame> {
  let cursor = 0;
  return async () => {
    const entry = frames[Math.min(cursor, frames.length - 1)]!;
    cursor += 1;
    return {
      png: entry.png,
      anchorSeconds: entry.anchorSeconds,
      durationSeconds: entry.durationSeconds,
      title,
      url,
      paused: false,
      captureSource: 'video-canvas',
      playbackRate: 1,
      seeking: false,
      readyState: 4
    };
  };
}

describe('Issue #11: 蒸馏收尾死锁与 publish-intent 纯净性', () => {
  function seedTask(
    h: Harness,
    input: Partial<Pick<DistillTask, 'id' | 'packId' | 'lesson' | 'subject' | 'course'>> = {}
  ): DistillTask {
    return h.tasks.createTask({
      id: input.id ?? 'task_issue11',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: input.packId ?? '1'.repeat(32),
      title: '中序遍历',
      subject: input.subject ?? '数据结构',
      course: input.course ?? '数据结构课程',
      lesson: input.lesson ?? '第 1 讲',
      sourceUrl: SOURCE_URL,
      day: DAY,
      frameCount: 1,
      segmentCount: 0
    });
  }

  function seedAiDraft(vault: NotesVault, task: DistillTask): string {
    const written = writeDistillNote(vault, task, {
      subject: task.subject,
      course: task.course,
      lesson: task.lesson,
      body: '# AI 预整理草稿\n\n这是 AI 草稿占位正文。',
      organizedBy: 'ai-draft',
      sourceMaterial: 'StudyDesk AI 预整理草稿（经用户确认发布）'
    });
    expect(written.ok).toBe(true);
    return written.path!;
  }

  it('被拒绝的 write_note 不写出也不轮转 publish-intents/<taskId>.json', () => {
    return (async () => {
      const h = createHarness('issue11-reject');
      try {
        const vault = new NotesVault(h.vaultRoot);
        vault.init();
        const notes = makeNotesApi(h);
        const task = seedTask(h, { id: 'task_i11_reject', packId: '2'.repeat(32) });
        const relPath = seedAiDraft(vault, task);
        const absPath = path.join(vault.root, ...relPath.split('/'));
        const draftBytes = fs.readFileSync(absPath);
        const intentPath = vaultPublishIntentPath(h.draftsDir, task.id);
        expect(fs.existsSync(intentPath)).toBe(false);

        const rejected = notes.writeNote({
          subject: task.subject,
          course: task.course,
          lesson: task.lesson,
          taskId: task.id,
          packId: task.packId!,
          body: '# Agent 成品\n\n不会写入的正文'
        });
        expect(rejected.ok).toBe(false);
        expect(rejected.conflict).toBe(true);
        expect(rejected.code).toBe('AI_DRAFT_AT_TARGET');
        expect(rejected.error).toContain('supersedeDraft');
        expect(fs.existsSync(intentPath)).toBe(false);
        expect(fs.readFileSync(absPath)).toEqual(draftBytes);

        // 已有 intent 也必须保持原样，不能被 409 写坏或轮转。
        fs.mkdirSync(path.dirname(intentPath), { recursive: true });
        const sentinel = {
          version: 1,
          taskId: task.id,
          packId: task.packId,
          draftHash: 'b'.repeat(64),
          generationSeq: 0,
          relPath,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        };
        fs.writeFileSync(intentPath, `${JSON.stringify(sentinel, null, 2)}\n`, 'utf8');
        const before = fs.readFileSync(intentPath);
        const rejectedAgain = notes.writeNote({
          subject: task.subject,
          course: task.course,
          lesson: task.lesson,
          taskId: task.id,
          packId: task.packId!,
          body: '# Agent 成品\n\n第二次被拒绝'
        });
        expect(rejectedAgain.ok).toBe(false);
        expect(rejectedAgain.conflict).toBe(true);
        expect(fs.readFileSync(intentPath)).toEqual(before);
        expect(fs.readFileSync(absPath)).toEqual(draftBytes);
      } finally {
        await h.cleanup();
      }
    })();
  });

  it('supersedeDraft 归档并原子替换 ai-draft，绝不覆盖用户手工成品', () => {
    return (async () => {
      const h = createHarness('issue11-supersede');
      try {
        const vault = new NotesVault(h.vaultRoot);
        vault.init();
        const notes = makeNotesApi(h);
        const task = seedTask(h, { id: 'task_i11_supersede', packId: '3'.repeat(32) });
        const relPath = seedAiDraft(vault, task);
        const absPath = path.join(vault.root, ...relPath.split('/'));
        const draftBytes = fs.readFileSync(absPath);

        const written = notes.writeNote({
          subject: task.subject,
          course: task.course,
          lesson: task.lesson,
          taskId: task.id,
          packId: task.packId!,
          body: '# Agent 成品\n\n核实后的课程笔记正文。',
          organizedBy: 'agent',
          supersedeDraft: true
        });
        expect(written.ok).toBe(true);
        expect(written.supersededDraft).toBe(true);
        expect(written.archivedDraftPath).toBeTruthy();
        expect(fs.readFileSync(written.archivedDraftPath!, 'utf8')).toContain(
          '这是 AI 草稿占位正文'
        );
        const archivedStat = fs.statSync(written.archivedDraftPath!);
        expect(archivedStat.isFile()).toBe(true);
        expect(written.archivedDraftPath!.startsWith(vault.root)).toBe(false);
        const replaced = fs.readFileSync(absPath, 'utf8');
        expect(replaced).toContain('organized_by: "agent"');
        expect(replaced).toContain('distill_task_id: "task_i11_supersede"');
        expect(replaced).toContain(`distill_pack_id: "${task.packId}"`);
        expect(replaced).toContain('核实后的课程笔记正文');
        expect(replaced).not.toEqual(draftBytes.toString('utf8'));

        const completion = verifyVaultCompletionForTask({
          vault,
          draftsDir: h.draftsDir,
          task: h.tasks.getTask(task.id)!,
          expectedPackId: task.packId
        });
        expect(completion.error).toBeNull();
        expect(completion.relPath).toBe(relPath);

        // 用户手工成品：即使显式传 supersedeDraft/overwrite 也绝不覆盖。
        const userTask = seedTask(h, {
          id: 'task_i11_user_note',
          packId: '4'.repeat(32),
          lesson: '用户手写讲次'
        });
        const userRel = vault.noteRelPath(
          userTask.subject,
          userTask.course,
          userTask.lesson,
          'other'
        );
        const userAbs = path.join(vault.root, ...userRel.split('/'));
        fs.mkdirSync(path.dirname(userAbs), { recursive: true });
        const userContent = [
          '---',
          'studydesk: note',
          'kind: "笔记"',
          `subject: ${JSON.stringify(userTask.subject)}`,
          `course: ${JSON.stringify(userTask.course)}`,
          `lesson: ${JSON.stringify(userTask.lesson)}`,
          'organized_by: "user"',
          '---',
          '',
          '用户手写成品正文，不可覆盖。',
          ''
        ].join('\n');
        fs.writeFileSync(userAbs, userContent, 'utf8');
        const blocked = notes.writeNote({
          subject: userTask.subject,
          course: userTask.course,
          lesson: userTask.lesson,
          taskId: userTask.id,
          packId: userTask.packId!,
          body: '# 试图覆盖用户笔记\n\n不应生效',
          supersedeDraft: true,
          overwrite: true
        });
        expect(blocked.ok).toBe(false);
        expect(blocked.conflict).toBe(true);
        expect(fs.readFileSync(userAbs, 'utf8')).toBe(userContent);
        expect(fs.existsSync(vaultPublishIntentPath(h.draftsDir, userTask.id))).toBe(false);

        // overwrite:true 是 supersedeDraft 的等价显式开关，也只允许替换 ai-draft。
        const secondDraftTask = seedTask(h, {
          id: 'task_i11_overwrite_alias',
          packId: '4'.repeat(32),
          lesson: '第二讲'
        });
        seedAiDraft(vault, secondDraftTask);
        const overwritten = notes.writeNote({
          subject: secondDraftTask.subject,
          course: secondDraftTask.course,
          lesson: secondDraftTask.lesson,
          taskId: secondDraftTask.id,
          packId: secondDraftTask.packId!,
          body: '# 通过 overwrite 安全替换\n\n正文',
          overwrite: true
        });
        expect(overwritten.ok).toBe(true);
        expect(overwritten.supersededDraft).toBe(true);
        expect(overwritten.archivedDraftPath).toBeTruthy();
      } finally {
        await h.cleanup();
      }
    })();
  });

  it('mark_task_distilled 在同目录独立命名 + 被污染 intent 下降级 warnings 并成功推进', async () => {
    const h = createHarness('issue11-mark');
    const receiverToken = 'gh11-receiver-token';
    const receiver = await createReceiver({
      token: receiverToken,
      port: 0,
      tasks: h.tasks,
      notes: makeNotesApi(h),
      notesVault: new NotesVault(h.vaultRoot),
      onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
    });
    try {
      const vault = new NotesVault(h.vaultRoot);
      vault.init();
      const task = seedTask(h, { id: 'task_i11_mark', packId: '5'.repeat(32) });
      seedAiDraft(vault, task);

      // 同目录独立命名：Agent 将真实成品写到同目录另一个文件名。
      const independentLesson = '第 1 讲（独立命名）';
      const independentRel = vault.noteRelPath(
        task.subject,
        task.course,
        independentLesson,
        'other'
      );
      const independentAbs = path.join(vault.root, ...independentRel.split('/'));
      const written = writeDistillNote(vault, task, {
        subject: task.subject,
        course: task.course,
        lesson: independentLesson,
        body: '# Agent 独立命名成品\n\n核实后的正文。',
        organizedBy: 'agent'
      });
      expect(written.ok).toBe(true);

      // 模拟历史被拒写入留下的“路径/哈希不一致且无独占凭证”的污染 intent。
      const intentPath = vaultPublishIntentPath(h.draftsDir, task.id);
      fs.mkdirSync(path.dirname(intentPath), { recursive: true });
      fs.writeFileSync(
        intentPath,
        `${JSON.stringify(
          {
            version: 1,
            taskId: task.id,
            packId: task.packId,
            draftHash: 'c'.repeat(64),
            generationSeq: 0,
            relPath: vault.noteRelPath(task.subject, task.course, task.lesson, 'other'),
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z'
          },
          null,
          2
        )}\n`,
        'utf8'
      );

      const direct = verifyVaultCompletionForTask({
        vault,
        draftsDir: h.draftsDir,
        task: h.tasks.getTask(task.id)!,
        expectedPackId: task.packId
      });
      expect(direct.error).toBeNull();
      expect(direct.relPath).toBe(independentRel);
      expect(direct.warnings.join('\n')).toContain(independentRel);

      const response = await fetch(`${receiver.url}/api/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${receiverToken}`
        },
        body: JSON.stringify({
          status: 'distilled',
          expectedStatus: 'ready_for_agent',
          expectedPackId: task.packId,
          note_path: independentRel,
          progressLabel: '已蒸馏'
        })
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        task: DistillTask;
        warnings?: string[];
      };
      expect(body.ok).toBe(true);
      expect(body.task.status).toBe('distilled');
      expect(body.warnings).toBeTruthy();
      expect(body.warnings!.join('\n')).toContain(independentRel);
      // 任何文件都不得被改写或删除。
      expect(fs.readFileSync(independentAbs, 'utf8')).toContain('核实后的正文');
      expect(fs.existsSync(path.join(vault.root, ...iconPathFor(task, vault).split('/')))).toBe(
        true
      );
    } finally {
      await receiver.close();
      await h.cleanup();
    }
  });

  it('拒绝符号链接与 Vault 越界路径，绝不借 supersede 覆盖 Vault 外文件', () => {
    return (async () => {
      const h = createHarness('issue11-symlink');
      try {
        const vault = new NotesVault(h.vaultRoot);
        vault.init();
        const notes = makeNotesApi(h);
        const task = seedTask(h, {
          id: 'task_i11_symlink',
          packId: '7'.repeat(32),
          lesson: '符号链接讲次'
        });
        const rel = vault.noteRelPath(task.subject, task.course, task.lesson, 'other');
        const abs = path.join(vault.root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const outside = path.join(h.root, 'outside-ai-draft.md');
        const outsideContent = [
          '---',
          'studydesk: note',
          'organized_by: "ai-draft"',
          '---',
          '',
          'Vault 外部的 AI 草稿，绝不可被覆盖。',
          ''
        ].join('\n');
        fs.writeFileSync(outside, outsideContent, 'utf8');
        fs.symlinkSync(outside, abs);

        const rejected = notes.writeNote({
          subject: task.subject,
          course: task.course,
          lesson: task.lesson,
          taskId: task.id,
          packId: task.packId!,
          body: '# 试图通过符号链接覆盖\n\n不应生效',
          supersedeDraft: true,
          overwrite: true
        });
        expect(rejected.ok).toBe(false);
        expect(fs.readFileSync(outside, 'utf8')).toBe(outsideContent);
        expect(fs.lstatSync(abs).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(vaultPublishIntentPath(h.draftsDir, task.id))).toBe(false);

        const traversal = verifyVaultCompletionForTask({
          vault,
          draftsDir: h.draftsDir,
          task: h.tasks.getTask(task.id)!,
          expectedPackId: task.packId,
          notePath: '../outside-ai-draft.md'
        });
        expect(traversal.error).toContain('笔记路径不合法');

        const symlinkVerify = verifyVaultCompletionForTask({
          vault,
          draftsDir: h.draftsDir,
          task: h.tasks.getTask(task.id)!,
          expectedPackId: task.packId,
          notePath: rel
        });
        expect(symlinkVerify.error).toBeTruthy();
      } finally {
        await h.cleanup();
      }
    })();
  });

  function iconPathFor(task: DistillTask, vault: NotesVault): string {
    return vault.noteRelPath(task.subject, task.course, task.lesson, 'other');
  }
});

describe('Issue #15: 同 URL 重复捕获任务级 pack 隔离与计数口径', () => {
  it('两次新建同 URL web_distill 任务使用独立 packId，互不串帧/串段且 list_distill_tasks 与 pack 计数一致', async () => {
    const h = createHarness('issue15-isolation');
    try {
      const frames1 = [makePng(200, 30, 30), makePng(30, 200, 30)];
      const started1 = await h.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: SOURCE_URL,
          title: '抖音精讲',
          subject: '公开课',
          course: '抖音课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: false
        },
        captureFrameSequence(
          frames1.map((png, index) => ({
            png,
            anchorSeconds: index * 5,
            durationSeconds: 574.367
          })),
          SOURCE_URL,
          '抖音精讲'
        )
      );
      expect(started1.ok).toBe(true);
      const task1Id = started1.task!.id;
      await waitForTask(h.tasks, task1Id, (task) => task.frameCount >= 2);
      await h.service.stopWebDistill();
      const task1 = await waitForTask(
        h.tasks,
        task1Id,
        (task) => task.status === 'ready_for_agent'
      );
      expect(task1.packId).toMatch(/^[0-9a-f]{32}$/);
      const cards1 = h.store.listAllWithMeta().filter((card) => card.taskId === task1Id);
      expect(cards1).toHaveLength(2);
      expect(cards1.map((card) => card.anchorSeconds).sort((a, b) => a - b)).toEqual([0, 5]);
      expect(
        h.vpm
          .listScenes(task1.packId!)
          .scenes.map((scene) => scene.card_id)
          .sort()
      ).toEqual(cards1.map((card) => card.id).sort());
      expect(h.vpm.getManifest(task1.packId!).duration_s).toBe(574.367);

      const frames2 = [makePng(240, 240, 20), makePng(20, 240, 240), makePng(240, 20, 240)];
      const started2 = await h.service.startWebDistill(
        {
          mode: 'auto_capture',
          url: SOURCE_URL,
          title: '抖音精讲',
          subject: '公开课',
          course: '抖音课程',
          lesson: '第 1 讲',
          detectionMode: 'scene',
          captureAudio: false
        },
        captureFrameSequence(
          frames2.map((png, index) => ({
            png,
            anchorSeconds: 100 + index * 5,
            durationSeconds: 2111.367
          })),
          SOURCE_URL,
          '抖音精讲'
        )
      );
      expect(started2.ok).toBe(true);
      const task2Id = started2.task!.id;
      expect(task2Id).not.toBe(task1Id);
      const task2Early = await waitForTask(h.tasks, task2Id, (task) => task.frameCount >= 2);
      expect(task2Early.packId).toMatch(/^[0-9a-f]{32}$/);
      expect(task2Early.packId).not.toBe(task1.packId);

      // 第二个任务仍在采集时，第一个任务的 pack 不得被新帧或新时长污染。
      expect(h.vpm.listScenes(task1.packId!).scenes).toHaveLength(2);
      expect(h.vpm.getManifest(task1.packId!).duration_s).toBe(574.367);

      await waitForTask(h.tasks, task2Id, (task) => task.frameCount >= 3);
      await h.service.stopWebDistill();
      const task2 = await waitForTask(
        h.tasks,
        task2Id,
        (task) => task.status === 'ready_for_agent'
      );
      expect(task2.packId).toBe(task2Early.packId);
      const cards2 = h.store.listAllWithMeta().filter((card) => card.taskId === task2Id);
      expect(cards2).toHaveLength(3);
      expect(cards2.map((card) => card.anchorSeconds).sort((a, b) => a - b)).toEqual([
        100, 105, 110
      ]);
      const scene1Ids = h.vpm.listScenes(task1.packId!).scenes.map((scene) => scene.card_id);
      const scene2Ids = h.vpm.listScenes(task2.packId!).scenes.map((scene) => scene.card_id);
      expect(scene1Ids.sort()).toEqual(cards1.map((card) => card.id).sort());
      expect(scene2Ids.sort()).toEqual(cards2.map((card) => card.id).sort());
      expect(scene1Ids.some((id) => cards2.some((card) => card.id === id))).toBe(false);

      h.store.setTranscript(
        DAY,
        cards1[0]!.id,
        [
          { time: 1, text: 'T1-甲' },
          { time: 4, text: 'T1-乙' }
        ],
        null,
        { transcriptSource: 'captions', transcriptTimeBase: 'course_absolute' }
      );
      h.store.setTranscript(DAY, cards2[0]!.id, [{ time: 2, text: 'T2-甲' }], null, {
        transcriptSource: 'captions',
        transcriptTimeBase: 'course_absolute'
      });

      const listed = h.service.listDistillTasks();
      const row1 = listed.find((task) => task.id === task1Id)!;
      const row2 = listed.find((task) => task.id === task2Id)!;
      const scenes1 = h.vpm.listScenes(task1.packId!);
      const scenes2 = h.vpm.listScenes(task2.packId!);
      const transcript1 = h.vpm.getTranscript({ pack: task1.packId, offset: 0, limit: 1000 });
      const transcript2 = h.vpm.getTranscript({ pack: task2.packId, offset: 0, limit: 1000 });
      expect(row1.frameCount).toBe(scenes1.scenes.length);
      expect(row1.segmentCount).toBe(transcript1.total);
      expect(row2.frameCount).toBe(scenes2.scenes.length);
      expect(row2.segmentCount).toBe(transcript2.total);
      expect(row1.frameCount).toBe(2);
      expect(row1.segmentCount).toBe(2);
      expect(row2.frameCount).toBe(3);
      expect(row2.segmentCount).toBe(1);
      expect(
        (transcript1.segments as Array<{ text: string }>).every((segment) =>
          segment.text.startsWith('T1-')
        )
      ).toBe(true);
      expect(
        (transcript2.segments as Array<{ text: string }>).every((segment) =>
          segment.text.startsWith('T2-')
        )
      ).toBe(true);
      expect(h.vpm.getManifest(task1.packId!).duration_s).toBe(574.367);
      expect(h.vpm.getManifest(task2.packId!).duration_s).toBe(2111.367);
      expect(
        h.vpm
          .listPacks()
          .packs.map((pack) => pack.pack)
          .sort()
      ).toEqual([task1.packId!, task2.packId!].sort());

      // 通过真实 HTTP /api/tasks 路由（list_distill_tasks 的数据源）再核对一次口径。
      h.routes.registerRoute('video-distill', createVideoDistillRoutes(h.service, h.ctx));
      const token = 'gh15-list-tasks-token';
      const receiver = await createReceiver({
        token,
        port: 0,
        tasks: h.tasks,
        notes: makeNotesApi(h),
        notesVault: new NotesVault(h.vaultRoot),
        routes: h.routes,
        vpm: h.vpm,
        onCapture: () => ({ cardId: 'unused', anchor: '0:00' })
      });
      try {
        const res = await fetch(`${receiver.url}/api/tasks?status=ready_for_agent`, {
          headers: { authorization: `Bearer ${token}` }
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: boolean; tasks: DistillTask[] };
        const httpTask1 = body.tasks.find((task) => task.id === task1Id)!;
        const httpTask2 = body.tasks.find((task) => task.id === task2Id)!;
        expect(httpTask1.frameCount).toBe(scenes1.scenes.length);
        expect(httpTask1.segmentCount).toBe(transcript1.total);
        expect(httpTask2.frameCount).toBe(scenes2.scenes.length);
        expect(httpTask2.segmentCount).toBe(transcript2.total);
        expect(httpTask1.durationSeconds).toBe(574.367);
        expect(httpTask2.durationSeconds).toBe(2111.367);
      } finally {
        await receiver.close();
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe('Issue #12: duration_s 单一权威时长函数', () => {
  it('resolveAuthoritativeDurationSeconds 取最大有效视频时长，绝不累加多个捕获/音频段', () => {
    expect(
      resolveAuthoritativeDurationSeconds([
        574.367,
        574.367,
        500,
        null,
        undefined,
        -5,
        0,
        Number.NaN,
        Number.POSITIVE_INFINITY
      ])
    ).toBe(574.367);
    expect(resolveAuthoritativeDurationSeconds([574.367, 2111.367, 574.367])).toBe(2111.367);
    expect(resolveAuthoritativeDurationSeconds([])).toBeNull();
    expect(resolveAuthoritativeDurationSeconds(123.4567)).toBe(123.457);
  });

  it('get_manifest / get_frame_at / get_frames / record_evidence / report_issue / 任务摘要共用 574.367s', async () => {
    const h = createHarness('issue12-duration');
    try {
      const packId = '6'.repeat(32);
      const task = h.tasks.createTask({
        id: 'task_i12',
        kind: 'web_distill',
        status: 'ready_for_agent',
        packId,
        title: '时长一致性',
        subject: '数学',
        course: '数学课程',
        lesson: '第 1 讲',
        sourceUrl: SOURCE_URL,
        day: DAY,
        frameCount: 3,
        segmentCount: 0,
        durationSeconds: 574.367
      });
      const durations: Array<number | null> = [574.367, 574.367, 500];
      for (let index = 0; index < 3; index += 1) {
        h.store.saveCard({
          id: `card_i12_${index}`,
          day: DAY,
          created: `2026-12-24T10:0${index}:00+08:00`,
          source: 'webview',
          track: 'distill',
          course: '数学课程',
          courseUrl: SOURCE_URL,
          anchorSeconds: index * 10,
          note: `帧 ${index}`,
          width: 32,
          height: 18,
          png: makePng(20 + index * 40, 80, 160),
          durationSeconds: durations[index]!,
          taskId: task.id
        });
      }
      h.store.saveCard({
        id: 'card_i12_audio',
        day: DAY,
        created: '2026-12-24T10:04:00+08:00',
        source: 'webview',
        track: 'distill',
        course: '数学课程',
        courseUrl: SOURCE_URL,
        anchorSeconds: 25,
        note: '音频伴随卡',
        width: 32,
        height: 18,
        png: TINY_PNG,
        durationSeconds: null,
        taskId: task.id,
        audioOnly: true,
        hasImage: false
      });

      expect(h.vpm.getManifest(packId).duration_s).toBe(574.367);
      const frame = h.vpm.getFrameAt({ pack: packId, t: 10 });
      expect(frame.meta.duration_s).toBe(574.367);
      const batch = h.vpm.getFrames({ pack: packId, times: [0, 10] });
      expect(batch.meta.duration_s).toBe(574.367);
      const artifactId = (frame.meta.artifact as { id: string }).id;
      const evidence = h.vpm.recordEvidence({
        pack: packId,
        claim: '时长边界一致',
        start: 10,
        end: 20,
        assessment: 'unverified',
        artifact_ids: [artifactId]
      });
      expect((evidence.data as { source: { duration_s: number } }).source.duration_s).toBe(574.367);
      const issue = h.vpm.reportIssue({
        pack: packId,
        start: 10,
        end: 20,
        summary: '检查时长缺口',
        category: 'missing_context'
      });
      expect((issue.data as { source: { duration_s: number } }).source.duration_s).toBe(574.367);
      expect(() => h.vpm.getFrameAt({ pack: packId, t: 574.367 })).toThrow(/超出课程时长/);
      expect(() => h.vpm.getFrameAt({ pack: packId, t: 2111.367 })).toThrow(/超出课程时长/);

      const storedTask = h.tasks.getTask(task.id)!;
      expect(taskDurationSeconds(storedTask, h.store.listAllWithMeta())).toBe(574.367);
      const summary = buildUnifiedTaskSummary({
        ...storedTask,
        durationSeconds: 574.367
      });
      expect(summary.stats.videoDurationLabel).toBe(formatTaskDurationLabel(574.367));
      expect(summary.stats.videoDurationLabel).toBe('9:34');
    } finally {
      await h.cleanup();
    }
  });
});

describe('Issue #13: transcript_indices 与 get_transcript 共用视频绝对秒时间基', () => {
  it('窗口相对转录被统一映射为绝对秒；校验器复用同一 segment 源并给出精确时间基错误', async () => {
    const h = createHarness('issue13-timebase');
    try {
      const course = '音频课程';
      const url = 'https://example.test/audio-window';
      h.store.saveCard({
        id: 'card_i13_visual',
        day: DAY,
        created: '2026-12-24T10:00:00+08:00',
        source: 'webview',
        track: 'manual',
        course,
        courseUrl: url,
        anchorSeconds: 17,
        note: '画面',
        width: 32,
        height: 18,
        png: makePng(100, 120, 140),
        durationSeconds: 60
      });
      h.store.saveCard({
        id: 'card_i13_audio',
        day: DAY,
        created: '2026-12-24T10:00:01+08:00',
        source: 'webview',
        track: 'distill',
        course,
        courseUrl: url,
        anchorSeconds: 17,
        note: '音频伴随卡',
        width: 32,
        height: 18,
        png: TINY_PNG,
        durationSeconds: 60,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 17.024,
        audioDurationSeconds: 5.5,
        transcript: [
          { time: 0, text: '窗口内第一句' },
          { time: 0.899, text: '窗口内第二句' }
        ],
        transcriptSource: 'whisper-cli · test',
        transcriptTimeBase: 'window_relative'
      });

      const pack = h.vpm.listPacks().packs[0]!.pack;
      const page = h.vpm.getTranscript({ pack, offset: 0, limit: 1000 });
      const refs = page.segment_refs as Array<{
        index: number;
        start: number;
        end: number;
        segment_id: string;
      }>;
      expect(refs).toHaveLength(2);
      expect(refs[0]).toMatchObject({ index: 0, start: 17.024, end: 17.923 });
      expect(refs[1]).toMatchObject({ index: 1, start: 17.923, end: 22.524 });
      const segments = page.segments as Array<{ start: number; end: number }>;
      expect(segments[0]).toMatchObject({ start: 17.024, end: 17.923 });
      expect(segments[1]).toMatchObject({ start: 17.923, end: 22.524 });

      const evidence = h.vpm.recordEvidence({
        pack,
        claim: '引用窗口转写的绝对秒区间',
        start: 17.024,
        end: 22.524,
        assessment: 'transcript_only',
        transcript_indices: [0, 1]
      });
      const snapshot = (
        evidence.data as {
          transcript_snapshot: Array<{ index: number; start: number; end: number }>;
        }
      ).transcript_snapshot;
      expect(
        snapshot.map((segment) => ({
          index: segment.index,
          start: segment.start,
          end: segment.end
        }))
      ).toEqual(refs.map((ref) => ({ index: ref.index, start: ref.start, end: ref.end })));

      // 分页后的 index 仍是全局 index；用绝对秒校验第二句可通过。
      const page2 = h.vpm.getTranscript({ pack, offset: 1, limit: 1 });
      const page2Refs = page2.segment_refs as Array<{ index: number; start: number; end: number }>;
      expect(page2Refs[0]?.index).toBe(1);
      const issue = h.vpm.reportIssue({
        pack,
        start: 17.923,
        end: 22.524,
        summary: '引用第二句',
        category: 'transcript',
        transcript_indices: [page2Refs[0]!.index]
      });
      expect(issue.duplicate).toBe(false);
      expect(issue.kind).toBe('issue');
      expect(issue.pack).toBe(pack);

      expect(() =>
        h.vpm.recordEvidence({
          pack,
          claim: '错误使用相对秒',
          start: 0,
          end: 6,
          assessment: 'transcript_only',
          transcript_indices: [0]
        })
      ).toThrow(/timebase=audio_window_offset/);

      let failed: unknown;
      try {
        h.vpm.reportIssue({
          pack,
          start: 0,
          end: 6,
          summary: '错误使用相对秒',
          category: 'transcript',
          transcript_indices: [1]
        });
      } catch (error) {
        failed = error;
      }
      expect(failed).toBeInstanceOf(VpmError);
      const message = (failed as Error).message;
      expect(message).toContain('transcript_index 1');
      expect(message).toContain('[17.923, 22.524]s');
      expect(message).toContain('video_seconds');
      expect(message).toContain('timebase=audio_window_offset');
    } finally {
      await h.cleanup();
    }
  });

  it('未标 transcriptTimeBase 的旧窗口转录同样映射到视频绝对秒并与 get_transcript 同源', async () => {
    const h = createHarness('issue13-legacy-timebase');
    try {
      const course = '旧音频课程';
      const url = 'https://example.test/audio-legacy';
      h.store.saveCard({
        id: 'card_i13_legacy_visual',
        day: DAY,
        created: '2026-12-24T11:00:00+08:00',
        source: 'webview',
        track: 'manual',
        course,
        courseUrl: url,
        anchorSeconds: 30,
        note: '画面',
        width: 32,
        height: 18,
        png: makePng(140, 100, 60),
        durationSeconds: 60
      });
      h.store.saveCard({
        id: 'card_i13_legacy_audio',
        day: DAY,
        created: '2026-12-24T11:00:01+08:00',
        source: 'webview',
        track: 'distill',
        course,
        courseUrl: url,
        anchorSeconds: 30,
        note: '旧版音频伴随卡',
        width: 32,
        height: 18,
        png: TINY_PNG,
        durationSeconds: 60,
        audioOnly: true,
        hasImage: false,
        audioWindowStart: 30,
        audioDurationSeconds: 4,
        transcript: [
          { time: 0.2, text: '旧窗口第一句' },
          { time: 1.1, text: '旧窗口第二句' }
        ],
        transcriptSource: 'whisper-cli · legacy'
      });
      const pack = h.vpm.listPacks().packs[0]!.pack;
      const page = h.vpm.getTranscript({ pack, offset: 0, limit: 1000 });
      const refs = page.segment_refs as Array<{
        index: number;
        start: number;
        end: number;
      }>;
      expect(refs[0]).toMatchObject({ index: 0, start: 30.2, end: 31.1 });
      expect(refs[1]).toMatchObject({ index: 1, start: 31.1, end: 34 });
      const evidence = h.vpm.recordEvidence({
        pack,
        claim: '旧卡也按绝对秒取证',
        start: 30.2,
        end: 34,
        assessment: 'transcript_only',
        transcript_indices: [0, 1]
      });
      expect(
        (
          evidence.data as {
            transcript_snapshot: Array<{ start: number; end: number }>;
          }
        ).transcript_snapshot.map((segment) => [segment.start, segment.end])
      ).toEqual([
        [30.2, 31.1],
        [31.1, 34]
      ]);
      expect(() =>
        h.vpm.recordEvidence({
          pack,
          claim: '旧卡误用相对秒',
          start: 0,
          end: 4,
          assessment: 'transcript_only',
          transcript_indices: [0]
        })
      ).toThrow(/\[30\.2, 31\.1\]s.*timebase=audio_window_offset/);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Issue #14: OCR 首次冷启动 60s 超时与稳定的 configured 声明', () => {
  const ocrSuccessScript = `process.stdout.write(JSON.stringify({ ok: true, engine: 'macos-vision', model: 'VNRecognizeTextRequest-accurate', text: 'hello ocr', lines: [{ text: 'hello ocr', confidence: 0.99, box: [0.1, 0.1, 0.5, 0.1] }], width: 32, height: 18, elapsed_ms: 5 }));`;

  it('首次冷启动默认超时为 60s，成功暖机后默认 30s，显式 timeout_ms 仍按 [1s, 60s] 约束', () => {
    expect(OCR_COLD_START_TIMEOUT_MS).toBe(60_000);
    expect(OCR_WARM_TIMEOUT_MS).toBeGreaterThanOrEqual(25_000);
    expect(OCR_WARM_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    expect(resolveOcrTimeoutMs(undefined, { warmed: false })).toBe(60_000);
    expect(resolveOcrTimeoutMs(undefined, { warmed: true })).toBe(OCR_WARM_TIMEOUT_MS);
    expect(resolveOcrTimeoutMs(undefined)).toBe(60_000);
    expect(resolveOcrTimeoutMs(1_500)).toBe(1_500);
    expect(resolveOcrTimeoutMs(999_999)).toBe(60_000);
    expect(DEFAULT_OCR_TIMEOUT_MS).toBe(20_000);
  });

  it('provider 首调使用冷启动超时，首次成功后再用暖机超时', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-gh-ocr-cold-warm-'));
    try {
      const marker = path.join(root, 'warmed.marker');
      const fake = writeExecutableNodeScript(
        path.join(root, 'fake-ocr'),
        `const fs = require('node:fs');
const first = !fs.existsSync(${JSON.stringify(marker)});
if (first) fs.writeFileSync(${JSON.stringify(marker)}, '1');
const delay = first ? 900 : 1500;
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: true, engine: 'custom-cli', model: 'fake', text: 'ok', lines: [], width: 32, height: 18, elapsed_ms: delay }));
}, delay);`
      );
      const image = path.join(root, 'frame.png');
      fs.writeFileSync(image, TINY_PNG);
      const provider = createLocalOcrProvider({
        binaryPath: fake,
        env: {},
        coldStartTimeoutMs: 4000,
        warmTimeoutMs: 1000
      });
      const first = await provider.recognizeFile(image);
      expect(first.configured).toBe(true);
      expect(first.ok, JSON.stringify(first)).toBe(true);
      const second = await provider.recognizeFile(image);
      expect(second.configured).toBe(true);
      expect(second.ok).toBe(false);
      expect(second.reason).toContain('1000ms');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('二进制探测结果在 cwd 变化后保持稳定，不再在 local 与 none 之间翻转', async () => {
    const originalCwd = process.cwd();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-gh-ocr-cwd-'));
    try {
      const appRoot = path.join(root, 'app');
      const otherCwd = path.join(root, 'elsewhere');
      fs.mkdirSync(otherCwd, { recursive: true });
      const helper = writeExecutableNodeScript(
        path.join(appRoot, 'resources', 'ocr-macos'),
        ocrSuccessScript
      );
      const image = path.join(root, 'frame.png');
      fs.writeFileSync(image, TINY_PNG);
      process.chdir(appRoot);
      const provider = createLocalOcrProvider({ platform: 'darwin', env: {} });
      const before = provider.status();
      expect(before.configured).toBe(true);
      expect(before.provider).toBe('local');
      expect(fs.realpathSync(before.binaryPath!)).toBe(fs.realpathSync(helper));

      process.chdir(otherCwd);
      const after = provider.status();
      expect(after.configured).toBe(true);
      expect(after.available).toBe(true);
      expect(after.provider).toBe('local');
      expect(after.binaryPath).toBe(before.binaryPath);
      const result = await provider.recognizeFile(image);
      expect(result.configured).toBe(true);
      expect(result.ok).toBe(true);
      expect(result.provider).toBe('local');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('list_packs / get_manifest / ocr_frame 的 configured 声明严格一致且缓存后不翻转', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-gh-ocr-manifest-'));
    try {
      const appRoot = path.join(root, 'app');
      const helper = writeExecutableNodeScript(
        path.join(appRoot, 'resources', 'ocr-macos'),
        ocrSuccessScript
      );
      const provider = createLocalOcrProvider({
        appRoot,
        platform: 'darwin',
        env: {}
      });
      const h = createHarness('issue14-manifest', { ocrProvider: provider });
      try {
        h.store.saveCard({
          id: 'card_i14',
          day: DAY,
          created: '2026-12-24T10:00:00+08:00',
          source: 'webview',
          track: 'manual',
          course: 'OCR 课程',
          courseUrl: 'https://example.test/ocr',
          anchorSeconds: 0,
          note: 'OCR 帧',
          width: 32,
          height: 18,
          png: makePng(80, 120, 160),
          durationSeconds: 60
        });
        const pack = h.vpm.listPacks().packs[0]!.pack;
        const listedManifest = h.vpm.listPacks().packs[0]!;
        expect(listedManifest.capabilities.ocr).toBe(true);
        expect(listedManifest.limitations.join('\n')).toContain('OCR 可用');
        expect(listedManifest.limitations.join('\n')).not.toContain('未配置 OCR');

        const manifest1 = h.vpm.getManifest(pack);
        const manifest2 = h.vpm.getManifest(pack);
        expect(manifest1.capabilities.ocr).toBe(true);
        expect(manifest1.ocr).toMatchObject({
          available: true,
          configured: true,
          provider: 'local',
          engine: 'macos-vision'
        });
        expect(manifest2.ocr).toEqual(manifest1.ocr);

        const ocr = (await h.vpm.ocrFrame({ pack, t: 0 })) as Record<string, unknown>;
        expect(ocr).toMatchObject({
          configured: true,
          ok: true,
          provider: 'local',
          engine: 'macos-vision',
          text: 'hello ocr'
        });

        // 已验证二进制在运行期消失后仍保持同一 configured 声明（缓存不翻转），
        // manifest 与 ocr_frame 都如实返回 configured:true / provider:local。
        fs.rmSync(helper);
        const manifestAfterDelete = h.vpm.getManifest(pack);
        expect(manifestAfterDelete.capabilities.ocr).toBe(true);
        expect(manifestAfterDelete.ocr.configured).toBe(true);
        const ocrAfterDelete = (await h.vpm.ocrFrame({ pack, t: 0 })) as Record<string, unknown>;
        expect(ocrAfterDelete.configured).toBe(manifestAfterDelete.ocr.configured);
        expect(ocrAfterDelete.provider).toBe('local');
        expect(ocrAfterDelete.ok).toBe(false);
      } finally {
        await h.cleanup();
      }

      const unavailable = createHarness('issue14-unavailable', {
        ocrProvider: createLocalOcrProvider({
          binaryPath: path.join(root, 'missing-ocr'),
          env: {}
        })
      });
      try {
        unavailable.store.saveCard({
          id: 'card_i14_unavailable',
          day: DAY,
          created: '2026-12-24T10:00:00+08:00',
          source: 'webview',
          track: 'manual',
          course: 'OCR 课程',
          courseUrl: 'https://example.test/ocr-none',
          anchorSeconds: 0,
          note: 'OCR 帧',
          width: 32,
          height: 18,
          png: makePng(90, 130, 170),
          durationSeconds: 60
        });
        const pack = unavailable.vpm.listPacks().packs[0]!.pack;
        const manifest = unavailable.vpm.getManifest(pack);
        expect(manifest.capabilities.ocr).toBe(false);
        expect(manifest.ocr).toMatchObject({
          available: false,
          configured: false,
          provider: 'none',
          engine: 'none'
        });
        expect(unavailable.vpm.listPacks().packs[0]!.capabilities.ocr).toBe(false);
        const ocr = (await unavailable.vpm.ocrFrame({ pack, t: 0 })) as Record<string, unknown>;
        expect(ocr.configured).toBe(false);
        expect(ocr.provider).toBe('none');
        expect(ocr.reason).toContain('未配置 OCR');
      } finally {
        await unavailable.cleanup();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
