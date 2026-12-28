import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-audit07-electron-mock',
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

import type { PluginKernelContext } from '../../src/core/contracts';
import {
  LOCAL_MEDIA_PICKER_EXTENSIONS,
  normalizeTaskDeleteFrameRequest
} from '../../src/main/main';
import { createPracticeRoutes } from '../../src/plugins/practice/routes';
import { createWebCapturePlugin, type WebCaptureHost } from '../../src/plugins/web-capture';
import {
  scanDraftRecoveryActiveNoteRefs,
  scanUndiscardedDraftRecoveries,
  type RecoveryStorage
} from '../../src/renderer/src/ui/lessonNoteSaveQueue';
import { buildTaskFrameDeleteRequestOptions } from '../../src/renderer/src/features/studyDesk/useStudyDesk';

const REPO_ROOT = path.resolve(__dirname, '../..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const MAIN_SOURCE = read('src/main/main.ts');

const SENSITIVE =
  'Authorization: Bearer TestBearer ?token=demoValue /Users/example/private/demo.pdf C:\\Users\\example\\private\\demo.pdf';
const SECRET_PARTS = [
  'TestBearer',
  'demoValue',
  '/Users/example/private',
  'C:\\Users\\example\\private'
];

function mockResponse(): {
  res: http.ServerResponse;
  state: { status: number; body: string; headers: Record<string, string> };
} {
  const state = { status: 0, body: '', headers: {} as Record<string, string> };
  let headersSent = false;
  let writableEnded = false;
  const res = {
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status;
      state.headers = headers ?? {};
      headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) state.body += chunk.toString();
      writableEnded = true;
      return this;
    }
  } as unknown as http.ServerResponse;
  return { res, state };
}

function jsonRequest(method: string, body: unknown): http.IncomingMessage {
  const stream = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  return Object.assign(stream, { method }) as unknown as http.IncomingMessage;
}

describe('Astra #07 P1-06 — remaining route 5xx responses and logs are sanitized', () => {
  it('practice routes replace unexpected 5xx bodies and redact logs (including allowed codes)', async () => {
    const logs: Array<{ type: string; data?: object }> = [];
    const service = {
      getSummary: async () => {
        throw Object.assign(new Error(SENSITIVE), { code: 'artifact_corrupt' });
      }
    };
    const route = createPracticeRoutes(service as never, (type, data) => logs.push({ type, data }));
    const { res, state } = mockResponse();
    const handled = await route(
      jsonRequest('GET', {}),
      res,
      new URL('http://127.0.0.1/api/practice/summary')
    );
    expect(handled).toBe(true);
    expect(state.status).toBe(500);
    expect(JSON.parse(state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'artifact_corrupt'
    });
    const serialized = `${state.body}\n${JSON.stringify(logs)}`;
    for (const part of SECRET_PARTS) expect(serialized).not.toContain(part);
    expect(JSON.stringify(logs)).toContain('[redacted');
  });

  it('web-capture cookie/annotation routes replace unexpected 5xx bodies and redact logs', async () => {
    const logs: Array<{ type: string; data?: object }> = [];
    const host: WebCaptureHost = {
      getWebContents: () => null,
      getSession: () => ({ cookies: { get: async () => [], set: async () => undefined } }),
      getExtensionDir: () => '/tmp/example-extension'
    };
    const plugin = createWebCapturePlugin(host);
    let route:
      ((req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>) | null =
      null;
    const ctx = {
      log: (type: string, data?: object) => logs.push({ type, data }),
      routes: {
        registerRoute: (
          _id: string,
          handler: (
            req: http.IncomingMessage,
            res: http.ServerResponse,
            url: URL
          ) => Promise<boolean>
        ) => {
          route = handler;
        }
      },
      annotations: { addAnnotation: () => ({}) },
      events: { emit: () => undefined },
      getDay: () => '2026-12-28'
    } as unknown as PluginKernelContext;
    plugin.init(ctx);
    expect(route).not.toBeNull();
    const internals = plugin as unknown as {
      importCookies: () => Promise<unknown>;
      addAnnotationFromExtension: () => unknown;
    };
    internals.importCookies = async () => {
      throw new Error(`cookie failed ${SENSITIVE}`);
    };
    internals.addAnnotationFromExtension = () => {
      throw new Error(`annotation failed ${SENSITIVE}`);
    };

    const cookie = mockResponse();
    await route!(
      jsonRequest('POST', {
        source: 'chrome-extension',
        url: 'https://example.test/lesson',
        cookies: []
      }),
      cookie.res,
      new URL('http://127.0.0.1/api/browser/cookies')
    );
    expect(cookie.state.status).toBe(500);
    expect(JSON.parse(cookie.state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'internal_error'
    });

    const annotation = mockResponse();
    await route!(
      jsonRequest('POST', { url: 'https://example.test/lesson', quote: '重点句' }),
      annotation.res,
      new URL('http://127.0.0.1/api/browser/annotation')
    );
    expect(annotation.state.status).toBe(500);
    expect(JSON.parse(annotation.state.body)).toEqual({
      ok: false,
      error: 'internal server error',
      code: 'internal_error'
    });

    const serialized = JSON.stringify({
      cookie: cookie.state.body,
      annotation: annotation.state.body,
      logs
    });
    for (const part of SECRET_PARTS) expect(serialized).not.toContain(part);
    expect(serialized).toContain('[redacted');
    plugin.dispose();
  });
});

function memoryStorage(overrides: Partial<RecoveryStorage> = {}): RecoveryStorage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    ...overrides
  };
}

