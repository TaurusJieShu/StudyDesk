import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { StudyDeskPlugin, TranscriberLike } from '../../src/core/contracts';
import { CrashGuard } from '../../src/core/crashGuard';
import { EventBus } from '../../src/core/eventBus';
import { PluginKernel } from '../../src/core/kernel';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import {
  WindowManager,
  type BoundsRect,
  type ModuleWindowHandle,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';
import { StudyStore } from '../../src/entities/store/studyStore';
import type { PluginHealth, PluginManifest } from '../../src/shared/plugin';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-kernel-unit-'));
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function manifest(id: string, optional = false): PluginManifest {
  return {
    id,
    name: `测试插件 ${id}`,
    version: '0.4.0',
    description: 'unit test',
    optional,
    capabilities: ['test']
  };
}

function fakeView(): {
  view: ViewLike;
  bounds: () => BoundsRect | null;
  visible: () => boolean | null;
  calls: () => { bounds: BoundsRect[]; visible: boolean[] };
} {
  let lastBounds: BoundsRect | null = null;
  let lastVisible: boolean | null = null;
  const boundsCalls: BoundsRect[] = [];
  const visibleCalls: boolean[] = [];
  return {
    view: {
      setBounds(next) {
        lastBounds = { ...next };
        boundsCalls.push({ ...next });
      },
      setVisible(next) {
        lastVisible = next;
        visibleCalls.push(next);
      },
      getBounds() {
        return lastBounds ? { ...lastBounds } : { x: 0, y: 0, width: 0, height: 0 };
      },
      getVisible() {
        return lastVisible ?? false;
      }
    },
    bounds: () => (lastBounds ? { ...lastBounds } : null),
    visible: () => lastVisible,
    calls: () => ({
      bounds: boundsCalls.map((item) => ({ ...item })),
      visible: [...visibleCalls]
    })
  };
}

describe('CrashGuard', () => {
  it('appends JSONL crash records without throwing and exposes recentReports()', () => {
    const logPath = path.join(tmpRoot, 'crash', 'studydesk.log');
    const guard = new CrashGuard({
      logPath,
      now: () => new Date('2026-12-25T01:02:03.000Z')
    });

    expect(() => guard.handleUncaughtException(new Error('unit boom'))).not.toThrow();
    expect(() => guard.handleUnhandledRejection('rejected-string')).not.toThrow();

    const reports = guard.recentReports();
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      type: 'uncaughtException',
      message: 'unit boom',
      at: '2026-12-25T01:02:03.000Z'
    });
    expect(reports[1]).toMatchObject({
      type: 'unhandledRejection',
      message: 'rejected-string'
    });

    const lines = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      type: 'crash:uncaughtException',
      message: 'unit boom',
      at: '2026-12-25T01:02:03.000Z'
    });
    expect(lines[1]).toMatchObject({
      type: 'crash:unhandledRejection',
      message: 'rejected-string'
    });
  });
});

describe('EventBus', () => {
  it('isolates a throwing listener so later listeners still receive the event', () => {
    const errors: Array<{ event: string; error: unknown }> = [];
    const bus = new EventBus((event, error) => errors.push({ event, error }));
    const received: string[] = [];
    bus.on('tasks:changed', () => {
      throw new Error('listener exploded');
    });
    const unsubscribe = bus.on('tasks:changed', (payload) => {
      received.push(payload.taskId ?? 'none');
    });

    expect(() => bus.emit('tasks:changed', { taskId: 'task-a' })).not.toThrow();
    expect(received).toEqual(['task-a']);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.event).toBe('tasks:changed');
    expect((errors[0]?.error as Error).message).toBe('listener exploded');
    expect(bus.listenerCount('tasks:changed')).toBe(2);

    unsubscribe();
    expect(bus.listenerCount('tasks:changed')).toBe(1);
  });
});

