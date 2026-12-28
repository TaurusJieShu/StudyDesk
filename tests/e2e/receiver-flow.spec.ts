import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@playwright/test';
import {
  launchApp,
  listFiles,
  readStoredCards,
  startCourseServer,
  storeFile,
  vaultLedgerLeftovers,
  waitForSnapshot,
  type CourseServer
} from './helpers';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

let courseServer: CourseServer;
let tmpRoot: string;
let vaultDir: string;
let userDataDir: string;

beforeAll(async () => {
  courseServer = await startCourseServer();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-receiver-'));
  vaultDir = path.join(tmpRoot, 'vault');
  userDataDir = path.join(tmpRoot, 'userdata');
});

afterAll(async () => {
  await courseServer.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('本地接收端（扩展捕获留口）', () => {
  test('HTTP JSON + HTTP 二进制落成与内嵌路径同构的卡片', async () => {
    const { app, page } = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    try {
      const withReceiver = await waitForSnapshot(
        app,
        (snap) => snap.diagnostics.receiver !== null,
        {
          timeoutMs: 15_000,
          label: 'receiver started'
        }
      );
      const receiver = withReceiver.diagnostics.receiver;
      if (!receiver) throw new Error('receiver missing');
      expect(receiver.port).toBeGreaterThan(0);
      expect(receiver.token.length).toBeGreaterThan(16);

      const denied = await fetch(`${receiver.url}/api/capture`, {
        method: 'POST',
        body: JSON.stringify({ image: PNG_DATA_URL })
      });
      expect(denied.status).toBe(401);

      const jsonCapture = await fetch(`${receiver.url}/api/capture?token=${receiver.token}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'chrome-extension://studydesk-test'
        },
        body: JSON.stringify({
          url: 'https://www.icourse163.org/course/ZJU-199001?tid=1',
          title: '数据结构 · 第 12 讲（扩展捕获）',
          t: 42.5,
          rect: {
            css: { x: 10, y: 20, width: 400, height: 225 },
            output: { width: 800, height: 450 },
            dpr: 2,
            scaleX: 2,
            scaleY: 2,
            scaleMismatch: false,
            clippedByScreenshot: false
          },
          image: PNG_DATA_URL,
          captions: [
            { from: 40, to: 42, text: '先遍历左子树' },
            { from: 42, to: 44, text: '再访问根节点' }
          ],
          source: 'extension-offscreen-audio',
          transport: 'http-json',
          label: 'e2e-json'
        })
      });
      expect(jsonCapture.status).toBe(200);
      const jsonResult = (await jsonCapture.json()) as {
        ok: boolean;
        cardId: string;
        anchor: string;
      };
      expect(jsonResult.ok).toBe(true);
      expect(jsonResult.anchor).toBe('0:42');

      const meta = encodeURIComponent(
        JSON.stringify({
          url: 'https://www.bilibili.com/video/BV1cmUUzLEoY/',
          title: 'B 站课程（扩展二进制音频）',
          t: 12,
          rect: {
            css: { width: 320, height: 180 },
            output: { width: 640, height: 360 },
            dpr: 2,
            scaleX: 2,
            scaleY: 2,
            scaleMismatch: false,
            clippedByScreenshot: false
          },
          image: PNG_DATA_URL,
          captions: [{ from: 10, text: '中序遍历' }],
          source: 'extension-binary'
        })
      );
      const fakeWebm = Buffer.from('1a45dfa3-webm-audio-bytes', 'utf8');
      const binaryCapture = await fetch(
        `${receiver.url}/api/capture/binary?token=${receiver.token}`,
        {
          method: 'POST',
          headers: { 'content-type': 'audio/webm', 'x-studydesk-meta': meta },
          body: fakeWebm
        }
      );
      expect(binaryCapture.status).toBe(200);

      const afterExtension = await waitForSnapshot(app, (snap) => snap.cards.length === 2, {
        label: 'extension cards saved'
      });
      const [first, second] = afterExtension.cards;
      expect(first?.source).toBe('extension');
      expect(first?.captions).toEqual(['[0:40] 先遍历左子树', '[0:42] 再访问根节点']);
      // 有字幕时优先用字幕自带的标点与断句作为「老师原话」证据
      expect(first?.transcript).toEqual([
        { time: 40, text: '先遍历左子树' },
        { time: 42, text: '再访问根节点' }
      ]);
      expect(first?.course).toContain('数据结构');
      expect(first?.anchorSeconds).toBe(42);
      expect(first?.audio).toBeNull();
      expect(second?.source).toBe('extension');
      expect(second?.audio).toBe(`audio/${second?.day}/${second?.id}.webm`);
      expect(afterExtension.diagnostics.lastExtensionCapture?.transport).toBe('http-binary');
      expect(afterExtension.diagnostics.lastExtensionCapture?.audioBytes).toBe(fakeWebm.length);
      expect(afterExtension.diagnostics.lastExtensionCapture?.rect.dpr).toBe(2);
      expect(afterExtension.diagnostics.lastExtensionCapture?.rect.scaleMismatch).toBe(false);

      // 与内嵌卡片同构：同一个 SQLite 表、同一种 Store 资产路径；台账不进 vault
      const stored = readStoredCards(userDataDir);
      expect(stored).toHaveLength(2);
      expect(stored[0]).toMatchObject({
        id: first!.id,
        source: 'extension',
        anchor: '0:42',
        audio: null,
        captions: ['[0:40] 先遍历左子树', '[0:42] 再访问根节点'],
        transcript: [
          { time: 40, text: '先遍历左子树' },
          { time: 42, text: '再访问根节点' }
        ]
      });
      expect(stored[1]).toMatchObject({
        id: second!.id,
        source: 'extension',
        audio: `audio/${second!.day}/${second!.id}.webm`
      });
      expect(fs.existsSync(storeFile(userDataDir, first!.image))).toBe(true);
      expect(fs.existsSync(storeFile(userDataDir, second!.image))).toBe(true);
      expect(fs.existsSync(storeFile(userDataDir, second!.audio!))).toBe(true);
      expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
      expect(listFiles(vaultDir)).toEqual(['notes/']);

      // 素材读取接口给外部整理 Agent 的是同一批 store 素材
      const sessionResponse = await fetch(`${receiver.url}/api/notes/session`, {
        headers: { 'x-studydesk-token': receiver.token }
      });
      expect(sessionResponse.status).toBe(200);
      const session = (await sessionResponse.json()) as {
        ok: boolean;
        material: {
          schema: string;
          counts: { cards: number };
          cards: Array<{ id: string; source: string }>;
        };
      };
      expect(session.material.schema).toBe('studydesk-material-v1');
      expect(session.material.counts.cards).toBe(2);
      expect(session.material.cards.map((card) => card.source)).toEqual(['extension', 'extension']);

      await page.getByTestId('notes-mode-cards').click();
      await expect(page.locator('[data-testid="card"]')).toHaveCount(2);
      await expect(page.getByTestId('tonight-count')).toContainText('2');
    } finally {
      await app.close();
    }
  });
});
