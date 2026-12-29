import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMcpBuildInvocation } from '../../scripts/mcp.mjs';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { FrameFeedbackStore } from '../../src/entities/feedback/frameFeedbackStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { VpmService } from '../../src/entities/vpm/vpmService';
import { VpmStore } from '../../src/entities/vpm/vpmStore';
import { listZipEntries, readZipEntry } from '../../src/plugins/pdf-ppt/pptx';
import { createDeskHomeClientFromBridge } from '../../src/renderer/src/modules/desk-home/client';
import {
  groupDistillQueueTasks,
  isSelectableDistillQueueProject
} from '../../src/shared/distillQueueGrouping';
import { DESK_IPC_CHANNELS } from '../../src/shared/studyDeskHomeContract';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-30';
const COURSE_URL = 'http://127.0.0.1:55111/integration-close.html';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

let root = '';
let store: StudyStore;
let tasks: TaskStore;
let feedback: FrameFeedbackStore;
let vpmStore: VpmStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v079-integration-'));
  store = new StudyStore(path.join(root, 'store'));
  store.init();
  tasks = new TaskStore({ dbPath: store.dbPath });
  tasks.init();
  feedback = new FrameFeedbackStore(path.join(root, 'user'));
  vpmStore = new VpmStore(store.dbPath);
  vpmStore.init();
});

