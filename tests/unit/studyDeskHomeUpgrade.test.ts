import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createInMemoryDeskHomeClient,
  createDeskHomeClientFromBridge
} from '../../src/renderer/src/modules/desk-home/client';
import {
  resolveItemPrimaryAction,
  StudyDeskHomeView
} from '../../src/renderer/src/modules/desk-home/StudyDeskHomeView';

describe('首页分组及视频操作', () => {
  it('defaults to folded project groups and exposes both import choices', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p', name: '课程' }],
      items: [{ id: 'v', kind: 'web_video', title: '视频', projectId: 'p', relativeDir: '第一章' }]
    });
    const html = renderToStaticMarkup(
      createElement(StudyDeskHomeView, {
        state: null,
        hiddenModules: [],
        plugins: [],
        initialSnapshot: await client.getSnapshot(),
        client
      })
    );
    expect(html).toContain('sdh-group-name" title="课程">课程</span></span><span class="sdh-group-count">0/1');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('第一章');
    expect(html).toContain('选择视频（多选）');
    expect(html).toContain('选择文件夹（递归导入）');
    expect(
      resolveItemPrimaryAction({ kind: 'web_video', status: 'video_failed', completed: false })
        .label
    ).toBe('打开学习');
    expect(
      resolveItemPrimaryAction({ kind: 'local_video', status: 'video_waiting', completed: false })
        .label
    ).toBe('打开播放');
  });
  it('keeps fifty imported rows folded under their project', async () => {
    const client = createInMemoryDeskHomeClient({
      projects: [{ id: 'p', name: '大批课程' }],
      items: Array.from({ length: 50 }, (_, index) => ({
        id: `v${index}`,
        kind: 'web_video' as const,
        title: `课时 ${index}`,
        projectId: 'p',
        relativeDir: `章节 ${Math.floor(index / 10)}`
      }))
    });
    const html = renderToStaticMarkup(
      createElement(StudyDeskHomeView, {
        state: null,
        hiddenModules: [],
        plugins: [],
        initialSnapshot: await client.getSnapshot(),
        client
      })
    );
    expect(html).toContain('0/50');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-item-id="v0"');
  });
  it('creates a project for four videos, preserves order and moves them atomically', async () => {
    const client = createInMemoryDeskHomeClient({ projects: [{ id: 'target', name: '目标' }] });
    const result = await client.addBatch({
      text: [1, 2, 3, 4].map((n) => `https://example.com/video/${n}`).join('\n')
    });
    expect(result.ok).toBe(true);
    const snapshot = await client.getSnapshot();
    expect(snapshot.projects.some((p) => p.name === '未命名项目')).toBe(true);
    expect(snapshot.items.map((item) => item.sortOrder)).toEqual([0, 1, 2, 3]);
    expect(new Set(snapshot.items.map((item) => item.projectId)).size).toBe(1);
    const ids = snapshot.items.slice(0, 2).map((item) => item.id);
    expect(await client.moveItems!({ itemIds: ids, projectId: 'target' })).toEqual({
      ok: true,
      moved: 2
    });
    expect(
      (await client.getSnapshot()).items.filter((item) => item.projectId === 'target')
    ).toHaveLength(2);
  });
  it('handles explicit new projects and folder hierarchy in the mock', async () => {
    const client = createInMemoryDeskHomeClient({
      localPicks: [
        {
          rootName: '课程目录',
          files: [
            { fileName: 'a.mp4', relativeDir: '章节/小节' },
            { fileName: 'b.mp4', relativeDir: '章节' }
          ]
        }
      ]
    });
    const pick = await client.pickLocal({ mode: 'directory' });
    expect(pick.fileCount).toBe(2);
    expect(
      (await client.addBatch({ localPickToken: pick.token, newProjectName: '新课程' })).ok
    ).toBe(true);
    const snapshot = await client.getSnapshot();
    expect(snapshot.projects[0]?.name).toBe('新课程');
    expect(snapshot.items.map((item) => item.relativeDir)).toEqual(['章节/小节', '章节']);
  });
  it('forwards new bridge methods and missing-tool error codes', async () => {
    const calls: unknown[][] = [];
    const client = createDeskHomeClientFromBridge({
      invoke: async (...args: unknown[]) => {
        calls.push(args);
        if (args[0] === 'desk:start-distill')
          return { ok: false, code: 'YTDLP_MISSING', error: '未安装 yt-dlp' };
        return { ok: true, moved: 1 };
      }
    });
    const error = await client.startDistill('v');
    expect(error.code).toBe('YTDLP_MISSING');
    await client.moveItems!({ itemIds: ['v'], projectId: null });
    expect(calls[1]).toEqual(['desk:move-items', { itemIds: ['v'], projectId: null }]);
  });
});

