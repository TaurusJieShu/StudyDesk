import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AnnotationStore } from '../../src/core/annotationStore';
import type { PluginKernelContext, TranscriberLike } from '../../src/core/contracts';
import { EventBus } from '../../src/core/eventBus';
import { PluginRouteRegistry } from '../../src/core/routeRegistry';
import { TaskStore } from '../../src/core/taskStore';
import { StudyStore } from '../../src/entities/store/studyStore';
import { inspectTaskMaterials } from '../../src/entities/store/taskInspector';
import { buildTaskMaterialLedger } from '../../src/plugins/video-distill/materialVersion';
import { VideoDistillServiceImpl } from '../../src/plugins/video-distill/service';
import type { DistillTask } from '../../src/shared/tasks';

const DAY = '2026-12-27';

let tmpRoot = '';
let sampleVideo = '';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function copySample(name: string): string {
  const target = path.join(tmpRoot, 'sources', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(sampleVideo, target);
  return target;
}

function writeBytes(relPath: string, bytes: Buffer): string {
  const target = path.join(tmpRoot, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

interface ServiceFixture {
  root: string;
  vaultRoot: string;
  trashDir: string;
  store: StudyStore;
  tasks: TaskStore;
  annotations: AnnotationStore;
  service: VideoDistillServiceImpl;
  ctx: PluginKernelContext;
  trashFile: ReturnType<typeof vi.fn<(absPath: string) => Promise<void>>>;
}

let fixtureSeq = 0;
const openFixtures: ServiceFixture[] = [];

function setupFixture(options: { getVaultRoot?: boolean } = {}): ServiceFixture {
  fixtureSeq += 1;
  const root = path.join(tmpRoot, `fixture-${fixtureSeq}`);
  const vaultRoot = path.join(root, 'vault');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(vaultRoot, { recursive: true });
  fs.mkdirSync(trashDir, { recursive: true });
  const store = new StudyStore(path.join(root, 'store'));
  store.init();
  const tasks = new TaskStore(store.dbPath);
  tasks.init();
  const annotations = new AnnotationStore(store.dbPath);
  annotations.init();
  const events = new EventBus();
  const routes = new PluginRouteRegistry();
  let trashSeq = 0;
  const trashFile = vi.fn(async (absPath: string) => {
    trashSeq += 1;
    fs.renameSync(absPath, path.join(trashDir, `${trashSeq}-${path.basename(absPath)}`));
  });
  const transcriber: TranscriberLike = {
    name: 'whisper-cli',
    detail: 'test-transcriber',
    transcribe: async () => ({
      ok: true,
      segments: [{ time: 0, text: '测试转写' }],
      engine: 'whisper-cli',
      detail: 'test-transcriber'
    })
  };
  const ctx: PluginKernelContext = {
    userDataDir: root,
    vaultRoot,
    store,
    tasks,
    annotations,
    transcriber,
    events,
    routes,
    getDay: () => DAY,
    getReceiverUrl: () => 'http://127.0.0.1:0',
    log: () => {},
    safeRun: async (_pluginId, _label, fn) => {
      try {
        return await fn();
      } catch {
        return null;
      }
    }
  };
  const service = new VideoDistillServiceImpl({
    scenePollMs: 20,
    ...(options.getVaultRoot === false ? {} : { getVaultRoot: () => vaultRoot }),
    trashFile
  });
  service.setContext(ctx);
  const fixture: ServiceFixture = {
    root,
    vaultRoot,
    trashDir,
    store,
    tasks,
    annotations,
    service,
    ctx,
    trashFile
  };
  openFixtures.push(fixture);
  return fixture;
}

async function closeFixture(fixture: ServiceFixture): Promise<void> {
  await fixture.service.dispose().catch(() => undefined);
  fixture.tasks.close();
  fixture.annotations.close();
  fixture.store.close();
  const index = openFixtures.indexOf(fixture);
  if (index >= 0) openFixtures.splice(index, 1);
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `task ${id} did not settle in ${timeoutMs}ms (last status: ${last?.status ?? 'missing'})`
  );
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-taskstore-vault-')));
  sampleVideo = path.join(tmpRoot, 'fixtures', 'sample-video.mp4');
  fs.mkdirSync(path.dirname(sampleVideo), { recursive: true });
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=5:duration=0.4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=16000:duration=0.4',
      '-c:v',
      'mpeg4',
      '-q:v',
      '8',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      sampleVideo
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );
  if (result.error || result.status !== 0) {
    throw new Error(`ffmpeg fixture failed: ${result.stderr || result.error?.message}`);
  }
});