afterEach(() => {
  vpmStore.close();
  feedback.close();
  tasks.close();
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function service(): VpmService {
  return new VpmService({
    store,
    vpmStore,
    frameFeedback: feedback,
    getTask: (id) => tasks.getTask(id),
    baseUrl: () => 'http://127.0.0.1:1',
    exportRoot: path.join(root, 'exports'),
    nowSeconds: () => 1_767_000_000
  });
}

function saveCard(id: string, anchorSeconds: number, overrides = {}) {
  return store.saveCard({
    id,
    day: DAY,
    created: `${DAY}T10:00:00Z`,
    source: 'webview',
    track: 'distill',
    course: '集成验证课程',
    courseUrl: COURSE_URL,
    anchorSeconds,
    width: 640,
    height: 360,
    png: TINY_PNG,
    ...overrides
  });
}

function summaryCardId(record: ReturnType<typeof saveCard>): string {
  return record.card.id;
}

function makeTask(id: string, overrides: Partial<DistillTask> = {}): DistillTask {
  const stamp = '2026-12-30T00:00:00.000Z';
  return {
    id,
    packId: null,
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: `课程 ${id}`,
    subject: '',
    course: '',
    lesson: '',
    sourceUrl: `https://example.test/${id}`,
    localPath: null,
    day: DAY,
    progress: 0,
    progressLabel: '',
    frameCount: 1,
    segmentCount: 0,
    durationSeconds: null,
    coverageNote: '',
    projectId: null,
    archivedAt: null,
    error: null,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides
  };
}

describe('v0.7.9 #24 + #25 cross-integration', () => {
  it('keeps user and sample values independently and keeps review bundles label-free', () => {
    const task = tasks.createTask({ id: 'task_labels', kind: 'web_distill', day: DAY });
    const record = saveCard('frame_dual_label', 3, { taskId: task.id });
    const cardId = summaryCardId(record);
    const vpm = service();
    const pack = vpm.listPacks().packs[0]!.pack;
    store.setUserFrameValues([{ cardId, value: 'useful' }]);
    feedback.configure(true, 500);
    feedback.recordAgentLabel('agent_unnecessary', () => ({
      card: record.card,
      imagePath: () => record.imagePath,
      agentReason: null,
      duplicateOf: null
    }));

    const readSpy = vi.spyOn(feedback, 'getPackSceneLabels');
    const enabledScene = vpm.listScenes(pack).scenes[0]!;
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(enabledScene).toMatchObject({
      card_id: cardId,
      user_frame_value: 'useful',
      frame_value: 'unnecessary',
      label_kind: 'agent_unnecessary'
    });

    feedback.configure(false, 500);
    readSpy.mockClear();
    const disabledScene = vpm.listScenes(pack).scenes[0]!;
    expect(readSpy).not.toHaveBeenCalled();
    expect(disabledScene).not.toHaveProperty('frame_value');
    expect(disabledScene).not.toHaveProperty('label_kind');
    expect(disabledScene).toMatchObject({ user_frame_value: 'useful' });

    store.setUserFrameValues([{ cardId, value: null }]);
    const clearedScene = vpm.listScenes(pack).scenes[0]!;
    expect(clearedScene).not.toHaveProperty('user_frame_value');
    expect(clearedScene).not.toHaveProperty('frame_value');
    expect(clearedScene).not.toHaveProperty('label_kind');
    expect(store.readUserFrameValues([cardId]).get(cardId)).toBeUndefined();
    feedback.configure(true, 500);
    const afterMainUndo = vpm.listScenes(pack).scenes[0]!;
    expect(afterMainUndo).not.toHaveProperty('user_frame_value');
    expect(afterMainUndo).toMatchObject({
      frame_value: 'unnecessary',
      label_kind: 'agent_unnecessary'
    });

    const descriptor = vpm.createReviewBundle(pack);
    const zip = vpm.exportZip(String(descriptor.id));
    for (const entry of listZipEntries(zip.buffer)) {
      const text = readZipEntry(zip.buffer, entry).toString('utf8');
      expect(text).not.toContain('user_frame_value');
      expect(text).not.toContain('frame_value');
      expect(text).not.toContain('label_kind');
    }
  });

  it('rejects an audioOnly card as duplicate_of', () => {
    const task = tasks.createTask({ id: 'task_audio_cover', kind: 'web_distill', day: DAY });
    saveCard('frame_visual', 2, { taskId: task.id });
    saveCard('frame_audio_cover', 0, {
      taskId: task.id,
      audioOnly: true,
      hasImage: false
    });
    const vpm = service();
    const pack = vpm.listPacks().packs[0]!.pack;
    feedback.configure(true, 500);
    const result = vpm.markFrameFeedback({
      pack,
      items: [
        {
          card_id: 'frame_visual',
          verdict: 'unnecessary',
          duplicate_of: 'frame_audio_cover'
        }
      ]
    });
    expect(result).toMatchObject({ recorded: 0, skipped: 1 });
    expect(result.results).toEqual([
      expect.objectContaining({
        outcome: 'skipped',
        error: expect.stringContaining('不是视觉采样帧')
      })
    ]);
  });
});

describe('v0.7.9 P1 project summaries and durable removal', () => {
  it('reads project summaries through a detached-capable bridge without a snapshot', async () => {
    const calls: string[] = [];
    const client = createDeskHomeClientFromBridge({
      invoke: async (channel: string) => {
        calls.push(channel);
        if (channel === DESK_IPC_CHANNELS.listProjectSummaries) {
          return [
            { id: 'active', name: '活跃项目', archivedAt: null },
            {
              id: 'archived',
              name: '已归档项目',
              archivedAt: '2026-12-30T00:00:00.000Z'
            }
          ];
        }
        throw new Error(`unexpected channel ${channel}`);
      }
    });
    const summaries = await client.listProjectSummaries();
    expect(calls).toEqual([DESK_IPC_CHANNELS.listProjectSummaries]);
    expect(summaries.map(({ id, name, archivedAt }) => ({ id, name, archivedAt }))).toEqual([
      { id: 'active', name: '活跃项目', archivedAt: null },
      {
        id: 'archived',
        name: '已归档项目',
        archivedAt: '2026-12-30T00:00:00.000Z'
      }
    ]);
    expect(summaries.filter(isSelectableDistillQueueProject)).toEqual([
      { id: 'active', name: '活跃项目', archivedAt: null }
    ]);
  });

  it('exposes read-only summaries and keeps archived projects out of the picker', () => {
    const desk = new StudyDeskHomeService({
      dbPath: store.dbPath,
      now: () => new Date('2026-12-30T00:00:00.000Z'),
      backfillOnInit: false
    });
    desk.init();
    try {
      const active = desk.saveProject({ name: '活跃项目' });
      const archived = desk.saveProject({ name: '已归档项目' });
      expect(active.ok && archived.ok).toBe(true);
      if (!active.ok || !archived.ok) return;
      expect(desk.archiveProject(archived.project.id).ok).toBe(true);
      const listed = desk.listProjects({ includeArchived: true });
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.projects.map(({ id, name, archivedAt }) => ({ id, name, archivedAt }))).toEqual(
        [
          expect.objectContaining({ id: active.project.id, name: '活跃项目', archivedAt: null }),
          expect.objectContaining({
            id: archived.project.id,
            name: '已归档项目',
            archivedAt: expect.any(String)
          })
        ]
      );
      expect(
        listed.projects.filter((project) => !project.archivedAt).map((project) => project.name)
      ).toEqual(['活跃项目']);
      expect(
        [
          { id: 'active', name: '活跃项目', archivedAt: null },
          { id: 'archived', name: '已归档项目', archivedAt: '2026-12-30T00:00:00.000Z' },
          { id: '  ', name: '空白 ID', archivedAt: null },
          { id: 'blank-name', name: '   ', archivedAt: null }
        ].filter(isSelectableDistillQueueProject)
      ).toEqual([{ id: 'active', name: '活跃项目', archivedAt: null }]);
      expect(
        [{ id: active.project.id, name: active.project.name, archivedAt: null }].filter(
          isSelectableDistillQueueProject
        )
      ).toHaveLength(1);
      expect(
        listed.projects
          .filter((project) => project.id === archived.project.id)
          .filter(isSelectableDistillQueueProject)
      ).toHaveLength(0);
    } finally {
      desk.close();
    }

    const policy = fs.readFileSync('src/main/trustedIpc.ts', 'utf8');
    expect(policy).toContain('[DESK_IPC_CHANNELS.listProjectSummaries]: WORKBENCH_AND_TASKS');
    expect(DESK_IPC_CHANNELS.listProjectSummaries).toBe('desk:list-project-summaries');
  });

  it('persists an explicit removal marker and does not re-infer the linked project', () => {
    const desk = new StudyDeskHomeService({
      dbPath: store.dbPath,
      now: () => new Date('2026-12-30T00:00:00.000Z'),
      backfillOnInit: false
    });
    desk.init();
    const project = desk.saveProject({ name: '原项目' });
    expect(project.ok).toBe(true);
    if (!project.ok) return;
    tasks.createTask({
      id: 'removed_task',
      kind: 'web_distill',
      status: 'distilled',
      day: DAY,
      projectId: project.project.id,
      title: '01 课程【系列甲】'
    });
    expect(tasks.getTask('removed_task')?.projectId).toBe(project.project.id);
    expect(tasks.assignTasksProject(['removed_task'], null)).toBe(1);
    const removed = tasks.getTask('removed_task')!;
    expect(removed.projectId).toBeNull();
    expect(removed.projectRemovedAt).toBeTruthy();

    const groups = groupDistillQueueTasks([removed], {
      projectNameByTaskId: { removed_task: '原项目' },
      projects: [{ id: 'proj_original', name: '原项目' }]
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('history-other');

    expect(removed.projectRemovedAt).toEqual(expect.any(String));
    expect(tasks.assignTasksProject(['removed_task'], project.project.id)).toBe(1);
    const reassigned = tasks.getTask('removed_task')!;
    expect(reassigned.projectId).toBe(project.project.id);
    expect(reassigned.projectRemovedAt).toBeNull();
    desk.close();
  });
});

describe('v0.7.9 P1 Windows Node 24 MCP build invocation', () => {
  it('uses process.execPath with npm_execpath, or a fixed cmd.exe line', () => {
    const npmExecPath = path.join(root, 'npm-cli.js');
    fs.writeFileSync(npmExecPath, '');
    expect(
      resolveMcpBuildInvocation(['run', 'build:main'], {
        platform: 'win32',
        npmExecPath,
        exists: (candidate: string) => fs.existsSync(candidate)
      })
    ).toEqual({ command: process.execPath, args: [npmExecPath, 'run', 'build:main'] });
    expect(
      resolveMcpBuildInvocation(['run', 'build:main'], {
        platform: 'win32',
        npmExecPath: '',
        exists: () => false
      })
    ).toEqual({
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', 'npm run build:main']
    });
    expect(() => resolveMcpBuildInvocation(['run', 'evil; rm -rf /'])).toThrow(
      /unexpected npm arguments/
    );
  });
});
