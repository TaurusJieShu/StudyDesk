import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { callTest, launchApp, windowVisibility } from './helpers';

const LONG_TITLE = '01 课程安排';
const SHORT_TITLE = '02 深度学习介绍';
const LAST_LINE = '课程安排末行 · 复习时回顾学习目标。';

function measure(body: Locator) {
  return body.evaluate((el) => {
    const reader = el.closest('article')!;
    const header = reader.querySelector('.vault-reader-head')!;
    const readerStyle = getComputedStyle(reader);
    const readerRect = reader.getBoundingClientRect();
    const bodyRect = el.getBoundingClientRect();
    const last = el.lastElementChild!.getBoundingClientRect();
    const contentBottom =
      readerRect.bottom -
      parseFloat(readerStyle.paddingBottom) -
      parseFloat(readerStyle.borderBottomWidth);
    return {
      viewport: { width: innerWidth, height: innerHeight },
      reader: {
        top: readerRect.top,
        right: readerRect.right,
        bottom: readerRect.bottom,
        clientHeight: reader.clientHeight,
        clientWidth: reader.clientWidth,
        scrollHeight: reader.scrollHeight,
        scrollWidth: reader.scrollWidth,
        scrollTop: reader.scrollTop,
        overflowY: readerStyle.overflowY
      },
      headerBottom: header.getBoundingClientRect().bottom,
      gap: parseFloat(readerStyle.rowGap),
      body: {
        top: bodyRect.top,
        bottom: bodyRect.bottom,
        height: el.clientHeight,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        overflowY: getComputedStyle(el).overflowY
      },
      contentBottom,
      last: { top: last.top, bottom: last.bottom }
    };
  });
}

