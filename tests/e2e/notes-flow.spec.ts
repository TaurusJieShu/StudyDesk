import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, chromium } from '@playwright/test';
import {
  callTest,
  launchApp,
  listFiles,
  pngSize,
  readStoredCards,
  REPO_ROOT,
  storeFile,
  vaultLedgerLeftovers,
  waitForSnapshot
} from './helpers';
import { renderNoteHtml } from './notePreview';

const EVIDENCE_ROOT = path.resolve(REPO_ROOT, 'docs', 'evidence');
const SCREENSHOT_DIR = path.join(EVIDENCE_ROOT, 'screenshots');
const LEGACY_SAMPLE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'vault-sample');
const V02_SAMPLE_DIR = path.join(EVIDENCE_ROOT, 'examples', 'insufficient-material-vault');
const NOTES_FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'notes');

const SUBJECT = '数据结构';
const COURSE = '数据结构（第 3 版）';
const LESSON = '12.2 二叉树的中序遍历';
const TODAY = '2026-12-24';
const NOW = '2026-12-24T22:50:00+08:00';
const ORGANIZER = '示例（素材不足，覆盖不完整；非 video-notes 验收产物）';
const ASSET_PATH = `${LESSON}/遍历示例.png`;
const PREVIEW_REL = `notes/${SUBJECT}/${COURSE}/${LESSON}-预习.md`;
const REVIEW_REL = `notes/${SUBJECT}/${COURSE}/${LESSON}-复习.md`;

let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

function cleanTree(root: string): string[] {
  return listFiles(root)
    .map((line) => line.replace(/ \(\d+ B\)$/, ''))
    .sort();
}

