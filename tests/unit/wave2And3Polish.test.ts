import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DistillQueueModule,
  describeTaskTitleAction
} from '../../src/renderer/src/modules/DistillQueueModule';
import {
  TaskMaterialDrawer
} from '../../src/renderer/src/ui/TaskMaterialDrawer';
import {
  StudyDeskHomeView,
  buildDeskGroupTree,
  createDeskRefreshCoalescer,
  GROUP_PAGE_STEP
} from '../../src/renderer/src/modules/desk-home/StudyDeskHomeView';
import { createInMemoryDeskHomeClient } from '../../src/renderer/src/modules/desk-home/client';
import type { DeskItemKind, StudyDeskItem } from '../../src/renderer/src/modules/desk-home/types';
import {
  VaultFileTree,
  sameTreeDropHighlight
} from '../../src/renderer/src/modules/vault/VaultFileTree';
import { StudyDeskHomeService } from '../../src/entities/desk/service';
import type { DistillTask } from '../../src/shared/ipc';
import type { TaskFramePreview, TaskMaterialSnapshot } from '../../src/shared/taskInspector';

const read = (rel: string): string => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

function makeTask(overrides: Partial<DistillTask> = {}): DistillTask {
  return {
    id: 'task-a',
    packId: 'p',
    kind: 'web_distill',
    status: 'ready_for_agent',
    title: '示例课程第 1 讲',
    subject: '',
    course: '',
    lesson: '',
    sourceUrl: 'https://example.com/v',
    localPath: null,
    day: '2026-12-29',
    progress: 100,
    progressLabel: '',
    frameCount: 10,
    segmentCount: 1,
    durationSeconds: 120,
    coverageNote: '',
    pendingAudioChunks: 0,
    failedAudioChunks: 0,
    aiDraftPath: null,
    error: null,
    createdAt: '2026-12-29T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
    ...overrides
  } as DistillTask;
}

function renderQueue(tasks: DistillTask[], extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(DistillQueueModule, {
      state: {
        tasks,
        day: '2026-12-29',
        selectedDay: '2026-12-29',
        cardCount: 0,
        course: { url: '', title: '', loading: false, failed: null }
      } as never,
      surfaceMode: 'focused',
      onPickLocalVideo: async () => ({ canceled: true }),
      onSubmitLocalVideo: async () => ({ ok: true }),
      onStartWebDistill: async () => ({ ok: true }),
      onStopWebDistill: async () => ({ ok: true }),
      onPromoteManual: async () => ({ ok: true }),
      onUpdateTask: async () => ({ ok: true }),
      onDeleteTask: async () => true,
      onCopyText: async () => true,
      onToast: () => undefined,
      ...extra
    } as never)
  );
}

