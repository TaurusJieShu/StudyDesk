import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TaskStore } from '../../src/core/taskStore';
import { registerStudyDeskHomeIpc } from '../../src/entities/desk/ipcHandlers';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import { isDouyinFeedContainerUrl, parseWebSource } from '../../src/entities/desk/sourceIdentity';
import {
  createTrustedIpcRegistrar,
  isRoleAllowedForChannel,
  TRUSTED_IPC_POLICIES
} from '../../src/main/trustedIpc';
import { DESK_IPC_CHANNELS, DESK_IPC_CHANNEL_LIST } from '../../src/shared/studyDeskHomeContract';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');

let tmpRoot = '';
const openFixtures: Fixture[] = [];

interface Fixture {
  root: string;
  dbPath: string;
  vaultRoot: string;
  taskStore: TaskStore;
  service: StudyDeskHomeService;
  close: () => void;
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'fixture-'));
  const dbPath = path.join(root, 'studydesk.db');
  const vaultRoot = path.join(root, 'vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true });
  const taskStore = new TaskStore(dbPath);
  taskStore.init();
  const service = new StudyDeskHomeService({
    dbPath,
    vaultRoot,
    backfillOnInit: false
  });
  service.init();
  let closed = false;
  const fixture: Fixture = {
    root,
    dbPath,
    vaultRoot,
    taskStore,
    service,
    close: () => {
      if (closed) return;
      closed = true;
      service.close();
      taskStore.close();
    }
  };
  openFixtures.push(fixture);
  return fixture;
}

function writeNote(fixture: Fixture, relPath: string, taskId: string, packId: string): string {
  const lines = [
    '---',
    'studydesk: "note"',
    'kind: "笔记"',
    'subject: "测试"',
    'course: "课程"',
    'lesson: "讲次"',
    `distill_task_id: ${JSON.stringify(taskId)}`,
    `distill_pack_id: ${JSON.stringify(packId)}`,
    '---',
    '',
    '# 成品笔记',
    '',
    '这是核验通过的正文内容。',
    ''
  ];
  const abs = path.join(fixture.vaultRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, lines.join('\n'), 'utf8');
  return relPath;
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-home-int-')));
});

