import fs from 'node:fs';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { NoteSummary } from '../../src/entities/notes/notesVault';
import {
  buildSeekTarget,
  countNoteCharacters,
  deskNoteSummary,
  imageAnchorSnapshot,
  lessonKeyForNotes,
  libraryNotesForPicker,
  matchVerifiedDeskNote,
  noteDisplayTitle,
  resolveDefaultNotesTab,
  resolveVaultNoteImageSrc,
  scoreDistilledNotes
} from '../../src/renderer/src/features/studyDesk/distilledNoteMatching';
import type { StudyDeskItem, StudyDeskSnapshot } from '../../src/shared/studyDeskHomeContract';
import {
  chooseInitialDistilledRelPath,
  createNotesTabDefaultState,
  LibraryPicker,
  markNotesTabManual,
  markNotesTabSettled,
  resolveNotesDotVisible,
  resolveSettledNotesTab
} from '../../src/renderer/src/ui/DistilledNoteReaderPane';
import { renderPaperMarkdown } from '../../src/renderer/src/ui/MarkdownRenderer';

const read = (file: string): string => fs.readFileSync(file, 'utf8');
const notesPanelSource = read('src/renderer/src/ui/NotesPanel.tsx');
const readerSource = read('src/renderer/src/ui/DistilledNoteReaderPane.tsx');
const readerCss = read('src/renderer/src/styles/distilled-reader.css');

function note(overrides: Partial<NoteSummary>): NoteSummary {
  return {
    relPath: 'notes/数据结构/二叉树/第1讲.md',
    kind: 'other',
    subject: '数据结构',
    course: '二叉树',
    lesson: '第1讲',
    title: '二叉树第1讲',
    bytes: 100,
    updatedAt: '2026-12-30T10:00:00.000Z',
    ...overrides
  };
}

function deskItem(overrides: Partial<StudyDeskItem>): StudyDeskItem {
  return {
    id: 'item-1',
    kind: 'web_video',
    title: '第1讲 · 中序遍历',
    projectId: null,
    projectName: null,
    projectColor: null,
    projectArchived: false,
    sourceKey: 'web:bvid:BV1xx411c7mD:p=1',
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
    localPath: null,
    vaultRelPath: null,
    relativeDir: null,
    sha256: null,
    bytes: null,
    taskId: 'task-1',
    packId: 'pack-1',
    noteRelPath: 'notes/数据结构/二叉树/第1讲.md',
    distilledAt: '2026-12-30T10:00:00.000Z',
    todoDoneAt: null,
    dueDate: null,
    sortOrder: 0,
    hidden: false,
    claimId: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    status: 'video_distilled',
    linkedTaskStatus: 'distilled',
    linkedTaskError: null,
    completed: true,
    noteMissing: false,
    noteConflict: false,
    ...overrides
  };
}

function snapshot(items: StudyDeskItem[]): StudyDeskSnapshot {
  return {
    generatedAt: '2026-12-30T10:00:00.000Z',
    projects: [],
    archivedProjects: [],
    items,
    counts: {
      visibleItems: items.length,
      openTodos: 0,
      confirmedVideos: items.length,
      missingNotes: 0,
      noteConflicts: 0,
      unprojected: items.length
    },
    warnings: []
  };
}