describe('B01 queue title hints and error layout', () => {
  it('combines status-specific title + real action hints in hover text', () => {
    expect(
      describeTaskTitleAction({
        status: 'failed',
        failedWithoutMaterial: true,
        canOpenWorkbench: false,
        canInspect: false
      })
    ).toBe('查看错误详情');
    expect(
      describeTaskTitleAction({
        status: 'failed',
        failedWithoutMaterial: true,
        canOpenWorkbench: true,
        canInspect: false
      })
    ).toContain('查看错误详情');

    const longTitle = '超长课程标题：'.repeat(20) + '线性代数专题精讲完整版';
    const failedHtml = renderQueue([
      makeTask({
        title: longTitle,
        status: 'failed',
        frameCount: 0,
        segmentCount: 0,
        audioChunkCount: 0,
        hasAudio: false,
        error: 'yt-dlp https://very-long-domain-name.example.com/' + 'x'.repeat(300) + ' 下载失败'
      })
    ]);
    expect(failedHtml).toContain('查看错误详情');
    expect(failedHtml).not.toContain('title="点击查看素材"');
    expect(failedHtml).toContain(`title="${longTitle}`);
    expect(failedHtml).toContain('class="task-title-link"');
    expect(failedHtml).toContain('yt-dlp https://very-long-domain-name.example.com/');

    const readyHtml = renderQueue([makeTask({ title: longTitle })], { onInspectTask: async () => null });
    expect(readyHtml).toContain(`${longTitle} — 点击查看素材`);
  });

  it('applies max-width ellipsis to title button and two-line anywhere-wrap to error text in CSS', () => {
    const css = read('src/renderer/src/styles/distill-subview.css');
    expect(css).toMatch(/\.task-title-link\s*\{[^}]*max-width:\s*100%[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.distill-module \.task-row-error\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.distill-module \.task-row-error\s*\{[^}]*-webkit-line-clamp:\s*2/);
  });
});

describe('B02 task delete confirmation as modal overlay with focus return', () => {
  it('does not render inline delete confirmation rows inside task rows and uses DistillModalOverlay with returnFocusRef', () => {
    const queueSource = read('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(queueSource).toContain('returnFocusRef={deleteTriggerRef}');
    const liStart = queueSource.indexOf('<li key={task.id}');
    const liBlock = queueSource.slice(liStart, queueSource.indexOf('</li>', liStart));
    expect(liBlock).not.toContain('task-delete-confirm');
    expect(liBlock).not.toContain('confirm-remove-task');
    expect(queueSource).toContain('testId="task-delete-confirm"');
    expect(queueSource).toContain('<DistillModalOverlay');
  });
});

describe('B03 home group header ellipsis, weight and SVG chevron', () => {
  it('renders shrinkable group name span with full title and rotating SVG without triangle glyphs', async () => {
    const longDir = 'VeryLongEnglishDirectoryNameWithoutAnyBreakPointsChapterOne';
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p', name: '项目' }],
      items: [
        {
          id: 'v1',
          kind: 'web_video',
          title: '第一节视频',
          projectId: 'p',
          relativeDir: `${longDir}/SubDir`
        }
      ]
    });
    const snapshot = await client.getSnapshot();
    const html = renderToStaticMarkup(
      createElement(StudyDeskHomeView, {
        state: null,
        client,
        initialSnapshot: snapshot,
        initialFilter: 'all'
      })
    );
    expect(html).toContain('class="sdh-group-name"');
    expect(html).toContain('title="项目"');
    expect(html).toContain('class="sdh-group-count">0/1');
    const tree = buildDeskGroupTree(snapshot.items);
    const childNode = Array.from(tree.nodesByKey.values()).find((n) => n.path === longDir);
    expect(childNode?.label).toBe(longDir);
    expect(childNode?.fullTitle).toBe(`项目 / ${longDir}`);
    expect(html).toContain('class="sdh-group-chevron');
    expect(html).toContain('<svg');
    expect(html).not.toContain('▾');
    expect(html).not.toContain('▸');

    const css = read('src/renderer/src/modules/desk-home/desk-home.css');
    expect(css).toMatch(/\.sdh-group-name\s*\{[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.sdh-group-count\s*\{[^}]*flex:\s*none/);
    expect(css).toMatch(/\.sdh-group-chevron\.is-expanded\s*\{[^}]*rotate\(90deg\)/);
    expect(css).toMatch(
      /\.sdh-item-title\s*\{[^}]*color:\s*var\(--sdh-ink\)[^}]*font-size:\s*13\.5px[^}]*font-weight:\s*500/
    );
    const titleRules = css.match(/\.sdh-item-title\s*\{[^}]+\}/g) ?? [];
    expect(titleRules.every((rule) => !rule.includes('font: inherit'))).toBe(true);
  });
});