describe('首页实际点击交互', () => {
  let server: import('vite').ViteDevServer;
  let electronApp: import('playwright').ElectronApplication;
  let page: import('playwright').Page;
  let temporaryDirectory: string;

  beforeAll(async () => {
    const { createServer } = await import('vite');
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { _electron } = await import('playwright');
    const entry = `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { createInMemoryDeskHomeClient } from '/src/renderer/src/modules/desk-home/client.ts';
      import { StudyDeskHomeView } from '/src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx';
      const client = createInMemoryDeskHomeClient({
        projects: [{ id:'p', name:'课程' }, {id:'target', name:'目标项目'}],
        items: [
          {id:'v1', kind:'web_video', title:'第一视频', projectId:'p', relativeDir:'第一章/小节', sortOrder:0},
          {id:'todo', kind:'todo', title:'章节待办', projectId:'p', relativeDir:'第一章/小节', sortOrder:1},
          {id:'v2', kind:'local_video', title:'第二视频', projectId:'p', relativeDir:'第一章/小节', sortOrder:2},
          {id:'v3', kind:'web_video', title:'另组视频', projectId:'p', relativeDir:'第二章', sortOrder:3},
          {id:'fail', kind:'web_video', title:'失败视频', projectId:'p', relativeDir:'第一章/小节', sortOrder:4, status:'video_failed', linkedTaskError:'未安装 yt-dlp，详细信息 https://private.example/token'}
        ]
      });
      const originalDistill = client.startDistill.bind(client);
      client.startDistill = async (id) => id === 'v1' ? {ok:false, code:'YTDLP_MISSING', error:'未安装 yt-dlp'} : originalDistill(id);
      window.fixture = {client, copied: []};
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {writeText: async (text) => window.fixture.copied.push(text)} });
      const snapshot = await client.getSnapshot();
      createRoot(document.getElementById('root')).render(React.createElement(StudyDeskHomeView, {state:null, hiddenModules:[], plugins:[], client, initialSnapshot:snapshot, initialFilter:'all'}));
    `;
    server = await createServer({
      configFile: false,
      root: process.cwd(),
      resolve: { dedupe: ['react', 'react-dom'] },
      optimizeDeps: {
        include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime']
      },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        {
          name: 'desk-interaction-fixture',
          resolveId(id) {
            if (id === 'virtual:desk-entry') return '\0virtual:desk-entry';
          },
          load(id) {
            if (id === '\0virtual:desk-entry') return entry;
          },
          configureServer(vite) {
            vite.middlewares.use('/desk-fixture', (_request, response) => {
              response.setHeader('Content-Type', 'text/html');
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__virtual:desk-entry"></script></body></html>'
              );
            });
          }
        }
      ]
    });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('Vite server did not listen');
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'desk-ui-'));
    const mainFile = join(temporaryDirectory, 'main.cjs');
    await writeFile(
      mainFile,
      `const { app, BrowserWindow } = require('electron'); app.whenReady().then(() => { const win = new BrowserWindow({ show: false, width: 1400, height: 1000, webPreferences: { contextIsolation: false } }); win.loadURL(process.env.DESK_TEST_URL); });`
    );
    electronApp = await _electron.launch({
      args: [mainFile],
      env: { ...process.env, DESK_TEST_URL: `http://127.0.0.1:${address.port}/desk-fixture` }
    });
    page = await electronApp.firstWindow();
    page.on('pageerror', (error) => console.error('Desk fixture:', error));
    await page.getByTestId('studydesk-home').waitFor({ timeout: 10000 });
  }, 30000);

  afterAll(async () => {
    if (electronApp) await electronApp.close();
    if (server) await server.close();
    if (temporaryDirectory)
      await (
        await import('node:fs/promises')
      ).rm(temporaryDirectory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await page.reload();
    await page.getByTestId('studydesk-home').waitFor();
  });

  async function expandChapter(): Promise<void> {
    await page.getByRole('button', { name: /^课程 \d+\/\d+$/, expanded: false }).click();
    await page.getByRole('button', { name: /^第一章 \d+\/\d+$/, expanded: false }).click();
    await page.getByRole('button', { name: /^小节 \d+\/\d+$/, expanded: false }).click();
  }

  it('opens and collapses project and nested directory headers by clicking their full width', async () => {
    const project = page.getByRole('button', { name: /^课程 \d+\/\d+$/, expanded: false });
    expect(await page.getByText('第一章').count()).toBe(0);
    await project.click({ position: { x: (await project.boundingBox())!.width - 8, y: 12 } });
    expect(
      await page.getByRole('button', { name: /^第一章 \d+\/\d+$/, expanded: false }).count()
    ).toBe(1);
    await page.getByRole('button', { name: /^第一章 \d+\/\d+$/, expanded: false }).click();
    await page.getByRole('button', { name: /^小节 \d+\/\d+$/, expanded: false }).click();
    expect(await page.getByRole('button', { name: '第一视频', exact: true }).count()).toBe(1);
    await page.getByRole('button', { name: /^第一章 \d+\/\d+$/, expanded: true }).click();
    expect(await page.getByRole('button', { name: '第一视频', exact: true }).count()).toBe(0);
    await page.getByRole('button', { name: /^课程 \d+\/\d+$/, expanded: true }).click();
    expect(await page.getByText('第一章').count()).toBe(0);
  });

  it('opens from the title and advances to the next video without jumping to a todo or another directory', async () => {
    await expandChapter();
    await page.getByRole('button', { name: '第一视频', exact: true }).click();
    await page.waitForFunction(
      () => (window as any).fixture.client.inspect().openedSources.length === 1
    );
    await page.getByRole('button', { name: '更多操作：第一视频' }).click();
    expect(await page.getByRole('menuitem', { name: '一键蒸馏' }).count()).toBe(1);
    await page.getByRole('menuitem', { name: '下一条' }).click();
    await page.waitForFunction(
      () => (window as any).fixture.client.inspect().openedSources.length === 2
    );
    expect(
      await page.evaluate(() => (window as any).fixture.client.inspect().openedSources)
    ).toEqual(['v1', 'v2']);
    await page.getByRole('button', { name: '更多操作：失败视频' }).click();
    expect(await page.getByRole('menuitem', { name: '下一条' }).isDisabled()).toBe(true);
  });

  it('shows the sanitized failure, copies the command without resizing and opens the source', async () => {
    await expandChapter();
    const row = page.locator('[data-item-id="fail"]');
    expect(await row.innerText()).toContain('蒸馏失败');
    expect(await row.innerText()).toContain('未安装 yt-dlp');
    expect(await row.locator('.sdh-item-error').getAttribute('title')).not.toContain(
      'private.example'
    );
    const copy = row.getByRole('button', { name: '复制安装命令' });
    await copy.scrollIntoViewIfNeeded();
    const before = await copy.boundingBox();
    await copy.click();
    await row.getByRole('button', { name: '已复制' }).waitFor();
    const after = await row.getByRole('button', { name: '已复制' }).boundingBox();
    expect(after).toEqual(before);
    expect(await page.evaluate(() => (window as any).fixture.copied)).toEqual([
      'brew install yt-dlp'
    ]);
    await row.getByRole('button', { name: '学习台打开' }).click();
    await page.waitForFunction(
      () => (window as any).fixture.client.inspect().openedSources.length === 1
    );
    expect(
      await page.evaluate(() => (window as any).fixture.client.inspect().openedSources)
    ).toEqual(['fail']);
  });

  it('shows preflight missing-tool failures at the item and opens titles with the keyboard', async () => {
    await expandChapter();
    const title = page.getByRole('button', { name: '第一视频', exact: true });
    await title.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => (window as any).fixture.client.inspect().openedSources.length === 1
    );
    await page.getByRole('button', { name: '更多操作：第一视频' }).click();
    await page.getByRole('menuitem', { name: '一键蒸馏' }).click();
    const row = page.locator('[data-item-id="v1"]');
    await row.getByText('未安装 yt-dlp').waitFor();
    expect(await row.getByRole('button', { name: '复制安装命令' }).count()).toBe(1);
    expect(await row.getByRole('button', { name: '学习台打开' }).count()).toBe(1);
  });

  it('keeps the list position fixed when project focus is toggled', async () => {
    const before = await page
      .getByTestId('desk-item-list')
      .evaluate((element) => element.getBoundingClientRect().top);
    await page.getByRole('button', { name: '筛选项目：课程' }).click();
    const focused = await page
      .getByTestId('desk-item-list')
      .evaluate((element) => element.getBoundingClientRect().top);
    expect(focused).toBe(before);
    await page.getByRole('button', { name: '筛选项目：课程' }).click();
    const restored = await page
      .getByTestId('desk-item-list')
      .evaluate((element) => element.getBoundingClientRect().top);
    expect(restored).toBe(before);
  });

  it('selects rows and checkboxes once, isolates the menu, and moves the selected items', async () => {
    await expandChapter();
    const selection = page.getByRole('button', { name: '多选', exact: true });
    const before = await selection.boundingBox();
    await selection.click();
    expect(await page.getByRole('button', { name: '取消多选' }).boundingBox()).toEqual(before);
    await page.getByRole('checkbox', { name: '选择：第一视频' }).click();
    expect(await page.getByRole('checkbox', { name: '选择：第一视频' }).isChecked()).toBe(true);
    await page.locator('[data-item-id="v2"] .sdh-item-row').click({ position: { x: 10, y: 10 } });
    expect(await page.getByRole('checkbox', { name: '选择：第二视频' }).isChecked()).toBe(true);
    expect(await page.getByRole('button', { name: '更多操作：第一视频' }).isDisabled()).toBe(true);
    expect(
      await page.evaluate(() => (window as any).fixture.client.inspect().openedSources)
    ).toEqual([]);
    await page.getByRole('combobox', { name: '目标项目' }).selectOption('target');
    await page.getByRole('button', { name: '移入项目' }).click();
    await page.waitForFunction(
      async () =>
        (await (window as any).fixture.client.getSnapshot()).items.filter(
          (item: any) => item.projectId === 'target'
        ).length === 2
    );
    expect(
      await page.evaluate(async () =>
        (await (window as any).fixture.client.getSnapshot()).items
          .filter((item: any) => item.projectId === 'target')
          .map((item: any) => item.id)
      )
    ).toEqual(['v1', 'v2']);
  });
});