describe('workbench distilled tab (312)', () => {
  it('renders the slim three-tab top row with exactly three fixed 28px icon actions', () => {
    expect(notesPanelSource).toContain('aria-label="伴看"');
    expect(notesPanelSource).toContain('aria-label="成品"');
    expect(notesPanelSource).toContain('aria-label="摘录"');
    expect(notesPanelSource).not.toContain('伴看笔记</button>');
    expect(notesPanelSource).not.toContain('note-count');
    expect(notesPanelSource).not.toContain('<kbd>S</kbd>');
    expect(notesPanelSource).not.toContain('<kbd>A</kbd>');

    const topStart = notesPanelSource.indexOf('<div className="panel-toolbar notes-topbar">');
    const topEnd = notesPanelSource.indexOf('data-testid="notes-companion-subbar"', topStart);
    const topbar = notesPanelSource.slice(topStart, topEnd > 0 ? topEnd : undefined);
    expect(topbar).toContain('自由框选插帧 (');
    expect(topbar).toContain('title="语音转写 (A)"');
    expect(topbar).toContain('title="更多"');
    expect(topbar.match(/notes-icon-action/g)?.length).toBe(3);

    expect(readerCss).toMatch(/\.notes-icon-action\s*\{[^}]*width: 28px/s);
    expect(readerCss).toMatch(/\.notes-icon-action\s*\{[^}]*height: 28px/s);
    expect(readerCss).toMatch(/\.notes-tabs \.seg-btn\s*\{[^}]*height: 24px/s);
    expect(readerCss).toMatch(/\.notes-tabs \.seg-btn\s*\{[^}]*min-width: 0/s);
    expect(readerCss).not.toMatch(
      /\.notes-tabs \.seg-btn\s*\{[^}]*min-width:\s*(?:8[0-9]|[1-9][0-9]{2})px/s
    );
  });

  it('keeps cross-page actions out of each page secondary row', () => {
    const companionStart = notesPanelSource.indexOf('data-testid="notes-companion-subbar"');
    const companionEnd = notesPanelSource.indexOf("viewMode === 'distilled'", companionStart);
    const companion = notesPanelSource.slice(companionStart, companionEnd);
    expect(companion).toContain('data-testid="btn-capture-frame"');
    expect(companion).toContain('data-testid="btn-insert-image"');
    expect(companion).toContain('data-testid="btn-insert-timestamp"');
    expect(companion).toContain('data-testid="btn-toggle-md-source"');
    expect(companion.indexOf('data-testid="btn-capture-frame"')).toBeLessThan(
      companion.indexOf('data-testid="btn-insert-image"')
    );
    expect(companion).not.toContain('btn-promote-quick');
    expect(companion).not.toContain('btn-save-md-vault');

    const excerptsStart = notesPanelSource.indexOf('data-testid="notes-excerpts-subbar"');
    const excerptsEnd = notesPanelSource.indexOf("viewMode === 'notes'", excerptsStart);
    const excerpts = notesPanelSource.slice(excerptsStart, excerptsEnd);
    expect(excerpts).not.toContain('btn-insert-timestamp');
    expect(excerpts).not.toContain('btn-toggle-md-source');
    expect(excerpts).not.toContain('btn-save-md-vault');

    const distilledStart = notesPanelSource.indexOf('<DistilledNoteReaderPane');
    const distilledEnd = notesPanelSource.indexOf("viewMode === 'cards'", distilledStart);
    const distilled = notesPanelSource.slice(distilledStart, distilledEnd);
    expect(distilled).toContain('onSeek={onSeek}');
    expect(distilled).not.toContain('btn-insert-timestamp');
    expect(distilled).not.toContain('btn-toggle-md-source');

    const readerActions = readerSource.slice(
      readerSource.indexOf('className="distilled-reader-actions"'),
      readerSource.indexOf('data-testid="distilled-note-scroll"')
    );
    expect(readerActions).toContain('data-testid="distilled-note-refresh"');
    expect(readerActions).toContain('data-testid="distilled-open-library"');
    expect(readerActions).not.toContain('Obsidian');

    const menuStart = notesPanelSource.indexOf('data-testid="notes-more-menu"');
    const menuEnd = notesPanelSource.indexOf('</div>', menuStart);
    const menu = notesPanelSource.slice(menuStart, menuEnd);
    const companionMenu = menu.slice(
      menu.indexOf("{viewMode === 'notes' ?"),
      menu.indexOf("{viewMode === 'notes' ?") + 2000
    );
    expect(companionMenu).toContain('存入 Vault');
    expect(companionMenu).toContain('素材整理');
    expect(companionMenu).not.toContain('在 Obsidian 打开');
    expect(menu).toContain("viewMode === 'distilled'");
    expect(menu).toContain('在 Obsidian 打开');
  });

  it('matches Bilibili parts exactly and exposes verified task/pack bindings', () => {
    const base = deskItem({});
    const part2 = deskItem({
      id: 'item-2',
      sourceKey: 'web:bvid:BV1xx411c7mD:p=2',
      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      noteRelPath: 'notes/数据结构/二叉树/第2讲.md',
      taskId: 'task-2',
      packId: 'pack-2'
    });
    const snap = snapshot([base, part2]);
    expect(lessonKeyForNotes(base.sourceUrl ?? '')).not.toBe(
      lessonKeyForNotes(part2.sourceUrl ?? '')
    );
    const first = matchVerifiedDeskNote(snap, base.sourceUrl ?? '');
    expect(first?.relPath).toBe('notes/数据结构/二叉树/第1讲.md');
    expect(first?.taskId).toBe('task-1');
    expect(first?.packId).toBe('pack-1');
    const second = matchVerifiedDeskNote(snap, part2.sourceUrl ?? '');
    expect(second?.relPath).toBe('notes/数据结构/二叉树/第2讲.md');
    expect(matchVerifiedDeskNote(snap, 'https://www.bilibili.com/video/BV1xx411c7mD?p=3')).toBe(
      null
    );
  });

  it('scores the exact desk-verified note first and falls back only on exact lesson labels', () => {
    const verifiedNote = note({ relPath: 'notes/数据结构/二叉树/第1讲.md' });
    const otherNote = note({
      relPath: 'notes/数据结构/二叉树/第2讲.md',
      lesson: '第2讲',
      title: '第2讲',
      updatedAt: '2026-12-30T11:00:00.000Z'
    });
    const match = scoreDistilledNotes(
      [otherNote, verifiedNote],
      {
        currentCourseUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
        courseTitle: '二叉树',
        lessonLabel: '第1讲'
      },
      {
        relPath: verifiedNote.relPath,
        taskId: 'task-1',
        packId: 'pack-1'
      }
    );
    expect(match.preferredRelPath).toBe(verifiedNote.relPath);
    expect(match.candidates[0]?.verified).toBe(true);
    expect(match.matchedFromDesk).toBe(true);

    const fallback = scoreDistilledNotes(
      [otherNote, verifiedNote],
      {
        currentCourseUrl: 'https://example.com/course?lesson=1',
        courseTitle: '二叉树',
        lessonLabel: '第1讲'
      },
      null
    );
    expect(fallback.preferredRelPath).toBe(verifiedNote.relPath);
    expect(fallback.candidates.every((entry) => !entry.verified)).toBe(true);
  });

  it('defaults to 成品 only when a match exists and respects a manual per-lesson choice', () => {
    expect(resolveDefaultNotesTab(true, null)).toBe('distilled');
    expect(resolveDefaultNotesTab(false, null)).toBe('notes');
    expect(resolveDefaultNotesTab(true, 'notes')).toBe('notes');
    expect(resolveDefaultNotesTab(false, 'distilled')).toBe('distilled');
    expect(resolveDefaultNotesTab(true, 'cards')).toBe('cards');
  });

  it('never shows the green dot while the current lesson is still loading', () => {
    expect(resolveNotesDotVisible({ settled: false, hasCandidates: true, hasDeskNote: true })).toBe(
      false
    );
    expect(
      resolveNotesDotVisible({ settled: true, hasCandidates: false, hasDeskNote: false })
    ).toBe(false);
    expect(resolveNotesDotVisible({ settled: true, hasCandidates: true, hasDeskNote: false })).toBe(
      true
    );
    expect(resolveNotesDotVisible({ settled: true, hasCandidates: false, hasDeskNote: true })).toBe(
      true
    );
  });

  it('applies the auto default once per lesson and never overrides a manual choice', () => {
    const state = createNotesTabDefaultState();
    markNotesTabSettled(state, 'lesson-a');
    expect(resolveSettledNotesTab(state, 'lesson-a', true)).toBe('distilled');
    // Same lesson settled again without a manual click must not jump again.
    expect(resolveSettledNotesTab(state, 'lesson-a', true)).toBeNull();
    markNotesTabManual(state, 'lesson-a', 'notes');
    expect(resolveSettledNotesTab(state, 'lesson-a', true)).toBeNull();
    // A fresh lesson without a finished note keeps the companion tab.
    markNotesTabSettled(state, 'lesson-b');
    expect(resolveSettledNotesTab(state, 'lesson-b', false)).toBe('notes');
  });

  it('seeks on mm:ss / t=mm:ss anchors and timestamped images in finished notes', () => {
    const seeks: number[] = [];
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        renderPaperMarkdown(
          [
            '# 第1讲',
            '',
            '先看 [0:42] 处的推导，再看 [t=1:05] 的图示。',
            '',
            '![2:10 附图](assets/step.png)',
            '',
            '![没有时间戳的附图](assets/plain.png)'
          ].join('\n'),
          {
            stripYamlFrontmatter: true,
            currentCourseUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1',
            onSeek: (target) => seeks.push(target.seconds),
            resolveImageSrc: (raw) => resolveVaultNoteImageSrc('notes/数据结构/二叉树', raw),
            onPreviewImage: () => undefined
          }
        ) as ReactElement[]
      )
    );
    expect(html).toContain('data-anchor-seconds="42"');
    expect(html).toContain('data-anchor-seconds="65"');
    expect(html).toContain('data-anchor-seconds="130"');
    expect(html).toContain('md-inline-figure-preview');
    expect(seeks.length).toBe(0);

    const target = buildSeekTarget(65, 'https://www.bilibili.com/video/BV1xx411c7mD?p=1');
    expect(target).toEqual({
      seconds: 65,
      courseUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=1'
    });
    expect(imageAnchorSnapshot('t=1:05')).toBe(65);
    expect(imageAnchorSnapshot('没有时间戳')).toBeNull();
    expect(readerSource).toContain('onSeek: (target) => seekViaRenderer(target)');
  });

  it('shows a restrained empty state and can adopt a library note for comparison', () => {
    const pickerNotes = [
      note({ relPath: 'notes/数据结构/图/第3讲.md', lesson: '第3讲', title: '图第3讲' }),
      note({ relPath: 'notes/操作系统/进程/第1讲.md', course: '进程', lesson: '第1讲' })
    ];
    const picked: string[] = [];
    const html = renderToStaticMarkup(
      createElement(LibraryPicker, {
        notes: pickerNotes,
        courseTitle: '二叉树',
        lessonLabel: '第1讲',
        onPick: (entry: NoteSummary) => picked.push(entry.relPath),
        onClose: () => undefined
      })
    );
    expect(html).toContain('从笔记库选择一篇');
    expect(html).toContain('data-testid="distilled-library-picker"');
    expect(html).toContain('第3讲');
    expect(html).toContain('课程');
    expect(libraryNotesForPicker(pickerNotes)[0]?.lesson).toBe('第1讲');
    expect(readerSource).toContain('尚无本课成品笔记');
    expect(readerSource).toContain('distilled-pick-library');
    expect(readerSource).toContain('data-testid="distilled-note-refresh"');
    expect(readerSource).toContain('onRefreshMatch');
  });

  it('keeps the distilled refresh and read paths read-only (no Vault write queue)', () => {
    expect(readerSource).toMatch(/onLoadNoteRef\s*\.\s*current\s*\(chosenRelPath\)/);
    expect(readerSource).not.toContain('saveDocument');
    expect(readerSource).not.toContain('writeNote');
    expect(readerSource).not.toContain('lessonNoteSaveQueue');
    expect(notesPanelSource).not.toMatch(/VaultNotesModule|vault\/\*|flashcards/);
  });

  it('passes desk-verified note metadata through synthetic summaries', () => {
    const summary = deskNoteSummary({
      relPath: 'notes/数据结构/二叉树/第1讲.md',
      title: '二叉树第1讲',
      courseTitle: '二叉树',
      lessonLabel: '第1讲',
      updatedAt: '2026-12-30T10:00:00.000Z'
    });
    expect(summary.course).toBe('二叉树');
    expect(summary.lesson).toBe('第1讲');
    expect(noteDisplayTitle(summary)).toBe('二叉树第1讲');
  });

  it('counts note text without frontmatter or image payloads', () => {
    const markdown = [
      '---',
      'studydesk: note',
      'title: ignored',
      '---',
      '',
      '# 标题',
      '',
      '正文一句。',
      '',
      '![0:24 图](data:image/png;base64,' + 'A'.repeat(20_000) + ')'
    ].join('\n');
    const count = countNoteCharacters(markdown);
    expect(count).toBeGreaterThan(4);
    expect(count).toBeLessThan(40);
  });

  it('keeps a stable selection helper for manual multi-note switching', () => {
    const a = {
      relPath: 'notes/a.md',
      title: 'A',
      course: '',
      lesson: '',
      updatedAt: '',
      taskId: null,
      packId: null,
      verified: true
    };
    const b = { ...a, relPath: 'notes/b.md', title: 'B', verified: false };
    expect(
      chooseInitialDistilledRelPath({
        candidates: [a, b],
        selected: b.relPath,
        lessonKey: 'lesson',
        lastAutoOpened: null
      })
    ).toBe(b.relPath);
    // A manually adopted library note need not be in the auto-match list.
    expect(
      chooseInitialDistilledRelPath({
        candidates: [a],
        selected: 'notes/library-other.md',
        lessonKey: 'lesson',
        lastAutoOpened: null
      })
    ).toBe('notes/library-other.md');
    expect(
      chooseInitialDistilledRelPath({
        candidates: [a, b],
        selected: null,
        lessonKey: 'lesson',
        lastAutoOpened: { lessonKey: 'lesson', relPath: b.relPath }
      })
    ).toBe(b.relPath);
  });
});
