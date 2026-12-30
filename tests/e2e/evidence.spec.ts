import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import {
  callTest,
  launchApp,
  listFiles,
  openAfterClassFromMoreMenu,
  pressSelectionHotkey,
  readStoredCards,
  REPO_ROOT,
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
let SCREENSHOT_DIR: string;

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-evidence-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  SCREENSHOT_DIR = process.env.STUDYDESK_EVIDENCE_DIR
    ? path.join(path.resolve(REPO_ROOT, process.env.STUDYDESK_EVIDENCE_DIR), 'screenshots')
    : path.join(tmpRoot, 'screenshots');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('交付截图与私有素材证据', () => {
  test('第一次打开（还没有课程）的欢迎页', async () => {
    const freshVault = path.join(tmpRoot, 'vault-first-launch');
    const freshUserData = path.join(tmpRoot, 'userdata-first-launch');
    const { app, page } = await launchApp({ vaultDir: freshVault, userDataDir: freshUserData });
    try {
      await page.waitForLoadState('domcontentloaded');
      await waitForSnapshot(
        app,
        (snap) => snap.state.cardCount === 0 && snap.state.course.url === ''
      );
      await page.getByTestId('notes-mode-cards').click();
      await page.waitForTimeout(800);
      await expect(page.getByTestId('empty-state')).toBeVisible();
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '00-first-launch.png'));
    } finally {
      await app.close();
    }
  });

  test('空状态 → 框选中 → 三张卡片 + 老师原话 → 私有 store 证据', async () => {
    // 36s 循环对齐 + 本地 whisper 转写易受调度波动影响（v0.7 QA 已有记录），放宽默认 120s。
    test.setTimeout(240_000);
    const { app, page } = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    try {
      const playing = await waitForSnapshot(
        app,
        (snap) => snap.state.playback.found && snap.state.playback.currentTime > 0.5,
        {
          timeoutMs: 25_000,
          label: 'course playing'
        }
      );
      const courseBounds = playing.diagnostics.bounds?.course;
      if (!courseBounds) throw new Error('course bounds missing');
      await page.getByTestId('notes-mode-cards').click();
      const slideRect = {
        x: 64,
        y: 72,
        width: Math.min(540, Math.max(240, courseBounds.width - 120)),
        height: Math.min(300, Math.max(180, courseBounds.height - 160))
      };

      // 1) 首屏空状态
      await callTest(app, 'seek', 5.2);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 5.2 && snap.state.playback.currentTime < 8.5,
        { label: 'at 5.2s' }
      );
      await page.waitForTimeout(700);
      await expect(page.getByTestId('empty-state')).toBeVisible();
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '01-empty-state.png'));

      // 2) 框选中（拖拽预览）
      await pressSelectionHotkey(app);
      await callTest(app, 'previewSelection', slideRect);
      await page.waitForTimeout(350);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '02-selecting.png'));
      await callTest(app, 'pressSelectorKey', 'Escape');
      await waitForSnapshot(app, (snap) => snap.diagnostics.selectionActive === false, {
        label: 'selection cancelled'
      });

      // 3) 三张卡片
      // 倒序采集（26.2 → 14.5 → 3.6）：最后一次 seek 后到 36s 循环还有 ~32s，
      // 环形缓冲可在循环清空之前填满，避免再空等一整圈（满足 60s 外部命令上限）。
      const cardsPlan: Array<{ seek: number; note: string }> = [
        { seek: 26.2, note: '示例：D → B → E → A → C → F' },
        { seek: 14.5, note: '递归定义：先左、再根、最后右' },
        { seek: 3.6, note: '中序遍历：左 → 根 → 右' }
      ];
      for (let index = 0; index < cardsPlan.length; index += 1) {
        const step = cardsPlan[index];
        if (!step) continue;
        await callTest(app, 'seek', step.seek);
        await waitForSnapshot(
          app,
          (snap) =>
            snap.state.playback.currentTime >= step.seek &&
            snap.state.playback.currentTime < step.seek + 3.5,
          { label: `at ${step.seek}s` }
        );
        await pressSelectionHotkey(app);
        await callTest(app, 'dragSelection', slideRect);
        await waitForSnapshot(app, (snap) => snap.cards.length === index + 1, {
          label: `card ${index + 1} created`
        });
        await expect(page.locator('[data-testid="note-input"]').last()).toBeFocused();
        await page.keyboard.type(step.note);
        await page.keyboard.press('Enter');
        await waitForSnapshot(app, (snap) => snap.cards[index]?.note === step.note, {
          label: `note ${index + 1} saved`
        });
      }

      // 4) A：抓最近 30 秒，给当前卡附上老师原话
      // 环形缓冲就绪即采样（~31-32s 刚好覆盖片头），不再为等待 36s 循环额外空转一整圈，
      // 从而让该历史证据用例稳定落在 60s 命令上限内。
      await waitForSnapshot(
        app,
        (snap) => snap.state.audio.listening && snap.state.audio.ringSeconds >= 30.5,
        { timeoutMs: 50_000, intervalMs: 250, label: 'ring buffer filled' }
      );
      await callTest(app, 'pressCourseKey', 'a');
      const withTranscript = await waitForSnapshot(
        app,
        (snap) => snap.diagnostics.lastAudioGrab !== null && snap.state.audio.grabbing === false,
        { timeoutMs: 60_000, intervalMs: 200, label: 'transcript attached' }
      );
      expect(withTranscript.cards[2]?.transcript.length ?? 0).toBeGreaterThanOrEqual(8);
      const segments = withTranscript.cards[2]?.transcript ?? [];
      for (const segment of segments) {
        expect(segment.text.length).toBeGreaterThan(0);
        expect(segment.time).toBeGreaterThanOrEqual(0);
      }

      // 视频停回第 3 张卡对应的画面，再截「卡片流」整窗
      await callTest(app, 'seek', 26.2);
      await waitForSnapshot(
        app,
        (snap) => snap.state.playback.currentTime >= 26.2 && snap.state.playback.currentTime < 30,
        { label: 'back at 26s' }
      );
      await page.waitForTimeout(600);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '03-cards.png'));

      // 课后整理入口：导出素材包与提示词（素材留在应用后台，成品才进 vault）
      await openAfterClassFromMoreMenu(page);
      await expect(page.getByTestId('afterclass-modal')).toBeVisible();
      await page.getByTestId('export-toggle').click();
      await expect(page.getByTestId('export-subject')).toBeVisible();
      await page.waitForTimeout(200);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '03c-afterclass-export.png'));
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('afterclass-modal')).toHaveCount(0);

      // 展开当前卡：按句分行 + 整理（机器）层
      await page.getByTestId('transcript-toggle').click();
      await expect(page.getByTestId('organize-text')).toBeVisible();
      await page.locator('[data-testid="card"][data-current="true"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '03b-cards-expanded.png'));

      const finalSnap = await waitForSnapshot(app, (snap) => snap.cards.length === 3, {
        label: 'three cards'
      });
      expect(finalSnap.diagnostics.lastPersist?.rect).toEqual(slideRect);
      expect(finalSnap.diagnostics.lastPersist?.clippedByViewport).toBe(false);
      const day = finalSnap.state.day;
      const firstCard = finalSnap.cards[0];
      if (!firstCard) throw new Error('first card missing');

      // 4) 框选区域的真实截图（从私有 store 资产原样拷出）
      fs.copyFileSync(
        storeFile(userDataDir, firstCard.image),
        path.join(SCREENSHOT_DIR, '04-card-region-capture.png')
      );

      // 5) 私有 store 证据：SQLite 里的卡片台账与文件树；vault 里只剩空 notes/
      const storeTree = listFiles(path.join(userDataDir, 'store'));
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '05-store-file-tree.txt'),
        `store/\n${storeTree.join('\n')}\n`,
        'utf8'
      );
      const storedCards = readStoredCards(userDataDir, day);
      expect(storedCards).toHaveLength(3);
      expect(storedCards[2]?.transcript.length ?? 0).toBeGreaterThanOrEqual(8);
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '06-store-card-rows.json'),
        `${JSON.stringify(
          {
            storePath: finalSnap.diagnostics.storePath,
            note: 'v0.2：卡片、原话、锚点、截图路径都在私有 SQLite 里；vault 不再出现台账',
            cards: storedCards
          },
          null,
          2
        )}\n`,
        'utf8'
      );
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      const vaultTree = listFiles(vaultDir);
      expect(vaultTree).toEqual(['notes/']);
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '07-vault-after-capture.txt'),
        `vault/\n${vaultTree.join('\n')}\n`,
        'utf8'
      );
    } finally {
      await app.close();
    }
  });
});
