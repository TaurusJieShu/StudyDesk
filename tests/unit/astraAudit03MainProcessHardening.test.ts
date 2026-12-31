import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-audit03-mock',
    setPath: noop,
    setName: noop,
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => undefined),
    on: noop,
    quit: noop,
    exit: noop
  };
  class FakeBrowserWindow {}
  class FakeWebContents {
    static fromFrame = () => undefined;
  }
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
    WebContents: FakeWebContents,
    webContents: new FakeWebContents(),
    Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
    WebContentsView: class {},
    dialog: {},
    ipcMain: { handle: noop, on: noop },
    nativeTheme: {},
    session: { defaultSession: {}, fromPartition: () => ({}) },
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    clipboard: {},
    shell: {}
  };
});

import {
  DISPLAY_MEDIA_INTENT_MAX_AGE_MS,
  evaluateCourseNavigation,
  evaluateDisplayMediaRequest,
  evaluateLocalShellNavigation,
  evaluatePermissionRequest,
  type AutoCaptureSessionState,
  type DisplayMediaIntent,
  type DisplayMediaSource
} from '../../src/main/shellSecurityPolicy';
import { normalizeCaptureIntent } from '../../src/main/main';
import {
  buildExcerptSaveInput,
  describeExcerptSaveFailure
} from '../../src/renderer/src/modules/PdfPptModule';

const REPO_ROOT = path.resolve(__dirname, '../..');
const RENDERER_DIR = path.join(REPO_ROOT, 'dist', 'renderer');
const INDEX_FILE = path.join(RENDERER_DIR, 'index.html');
const SELECTOR_FILE = path.join(RENDERER_DIR, 'selector.html');
const START_PAGE = path.join(REPO_ROOT, 'resources', 'start.html');
const MODULES = ['video', 'notes', 'tasks', 'vault', 'pdf', 'practice'] as const;

const indexUrl = (query = ''): string => `${pathToFileURL(INDEX_FILE).href}${query}`;
const selectorUrl = (query = ''): string => `${pathToFileURL(SELECTOR_FILE).href}${query}`;
const startUrl = (): string => pathToFileURL(START_PAGE).href;

