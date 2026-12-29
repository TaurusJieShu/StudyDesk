import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import * as jpeg from 'jpeg-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DistillTask } from '../../src/shared/tasks';
import {
  DISTILL_GROUP_EXPAND_STEP,
  DISTILL_GROUP_INITIAL_LIMIT,
  DISTILL_QUEUE_SEARCH_DEBOUNCE_MS,
  distillQueueStatusBucket,
  expandDistillGroupLimit,
  extractDistillSeriesTag,
  filterDistillQueueTasks,
  groupDistillQueueTasks,
  listDistillQueueTasks,
  matchesDistillQueueSearch,
  paginateDistillGroupTasks
} from '../../src/shared/distillQueueGrouping';
import { nodeImageProcessor } from '../../src/entities/vpm/nodeImageProcessor';
import {
  buildThumbCacheKey,
  clearThumbnailMemoryCache,
  getOrCreateThumbnail,
  getThumbnailMemoryCacheStats,
  parseThumbnailWidthFromUrl,
  resolveAssetThumbnail,
  resolveThumbCacheDir,
  thumbCacheFilePath,
  THUMB_CACHE_MAX_WIDTH,
  THUMB_JPEG_QUALITY,
  type ThumbnailNativeImage,
  type ThumbnailNativeImageFactory,
  type ThumbnailProcessor
} from '../../src/entities/store/thumbCache';

const REPO_ROOT = path.resolve(__dirname, '../..');
const tempDirs: string[] = [];