afterEach(() => {
  while (openFixtures.length > 0) openFixtures.pop()?.close();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('删任务后防重红线（TaskStore 持久凭据钩子）', () => {
  it('records the distilled credential before physical deleteTask and still blocks re-adding', async () => {
    const fixture = createFixture();
    const url = 'https://www.bilibili.com/video/BV1DelRedLin';
    const task = fixture.taskStore.createTask({
      id: 'task_delete_redline',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_delete_redline',
      title: '删除后仍防重',
      sourceUrl: url,
      day: '2026-12-28'
    });
    const linked = await fixture.service.addBatch({ text: url });
    expect(linked.linkedExisting).toBe(1);

    const distilled = fixture.taskStore.updateTask({ id: task.id, status: 'distilled' });
    expect(distilled?.status).toBe('distilled');
    expect(
      fixture.service.getSnapshot().items.find((item) => item.taskId === task.id)?.distilledAt
    ).toBeTruthy();

    expect(fixture.taskStore.deleteTask(task.id)).toBe(true);
    expect(fixture.taskStore.getTask(task.id)).toBeNull();

    const afterDelete = await fixture.service.addBatch({ text: url });
    expect(afterDelete.added).toBe(0);
    expect(afterDelete.skippedDistilled).toBe(1);
    expect(afterDelete.details[0]?.outcome).toBe('skippedDistilled');
    expect(afterDelete.details[0]?.message).toContain('已蒸馏');
  });

  it('also preserves credentials when an already-distilled task is created then deleted', async () => {
    const fixture = createFixture();
    const url = 'https://example.com/created-distilled';
    const task = fixture.taskStore.createTask({
      id: 'task_created_distilled',
      kind: 'web_distill',
      status: 'distilled',
      packId: 'pack_created_distilled',
      title: '直接完成的任务',
      sourceUrl: url,
      day: '2026-12-28'
    });
    expect(fixture.taskStore.deleteTask(task.id)).toBe(true);
    expect(fixture.taskStore.getTask(task.id)).toBeNull();

    const afterDelete = await fixture.service.addBatch({ text: url });
    expect(afterDelete.skippedDistilled).toBe(1);
    expect(afterDelete.added).toBe(0);
  });

  it('records a publish-before-complete credential with the verified note path', async () => {
    const fixture = createFixture();
    const url = 'https://example.com/publish-before-complete';
    const task = fixture.taskStore.createTask({
      id: 'task_publish_before_complete',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_publish_before_complete',
      title: '先发布后完成',
      sourceUrl: url,
      day: '2026-12-28'
    });
    expect((await fixture.service.addBatch({ text: url })).linkedExisting).toBe(1);
    const noteRel = writeNote(
      fixture,
      'notes/测试/课程/先发布.md',
      task.id,
      'pack_publish_before_complete'
    );

    expect(
      fixture.taskStore.recordPublishedDistillNote({
        taskId: task.id,
        noteRelPath: noteRel,
        packId: 'pack_publish_before_complete'
      })
    ).toBe(true);
    // The task itself is still ready_for_agent; publishing alone seals the source.
    expect(fixture.taskStore.getTask(task.id)?.status).toBe('ready_for_agent');

    const again = await fixture.service.addBatch({ text: url });
    expect(again.skippedDistilled).toBe(1);
    expect(again.details[0]?.noteRelPath).toBe(noteRel);
    expect(again.details[0]?.noteMissing).toBe(false);
  });
});

describe('抖音信息流根页不误锁单视频', () => {
  it('rejects pure feed roots while accepting single videos and modal_id links', () => {
    for (const feedUrl of ['https://www.douyin.com/jingxuan', 'https://www.douyin.com/']) {
      expect(isDouyinFeedContainerUrl(feedUrl)).toBe(true);
      const parsed = parseWebSource(feedUrl);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.message).toContain('信息流');
    }

    const single = 'https://www.douyin.com/video/7234567890123456789';
    const modal = 'https://www.douyin.com/jingxuan?modal_id=7234567890123456789';
    expect(isDouyinFeedContainerUrl(single)).toBe(false);
    expect(isDouyinFeedContainerUrl(modal)).toBe(false);
    expect(parseWebSource(single).ok).toBe(true);
    expect(parseWebSource(modal).ok).toBe(true);
  });

  it('never locks the whole feed page after distilling/deleting one Douyin video', async () => {
    const fixture = createFixture();
    const feedUrl = 'https://www.douyin.com/jingxuan';
    const videoUrl = 'https://www.douyin.com/video/7234567890123456789';
    const otherVideoUrl = 'https://www.douyin.com/video/7240000000000000000';
    const modalUrl = 'https://www.douyin.com/jingxuan?modal_id=7234567890123456789';

    const feedAttempt = await fixture.service.addBatch({ text: feedUrl });
    expect(feedAttempt.added).toBe(0);
    expect(feedAttempt.invalid).toBe(1);

    const task = fixture.taskStore.createTask({
      id: 'task_douyin_video',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_douyin_video',
      title: '抖音单条视频',
      sourceUrl: videoUrl,
      day: '2026-12-28'
    });
    expect((await fixture.service.addBatch({ text: videoUrl })).linkedExisting).toBe(1);
    fixture.taskStore.updateTask({ id: task.id, status: 'distilled' });
    expect(fixture.taskStore.deleteTask(task.id)).toBe(true);

    // The exact single video is still sealed after deletion.
    const sameVideo = await fixture.service.addBatch({ text: videoUrl });
    expect(sameVideo.skippedDistilled).toBe(1);
    expect(sameVideo.added).toBe(0);

    // Another single video remains addable; the feed root never becomes a lock.
    const otherVideo = await fixture.service.addBatch({ text: otherVideoUrl });
    expect(otherVideo.added).toBe(1);
    expect(otherVideo.skippedDistilled).toBe(0);
    const feedAgain = await fixture.service.addBatch({ text: feedUrl });
    expect(feedAgain.invalid).toBe(1);
    expect(feedAgain.skippedDistilled).toBe(0);

    // modal_id links participate in normal dedupe for their own video identity.
    const modalTask = fixture.taskStore.createTask({
      id: 'task_douyin_modal',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_douyin_modal',
      title: '抖音 modal 视频',
      sourceUrl: modalUrl,
      day: '2026-12-28'
    });
    fixture.taskStore.updateTask({ id: modalTask.id, status: 'distilled' });
    const modalBlocked = await fixture.service.addBatch({ text: modalUrl });
    expect(modalBlocked.skippedDistilled).toBe(1);
    const otherModal = await fixture.service.addBatch({
      text: 'https://www.douyin.com/jingxuan?modal_id=7250000000000000000'
    });
    expect(otherModal.added).toBe(1);
  });

  it('skips credential creation for a legacy task whose source is a Douyin feed root', async () => {
    const fixture = createFixture();
    const task = fixture.taskStore.createTask({
      id: 'task_legacy_feed_root',
      kind: 'web_distill',
      status: 'ready_for_agent',
      packId: 'pack_legacy_feed_root',
      title: '历史信息流任务',
      sourceUrl: 'https://www.douyin.com/jingxuan',
      day: '2026-12-28'
    });
    fixture.taskStore.updateTask({ id: task.id, status: 'distilled' });
    expect(fixture.taskStore.deleteTask(task.id)).toBe(true);

    expect(fixture.service.getSnapshot().items).toEqual([]);
    const freshVideo = await fixture.service.addBatch({
      text: 'https://www.douyin.com/video/7260000000000000000'
    });
    expect(freshVideo.added).toBe(1);
  });
});

describe('Astra 边界与 W8 集成接线', () => {
  it('registers all desk channels with explicit roles and denies the selector', () => {
    expect(DESK_IPC_CHANNEL_LIST).toHaveLength(14);
    for (const channel of DESK_IPC_CHANNEL_LIST) {
      const policy = TRUSTED_IPC_POLICIES[channel];
      expect(policy, channel).toBeDefined();
      expect(policy.workbench, channel).toBe(true);
      if (channel === DESK_IPC_CHANNELS.listProjectSummaries) {
        expect(policy.modules, channel).toEqual(['tasks']);
        expect(isRoleAllowedForChannel(channel, 'module:tasks'), channel).toBe(true);
      } else {
        expect(policy.modules, channel).toBeUndefined();
      }
      expect(policy.selector, channel).toBeUndefined();
      expect(isRoleAllowedForChannel(channel, 'workbench'), channel).toBe(true);
      if (channel !== DESK_IPC_CHANNELS.listProjectSummaries) {
        expect(isRoleAllowedForChannel(channel, 'module:tasks'), channel).toBe(false);
      }
      expect(isRoleAllowedForChannel(channel, 'module:notes'), channel).toBe(false);
      expect(isRoleAllowedForChannel(channel, 'selector'), channel).toBe(false);
    }

    const ENTRY = path.join('/tmp/studydesk-home-desk-ipc', 'dist', 'renderer', 'index.html');
    const SELECTOR = path.join('/tmp/studydesk-home-desk-ipc', 'dist', 'renderer', 'selector.html');
    const entryUrl = (): string => pathToFileURL(ENTRY).href;
    const mainFrame = { url: entryUrl() };
    const main = {
      id: 1,
      mainFrame,
      getURL: entryUrl,
      isDestroyed: () => false
    };
    const selector = {
      id: 2,
      mainFrame: { url: pathToFileURL(SELECTOR).href },
      getURL: () => pathToFileURL(SELECTOR).href,
      isDestroyed: () => false
    };
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const ipcMain = {
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
        handlers.set(channel, listener);
      },
      on(): void {},
      removeHandler(channel: string): void {
        handlers.delete(channel);
      }
    };
    const registrar = createTrustedIpcRegistrar(ipcMain, {
      getMainWebContents: () => main,
      getModuleWebContents: () => null,
      getSelectorWebContents: () => selector,
      rendererEntryFile: ENTRY,
      selectorEntryFile: SELECTOR
    });
    let snapshotCalls = 0;
    const service = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'getSnapshot') {
            return () => {
              snapshotCalls += 1;
              return {
                generatedAt: 'now',
                projects: [],
                archivedProjects: [],
                items: [],
                counts: {},
                warnings: []
              };
            };
          }
          return () => ({ ok: false, error: 'unused' });
        }
      }
    ) as unknown as StudyDeskHomeService;
    registerStudyDeskHomeIpc(registrar, service);

    for (const channel of DESK_IPC_CHANNEL_LIST) {
      const handler = handlers.get(channel);
      expect(handler, channel).toBeDefined();
      if (!handler) continue;
      expect(handler({ sender: selector, senderFrame: selector.mainFrame })).toMatchObject({
        ok: false
      });
      expect(handler({ sender: main, senderFrame: { url: entryUrl() } })).toMatchObject({
        ok: false
      });
    }
    expect(snapshotCalls).toBe(0);
    expect(
      handlers.get(DESK_IPC_CHANNELS.snapshot)?.({ sender: main, senderFrame: mainFrame })
    ).toMatchObject({ items: [] });
    expect(snapshotCalls).toBe(1);
    expect(registrar.rejectedCount).toBe(DESK_IPC_CHANNEL_LIST.length * 2);
  });

  it('wires main, preload, HomeModule and TaskStore to the shared contract', () => {
    const main = read('src/main/main.ts');
    const wireStart = main.indexOf('registerStudyDeskHomeIpc(deskIpcProxy as typeof trustedIpc, deskService');
    expect(wireStart).toBeGreaterThan(-1);
    expect(main).toContain('trustedIpc.handle(channel, listener)');
    const wire = main.slice(wireStart, wireStart + 12000);
    for (const needle of [
      'pickLocalVideos:',
      'openSource:',
      'openNote:',
      'startDistill:',
      'VIDEO_EXTENSIONS',
      'desktop.openPath',
      'courseJumpController.jump',
      'notesVault.validateNoteRelPath',
      'resolveStartDistill',
      'startWebDistill',
      'submitLocalVideo',
      'IPC.StudyDeskAction'
    ]) {
      expect(wire, `main wiring missing ${needle}`).toContain(needle);
    }
    expect(main).toContain('new StudyDeskHomeService(');
    expect(main).toContain('studyDeskHomeService.init()');
    expect(main).toContain('IPC.StudyDeskChanged');

    const preload = read('src/preload/app.ts');
    for (const method of [
      'snapshot',
      'pickLocal',
      'listVaultVideos',
      'addBatch',
      'updateItem',
      'hideItem',
      'saveProject',
      'archiveProject',
      'startDistill',
      'openSource',
      'openNote'
    ]) {
      expect(preload, `preload missing ${method}`).toContain(`DESK_IPC_CHANNELS.${method}`);
    }
    expect(preload).toContain("exposeInMainWorld('studyDesk'");
    expect(preload).toContain('DESK_EVENT_CHANNELS.changed');
    expect(preload).toContain('DESK_EVENT_CHANNELS.action');

    const home = read('src/renderer/src/modules/HomeModule.tsx');
    expect(home).toContain('StudyDeskHomeView');
    expect(home).not.toContain('flashcards');
    expect(home).not.toContain('listDocuments');

    const view = read('src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx');
    expect(view).toContain('bridge?.onChanged');

    const taskStore = read('src/core/taskStore.ts');
    expect(taskStore.match(/recordDistilledCredentialInDb\(/g)?.length ?? 0).toBeGreaterThanOrEqual(
      3
    );
    expect(taskStore).toContain('recordPublishedDistillNote');
  });
});