describe('PluginKernel', () => {
  it('isolates init/start failures, emits plugin:health and keeps healthy plugins active', async () => {
    const root = path.join(tmpRoot, 'plugin-kernel');
    const store = new StudyStore(path.join(root, 'store'));
    store.init();
    const tasks = new TaskStore(store.dbPath);
    tasks.init();
    const annotations = new AnnotationStore(store.dbPath);
    annotations.init();
    const events = new EventBus();
    const routes = new PluginRouteRegistry();
    const transcriber: TranscriberLike = {
      name: 'unit-stub',
      detail: 'unit-stub',
      transcribe: async () => ({ ok: true, segments: [], engine: 'unit-stub', detail: 'unit-stub' })
    };
    const kernel = new PluginKernel({
      userDataDir: root,
      vaultRoot: path.join(root, 'vault'),
      store,
      tasks,
      annotations,
      transcriber,
      events,
      routes,
      getDay: () => '2026-12-24',
      getReceiverUrl: () => 'http://127.0.0.1:47821'
    });

    let healthyInit = false;
    let healthyStart = false;
    let healthyStop = false;
    const healthy: StudyDeskPlugin = {
      manifest: manifest('test-healthy'),
      init() {
        healthyInit = true;
      },
      start() {
        healthyStart = true;
      },
      stop() {
        healthyStop = true;
      }
    };
    const initFail: StudyDeskPlugin = {
      manifest: manifest('test-init-fail', true),
      init() {
        throw new Error('init exploded');
      }
    };
    const startFail: StudyDeskPlugin = {
      manifest: manifest('test-start-fail', true),
      init() {
        // healthy init, failing start
      },
      start() {
        throw new Error('start exploded');
      }
    };
    const healthEvents: PluginHealth[] = [];
    events.on('plugin:health', (health) => healthEvents.push(health));

    kernel.register(healthy);
    kernel.register(initFail);
    kernel.register(startFail);
    await kernel.initAll();
    await kernel.startAll();

    expect(healthyInit).toBe(true);
    expect(healthyStart).toBe(true);
    expect(kernel.getHealthFor('test-healthy')).toMatchObject({ state: 'active', error: null });
    expect(kernel.getHealthFor('test-init-fail')).toMatchObject({
      state: 'failed',
      error: 'init: init exploded'
    });
    expect(kernel.getHealthFor('test-start-fail')).toMatchObject({
      state: 'degraded',
      error: 'start: start exploded'
    });
    expect(healthEvents.some((item) => item.id === 'test-healthy' && item.state === 'active')).toBe(
      true
    );
    expect(
      healthEvents.some((item) => item.id === 'test-init-fail' && item.state === 'failed')
    ).toBe(true);
    expect(
      healthEvents.some((item) => item.id === 'test-start-fail' && item.state === 'degraded')
    ).toBe(true);

    await kernel.disposeAll();
    expect(healthyStop).toBe(true);
    tasks.close();
    annotations.close();
    store.close();
  });
});

