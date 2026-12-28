import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  analyzeIntakeText,
  createDeskHomeClientFromBridge,
  createInMemoryDeskHomeClient,
  parseWebVideoSource,
  resolveWindowDeskHomeClient
} from '../../src/renderer/src/modules/desk-home/client';
import {
  DeskBatchNotice,
  ItemEditDialog,
  PROJECT_COLORS,
  ProjectDialog,
  StudyDeskHomeView,
  filterDeskItems,
  formatProjectDateRange,
  projectDateRangePercent,
  projectProgressPercent,
  projectTimelineScale,
  resolveContinueTarget,
  resolveItemPrimaryAction,
  type StudyDeskHomeViewProps
} from '../../src/renderer/src/modules/desk-home/StudyDeskHomeView';
import type {
  DeskBatchAddInput,
  DeskBatchAddResult,
  DeskWindowBridge,
  StudyDeskItem,
  StudyDeskSnapshot,
  StudyProject,
  StudyProjectProgress
} from '../../src/renderer/src/modules/desk-home/types';
import type { AppState } from '../../src/shared/ipc';
import type { PluginHealth } from '../../src/shared/plugin';

const ROOT = process.cwd();
const readSource = (relativePath: string): string =>
  fs.readFileSync(path.join(ROOT, relativePath), 'utf8');

const TODAY = '2026-12-28';
const OLD_DAY = '2026-12-20T09:00:00.000Z';
const NOW = `${TODAY}T09:00:00.000Z`;
const noop = (): void => undefined;

function makeProject(
  overrides: Partial<StudyProjectProgress> & Pick<StudyProjectProgress, 'id' | 'name'>
): StudyProjectProgress {
  const totalCount = overrides.totalCount ?? 0;
  const doneCount = overrides.doneCount ?? 0;
  return {
    goal: null,
    color: 0,
    startDate: null,
    targetDate: null,
    sortOrder: 0,
    archivedAt: null,
    createdAt: OLD_DAY,
    updatedAt: OLD_DAY,
    totalCount,
    doneCount,
    progress: totalCount > 0 ? doneCount / totalCount : 0,
    ...overrides
  };
}

function makeItem(
  overrides: Partial<StudyDeskItem> & Pick<StudyDeskItem, 'id' | 'kind' | 'title' | 'status'>
): StudyDeskItem {
  const completed =
    overrides.completed ??
    (overrides.status === 'todo_done' || overrides.status === 'video_distilled');
  return {
    projectId: null,
    projectName: null,
    projectColor: null,
    projectArchived: false,
    sourceKey: overrides.kind === 'todo' ? null : `web:url:https://example.com/${overrides.id}`,
    sourceUrl: null,
    localPath: null,
    vaultRelPath: null,
    sha256: null,
    bytes: null,
    taskId: null,
    packId: null,
    noteRelPath: null,
    distilledAt: null,
    todoDoneAt: null,
    dueDate: null,
    sortOrder: 0,
    hidden: false,
    claimId: null,
    createdAt: OLD_DAY,
    updatedAt: OLD_DAY,
    linkedTaskStatus: null,
    completed,
    noteMissing: overrides.status === 'video_distilled_note_missing',
    noteConflict: overrides.status === 'video_distilled_conflict',
    ...overrides
  };
}

function makeSnapshot(
  input: {
    projects?: StudyProjectProgress[];
    archivedProjects?: StudyProject[];
    items?: StudyDeskItem[];
  } = {}
): StudyDeskSnapshot {
  const items = input.items ?? [];
  return {
    generatedAt: NOW,
    projects: input.projects ?? [],
    archivedProjects: input.archivedProjects ?? [],
    items,
    counts: {
      visibleItems: items.length,
      openTodos: items.filter((item) => item.kind === 'todo' && !item.completed).length,
      confirmedVideos: items.filter((item) => item.kind !== 'todo' && item.completed).length,
      missingNotes: items.filter((item) => item.noteMissing).length,
      noteConflicts: items.filter((item) => item.noteConflict).length,
      unprojected: items.filter((item) => item.projectId === null).length
    },
    warnings: []
  };
}

function renderHome(
  snapshot: StudyDeskSnapshot,
  overrides: Partial<StudyDeskHomeViewProps> = {}
): string {
  return renderToStaticMarkup(
    createElement(StudyDeskHomeView, {
      state: null,
      hiddenModules: [],
      plugins: [],
      onNavigate: noop,
      onOpenSearch: noop,
      onResumeLastCourse: noop,
      onOpenCourseUrl: noop,
      onOpenDistillTask: noop,
      onOpenVaultNote: noop,
      initialSnapshot: snapshot,
      today: TODAY,
      ...overrides
    })
  );
}

function chunkFor(html: string, marker: string, nextMarker: string): string {
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf(nextMarker, start + marker.length);
  return next === -1 ? html.slice(start) : html.slice(start, next);
}

function disabledButtonCount(html: string, action: string): { total: number; disabled: number } {
  const tags = html.match(/<button[^>]*>/g) ?? [];
  const matching = tags.filter((tag) => tag.includes(`data-action="${action}"`));
  return {
    total: matching.length,
    disabled: matching.filter((tag) => /\sdisabled(?:="")?/.test(tag)).length
  };
}

