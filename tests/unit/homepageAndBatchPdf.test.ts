import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HomeModule } from '../../src/renderer/src/modules/HomeModule';
import {
  classifyImportOutcome,
  dedupeImportBatch
} from '../../src/renderer/src/modules/PdfPptModule';
import { CORE_MODULES } from '../../src/shared/modules';
import type { AppState } from '../../src/shared/ipc';

const read = (file: string) => fs.readFileSync(file, 'utf8');

describe('quiet home and batch selection', () => {
  it('defaults to the home module and leaves the last course unloaded', () => {
    expect(CORE_MODULES[0]).toMatchObject({ id: 'home', detachable: false, available: true });
    const page = read('src/renderer/src/pages/WorkbenchPage.tsx');
    expect(page).toContain("standaloneModule ?? 'home'");
    expect(page).toContain("activeModule === 'workbench' || activeModule === 'video'");
    const main = read('src/main/main.ts');
    const startup = main.slice(
      main.indexOf('// Preserve the last address'),
      main.indexOf("win.webContents.once('did-finish-load'")
    );
    expect(startup).toContain('config.lastCourseUrl');
    expect(startup).not.toContain('navigateCourse(');
  });

  it('renders the 研习案头 shell with quiet continuation and respects hidden documents', () => {
    const state = {
      course: { url: '', title: '', lastCourseUrl: 'https://example.com/lesson' },
      notes: [{ title: '最近的笔记', relPath: 'note.md', updatedAt: '2026' }],
      tasks: [{ title: '待整理的课程', status: 'ready_for_agent', id: '1', updatedAt: '2026' }]
    } as unknown as AppState;
    const props = {
      state,
      hiddenModules: [] as const,
      plugins: [],
      onNavigate: () => {},
      onContinue: () => {},
      onOpenNote: () => {},
      onSearch: () => {},
      onOpenWeb: () => {},
      onOpenLocal: () => {}
    };
    const html = renderToStaticMarkup(createElement(HomeModule, props));
    for (const text of [
      '研习案头',
      '搜索',
      '继续学习',
      'example.com',
      '案头服务尚未就绪',
      '学习台',
      '蒸馏池',
      '笔记库',
      '文档',
      '练习'
    ])
      expect(html).toContain(text);
    for (const removed of [
      '1 篇笔记',
      '1 项待蒸馏',
      '继续观看',
      '打开网页视频',
      '提交本地视频',
      '打开 PDF / PPT',
      '最近的笔记',
      '待整理的课程',
      'home-metrics',
      '<video',
      'autoplay'
    ]) {
      expect(html).not.toContain(removed);
    }
    const hidden = renderToStaticMarkup(
      createElement(HomeModule, { ...props, hiddenModules: ['pdf'] })
    );
    expect(hidden).not.toContain('>文档<');
    expect(hidden).not.toContain('打开 PDF / PPT');
    const source = read('src/renderer/src/modules/HomeModule.tsx');
    expect(source).not.toContain('openCourse');
    expect(source).not.toContain('flashcards');
    expect(source).not.toContain('listDocuments');
  });

  it('exposes backwards-compatible multiple selections and sequential batch imports', () => {
    const main = read('src/main/main.ts');
    const video = main.slice(
      main.indexOf('IPC.TasksPickLocalVideo,'),
      main.indexOf('IPC.TasksSubmitLocalVideo,')
    );
    const pdf = main.slice(
      main.indexOf('registerPdfPptIpc(trustedIpc, pdfPlugin.service'),
      main.indexOf(
        'if (practicePlugin)',
        main.indexOf('registerPdfPptIpc(trustedIpc, pdfPlugin.service')
      )
    );
    for (const block of [video, pdf]) {
      expect(block).toContain("'multiSelections'");
      expect(block).toContain('result.filePaths[0]');
      expect(block).toContain('filePaths: result.canceled ? [] : result.filePaths');
    }
    const module = read('src/renderer/src/modules/PdfPptModule.tsx');
    expect(module).toContain('for (const [index, filePath] of paths.entries())');
    expect(module).toContain('await window.studydesk.pdf.importDocument({ filePath })');
    expect(module).toMatch(/Array\.from\(\s*files/);
    expect(module).toContain('getPathForFile');
    expect(module).toContain('setActiveDocId(first.id)');
    expect(module).toContain('跳过/失败');
  });

  it('dedupes only within the current import batch and re-imports existing library paths', () => {
    expect(dedupeImportBatch(['/docs/a.pdf', '/docs/b.pptx', '/docs/a.pdf'])).toEqual({
      paths: ['/docs/a.pdf', '/docs/b.pptx'],
      duplicateCount: 1
    });
    expect(dedupeImportBatch([])).toEqual({ paths: [], duplicateCount: 0 });

    const at = '2026-12-28T00:00:00.000Z';
    expect(classifyImportOutcome(undefined, { updatedAt: at })).toBe('added');
    expect(classifyImportOutcome({ updatedAt: at }, { updatedAt: at })).toBe('unchanged');
    expect(
      classifyImportOutcome({ updatedAt: at }, { updatedAt: '2026-12-29T00:00:00.000Z' })
    ).toBe('updated');

    const module = read('src/renderer/src/modules/PdfPptModule.tsx');
    expect(module).not.toContain('knownPaths');
    expect(module).toContain('dedupeImportBatch(rawPaths)');
    expect(module).toContain('classifyImportOutcome');
    expect(module).toContain('previousByPath');
    // No skip before importDocument: every batch path reaches the backend.
    const loopBody = module.slice(
      module.indexOf('for (const [index, filePath] of paths.entries())'),
      module.indexOf('setImportFailures(failures)')
    );
    expect(loopBody).not.toContain('continue;');
    expect(loopBody).toContain('await window.studydesk.pdf.importDocument({ filePath })');
  });

  it('acquires the single-flight lock before the picker and surfaces per-file failures', () => {
    const module = read('src/renderer/src/modules/PdfPptModule.tsx');
    const handleImport = module.slice(
      module.indexOf('const handleImport = async'),
      module.indexOf('const handleDroppedFiles')
    );
    const lockAt = handleImport.indexOf('importingRef.current = true');
    const pickerAt = handleImport.indexOf('window.studydesk.pdf.pickDocument()');
    expect(lockAt).toBeGreaterThan(-1);
    expect(pickerAt).toBeGreaterThan(lockAt);
    expect(handleImport).toContain('正在导入文档，请等待当前批次完成');
    expect(handleImport).toContain('finally');
    expect(handleImport).toContain('importingRef.current = false');

    expect(module).toContain('data-testid="pdf-import-failures"');
    expect(module).toContain('role="alert"');
    expect(module).toContain("result.error || '导入失败'");
    expect(module).toContain('文档列表刷新失败');
    expect(module).toContain('读取文档列表失败，仍将尝试导入');
  });
});