describe('TaskStore', () => {
  it('uses SQLite WAL and supports CRUD, status/kind filters, packId persistence and delete', () => {
    const dbPath = path.join(tmpRoot, 'task-store', 'studydesk.db');
    let clock = new Date('2026-12-24T10:00:00.000Z');
    const store = new TaskStore({ dbPath, now: () => clock });
    store.init();
    try {
      const probe = new DatabaseSync(dbPath);
      try {
        const row = probe.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
        expect(String(row.journal_mode).toLowerCase()).toBe('wal');
      } finally {
        probe.close();
      }

      const manual = store.createTask({
        id: 'task-manual',
        packId: 'pack-manual',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        title: '手动速记',
        day: '2026-12-24'
      });
      const local = store.createTask({
        id: 'task-local',
        kind: 'local_video',
        status: 'preparing',
        title: '本地视频',
        day: '2026-12-24'
      });
      const web = store.createTask({
        id: 'task-web',
        packId: 'pack-web',
        kind: 'web_distill',
        status: 'queued',
        title: 'Web 蒸馏',
        day: '2026-12-24'
      });

      expect(manual).toMatchObject({
        id: 'task-manual',
        packId: 'pack-manual',
        kind: 'manual_notes',
        status: 'ready_for_agent',
        createdAt: '2026-12-24T10:00:00.000Z'
      });
      expect(store.getTask('task-local')?.status).toBe('preparing');
      expect(store.countTasks()).toBe(3);
      expect(store.listTasks({ status: 'ready_for_agent' }).map((task) => task.id)).toEqual([
        'task-manual'
      ]);
      expect(store.listTasks({ kind: 'web_distill' }).map((task) => task.id)).toEqual(['task-web']);
      expect(
        store.listTasks({ kind: 'manual_notes' }).filter((task) => task.packId === 'pack-manual')
      ).toHaveLength(1);

      clock = new Date('2026-12-24T11:00:00.000Z');
      const updated = store.updateTask({
        id: local.id,
        packId: 'pack-local',
        status: 'ready_for_agent',
        progress: 150,
        progressLabel: '拆分完成'
      });
      expect(updated).toMatchObject({
        packId: 'pack-local',
        status: 'ready_for_agent',
        progress: 100,
        progressLabel: '拆分完成',
        updatedAt: '2026-12-24T11:00:00.000Z'
      });
      expect(store.getTask(web.id)?.kind).toBe('web_distill');
      expect(store.deleteTask(web.id)).toBe(true);
      expect(store.getTask(web.id)).toBeNull();
      expect(store.deleteTask(web.id)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('AnnotationStore', () => {
  it('adds annotations and filters by URL and day, then deletes them', () => {
    const store = new AnnotationStore(path.join(tmpRoot, 'annotation-store', 'studydesk.db'));
    store.init();
    try {
      const first = store.addAnnotation({
        id: 'ann-1',
        day: '2026-12-24',
        url: 'https://example.test/a',
        course: '数据结构',
        kind: 'highlight',
        quote: '左根右',
        comment: '',
        selector: 'p:nth-of-type(1)',
        color: 'amber',
        anchorSeconds: 12,
        createdAt: '2026-12-24T10:00:00.000Z'
      });
      store.addAnnotation({
        id: 'ann-2',
        day: '2026-12-24',
        url: 'https://example.test/b',
        course: '操作系统',
        kind: 'note',
        quote: '调度',
        comment: '复习',
        selector: 'h2',
        color: 'sage',
        anchorSeconds: null,
        createdAt: '2026-12-24T10:05:00.000Z'
      });
      store.addAnnotation({
        id: 'ann-3',
        day: '2026-12-25',
        url: 'https://example.test/a',
        course: '数据结构',
        kind: 'bookmark',
        quote: '',
        comment: '书签',
        selector: '',
        color: 'terracotta',
        anchorSeconds: 30,
        createdAt: '2026-12-25T09:00:00.000Z'
      });

      expect(first).toMatchObject({ id: 'ann-1', quote: '左根右', anchorSeconds: 12 });
      expect(store.countAnnotations()).toBe(3);
      expect(
        store.listAnnotations({ url: 'https://example.test/a' }).map((item) => item.id)
      ).toEqual(['ann-1', 'ann-3']);
      expect(store.listAnnotations({ day: '2026-12-24' }).map((item) => item.id)).toEqual([
        'ann-1',
        'ann-2'
      ]);
      expect(
        store
          .listAnnotations({ day: '2026-12-25', url: 'https://example.test/a' })
          .map((item) => item.id)
      ).toEqual(['ann-3']);
      expect(store.deleteAnnotation('ann-2')).toBe(true);
      expect(store.deleteAnnotation('ann-2')).toBe(false);
      expect(store.clearByUrl('https://example.test/a')).toBe(2);
      expect(store.countAnnotations()).toBe(0);
    } finally {
      store.close();
    }
  });
});

describe('WindowManager', () => {
  function makeWindow(
    width = 1000,
    height = 700
  ): {
    window: WindowLike;
    state: { focused: number; restored: number; minimized: boolean };
  } {
    const state = { focused: 0, restored: 0, minimized: false };
    const window: WindowLike = {
      getContentBounds: () => ({ width, height }),
      isDestroyed: () => false,
      isMinimized: () => state.minimized,
      restore: () => {
        state.restored += 1;
        state.minimized = false;
      },
      focus: () => {
        state.focused += 1;
      }
    };
    return { window, state };
  }

  it('clamps DOM bounds to window content and hides native views when visible is false', () => {
    const { window } = makeWindow(1000, 700);
    const course = fakeView();
    const selector = fakeView();
    const manager = new WindowManager({
      window,
      courseView: course.view,
      selectorView: selector.view,
      topbarHeight: 48,
      courseRatio: 0.58
    });

    manager.setCourseBounds({ x: 950, y: 650, width: 300, height: 300, visible: true });
    expect(manager.getCourseBounds()).toEqual({ x: 950, y: 650, width: 50, height: 50 });
    expect(course.bounds()).toEqual({ x: 950, y: 650, width: 50, height: 50 });
    expect(manager.isCourseVisible()).toBe(true);

    manager.setCourseBounds({ x: -20, y: -10, width: 2000, height: 900, visible: true });
    expect(course.bounds()).toEqual({ x: 0, y: 0, width: 1000, height: 700 });

    manager.setSelectionActive(true);
    expect(selector.visible()).toBe(true);
    manager.setCourseBounds({ x: 10, y: 20, width: 300, height: 200, visible: false });
    expect(manager.isCourseVisible()).toBe(false);
    expect(course.visible()).toBe(false);
    expect(selector.visible()).toBe(false);
    expect(course.calls().bounds.at(-1)).toEqual({ x: 10, y: 20, width: 300, height: 200 });

    manager.setCourseBounds({ x: 10, y: 20, width: 300, height: 200, visible: true });
    expect(manager.isCourseVisible()).toBe(true);
    expect(course.visible()).toBe(true);
    expect(selector.visible()).toBe(true);
  });

  it('detaches notes/tasks/pdf/practice and keeps video focused in the main window', () => {
    const { window, state } = makeWindow(1200, 800);
    const course = fakeView();
    const selector = fakeView();
    const created: string[] = [];
    const focused: string[] = [];
    const closed: string[] = [];
    const handles = new Map<string, ModuleWindowHandle & { destroyed: boolean }>();
    const manager = new WindowManager({
      window,
      courseView: course.view,
      selectorView: selector.view,
      createModuleWindow: (moduleId) => {
        created.push(moduleId);
        const handle = {
          destroyed: false,
          isDestroyed: () => handle.destroyed,
          focus: () => focused.push(moduleId),
          isMinimized: () => false,
          restore: () => undefined,
          on: () => undefined,
          close: () => {
            handle.destroyed = true;
            closed.push(moduleId);
          }
        };
        handles.set(moduleId, handle);
        return handle;
      }
    });

    for (const moduleId of ['notes', 'tasks', 'pdf', 'practice'] as const) {
      expect(manager.openModuleWindow(moduleId)).toEqual({
        ok: true,
        moduleId,
        detached: true
      });
    }
    expect(created).toEqual(['notes', 'tasks', 'pdf', 'practice']);
    expect(manager.listModuleWindows()).toEqual(['notes', 'tasks', 'pdf', 'practice']);

    expect(manager.openModuleWindow('notes')).toEqual({
      ok: true,
      moduleId: 'notes',
      detached: true
    });
    expect(created.filter((id) => id === 'notes')).toHaveLength(1);
    expect(focused.filter((id) => id === 'notes')).toHaveLength(2);

    state.minimized = true;
    const focusedBefore = state.focused;
    expect(manager.openModuleWindow('video')).toEqual({
      ok: true,
      moduleId: 'video',
      detached: false
    });
    expect(state.restored).toBe(1);
    expect(state.focused).toBe(focusedBefore + 1);
    expect(created).not.toContain('video');
    expect(manager.listModuleWindows()).toEqual(['notes', 'tasks', 'pdf', 'practice']);

    const notesHandle = handles.get('notes');
    if (!notesHandle) throw new Error('notes handle missing');
    notesHandle.destroyed = true;
    expect(manager.listModuleWindows()).toEqual(['tasks', 'pdf', 'practice']);
    manager.closeModuleWindows();
    expect(closed.sort()).toEqual(['pdf', 'practice', 'tasks']);
    expect(manager.listModuleWindows()).toEqual([]);
  });
});