describe('研习案头: naming, layout and quiet Paper shell', () => {
  it('renders 研习案头 / 案头清单 / 项目进度 with zero stat cards or media loads', () => {
    const snapshot = makeSnapshot({
      projects: [makeProject({ id: 'p1', name: '线性代数', totalCount: 1, doneCount: 0 })],
      items: [makeItem({ id: 'i1', kind: 'todo', title: '读第一章', status: 'todo_open' })]
    });
    const html = renderHome(snapshot, {
      state: {
        course: { url: '', title: '', lastCourseUrl: 'https://example.com/lesson' },
        notes: [{ title: '最近的笔记', relPath: 'note.md', updatedAt: TODAY }],
        tasks: [{ title: '待整理的课程', status: 'ready_for_agent', id: 't1', updatedAt: TODAY }]
      } as unknown as AppState
    });
    expect(html).toContain('研习案头');
    expect(html).toContain('案头清单');
    expect(html).toContain('项目进度');
    expect(html).toContain('搜索');
    expect(html).toContain('继续学习');
    for (const removed of [
      '篇笔记',
      '项待蒸馏',
      '份文档',
      '闪卡',
      '最近笔记',
      '待蒸馏队列',
      'home-metrics',
      '打开 PDF / PPT'
    ]) {
      expect(html).not.toContain(removed);
    }
    expect(html).not.toMatch(/<(?:video|audio|iframe)\b/i);
    expect(html).not.toMatch(/\bautoplay\b/i);
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(html).not.toMatch(/[→←↑↓↔]/);

    const source = readSource('src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx');
    expect(source).not.toContain('flashcards');
    expect(source).not.toContain('listDocuments');
    expect(source).not.toContain('setDocumentCount');
    expect(source).not.toMatch(/\bautoPlay\b|\bautoplay\b/);
    expect(source).not.toMatch(/<video\b|<audio\b|<iframe\b/i);
    expect(source).toContain('onOpenSearch');
    expect(source).toContain('onResumeLastCourse');
  });

  it('keeps continuation as one quiet explicit line and never calls it from an effect', () => {
    const state = {
      course: { url: '', title: '', lastCourseUrl: 'https://example.com/lesson' }
    } as unknown as AppState;
    expect(resolveContinueTarget(state)).toEqual({
      url: 'https://example.com/lesson',
      title: 'example.com',
      source: 'example.com'
    });
    expect(resolveContinueTarget(null)).toBeNull();

    const html = renderHome(makeSnapshot(), { state });
    expect(html).toContain('data-testid="desk-continue-line"');
    expect(html).toContain('继续学习');
    expect(html).toContain('example.com');
    expect(html).toMatch(/<button[^>]*class="sdh-continue"/);
    expect(html).not.toMatch(/<video\b|<iframe\b/i);

    const empty = renderHome(makeSnapshot(), { state: null });
    expect(empty).toContain('还没有最近的学习记录');
    expect(empty).toContain('sdh-continue--empty');

    const source = readSource('src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx');
    expect(source).toContain('onClick={() => resumeLastCourse?.(continueTarget.url)}');
    const effects = source.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
    expect(effects.join('\n')).not.toContain('onResumeLastCourse');
    expect(effects.join('\n')).not.toContain('openCourse(');
  });

  it('locks the Paper palette, 1120px / 64:36 / 20px layout, narrow folding and .sdh-* isolation', () => {
    const css = readSource('src/renderer/src/modules/desk-home/desk-home.css');
    expect(css).toContain('#faf6ef');
    expect(css).toContain('#fffdf9');
    expect(css).toContain('#1f6f5c');
    expect(css).toContain('#c2410c');
    expect(css).toContain('max-width: 1120px');
    expect(css).toContain('minmax(0, 64fr) minmax(0, 36fr)');
    expect(css).toContain('gap: 20px');
    expect(css).toContain('border-radius: 14px');
    expect(css).toContain('container-type: inline-size');
    expect(css).toContain('@container sdh-page (max-width: 839px)');
    expect(css).toContain('@media (max-width: 839px)');
    expect(css).toContain('.sdh-pane-projects {\n    order: -1;');
    expect(css).toContain('.sdh-notice {\n  position: fixed;');
    expect(css).toContain('.sdh-modal-veil {\n  position: fixed;');
    expect(css).toContain('overflow-y: auto');

    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const preludes = Array.from(stripped.matchAll(/([^{}]+)\{/g))
      .map((match) => (match[1] ?? '').trim())
      .filter((prelude) => prelude.length > 0 && !prelude.startsWith('@'));
    expect(preludes.length).toBeGreaterThan(30);
    for (const prelude of preludes) {
      for (const selector of prelude.split(',')) {
        expect(selector.trim().startsWith('.sdh-')).toBe(true);
      }
    }
    expect(css).not.toContain('.home-');
  });

  it('renders empty desk states and respects hidden module boundaries', () => {
    const empty = renderHome(makeSnapshot());
    expect(empty).toContain('案头还是空的');
    expect(empty).toContain('还没有项目');
    expect(empty).toContain('新建项目');
    expect(empty).toContain('>文档<');
    expect(empty).toContain('>练习<');

    const pdfHidden = renderHome(makeSnapshot(), { hiddenModules: ['pdf'] });
    expect(pdfHidden).not.toContain('>文档<');
    expect(pdfHidden).toContain('>练习<');

    const practiceHidden = renderHome(makeSnapshot(), { hiddenModules: ['practice'] });
    expect(practiceHidden).toContain('>文档<');
    expect(practiceHidden).not.toContain('>练习<');

    const disabledPdf: PluginHealth = {
      id: 'pdf-ppt',
      name: 'PDF / PPT',
      version: '0.7.8',
      description: 'docs',
      state: 'disabled',
      optional: true,
      error: null,
      capabilities: [],
      updatedAt: NOW
    };
    const disabledPractice: PluginHealth = {
      ...disabledPdf,
      id: 'practice',
      name: 'Practice'
    };
    const pluginHidden = renderHome(makeSnapshot(), {
      plugins: [disabledPdf, disabledPractice]
    });
    expect(pluginHidden).not.toContain('>文档<');
    expect(pluginHidden).not.toContain('>练习<');
  });

  it('accepts the original HomeModule callback names for a three-line swap', () => {
    const html = renderToStaticMarkup(
      createElement(StudyDeskHomeView, {
        state: {
          course: { url: '', title: '', lastCourseUrl: 'https://example.com/x' }
        } as AppState,
        hiddenModules: [],
        plugins: [],
        onNavigate: noop,
        onSearch: noop,
        onContinue: noop,
        onOpenNote: noop,
        initialSnapshot: makeSnapshot(),
        today: TODAY
      })
    );
    expect(html).toContain('研习案头');
    expect(html).toContain('继续学习');
    expect(html).toContain('data-testid="desk-search-button"');
  });
});

describe('统一快速录入与批量结果反馈', () => {
  it('classifies multi-line paste, normalizes URLs and rejects short / fake / credential links', () => {
    const bare = parseWebVideoSource('https://www.bilibili.com/video/BV1ad411c7mE');
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    expect(bare.sourceKey).toBe('web:bvid:BV1ad411c7mE:p=1');

    const p2 = parseWebVideoSource(
      'https://m.bilibili.com/video/BV1ad411c7mE?p=2&vd_source=share&spm_id_from=1'
    );
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.sourceKey).toBe('web:bvid:BV1ad411c7mE:p=2');
    expect(p2.canonicalUrl).toBe('https://www.bilibili.com/video/BV1ad411c7mE?p=2');
    expect(p2.sourceUrl).toContain('vd_source=share');

    const generic = parseWebVideoSource(
      'https://example.com/lesson/1/?utm_source=mail&b=2&a=1&t=30'
    );
    expect(generic.ok).toBe(true);
    if (!generic.ok) return;
    expect(generic.sourceKey).toBe('web:url:https://example.com/lesson/1?a=1&b=2');

    const short = parseWebVideoSource('https://b23.tv/abc123');
    expect(short.ok).toBe(false);
    if (short.ok) return;
    expect(short.reason).toBe('short_link');
    expect(short.message).toContain('短链接');
    expect(short.message).toContain('完整视频链接');

    const script = parseWebVideoSource('javascript:alert(1)');
    expect(script.ok).toBe(false);
    if (script.ok) return;
    expect(script.reason).toBe('unsupported_scheme');

    const credentials = parseWebVideoSource('https://user:pw@example.com/video');
    expect(credentials.ok).toBe(false);
    if (credentials.ok) return;
    expect(credentials.reason).toBe('credentials_rejected');

    const analysis = analyzeIntakeText(
      [
        'https://www.bilibili.com/video/BV1ad411c7mE?utm_source=x&p=2',
        '读完第三章',
        'https://b23.tv/abc123',
        'javascript:alert(1)',
        ''
      ].join('\n')
    );
    expect(analysis.videoCount).toBe(1);
    expect(analysis.todoCount).toBe(1);
    expect(analysis.invalidCount).toBe(2);
    expect(analysis.lines.map((line) => line.lineNumber)).toEqual([1, 2, 3, 4]);
    expect(analysis.lines[2]?.message).toContain('短链接');
    expect(analysis.lines[3]?.message).toContain('仅允许 http/https');
  });

  it('reports added / skippedDistilled / noteMissing / skippedDuplicate / linkedExisting / invalid', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p1', name: '线性代数', color: 2 }],
      items: [
        makeItem({
          id: 'dup',
          kind: 'web_video',
          title: '重复视频',
          status: 'video_waiting',
          projectId: 'p1',
          sourceKey: 'web:bvid:BV1dq411c7mA:p=1',
          sourceUrl: 'https://www.bilibili.com/video/BV1dq411c7mA'
        }),
        makeItem({
          id: 'distilled',
          kind: 'web_video',
          title: '已蒸馏视频',
          status: 'video_distilled',
          projectId: 'p1',
          sourceKey: 'web:bvid:BV1ds411c7mB:p=1',
          noteRelPath: 'notes/第一讲.md',
          distilledAt: NOW
        }),
        makeItem({
          id: 'missing',
          kind: 'web_video',
          title: '笔记丢失视频',
          status: 'video_distilled_note_missing',
          projectId: 'p1',
          sourceKey: 'web:bvid:BV1dm411c7mC:p=1',
          distilledAt: NOW
        })
      ],
      existingTasks: [
        {
          id: 'task_active',
          sourceKey: 'web:bvid:BV1dt411c7mD:p=1',
          status: 'preparing',
          packId: 'pack_active'
        }
      ]
    });

    const result = await client.addBatch({
      projectId: 'p1',
      text: [
        'https://www.bilibili.com/video/BV1ad411c7mE?utm_source=share',
        'https://www.bilibili.com/video/BV1dq411c7mA?p=1&vd_source=x',
        'https://www.bilibili.com/video/BV1ds411c7mB',
        'https://www.bilibili.com/video/BV1dm411c7mC',
        'https://www.bilibili.com/video/BV1dt411c7mD',
        'https://b23.tv/abc123',
        '复习第一章'
      ].join('\n')
    });

    expect(result.ok).toBe(true);
    expect(result.added).toBe(2);
    expect(result.skippedDuplicate).toBe(1);
    expect(result.skippedDistilled).toBe(2);
    expect(result.linkedExisting).toBe(1);
    expect(result.invalid).toBe(1);
    expect(result.needsVerification).toBe(0);
    expect(result.details).toHaveLength(7);

    const byIndex = (index: number) => result.details.find((detail) => detail.index === index);
    expect(byIndex(0)).toMatchObject({ outcome: 'added', kind: 'web_video' });
    expect(byIndex(1)).toMatchObject({
      outcome: 'skippedDuplicate',
      itemId: 'dup',
      reason: 'duplicate_item'
    });
    expect(byIndex(2)).toMatchObject({
      outcome: 'skippedDistilled',
      itemId: 'distilled',
      noteRelPath: 'notes/第一讲.md',
      noteMissing: false
    });
    expect(byIndex(3)).toMatchObject({
      outcome: 'skippedDistilled',
      itemId: 'missing',
      noteMissing: true,
      message: '已蒸馏 · 笔记待找回'
    });
    expect(byIndex(3)?.noteRelPath).toBeUndefined();
    expect(byIndex(4)).toMatchObject({
      outcome: 'linkedExisting',
      taskId: 'task_active',
      reason: 'linked_active_task'
    });
    expect(byIndex(5)).toMatchObject({ outcome: 'invalid', label: 'b23.tv' });
    expect(byIndex(5)?.message).toContain('短链接');
    expect(byIndex(6)).toMatchObject({ outcome: 'added', kind: 'todo', title: '复习第一章' });

    const snapshot = await client.getSnapshot();
    const added = snapshot.items.find((item) => item.sourceKey === 'web:bvid:BV1ad411c7mE:p=1');
    expect(added?.sourceUrl).toContain('utm_source=share');
    const linked = snapshot.items.find((item) => item.title === 'BV1dt411c7mD');
    expect(linked).toMatchObject({
      taskId: 'task_active',
      status: 'video_preparing',
      linkedTaskStatus: 'preparing'
    });
    const todo = snapshot.items.find((item) => item.title === '复习第一章');
    expect(todo).toMatchObject({ kind: 'todo', status: 'todo_open', projectId: 'p1' });
    expect(
      snapshot.items.filter((item) => item.sourceKey === 'web:bvid:BV1ad411c7mE:p=1')
    ).toHaveLength(1);

    const repeat = await client.addBatch({
      text: 'https://www.bilibili.com/video/BV1ad411c7mE?vd_source=other&p=1'
    });
    expect(repeat.ok).toBe(true);
    expect(repeat.added).toBe(0);
    expect(repeat.skippedDuplicate).toBe(1);
    expect(repeat.details[0]?.itemId).toBe(added?.id);

    const p2 = await client.addBatch({
      text: 'https://www.bilibili.com/video/BV1ad411c7mE?p=2'
    });
    expect(p2.added).toBe(1);
    expect(p2.skippedDuplicate).toBe(0);
    const afterP2 = await client.getSnapshot();
    expect(
      afterP2.items
        .filter((item) => item.sourceKey?.startsWith('web:bvid:BV1ad411c7mE:'))
        .map((item) => item.sourceKey)
        .sort()
    ).toEqual(['web:bvid:BV1ad411c7mE:p=1', 'web:bvid:BV1ad411c7mE:p=2']);
  });

  it('uses one-time local tokens and managed Vault ids while rejecting raw paths and hashes', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p1', name: '计划' }],
      vaultVideos: [
        {
          id: 'vaultvid_a',
          displayName: '第一讲.mp4',
          ...({ localPath: '/Users/me/secret.mp4' } as Record<string, unknown>)
        } as unknown as { id: string; displayName: string }
      ],
      localPicks: [{ fileName: '第二讲.mp4', sha256: 'abc123', bytes: 2048 }]
    });

    const picked = await client.pickLocal();
    expect(picked.ok).toBe(true);
    expect(picked.canceled).toBe(false);
    expect(typeof picked.token).toBe('string');
    expect(picked.token).not.toContain('/');
    const token = picked.token ?? '';

    const listed = await client.listVaultVideos();
    expect(listed).toEqual({
      ok: true,
      videos: [{ id: 'vaultvid_a', displayName: '第一讲.mp4' }]
    });
    if (listed.ok) {
      expect(Object.keys(listed.videos[0] ?? {}).sort()).toEqual(['displayName', 'id']);
    }

    const added = await client.addBatch({
      projectId: 'p1',
      vaultVideoIds: ['vaultvid_a'],
      localPickTokens: [token]
    });
    expect(added.ok).toBe(true);
    expect(added.added).toBe(2);
    expect(added.invalid).toBe(0);

    const snapshot = await client.getSnapshot();
    const titles = snapshot.items.map((item) => item.title).sort();
    expect(titles).toEqual(['第一讲', '第二讲']);
    for (const item of snapshot.items) {
      expect(item.localPath).toBeNull();
      expect(item.projectId).toBe('p1');
    }
    expect(snapshot.projects[0]?.totalCount).toBe(2);

    const reused = await client.addBatch({ localPickTokens: [token] });
    expect(reused.ok).toBe(true);
    expect(reused.invalid).toBe(1);
    expect(reused.details[0]?.message).toContain('凭证');

    const invalidVault = await client.addBatch({ vaultVideoIds: ['vaultvid_missing'] });
    expect(invalidVault.ok).toBe(true);
    expect(invalidVault.invalid).toBe(1);
    expect(invalidVault.details[0]?.message).toContain('受管视频标识无效');

    const rawPath = await client.addBatch({
      text: 'test',
      localPath: '/Users/me/private.mp4'
    } as unknown as DeskBatchAddInput);
    expect(rawPath.ok).toBe(false);
    expect(rawPath.code).toBe('INVALID_INPUT');
    expect(rawPath.error).toContain('不接受');
    expect(rawPath.details).toEqual([]);

    const rawHash = await client.addBatch({
      text: 'test',
      completed: true
    } as unknown as DeskBatchAddInput);
    expect(rawHash.ok).toBe(false);
    expect(rawHash.error).toContain('不接受');
  });

  it('renders a non-layout-shifting notice for every batch outcome and disables missing-note direct open', () => {
    const result: DeskBatchAddResult = {
      ok: true,
      added: 1,
      skippedDistilled: 2,
      skippedDuplicate: 1,
      linkedExisting: 1,
      invalid: 1,
      needsVerification: 1,
      details: [
        {
          index: 0,
          outcome: 'added',
          kind: 'todo',
          title: '买书',
          label: null,
          reason: 'added',
          message: '已添加到案头清单'
        },
        {
          index: 1,
          outcome: 'skippedDistilled',
          kind: 'web_video',
          title: '已蒸馏视频',
          label: 'bilibili.com',
          itemId: 'dist',
          noteRelPath: 'notes/第一讲.md',
          noteMissing: false,
          noteConflict: false,
          reason: 'already_distilled',
          message: '该来源已蒸馏，不能重复录入'
        },
        {
          index: 2,
          outcome: 'skippedDistilled',
          kind: 'web_video',
          title: '笔记丢失视频',
          label: 'bilibili.com',
          itemId: 'miss',
          noteMissing: true,
          noteConflict: false,
          reason: 'distilled_note_missing',
          message: '已蒸馏 · 笔记待找回'
        },
        {
          index: 3,
          outcome: 'skippedDuplicate',
          kind: 'web_video',
          title: '重复视频',
          label: 'bilibili.com',
          itemId: 'dup',
          reason: 'duplicate_item',
          message: '该来源已在案头清单中'
        },
        {
          index: 4,
          outcome: 'linkedExisting',
          kind: 'web_video',
          title: '进行中视频',
          label: 'bilibili.com',
          itemId: 'linked',
          taskId: 'task_active',
          reason: 'linked_active_task',
          message: '已关联进行中的同源蒸馏任务'
        },
        {
          index: 5,
          outcome: 'needsVerification',
          kind: 'local_video',
          title: '本地视频',
          label: '本地视频',
          reason: 'bytes_mismatch',
          message: '检测到同摘要但字节数不一致的记录，请先核验'
        },
        {
          index: 6,
          outcome: 'invalid',
          kind: 'web_video',
          title: null,
          label: 'b23.tv',
          reason: 'short_link',
          message: '检测到短链接，无法在本地确认完整视频地址；请粘贴完整视频链接'
        }
      ]
    };
    const html = renderToStaticMarkup(
      createElement(DeskBatchNotice, {
        result,
        onClose: noop,
        onOpenNote: noop,
        onLocateItem: noop,
        onOpenTask: noop
      })
    );
    expect(html).toContain('data-testid="desk-batch-notice"');
    expect(html).toContain('data-ok="true"');
    expect(html).toContain('新增 1 项');
    expect(html).toContain('跳过已蒸馏 2 项');
    expect(html).toContain('跳过重复 1 项');
    expect(html).toContain('挂接已有进行中任务 1 项');
    expect(html).toContain('无效行 1 行');
    expect(html).toContain('待核验 1 项');
    expect(html).toContain('打开成品笔记');
    expect(html).toContain('定位原行');
    expect(html).toContain('查看任务');
    expect(html).toContain('已蒸馏 · 笔记待找回');
    expect(html).toContain('检测到短链接，无法在本地确认完整视频地址；请粘贴完整视频链接');

    const openNoteButtons = disabledButtonCount(html, 'open-note');
    expect(openNoteButtons.total).toBe(2);
    expect(openNoteButtons.disabled).toBe(1);
    expect(html).toContain('data-action="locate-item"');
    expect(html).toContain('data-action="open-task"');

    const failed = renderToStaticMarkup(
      createElement(DeskBatchNotice, {
        result: {
          ...result,
          ok: false,
          code: 'INVALID_INPUT',
          error: '批量录入不接受路径、哈希或完成态等客户端字段',
          added: 0,
          skippedDistilled: 0,
          skippedDuplicate: 0,
          linkedExisting: 0,
          invalid: 0,
          needsVerification: 0,
          details: []
        },
        onClose: noop
      })
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('批量录入不接受路径');
  });
});