describe('Astra #07 P1-09 — recovery storage read failures fail closed on frame deletion', () => {
  it('returns explicit failure when getItem throws SecurityError and performs zero deletes', () => {
    const storage = memoryStorage({
      get length() {
        return 1;
      },
      key: (index) =>
        index === 0 ? 'studydesk.draftRecovery.win_main::https://example.test/lesson' : null,
      getItem: () => {
        throw Object.assign(new Error('SecurityError: storage read denied'), {
          name: 'SecurityError'
        });
      }
    });
    const scanned = scanUndiscardedDraftRecoveries({ storage });
    expect(scanned).toMatchObject({ ok: false });
    if (!scanned.ok) expect(scanned.error).toContain('SecurityError');
    expect(scanDraftRecoveryActiveNoteRefs({ storage })).toMatchObject({ ok: false });

    const preflight = buildTaskFrameDeleteRequestOptions('card-1', { storage });
    expect(preflight).toMatchObject({ ok: false });
    let deleteCalls = 0;
    if (preflight.ok) deleteCalls += 1;
    expect(deleteCalls).toBe(0);

    const missingStatus = normalizeTaskDeleteFrameRequest(
      { taskId: 'task-1', cardId: 'card-1' },
      undefined
    );
    expect(missingStatus.recoveryRefsOk).toBe(false);
    const deniedStatus = normalizeTaskDeleteFrameRequest(
      { taskId: 'task-1', cardId: 'card-1', recoveryRefsOk: false },
      undefined
    );
    expect(deniedStatus.recoveryRefsOk).toBe(false);
    const okStatus = normalizeTaskDeleteFrameRequest(
      { taskId: 'task-1', cardId: 'card-1', recoveryRefsOk: true },
      undefined
    );
    expect(okStatus.recoveryRefsOk).toBe(true);
    expect(MAIN_SOURCE).toContain('if (!request.recoveryRefsOk)');
    expect(MAIN_SOURCE).toContain('无法确认本地恢复稿引用状态，已拒绝删除该截图，请重试');
    expect(read('src/preload/app.ts')).toContain(
      'recoveryRefsOk: options?.recoveryRefsOk === true'
    );
  });

  it('fails closed when localStorage itself throws SecurityError', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const securityError = Object.assign(new Error('SecurityError: localStorage blocked'), {
      name: 'SecurityError'
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        get localStorage(): never {
          throw securityError;
        }
      }
    });
    try {
      const result = scanDraftRecoveryActiveNoteRefs();
      expect(result).toMatchObject({ ok: false });
      if (!result.ok) expect(result.error).toContain('SecurityError');
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
      else delete (globalThis as Record<string, unknown>).window;
    }
  });
});

describe('Astra #07 P2-05 + cross-module RC2 wiring', () => {
  it('includes standalone audio formats in the local media picker and explains external-reference hosting', () => {
    for (const ext of ['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg', 'opus']) {
      expect(LOCAL_MEDIA_PICKER_EXTENSIONS).toContain(ext);
    }
    expect(LOCAL_MEDIA_PICKER_EXTENSIONS).toContain('mp4');
    expect(LOCAL_MEDIA_PICKER_EXTENSIONS).toContain('webm');
    const queue = read('src/renderer/src/modules/DistillQueueModule.tsx');
    expect(queue).toContain('audio-external-reference-hint');
    expect(queue).toContain('仅以外部引用方式登记');
  });

  it('wires lightbox/palette/help layers into the dynamic top-modal z-index contract', () => {
    expect(read('src/renderer/src/ui/topModalStack.ts')).toContain('TOP_MODAL_Z_INDEX_BASE');
    for (const file of [
      'src/renderer/src/ui/CommandPalette.tsx',
      'src/renderer/src/ui/ShortcutHelpModal.tsx',
      'src/renderer/src/ui/TaskMaterialDrawer.tsx'
    ]) {
      const source = read(file);
      expect(source, file).toContain('getLayer:');
    }
    const drawer = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    expect(drawer).toContain('lightboxBackdropRef');
    expect(drawer).toContain('event.nativeEvent.isComposing');
    expect(drawer).toContain('event.keyCode === 229');
  });
});
