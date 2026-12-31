import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createSilentTestGuard } from '../../src/main/silentTestGuard';
import {
  loadSettings,
  sanitizeSettings,
  saveSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';
import {
  DistillQueueModule,
  isPausedInterruptedTask,
  taskStatusBadgeLabel,
  taskStatusBucket
} from '../../src/renderer/src/modules/DistillQueueModule';
import { TaskMaterialDrawer } from '../../src/renderer/src/ui/TaskMaterialDrawer';
import { buildQuickTaskSummary } from '../../src/renderer/src/ui/taskHumanSummary';
import type { AppState } from '../../src/shared/ipc';
import { DEFAULT_STUDYDESK_SETTINGS } from '../../src/shared/settings';
import { buildUnifiedTaskSummary } from '../../src/shared/taskSummary';
import type { TaskMaterialSnapshot } from '../../src/shared/taskInspector';
import type { DistillTask } from '../../src/shared/tasks';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function makeDesktop(overrides: Record<string, unknown> = {}) {
  return {
    showItemInFolder: vi.fn(),
    revealWithOpen: vi.fn(async () => undefined),
    openPath: vi.fn(async () => ''),
    openExternal: vi.fn(async () => undefined),
    trashItem: vi.fn(async () => undefined),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showMessageBox: vi.fn(async () => ({ response: -1, checkboxChecked: false })),
    ...overrides
  };
}

const BASE_TASK: DistillTask = {
  id: 'task-local',
  packId: null,
  kind: 'local_video',
  status: 'ready_for_agent',
  title: '演示视频',
  subject: '',
  course: '',
  lesson: '',
  sourceUrl: 'file:///tmp/demo.mp4',
  localPath: '/tmp/demo.mp4',
  day: '2026-12-27',
  progress: 100,
  progressLabel: '',
  frameCount: 36,
  segmentCount: 3,
  durationSeconds: 292,
  audioRecordedSeconds: 280,
  coverageNote: '',
  pendingAudioChunks: 0,
  failedAudioChunks: 0,
  audioChunkCount: 2,
  hasAudio: true,
  videoStorage: 'vault-move',
  vaultVideoRelPath: 'media/videos/demo.mp4',
  error: null,
  createdAt: '2026-12-27T09:00:00.000Z',
  updatedAt: '2026-12-27T09:10:00.000Z'
};

const noop = (): void => undefined;
const asyncNoop = async (): Promise<null> => null;

function makeAppState(tasks: DistillTask[]): AppState {
  return {
    tasks,
    day: BASE_TASK.day,
    selectedDay: BASE_TASK.day,
    cardCount: 0,
    course: { url: '', title: '', loading: false, failed: null }
  } as unknown as AppState;
}

function makeSnapshot(
  task: DistillTask,
  overrides: Partial<TaskMaterialSnapshot> = {}
): TaskMaterialSnapshot {
  const summary = buildUnifiedTaskSummary(task);
  return {
    ok: true,
    taskId: task.id,
    title: task.title,
    day: task.day,
    sourceUrl: task.sourceUrl,
    packId: task.packId,
    kind: task.kind,
    status: task.status,
    interruptedAt: task.interruptedAt ?? null,
    summary,
    stats: summary.stats,
    videoStorage: task.videoStorage ?? 'external',
    vaultVideoRelPath: task.vaultVideoRelPath ?? null,
    hostedVideoAvailable: true,
    sourceVideoMissing: false,
    sourceDisplayName: task.kind === 'local_video' ? 'demo.mp4' : 'bilibili.com',
    webJumpSupported: task.kind === 'web_distill',
    frames: [],
    totalFrames: task.frameCount,
    transcripts: [],
    totalTranscripts: task.segmentCount,
    audioChunksCount: task.audioChunkCount ?? 0,
    pendingAudioChunks: task.pendingAudioChunks ?? 0,
    failedAudioChunks: task.failedAudioChunks ?? 0,
    foregroundNote: null,
    ...overrides
  };
}

describe('silentTestGuard.trashItem', () => {
  it('records only the operation intent in silent mode and never touches the OS trash', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-trash-silent-'));
    const logPath = path.join(root, 'desktop.jsonl');
    try {
      const desktop = makeDesktop();
      const guard = createSilentTestGuard(desktop, {
        env: { STUDYDESK_E2E_SILENT: '1', STUDYDESK_E2E_DESKTOP_LOG: logPath },
        logPath
      });
      await expect(guard.trashItem('/tmp/private-lecture.mp4')).resolves.toBeUndefined();
      expect(desktop.trashItem).not.toHaveBeenCalled();
      expect(guard.getIntents()).toEqual([{ operation: 'trashItem' }]);
      const logged = fs.readFileSync(logPath, 'utf8');
      expect(logged).not.toContain('private-lecture');
      expect(logged).toContain('{"operation":"trashItem"}');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('forwards the path to the real trash operation when silent mode is off', async () => {
    const desktop = makeDesktop();
    const guard = createSilentTestGuard(desktop, { env: {} });
    await guard.trashItem('/tmp/lecture.mp4');
    expect(desktop.trashItem).toHaveBeenCalledExactlyOnceWith('/tmp/lecture.mp4');
    expect(guard.getIntents()).toEqual([]);
  });
});

describe('settingsStore distill.localVideoHostingMode', () => {
  it('defaults to move, persists copy to YAML, and sanitizes invalid values', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-hosting-mode-'));
    try {
      const userDataDir = path.join(root, 'userdata');
      const options = { env: {}, homeDir: root };
      expect(DEFAULT_STUDYDESK_SETTINGS.distill.localVideoHostingMode).toBe('move');

      const defaults = loadSettings(userDataDir, options);
      expect(defaults.distill.localVideoHostingMode).toBe('move');
      expect(toSettingsSummary(defaults, 0).localVideoHostingMode).toBe('move');

      const saved = saveSettings(
        userDataDir,
        { distill: { localVideoHostingMode: 'copy' } },
        options
      );
      expect(saved.distill.localVideoHostingMode).toBe('copy');

      const yamlPath = path.join(userDataDir, 'config.yaml');
      expect(fs.readFileSync(yamlPath, 'utf8')).toContain('localVideoHostingMode: copy');

      const reloaded = loadSettings(userDataDir, options);
      expect(reloaded.distill.localVideoHostingMode).toBe('copy');
      expect(toSettingsSummary(reloaded, 0).localVideoHostingMode).toBe('copy');

      expect(
        sanitizeSettings({ distill: { localVideoHostingMode: 'shred' } }).distill
          .localVideoHostingMode
      ).toBe('move');
      expect(
        sanitizeSettings({ distill: { localVideoHostingMode: 'move' } }).distill
          .localVideoHostingMode
      ).toBe('move');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('unified task summary delegation', () => {
  it('queue quick summary delegates to buildUnifiedTaskSummary with neutral wording', () => {
    const task: DistillTask = { ...BASE_TASK, pendingAudioChunks: 2, segmentCount: 0 };
    const quick = buildQuickTaskSummary(task);
    expect(quick).toEqual(buildUnifiedTaskSummary(task));
    const text = [
      quick.headline,
      ...quick.pills.map((pill) => pill.label),
      ...quick.metaParts
    ].join('\n');
    for (const banned of ['老师原话', '课堂录音', '随堂笔记']) {
      expect(text).not.toContain(banned);
    }
  });
});

describe('main / preload source action wiring', () => {
  const mainSource = readSource('src/main/main.ts');
  const preloadSource = readSource('src/preload/app.ts');
  const ipcSource = readSource('src/shared/ipc.ts');

  it('injects Vault hosting context and registers strict-frame source IPC handlers', () => {
    expect(mainSource).toContain('getVaultRoot: () => notesVault.root');
    expect(mainSource).toContain('trashFile: (absPath) => desktop.trashItem(absPath)');
    expect(mainSource).toContain('isTrustedWorkbenchFrameSender');
    expect(mainSource).toContain('event.senderFrame === sender.mainFrame');
    expect(mainSource).toContain('IPC.TasksVideoAction');
    expect(mainSource).toContain('IPC.TasksRelinkLocalVideo');
    expect(mainSource).toContain('IPC.TasksOpenWebSource');
    expect(mainSource).toContain('IPC.VaultEnsureVideoGitignore');
    expect(mainSource).toContain('resolveTaskVideoTarget');
    expect(mainSource).toContain('resolveTaskWebJump');
    expect(mainSource).toContain('canSafelyTrashTaskVaultVideo');
    expect(mainSource).toContain('ensureVaultMediaGitignore(notesVault.root)');
    expect(mainSource).toContain('redactUrlForLog');

    expect(ipcSource).toContain("TasksVideoAction: 'tasks:video-action'");
    expect(ipcSource).toContain("TasksRelinkLocalVideo: 'tasks:relink-local-video'");
    expect(ipcSource).toContain("TasksOpenWebSource: 'tasks:open-web-source'");
    expect(ipcSource).toContain("VaultEnsureVideoGitignore: 'vault:ensure-video-gitignore'");

    expect(preloadSource).toContain('IPC.TasksVideoAction');
    expect(preloadSource).toContain('IPC.TasksRelinkLocalVideo');
    expect(preloadSource).toContain('IPC.TasksOpenWebSource');
    expect(preloadSource).toContain('IPC.VaultEnsureVideoGitignore');
  });
});

describe('DistillQueueModule / TaskMaterialDrawer Phase 3 UI contracts', () => {
  const queueSource = readSource('src/renderer/src/modules/DistillQueueModule.tsx');
  const drawerSource = readSource('src/renderer/src/ui/TaskMaterialDrawer.tsx');
  const cssSource = readSource('src/renderer/src/styles/distill-subview.css');

  it('removes narrow domain copy, duplicate stats and inline technical details from the queue', () => {
    for (const banned of ['考研数学', '深度学习', '老师原话', '看课', 'queue-inline-stats']) {
      expect(queueSource, `queue source should not contain ${banned}`).not.toContain(banned);
    }
    expect(queueSource).not.toContain('<details');
    expect(queueSource).not.toContain('className="task-tech-details"');
    expect(queueSource).not.toContain('task-human-headline');
    expect(queueSource).not.toContain('human-pills-row');
    expect(queueSource).not.toContain('素材已齐备');
    expect(queueSource).not.toContain('待蒸馏 {readyCount} · 进行中');
    expect(drawerSource).not.toContain('老师原话');
    expect(drawerSource).not.toContain('画面画廊');
    expect(drawerSource).not.toContain('<details');
    expect(drawerSource).not.toContain('material-inspector-headline');
  });

  it('builds three-layer cards: title + one status badge + one primary + overflow menu, meta line, thumbs +N', () => {
    expect(queueSource).toContain('task-row-head');
    expect(queueSource).toContain('task-status-badge');
    expect(queueSource).toContain('task-primary-btn');
    expect(queueSource).toContain('task-overflow-btn');
    expect(queueSource).toContain('task-overflow-menu');
    expect(queueSource).toContain('task-overflow-divider');
    expect(queueSource).toContain('task-meta-line');
    expect(queueSource).toContain("metaParts.join(' · ')");
    expect(queueSource).toContain('Vault 托管');
    expect(queueSource).toContain('task-thumb-strip');
    expect(queueSource).toContain('task-thumb-more-tile');
    expect(queueSource).toContain('+{extraThumbs}');
    expect(queueSource).toContain('仅移除任务记录，不删除原视频或 Vault 托管视频');
    expect(queueSource).toContain('task-delete-confirm');
    expect(queueSource).toContain('onFetchTaskThumbs(ids, 5)');
    expect(queueSource).toContain('task-tech-modal');
    expect(queueSource).not.toContain('查看全部 {task.frameCount} 张');

    const css = cssSource;
    expect(css).toContain('.task-overflow-menu');
    expect(css).toMatch(/\.distill-module \.task-thumb-tile\s*\{[^}]*border-radius:\s*8px/);
    expect(css).toMatch(/\.distill-module \.task-meta-line\s*\{[^}]*tabular-nums/);
    expect(css).toMatch(/\.task-status-badge\.is-distilled[\s\S]*?background:\s*transparent/);
  });

  it('supports explicit local video hosting mode defaults and the gitignore helper', () => {
    expect(queueSource).toContain('localVideoHostingMode?: LocalVideoHostingMode');
    expect(queueSource).toContain("localVideoHostingMode: defaultLocalVideoHostingMode = 'move'");
    expect(queueSource).toContain('setLocalHostingMode');
    expect(queueSource).toContain('hostingMode: localHostingMode');
    expect(queueSource).toContain('local-hosting-move');
    expect(queueSource).toContain('local-hosting-copy');
    expect(queueSource).toContain('移动到 Vault 统一管理');
    expect(queueSource).toContain('复制到 Vault');
    expect(queueSource).toContain('&lt;Vault&gt;/media/videos/');
    expect(queueSource).toContain('写入 .gitignore 排除大视频');
    expect(queueSource).toContain('onEnsureVideoGitignore');
    expect(queueSource).toContain('runEnsureVideoGitignore');
    expect(cssSource).toContain('.hosting-mode-block');
  });

  it('wires web/local source direct actions and detail stat strip + underline tabs', () => {
    expect(queueSource).toContain('onOpenCourse');
    expect(queueSource).toContain('onTaskVideoAction');
    expect(queueSource).toContain('onRelinkTaskLocalVideo');
    expect(queueSource).toContain('onOpenTaskWebSource');
    expect(queueSource).toContain('onPickLocalVideo={onPickLocalVideo}');

    expect(drawerSource).toContain('data-testid="inspector-open-video"');
    expect(drawerSource).toContain('data-testid="inspector-relink-video"');
    expect(drawerSource).toContain('data-testid="inspector-open-web"');
    expect(drawerSource).toContain('sourceVideoMissing');
    expect(drawerSource).toContain('handleRelinkVideo');
    expect(drawerSource).toContain('handleOpenWebSource');
    expect(drawerSource).toContain('handleOpenInWorkbench');
    expect(drawerSource).toContain('data-testid="lightbox-open-web-frame"');
    expect(drawerSource).toContain('data-testid="lightbox-open-in-workbench"');
    expect(drawerSource).toContain('data-testid="lightbox-open-video"');
    expect(drawerSource).toContain('已打开原网页，请跳转至');
    expect(drawerSource).toContain('material-stat-strip');
    expect(drawerSource).toContain('关键画面');
    expect(drawerSource).toContain('语音转写');
    expect(drawerSource).toContain('录音时长');
    expect(drawerSource).toContain('视频时长');
    expect(drawerSource).toContain('material-underline-tab');
    expect(drawerSource).toContain('伴看笔记与覆盖率');
    expect(drawerSource).toContain('data-testid="inspector-overflow-btn"');
    expect(drawerSource).toContain('data-testid="inspector-tech-details"');

    expect(cssSource).toContain('.material-stat-strip');
    expect(cssSource).toContain('.material-stat-cell + .material-stat-cell');
    expect(cssSource).toContain('.material-underline-tab.is-active::after');
    expect(cssSource).toMatch(/\.material-underline-tab\.is-active::after\s*\{[^}]*height:\s*2px/);
    expect(cssSource).toMatch(/\.material-stat-label\s*\{[^}]*font-size:\s*11px/);
  });

  it('renders the queue card with one status badge, one meta line and no duplicate headline/capsules', () => {
    const html = renderToStaticMarkup(
      createElement(DistillQueueModule, {
        state: makeAppState([BASE_TASK]),
        surfaceMode: 'focused',
        onPickLocalVideo: asyncNoop as never,
        onSubmitLocalVideo: asyncNoop as never,
        onStartWebDistill: asyncNoop as never,
        onStopWebDistill: asyncNoop as never,
        onPromoteManual: asyncNoop as never,
        onUpdateTask: asyncNoop as never,
        onDeleteTask: async () => true,
        onCopyText: async () => true,
        onToast: noop
      })
    );
    expect(html).toContain('演示视频');
    expect(html).toContain('task-status-badge');
    expect(html.match(/class="[^"]*task-status-badge/g)?.length).toBe(1);
    expect(html).toContain('task-meta-line');
    expect(html).toContain('本地视频 · Vault 托管 · 4:52 · 36 帧 · 已转写 3 条 · 12-27');
    expect(html.match(/class="[^"]*task-primary-btn/g)?.length).toBe(1);
    expect(html.match(/class="[^"]*task-overflow-btn/g)?.length).toBe(1);
    expect(html).toContain('复制给 Agent');
    expect(html).toContain('任务队列');
    expect(html).not.toContain('素材已齐备');
    expect(html).not.toContain('老师原话');
    expect(html).not.toContain('考研数学');
    expect(html).not.toContain('human-pill');
    expect(html).not.toContain('queue-inline-stats');
    expect(html).not.toContain('待蒸馏 1 · 进行中');
  });

  it('renders the detail identity header, stat strip, underline tabs and local source actions', () => {
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        snapshot: makeSnapshot(BASE_TASK),
        coverage: null,
        runningAsr: false,
        onClose: noop,
        onRefresh: asyncNoop as never,
        onVideoAction: async () => ({ ok: true as const, displayName: 'demo.mp4' }),
        onRelinkLocalVideo: async () => ({ ok: true }),
        onOpenWebSource: async () => ({
          ok: true as const,
          timestampApplied: false,
          platform: 'generic' as const
        }),
        onOpenCourse: async () => true,
        onCopyAgent: noop,
        onGenerateAiDraft: noop,
        onToast: noop
      })
    );
    expect(html).toContain('data-testid="back-to-task-queue"');
    expect(html).toContain('本地视频 · Vault 托管 · demo.mp4');
    expect(html).toContain('data-testid="inspector-open-video"');
    expect(html).toContain('打开原视频');
    expect(html).toContain('material-stat-strip');
    expect(html).toContain('关键画面');
    expect(html).toContain('语音转写');
    expect(html).toContain('录音时长');
    expect(html).toContain('视频时长');
    expect(html).toContain('36 张');
    expect(html).toContain('3 条');
    expect(html).toContain('4:40');
    expect(html).toContain('4:52');
    expect(html).toContain('material-underline-tab');
    expect(html).toContain('关键画面 (36)');
    expect(html).toContain('语音转写 (3)');
    expect(html).toContain('伴看笔记与覆盖率');
    expect(html).toContain('data-testid="inspector-tab-frames"');
    expect(html).toContain('data-testid="inspector-tab-transcripts"');
    expect(html).toContain('data-testid="inspector-tab-note"');
    expect(html).toContain('data-testid="inspector-overflow-btn"');
    expect(html).toContain('在 Finder 显示原视频');
    expect(html).toContain('查看技术元数据');
    expect(html).not.toContain('老师原话');
    expect(html).not.toContain('画面画廊');
    expect(html).not.toContain('human-pill');
    expect(html).not.toContain('material-tech-details');
  });

  it('shows manual marks on all frames without hiding the discarded image', () => {
    const frame = { cardId: 'a', anchorSeconds: 1, anchorLabel: '0:01', imageUrl: 'asset://a', imageRelPath: 'a.png', sourceLabel: '截图', track: 'distill' as const, note: '', createdAt: '', fileExists: true };
    const html = renderToStaticMarkup(createElement(TaskMaterialDrawer, {
      open: true, loading: false, snapshot: makeSnapshot(BASE_TASK, { frames: [{ ...frame, userFrameValue: 'useful' }, { ...frame, cardId: 'b', userFrameValue: 'unnecessary' }, { ...frame, cardId: 'c' }] }),
      coverage: null, runningAsr: false, onClose: noop, onDeleteFrame: async () => true
    }));
    expect(html.match(/data-testid="gallery-frame-card"/g)).toHaveLength(3);
    expect(html).toContain('frame-mark-label useful');
    expect(html).toContain('frame-mark-label unnecessary');
    expect(html).toContain('is-unnecessary');
    expect(html).toContain('从素材中删除这张画面');
    const css = readSource('src/renderer/src/styles/distill-subview.css');
    expect(css).toMatch(/\.is-unnecessary \.material-frame-img\s*\{\s*opacity:\s*0?\.45;\s*filter:\s*grayscale\(88%\)/);
    expect(css).toMatch(/\.is-duplicate \.material-frame-img\s*\{\s*opacity:\s*0?\.56;\s*filter:\s*grayscale\(60%\)/);
    expect(css).toContain('.material-frame-card.is-unnecessary.is-selected .material-frame-img');
    expect(css).toContain('.material-frame-card.is-duplicate.is-selected .material-frame-img');
  });

  it('renders a missing-video warning with relink action instead of open', () => {
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        snapshot: makeSnapshot(BASE_TASK, {
          sourceVideoMissing: true,
          hostedVideoAvailable: false
        }),
        coverage: null,
        runningAsr: false,
        onClose: noop,
        onRelinkLocalVideo: async () => ({ ok: true }),
        onPickLocalVideo: async () => ({ canceled: true, filePath: null, fileName: null })
      })
    );
    expect(html).toContain('data-testid="source-video-missing"');
    expect(html).toContain('原视频文件不可用');
    expect(html).toContain('data-testid="inspector-relink-video"');
    expect(html).toContain('重新定位视频');
    expect(html).not.toContain('data-testid="inspector-open-video"');
  });

  it('renders the web source direct actions when the task supports safe web jumps', () => {
    const webTask: DistillTask = {
      ...BASE_TASK,
      id: 'task-web',
      kind: 'web_distill',
      title: '网页演示',
      sourceUrl: 'https://www.bilibili.com/video/BV1demo',
      localPath: null,
      videoStorage: 'external',
      vaultVideoRelPath: null
    };
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        snapshot: makeSnapshot(webTask),
        coverage: null,
        runningAsr: false,
        onClose: noop,
        onOpenWebSource: async () => ({
          ok: true as const,
          timestampApplied: true,
          platform: 'bilibili' as const
        }),
        onOpenCourse: async () => true
      })
    );
    expect(html).toContain('网页视频 · bilibili.com');
    expect(html).toContain('data-testid="inspector-open-web"');
    expect(html).toContain('在工作台打开');
    expect(html).toContain('在外部浏览器打开');
    expect(html).not.toContain('data-testid="inspector-open-video"');
    expect(html).not.toContain('在 Finder 显示原视频');
  });
});