function findCachedHeadlessShell(): string | null {
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cache)) return null;
  const dirs = fs
    .readdirSync(cache)
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort()
    .reverse();
  for (const dir of dirs) {
    for (const candidate of [
      path.join(cache, dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
      path.join(cache, dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell')
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-notes-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  fs.cpSync(LEGACY_SAMPLE_DIR, vaultDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('v0.2 边界：后台素材 → 导出 → Agent/人工整理 → vault 成品笔记', () => {
  test('旧台账迁移 → 导出素材包与提示词 → 写回成品笔记 → 重启仍在', async () => {
    const { app, page } = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: NOW }
    });
    let receiverUrl = '';
    let receiverToken = '';
    try {
      // 1) v0.1 台账迁移到私有 SQLite + assets，vault 只保留 notes/
      const migrated = await waitForSnapshot(
        app,
        (snap) => snap.cards.length === 3 && snap.diagnostics.migration?.legacy === true,
        { timeoutMs: 20_000, label: 'legacy ledger migrated' }
      );
      expect(migrated.state.day).toBe(TODAY);
      expect(migrated.diagnostics.migration).toMatchObject({
        legacy: true,
        imported: 3,
        skipped: 0,
        days: [TODAY],
        notesKept: 0,
        errors: []
      });
      expect(migrated.state.notes).toEqual([]);
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(cleanTree(vaultDir)).toEqual(['notes/']);

      const storedAfterMigration = readStoredCards(userDataDir, TODAY);
      expect(storedAfterMigration).toHaveLength(3);
      expect(storedAfterMigration.map((card) => card.anchor).sort()).toEqual([
        '0:03',
        '0:14',
        '0:26'
      ]);
      for (const card of storedAfterMigration) {
        expect(fs.existsSync(storeFile(userDataDir, card.image))).toBe(true);
      }
      const audioCard = storedAfterMigration.find((card) => card.audio);
      expect(audioCard?.audio).toBe(`audio/${TODAY}/${audioCard?.id}.wav`);
      expect(fs.existsSync(storeFile(userDataDir, audioCard!.audio!))).toBe(true);
      expect(
        storedAfterMigration.find((card) => card.anchor === '0:26')?.transcript.length ?? 0
      ).toBeGreaterThanOrEqual(8);

      await page.getByTestId('notes-mode-cards').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(3);
      await expect
        .poll(() =>
          page
            .locator('.thumb-button img')
            .first()
            .evaluate(
              (image) =>
                (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0
            )
        )
        .toBe(true);

      // 2) 一键导出素材包 + 提示词（写应用数据目录，不进 vault）
      await page.getByTestId('btn-promote-quick').click();
      await expect(page.getByTestId('afterclass-modal')).toBeVisible();
      await page.getByTestId('export-toggle').click();
      await page.getByTestId('export-subject').fill(SUBJECT);
      await page.getByTestId('export-course').fill(COURSE);
      await page.getByTestId('export-lesson').fill(LESSON);
      await page.getByTestId('export-submit').click();
      await expect(page.getByTestId('export-result')).toBeVisible({ timeout: 15_000 });
      const exportDir = (await page.locator('.export-result-path').textContent())?.trim() ?? '';
      expect(exportDir).toBe(path.join(userDataDir, 'exports', `${TODAY} ${LESSON}`));
      expect(fs.existsSync(path.join(exportDir, 'session.json'))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, 'transcript.md'))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, 'prompt.md'))).toBe(true);
      for (const card of storedAfterMigration) {
        expect(
          fs.existsSync(
            path.join(exportDir, 'assets', TODAY, `${card.id}${path.extname(card.image)}`)
          )
        ).toBe(true);
      }
      const session = JSON.parse(fs.readFileSync(path.join(exportDir, 'session.json'), 'utf8')) as {
        schema: string;
        counts: { cards: number };
        noteTargets: { note: string };
        cards: Array<{ anchor: string; transcript: unknown[] }>;
      };
      expect(session.schema).toBe('studydesk-material-v1');
      expect(session.counts.cards).toBe(3);
      expect(session.noteTargets).toEqual({ note: `notes/${SUBJECT}/${COURSE}/${LESSON}.md` });
      expect(
        session.cards.find((card) => card.anchor === '0:26')?.transcript.length ?? 0
      ).toBeGreaterThan(0);
      const promptText = fs.readFileSync(path.join(exportDir, 'prompt.md'), 'utf8');
      expect(promptText).toContain('一篇可以直接学习的 Markdown');
      expect(promptText).toContain(session.noteTargets.note);
      expect(promptText).toContain('studydesk://skills/video-notes/SKILL.md');
      expect(promptText).toContain('mark_task_distilled');
      expect(promptText).toContain(exportDir);
      const transcript = fs.readFileSync(path.join(exportDir, 'transcript.md'), 'utf8');
      expect(transcript).toContain('这是证据，不是成品笔记');
      expect(transcript).toContain('- [0:03] 中序遍历的口诀是,先遍历左子树,');

      await page.getByTestId('copy-prompt').click();
      await expect(page.getByTestId('toast').filter({ hasText: '提示词已复制' })).toBeVisible();
      const clipboardText = await app.evaluate(({ clipboard }) => clipboard.readText());
      expect(clipboardText).toContain('一篇可以直接学习的 Markdown');
      await page.getByTestId('afterclass-panel').scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '11-afterclass-export.png'));
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('afterclass-modal')).toHaveCount(0);

      // 导出素材包不污染 vault
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(cleanTree(vaultDir)).toEqual(['notes/']);

      // 3) 旧版预习和复习写回兼容性：保留引用图和历史文稿
      const receiver = migrated.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      receiverUrl = receiver.url;
      receiverToken = receiver.token;
      const apiHeaders = {
        'content-type': 'application/json',
        'x-studydesk-token': receiverToken
      };

      const slide3Card = storedAfterMigration.find((card) => card.anchor === '0:26');
      if (!slide3Card) throw new Error('slide 3 card missing');
      const assetStarted = performance.now();
      const assetResponse = await fetch(`${receiverUrl}/api/notes/asset`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          subject: SUBJECT,
          course: COURSE,
          assetPath: ASSET_PATH,
          base64: fs.readFileSync(storeFile(userDataDir, slide3Card.image)).toString('base64')
        })
      });
      const assetMs = Math.round((performance.now() - assetStarted) * 10) / 10;
      expect(assetResponse.status).toBe(200);
      expect(await assetResponse.json()).toMatchObject({
        ok: true,
        path: `notes/${SUBJECT}/${COURSE}/assets/${ASSET_PATH}`,
        link: `assets/${ASSET_PATH}`
      });

      const previewBody = fs.readFileSync(
        path.join(NOTES_FIXTURES_DIR, 'inorder-preview.md'),
        'utf8'
      );
      const reviewBody = fs.readFileSync(
        path.join(NOTES_FIXTURES_DIR, 'inorder-review.md'),
        'utf8'
      );
      const baseWrite = {
        subject: SUBJECT,
        course: COURSE,
        lesson: LESSON,
        organizedBy: ORGANIZER,
        sourceMaterial: `${TODAY} 素材包（3 张卡：0:03 / 0:14 / 0:26）`
      };

      const previewStarted = performance.now();
      const previewResponse = await fetch(`${receiverUrl}/api/notes/write`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ ...baseWrite, kind: 'preview', body: previewBody })
      });
      const previewMs = Math.round((performance.now() - previewStarted) * 10) / 10;
      expect(previewResponse.status).toBe(200);
      const previewResult = (await previewResponse.json()) as { ok: boolean; path: string };
      expect(previewResult).toMatchObject({ ok: true, path: PREVIEW_REL });

      const reviewStarted = performance.now();
      const reviewResponse = await fetch(`${receiverUrl}/api/notes/write`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ ...baseWrite, kind: 'review', body: reviewBody })
      });
      const reviewMs = Math.round((performance.now() - reviewStarted) * 10) / 10;
      expect(reviewResponse.status).toBe(200);
      const reviewResult = (await reviewResponse.json()) as { ok: boolean; path: string };
      expect(reviewResult).toMatchObject({ ok: true, path: REVIEW_REL });

      const duplicate = await fetch(`${receiverUrl}/api/notes/write`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({ ...baseWrite, kind: 'preview', body: previewBody })
      });
      expect(duplicate.status).toBe(409);

      // 4) UI 收到写回（fs.watch 刷新），vault 里只有成品笔记和一张知识图示
      await page.getByTestId('btn-promote-quick').click();
      await expect(page.getByTestId('afterclass-modal')).toBeVisible();
      await expect(page.getByTestId('notes-list')).toBeVisible({ timeout: 10_000 });
      const noteItems = page.locator('[data-testid="notes-list"] .note-item');
      await expect(noteItems).toHaveCount(2);
      await expect(page.getByTestId('notes-list')).toContainText('预习');
      await expect(page.getByTestId('notes-list')).toContainText('复习');
      const withNotes = await waitForSnapshot(app, (snap) => snap.state.notes.length === 2, {
        label: 'finished notes listed in app state'
      });
      expect(withNotes.state.notes.map((note) => note.kind).sort()).toEqual(['preview', 'review']);

      await page.getByTestId('afterclass-panel').scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      await callTest(app, 'captureWindow', path.join(SCREENSHOT_DIR, '12-afterclass-notes.png'));

      const previewAbs = path.join(vaultDir, ...PREVIEW_REL.split('/'));
      const reviewAbs = path.join(vaultDir, ...REVIEW_REL.split('/'));
      const previewRaw = fs.readFileSync(previewAbs, 'utf8');
      const reviewRaw = fs.readFileSync(reviewAbs, 'utf8');
      expect(previewRaw).toContain('studydesk: note');
      expect(previewRaw).toContain('kind: "预习"');
      expect(previewRaw).toContain(`course: "${COURSE}"`);
      expect(previewRaw).toContain(`organized_by: "${ORGANIZER}"`);
      expect(previewRaw).toContain('## 一页树');
      expect(previewRaw).toContain('inorder(root):');
      expect(previewRaw).toContain(`](assets/${ASSET_PATH})`);
      expect(previewRaw).toContain('[待证]');
      expect(previewRaw).not.toContain('老师原话');
      expect(previewRaw).not.toMatch(/\[0:\d{2}\]/);
      expect(reviewRaw).toContain('kind: "复习"');
      expect(reviewRaw).toContain('## 回忆骨架');
      expect(reviewRaw).toContain('t=0:26');
      expect(reviewRaw).toContain('## 方法');
      expect(reviewRaw).toContain('## 易错与辨析');
      expect(reviewRaw).toContain('## 未决项');
      expect(reviewRaw).toContain('ASR 错字不是老师讲错');
      expect(reviewRaw).toContain('整理归纳');

      const imageAbs = path.join(path.dirname(previewAbs), 'assets', ASSET_PATH);
      expect(fs.existsSync(imageAbs)).toBe(true);
      expect(pngSize(imageAbs).width).toBeGreaterThanOrEqual(740);

      const vaultCards = cleanTree(vaultDir);
      expect(vaultCards).toEqual(
        [
          'notes/',
          `notes/${SUBJECT}/`,
          `notes/${SUBJECT}/${COURSE}/`,
          `notes/${SUBJECT}/${COURSE}/${LESSON}-预习.md`,
          `notes/${SUBJECT}/${COURSE}/${LESSON}-复习.md`,
          `notes/${SUBJECT}/${COURSE}/assets/`,
          `notes/${SUBJECT}/${COURSE}/assets/${LESSON}/`,
          `notes/${SUBJECT}/${COURSE}/assets/${LESSON}/遍历示例.png`
        ].sort()
      );

      // 5) 证据：迁移前后文件树、成品笔记原文、Obsidian 替代预览（Chromium 渲染，非 Obsidian）
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '09-vault-tree-before.txt'),
        `vault/ · v0.1 迁移前（捕获台账也在 vault 里）\n${listFiles(LEGACY_SAMPLE_DIR).join('\n')}\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '10-vault-tree-after.txt'),
        `vault/ · v0.2 迁移 + 写回示例笔记后（素材不足示例，非验收产物；只有 notes/ 与一张知识图示）\n${listFiles(vaultDir).join('\n')}\n`,
        'utf8'
      );
      fs.writeFileSync(path.join(SCREENSHOT_DIR, '13-note-preview-raw.md'), previewRaw, 'utf8');
      fs.writeFileSync(path.join(SCREENSHOT_DIR, '14-note-review-raw.md'), reviewRaw, 'utf8');

      fs.rmSync(V02_SAMPLE_DIR, { recursive: true, force: true });
      fs.cpSync(vaultDir, V02_SAMPLE_DIR, { recursive: true });

      const cachedChromium = findCachedHeadlessShell();
      const browser = await chromium.launch({
        timeout: 30_000,
        ...(cachedChromium ? { executablePath: cachedChromium } : {})
      });
      try {
        const renders: Array<{
          name: string;
          markdown: string;
          rawAbs: string;
          label: string;
          outPng: string;
        }> = [
          {
            name: 'preview',
            markdown: previewRaw,
            rawAbs: previewAbs,
            label: PREVIEW_REL,
            outPng: path.join(SCREENSHOT_DIR, '15-note-preview-rendered.png')
          },
          {
            name: 'review',
            markdown: reviewRaw,
            rawAbs: reviewAbs,
            label: REVIEW_REL,
            outPng: path.join(SCREENSHOT_DIR, '16-note-review-rendered.png')
          }
        ];
        for (const item of renders) {
          const html = renderNoteHtml(item.markdown, {
            title: `${LESSON} · ${item.name === 'preview' ? '预习' : '复习'}`,
            banner: `Markdown 渲染预览（Chromium 离线渲染，非 Obsidian 实机；Obsidian 目检 blocked）· vault 内文件：${item.label}`,
            resolveImage: (src) => {
              const abs = path.resolve(path.dirname(item.rawAbs), src);
              if (!fs.existsSync(abs)) return null;
              return `data:image/png;base64,${fs.readFileSync(abs).toString('base64')}`;
            }
          });
          const htmlPath = path.join(tmpRoot, `note-${item.name}.html`);
          fs.writeFileSync(htmlPath, html, 'utf8');
          const previewPage = await browser.newPage({
            viewport: { width: 1100, height: 1400 },
            deviceScaleFactor: 2
          });
          await previewPage.goto(pathToFileURL(htmlPath).href, { timeout: 20_000 });
          await previewPage.screenshot({ path: item.outPng, fullPage: true });
          await previewPage.close();
        }
      } finally {
        await browser.close();
      }

      const notesListResponse = await fetch(`${receiverUrl}/api/notes/list`, {
        headers: { 'x-studydesk-token': receiverToken }
      });
      const notesList = (await notesListResponse.json()) as {
        notes: Array<{ relPath: string; kind: string }>;
      };
      fs.writeFileSync(
        path.join(SCREENSHOT_DIR, '17-notes-summary.json'),
        `${JSON.stringify(
          {
            flow: 'v0.1 vault ledger → migrate → private SQLite store → export pack → HTTP write-back',
            migration: migrated.diagnostics.migration,
            storePath: migrated.diagnostics.storePath,
            exporter: {
              dir: exportDir,
              files: fs.readdirSync(exportDir).sort(),
              sessionCards: session.counts.cards,
              promptCopied: clipboardText.includes('你是我的课程笔记整理助手')
            },
            writeBack: {
              asset: { path: `notes/${SUBJECT}/${COURSE}/assets/${ASSET_PATH}`, ms: assetMs },
              preview: { path: previewResult.path, ms: previewMs },
              review: { path: reviewResult.path, ms: reviewMs },
              duplicateStatus: duplicate.status,
              list: notesList.notes.map((note) => ({ relPath: note.relPath, kind: note.kind }))
            },
            organizer: ORGANIZER,
            organizerNote:
              '这两份是 v0.2 用 3 帧 / 30 秒素材手写的示例，已降级为 examples：素材不足、覆盖不完整，不再作为验收证据；本轮验收改用 docs/evidence/vpm-workflow/ 的 video-notes 工作流日志。',
            vaultTree: listFiles(vaultDir),
            obsidianVisualCheck:
              'blocked：本机未安装 Obsidian；替代证据为 raw markdown + 文件树 + Chromium 渲染预览',
            renderedPreviews: [
              'docs/evidence/screenshots/15-note-preview-rendered.png',
              'docs/evidence/screenshots/16-note-review-rendered.png'
            ]
          },
          null,
          2
        )}\n`,
        'utf8'
      );
    } finally {
      await app.close();
    }

    // 6) 重启：迁移不重复执行、卡片与成品笔记都在
    const relaunched = await launchApp({
      vaultDir,
      userDataDir,
      env: { STUDYDESK_NOW: NOW }
    });
    try {
      const afterRestart = await waitForSnapshot(
        relaunched.app,
        (snap) => snap.cards.length === 3 && snap.state.notes.length === 2,
        { label: 'cards and finished notes restored after restart' }
      );
      expect(afterRestart.diagnostics.migration).toMatchObject({
        legacy: false,
        imported: 0,
        notesKept: 2
      });
      expect(afterRestart.state.notes.map((note) => note.kind).sort()).toEqual([
        'preview',
        'review'
      ]);
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      await relaunched.page.getByTestId('btn-promote-quick').click();
      await expect(relaunched.page.getByTestId('afterclass-modal')).toBeVisible();
      await expect(relaunched.page.getByTestId('notes-list')).toBeVisible();
      await expect(relaunched.page.locator('[data-testid="notes-list"] .note-item')).toHaveCount(2);
      await relaunched.page.keyboard.press('Escape');
      const newReceiver = afterRestart.diagnostics.receiver;
      if (newReceiver) {
        const listResponse = await fetch(`${newReceiver.url}/api/notes/list`, {
          headers: { 'x-studydesk-token': newReceiver.token }
        });
        expect(listResponse.status).toBe(200);
      }
    } finally {
      await relaunched.app.close();
    }
  });
});