describe('Audit #03 P1-02 — local shell navigation policy', () => {
  it('allows only the exact workbench entry and whitelisted module queries', () => {
    const policy = {
      surface: 'workbench' as const,
      entryFile: INDEX_FILE,
      allowedModules: MODULES
    };
    expect(evaluateLocalShellNavigation(indexUrl(), policy)).toEqual({ allow: true });
    expect(evaluateLocalShellNavigation(indexUrl('?module=pdf'), policy)).toEqual({ allow: true });
    expect(evaluateLocalShellNavigation(indexUrl('?module=vault'), policy)).toEqual({
      allow: true
    });
    expect(evaluateLocalShellNavigation(indexUrl('?module=settings'), policy)).toEqual({
      allow: false,
      reason: 'bad-module'
    });
    expect(evaluateLocalShellNavigation(indexUrl('?module=pdf&module=settings'), policy)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
    expect(
      evaluateLocalShellNavigation(indexUrl('?module=pdf&redirect=https%3A%2F%2Fevil'), policy)
    ).toEqual({ allow: false, reason: 'bad-query' });
    // An encoded module id must not be decoded into a different value.
    expect(evaluateLocalShellNavigation(indexUrl('?module=%70df'), policy)).toEqual({
      allow: false,
      reason: 'bad-module'
    });
  });

  it('blocks external, data:, javascript:, UNC and other local files from the workbench', () => {
    const policy = {
      surface: 'workbench' as const,
      entryFile: INDEX_FILE,
      allowedModules: MODULES
    };
    for (const url of [
      'https://example.test/login',
      'http://example.test',
      'file:///etc/passwd',
      'file://localhost' + INDEX_FILE,
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'about:blank',
      'chrome://settings',
      pathToFileURL(path.join(RENDERER_DIR, 'other.html')).href
    ]) {
      expect(evaluateLocalShellNavigation(url, policy).allow, url).toBe(false);
    }
    expect(evaluateLocalShellNavigation('', policy)).toEqual({
      allow: false,
      reason: 'non-file'
    });
    expect(evaluateLocalShellNavigation(null, policy)).toEqual({
      allow: false,
      reason: 'non-file'
    });
  });

  it('allows only the exact selector entry with no query/fragment', () => {
    const policy = { surface: 'selector' as const, entryFile: SELECTOR_FILE };
    expect(evaluateLocalShellNavigation(selectorUrl(), policy)).toEqual({ allow: true });
    expect(evaluateLocalShellNavigation(selectorUrl('?x=1'), policy)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
    expect(evaluateLocalShellNavigation(selectorUrl('#x'), policy)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
    expect(evaluateLocalShellNavigation(indexUrl(), policy)).toEqual({
      allow: false,
      reason: 'wrong-entry'
    });
    expect(evaluateLocalShellNavigation('https://example.test', policy)).toEqual({
      allow: false,
      reason: 'non-file'
    });
  });

  it('keeps the course start page and HTTP(S) class navigation, denying other schemes', () => {
    expect(evaluateCourseNavigation(startUrl(), START_PAGE)).toEqual({ allow: true });
    expect(evaluateCourseNavigation('https://class.example.test/lesson/1', START_PAGE)).toEqual({
      allow: true
    });
    expect(evaluateCourseNavigation('http://class.example.test/login', START_PAGE)).toEqual({
      allow: true
    });
    for (const url of [
      'file:///etc/passwd',
      pathToFileURL(INDEX_FILE).href,
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://example.test/video',
      'chrome://settings'
    ]) {
      expect(evaluateCourseNavigation(url, START_PAGE).allow, url).toBe(false);
    }
    expect(evaluateCourseNavigation(startUrl() + '?x=1', START_PAGE)).toEqual({
      allow: false,
      reason: 'bad-query'
    });
  });

  it('accepts case-insensitive Windows entry paths but keeps POSIX exact', () => {
    const winEntry = 'C:\\StudyDesk\\dist\\renderer\\index.html';
    const winTarget = 'file:///c:/StudyDesk/DIST/renderer/index.html?module=pdf';
    expect(
      evaluateLocalShellNavigation(winTarget, {
        surface: 'workbench',
        entryFile: winEntry,
        allowedModules: MODULES,
        platform: 'win32'
      })
    ).toEqual({ allow: true });
    // Still a different file on Windows.
    expect(
      evaluateLocalShellNavigation('file:///c:/StudyDesk/dist/renderer/other.html', {
        surface: 'workbench',
        entryFile: winEntry,
        allowedModules: MODULES,
        platform: 'win32'
      })
    ).toEqual({ allow: false, reason: 'wrong-entry' });
    // POSIX must not case-fold.
    expect(
      evaluateLocalShellNavigation(indexUrl().replace('index.html', 'INDEX.html'), {
        surface: 'workbench',
        entryFile: INDEX_FILE,
        allowedModules: MODULES,
        platform: 'darwin'
      })
    ).toEqual({ allow: false, reason: 'wrong-entry' });
    expect(
      evaluateCourseNavigation(
        'FILE:///C:/StudyDesk/resources/START.HTML'.replace('FILE', 'file'),
        'C:\\StudyDesk\\resources\\start.html',
        'win32'
      )
    ).toEqual({ allow: true });
  });
});

describe('Audit #03 P1-03 — session-scoped permission policy', () => {
  const base = {
    workbenchEntryFile: INDEX_FILE,
    selectorEntryFile: SELECTOR_FILE,
    allowedModules: MODULES
  };

  it('never grants raw media to the default workbench session and only allows local display-capture', () => {
    for (const url of [indexUrl(), indexUrl('?module=pdf'), selectorUrl()]) {
      for (const permission of ['media', 'geolocation', 'notifications']) {
        expect(
          evaluatePermissionRequest({
            ...base,
            session: 'default',
            permission,
            requestingUrl: url
          }),
          permission
        ).toBe(false);
      }
      expect(
        evaluatePermissionRequest({
          ...base,
          session: 'default',
          permission: 'fullscreen',
          requestingUrl: url
        })
      ).toBe(true);
    }
    // Remote pages in the default session are not the workbench.
    expect(
      evaluatePermissionRequest({
        ...base,
        session: 'default',
        permission: 'display-capture',
        requestingUrl: 'https://example.test/'
      })
    ).toBe(false);
    // Iframes inside the workbench are not the trusted top-level page.
    expect(
      evaluatePermissionRequest({
        ...base,
        session: 'default',
        permission: 'display-capture',
        requestingUrl: indexUrl(),
        isMainFrame: false
      })
    ).toBe(false);
    // The actual display-media stream is still gated by evaluateDisplayMediaRequest.
    expect(
      evaluatePermissionRequest({
        ...base,
        session: 'default',
        permission: 'display-capture',
        requestingUrl: indexUrl()
      })
    ).toBe(true);
  });

  it('gives the course session only playback permissions and never media/display-capture', () => {
    const courseUrl = 'https://class.example.test/lesson/1';
    for (const permission of ['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write']) {
      expect(
        evaluatePermissionRequest({
          ...base,
          session: 'course',
          permission,
          requestingUrl: courseUrl
        }),
        permission
      ).toBe(true);
    }
    for (const permission of ['media', 'display-capture', 'geolocation', 'notifications']) {
      expect(
        evaluatePermissionRequest({
          ...base,
          session: 'course',
          permission,
          requestingUrl: courseUrl
        }),
        permission
      ).toBe(false);
    }
    // Local/privileged pages never get course-session grants.
    for (const url of [startUrl(), indexUrl(), 'file:///etc/passwd']) {
      expect(
        evaluatePermissionRequest({
          ...base,
          session: 'course',
          permission: 'fullscreen',
          requestingUrl: url
        }),
        url
      ).toBe(false);
    }
  });
});

const intent = (overrides: Partial<DisplayMediaIntent> = {}): DisplayMediaIntent => ({
  intentId: 'cap-1',
  active: true,
  mode: 'auto-distill',
  taskId: 'task-1',
  captureSessionId: 'sess-1',
  captureAudio: true,
  ...overrides
});

const request = (
  overrides: Partial<{ audioRequested: boolean; videoRequested: boolean }> = {}
) => ({
  audioRequested: true,
  videoRequested: true,
  requestingWebContentsDestroyed: false,
  isTrustedWorkbenchMainFrame: true,
  ...overrides
});

const autoSession = (
  overrides: Partial<AutoCaptureSessionState> = {}
): AutoCaptureSessionState => ({
  active: true,
  taskId: 'task-1',
  captureSessionId: 'sess-1',
  captureAudio: true,
  ...overrides
});

const liveSource = (overrides: Partial<DisplayMediaSource> = {}): DisplayMediaSource => ({
  courseWebContentsMatches: true,
  courseViewDestroyed: false,
  mainFrameDestroyed: false,
  courseMediaAlive: true,
  ...overrides
});

describe('Audit #03 P1-03 — display media decision', () => {
  it('allows the normal active capture from the trusted workbench main frame', () => {
    expect(evaluateDisplayMediaRequest(request(), intent(), autoSession(), liveSource())).toEqual({
      allow: true
    });
    // Manual ring is valid while no auto-distill session owns the window.
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ mode: 'manual-ring', taskId: null, captureSessionId: null }),
        autoSession({ active: false, taskId: null, captureSessionId: null, captureAudio: false }),
        liveSource()
      )
    ).toEqual({ allow: true });
  });

  it('rejects untrusted requesters (detached windows, subframes, destroyed senders)', () => {
    expect(
      evaluateDisplayMediaRequest(
        { ...request(), isTrustedWorkbenchMainFrame: false },
        intent(),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'untrusted-requester' });
    expect(
      evaluateDisplayMediaRequest(
        { ...request(), requestingWebContentsDestroyed: true },
        intent(),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'untrusted-requester' });
    expect(
      evaluateDisplayMediaRequest(
        { ...request(), audioRequested: false, videoRequested: false },
        intent(),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'request-shape-unsupported' });
  });

  it('rejects a cancelled intent (renderer reported none) and a stale auto session', () => {
    expect(evaluateDisplayMediaRequest(request(), null, autoSession(), liveSource())).toEqual({
      allow: false,
      reason: 'no-active-intent'
    });
    expect(
      evaluateDisplayMediaRequest(request(), intent({ active: false }), autoSession(), liveSource())
    ).toEqual({ allow: false, reason: 'no-active-intent' });
    // Background session already stopped while the renderer still reports it.
    expect(
      evaluateDisplayMediaRequest(request(), intent(), autoSession({ active: false }), liveSource())
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // New capture session id (gap backfill / restarted autostart) but stale renderer intent.
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent(),
        autoSession({ captureSessionId: 'sess-2' }),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // Manual ring must not outlive a newly started auto session on the same window.
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ mode: 'manual-ring', taskId: null, captureSessionId: null }),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // The live auto session itself must also be consuming audio.
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent(),
        autoSession({ captureAudio: false }),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
  });

  it('rejects an intent from a previous window after the main window rebuilds', () => {
    // Same renderer intent object, but the requester is a new webContents id.
    expect(
      evaluateDisplayMediaRequest(
        { ...request(), requestingWebContentsId: 202 },
        intent({ ownerWebContentsId: 101 }),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // The live rebuilt renderer reporting again with its own id is accepted.
    expect(
      evaluateDisplayMediaRequest(
        { ...request(), requestingWebContentsId: 202 },
        intent({ ownerWebContentsId: 202 }),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: true });
  });

  it('rejects when audio capture is explicitly disabled', () => {
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ captureAudio: false }),
        autoSession(),
        liveSource()
      )
    ).toEqual({ allow: false, reason: 'audio-not-intended' });
  });

  it('rejects when the course source or its main frame is gone', () => {
    for (const source of [
      { courseViewDestroyed: true },
      { mainFrameDestroyed: true },
      { courseMediaAlive: false },
      { courseWebContentsMatches: false }
    ] as const) {
      expect(
        evaluateDisplayMediaRequest(request(), intent(), autoSession(), liveSource(source))
      ).toEqual({ allow: false, reason: 'source-destroyed' });
    }
  });

  it('expires an intent that stopped reporting (hung or frozen renderer)', () => {
    const now = 1_000_000;
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ reportedAtMs: now - 1000 }),
        autoSession(),
        liveSource(),
        now
      )
    ).toEqual({ allow: true });
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ reportedAtMs: now - DISPLAY_MEDIA_INTENT_MAX_AGE_MS - 1 }),
        autoSession(),
        liveSource(),
        now
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
    // A clock jump far into the future is also treated as stale, never eternal.
    expect(
      evaluateDisplayMediaRequest(
        request(),
        intent({ reportedAtMs: now + DISPLAY_MEDIA_INTENT_MAX_AGE_MS + 1 }),
        autoSession(),
        liveSource(),
        now
      )
    ).toEqual({ allow: false, reason: 'stale-intent' });
  });
});

