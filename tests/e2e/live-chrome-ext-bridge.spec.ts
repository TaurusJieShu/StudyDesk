import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  launchApp,
  listFiles,
  readStoredCards,
  REPO_ROOT,
  snapshot,
  startCourseServer,
  vaultLedgerLeftovers,
  waitForSnapshot
} from './helpers';

const EXTENSION_DIR = path.join(REPO_ROOT, 'extension');
const LOG_PREFIX = '[live-chrome-ext]';
const MAX_STEP_TIMEOUT_MS = 20_000;

const logs: string[] = [];

function log(message: string): void {
  const line = `${LOG_PREFIX} ${message}`;
  logs.push(line);
  console.log(line);
}

function numericRevision(name: string): number {
  const match = /^chromium-(\d+)$/.exec(name);
  return match ? Number(match[1]) : -1;
}

/**
 * Playwright's bundled chromium revision may not match what is cached on the
 * machine (the task pins chromium-1255), so resolve an installed full Chromium
 * (not headless shell — MV3 extensions need a full/new-headless build).
 * New headless keeps the run silent; set STUDYDESK_E2E_HEADFUL_CHROME=1 to debug.
 */
function resolveChromiumExecutable(): string {
  const fromEnv = process.env.STUDYDESK_E2E_CHROMIUM;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const candidates: string[] = [];
  try {
    candidates.push(chromium.executablePath());
  } catch {
    // No default executable for this Playwright build; fall through to cache scan.
  }
  const home = os.homedir();
  const cacheRoots =
    process.platform === 'darwin'
      ? [path.join(home, 'Library', 'Caches', 'ms-playwright')]
      : process.platform === 'win32'
        ? [
            path.join(
              process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'),
              'ms-playwright'
            )
          ]
        : [path.join(home, '.cache', 'ms-playwright')];
  for (const root of cacheRoots) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    const revisions = entries
      .filter((entry) => /^chromium-\d+$/.test(entry))
      .sort((left, right) => numericRevision(right) - numericRevision(left));
    for (const revision of revisions) {
      if (process.platform === 'darwin') {
        candidates.push(
          path.join(
            root,
            revision,
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing'
          ),
          path.join(
            root,
            revision,
            'chrome-mac',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing'
          ),
          path.join(root, revision, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
        );
      } else if (process.platform === 'win32') {
        candidates.push(path.join(root, revision, 'chrome-win', 'chrome.exe'));
      } else {
        candidates.push(path.join(root, revision, 'chrome-linux', 'chrome'));
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    '未找到可加载 MV3 扩展的 Chromium（可设置 STUDYDESK_E2E_CHROMIUM 指向 Chrome for Testing 可执行文件）'
  );
}

async function waitForPopupPage(
  context: BrowserContext,
  expectedUrlPrefix: string,
  timeoutMs: number
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = context
      .pages()
      .find((candidate) => candidate.url().startsWith(expectedUrlPrefix));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`扩展页面没有出现：${expectedUrlPrefix}`);
}

test('真实 Chrome MV3 扩展 ↔ 真实 StudyDesk Electron 全链路（健康检查/抓帧字幕/高亮批注/Cookie/promote）', async () => {
  const courseServer = await startCourseServer();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-e2e-chrome-ext-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const userDataDir = path.join(tmpRoot, 'userdata');
  const chromeProfile = path.join(tmpRoot, 'chrome-profile');
  const chromeHome = path.join(tmpRoot, 'chrome-home');
  fs.mkdirSync(chromeProfile, { recursive: true });
  fs.mkdirSync(chromeHome, { recursive: true });
  const pageErrors: string[] = [];
  logs.length = 0;

  let context: BrowserContext | null = null;
  let electronApp: Awaited<ReturnType<typeof launchApp>> | null = null;
  try {
    const launched = await launchApp({ vaultDir, userDataDir, courseUrl: courseServer.url });
    electronApp = launched;
    const { app, page } = launched;
    page.on('pageerror', (error) => pageErrors.push(error.message));

    const ready = await waitForSnapshot(app, (snap) => snap.diagnostics.receiver !== null, {
      timeoutMs: MAX_STEP_TIMEOUT_MS,
      label: 'StudyDesk receiver ready'
    });
    const receiver = ready.diagnostics.receiver;
    if (!receiver) throw new Error('receiver missing');
    const receiverToken = receiver.token;
    expect(receiverToken.length).toBeGreaterThan(16);
    expect(ready.state.chromeBridge.extensionAvailable).toBe(true);
    expect(ready.state.chromeBridge.extensionDir).toBe(EXTENSION_DIR);
    expect(ready.state.chromeBridge.connected).toBe(false);
    log(`StudyDesk 真机启动: receiver=${receiver.url}（token 不打印）`);

    const executablePath = resolveChromiumExecutable();
    context = await chromium.launchPersistentContext(chromeProfile, {
      headless: process.env.STUDYDESK_E2E_HEADFUL_CHROME !== '1',
      executablePath,
      env: { ...process.env, HOME: chromeHome },
      viewport: { width: 1280, height: 800 },
      args: [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        '--autoplay-policy=no-user-gesture-required',
        '--mute-audio',
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    });
    context.setDefaultTimeout(15_000);
    const browserVersion = context.browser()?.version() ?? 'unknown';
    log(`真实 Chromium ${browserVersion}（独立临时 userDataDir，非用户真实 Profile）`);

    let worker = context.serviceWorkers()[0];
    if (!worker)
      worker = await context.waitForEvent('serviceworker', { timeout: MAX_STEP_TIMEOUT_MS });
    const extensionId = new URL(worker.url()).host;
    const manifestVersion = await worker.evaluate(() => chrome.runtime.getManifest().version);
    // v0.7.10 aligns extension manifest version with package.json (0.7.10).
    expect(manifestVersion).toBe('0.7.10');
    log(`MV3 扩展已加载: id=${extensionId} v${manifestVersion} serviceWorker=${worker.url()}`);

    // 1) 配置只写 chrome.storage.local（与 Popup「保存并检测」同键），不打印 token。
    await worker.evaluate(
      async (settings) => {
        await chrome.storage.local.set({ sd_settings: settings });
      },
      { receiverUrl: receiver.url, token: receiverToken }
    );
    const storedShape = await worker.evaluate(async () => {
      const raw = await chrome.storage.local.get('sd_settings');
      const settings = raw && typeof raw.sd_settings === 'object' ? raw.sd_settings : null;
      return settings
        ? {
            hasUrl: typeof settings.receiverUrl === 'string',
            hasToken: typeof settings.token === 'string' && settings.token.length > 0
          }
        : null;
    });
    expect(storedShape).toEqual({ hasUrl: true, hasToken: true });
    log('已通过 extension service worker 写入 chrome.storage.local(sd_settings)；token 不打印');

    // 2) 真实 Chrome 打开课程页，并注入 <track> 字幕（本地 fixture 没有字幕轨）。
    const coursePage = context.pages()[0] ?? (await context.newPage());
    coursePage.setDefaultTimeout(15_000);
    await coursePage.goto(courseServer.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await coursePage.waitForFunction(
      () => {
        const video = document.querySelector('video');
        return Boolean(video) && (video as HTMLVideoElement).readyState >= 1;
      },
      undefined,
      { timeout: MAX_STEP_TIMEOUT_MS }
    );
    await coursePage.evaluate(() => {
      const vtt = [
        'WEBVTT',
        '',
        '00:00.000 --> 00:04.000',
        '中序遍历：先左子树',
        '',
        '00:04.000 --> 00:08.000',
        '再访问根节点，最后右子树',
        ''
      ].join('\n');
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = 'E2E 字幕';
      track.srclang = 'zh';
      track.default = true;
      track.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      const video = document.querySelector('video');
      if (!video) throw new Error('video missing');
      video.appendChild(track);
    });
    await coursePage.waitForFunction(
      () => {
        const video = document.querySelector('video');
        const track = video ? video.textTracks[0] : null;
        return Boolean(track) && track.cues !== null && track.cues.length >= 2;
      },
      undefined,
      { timeout: MAX_STEP_TIMEOUT_MS }
    );
    await coursePage.evaluate(async () => {
      const video = document.querySelector('video');
      if (!video) return;
      try {
        await video.play();
      } catch {
        // 播放由 --autoplay-policy=no-user-gesture-required 允许；失败不影响抓帧。
      }
    });
    await coursePage
      .waitForFunction(
        () => {
          const video = document.querySelector('video');
          return Boolean(video) && video.currentTime > 0.5;
        },
        undefined,
        { timeout: 10_000 }
      )
      .catch(() => undefined);
    log('真实 Chrome 已打开 courseServer 课程页，并注入 2 条 <track> 字幕供扩展真实提取');

    const courseTabId = await worker.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const found = tabs.find((tab) => tab.url === url);
      return found ? (found.id ?? null) : null;
    }, courseServer.url);
    expect(courseTabId).toBeTruthy();

    // 3) 打开真实扩展 popup（后台标签页），让 popup 自己走 probeConnection → /api/health + /api/tasks。
    const popupUrl = `chrome-extension://${extensionId}/popup.html`;
    await worker.evaluate(async (url) => {
      await chrome.tabs.create({ url, active: false });
    }, popupUrl);
    const popupPage = await waitForPopupPage(context, popupUrl, MAX_STEP_TIMEOUT_MS);
    popupPage.setDefaultTimeout(15_000);
    await popupPage.waitForLoadState('domcontentloaded');
    await expect(popupPage.locator('#connBadgeText')).toHaveText('已连接', {
      timeout: MAX_STEP_TIMEOUT_MS
    });
    const connDetail = await popupPage.locator('#connDetail').innerText();
    expect(connDetail).toContain('令牌有效');
    await expect(popupPage.locator('#pageName')).toContainText('二叉树的中序遍历', {
      timeout: MAX_STEP_TIMEOUT_MS
    });
    const popupText = await popupPage.locator('body').innerText();
    expect(popupText.includes(receiverToken)).toBe(false);
    log(`扩展 popup 真实访问 /api/health + /api/tasks: ${connDetail.trim()}（页面文本不含 token）`);

    // 4) 网页高亮 + 批注：走 content.js 页面工具 → background SD_BG_SYNC_ANNOTATION → receiver。
    const showTools = await popupPage.evaluate(
      (tabId) => chrome.runtime.sendMessage({ type: 'SD_BG_SHOW_TOOLS', tabId }),
      courseTabId
    );
    expect(showTools).toMatchObject({ ok: true });
    await coursePage.locator('[data-studydesk-tools]').waitFor({
      state: 'attached',
      timeout: MAX_STEP_TIMEOUT_MS
    });

    const selectElementText = async (selector: string): Promise<void> => {
      await coursePage.evaluate((target) => {
        const element = document.querySelector(target);
        if (!element) throw new Error(`missing element ${target}`);
        const range = document.createRange();
        range.selectNodeContents(element);
        const selection = window.getSelection();
        if (!selection) throw new Error('selection unavailable');
        selection.removeAllRanges();
        selection.addRange(range);
      }, selector);
      await coursePage.waitForTimeout(200);
    };

    await selectElementText('.lecture-kicker');
    await expect(coursePage.locator('[data-role="quote"]')).toContainText('第 12 讲', {
      timeout: 10_000
    });
    await coursePage.locator('[data-action="amber"]').click({ timeout: 10_000 });
    await expect(coursePage.locator('[data-role="status"]')).toContainText('已标黄并同步到学习台', {
      timeout: MAX_STEP_TIMEOUT_MS
    });
    const withHighlight = await waitForSnapshot(app, (snap) => snap.state.annotations.length >= 1, {
      timeoutMs: MAX_STEP_TIMEOUT_MS,
      label: 'highlight annotation synced'
    });
    const highlight = withHighlight.state.annotations[0];
    if (!highlight) throw new Error('highlight annotation missing');
    expect(highlight).toMatchObject({
      kind: 'highlight',
      color: 'amber',
      url: courseServer.url,
      quote: '第 12 讲 · 树与二叉树'
    });
    expect(highlight.id).toMatch(/^ann-[0-9a-f-]+$/);
    log(
      `网页高亮已落 AnnotationStore: id=${highlight.id} kind=${highlight.kind} quote=${JSON.stringify(highlight.quote)}`
    );

    await selectElementText('h1');
    await expect(coursePage.locator('[data-role="quote"]')).toContainText('12.2 二叉树的中序遍历', {
      timeout: 10_000
    });
    await coursePage.locator('[data-role="note"]').fill('中序遍历口诀：左 → 根 → 右');
    await coursePage.locator('[data-action="annotate"]').click({ timeout: 10_000 });
    await expect(coursePage.locator('[data-role="status"]')).toContainText('已批注并同步到学习台', {
      timeout: MAX_STEP_TIMEOUT_MS
    });
    const withNoteAnnotation = await waitForSnapshot(
      app,
      (snap) => snap.state.annotations.length >= 2,
      { timeoutMs: MAX_STEP_TIMEOUT_MS, label: 'note annotation synced' }
    );
    const noteAnnotation = withNoteAnnotation.state.annotations.find(
      (item) => item.kind === 'note'
    );
    if (!noteAnnotation) throw new Error('note annotation missing');
    expect(noteAnnotation.comment).toBe('中序遍历口诀：左 → 根 → 右');
    expect(noteAnnotation.quote).toContain('12.2 二叉树的中序遍历');
    log(
      `网页批注已落 AnnotationStore: id=${noteAnnotation.id} kind=${noteAnnotation.kind} comment=${JSON.stringify(noteAnnotation.comment)}`
    );

    const afterAnnotation = await waitForSnapshot(
      app,
      (snap) => snap.state.chromeBridge.connected,
      {
        timeoutMs: 10_000,
        label: 'chromeBridge.connected after extension data sync'
      }
    );
    expect(afterAnnotation.state.chromeBridge.lastSeenAt).toBeTruthy();
    log(
      `chromeBridge 状态: connected=${afterAnnotation.state.chromeBridge.connected} lastSeenAt=${afterAnnotation.state.chromeBridge.lastSeenAt}`
    );

    // 5) Cookie 同步：扩展页面用真实 lib/settings.js + lib/api.js 发 POST /api/browser/cookies。
    const cookieValue = 'ok-1';
    const cookiePayload = {
      origin: new URL(courseServer.url).origin,
      url: courseServer.url,
      source: 'chrome-extension',
      cookies: [
        {
          name: 'studydesk_live_probe',
          value: cookieValue,
          domain: '127.0.0.1',
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'unspecified'
        }
      ]
    };
    const cookieRes = await popupPage.evaluate(async (payload) => {
      const settingsModule = await import(chrome.runtime.getURL('lib/settings.js'));
      const apiModule = await import(chrome.runtime.getURL('lib/api.js'));
      const settings = await settingsModule.loadSettings();
      const result = await apiModule.apiRequest(settings, '/api/browser/cookies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: 20000
      });
      const body = result.json && typeof result.json === 'object' ? result.json : {};
      return {
        ok: result.ok,
        status: result.status,
        imported: body.imported,
        skipped: body.skipped,
        domain: body.domain
      };
    }, cookiePayload);
    expect(cookieRes).toEqual({
      ok: true,
      status: 200,
      imported: 1,
      skipped: 0,
      domain: '127.0.0.1'
    });
    log(
      `扩展 → POST /api/browser/cookies: imported=${cookieRes.imported} skipped=${cookieRes.skipped} domain=${cookieRes.domain}（value 不打印）`
    );

    const partitionCookie = await app.evaluate(
      async ({ session }, target) => {
        const courseSession = session.fromPartition('persist:course');
        const cookies = await courseSession.cookies.get({ url: target.url });
        const found = cookies.find((cookie) => cookie.name === 'studydesk_live_probe');
        return found
          ? {
              found: true,
              domain: found.domain,
              path: found.path,
              valueMatches: found.value === target.expectedValue
            }
          : { found: false, domain: '', path: '', valueMatches: false };
      },
      { url: courseServer.url, expectedValue: cookieValue }
    );
    expect(partitionCookie).toEqual({
      found: true,
      domain: '127.0.0.1',
      path: '/',
      valueMatches: true
    });
    const withCookie = await waitForSnapshot(
      app,
      (snap) => snap.state.chromeBridge.syncedDomains.includes('127.0.0.1'),
      { timeoutMs: 10_000, label: 'chromeBridge.syncedDomains includes 127.0.0.1' }
    );
    expect(withCookie.state.browserNav.cookieSource).toBe('chrome-synced');
    expect(withCookie.state.browserNav.cookieCount).toBeGreaterThanOrEqual(1);
    log(
      `Electron persist:course Cookie 已查到: domain=${partitionCookie.domain} path=${partitionCookie.path} valueMatches=${partitionCookie.valueMatches}; syncedDomains=${JSON.stringify(withCookie.state.chromeBridge.syncedDomains)} cookieSource=${withCookie.state.browserNav.cookieSource} cookieCount=${withCookie.state.browserNav.cookieCount}`
    );

    // 6) 扩展真实抓帧 + 字幕 → POST /api/capture。
    // 说明：chrome.tabs.captureVisibleTab 需要 activeTab（只能由用户点工具栏图标授予；
    // 自动化环境无法获得 OS 焦点，action.openPopup 报 "Could not find an active browser window"），
    // 因此按任务书允许的「扩展内部 API 调用路径」：对真实课程页取真实截图，由扩展 content script
    // 真实提取字幕，再走 background 的 SD_BG_REGION_CAPTURE_DONE → apiRequest('/api/capture')。
    await coursePage.locator('button[data-action="captions"]').click({ timeout: 10_000 });
    await expect(coursePage.locator('[data-role="status"]')).toContainText('已抓取 2 条字幕', {
      timeout: MAX_STEP_TIMEOUT_MS
    });
    const captionResult = await popupPage.evaluate(
      (tabId) =>
        chrome.tabs.sendMessage(tabId, {
          type: 'SD_CONTENT_EXTRACT_CAPTIONS',
          opts: { deep: true, waitMs: 400, openMenu: false }
        }),
      courseTabId
    );
    expect(captionResult).toMatchObject({ ok: true, captionCount: 2, status: 'ok' });
    const pageInfoResult = await popupPage.evaluate(
      (tabId) =>
        chrome.tabs.sendMessage(tabId, {
          type: 'SD_CONTENT_PAGE_INFO',
          warmCaptions: false,
          includeCaptions: false
        }),
      courseTabId
    );
    expect(pageInfoResult?.ok).toBe(true);
    const pageInfo = pageInfoResult.info;
    const viewport = pageInfo.viewport;
    const dprValue = Number(pageInfo.dpr) || 1;
    const screenshot = await coursePage.screenshot({ type: 'jpeg', quality: 82 });
    const capturePayload = {
      label: 'live-e2e-region',
      source: 'extension',
      transport: 'http-json',
      url: pageInfo.url || courseServer.url,
      title: pageInfo.title || (await coursePage.title()),
      t: typeof pageInfo.t === 'number' ? pageInfo.t : 0,
      rect: {
        css: { x: 0, y: 0, width: viewport.width, height: viewport.height },
        viewport,
        dpr: dprValue,
        output: {
          width: Math.round(viewport.width * dprValue),
          height: Math.round(viewport.height * dprValue)
        },
        scaleX: 1,
        scaleY: 1,
        scaleMismatch: false,
        clippedByScreenshot: false
      },
      image: `data:image/jpeg;base64,${screenshot.toString('base64')}`,
      pngBytes: screenshot.length,
      captions: captionResult.captions,
      pageInfo: {
        url: pageInfo.url,
        title: pageInfo.title,
        t: pageInfo.t,
        duration: pageInfo.duration,
        paused: pageInfo.paused
      },
      note: 'w7 真机联调：真实 Chrome 课程页截图 + content script 字幕'
    };
    const captureRes = await popupPage.evaluate(
      (payload) => chrome.runtime.sendMessage({ type: 'SD_BG_REGION_CAPTURE_DONE', payload }),
      capturePayload
    );
    expect(captureRes).toMatchObject({ ok: true, label: 'live-e2e-region' });
    expect(captureRes.cardId).toBeTruthy();
    log(
      `扩展内部真实抓帧链路完成: content script 字幕 ${captionResult.captionCount} 条 + ${screenshot.length} B JPEG → SD_BG_REGION_CAPTURE_DONE → POST /api/capture → cardId=${captureRes.cardId} anchor=${captureRes.anchor}`
    );

    const withCard = await waitForSnapshot(
      app,
      (snap) => snap.cards.some((card) => card.source === 'extension'),
      { timeoutMs: MAX_STEP_TIMEOUT_MS, label: 'extension capture card saved' }
    );
    const extensionCard = withCard.cards.find((card) => card.source === 'extension');
    if (!extensionCard) throw new Error('extension card missing');
    expect(extensionCard.captions.length).toBeGreaterThanOrEqual(2);
    expect(extensionCard.captions[0]).toContain('[0:00] 中序遍历：先左子树');
    expect(extensionCard.captions[1]).toContain('[0:04] 再访问根节点，最后右子树');
    expect(extensionCard.transcript.length).toBe(2);
    expect(extensionCard.courseUrl).toBe(courseServer.url);
    expect(extensionCard.width).toBeGreaterThan(0);
    expect(extensionCard.height).toBeGreaterThan(0);
    expect(extensionCard.imageUrl.startsWith('studydesk-asset://vault/')).toBe(true);
    log(
      `真实扩展抓帧 + 字幕已落卡: cardId=${extensionCard.id} source=${extensionCard.source} size=${extensionCard.width}x${extensionCard.height} captions=${extensionCard.captions.length} anchor=${extensionCard.anchorSeconds}s`
    );

    const storedCards = readStoredCards(userDataDir);
    expect(storedCards).toHaveLength(1);
    expect(storedCards[0]).toMatchObject({
      id: extensionCard.id,
      source: 'extension',
      transcriptSource: 'captions'
    });
    expect(storedCards[0]?.course).toBe(pageInfo.title);
    await page.getByTestId('notes-mode-cards').click();
    await expect(page.getByTestId('card')).toHaveCount(1, { timeout: MAX_STEP_TIMEOUT_MS });
    await expect(page.getByTestId('card').locator('.source-pill')).toHaveText('Chrome');
    await expect(page.getByTestId('card')).toContainText('[0:00] 中序遍历：先左子树');
    log('StudyDesk 主界面卡片展示来源标记「Chrome」');

    // 7) promote：扩展真实 SD_BG_AUTO_PROMOTE 处理器 → POST /api/tasks/promote → TaskStore + UI。
    // activeTab 不可自动授予，这里用真实抓帧结果回填一次「已停止的自动截图会话」状态。
    await worker.evaluate(
      async (state) => {
        await chrome.storage.local.set({ sd_auto_capture: state });
      },
      {
        active: false,
        sessionId: 1,
        tabId: courseTabId,
        windowId: 0,
        url: courseServer.url,
        title: pageInfo.title || (await coursePage.title()),
        intervalSeconds: 3,
        startedAt: new Date().toISOString(),
        stoppedAt: new Date().toISOString(),
        lastCaptureAt: new Date().toISOString(),
        capturedFrames: 1,
        failedFrames: 0,
        lastError: null,
        lastCardId: captureRes.cardId,
        lastAnchor: captureRes.anchor,
        cardIds: [captureRes.cardId],
        promotedAt: null,
        promotedTaskId: null
      }
    );
    const promoteRes = await popupPage.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SD_BG_AUTO_PROMOTE' })
    );
    expect(promoteRes).toMatchObject({ ok: true });
    const withTask = await waitForSnapshot(app, (snap) => snap.state.tasks.length >= 1, {
      timeoutMs: MAX_STEP_TIMEOUT_MS,
      label: 'promoted distill task created'
    });
    const task = withTask.state.tasks[0];
    if (!task) throw new Error('promoted task missing');
    expect(task).toMatchObject({
      kind: 'web_distill',
      status: 'ready_for_agent',
      title: '12.2 二叉树的中序遍历 · 数据结构（第 3 版） · Web 自动截图蒸馏'
    });
    expect(task.packId).toMatch(/^[0-9a-f]{32}$/);
    expect(task.frameCount).toBeGreaterThanOrEqual(1);
    expect(promoteRes.task).toMatchObject({ id: task.id, status: 'ready_for_agent' });
    log(
      `扩展 SD_BG_AUTO_PROMOTE → POST /api/tasks/promote: taskId=${task.id} kind=${task.kind} status=${task.status} packId=${task.packId} frames=${task.frameCount}`
    );

    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId('tasks-module')).toBeVisible({ timeout: MAX_STEP_TIMEOUT_MS });
    // v0.7.5 human-summary queue hides the raw " · Web 自动截图蒸馏" suffix from the displayed title.
    await expect(page.getByTestId('distill-task-list')).toContainText('12.2 二叉树的中序遍历');
    await expect(page.getByTestId('distill-task-list')).not.toContainText('Web 自动截图蒸馏');
    await expect(page.getByTestId('distill-task-list')).toContainText('待蒸馏');
    await expect(page.getByTestId('distill-task-list')).toContainText('Web 蒸馏');
    log('StudyDesk 待蒸馏队列 UI 已显示扩展 promote 的任务');

    // 7b) 回归（本轮修复）：真实页面标题 > 90 字符时，扩展 promote 仍应匹配已截卡片。
    // 卡片 course 由 cleanTitle 截断到 90 字符，而扩展 promote 发送原始 document.title。
    const longTitle = `${'数据结构 · 中序遍历课堂实录'.repeat(6)} · 第 12 讲`;
    expect(longTitle.length).toBeGreaterThan(90);
    await coursePage.evaluate((title) => {
      document.title = title;
    }, longTitle);
    const longPageInfoResult = await popupPage.evaluate(
      (tabId) =>
        chrome.tabs.sendMessage(tabId, {
          type: 'SD_CONTENT_PAGE_INFO',
          warmCaptions: false,
          includeCaptions: false
        }),
      courseTabId
    );
    expect(longPageInfoResult?.ok).toBe(true);
    const longPageInfo = longPageInfoResult.info;
    // v0.8 1-screen popup: SD_CONTENT_PAGE_INFO keeps the full document.title in `rawTitle`
    // and returns the cleaned lesson title capped at 90 chars in `title`.
    expect(longPageInfo.rawTitle).toBe(longTitle);
    expect(longPageInfo.title).toBe(longTitle.replace(/\s+/g, ' ').trim().slice(0, 90));
    expect(longPageInfo.title.length).toBeLessThanOrEqual(90);
    const longScreenshot = await coursePage.screenshot({ type: 'jpeg', quality: 82 });
    const longCaptureRes = await popupPage.evaluate(
      (payload) => chrome.runtime.sendMessage({ type: 'SD_BG_REGION_CAPTURE_DONE', payload }),
      {
        label: 'live-e2e-long-title',
        source: 'extension',
        transport: 'http-json',
        url: courseServer.url,
        title: longPageInfo.title,
        t: typeof longPageInfo.t === 'number' ? longPageInfo.t : 0,
        rect: {
          css: {
            x: 0,
            y: 0,
            width: longPageInfo.viewport.width,
            height: longPageInfo.viewport.height
          },
          viewport: longPageInfo.viewport,
          dpr: Number(longPageInfo.dpr) || 1,
          output: {
            width: Math.round(longPageInfo.viewport.width * (Number(longPageInfo.dpr) || 1)),
            height: Math.round(longPageInfo.viewport.height * (Number(longPageInfo.dpr) || 1))
          },
          scaleX: 1,
          scaleY: 1,
          scaleMismatch: false,
          clippedByScreenshot: false
        },
        image: `data:image/jpeg;base64,${longScreenshot.toString('base64')}`,
        pngBytes: longScreenshot.length,
        captions: []
      }
    );
    expect(longCaptureRes).toMatchObject({ ok: true, label: 'live-e2e-long-title' });
    const withLongCard = await waitForSnapshot(app, (snap) => snap.cards.length === 2, {
      timeoutMs: MAX_STEP_TIMEOUT_MS,
      label: 'long-title extension card saved'
    });
    const longCard = withLongCard.cards.find((card) => card.id === longCaptureRes.cardId);
    const expectedStoredCourse = longTitle.replace(/\s+/g, ' ').trim().slice(0, 90);
    expect(longCard?.course).toBe(expectedStoredCourse);
    await worker.evaluate(
      async (state) => {
        await chrome.storage.local.set({ sd_auto_capture: state });
      },
      {
        active: false,
        sessionId: 2,
        tabId: courseTabId,
        windowId: 0,
        url: courseServer.url,
        title: longTitle,
        intervalSeconds: 3,
        startedAt: new Date().toISOString(),
        stoppedAt: new Date().toISOString(),
        lastCaptureAt: new Date().toISOString(),
        capturedFrames: 1,
        failedFrames: 0,
        lastError: null,
        lastCardId: longCaptureRes.cardId,
        lastAnchor: longCaptureRes.anchor,
        cardIds: [longCaptureRes.cardId],
        promotedAt: null,
        promotedTaskId: null
      }
    );
    const longPromoteRes = await popupPage.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SD_BG_AUTO_PROMOTE' })
    );
    expect(longPromoteRes).toMatchObject({ ok: true });
    const withSecondTask = await waitForSnapshot(app, (snap) => snap.state.tasks.length === 2, {
      timeoutMs: MAX_STEP_TIMEOUT_MS,
      label: 'long-title promote created second task'
    });
    const longTitleTask = withSecondTask.state.tasks.find(
      (item) => item.id === (longPromoteRes.task as { id?: string } | undefined)?.id
    );
    expect(longTitleTask).toMatchObject({
      kind: 'web_distill',
      status: 'ready_for_agent',
      course: expectedStoredCourse
    });
    log(
      `长标题回归通过: rawTitle=${longTitle.length} 字符 → 卡片 course=${expectedStoredCourse.length} 字符 → 扩展 promote 成功 taskId=${longTitleTask?.id}`
    );

    // 8) 收尾：崩溃报告 / Vault 纯净 / 无 token 或 Cookie 值泄露。
    const finalSnap = await snapshot(app);
    expect(finalSnap.diagnostics.crashReports).toEqual([]);
    expect(vaultLedgerLeftovers(vaultDir)).toEqual([]);
    expect(listFiles(vaultDir)).toEqual(['notes/']);
    expect(pageErrors).toEqual([]);
    expect(popupText.includes(receiverToken)).toBe(false);
    const electronText = await page.locator('body').innerText();
    expect(electronText.includes(receiverToken)).toBe(false);
    expect(logs.join('\n').includes(receiverToken)).toBe(false);
    expect(logs.join('\n').includes(cookieValue)).toBe(false);
    log(
      `最终校验: crashReports=${finalSnap.diagnostics.crashReports.length} vault=${JSON.stringify(listFiles(vaultDir))} chromeBridge.connected=${finalSnap.state.chromeBridge.connected} syncedDomains=${JSON.stringify(finalSnap.state.chromeBridge.syncedDomains)}`
    );
  } finally {
    const activeContext = context;
    context = null;
    if (activeContext) await activeContext.close().catch(() => undefined);
    if (electronApp) await electronApp.app.close().catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await courseServer.close();
  }
});
