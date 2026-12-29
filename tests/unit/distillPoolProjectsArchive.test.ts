import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { StudyDeskHomeService } from '../../src/entities/desk/service';

const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXED_NOW = '2026-12-29T12:00:00.000Z';
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(): {
  dir: string;
  dbPath: string;
  desk: StudyDeskHomeService;
  tasks: TaskStore;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-pool-archive-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'studydesk.db');
  const now = () => new Date(FIXED_NOW);
  const desk = new StudyDeskHomeService({ dbPath, now, backfillOnInit: false });
  desk.init();
  const tasks = new TaskStore({ dbPath, now });
  tasks.init();
  return { dir, dbPath, desk, tasks };
}

describe('TaskStore project assignment & archive (蒸馏池自由归组/归档)', () => {
  it('adds project_id and archived_at columns idempotently and defaults DTO fields to null', () => {
    const { dbPath, tasks } = makeFixture();
    tasks.close();
    const reopened = new TaskStore(dbPath);
    reopened.init();
    reopened.init();
    try {
      const db = new DatabaseSync(dbPath);
      try {
        const columns = (
          db.prepare('PRAGMA table_info(distill_tasks)').all() as Array<{
            name: string;
          }>
        ).map((row) => row.name);
        expect(columns).toContain('project_id');
        expect(columns).toContain('archived_at');
      } finally {
        db.close();
      }
      const task = reopened.createTask({
        id: 'task-defaults',
        kind: 'web_distill',
        title: '默认字段',
        day: '2026-12-29'
      });
      expect(task.projectId).toBeNull();
      expect(task.archivedAt).toBeNull();
      expect(reopened.getTask('task-defaults')).toMatchObject({
        projectId: null,
        archivedAt: null
      });
    } finally {
      reopened.close();
    }
  });

  it('assigns a batch to an existing project, validates active projects, and clears with null', () => {
    const { desk, tasks } = makeFixture();
    try {
      const project = desk.saveProject({ name: '动手学深度学习v2' });
      expect(project.ok).toBe(true);
      if (!project.ok) return;
      tasks.createTask({ id: 't1', kind: 'web_distill', title: '01', day: '2026-12-29' });
      tasks.createTask({ id: 't2', kind: 'web_distill', title: '02', day: '2026-12-29' });

      expect(tasks.assignTasksProject(['t1', 't2', 'missing', 't1'], project.project.id)).toBe(2);
      expect(tasks.getTask('t1')?.projectId).toBe(project.project.id);
      expect(tasks.getTask('t2')?.projectId).toBe(project.project.id);
      tasks.updateTask({ id: 't1', title: '01 更新标题' });
      expect(tasks.getTask('t1')?.projectId).toBe(project.project.id);

      expect(() => tasks.assignTasksProject(['t1'], 'proj_missing')).toThrow(/项目不存在或已归档/);
      expect(tasks.getTask('t1')?.projectId).toBe(project.project.id);

      expect(desk.archiveProject(project.project.id).ok).toBe(true);
      expect(() => tasks.assignTasksProject(['t1'], project.project.id)).toThrow(
        /项目不存在或已归档/
      );

      expect(tasks.assignTasksProject(['t1', 't2'], null)).toBe(2);
      expect(tasks.getTask('t1')?.projectId).toBeNull();
      expect(tasks.getTask('t2')?.projectId).toBeNull();
    } finally {
      tasks.close();
      desk.close();
    }
  });

  it('archives and restores tasks without deleting frames, audio chunks, or source files', () => {
    const { dir, tasks } = makeFixture();
    try {
      const sourceFile = path.join(dir, 'lecture.mp4');
      fs.writeFileSync(sourceFile, 'source-video-bytes');
      tasks.createTask({
        id: 'task-media',
        kind: 'local_video',
        title: '本地课程',
        day: '2026-12-29',
        localPath: sourceFile,
        frameCount: 12,
        segmentCount: 3,
        audioChunkCount: 2,
        cardIds: ['card-1', 'card-2'],
        audioCardIds: ['audio-1', 'audio-2'],
        hasAudio: true
      });
      const chunk = tasks.recordAudioChunk({
        taskId: 'task-media',
        cardId: 'audio-1',
        audioRelPath: 'audio/audio-1.wav',
        status: 'ok',
        segments: [{ time: 0, text: '第一段' }]
      });

      expect(tasks.setTasksArchived(['task-media'], true)).toBe(1);
      const archived = tasks.getTask('task-media');
      expect(archived?.archivedAt).toBe(FIXED_NOW);
      expect(archived?.frameCount).toBe(12);
      expect(archived?.segmentCount).toBe(3);
      expect(archived?.cardIds).toEqual(['card-1', 'card-2']);
      expect(archived?.audioCardIds).toEqual(['audio-1', 'audio-2']);
      expect(tasks.listAudioChunks('task-media')).toHaveLength(1);
      expect(tasks.getAudioChunk(chunk.id)?.audioRelPath).toBe('audio/audio-1.wav');
      expect(fs.existsSync(sourceFile)).toBe(true);
      expect(fs.readFileSync(sourceFile, 'utf8')).toBe('source-video-bytes');
      const updated = tasks.updateTask({
        id: 'task-media',
        status: 'failed',
        error: 'still archived'
      });
      expect(updated?.archivedAt).toBe(FIXED_NOW);
      expect(updated?.frameCount).toBe(12);

      expect(tasks.setTasksArchived(['task-media'], false)).toBe(1);
      const restored = tasks.getTask('task-media');
      expect(restored?.archivedAt).toBeNull();
      expect(restored?.frameCount).toBe(12);
      expect(restored?.cardIds).toEqual(['card-1', 'card-2']);
      expect(tasks.listAudioChunks('task-media')).toHaveLength(1);
      expect(fs.existsSync(sourceFile)).toBe(true);
    } finally {
      tasks.close();
    }
  });

  it('wires the trusted IPC channels through main and preload', () => {
    const main = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
    const preload = fs.readFileSync(path.join(REPO_ROOT, 'src/preload/app.ts'), 'utf8');
    expect(main).toContain('taskStore.assignTasksProject(taskIds, projectId)');
    expect(main).toContain('studyDeskHomeService.saveProject({ name: newProjectName })');
    expect(main).toContain('taskStore.setTasksArchived(taskIds, record.archived)');
    expect(main).toContain("events.emit('tasks:changed', {})");
    expect(preload).toContain('IPC.TasksAssignProject');
    expect(preload).toContain('IPC.TasksSetArchived');
  });
});