describe('Audit #03 P1-03 — capture intent normalization', () => {
  it('accepts valid auto-distill and manual-ring intents only', () => {
    expect(
      normalizeCaptureIntent({
        intentId: 'cap-9',
        active: true,
        mode: 'auto-distill',
        taskId: ' task-9 ',
        captureSessionId: ' sess-9 ',
        captureAudio: true
      })
    ).toEqual({
      intentId: 'cap-9',
      active: true,
      mode: 'auto-distill',
      taskId: 'task-9',
      captureSessionId: 'sess-9',
      captureAudio: true
    });
    expect(
      normalizeCaptureIntent({ intentId: 'cap-2', active: true, mode: 'manual-ring' })
    ).toEqual({
      intentId: 'cap-2',
      active: true,
      mode: 'manual-ring',
      taskId: null,
      captureSessionId: null,
      captureAudio: true
    });
    for (const bad of [
      null,
      undefined,
      { active: true, mode: 'manual-ring' },
      { intentId: 'cap', active: false, mode: 'manual-ring' },
      { intentId: 'cap', active: true, mode: 'auto-distill', taskId: 't' },
      { intentId: 'cap', active: true, mode: 'mystery' }
    ]) {
      expect(normalizeCaptureIntent(bad)).toBeNull();
    }
  });
});

