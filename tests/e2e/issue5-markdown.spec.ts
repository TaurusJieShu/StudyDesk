import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect as playwrightExpect, test as playwrightTest, type Locator } from '@playwright/test';
import { PNG } from 'pngjs';
import { TaskStore } from '../../src/core/taskStore';
import { NotesVault } from '../../src/entities/notes/notesVault';
import {
  defaultDraftsDir,
  writePrivateDraftVersion
} from '../../src/plugins/video-distill/aiDraft';
import {
  callTest,
  closeSourceEditor,
  FIXTURES_DIR,
  launchApp,
  openSourceEditor,
  startCourseServer,
  storeDbPath,
  waitForSnapshot,
  type LaunchOptions
} from './helpers';

const markdown = fs.readFileSync(path.join(FIXTURES_DIR, 'notes', '01-course-plan.md'), 'utf8');
const subject = '本地测试';
const course = '合成课程';
const expect = playwrightExpect.configure({ timeout: 5_000 });
const test = playwrightTest.extend<{
  dirs: Pick<LaunchOptions, 'userDataDir' | 'vaultDir' | 'env'>;
}>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  dirs: async ({}, use) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue5-'));
    try {
      await use({
        vaultDir: path.join(root, 'vault'),
        userDataDir: path.join(root, 'user'),
        env: { STUDYDESK_CONFIG_PATH: path.join(root, 'isolated-config.yaml') }
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
test.setTimeout(35_000);

function evidencePath(name: string): string | undefined {
  const dir = process.env.STUDYDESK_EVIDENCE_DIR;
  return dir ? path.join(dir, name) : undefined;
}

function makeVault(vaultDir: string): NotesVault {
  const vault = new NotesVault(vaultDir);
  vault.init();
  return vault;
}

function makeImage(): Buffer {
  const image = new PNG({ width: 48, height: 32 });
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const isDark = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0;
      image.data.set(isDark ? [59, 111, 99, 255] : [239, 229, 207, 255], (y * image.width + x) * 4);
    }
  }
  return PNG.sync.write(image);
}

async function capture(target: Locator, name: string): Promise<void> {
  const shot = evidencePath(name);
  if (shot) await target.screenshot({ path: shot, timeout: 5_000 });
}

async function expectCourseTable(container: Locator): Promise<void> {
  const table = container.getByRole('table').first();
  const headings = table.getByRole('columnheader');
  await expect(headings).toHaveText(['维度', '定义', '对应人群/需求']);
  await expect(headings.nth(0)).toHaveCSS('text-align', 'left');
  await expect(headings.nth(1)).toHaveCSS('text-align', 'center');
  await expect(headings.nth(2)).toHaveCSS('text-align', 'right');
  await expect(table.locator('tbody strong')).toHaveText(['What', 'How', 'Why']);
  await expect(table.locator('em')).toHaveText('明确学习方向');
  await expect(table.getByText('课前浏览提纲 | 课中记录问题', { exact: true })).toBeVisible();
  await expect(table.locator('code')).toHaveText('输入|输出');
  await expect(table.locator('.katex')).toBeVisible();
}

test('finished reader renders the course plan and loads packaged fonts offline', async ({
  dirs
}) => {
  const vault = makeVault(dirs.vaultDir);
  const saved = vault.writeNote({
    subject,
    course,
    lesson: '01 课程安排',
    kind: 'other',
    body: markdown
  });
  expect(saved.ok).toBe(true);
  const packagedExecutable = process.env.STUDYDESK_PACKAGED_EXECUTABLE;
  const { app, page } = await launchApp({ ...dirs, packagedExecutable });
  try {
    page.setDefaultTimeout(5_000);
    const fontsRequested = new Set<string>();
    page.on('requestfinished', (request) => {
      if (request.resourceType() === 'font' && request.url().includes('KaTeX_')) {
        fontsRequested.add(decodeURIComponent(request.url()));
      }
    });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.session.enableNetworkEmulation({
        offline: true
      });
    });
    await page.getByTestId('nav-vault').click();
    await page.locator('.vault-note-card').click();
    const reader = page.getByTestId('vault-reader');
    await expect(reader.locator('.md-heading').first()).toHaveText('01 课程安排');
    if (process.env.STUDYDESK_MARKDOWN_BASELINE) await capture(reader, '01-before.png');
    await expectCourseTable(reader);
    await expect(reader.locator('.katex-display')).toBeVisible();
    await expect(reader.locator('.md-math-error')).toContainText('\\unknownFormula{x}');
    await expect(reader.locator('blockquote')).toContainText('仍待验证');
    await expect(reader.locator('ol > li')).toHaveCount(2);
    await expect(reader.locator('ol')).toHaveCSS('list-style-type', 'decimal');
    await expect(reader.locator('em strong, strong em')).toHaveText('粗斜体');
    await expect(reader.getByRole('link', { name: '课程文档' })).toHaveAttribute(
      'href',
      'https://example.org/course'
    );
    await expect(reader.locator('.md-code code')).toHaveText('| 保留源码 | [0:04] | $x^2$ |');
    await expect(reader.locator('.md-hr')).toHaveCount(1);
    const loadedFonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts]
        .filter((font) => font.family.startsWith('KaTeX_') && font.status === 'loaded')
        .map((font) => font.family);
    });
    expect(loadedFonts).toContain('KaTeX_Main');
    expect(loadedFonts).toContain('KaTeX_Math');
    expect([...fontsRequested].length).toBeGreaterThan(0);
    for (const url of fontsRequested) {
      expect(url).toMatch(/^file:.*\/dist\/renderer\/assets\/KaTeX_.+\.woff2$/);
      if (packagedExecutable) expect(url).toContain('/StudyDesk.app/Contents/Resources/app/');
    }
    console.log('Offline Chromium loaded ' + [...new Set(loadedFonts)].sort().join(', '));
    for (const url of [...fontsRequested].sort()) console.log(url);
    await capture(reader, packagedExecutable ? '05-packaged-offline.png' : '02-after.png');
  } finally {
    await app.close();
  }
});

