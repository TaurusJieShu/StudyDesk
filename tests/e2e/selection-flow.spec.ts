import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import {
  callTest,
  launchApp,
  listFiles,
  pngSize,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  storeFile,
  vaultLedgerLeftovers,
  waitForSnapshot,
  type CourseServer
} from './helpers';

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-selection-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('边看边记主路径', () => {
  test('S 框选 → 落卡 → 写一句话 → 重启仍在', async () => {
    const launch = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    const { app, page } = launch;
    let cardId = '';
    let anchorSeconds = 0;
    let anchorLabel = '';
    const note = '中序遍历：左 → 根 → 右';
    let persistReport: Record<string, unknown> | null = null;
    let noteWriteReport: Record<string, unknown> | null = null;

    try {
      const playing = await waitForSnapshot(
        app,
        (snap) => snap.state.playback.found && snap.state.playback.currentTime > 0.8,
        { timeoutMs: 25_000, label: 'course video playing' }
      );
      expect(playing.state.course.failed).toBeNull();
      const courseBounds = playing.diagnostics.bounds?.course;
      if (!courseBounds) throw new Error('course bounds missing');
      const rect = {
        x: 80,
        y: 80,
        width: Math.min(520, Math.max(240, courseBounds.width - 160)),
        height: Math.min(292, Math.max(160, courseBounds.height - 160))
      };

      await page.getByTestId('notes-mode-cards').click();
      await expect(page.getByTestId('empty-state')).toBeVisible();
      await expect(page.getByTestId('tonight-count')).toContainText('0');

      await callTest(app, 'seek', 4);
      const beforeSelect = await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 4.2 && snap.state.playback.currentTime < 9,
        { label: 'seeked to 4s' }
      );
      expect(beforeSelect.state.playback.paused).toBe(false);

      // 1) 在课程画面上按 S，进入框选
      const selecting = await pressSelectionHotkey(app);
      expect(selecting.diagnostics.bounds?.selectorVisible).toBe(true);

      // 2) 拖拽并松手 → 立即落卡
      await callTest(app, 'dragSelection', rect);
      const created = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
        label: 'card created'
      });
      const card = created.cards[0];
      const persist = created.diagnostics.lastPersist;
      expect(card).toBeDefined();
      expect(persist).not.toBeNull();
      if (!card || !persist) throw new Error('missing card or persist report');
      cardId = card.id;
      anchorSeconds = card.anchorSeconds;
      anchorLabel = card.anchor;

      expect(card.source).toBe('webview');
      expect(card.note).toBe('');
      expect(card.transcript).toEqual([]);
      expect(card.courseUrl).toBe(courseServer.url);
      expect(anchorSeconds).toBeGreaterThanOrEqual(4);
      expect(anchorLabel).toMatch(/^\d+:\d{2}$/);
      expect(persist.rect).toEqual(rect);
      expect(persist.clippedByViewport).toBe(false);
      expect(persist.writeMs).toBeLessThan(100);
      expect(persist.scaleMismatch).toBe(false);
      expect(persist.scaleX).toBeGreaterThan(0);
      expect(persist.scaleX).toBeCloseTo(persist.scaleY, 1);
      expect(persist.pngBytes).toBeGreaterThan(8_000);
      expect(persist.totalMs).toBeLessThan(2000);
      persistReport = {
        rect: persist.rect,
        writeMs: persist.writeMs,
        captureMs: persist.captureMs,
        totalMs: persist.totalMs,
        pngBytes: persist.pngBytes,
        pixelWidth: persist.pixelWidth,
        pixelHeight: persist.pixelHeight,
        scaleX: persist.scaleX,
        scaleY: persist.scaleY,
        scaleMismatch: persist.scaleMismatch,
        clippedByViewport: persist.clippedByViewport
      };

      // 落盘：素材进私有 SQLite + store/assets，vault 里不出现台账
      const stored = readStoredCards(userDataDir, card.day);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        id: cardId,
        source: 'webview',
        courseUrl: courseServer.url,
        anchor: anchorLabel,
        anchorSeconds,
        note: '',
        width: rect.width,
        height: rect.height,
        image: `assets/${card.day}/${cardId}.png`,
        durationSeconds: 36
      });
      const imageFile = storeFile(userDataDir, card.image);
      expect(fs.existsSync(imageFile)).toBe(true);
      const size = pngSize(imageFile);
      expect(size.width).toBe(persist.pixelWidth);
      expect(size.height).toBe(persist.pixelHeight);
      expect(size.width).toBe(Math.round(rect.width * persist.scaleX));
      expect(size.height).toBe(Math.round(rect.height * persist.scaleY));
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(listFiles(vaultDir)).toEqual(['notes/']);

      // UI：摘录 Tab 下卡片出现并可输入一句话（v0.7.6 默认停留在随堂笔记并内联新截图）
      await page.getByTestId('notes-mode-cards').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(1);
      await expect(page.getByTestId('tonight-count')).toContainText('1');
      await page.locator('[data-testid="note-input"]').focus();
      await expect(page.locator('[data-testid="note-input"]')).toBeFocused();
      // v0.5 element hierarchy: no redundant「当前」badge; muted timestamp lives in card-footnote.
      await expect(page.locator('.current-tag')).toHaveCount(0);
      const footnoteTime = page.locator('.card-footnote .anchor-button.footnote-time');
      await expect(footnoteTime).toHaveCount(1);
      await expect(footnoteTime).toContainText(anchorLabel);
      expect(await footnoteTime.evaluate((el) => el.closest('.card-footnote') !== null)).toBe(true);
      expect(await footnoteTime.evaluate((el) => getComputedStyle(el).color)).toBe(
        'rgb(93, 83, 71)'
      );

      // 3) 打字 + Enter → 写入同一张卡
      await page.keyboard.type(note);
      await page.keyboard.press('Enter');
      const noted = await waitForSnapshot(app, (snap) => snap.cards[0]?.note === note, {
        label: 'note saved'
      });
      expect(noted.diagnostics.lastNoteWrite?.cardId).toBe(cardId);
      expect(noted.diagnostics.lastNoteWrite?.writeMs).toBeLessThan(100);
      noteWriteReport = { ...noted.diagnostics.lastNoteWrite };
      expect(readStoredCards(userDataDir, card.day)[0]?.note).toBe(note);
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);

      // 空 Enter 不破坏已有笔记
      await page.locator('[data-testid="note-input"]').focus();
      await page.keyboard.press('Enter');
      expect((await snapshot(app)).cards[0]?.note).toBe(note);

      // Esc 取消框选，不产生卡片
      await pressSelectionHotkey(app);
      await callTest(app, 'pressSelectorKey', 'Escape');
      const cancelled = await waitForSnapshot(
        app,
        (snap) => snap.diagnostics.selectionActive === false && snap.cards.length === 1,
        { label: 'selection cancelled' }
      );
      expect(cancelled.cards).toHaveLength(1);

      // 点击时间锚点 → 课程跳回锚点
      await callTest(app, 'seek', 20);
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime >= 20, {
        label: 'seeked to 20s'
      });
      await page.locator('.card-footnote .anchor-button.footnote-time').first().click();
      await waitForSnapshot(app, (snap) => snap.state.playback.currentTime < anchorSeconds + 3, {
        label: 'anchor seek back'
      });
    } finally {
      await app.close();
    }

    // 4) 重启：同一个 vault，卡片与锚点仍在，图片正常加载
    const relaunched = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    try {
      const { app, page } = relaunched;
      const restored = await waitForSnapshot(app, (snap) => snap.cards.length === 1, {
        label: 'card restored after restart'
      });
      expect(restored.cards[0]?.id).toBe(cardId);
      expect(restored.cards[0]?.note).toBe(note);
      expect(restored.cards[0]?.anchor).toBe(anchorLabel);
      expect(restored.cards[0]?.anchorSeconds).toBe(anchorSeconds);
      const restoredRows = readStoredCards(userDataDir, restored.cards[0]!.day);
      expect(restoredRows).toHaveLength(1);
      expect(restoredRows[0]?.note).toBe(note);
      expect(restoredRows[0]?.transcript).toEqual([]);
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(listFiles(vaultDir)).toEqual(['notes/']);

      await page.getByTestId('notes-mode-cards').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="note-input"]')).toHaveValue(note);
      await expect(page.getByTestId('tonight-count')).toContainText('1');
      const imageLoaded = await page
        .locator('.thumb-button img')
        .first()
        .evaluate(
          (image) =>
            (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
        );
      expect(imageLoaded).toBe(true);

      // 键盘可达 + 可见焦点：Tab 落到控件上时有 2px 实线焦点环
      await page.keyboard.press('Tab');
      const focus = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        const style = getComputedStyle(el);
        return {
          tag: el.tagName,
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth
        };
      });
      expect(focus?.tag).toBe('BUTTON');
      expect(focus?.outlineStyle).toBe('solid');
      expect(focus?.outlineWidth).toBe('2px');

      const evidenceRoot = process.env.STUDYDESK_EVIDENCE_DIR
        ? path.resolve(REPO_ROOT, process.env.STUDYDESK_EVIDENCE_DIR)
        : null;
      if (evidenceRoot) {
        fs.mkdirSync(path.join(evidenceRoot, 'checks'), { recursive: true });
        fs.writeFileSync(
          path.join(evidenceRoot, 'checks', 'selection-summary.json'),
          `${JSON.stringify(
            {
              cardId,
              anchor: anchorLabel,
              anchorSeconds,
              persisted: persistReport,
              noteWrite: noteWriteReport,
              storePath: restored.diagnostics.storePath,
              storeImage: restored.cards[0]?.image,
              vaultLedgerLeftovers: vaultLedgerLeftovers(vaultDir),
              vaultNotes: restored.state.notes.length,
              escapeCancelKeptCardCount: 1,
              restoredAfterRestart: true,
              restoredCardCount: restored.cards.length,
              restoredImageLoaded: imageLoaded
            },
            null,
            2
          )}\n`,
          'utf8'
        );
      }
    } finally {
      await relaunched.app.close();
    }
  });
});