describe('Audit #03 P0-01 — framed excerpt save plumbing', () => {
  it('carries the rendered sourceVersion as expectedSourceVersion', () => {
    expect(
      buildExcerptSaveInput({
        docId: 'doc-1',
        page: 3,
        bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 },
        note: 'note',
        sourceVersion: 'v1'
      })
    ).toEqual({
      docId: 'doc-1',
      page: 3,
      bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.15 },
      expectedSourceVersion: 'v1',
      note: 'note',
      quoteText: ''
    });
    // Legacy pages with no snapshot still save, relying on backend re-validation.
    expect(
      buildExcerptSaveInput({
        docId: 'doc-1',
        page: 1,
        bbox: { x: 0, y: 0, width: 0.5, height: 0.5 },
        note: ''
      })
    ).not.toHaveProperty('expectedSourceVersion');
  });

  it('maps a reloadRequired rejection to a clear reload hint', () => {
    expect(
      describeExcerptSaveFailure({
        ok: false,
        error: '文档版本已变化（与页面快照不一致），请重新加载页面后再保存摘录',
        reloadRequired: true
      })
    ).toEqual({
      message:
        '文档已变更，请重新加载当前页后再保存（文档版本已变化（与页面快照不一致），请重新加载页面后再保存摘录）',
      reloadRequired: true
    });
    expect(describeExcerptSaveFailure({ ok: false, error: '磁盘已满' })).toEqual({
      message: '磁盘已满',
      reloadRequired: false
    });
    expect(describeExcerptSaveFailure({ ok: false })).toEqual({
      message: '保存摘录失败',
      reloadRequired: false
    });
  });
});