test('narrow reader contains table overflow and only loads a validated Vault image', async ({
  dirs
}) => {
  const vault = makeVault(dirs.vaultDir);
  const buffer = makeImage();
  const asset = vault.writeNoteAsset({ subject, course, assetPath: 'fixture.png', buffer });
  expect(asset.ok).toBe(true);
  const outside = path.join(path.dirname(dirs.vaultDir), 'outside.png');
  fs.writeFileSync(outside, buffer);
  const wideTable = [
    '| 一 | 二 | 三 | 四 | 五 | 六 | 七 | 八 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 第一列 | B | C | D | E | F | G | 最后一列 |'
  ].join('\n');
  const input = [
    '# 隔离安全样例',
    wideTable,
    '![正常附图](' + asset.link + ')',
    '![相对越界](../../../outside.png)',
    '![绝对文件](' + new URL('file://' + outside).href + ')',
    '![远程附图](https://example.invalid/markdown-pixel.png)',
    '![SVG 数据](data:image/svg+xml;base64,PHN2Zy8+)',
    '[外部文档](https://example.invalid/course) [危险协议](javascript:fixtureScriptRan)',
    '<script>globalThis.fixtureScriptRan = true</script>',
    '<img src="https://example.invalid/raw-pixel.png" onerror="globalThis.fixtureScriptRan = true">',
    '$\\includegraphics{https://example.invalid/tex-pixel.png}$'
  ].join('\n\n');
  const saved = vault.writeNote({
    subject,
    course,
    lesson: '隔离安全样例',
    kind: 'other',
    body: input
  });
  expect(saved.ok).toBe(true);
  const { app, page } = await launchApp(dirs);
  try {
    page.setDefaultTimeout(5_000);
    const unexpectedRequests: string[] = [];
    page.on('request', (request) => {
      const url = request.url();
      if (url.startsWith('http') || url.includes('/outside.png')) unexpectedRequests.push(url);
    });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(820, 600);
    });
    await page.getByTestId('nav-vault').click();
    await page.locator('.vault-note-card').click();
    const reader = page.getByTestId('vault-reader');
    const body = reader.locator('.vault-reader-body');
    const scroll = reader.getByRole('region', { name: 'Markdown 表格' });
    await expect(scroll).toBeVisible();
    await expect
      .poll(() => scroll.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeGreaterThan(0);
    expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await scroll.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    expect(await scroll.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await capture(reader, '03-narrow-scrolled.png');
    const raster = reader.getByRole('img', { name: '正常附图' });
    await expect
      .poll(() => raster.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(48);
    await expect(reader.locator('img')).toHaveCount(1);
    await expect(
      reader.locator('script, iframe, img[onerror], a[href^="javascript:"]')
    ).toHaveCount(0);
    await expect(reader).toContainText('危险协议');
    await expect(reader).toContainText('globalThis.fixtureScriptRan = true');
    expect(await page.evaluate(() => 'fixtureScriptRan' in window)).toBe(false);
    expect(unexpectedRequests).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Live Preview keeps table and formula source editable and jumps to video anchors', async ({
  dirs
}) => {
  const server = await startCourseServer({ muted: true });
  try {
    const png = makeImage().toString('base64');
    const input = markdown + '\n![0:06 随堂附图](data:image/png;base64,' + png + ')\n';
    const { app, page } = await launchApp({ ...dirs, courseUrl: server.url });
    try {
      page.setDefaultTimeout(5_000);
      const playback = await waitForSnapshot(app, (snap) => snap.state.playback.found, {
        timeoutMs: 10_000
      });
      expect(playback.diagnostics.courseAudible).toBe(false);
      expect(
        await app.evaluate(({ webContents }, url) => {
          const courseView = webContents.getAllWebContents().find((view) => view.getURL() === url);
          return courseView?.executeJavaScript('document.querySelector("video")?.muted');
        }, server.url)
      ).toBe(true);
      expect(
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((win) => win.isVisible())
        )
      ).toBe(false);
      const source = await openSourceEditor(page);
      await source.fill(input);
      await closeSourceEditor(page);
      const preview = page.locator('.live-md-blocks');
      await expectCourseTable(preview);
      await expect(preview.locator('.katex-display')).toHaveCount(1);
      const row = preview.getByRole('row', { name: /How/ });
      await row.getByText('输入|输出', { exact: true }).click();
      const editor = page.getByTestId('lesson-markdown-input');
      await expect(editor).toHaveValue(/\*\*How\*\*.*输入\\\|输出/);
      await editor.evaluate((el) => {
        const textarea = el as HTMLTextAreaElement;
        const from = textarea.value.indexOf('检查结果');
        textarea.setSelectionRange(from, from + '检查结果'.length);
      });
      await page.keyboard.insertText('核验答案');
      await expect(editor).toHaveValue(/核验答案/);
      let expected = input.replace('检查结果', '核验答案');
      await editor.press('Escape');
      await expectCourseTable(preview);
      await expect(preview.getByRole('table')).toContainText('核验答案');
      await preview.locator('.katex-display').click();
      await expect(editor).toHaveValue(/^\$\$\n\\sum[\s\S]+\n\$\$$/);
      await editor.evaluate((el) => {
        const textarea = el as HTMLTextAreaElement;
        const from = textarea.value.indexOf('k=1');
        textarea.setSelectionRange(from, from + 3);
      });
      await page.keyboard.insertText('k=2');
      expected = expected.replace('k=1', 'k=2');
      await expect(editor).toHaveValue(/k=2/);
      await editor.press('Escape');
      await expect(preview.locator('.katex-display')).toHaveCount(1);
      const savedSource = await openSourceEditor(page);
      await expect(savedSource).toHaveValue(expected);
      await expect
        .poll(() => savedSource.evaluate((el) => (el as HTMLTextAreaElement).selectionStart))
        .toBe(expected.indexOf('k=2') + 3);
      await closeSourceEditor(page);
      await expect
        .poll(async () =>
          page.evaluate(
            async (url) => (await window.studydesk.getLessonNote?.(url))?.markdown,
            server.url
          )
        )
        .toBe(expected);
      await callTest(app, 'seek', 20);
      await preview.getByRole('button', { name: '0:04 ↗' }).click();
      await waitForSnapshot(app, (snap) => Math.abs(snap.state.playback.currentTime - 4) < 1, {
        timeoutMs: 5_000
      });
      const image = preview.getByTestId('live-md-data-image-btn');
      await expect
        .poll(() => image.locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth))
        .toBe(48);
      await image.click();
      await waitForSnapshot(app, (snap) => Math.abs(snap.state.playback.currentTime - 6) < 1, {
        timeoutMs: 5_000
      });
      await capture(preview.getByTestId('live-md-data-image'), '07-live-image.png');
      const liveEditor = page.getByTestId('live-md-editor');
      await liveEditor.evaluate((el) => {
        el.scrollTop = 0;
      });
      await capture(liveEditor, '04-live-preview.png');
    } finally {
      await app.close();
    }
  } finally {
    await server.close();
  }
});