describe('B04 gallery custom checkbox glyph and multi-select toolbar outside tablist', () => {
  it('keeps accessible checkbox with custom glyph, moves actions outside tablist, and decodes images async', () => {
    const source = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    const tabStart = source.indexOf('<div className="material-inspector-tabs"');
    const tabEnd = source.indexOf('{tab === \'frames\' ? (', tabStart);
    const tabBlock = source.slice(tabStart, tabEnd);
    expect(tabBlock).not.toContain('gallery-tab-actions');
    expect(tabBlock).not.toContain('toggle-gallery-multi-select');
    expect(source).toContain('gallery-selection-toolbar');
    expect(source).toContain('material-select-glyph');
    expect(source).toContain('decoding="async"');
    expect(source).not.toContain('material-select-dot');

    const frames: TaskFramePreview[] = [
      {
        cardId: 'c1',
        anchorSeconds: 6,
        anchorLabel: '0:06',
        imageUrl: 'data:image/png;base64,aGVsbG8=',
        imageRelPath: 'f1.png',
        sourceLabel: '截图',
        track: 'distill',
        note: '',
        createdAt: '2026-12-29T00:00:00Z',
        fileExists: true
      }
    ];
    const snapshot = {
      ok: true,
      taskId: 't1',
      title: 't',
      day: '2026-12-29',
      sourceUrl: '',
      packId: 'p',
      kind: 'web_distill',
      status: 'ready_for_agent',
      summary: { headline: '', pills: [], audioRecordedSeconds: 10, needsAsrAction: false, technicalDetail: '' },
      frames,
      totalFrames: 1,
      transcripts: [],
      totalTranscripts: 0,
      audioChunksCount: 0,
      pendingAudioChunks: 0,
      failedAudioChunks: 0,
      foregroundNote: null
    } as unknown as TaskMaterialSnapshot;
    const html = renderToStaticMarkup(
      createElement(TaskMaterialDrawer, {
        open: true,
        loading: false,
        runningAsr: false,
        snapshot,
        coverage: null,
        onClose: () => undefined
      })
    );
    expect(html).toContain('decoding="async"');
    expect(source).toContain('type="checkbox"');
    expect(html).toContain('material-select-glyph');
    expect(html).toContain('data-testid="gallery-selection-toolbar"');

    const css = read('src/renderer/src/styles/distill-subview.css');
    expect(css).toContain('opacity: 0');
    expect(css).toContain('.material-select-glyph.is-checked');
    expect(css).toMatch(/@media \(max-width: 1120px\)\s*\{[\s\S]*\.gallery-selection-toolbar\.is-multi-select[\s\S]*position:\s*fixed/);
    expect(css).toMatch(/\.gallery-subview-body\.has-multi-select-bar\s*\{\s*padding-bottom:\s*\d+px/);
  });
});

describe('C04 legacy BV probe continuation and refresh coalescing', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('continues probing remaining backlog in finally even when the entire first window fails without onDeskChanged', async () => {
    let attempt = 0;
    const fetched: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const text = String(url);
      fetched.push(text);
      attempt += 1;
      if (attempt <= 12) throw new Error('simulated network outage for first window');
      const bvid = /bvid=(BV[0-9A-Za-z]+)/.exec(text)?.[1] ?? 'Unknown';
      return new Response(JSON.stringify({ data: { title: `补回-${bvid}`, pages: [] } }));
    }) as unknown as typeof fetch;
    const changed = vi.fn();
    const db = new DatabaseSync(':memory:');
    const service = new StudyDeskHomeService({
      db,
      backfillOnInit: false,
      fetcher,
      onDeskChanged: changed
    });
    cleanups.push(() => {
      service.close();
      db.close();
    });
    service.init();
    const entries = Array.from({ length: 24 }, (_, i) => {
      const bvid = `BV1zz411c${String(i).padStart(3, '0')}`;
      return { kind: 'web_video' as const, url: `https://www.bilibili.com/video/${bvid}`, title: bvid };
    });
    await service.addBatch({ entries });
    // First window (12 items) fails without producing any successful DB update -> zero early onDeskChanged.
    expect(changed).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      const snapshot = service.getSnapshot();
      const filled = snapshot.items.filter((item) => item.title.startsWith('补回-')).length;
      expect(filled).toBeGreaterThanOrEqual(12);
    }, { timeout: 4000 });
    expect(fetched.length).toBeGreaterThanOrEqual(24);
    // Notification batching must collapse dozens of completions into a small bounded number of emits.
    expect(changed.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('coalesces concurrent refreshSnapshot requests into at most one in-flight plus one trailing refresh', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const resolvers: Array<(value: { tag: string }) => void> = [];
    const applied: string[] = [];
    let fetchCount = 0;
    const coalescer = createDeskRefreshCoalescer<{ tag: string }>({
      fetch: () =>
        new Promise<{ tag: string }>((resolve) => {
          fetchCount += 1;
          resolvers.push(resolve);
        }),
      apply: (snap) => applied.push(snap.tag),
      onError: () => undefined,
      windowMs: 120,
      schedule: (fn) => {
        timers.push({ fn, ms: 120 });
        return timers.length;
      },
      cancel: () => undefined
    });

    // Burst of 6 refresh triggers inside the same time window collapses into a single scheduled timer.
    const p1 = coalescer.request(true);
    coalescer.request(true);
    coalescer.request(true);
    coalescer.request(true);
    coalescer.request(true);
    expect(timers.length).toBe(1);
    expect(fetchCount).toBe(0);

    // Fire timer -> starts fetch #1.
    timers.shift()!.fn();
    expect(fetchCount).toBe(1);

    // More triggers while in-flight only queue ONE trailing refresh.
    coalescer.request(true);
    coalescer.request(true);
    coalescer.request(true);
    expect(fetchCount).toBe(1);

    resolvers[0]!({ tag: 'snap-1' });
    await p1;
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual(['snap-1']);
    expect(fetchCount).toBe(2);

    resolvers[1]!({ tag: 'snap-2' });
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual(['snap-1', 'snap-2']);
    expect(fetchCount).toBe(2);
    coalescer.dispose();
  });
});