afterEach(() => {
  clearThumbnailMemoryCache();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-queue-thumb-'));
  tempDirs.push(dir);
  return dir;
}

function makePng(width: number, height: number, seed = 1): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      png.data[offset] = (x * 5 + seed * 17) % 255;
      png.data[offset + 1] = (y * 7 + seed * 31) % 255;
      png.data[offset + 2] = ((x + y) * 3 + seed * 43) % 255;
      png.data[offset + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeTask(
  id: string,
  overrides: Partial<DistillTask> & { projectName?: string | null } = {},
  stampIndex = 1
): DistillTask & { projectName?: string | null } {
  const stamp = `2026-12-29T10:00:${String(stampIndex).padStart(2, '0')}.000Z`;
  return {
    id,
    packId: null,
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: `课程 ${id}`,
    subject: '计算机',
    course: '',
    lesson: '',
    sourceUrl: `https://example.test/lesson/${id}`,
    localPath: null,
    day: '2026-12-29',
    progress: 100,
    progressLabel: '',
    frameCount: 5,
    segmentCount: 0,
    durationSeconds: null,
    coverageNote: '',
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    projectId: null,
    archivedAt: null,
    error: null,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides
  };
}

describe('thumbCache — lightweight disk + memory thumbnail cache', () => {
  it('hashes absPath + mtime + size + width into a stable sha256 key', () => {
    const absPath = '/tmp/studydesk/frames/frame-1.png';
    const mtimeMs = 1735466400000.25;
    const expected = crypto
      .createHash('sha256')
      .update(`${absPath}|${mtimeMs}|${1024}|${360}`)
      .digest('hex');
    const key = buildThumbCacheKey(absPath, mtimeMs, 1024, 360);
    expect(key).toBe(expected);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(buildThumbCacheKey(absPath, mtimeMs + 1, 1024, 360)).not.toBe(key);
    expect(buildThumbCacheKey(absPath, mtimeMs, 1025, 360)).not.toBe(key);
    expect(buildThumbCacheKey(absPath, mtimeMs, 1024, 320)).not.toBe(key);
  });

  it('parses and clamps ?w= widths, rejecting missing/invalid values', () => {
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png?w=360')).toBe(360);
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png?w=9999')).toBe(
      THUMB_CACHE_MAX_WIDTH
    );
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png?w=120')).toBe(120);
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png?w=abc')).toBeNull();
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png?w=0')).toBeNull();
    expect(parseThumbnailWidthFromUrl('studydesk-asset://vault/assets/a.png')).toBeNull();
  });

  it('generates ≤360px JPEG q75, saves under <userData>/cache/thumbs, and hits memory then disk', async () => {
    const dir = makeTempDir();
    const userDataDir = path.join(dir, 'userdata');
    const source = path.join(dir, 'frame.png');
    fs.writeFileSync(source, makePng(640, 360, 3));
    clearThumbnailMemoryCache();

    const renderFrame = vi.fn((buffer: Buffer, width: number) =>
      nodeImageProcessor.renderFrame(buffer, width)
    );
    const processor: ThumbnailProcessor = {
      size: (buffer) => nodeImageProcessor.size(buffer),
      renderFrame
    };
    const stat = fs.statSync(source);

    const first = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.source).toBe('generated');
    expect(first.mimeType).toBe('image/jpeg');
    expect(first.key).toBe(buildThumbCacheKey(source, stat.mtimeMs, stat.size, 360));
    const expectedPath = thumbCacheFilePath(
      resolveThumbCacheDir(userDataDir),
      buildThumbCacheKey(source, stat.mtimeMs, stat.size, 360)
    );
    expect(expectedPath).toBe(path.join(userDataDir, 'cache', 'thumbs', `${first.key}.jpg`));
    expect(first.path).toBe(expectedPath);
    expect(fs.existsSync(expectedPath)).toBe(true);

    const decoded = jpeg.decode(first.buffer, { useTArray: true });
    expect(decoded.width).toBe(360);
    expect(decoded.height).toBe(203);
    expect(first.buffer[0]).toBe(0xff);
    expect(first.buffer[1]).toBe(0xd8);
    expect(first.buffer.byteLength).toBeLessThan(120_000);
    expect(THUMB_JPEG_QUALITY).toBe(75);
    expect(renderFrame).toHaveBeenCalledTimes(1);

    const memoryHit = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(memoryHit.ok && memoryHit.source).toBe('memory');
    expect(renderFrame).toHaveBeenCalledTimes(1);
    expect(getThumbnailMemoryCacheStats()).toEqual({
      entries: 1,
      bytes: first.buffer.byteLength
    });

    clearThumbnailMemoryCache();
    const diskHit = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(diskHit.ok && diskHit.source).toBe('disk');
    expect(renderFrame).toHaveBeenCalledTimes(1);
  });

  it('passes width ≤360 and JPEG quality 75 to the native fast path without upscaling', async () => {
    const dir = makeTempDir();
    const userDataDir = path.join(dir, 'userdata');
    const source = path.join(dir, 'wide.png');
    fs.writeFileSync(source, makePng(16, 16, 5));
    const decodedOutput = jpeg.encode(
      { data: Buffer.alloc(360 * 203 * 4, 180), width: 360, height: 203 },
      75
    ).data;
    let resizedWidth = 0;
    let encodedQuality = 0;

    const makeImage = (width: number, height: number, buffer: Buffer): ThumbnailNativeImage => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      resize: (options) => {
        resizedWidth = options.width ?? width;
        return makeImage(resizedWidth, Math.round((height * resizedWidth) / width), buffer);
      },
      toJPEG: (quality) => {
        encodedQuality = quality;
        return buffer;
      }
    });
    const factory: ThumbnailNativeImageFactory = {
      createFromBuffer: () => {
        const original = makeImage(1600, 900, decodedOutput);
        return {
          ...original,
          resize: (options) => {
            resizedWidth = options.width ?? 1600;
            return makeImage(360, 203, decodedOutput);
          }
        };
      }
    };

    const result = await getOrCreateThumbnail({
      absPath: source,
      width: 500,
      userDataDir,
      nativeImage: factory
    });
    expect(result.ok).toBe(true);
    expect(resizedWidth).toBe(360);
    expect(encodedQuality).toBe(75);
  });

  it('invalidates on source change and regenerates a corrupt disk cache entry', async () => {
    const dir = makeTempDir();
    const userDataDir = path.join(dir, 'userdata');
    const source = path.join(dir, 'frame.png');
    fs.writeFileSync(source, makePng(320, 180, 1));
    clearThumbnailMemoryCache();
    const renderFrame = vi.fn((buffer: Buffer, width: number) =>
      nodeImageProcessor.renderFrame(buffer, width)
    );
    const processor: ThumbnailProcessor = {
      size: (buffer) => nodeImageProcessor.size(buffer),
      renderFrame
    };

    const first = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(renderFrame).toHaveBeenCalledTimes(1);

    const corruptPath = first.path;
    fs.writeFileSync(corruptPath, Buffer.from('not-a-jpeg'));
    clearThumbnailMemoryCache();
    const regenerated = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(regenerated.ok && regenerated.source).toBe('generated');
    expect(renderFrame).toHaveBeenCalledTimes(2);
    expect(jpeg.decode(fs.readFileSync(corruptPath), { useTArray: true }).width).toBe(360);

    fs.writeFileSync(source, makePng(480, 270, 9));
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(source, later, later);
    const updated = await getOrCreateThumbnail({
      absPath: source,
      width: 360,
      userDataDir,
      processor
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.source).toBe('generated');
    expect(updated.key).not.toBe(first.key);
    const updatedStat = fs.statSync(source);
    expect(updated.key).toBe(
      buildThumbCacheKey(source, updatedStat.mtimeMs, updatedStat.size, 360)
    );
    expect(renderFrame).toHaveBeenCalledTimes(3);
  });

  it('returns structured errors and resolves to null for graceful original fallback', async () => {
    const dir = makeTempDir();
    const userDataDir = path.join(dir, 'userdata');
    const broken = path.join(dir, 'broken.png');
    fs.writeFileSync(broken, Buffer.from('definitely-not-an-image'));

    const result = await getOrCreateThumbnail({
      absPath: broken,
      width: 360,
      userDataDir
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('缩略图生成失败');

    const missing = await getOrCreateThumbnail({
      absPath: path.join(dir, 'missing.png'),
      width: 360,
      userDataDir
    });
    expect(missing.ok).toBe(false);

    const fallback = await resolveAssetThumbnail({
      requestUrl: 'studydesk-asset://vault/assets/broken.png?w=360',
      absPath: broken,
      contentType: 'image/png',
      userDataDir
    });
    expect(fallback).toBeNull();

    const good = path.join(dir, 'good.png');
    fs.writeFileSync(good, makePng(320, 180, 2));
    expect(
      await resolveAssetThumbnail({
        requestUrl: 'studydesk-asset://vault/assets/good.png',
        absPath: good,
        contentType: 'image/png',
        userDataDir
      })
    ).toBeNull();
    expect(
      await resolveAssetThumbnail({
        requestUrl: 'studydesk-asset://vault/assets/good.wav?w=360',
        absPath: good,
        contentType: 'audio/wav',
        userDataDir
      })
    ).toBeNull();
    const resolved = await resolveAssetThumbnail({
      requestUrl: 'studydesk-asset://vault/assets/good.png?w=360',
      absPath: good,
      contentType: 'image/png',
      userDataDir
    });
    expect(resolved?.contentType).toBe('image/jpeg');
    expect(jpeg.decode(resolved!.buffer, { useTArray: true }).width).toBe(360);
  });
});

describe('distillQueueGrouping — status-aware series grouping, search, and pagination', () => {
  const tasks = [
    makeTask('a', { title: '【动手学深度学习v2】第 1 讲', status: 'distilled' }, 1),
    makeTask('b', { title: '【动手学深度学习v2】第 2 讲', status: 'ready_for_agent' }, 2),
    makeTask('c', { title: '【动手学深度学习v2】第 3 讲', status: 'preparing' }, 3),
    makeTask('d', { title: '[独立单集] 绪论', status: 'ready_for_agent' }, 4),
    makeTask('e', { title: '强化学习第一讲', status: 'failed', projectName: '强化学习专项' }, 5),
    makeTask('f', { title: '已完成一', status: 'distilled' }, 6),
    makeTask('g', { title: '已取消一', status: 'cancelled' }, 7)
  ];

  it('extracts bracket series tags from any position and normalizes identity', () => {
    expect(extractDistillSeriesTag('【动手学深度学习v2】第 1 讲')).toEqual({
      key: '动手学深度学习v2',
      label: '【动手学深度学习v2】'
    });
    expect(extractDistillSeriesTag('[ 算法 导论 ] 第二讲')).toEqual({
      key: '算法 导论',
      label: '[ 算法 导论 ]'
    });
    expect(extractDistillSeriesTag('04 数据操作 + 数据预处理【动手学深度学习v2】')).toEqual({
      key: '动手学深度学习v2',
      label: '【动手学深度学习v2】'
    });
    expect(extractDistillSeriesTag('05 线性代数 【动手学深度学习v2】')).toEqual({
      key: '动手学深度学习v2',
      label: '【动手学深度学习v2】'
    });
    expect(extractDistillSeriesTag('第 1 讲 [括号]')).toEqual({
      key: '括号',
      label: '[括号]'
    });
    expect(extractDistillSeriesTag('【】')).toBeNull();
  });

  it('merges trailing 【系列名】 tags into an existing same-name desk project header', () => {
    const d2l = [
      makeTask('01', { title: '01 课程安排【动手学深度学习v2】', status: 'distilled' }, 1),
      makeTask('02', { title: '02 预备知识【动手学深度学习v2】', status: 'ready_for_agent' }, 2),
      makeTask('03', { title: '03 线性代数【动手学深度学习v2】', status: 'ready_for_agent' }, 3),
      makeTask(
        '04',
        { title: '04 数据操作 + 数据预处理【动手学深度学习v2】', status: 'ready_for_agent' },
        4
      ),
      makeTask('05', { title: '05 线性代数 【动手学深度学习v2】', status: 'ready_for_agent' }, 5)
    ];
    const groups = groupDistillQueueTasks(d2l, {
      projects: [{ id: 'proj_d2l', name: '动手学深度学习v2' }]
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: 'project:动手学深度学习v2',
      kind: 'project',
      label: '动手学深度学习v2',
      totalCount: 5,
      pendingCount: 4,
      completedCount: 1
    });
    expect(groups[0]?.tasks.map((task) => task.id).sort()).toEqual(['01', '02', '03', '04', '05']);
  });

  it('lets an explicit projectId override automatic series grouping and merges matching project names', () => {
    const tasks = [
      makeTask(
        'a',
        {
          title: '01 课程安排【动手学深度学习v2】',
          projectId: 'proj_rl'
        },
        1
      ),
      makeTask('b', { title: '02 预备知识【动手学深度学习v2】' }, 2),
      makeTask('c', { title: '03 线性代数【动手学深度学习v2】' }, 3)
    ];
    const groups = groupDistillQueueTasks(tasks, {
      projects: [{ id: 'proj_rl', name: '强化学习专项' }]
    });
    expect(
      groups.find((group) => group.key === 'project:强化学习专项')?.tasks.map((task) => task.id)
    ).toEqual(['a']);
    expect(
      groups.find((group) => group.key === 'series:动手学深度学习v2')?.tasks.map((task) => task.id)
    ).toEqual(['b', 'c']);

    const merged = groupDistillQueueTasks(
      [
        makeTask('a', { title: '01 课程安排【动手学深度学习v2】', projectId: 'proj_d2l' }, 1),
        makeTask('b', { title: '02 预备知识【动手学深度学习v2】' }, 2)
      ],
      { projects: [{ id: 'proj_d2l', name: '动手学深度学习v2' }] }
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      key: 'project:动手学深度学习v2',
      kind: 'project',
      label: '动手学深度学习v2',
      totalCount: 2
    });
  });

  it('strictly isolates archived tasks from active filters, timeline, and groups', () => {
    const active = makeTask('active', { title: '活跃任务', status: 'ready_for_agent' }, 1);
    const archived = makeTask(
      'archived',
      {
        title: '归档任务',
        status: 'ready_for_agent',
        archivedAt: '2026-12-28T00:00:00.000Z'
      },
      2
    );
    expect(filterDistillQueueTasks([active, archived]).map((task) => task.id)).toEqual(['active']);
    expect(
      filterDistillQueueTasks([active, archived], { statusFilter: 'archived' }).map(
        (task) => task.id
      )
    ).toEqual(['archived']);
    expect(listDistillQueueTasks([active, archived]).map((task) => task.id)).toEqual(['active']);
    const activeGroups = groupDistillQueueTasks([active, archived]);
    expect(activeGroups.flatMap((group) => group.tasks.map((task) => task.id))).toEqual(['active']);
    const archivedGroups = groupDistillQueueTasks([active, archived], {
      statusFilter: 'archived'
    });
    expect(archivedGroups.flatMap((group) => group.tasks.map((task) => task.id))).toEqual([
      'archived'
    ]);
    expect(archivedGroups[0]?.defaultExpanded).toBe(true);
  });

  it('prioritizes pending groups, auto-groups series ≥2, and keeps history collapsed', () => {
    const groups = groupDistillQueueTasks(tasks);
    expect(groups.map((group) => group.key)).toEqual([
      'series:动手学深度学习v2',
      'project:强化学习专项',
      'other:pending',
      'other:history'
    ]);

    const series = groups[0]!;
    expect(series.kind).toBe('series');
    expect(series.label).toBe('【动手学深度学习v2】');
    expect(series.pendingCount).toBe(2);
    expect(series.completedCount).toBe(1);
    expect(series.totalCount).toBe(3);
    expect(series.defaultExpanded).toBe(true);
    expect(series.tasks.map((task) => task.id)).toEqual(['b', 'c', 'a']);

    const project = groups[1]!;
    expect(project.kind).toBe('project');
    expect(project.label).toBe('强化学习专项');
    expect(project.tasks.map((task) => task.id)).toEqual(['e']);
    expect(project.defaultExpanded).toBe(true);

    const pendingOther = groups[2]!;
    expect(pendingOther.kind).toBe('pending-other');
    expect(pendingOther.label).toBe('其他待处理');
    expect(pendingOther.tasks.map((task) => task.id)).toEqual(['d']);

    const history = groups[3]!;
    expect(history.kind).toBe('history-other');
    expect(history.label).toBe('已完成 / 其他');
    expect(history.pendingCount).toBe(0);
    expect(history.completedCount).toBe(1);
    expect(history.totalCount).toBe(2);
    expect(history.defaultExpanded).toBe(false);
    expect(history.tasks.map((task) => task.id)).toEqual(['f', 'g']);

    const expandedHistory = groupDistillQueueTasks(tasks, { expandHistory: true });
    expect(expandedHistory.find((group) => group.key === 'other:history')?.defaultExpanded).toBe(
      true
    );
  });

  it('uses linked project names before series tags and supports per-task project mapping', () => {
    const withProjects = [
      makeTask('p1', { title: '【动手学深度学习v2】第 1 讲', projectName: '深度学习专项' }, 1),
      makeTask('p2', { title: '【动手学深度学习v2】第 2 讲' }, 2),
      makeTask('p3', { title: '【动手学深度学习v2】第 3 讲' }, 3)
    ];
    const groups = groupDistillQueueTasks(withProjects);
    const project = groups.find((group) => group.key === 'project:深度学习专项');
    const series = groups.find((group) => group.key === 'series:动手学深度学习v2');
    expect(project?.tasks.map((task) => task.id)).toEqual(['p1']);
    expect(series?.tasks.map((task) => task.id)).toEqual(['p2', 'p3']);

    const mapped = groupDistillQueueTasks(withProjects, {
      projectNameByTaskId: { p2: '案头项目 B' }
    });
    expect(
      mapped.find((group) => group.key === 'project:案头项目 b')?.tasks.map((t) => t.id)
    ).toEqual(['p2']);
  });

  it('filters by title/source keywords with AND semantics and decodes URL text', () => {
    expect(
      matchesDistillQueueSearch(
        makeTask('url', {
          title: '普通标题',
          sourceUrl: 'https://example.test/%E6%B7%B1%E5%BA%A6%E5%AD%A6%E4%B9%A0/lesson'
        }),
        '深度学习'
      )
    ).toBe(true);
    expect(
      matchesDistillQueueSearch(
        makeTask('tokens', { title: '【动手学深度学习v2】第 3 讲', subject: 'AI' }),
        '深度学习 第 3 讲'
      )
    ).toBe(true);
    expect(
      matchesDistillQueueSearch(makeTask('tokens', { title: '第 3 讲' }), '深度学习 第 3 讲')
    ).toBe(false);

    const filtered = filterDistillQueueTasks(tasks, {
      statusFilter: 'failed',
      searchQuery: '强化'
    });
    expect(filtered.map((task) => task.id)).toEqual(['e']);
    expect(
      filterDistillQueueTasks(tasks, { searchQuery: '独立单集' }).map((task) => task.id)
    ).toEqual(['d']);

    const searchedGroups = groupDistillQueueTasks(tasks, { searchQuery: '深度学习 第 3 讲' });
    expect(searchedGroups).toHaveLength(1);
    expect(searchedGroups[0]?.key).toBe('series:动手学深度学习v2');
    expect(searchedGroups[0]?.totalCount).toBe(1);
    expect(searchedGroups[0]?.tasks.map((task) => task.id)).toEqual(['c']);
  });

  it('sorts the timeline by time and keeps status buckets complete', () => {
    const timeline = listDistillQueueTasks(tasks);
    expect(timeline.map((task) => task.id)).toEqual(['g', 'f', 'e', 'd', 'c', 'b', 'a']);
    expect(
      listDistillQueueTasks(tasks, { statusFilter: 'distilled' }).map((task) => task.id)
    ).toEqual(['f', 'a']);

    const statuses: DistillTask['status'][] = [
      'queued',
      'preparing',
      'ready_for_agent',
      'distilled',
      'failed',
      'cancelled'
    ];
    const buckets = statuses.map(distillQueueStatusBucket);
    expect(buckets).toContain('preparing');
    expect(buckets).toContain('ready_for_agent');
    expect(buckets).toContain('distilled');
    expect(buckets).toContain('failed');
    expect(buckets).toContain('cancelled');
    expect(new Set(buckets).size).toBe(5);
    expect(buckets.length).toBe(statuses.length);
  });

  it('shows 12 rows initially and expands by +24 per click until the group is exhausted', () => {
    const many = Array.from({ length: 50 }, (_, index) =>
      makeTask(`s${index}`, { title: `【动手学深度学习v2】第 ${index + 1} 讲` }, index + 1)
    );
    const group = groupDistillQueueTasks(many)[0]!;
    expect(group.totalCount).toBe(50);

    const initial = paginateDistillGroupTasks(group.tasks);
    expect(initial.limit).toBe(DISTILL_GROUP_INITIAL_LIMIT);
    expect(initial.visibleCount).toBe(12);
    expect(initial.hiddenCount).toBe(38);

    const firstNext = expandDistillGroupLimit(undefined, group.totalCount);
    expect(firstNext).toBe(12 + DISTILL_GROUP_EXPAND_STEP);
    const firstPage = paginateDistillGroupTasks(group.tasks, firstNext);
    expect(firstPage.visibleCount).toBe(36);
    expect(firstPage.hiddenCount).toBe(14);

    const secondNext = expandDistillGroupLimit(firstNext, group.totalCount);
    expect(secondNext).toBe(50);
    const secondPage = paginateDistillGroupTasks(group.tasks, secondNext);
    expect(secondPage.visibleCount).toBe(50);
    expect(secondPage.hiddenCount).toBe(0);

    expect(expandDistillGroupLimit(undefined, 20)).toBe(20);
    expect(expandDistillGroupLimit(999, 10)).toBe(10);
  });
});