describe('queue status and failed task affordances', () => {
  it('assigns every status to exactly one visible bucket', () => {
    const statuses: DistillTask['status'][] = [
      'queued',
      'preparing',
      'ready_for_agent',
      'distilled',
      'failed',
      'cancelled'
    ];
    const buckets = ['preparing', 'ready_for_agent', 'distilled', 'failed', 'cancelled'];
    expect(
      buckets.reduce(
        (sum, bucket) =>
          sum + statuses.filter((status) => taskStatusBucket(status) === bucket).length,
        0
      )
    ).toBe(statuses.length);
  });
  it('renders a failed empty web task with a direct title control and a workbench action', () => {
    const failed: DistillTask = {
      ...BASE_TASK,
      kind: 'web_distill',
      status: 'failed',
      sourceUrl: 'https://example.com/video',
      frameCount: 0,
      segmentCount: 0,
      audioChunkCount: 0,
      hasAudio: false,
      error: 'download failed'
    };
    const html = renderToStaticMarkup(
      createElement(DistillQueueModule, {
        state: makeAppState([failed]),
        surfaceMode: 'focused',
        onPickLocalVideo: asyncNoop as never,
        onSubmitLocalVideo: asyncNoop as never,
        onStartWebDistill: asyncNoop as never,
        onStopWebDistill: asyncNoop as never,
        onPromoteManual: asyncNoop as never,
        onUpdateTask: asyncNoop as never,
        onDeleteTask: async () => true,
        onCopyText: async () => true,
        onToast: noop,
        onOpenCourse: async () => true,
        onInspectTask: asyncNoop as never
      })
    );
    expect(html).toContain('查看错误详情');
    expect(html).not.toContain('title="点击查看素材"');
    expect(html).toContain('在学习台打开');
    expect(html).toContain('查看错误详情');
    expect(html).toContain('失败 (1)');
    expect(html).not.toContain('>查看素材</span>');
  });
});