describe('main-process wiring for P1-02 / P1-03', () => {
  const main = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');
  const pdfSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/renderer/src/modules/PdfPptModule.tsx'),
    'utf8'
  );

  it('installs local navigation policies for workbench, module windows and selector', () => {
    expect(main).toContain('function installLocalShellNavigationPolicy(');
    expect(main).toContain('function installCourseNavigationPolicy(');
    expect(main).toContain('installLocalShellNavigationPolicy(moduleWindow.webContents');
    expect(main).toContain("installLocalShellNavigationPolicy(win.webContents, 'workbench'");
    expect(main).toContain(
      "installLocalShellNavigationPolicy(selectorView.webContents, 'selector')"
    );
    expect(main).toContain('installCourseNavigationPolicy(courseView.webContents)');
    expect(main).toContain("contents.on('will-navigate', guard)");
    expect(main).toContain("contents.on('will-redirect', guard)");
    expect(main).toContain('evaluateCourseNavigation(rawUrl, START_PAGE)');
  });

  it('separates default/course permissions and gates display media on reported intent', () => {
    expect(main).toContain('evaluatePermissionRequest({');
    expect(main).toContain("const sessionKind: 'course' | 'default' | 'bg-recorder' =");
    expect(main).toContain('routeDisplayMediaRequest({');
    expect(main).toContain('electronWebContents.fromFrame');
    expect(main).toContain('foregroundIntent: reported,');
    expect(main).toContain('foregroundAutoSession: autoSession,');
    expect(main).toContain("appendLog('display-media-denied'");
    // Course pages never receive display-capture grants.
    expect(main).not.toContain("'display-capture',\n  'clipboard-sanitized-write'");
  });

  it('reports and revokes the renderer capture intent around mount', () => {
    const audio = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/src/features/audio/useCourseAudio.ts'),
      'utf8'
    );
    expect(audio).toContain('createCaptureIntentId');
    expect(audio).toContain('captureIntent:');
    expect(audio).toContain("('auto-distill' as const)");
    expect(audio).toContain("('manual-ring' as const)");
    expect(audio).toContain('captureIntent: null');
  });

  it('passes the framed sourceVersion and preserves the draft on reloadRequired', () => {
    expect(pdfSource).toContain(
      'const expectedSourceVersion = rendered?.ok ? rendered.sourceVersion : undefined'
    );
    expect(pdfSource).toContain('export function buildExcerptSaveInput(');
    expect(pdfSource).toContain(
      '...(params.sourceVersion ? { expectedSourceVersion: params.sourceVersion } : {})'
    );
    expect(pdfSource).toContain('function describeExcerptSaveFailure(');
    expect(pdfSource).toContain('文档已变更，请重新加载当前页后再保存');
    expect(pdfSource).toContain('data-testid="pdf-excerpt-save-notice"');
    expect(pdfSource).toContain('data-testid="pdf-excerpt-reload-page"');
    // On failure the composer retains both the box and note (no clearing branch).
    const failureBranch = pdfSource.slice(
      pdfSource.indexOf('const failure = describeExcerptSaveFailure(res);'),
      pdfSource.indexOf(
        'setSavingExcerpt(saveInFlightCountRef.current > 0);',
        pdfSource.indexOf('const failure = describeExcerptSaveFailure')
      )
    );
    expect(failureBranch).not.toContain('setPendingBox(null)');
    expect(failureBranch).not.toContain("setExcerptNote('')");
  });
});

describe('main-process wiring for Astra #02 renderer lifecycle callbacks', () => {
  const main = fs.readFileSync(path.join(REPO_ROOT, 'src/main/main.ts'), 'utf8');

  it('invalidates the old tail window on renderer reload and crash', () => {
    expect(main).toContain('function invalidateDistillRendererTail(');
    expect(main).toContain('noteRendererReloaded');
    expect(main).toContain("invalidateDistillRendererTail('renderer-reload')");
    expect(main).toContain("invalidateDistillRendererTail('ui-crash-guard')");
    expect(main).toContain('invalidateDistillRendererTail(`ui-render-gone:');
  });

  it('suspends instead of sealing an auto-finalize-off session on lesson switch', () => {
    expect(main).toContain('suspendSessionForLessonSwitch');
    expect(main).toContain('const lifecycleService = videoDistillSourceService()');
    expect(main).toContain('lifecycleService.suspendSessionForLessonSwitch(state.taskId)');
  });

  it('resolves the task ASR lock before a single-card retry', () => {
    expect(main).toContain('resolveCardAsrProviderForRetry');
    expect(main).toContain('enforceLocalTaskAsrPrivacy({');
    expect(main).toContain('provider: privacy.provider');
  });
});