afterEach(async () => {
  while (openFixtures.length > 0) {
    const fixture = openFixtures.pop();
    if (fixture) {
      await fixture.service.dispose().catch(() => undefined);
      fixture.tasks.close();
      fixture.annotations.close();
      fixture.store.close();
    }
  }
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('TaskStore Vault 视频字段与迁移', () => {
  it('对旧库幂等补列，旧行默认 videoStorage=external', () => {
    const dbPath = path.join(tmpRoot, 'legacy-vault-video.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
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
      INSERT INTO distill_tasks (id, kind, status, title, day, created_at, updated_at)
      VALUES ('legacy_1', 'local_video', 'ready_for_agent', '旧任务', '2026-12-27', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
    `);
    legacy.close();

    const store = new TaskStore(dbPath);
    store.init();
    store.init();
    const task = store.getTask('legacy_1');
    expect(task).not.toBeNull();
    expect(task?.videoStorage).toBe('external');
    expect(task?.vaultVideoRelPath).toBeNull();
    expect(task?.vaultVideoSha256).toBeNull();
    expect(task?.vaultVideoBytes).toBeNull();
    expect(task?.sourceOriginalPath).toBeNull();
    const inspector = new DatabaseSync(dbPath);
    const columns = (
      inspector.prepare('PRAGMA table_info(distill_tasks)').all() as Array<{ name?: unknown }>
    ).map((row) => String(row.name));
    inspector.close();
    for (const column of [
      'video_storage',
      'vault_video_rel_path',
      'vault_video_sha256',
      'vault_video_bytes',
      'source_original_path'
    ]) {
      expect(columns).toContain(column);
    }
    store.close();
  });

  it('createTask / updateTask 完整读写新列并支持安全更新 source_url/local_path', () => {
    const store = new TaskStore(':memory:');
    store.init();
    const created = store.createTask({
      id: 'task_vault_roundtrip',
      kind: 'local_video',
      status: 'ready_for_agent',
      title: '托管视频',
      sourceUrl: 'file:///old/lecture.mp4',
      localPath: '/old/lecture.mp4',
      day: DAY,
      videoStorage: 'vault-copy',
      vaultVideoRelPath: 'media/videos/lecture-12345678.mp4',
      vaultVideoSha256: 'a'.repeat(64),
      vaultVideoBytes: 12345,
      sourceOriginalPath: '/old/lecture.mp4'
    });
    expect(created.videoStorage).toBe('vault-copy');
    expect(created.vaultVideoRelPath).toBe('media/videos/lecture-12345678.mp4');
    expect(created.vaultVideoSha256).toBe('a'.repeat(64));
    expect(created.vaultVideoBytes).toBe(12345);
    expect(created.sourceOriginalPath).toBe('/old/lecture.mp4');

    const updated = store.updateTask({
      id: created.id,
      sourceUrl: 'file:///new/lecture.mp4',
      localPath: '/new/lecture.mp4',
      videoStorage: 'vault-move',
      vaultVideoRelPath: 'media/videos/new-87654321.mp4',
      vaultVideoSha256: 'b'.repeat(64),
      vaultVideoBytes: 999,
      sourceOriginalPath: '/orig/lecture.mp4'
    });
    expect(updated?.sourceUrl).toBe('file:///new/lecture.mp4');
    expect(updated?.localPath).toBe('/new/lecture.mp4');
    expect(updated?.videoStorage).toBe('vault-move');
    expect(updated?.vaultVideoRelPath).toBe('media/videos/new-87654321.mp4');
    expect(updated?.vaultVideoSha256).toBe('b'.repeat(64));
    expect(updated?.vaultVideoBytes).toBe(999);
    expect(updated?.sourceOriginalPath).toBe('/orig/lecture.mp4');

    const onlyTitle = store.updateTask({ id: created.id, title: '只改标题' });
    expect(onlyTitle?.title).toBe('只改标题');
    expect(onlyTitle?.localPath).toBe('/new/lecture.mp4');
    expect(onlyTitle?.sourceUrl).toBe('file:///new/lecture.mp4');
    expect(onlyTitle?.videoStorage).toBe('vault-move');

    const cleared = store.updateTask({
      id: created.id,
      videoStorage: 'external',
      vaultVideoRelPath: null,
      vaultVideoSha256: null,
      vaultVideoBytes: null,
      sourceOriginalPath: null,
      localPath: null
    });
    expect(cleared?.videoStorage).toBe('external');
    expect(cleared?.vaultVideoRelPath).toBeNull();
    expect(cleared?.vaultVideoSha256).toBeNull();
    expect(cleared?.vaultVideoBytes).toBeNull();
    expect(cleared?.sourceOriginalPath).toBeNull();
    expect(cleared?.localPath).toBeNull();
    store.close();
  });

  it('countTasksReferencingVaultVideo 统计引用并支持排除当前任务', () => {
    const store = new TaskStore(':memory:');
    store.init();
    const rel = 'media/videos/shared-12345678.mp4';
    const base = {
      kind: 'local_video' as const,
      status: 'ready_for_agent' as const,
      title: 't',
      day: DAY,
      vaultVideoRelPath: rel
    };
    store.createTask({ ...base, id: 'ref_a', videoStorage: 'vault-copy' });
    store.createTask({ ...base, id: 'ref_b', videoStorage: 'vault-move' });
    store.createTask({
      ...base,
      id: 'ref_c',
      vaultVideoRelPath: 'media/videos/other-00000000.mp4',
      videoStorage: 'vault-copy'
    });
    store.createTask({
      ...base,
      id: 'ref_d',
      vaultVideoRelPath: null,
      videoStorage: 'external'
    });

    expect(store.countTasksReferencingVaultVideo(rel)).toBe(2);
    expect(store.countTasksReferencingVaultVideo(rel, 'ref_a')).toBe(1);
    expect(store.countTasksReferencingVaultVideo(rel, 'ref_b')).toBe(1);
    expect(store.countTasksReferencingVaultVideo('media/videos/other-00000000.mp4')).toBe(1);
    expect(store.countTasksReferencingVaultVideo('')).toBe(0);
    expect(store.countTasksReferencingVaultVideo('   ')).toBe(0);
    store.deleteTask('ref_b');
    expect(store.countTasksReferencingVaultVideo(rel, 'ref_a')).toBe(0);
    store.close();
  });
});

describe('VideoDistillServiceImpl Vault 托管集成', () => {
  it('submitLocalVideo 在提供 getVaultRoot 时托管 copy / move 并落盘稳定路径', async () => {
    const fixture = setupFixture();
    try {
      const copySource = copySample('submit-copy.mp4');
      const copySha = sha256File(copySource);
      const copyBytes = fs.statSync(copySource).size;
      const copySubmitted = await fixture.service.submitLocalVideo({
        filePath: copySource,
        title: '复制模式课程',
        hostingMode: 'copy',
        runAsr: false,
        frameMode: 'interval',
        intervalSeconds: 1
      });
      expect(copySubmitted.ok).toBe(true);
      if (copySubmitted.ok) {
        const task = copySubmitted.task!;
        expect(task.videoStorage).toBe('vault-copy');
        expect(task.vaultVideoRelPath).toMatch(/^media\/videos\/submit-copy-[0-9a-f]{8}\.mp4$/);
        expect(task.vaultVideoSha256).toBe(copySha);
        expect(task.vaultVideoBytes).toBe(copyBytes);
        expect(task.sourceOriginalPath).toBe(copySource);
        expect(task.localPath).toBe(path.join(fixture.vaultRoot, task.vaultVideoRelPath!));
        expect(task.sourceUrl).toBe(pathToFileURL(task.localPath!).href);
        expect(fs.existsSync(copySource)).toBe(true);
        expect(fs.existsSync(task.localPath!)).toBe(true);
        const settled = await waitForTask(
          fixture.tasks,
          task.id,
          (entry) => entry.status === 'ready_for_agent' || entry.status === 'failed'
        );
        expect(settled.localPath).toBe(task.localPath);
        expect(settled.videoStorage).toBe('vault-copy');
      }

      const moveSource = copySample('submit-move.mp4');
      const moveSubmitted = await fixture.service.submitLocalVideo({
        filePath: moveSource,
        title: '移动模式课程',
        hostingMode: 'move',
        runAsr: false,
        frameMode: 'interval',
        intervalSeconds: 1
      });
      expect(moveSubmitted.ok).toBe(true);
      if (moveSubmitted.ok) {
        const task = moveSubmitted.task!;
        expect(task.videoStorage).toBe('vault-move');
        expect(task.sourceOriginalPath).toBe(moveSource);
        expect(task.localPath).toBe(path.join(fixture.vaultRoot, task.vaultVideoRelPath!));
        expect(fs.existsSync(moveSource)).toBe(false);
        expect(fs.existsSync(task.localPath!)).toBe(true);
        expect(fixture.trashFile).toHaveBeenCalledWith(moveSource);
      }
    } finally {
      await closeFixture(fixture);
    }
  });

  it('未提供 getVaultRoot 时保持 videoStorage=external，不移动原文件', async () => {
    const fixture = setupFixture({ getVaultRoot: false });
    try {
      const source = copySample('external-only.mp4');
      const submitted = await fixture.service.submitLocalVideo({
        filePath: source,
        title: '外部视频',
        hostingMode: 'move',
        runAsr: false,
        frameMode: 'interval',
        intervalSeconds: 1
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const task = submitted.task!;
      expect(task.videoStorage).toBe('external');
      expect(task.localPath).toBe(source);
      expect(task.sourceUrl).toBe(pathToFileURL(source).href);
      expect(task.vaultVideoRelPath).toBeNull();
      expect(task.vaultVideoSha256).toBeNull();
      expect(task.vaultVideoBytes).toBeNull();
      expect(task.sourceOriginalPath).toBeNull();
      expect(fs.existsSync(source)).toBe(true);
      expect(fixture.trashFile).not.toHaveBeenCalled();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('resolveTaskVideoTarget 优先解析 Vault 相对路径，并校验外部 localPath / 缺失 / 符号链接', async () => {
    const fixture = setupFixture();
    try {
      const bytes = Buffer.from('hosted-resolve-content');
      const rel = 'media/videos/hosted-resolve-12345678.mp4';
      // Put the hosted video under this fixture's real Vault root.
      const hostedInVault = path.join(fixture.vaultRoot, rel);
      fs.mkdirSync(path.dirname(hostedInVault), { recursive: true });
      fs.writeFileSync(hostedInVault, bytes);
      const hostedTask = fixture.tasks.createTask({
        id: 'hosted_resolve_task',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '托管解析',
        day: DAY,
        localPath: path.join(fixture.root, 'stale-local-path.mp4'),
        sourceUrl: pathToFileURL(hostedInVault).href,
        videoStorage: 'vault-copy',
        vaultVideoRelPath: rel,
        vaultVideoSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        vaultVideoBytes: bytes.length
      });
      const resolvedHosted = fixture.service.resolveTaskVideoTarget(hostedTask.id);
      expect(resolvedHosted.ok).toBe(true);
      expect(resolvedHosted.missing).toBe(false);
      expect(resolvedHosted.videoStorage).toBe('vault-copy');
      expect(resolvedHosted.absPath).toBe(fs.realpathSync(hostedInVault));
      expect(resolvedHosted.displayName).toBe('hosted-resolve-12345678.mp4');
      expect(resolvedHosted.absPath).not.toContain('stale-local-path');

      fs.rmSync(hostedInVault);
      const missingHosted = fixture.service.resolveTaskVideoTarget(hostedTask.id);
      expect(missingHosted.ok).toBe(false);
      expect(missingHosted.missing).toBe(true);
      expect(missingHosted.videoStorage).toBe('vault-copy');
      expect(missingHosted.absPath).toBeNull();
      expect(missingHosted.displayName).toBe('hosted-resolve-12345678.mp4');

      const externalSource = copySample('target-external.mp4');
      const externalTask = fixture.tasks.createTask({
        id: 'external_target_task',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '外部解析',
        day: DAY,
        localPath: externalSource,
        sourceUrl: pathToFileURL(externalSource).href,
        videoStorage: 'external'
      });
      const resolvedExternal = fixture.service.resolveTaskVideoTarget(externalTask.id);
      expect(resolvedExternal.ok).toBe(true);
      expect(resolvedExternal.missing).toBe(false);
      expect(resolvedExternal.videoStorage).toBe('external');
      expect(resolvedExternal.absPath).toBe(fs.realpathSync(externalSource));
      expect(resolvedExternal.displayName).toBe('target-external.mp4');

      const linkPath = path.join(fixture.root, 'target-link.mp4');
      fs.symlinkSync(externalSource, linkPath);
      fixture.tasks.updateTask({ id: externalTask.id, localPath: linkPath });
      const symlinkResult = fixture.service.resolveTaskVideoTarget(externalTask.id);
      expect(symlinkResult.ok).toBe(false);
      expect(symlinkResult.missing).toBe(true);

      const textPath = writeBytes('target-bad.txt', Buffer.from('not video'));
      fixture.tasks.updateTask({ id: externalTask.id, localPath: textPath });
      expect(fixture.service.resolveTaskVideoTarget(externalTask.id).ok).toBe(false);

      fixture.tasks.updateTask({ id: externalTask.id, localPath: null });
      expect(fixture.service.resolveTaskVideoTarget(externalTask.id).missing).toBe(true);
      expect(fixture.service.resolveTaskVideoTarget('missing_task').ok).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('relinkLocalVideo 外部重定位 / 按需托管 copy / move，并拒绝非本地任务', async () => {
    const fixture = setupFixture();
    try {
      const task = fixture.tasks.createTask({
        id: 'relink_task',
        kind: 'local_video',
        status: 'failed',
        title: '重新定位',
        day: DAY,
        localPath: path.join(fixture.root, 'moved-away.mp4'),
        sourceUrl: pathToFileURL(path.join(fixture.root, 'moved-away.mp4')).href,
        videoStorage: 'external'
      });

      const relinkedExternalSource = copySample('relink-external.mp4');
      const externalResult = await fixture.service.relinkLocalVideo(
        task.id,
        relinkedExternalSource
      );
      expect(externalResult.ok).toBe(true);
      expect(externalResult.hosted).toBe(false);
      expect(externalResult.videoStorage).toBe('external');
      expect(externalResult.task?.localPath).toBe(relinkedExternalSource);
      expect(externalResult.task?.sourceUrl).toBe(pathToFileURL(relinkedExternalSource).href);
      expect(externalResult.task?.vaultVideoRelPath).toBeNull();

      const copySource = copySample('relink-copy.mp4');
      const copyResult = await fixture.service.relinkLocalVideo(task.id, copySource, 'copy');
      expect(copyResult.ok).toBe(true);
      expect(copyResult.hosted).toBe(true);
      expect(copyResult.videoStorage).toBe('vault-copy');
      expect(copyResult.task?.vaultVideoRelPath).toMatch(
        /^media\/videos\/relink-copy-[0-9a-f]{8}\.mp4$/
      );
      expect(copyResult.task?.localPath).toBe(
        path.join(fixture.vaultRoot, copyResult.task!.vaultVideoRelPath!)
      );
      expect(fs.existsSync(copySource)).toBe(true);
      const previousVaultFile = copyResult.task!.localPath!;
      expect(fs.existsSync(previousVaultFile)).toBe(true);

      const moveSource = copySample('relink-move.mp4');
      const moveResult = await fixture.service.relinkLocalVideo(task.id, moveSource, 'move');
      expect(moveResult.ok).toBe(true);
      expect(moveResult.videoStorage).toBe('vault-move');
      expect(moveResult.task?.sourceOriginalPath).toBe(moveSource);
      expect(fs.existsSync(moveSource)).toBe(false);
      expect(fs.existsSync(previousVaultFile)).toBe(true);
      expect(fs.existsSync(moveResult.task!.localPath!)).toBe(true);

      const webTask = fixture.tasks.createTask({
        id: 'relink_web_task',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '网页任务',
        day: DAY,
        sourceUrl: 'https://www.bilibili.com/video/BV1relink'
      });
      const rejected = await fixture.service.relinkLocalVideo(webTask.id, moveSource);
      expect(rejected.ok).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('uses the active vault root for task inspection and video resolution and fingerprints material', async () => {
    const fixture = setupFixture();
    try {
      const rel = 'media/videos/migrated.mp4';
      const current = path.join(fixture.vaultRoot, rel);
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.writeFileSync(current, 'video');
      const task = fixture.tasks.createTask({
        id: 'rc3-migrated',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: 'video',
        day: DAY,
        localPath: path.join(fixture.root, 'old', rel),
        videoStorage: 'vault-copy',
        vaultVideoRelPath: rel,
        vaultVideoSha256: 'a'.repeat(64)
      });
      const snapshot = inspectTaskMaterials(
        {
          store: fixture.store,
          tasks: fixture.tasks,
          vaultRoot: fixture.vaultRoot,
          resolveAssetUrl: (relPath) => relPath
        },
        task.id
      );
      expect(snapshot.hostedVideoAvailable).toBe(true);
      expect(snapshot.sourceVideoMissing).toBe(false);
      const target = fixture.service.resolveTaskVideoTarget(task.id);
      expect(target.missing).toBe(false);
      expect(target.absPath).toBe(fs.realpathSync(current));
      const first = buildTaskMaterialLedger(fixture.store, fixture.tasks, task).version;
      const second = buildTaskMaterialLedger(fixture.store, fixture.tasks, {
        ...task,
        vaultVideoSha256: 'b'.repeat(64)
      }).version;
      expect(first).not.toBe(second);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('rejects relinking a hosted task to different content and defaults to copy', async () => {
    const fixture = setupFixture();
    try {
      const bytes = Buffer.from('original video content');
      const source = writeBytes('rc3-original/x.mp4', bytes);
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      const task = fixture.tasks.createTask({
        id: 'rc3-relink',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: 'video',
        day: DAY,
        localPath: source,
        videoStorage: 'vault-move',
        vaultVideoRelPath: 'media/videos/old.mp4',
        vaultVideoSha256: sha,
        vaultVideoBytes: bytes.length
      });
      const wrong = writeBytes('rc3-wrong/x.mp4', Buffer.from('different'));
      expect((await fixture.service.relinkLocalVideo(task.id, wrong)).ok).toBe(false);
      expect(fixture.tasks.getTask(task.id)?.localPath).toBe(source);
      expect(fixture.trashFile).not.toHaveBeenCalled();
      const same = writeBytes('rc3-same/x.mp4', bytes);
      const result = await fixture.service.relinkLocalVideo(task.id, same);
      expect(result.ok).toBe(true);
      expect(fixture.tasks.getTask(task.id)?.vaultVideoSha256).toBe(sha);
      expect(fs.existsSync(same)).toBe(true);
      expect(fixture.trashFile).not.toHaveBeenCalled();
    } finally {
      await closeFixture(fixture);
    }
  });

  it('resolveTaskWebJump 校验任务类型、卡片归属、平台参数与安全 URL', async () => {
    const fixture = setupFixture();
    try {
      const task = fixture.tasks.createTask({
        id: 'web_jump_task',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '网页课程',
        day: DAY,
        sourceUrl: 'https://www.bilibili.com/video/BV1jump?p=2',
        durationSeconds: 240
      });
      const bilibili = fixture.service.resolveTaskWebJump(task.id, { seconds: 999 });
      expect(bilibili.ok).toBe(true);
      expect(bilibili.platform).toBe('bilibili');
      expect(bilibili.timestampApplied).toBe(true);
      if (bilibili.url) {
        const parsed = new URL(bilibili.url);
        expect(parsed.searchParams.get('p')).toBe('2');
        expect(parsed.searchParams.get('t')).toBe('240');
      }

      const card = fixture.store.saveCard({
        id: 'card_jump_youtube',
        day: DAY,
        created: '2026-12-27T09:00:00.000Z',
        source: 'webview',
        track: 'distill',
        course: '网页课程',
        courseUrl: 'https://www.youtube.com/watch?v=ytjump',
        anchorSeconds: 45,
        width: 96,
        height: 54,
        png: Buffer.from('jump-frame'),
        taskId: task.id
      }).card;
      const youtube = fixture.service.resolveTaskWebJump(task.id, {
        cardId: card.id,
        seconds: 10
      });
      expect(youtube.ok).toBe(true);
      expect(youtube.platform).toBe('youtube');
      expect(youtube.timestampApplied).toBe(true);
      if (youtube.url) expect(new URL(youtube.url).searchParams.get('t')).toBe('45s');

      const genericCard = fixture.store.saveCard({
        id: 'card_jump_spa',
        day: DAY,
        created: '2026-12-27T09:01:00.000Z',
        source: 'webview',
        track: 'distill',
        course: '网页课程',
        courseUrl: 'https://www.icourse163.org/course/X#/learn/content?id=1',
        anchorSeconds: 30,
        width: 96,
        height: 54,
        png: Buffer.from('spa-frame'),
        taskId: task.id
      }).card;
      const spa = fixture.service.resolveTaskWebJump(task.id, { cardId: genericCard.id });
      expect(spa.ok).toBe(true);
      expect(spa.platform).toBe('generic');
      expect(spa.timestampApplied).toBe(false);
      expect(spa.url).toBe('https://www.icourse163.org/course/X#/learn/content?id=1');

      const orphan = fixture.store.saveCard({
        id: 'orphan_previous_day',
        day: '2026-12-26',
        created: '2026-12-26T09:00:00.000Z',
        source: 'webview',
        track: 'distill',
        course: '网页课程',
        courseUrl: task.sourceUrl,
        anchorSeconds: 10,
        width: 96,
        height: 54,
        png: Buffer.from('orphan')
      }).card;
      expect(fixture.service.resolveTaskWebJump(task.id, { cardId: orphan.id }).ok).toBe(false);

      const foreignTask = fixture.tasks.createTask({
        id: 'foreign_card_task',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '其他任务',
        day: DAY,
        sourceUrl: 'https://www.bilibili.com/video/BV1other'
      });
      const foreignCard = fixture.store.saveCard({
        id: 'card_jump_foreign',
        day: DAY,
        created: '2026-12-27T09:02:00.000Z',
        source: 'webview',
        track: 'distill',
        course: '其他任务',
        courseUrl: 'https://www.bilibili.com/video/BV1other',
        anchorSeconds: 12,
        width: 96,
        height: 54,
        png: Buffer.from('foreign-frame'),
        taskId: foreignTask.id
      }).card;
      const foreign = fixture.service.resolveTaskWebJump(task.id, { cardId: foreignCard.id });
      expect(foreign.ok).toBe(false);
      expect(foreign.error).toContain('不属于此任务');

      const localTask = fixture.tasks.createTask({
        id: 'local_jump_task',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '本地任务',
        day: DAY,
        sourceUrl: 'file:///tmp/local.mp4',
        localPath: '/tmp/local.mp4'
      });
      expect(fixture.service.resolveTaskWebJump(localTask.id).ok).toBe(false);

      const userInfoUrl = ['https://', 'user', ':', 'abc', '@example.com/lesson'].join('');
      const userInfoTask = fixture.tasks.createTask({
        id: 'web_userinfo_task',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '带凭据链接',
        day: DAY,
        sourceUrl: userInfoUrl
      });
      const userInfo = fixture.service.resolveTaskWebJump(userInfoTask.id);
      expect(userInfo.ok).toBe(false);
      expect(userInfo.error).toContain('账号或密码');

      const fileTask = fixture.tasks.createTask({
        id: 'web_file_task',
        kind: 'web_distill',
        status: 'ready_for_agent',
        title: '伪网页链接',
        day: DAY,
        sourceUrl: 'file:///tmp/not-web.mp4'
      });
      const fileJump = fixture.service.resolveTaskWebJump(fileTask.id);
      expect(fileJump.ok).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });

  it('canSafelyTrashTaskVaultVideo 仅在托管模式、无引用且 SHA 一致时允许', async () => {
    const fixture = setupFixture();
    try {
      const bytes = Buffer.from('shared-vault-video-content');
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      const rel = 'media/videos/shared-safe-12345678.mp4';
      const abs = path.join(fixture.vaultRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, bytes);
      const base = {
        kind: 'local_video' as const,
        status: 'ready_for_agent' as const,
        title: '共享视频',
        day: DAY,
        localPath: abs,
        videoStorage: 'vault-copy' as const,
        vaultVideoRelPath: rel,
        vaultVideoSha256: sha,
        vaultVideoBytes: bytes.length
      };
      const first = fixture.tasks.createTask({ ...base, id: 'trash_task_a' });
      const second = fixture.tasks.createTask({ ...base, id: 'trash_task_b' });

      const blockedByRef = await fixture.service.canSafelyTrashTaskVaultVideo(first.id);
      expect(blockedByRef.ok).toBe(false);
      expect(blockedByRef.allowed).toBe(false);
      expect(blockedByRef.error).toContain('引用');

      fixture.tasks.deleteTask(second.id);
      const allowed = await fixture.service.canSafelyTrashTaskVaultVideo(first.id);
      expect(allowed.ok).toBe(true);
      expect(allowed.safe).toBe(true);
      expect(allowed.allowed).toBe(true);
      expect(allowed.absPath).toBe(fs.realpathSync(abs));
      expect(allowed.sha256).toBe(sha);
      expect(allowed.bytes).toBe(bytes.length);
      expect(fs.existsSync(abs)).toBe(true);

      const external = fixture.tasks.createTask({
        id: 'trash_external_task',
        kind: 'local_video',
        status: 'ready_for_agent',
        title: '外部视频',
        day: DAY,
        localPath: abs,
        videoStorage: 'external'
      });
      expect((await fixture.service.canSafelyTrashTaskVaultVideo(external.id)).ok).toBe(false);
      expect((await fixture.service.canSafelyTrashTaskVaultVideo(first.id)).allowed).toBe(false);
      fixture.tasks.deleteTask(external.id);
      const inFlight = fixture.service.canSafelyTrashTaskVaultVideo(first.id);
      const late = fixture.tasks.createTask({ ...base, id: 'trash_late_reference' });
      expect((await inFlight).allowed).toBe(false);
      fixture.tasks.deleteTask(late.id);

      const badSha = fixture.tasks.createTask({
        ...base,
        id: 'trash_bad_sha',
        vaultVideoSha256: '0'.repeat(64)
      });
      expect((await fixture.service.canSafelyTrashTaskVaultVideo(badSha.id)).ok).toBe(false);
      fixture.tasks.deleteTask(badSha.id);

      fs.writeFileSync(abs, Buffer.from('tampered-content'));
      const tampered = await fixture.service.canSafelyTrashTaskVaultVideo(first.id);
      expect(tampered.ok).toBe(false);
      expect(tampered.allowed).toBe(false);
    } finally {
      await closeFixture(fixture);
    }
  });
});