describe('C05 desk group caching and incremental +24 expansion', () => {
  function makeItem(index: number, relativeDir: string, kind: DeskItemKind = 'web_video'): StudyDeskItem {
    return {
      id: `i${index}`,
      kind,
      title: `视频 ${index}`,
      status: 'video_distilled',
      completed: true,
      projectId: 'p1',
      projectName: '长项目',
      projectColor: 0,
      projectArchived: false,
      sourceKey: null,
      sourceUrl: null,
      localPath: null,
      vaultRelPath: null,
      sha256: null,
      bytes: null,
      taskId: null,
      packId: null,
      noteRelPath: null,
      distilledAt: null,
      relativeDir,
      sortOrder: index,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
      linkedTaskStatus: null,
      linkedTaskProgress: 0,
      linkedTaskError: null,
      noteMissing: false,
      noteConflict: false
    } as unknown as StudyDeskItem;
  }

  it('buildDeskGroupTree precomputes subtree counts, direct rows and nextVideo map in one pass', () => {
    const items: StudyDeskItem[] = [];
    for (let i = 0; i < 100; i += 1) {
      items.push(makeItem(i, i < 60 ? 'A/B' : 'A/C', i % 5 === 0 ? 'todo' : 'web_video'));
    }
    const tree = buildDeskGroupTree(items);
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]!.totalCount).toBe(100);
    const groupB = tree.nodesByKey.get('p1:A/B')!;
    const groupC = tree.nodesByKey.get('p1:A/C')!;
    expect(groupB.directItems).toHaveLength(60);
    expect(groupB.doneCount).toBe(60);
    expect(groupC.directItems).toHaveLength(40);
    const nextB = tree.nextVideoByGroupKey.get(groupB.key)!;
    // First video in group B is index 0? index 0 is todo -> first video is i1, next is i2 (skipping i5 etc)
    expect(nextB.get('i1')?.id).toBe('i2');
    expect(nextB.get('i4')?.id).toBe('i6');
  });

  it('StudyDeskHomeView expands groups by +24 rows incrementally from its initial 12-row window', async () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({
      id: `item-${i}`,
      kind: 'web_video' as const,
      title: `课程 ${i}`,
      projectId: 'p1',
      relativeDir: '章一'
    }));
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p1', name: '长课' }],
      items: entries
    });
    const snapshot = await client.getSnapshot();
    const source = read('src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx');
    expect(GROUP_PAGE_STEP).toBe(24);
    expect(source).not.toContain('setFullyExpandedGroups');
    expect(source).not.toContain('fullyExpandedGroups.has');
    expect(source).toContain('buildDeskGroupTree(filteredItems)');
    expect(source).toContain('+ GROUP_PAGE_STEP');
    expect(source).toContain('const visibleRows = direct.slice(0, limit)');

    const tree = buildDeskGroupTree(snapshot.items);
    const root = tree.nodesByKey.get('p1:章一')!;
    expect(root.directItems).toHaveLength(100);
    expect(root.directItems.slice(0, 12)).toHaveLength(12);
    expect(root.directItems.slice(0, 12 + GROUP_PAGE_STEP)).toHaveLength(36);
    expect(root.directItems.slice(0, 12 + GROUP_PAGE_STEP * 2)).toHaveLength(60);
    const nextMap = tree.nextVideoByGroupKey.get(root.key)!;
    expect(nextMap.get('item-0')?.id).toBe('item-1');
    expect(nextMap.get('item-99')).toBeUndefined();
  });
});

describe('C09 VaultFileTree dragover state deduplication', () => {
  it('sameTreeDropHighlight compares path, allowed and reason', () => {
    const a = { path: 'notes/a', allowed: false, reason: '禁止' };
    expect(sameTreeDropHighlight(a, { path: 'notes/a', allowed: false, reason: '禁止' })).toBe(true);
    expect(sameTreeDropHighlight(a, { path: 'notes/b', allowed: false, reason: '禁止' })).toBe(false);
    expect(sameTreeDropHighlight(a, { path: 'notes/a', allowed: true })).toBe(false);
    expect(sameTreeDropHighlight(null, a)).toBe(false);
    const source = read('src/renderer/src/modules/vault/VaultFileTree.tsx');
    expect(source).toContain('sameTreeDropHighlight(prev, nextDrop) ? prev : nextDrop');
  });
});

describe('C10 queue overflow menus mount only for the open row', () => {
  it('renders zero hidden task-overflow-menu nodes on initial render', () => {
    const html = renderQueue([makeTask({ id: 't1' }), makeTask({ id: 't2' }), makeTask({ id: 't3' })]);
    const matches = html.match(/data-testid="task-overflow-menu"/g) ?? [];
    expect(matches).toHaveLength(0);
    expect(html.match(/data-testid="task-overflow-btn"/g)).toHaveLength(3);
  });
});