test('AI draft review opens the real saved private draft in rendered and source views', async ({
  dirs
}) => {
  const taskId = 'issue5-fixture-draft';
  const draft = writePrivateDraftVersion({
    draftsDir: defaultDraftsDir(path.join(dirs.userDataDir, 'store')),
    taskId,
    model: '合成测试',
    draftMarkdown: markdown
  });
  const tasks = new TaskStore(storeDbPath(dirs.userDataDir));
  tasks.init();
  try {
    tasks.createTask({
      id: taskId,
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '01 课程安排',
      subject,
      course,
      lesson: '01 课程安排',
      progress: 100,
      aiDraftPath: draft.draftPath,
      aiDraftModel: '合成测试'
    });
  } finally {
    tasks.close();
  }
  const { app, page } = await launchApp(dirs);
  try {
    page.setDefaultTimeout(5_000);
    await page.getByTestId('nav-tasks').click();
    await page.getByTestId('btn-review-ai-draft').click();
    const drawer = page.getByTestId('ai-draft-review-drawer');
    await expectCourseTable(drawer);
    await expect(drawer.locator('.katex-display')).toBeVisible();
    await capture(drawer, '06-ai-draft.png');
    const sourceToggle = drawer.getByRole('button', { name: '显示源码' });
    const width = (await sourceToggle.boundingBox())?.width;
    await sourceToggle.click();
    expect(await drawer.locator('pre.ai-draft-preview-pre').textContent()).toBe(markdown.trim());
    expect((await sourceToggle.boundingBox())?.width).toBe(width);
    await sourceToggle.click();
    await expectCourseTable(drawer);
  } finally {
    await app.close();
  }
});