describe('item 301 · interrupted preparation affordances', () => {
  const pausedTask: DistillTask = {
    ...BASE_TASK,
    id: 'task-paused',
    kind: 'web_distill',
    status: 'preparing',
    title: '06 矩阵计算 【动手学深度学习v2】',
    sourceUrl: 'https://www.bilibili.com/video/BV1eK4y1U7Qy?p=6',
    frameCount: 10,
    pendingAudioChunks: 18,
    audioChunkCount: 18,
    progress: 40,
    progressLabel: '已暂停 · 已保留 10 帧 · 18 段音频待转写，可继续蒸馏或直接结束备料',
    interruptedAt: '2026-12-29T10:20:00.000Z',
    error: null
  };

  it('labels the same preparing enum as「已暂停」only when the interruption marker exists', () => {
    expect(isPausedInterruptedTask(pausedTask)).toBe(true);
    expect(taskStatusBadgeLabel(pausedTask)).toBe('已暂停');
    expect(taskStatusBadgeLabel({ ...pausedTask, interruptedAt: null })).toBe('备料中');
    expect(taskStatusBadgeLabel({ ...pausedTask, archivedAt: '2026-12-29T11:00:00Z' })).toBe(
      '备料中'
    );
  });

  it('renders 已暂停 + honest counts and keeps the card head to one primary + one overflow', () => {
    const html = renderToStaticMarkup(
      createElement(DistillQueueModule, {
        state: makeAppState([pausedTask]),
        surfaceMode: 'focused',
        onPickLocalVideo: asyncNoop as never,
        onSubmitLocalVideo: asyncNoop as never,
        onStartWebDistill: asyncNoop as never,
        onStopWebDistill: asyncNoop as never,
        onPromoteManual: asyncNoop as never,
        onUpdateTask: asyncNoop as never,
        onDeleteTask: async () => true,
        onCopyText: async () => true,
        onToast: noop,
        onOpenCourse: async () => true,
        onFinishPreparation: asyncNoop as never
      })
    );
    expect(html).toContain('已暂停');
    expect(html).toContain('已保留 10 帧');
    expect(html).toContain('18 段音频待转写');
    expect(html).not.toContain('>备料中<');
    expect(html).not.toContain('task-primary-btn');
    expect(html.match(/class="[^"]*task-overflow-btn/g)?.length).toBe(1);
    const queueSnippet = readSource('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(queueSnippet).toContain('data-testid="menu-resume-distill"');
    expect(queueSnippet).toContain('data-testid="menu-finish-preparation"');
  });

  it('keeps the IPC / preload / policy wiring for finish and explicit resume', () => {
    const ipcSource = readSource('src/shared/ipc.ts');
    const preloadSource = readSource('src/preload/app.ts');
    const mainSource = readSource('src/main/main.ts');
    const trustedSource = readSource('src/main/trustedIpc.ts');
    expect(ipcSource).toContain("TasksFinishPreparation: 'tasks:finish-preparation'");
    expect(preloadSource).toContain('IPC.TasksFinishPreparation');
    expect(mainSource).toContain('IPC.TasksFinishPreparation');
    expect(trustedSource).toContain('[IPC.TasksFinishPreparation]');
    expect(ipcSource).toContain("TasksStartWebDistill: 'tasks:start-web-distill'");
    expect(preloadSource).toContain('IPC.TasksStartWebDistill');
    expect(mainSource).toContain('TasksStartWebDistill');
    expect(readSource('src/shared/tasks.ts')).toContain('resumeTaskId?: string;');
  });

  it('uses the fixed-size badge styling without inserting inline panels', () => {
    const cssSource = readSource('src/renderer/src/styles/distill-subview.css');
    const queueSource = readSource('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(cssSource).toMatch(
      /\.task-status-badge\.is-paused[\s\S]*?background:\s*var\(--color-surface-subtle\)/
    );
    expect(cssSource).toContain('.progress-fill.is-paused');
    expect(queueSource).toContain('menu-resume-distill');
    expect(queueSource).toContain('menu-finish-preparation');
    expect(queueSource).not.toContain('task-paused-inline-panel');
  });
});