function assertDrawerFits(data: Awaited<ReturnType<typeof measure>>) {
  expect(Math.abs(data.reader.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(data.reader.right - data.viewport.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(data.reader.bottom - data.viewport.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(data.body.top - data.headerBottom - data.gap)).toBeLessThanOrEqual(1);
  expect(Math.abs(data.contentBottom - data.body.bottom)).toBeLessThanOrEqual(1);
  expect(data.reader.overflowY).toBe('hidden');
  expect(data.reader.scrollHeight - data.reader.clientHeight).toBeLessThanOrEqual(1);
  expect(data.reader.scrollWidth - data.reader.clientWidth).toBeLessThanOrEqual(1);
  expect(data.reader.scrollTop).toBe(0);
  expect(data.body.overflowY).toBe('auto');
}

test('vault drawer fits and reaches the last line across window sizes and zoom', async () => {
  test.setTimeout(35_000);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-reader-layout-'));
  const vaultDir = path.join(base, 'Vault');
  const notesDir = path.join(vaultDir, 'notes', '合成课程', '深度学习');
  const evidence = process.env.STUDYDESK_EVIDENCE_DIR;
  const writeEvidence = (name: string, data: unknown) => {
    if (evidence)
      fs.writeFileSync(path.join(evidence, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  };
  if (evidence) fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });
  const sections = Array.from(
    { length: 36 },
    (_, index) =>
      `## ${index === 12 ? '资源与社区' : `教学主题 ${index + 1}`}\n\n本节练习：写出学习目标，再用自己的话解释一个概念。\n\n- 回顾讲义\n- 整理学习线索`
  );
  fs.writeFileSync(
    path.join(notesDir, `${LONG_TITLE}.md`),
    `# ${LONG_TITLE}\n\n${sections.join('\n\n')}\n\n${LAST_LINE}\n`
  );
  fs.writeFileSync(
    path.join(notesDir, `${SHORT_TITLE}-复习.md`),
    `# ${SHORT_TITLE}\n\n短笔记末行。\n`
  );
  const { app, page } = await launchApp({
    vaultDir,
    userDataDir: path.join(base, 'app'),
    env: { STUDYDESK_COURSE_URL: '', STUDYDESK_E2E_ALLOW_AUDIO: '0' }
  });
  try {
    page.setDefaultTimeout(5_000);
    expect((await windowVisibility(app)).every((win) => !win.visible)).toBe(true);
    await page.getByTestId('nav-vault').click();
    const reader = page.getByTestId('vault-reader');
    const body = reader.locator('.vault-reader-body');
    const open = async (title: string, lastLine: string) => {
      await page.locator('.vault-note-card').filter({ hasText: title }).click();
      await expect(body.getByText(lastLine, { exact: true })).toBeAttached({ timeout: 5_000 });
    };
    const capture = async (name: string) => {
      if (!evidence) return;
      // The scroll offset updates before the hidden window paints the scrolled frame.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
      const file = path.resolve(evidence, `${name}.png`);
      const capture = await callTest<{ bytes: number }>(app, 'captureWindow', file);
      expect(capture.bytes).toBeGreaterThan(10_000);
    };

    for (const viewport of [
      { name: 'desktop', width: 1470, height: 923, zoom: 1 },
      { name: 'narrow', width: 820, height: 560, zoom: 1 },
      { name: 'narrow-zoom', width: 820, height: 560, zoom: 1.35 }
    ]) {
      const { name, width, height, zoom } = viewport;
      const contentSize = await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.setContentSize(size.width, size.height);
        return win.getContentSize();
      }, viewport);
      expect(contentSize).toEqual([width, height]);
      const zoomResult = await page.evaluate(
        (factor) => window.studydesk.adjustZoom?.({ target: 'ui', action: factor }),
        zoom
      );
      expect(zoomResult?.uiZoomFactor).toBe(zoom);
      await expect
        .poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight })), {
          timeout: 5_000
        })
        .toEqual({ width: Math.round(width / zoom), height: Math.round(height / zoom) });
      await open(LONG_TITLE, LAST_LINE);
      const initial = await measure(body);
      await body.getByText('资源与社区', { exact: true }).evaluate((heading) => {
        const scroller = heading.parentElement!;
        scroller.scrollTop +=
          heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
      });
      const middle = await measure(body);
      await capture(`${name}-middle`);
      await body.press('End');
      await expect
        .poll(
          () => body.evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop)),
          {
            timeout: 5_000
          }
        )
        .toBeLessThanOrEqual(1);
      const bottom = await measure(body);
      await capture(`${name}-bottom`);
      const details = { viewport, initial, middle, bottom };
      writeEvidence(name, details);
      await test.info().attach(name, {
        body: JSON.stringify(details, null, 2),
        contentType: 'application/json'
      });

      assertDrawerFits(initial);
      assertDrawerFits(middle);
      assertDrawerFits(bottom);
      expect(initial.body.scrollTop).toBe(0);
      expect(middle.body.scrollTop).toBeGreaterThan(0);
      expect(middle.body.scrollTop).toBeLessThan(bottom.body.scrollTop);
      expect(
        Math.abs(bottom.body.scrollHeight - bottom.body.height - bottom.body.scrollTop)
      ).toBeLessThanOrEqual(1);
      expect(bottom.last.top).toBeGreaterThanOrEqual(bottom.body.top);
      expect(bottom.last.bottom).toBeLessThanOrEqual(bottom.body.bottom);

      await reader.getByRole('button', { name: '关闭预览' }).click();
      await open(SHORT_TITLE, '短笔记末行。');
      await expect(reader.locator('.note-kind')).toHaveText('复习');
      const short = await measure(body);
      assertDrawerFits(short);
      expect(short.body.scrollHeight).toBe(short.body.height);
      expect(short.body.scrollTop).toBe(0);
      writeEvidence(`${name}-short`, short);
      await reader.getByRole('button', { name: '关闭预览' }).click();
      await open(LONG_TITLE, LAST_LINE);
      expect((await measure(body)).body.scrollTop).toBe(0);
      await reader.getByRole('button', { name: '关闭预览' }).click();
    }
  } finally {
    await app.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