describe('案头清单行、筛选与项目进度', () => {
  const projectA = makeProject({
    id: 'p1',
    name: '线性代数',
    color: 0,
    totalCount: 4,
    doneCount: 1
  });
  const projectB = makeProject({
    id: 'p2',
    name: '英语',
    color: 1,
    totalCount: 2,
    doneCount: 0,
    sortOrder: 1
  });
  const items = [
    makeItem({
      id: 'todo-open',
      kind: 'todo',
      title: '读第一章',
      status: 'todo_open',
      projectId: 'p1',
      projectName: '线性代数',
      projectColor: 0,
      dueDate: TODAY,
      createdAt: NOW,
      sortOrder: 0
    }),
    makeItem({
      id: 'todo-done',
      kind: 'todo',
      title: '整理错题',
      status: 'todo_done',
      createdAt: OLD_DAY,
      sortOrder: 1
    }),
    makeItem({
      id: 'video-waiting',
      kind: 'web_video',
      title: '等待蒸馏',
      status: 'video_waiting',
      projectId: 'p1',
      projectName: '线性代数',
      projectColor: 0,
      createdAt: OLD_DAY,
      sortOrder: 2
    }),
    makeItem({
      id: 'video-preparing',
      kind: 'local_video',
      title: '准备蒸馏',
      status: 'video_preparing',
      projectId: 'p2',
      projectName: '英语',
      projectColor: 1,
      createdAt: OLD_DAY,
      sortOrder: 3
    }),
    makeItem({
      id: 'video-distilled',
      kind: 'web_video',
      title: '已完成视频',
      status: 'video_distilled',
      noteRelPath: 'notes/done.md',
      distilledAt: OLD_DAY,
      createdAt: OLD_DAY,
      sortOrder: 4
    }),
    makeItem({
      id: 'video-missing',
      kind: 'web_video',
      title: '笔记丢失视频',
      status: 'video_distilled_note_missing',
      distilledAt: OLD_DAY,
      createdAt: OLD_DAY,
      sortOrder: 5
    }),
    makeItem({
      id: 'video-conflict',
      kind: 'web_video',
      title: '冲突视频',
      status: 'video_distilled_conflict',
      createdAt: OLD_DAY,
      sortOrder: 6
    }),
    makeItem({
      id: 'video-failed',
      kind: 'local_video',
      title: '失败视频',
      status: 'video_failed',
      createdAt: OLD_DAY,
      sortOrder: 7
    })
  ];
  const snapshot = makeSnapshot({ projects: [projectA, projectB], items });

  it('maps status to one primary action and clearly disables missing-note direct access', () => {
    expect(
      resolveItemPrimaryAction(makeItem({ id: 'a', kind: 'todo', title: 'a', status: 'todo_open' }))
    ).toEqual({
      kind: 'toggle',
      label: '完成',
      disabled: false,
      disabledReason: null
    });
    expect(
      resolveItemPrimaryAction(makeItem({ id: 'b', kind: 'todo', title: 'b', status: 'todo_done' }))
    ).toEqual({
      kind: 'toggle',
      label: '恢复',
      disabled: false,
      disabledReason: null
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'c', kind: 'web_video', title: 'c', status: 'video_waiting' })
      )
    ).toMatchObject({
      kind: 'distill',
      label: '一键蒸馏',
      disabled: false
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'd', kind: 'web_video', title: 'd', status: 'video_failed' })
      )
    ).toMatchObject({
      kind: 'distill',
      label: '重新蒸馏'
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'e', kind: 'web_video', title: 'e', status: 'video_ready_for_agent' })
      )
    ).toMatchObject({
      kind: 'open-source',
      label: '去学习'
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'f', kind: 'web_video', title: 'f', status: 'video_distilled' })
      )
    ).toMatchObject({
      kind: 'open-note',
      label: '看成品笔记',
      disabled: false
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'g', kind: 'web_video', title: 'g', status: 'video_distilled_note_missing' })
      )
    ).toMatchObject({
      kind: 'open-note',
      label: '看成品笔记',
      disabled: true,
      disabledReason: '已蒸馏 · 笔记待找回'
    });
    expect(
      resolveItemPrimaryAction(
        makeItem({ id: 'h', kind: 'web_video', title: 'h', status: 'video_distilled_conflict' })
      )
    ).toMatchObject({
      kind: 'open-note',
      disabled: true,
      disabledReason: '已蒸馏 · 笔记待核对'
    });

    const html = renderHome(snapshot, { initialFilter: 'all' });
    for (const label of ['待完成', '今日', '全部', '视频', '待办', '已完成']) {
      expect(html).toContain(label);
    }
    const waiting = chunkFor(html, 'data-item-id="video-waiting"', '<li class="sdh-item');
    expect(waiting).toContain('一键蒸馏');
    expect(waiting).toContain('待蒸馏');
    const preparing = chunkFor(html, 'data-item-id="video-preparing"', '<li class="sdh-item');
    expect(preparing).toContain('去学习');
    const distilled = chunkFor(html, 'data-item-id="video-distilled"', '<li class="sdh-item');
    expect(distilled).toContain('看成品笔记');
    expect(distilled).toMatch(/<button[^>]*>看成品笔记<\/button>/);
    expect(distilled).not.toMatch(/<button[^>]*disabled[^>]*>看成品笔记<\/button>/);
    const missing = chunkFor(html, 'data-item-id="video-missing"', '<li class="sdh-item');
    expect(missing).toContain('已蒸馏 · 笔记待找回');
    expect(missing).toMatch(/<button[^>]*disabled[^>]*>看成品笔记<\/button>/);
    const conflict = chunkFor(html, 'data-item-id="video-conflict"', '<li class="sdh-item');
    expect(conflict).toContain('已蒸馏 · 笔记待核对');
    expect(conflict).toMatch(/<button[^>]*disabled[^>]*>看成品笔记<\/button>/);
    const failed = chunkFor(html, 'data-item-id="video-failed"', '<li class="sdh-item');
    expect(failed).toContain('重新蒸馏');
    const todoOpen = chunkFor(html, 'data-item-id="todo-open"', '<li class="sdh-item');
    expect(todoOpen).toContain('role="checkbox"');
    expect(todoOpen).toContain('aria-checked="false"');
    expect(todoOpen).toContain('今日到期');

    const rowChunks = html.match(/<li class="sdh-item[\s\S]*?<\/li>/g) ?? [];
    expect(rowChunks).toHaveLength(items.length);
    for (const row of rowChunks) {
      const contentSlots = row.match(/data-sdh-slot="/g) ?? [];
      expect(contentSlots.length).toBeLessThanOrEqual(5);
      const primaryActions = row.match(/data-sdh-primary-action="/g) ?? [];
      expect(primaryActions).toHaveLength(1);
      expect(row).toContain('aria-label="更多操作：');
    }
    expect((html.match(/aria-label="更多操作：/g) ?? []).length).toBe(items.length);

    const source = readSource('src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx');
    expect(source).toContain('role="menu"');
    expect(source).toContain('编辑');
    expect(source).toContain('改项目');
    expect(source).toContain('移出清单');
  });

  it('filters by status and project while project progress keeps its full denominator', () => {
    const filterTodayItems = [
      makeItem({
        id: 'created-today',
        kind: 'todo',
        title: '今日新建',
        status: 'todo_open',
        createdAt: NOW,
        sortOrder: 0
      }),
      makeItem({
        id: 'overdue',
        kind: 'todo',
        title: '逾期未做',
        status: 'todo_open',
        dueDate: '2026-12-27',
        createdAt: OLD_DAY,
        sortOrder: 1
      }),
      makeItem({
        id: 'due-today',
        kind: 'web_video',
        title: '今日到期视频',
        status: 'video_waiting',
        dueDate: TODAY,
        createdAt: OLD_DAY,
        sortOrder: 2
      }),
      makeItem({
        id: 'old-done',
        kind: 'todo',
        title: '旧已完成',
        status: 'todo_done',
        dueDate: '2026-12-20',
        createdAt: OLD_DAY,
        sortOrder: 3
      }),
      makeItem({
        id: 'old-open',
        kind: 'web_video',
        title: '旧未完成视频',
        status: 'video_waiting',
        createdAt: OLD_DAY,
        sortOrder: 4
      })
    ];
    expect(
      filterDeskItems(filterTodayItems, { filter: 'today', projectId: null, today: TODAY }).map(
        (item) => item.id
      )
    ).toEqual(['created-today', 'overdue', 'due-today']);
    expect(
      filterDeskItems(filterTodayItems, { filter: 'open', projectId: null, today: TODAY }).map(
        (item) => item.id
      )
    ).toEqual(['created-today', 'overdue', 'due-today', 'old-open']);
    expect(
      filterDeskItems(filterTodayItems, { filter: 'done', projectId: null, today: TODAY }).map(
        (item) => item.id
      )
    ).toEqual(['old-done']);
    expect(
      filterDeskItems(filterTodayItems, { filter: 'video', projectId: null, today: TODAY }).map(
        (item) => item.id
      )
    ).toEqual(['due-today', 'old-open']);
    expect(
      filterDeskItems(filterTodayItems, { filter: 'todo', projectId: null, today: TODAY }).map(
        (item) => item.id
      )
    ).toEqual(['created-today', 'overdue', 'old-done']);

    const p1All = filterDeskItems(snapshot.items, {
      filter: 'all',
      projectId: 'p1',
      today: TODAY
    });
    expect(p1All.map((item) => item.id)).toEqual(['todo-open', 'video-waiting']);
    const p1Todo = filterDeskItems(snapshot.items, {
      filter: 'todo',
      projectId: 'p1',
      today: TODAY
    });
    expect(p1Todo.map((item) => item.id)).toEqual(['todo-open']);

    // Applying a filter never changes the project's full denominator/numerator.
    expect(snapshot.projects[0]).toMatchObject({ totalCount: 4, doneCount: 1 });
    expect(projectProgressPercent(snapshot.projects[0]!)).toBe(25);
    expect(projectProgressPercent({ doneCount: 4, totalCount: 7 })).toBe(57.1);
    expect(projectProgressPercent({ doneCount: 0, totalCount: 0 })).toBe(0);

    const html = renderHome(snapshot, { initialFilter: 'all', initialProjectId: 'p1' });
    expect(html).toContain('data-testid="desk-project-filter"');
    expect(html).toContain('线性代数');
    expect(html).toContain('aria-label="清除项目筛选"');
    const listHtml = chunkFor(html, 'data-testid="desk-item-list"', '</section>');
    expect(listHtml).toContain('读第一章');
    expect(listHtml).toContain('等待蒸馏');
    expect(listHtml).not.toContain('准备蒸馏');
    const p1Row = chunkFor(html, 'data-project-id="p1"', 'data-project-id="p2"');
    expect(p1Row).toContain('aria-pressed="true"');
    expect(p1Row).toContain('data-selected="true"');
    expect(html).toContain('data-testid="desk-filters"');
  });

  it('shows <=4 projects first, expands on demand, and marks empty projects 暂无条目', () => {
    const projects = Array.from({ length: 6 }, (_, index) =>
      makeProject({
        id: `p${index + 1}`,
        name: `项目 ${index + 1}`,
        totalCount: index === 0 ? 0 : index === 1 ? 7 : 2,
        doneCount: index === 0 ? 0 : index === 1 ? 4 : 1,
        sortOrder: index
      })
    );
    const collapsed = renderHome(makeSnapshot({ projects }));
    expect((collapsed.match(/data-project-id="/g) ?? []).length).toBe(4);
    expect(collapsed).toContain('展开其余 2 个项目');
    expect(collapsed).not.toContain('data-project-id="p5"');
    expect(collapsed).not.toContain('data-project-id="p6"');
    expect(collapsed).not.toContain('收起项目');

    const expanded = renderHome(makeSnapshot({ projects }), {
      initialProjectsExpanded: true
    });
    expect((expanded.match(/data-project-id="/g) ?? []).length).toBe(6);
    expect(expanded).toContain('收起项目');
    expect(expanded).toContain('data-project-id="p6"');

    const emptyProject = chunkFor(expanded, 'data-project-id="p1"', 'data-project-id="p2"');
    expect(emptyProject).toContain('暂无条目');
    expect(emptyProject).not.toContain('0/0');
    expect(emptyProject).toContain('data-progress="0"');
    expect(emptyProject).toContain('data-sdh-progress-mode="simple"');

    const filledProject = chunkFor(expanded, 'data-project-id="p2"', 'data-project-id="p3"');
    expect(filledProject).toContain('4/7');
    expect(filledProject).toContain('data-progress="57.1"');
    expect(filledProject).toContain('width:57.1%');
    expect(filledProject).not.toContain('sdh-progress-range');
  });

  it('uses one shared date scale for range bands and fills completion independently', () => {
    const rawProjects = [
      makeProject({
        id: 'range-a',
        name: '有日期 A',
        totalCount: 7,
        doneCount: 4,
        startDate: '2026-12-01',
        targetDate: '2027-01-15'
      }),
      makeProject({
        id: 'range-b',
        name: '有日期 B',
        totalCount: 2,
        doneCount: 1,
        startDate: '2026-12-15',
        targetDate: '2027-02-28',
        sortOrder: 1
      }),
      makeProject({
        id: 'no-dates',
        name: '无日期',
        totalCount: 1,
        doneCount: 1,
        sortOrder: 2
      })
    ];
    const scale = projectTimelineScale(rawProjects);
    expect(scale).toMatchObject({
      startDate: '2026-12-01',
      endDate: '2027-02-28'
    });
    expect(projectDateRangePercent(rawProjects[0]!, scale)).toEqual({ left: 0, width: 50.56 });
    expect(projectDateRangePercent(rawProjects[1]!, scale)).toEqual({
      left: 15.73,
      width: 84.27
    });
    expect(projectDateRangePercent(rawProjects[2]!, scale)).toBeNull();
    expect(projectTimelineScale([rawProjects[2]!])).toBeNull();
    expect(formatProjectDateRange(rawProjects[0]!)).toBe('2026-12-01 至 2027-01-15');
    expect(formatProjectDateRange(rawProjects[2]!)).toBeNull();

    const html = renderHome(makeSnapshot({ projects: rawProjects }));
    expect(html).toContain('data-testid="desk-project-scale"');
    expect(html).toContain('2026-12-01');
    expect(html).toContain('2027-02-28');
    expect(html).not.toMatch(/[→←↑↓↔]/);

    const rangeA = chunkFor(html, 'data-project-id="range-a"', 'data-project-id="range-b"');
    expect(rangeA).toContain('2026-12-01 至 2027-01-15');
    expect(rangeA).toContain('data-sdh-progress-mode="calendar"');
    expect(rangeA).toContain('data-range-left="0"');
    expect(rangeA).toContain('data-range-width="50.56"');
    expect(rangeA).toContain('data-progress="57.1"');
    expect(rangeA).toContain('class="sdh-progress-range"');
    expect(rangeA).toContain('width:50.56%');
    expect(rangeA).toContain('width:57.1%');

    const rangeB = chunkFor(html, 'data-project-id="range-b"', 'data-project-id="no-dates"');
    expect(rangeB).toContain('data-range-left="15.73"');
    expect(rangeB).toContain('data-range-width="84.27"');
    expect(rangeB).toContain('data-progress="50"');

    const noDates = chunkFor(html, 'data-project-id="no-dates"', '</ul>');
    expect(noDates).toContain('data-sdh-progress-mode="simple"');
    expect(noDates).not.toContain('sdh-progress-range');
    expect(noDates).not.toContain(' 至 ');
    expect(noDates).toContain('data-progress="100"');
  });

  it('keeps project create/edit/archive inside fixed floating dialogs', () => {
    const css = readSource('src/renderer/src/modules/desk-home/desk-home.css');
    expect(css).toMatch(/\.sdh-modal-veil\s*\{[^}]*position:\s*fixed;/);
    expect(css).toMatch(/\.sdh-notice\s*\{[^}]*position:\s*fixed;/);

    const project = makeProject({
      id: 'p1',
      name: '线性代数',
      color: 2,
      startDate: '2026-12-01',
      targetDate: '2027-01-15'
    });
    const createHtml = renderToStaticMarkup(
      createElement(ProjectDialog, {
        mode: 'create',
        defaultColor: 0,
        onClose: noop,
        onSave: async () => null
      })
    );
    expect(createHtml).toContain('role="dialog"');
    expect(createHtml).toContain('aria-modal="true"');
    expect(createHtml).toContain('新建项目');
    expect(createHtml).toContain('项目名称');
    expect(createHtml).toContain('开始日期');
    expect(createHtml).toContain('目标日期');
    expect(createHtml).toContain('创建项目');
    expect((createHtml.match(/aria-label="色调：/g) ?? []).length).toBe(PROJECT_COLORS.length);
    expect(PROJECT_COLORS).toHaveLength(5);

    const editHtml = renderToStaticMarkup(
      createElement(ProjectDialog, {
        mode: 'edit',
        project,
        defaultColor: 0,
        onClose: noop,
        onSave: async () => null
      })
    );
    expect(editHtml).toContain('编辑项目');
    expect(editHtml).toContain('保存修改');
    expect(editHtml).toContain('线性代数');

    const archiveHtml = renderToStaticMarkup(
      createElement(ProjectDialog, {
        mode: 'archive',
        project,
        defaultColor: 0,
        onClose: noop,
        onArchive: async () => null
      })
    );
    expect(archiveHtml).toContain('归档项目');
    expect(archiveHtml).toContain('确认归档');
    expect(archiveHtml).toContain('不再出现在项目进度中');

    const item = makeItem({
      id: 'i1',
      kind: 'todo',
      title: '读第一章',
      status: 'todo_open'
    });
    const itemHtml = renderToStaticMarkup(
      createElement(ItemEditDialog, {
        item,
        projects: [project],
        onClose: noop,
        onSave: async () => null
      })
    );
    expect(itemHtml).toContain('编辑条目');
    expect(itemHtml).toContain('标题');
    expect(itemHtml).toContain('归属项目');
    expect(itemHtml).toContain('未归类');
    expect(itemHtml).toContain('线性代数');
  });
});

describe('DeskHomeClient 桥接与内存客户端', () => {
  const snapshot = makeSnapshot();

  it('adapts window.studyDesk.desk and window.studydesk.desk with named methods or invoke', async () => {
    const calls: string[] = [];
    const bridge: DeskWindowBridge = {
      snapshot: async () => {
        calls.push('snapshot');
        return snapshot;
      },
      hideItem: async (itemId) => {
        calls.push(`hide:${itemId}`);
        return { ok: true, itemId };
      },
      addBatch: async (input) => {
        calls.push(`add:${JSON.stringify(input)}`);
        return {
          ok: true,
          added: 1,
          skippedDistilled: 0,
          skippedDuplicate: 0,
          linkedExisting: 0,
          invalid: 0,
          needsVerification: 0,
          details: []
        };
      }
    };
    const fakeWindow = { studyDesk: { desk: bridge } } as unknown as Window;
    const client = resolveWindowDeskHomeClient(fakeWindow);
    expect(client).not.toBeNull();
    expect(await client?.getSnapshot()).toBe(snapshot);
    expect(await client?.hideItem('item_1')).toEqual({ ok: true, itemId: 'item_1' });
    expect(await client?.addBatch({ text: 'x', localPickTokens: ['deskpick_one'] })).toMatchObject({
      ok: true,
      added: 1
    });
    expect(calls).toEqual([
      'snapshot',
      'hide:item_1',
      'add:{"text":"x","localPickTokens":["deskpick_one"]}'
    ]);

    const legacyWindow = { studydesk: { desk: bridge } } as unknown as Window;
    expect(resolveWindowDeskHomeClient(legacyWindow)).not.toBeNull();
    expect(resolveWindowDeskHomeClient(null)).toBeNull();

    const invocations: { channel: string; args: unknown[] }[] = [];
    const invokeWindow = {
      studyDesk: {
        desk: {
          invoke: async (channel: string, ...args: unknown[]) => {
            invocations.push({ channel, args });
            if (channel === 'desk:snapshot') return snapshot;
            if (channel === 'desk:open-note') return { ok: true, itemId: 'item_note' };
            return { ok: true };
          }
        }
      }
    } as unknown as Window;
    const invokeClient = resolveWindowDeskHomeClient(invokeWindow);
    expect(await invokeClient?.getSnapshot()).toBe(snapshot);
    expect(await invokeClient?.openNote('item_note')).toEqual({
      ok: true,
      itemId: 'item_note'
    });
    expect(invocations).toEqual([
      { channel: 'desk:snapshot', args: [] },
      { channel: 'desk:open-note', args: ['item_note'] }
    ]);
  });

  it('normalizes bridge failures without throwing for mutations and keeps details empty', async () => {
    const client = createDeskHomeClientFromBridge({
      addBatch: () => {
        throw new Error('本地整理服务未启动');
      },
      pickLocal: () => {
        throw new Error('文件选择器不可用');
      },
      snapshot: () => {
        throw new Error('快照不可用');
      }
    });
    const batch = await client.addBatch({ text: 'hello' });
    expect(batch).toMatchObject({
      ok: false,
      code: 'INTERNAL_ERROR',
      error: '本地整理服务未启动',
      added: 0,
      skippedDuplicate: 0,
      details: []
    });
    expect(await client.pickLocal()).toMatchObject({
      ok: false,
      canceled: false,
      code: 'INTERNAL_ERROR',
      error: '文件选择器不可用'
    });
    await expect(client.getSnapshot()).rejects.toThrow('快照不可用');
  });

  it('updates todos, hides items, restores hidden sources, archives projects and computes progress', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [
        {
          id: 'p1',
          name: '线性代数',
          color: 2,
          startDate: '2026-12-01',
          targetDate: '2027-01-15'
        }
      ],
      items: [
        { id: 't1', kind: 'todo', title: '读第一章', projectId: 'p1', dueDate: TODAY },
        {
          id: 'v1',
          kind: 'web_video',
          title: '视频一',
          projectId: 'p1',
          status: 'video_waiting',
          sourceKey: 'web:url:https://example.com/v1',
          sourceUrl: 'https://example.com/v1'
        },
        {
          id: 'v2',
          kind: 'web_video',
          title: '视频二',
          projectId: 'p1',
          status: 'video_distilled',
          sourceKey: 'web:url:https://example.com/v2',
          noteRelPath: 'notes/v2.md'
        },
        {
          id: 'hidden1',
          kind: 'web_video',
          title: '隐藏视频',
          projectId: 'p1',
          status: 'video_waiting',
          sourceKey: 'web:url:https://example.com/hidden',
          sourceUrl: 'https://example.com/hidden',
          hidden: true
        }
      ]
    });

    const initial = await client.getSnapshot();
    expect(initial.projects[0]).toMatchObject({ totalCount: 3, doneCount: 1 });
    expect(initial.items.map((item) => item.id).sort()).toEqual(['t1', 'v1', 'v2']);

    const updated = await client.updateItem({ id: 't1', todoDone: true });
    expect(updated).toMatchObject({ ok: true });
    if (updated.ok) {
      expect(updated.item).toMatchObject({
        status: 'todo_done',
        completed: true,
        projectName: '线性代数',
        projectColor: 2
      });
    }
    const afterDone = await client.getSnapshot();
    expect(afterDone.projects[0]).toMatchObject({ totalCount: 3, doneCount: 2 });
    expect(afterDone.counts.openTodos).toBe(0);

    const hidden = await client.hideItem('t1');
    expect(hidden).toEqual({ ok: true, itemId: 't1' });
    const afterHide = await client.getSnapshot();
    expect(afterHide.items.some((item) => item.id === 't1')).toBe(false);
    expect(afterHide.projects[0]).toMatchObject({ totalCount: 2, doneCount: 1 });

    const restored = await client.addBatch({
      text: 'https://example.com/hidden?utm_source=x',
      projectId: 'p1'
    });
    expect(restored.ok).toBe(true);
    expect(restored.added).toBe(0);
    expect(restored.skippedDuplicate).toBe(1);
    expect(restored.details[0]).toMatchObject({
      outcome: 'skippedDuplicate',
      itemId: 'hidden1',
      reason: 'restored_hidden_item'
    });
    const afterRestore = await client.getSnapshot();
    expect(afterRestore.items.some((item) => item.id === 'hidden1')).toBe(true);
    expect(afterRestore.projects[0]).toMatchObject({ totalCount: 3, doneCount: 1 });

    const invalidProject = await client.saveProject({
      name: '错误日期',
      startDate: '2027-02-01',
      targetDate: '2027-01-01'
    });
    expect(invalidProject).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED'
    });
    const created = await client.saveProject({
      name: '英语',
      color: 4,
      startDate: '2026-12-10',
      targetDate: '2027-03-01'
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.project).toMatchObject({ name: '英语', color: 4 });
      const edited = await client.saveProject({ id: created.project.id, name: '英语二' });
      expect(edited).toMatchObject({ ok: true, project: { name: '英语二', color: 4 } });
    }
    expect(await client.saveProject({ name: '   ' })).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    });

    const archived = await client.archiveProject('p1');
    expect(archived).toMatchObject({ ok: true, project: { id: 'p1' } });
    const afterArchive = await client.getSnapshot();
    expect(afterArchive.projects.map((project) => project.id)).not.toContain('p1');
    expect(afterArchive.archivedProjects.map((project) => project.id)).toContain('p1');
    expect(afterArchive.items.every((item) => item.projectArchived)).toBe(true);
    expect(await client.updateItem({ id: 'v1', projectId: 'p1' })).toMatchObject({
      ok: false,
      code: 'PROJECT_ARCHIVED'
    });
  });

  it('starts distill once, reuses active tasks, blocks distilled items and gates note opening', async () => {
    const client = createInMemoryDeskHomeClient({
      items: [
        {
          id: 'waiting',
          kind: 'web_video',
          title: '等待',
          status: 'video_waiting',
          sourceKey: 'web:url:https://example.com/wait'
        },
        {
          id: 'done',
          kind: 'web_video',
          title: '成品',
          status: 'video_distilled',
          sourceKey: 'web:url:https://example.com/done',
          noteRelPath: 'notes/done.md'
        },
        {
          id: 'missing',
          kind: 'web_video',
          title: '丢笔记',
          status: 'video_distilled_note_missing',
          sourceKey: 'web:url:https://example.com/missing'
        },
        {
          id: 'conflict',
          kind: 'web_video',
          title: '冲突',
          status: 'video_distilled_conflict',
          sourceKey: 'web:url:https://example.com/conflict'
        },
        { id: 'todo', kind: 'todo', title: '待办' }
      ]
    });

    const started = await client.startDistill('waiting');
    expect(started.ok).toBe(true);
    expect(typeof started.taskId).toBe('string');
    const taskId = started.taskId ?? '';
    const again = await client.startDistill('waiting');
    expect(again).toMatchObject({ ok: true, taskId, reused: true });
    const snapshot = await client.getSnapshot();
    const waiting = snapshot.items.find((item) => item.id === 'waiting');
    expect(waiting).toMatchObject({
      taskId,
      status: 'video_queued',
      linkedTaskStatus: 'queued'
    });
    expect(client.inspect().startedDistill).toEqual(['waiting']);

    expect(await client.startDistill('todo')).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED'
    });
    expect(await client.updateItem({ id: 'waiting', todoDone: true })).toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED'
    });

    expect(await client.startDistill('done')).toMatchObject({
      ok: false,
      code: 'ALREADY_DISTILLED',
      noteRelPath: 'notes/done.md',
      noteMissing: false
    });
    expect(await client.openNote('done')).toEqual({ ok: true, itemId: 'done' });
    expect(await client.openSource('done')).toEqual({ ok: true, itemId: 'done' });
    expect(client.inspect().openedNotes).toEqual(['done']);
    expect(client.inspect().openedSources).toEqual(['done']);

    expect(await client.openNote('missing')).toMatchObject({
      ok: false,
      code: 'NOTE_MISSING',
      error: '已蒸馏 · 笔记待找回'
    });
    expect(await client.startDistill('missing')).toMatchObject({
      ok: false,
      code: 'ALREADY_DISTILLED',
      noteMissing: true
    });
    expect(await client.openNote('conflict')).toMatchObject({
      ok: false,
      code: 'NOTE_CONFLICT'
    });
    expect(await client.openNote('waiting')).toMatchObject({
      ok: false,
      code: 'NO_NOTE'
    });
  });
});