describe('distill queue performance contracts', () => {
  const css = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/src/styles/distill-subview.css'),
    'utf8'
  );
  const queueSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/src/modules/DistillQueueModule.tsx'),
    'utf8'
  );

  it('uses content-visibility containment on task cards and animated chevron groups', () => {
    const taskRowRule = css.match(/\.distill-module \.task-row\s*\{([^}]*)\}/);
    expect(taskRowRule).not.toBeNull();
    expect(taskRowRule![1]).toContain('content-visibility: auto;');
    expect(taskRowRule![1]).toContain('contain-intrinsic-size: auto 186px;');
    expect(taskRowRule![1]).toContain('contain: layout style paint;');
    expect(css).toMatch(
      /\.distill-module \.task-group-chevron\.is-expanded\s*\{[^}]*transform:\s*rotate\(90deg\)/
    );
  });

  it('keeps lazy async fixed-size 360px thumbnails and 150ms debounced search wired', () => {
    expect(queueSource).toContain('onFetchTaskThumbs(ids, 5)');
    expect(queueSource).toContain('loading="lazy"');
    expect(queueSource).toContain('decoding="async"');
    expect(queueSource).toContain('width={360}');
    expect(queueSource).toContain('height={203}');
    expect(queueSource).toContain('withTaskThumbWidth(thumb.imageUrl)');
    expect(queueSource).toContain('DISTILL_QUEUE_SEARCH_DEBOUNCE_MS');
    expect(DISTILL_QUEUE_SEARCH_DEBOUNCE_MS).toBe(150);
    expect(queueSource).toContain('queue-view-grouped');
    expect(queueSource).toContain('queue-view-timeline');
    expect(queueSource).toContain('task-group-expand');
  });
});
