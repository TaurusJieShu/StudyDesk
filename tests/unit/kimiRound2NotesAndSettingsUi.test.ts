import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-kimi-round2-mock',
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
  return {
    app,
    BrowserWindow: FakeBrowserWindow,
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
import { mergeSettingsFields } from '../../src/shared/settingsMerge';
import { noteShortcutLabels } from '../../src/shared/shortcutLabels';
import { handleCardInsertInlineImage, parseInlineImageFilePath } from '../../src/main/main';

let tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe('mergeSettingsFields (two-window bidirectional field merge)', () => {
  interface Draft extends Record<string, string | number | boolean> {
    defaultIntervalSeconds: number;
    defaultSensitivity: string;
  }
  const base: Draft = { defaultIntervalSeconds: 10, defaultSensitivity: 'medium' };

  it('preserves external interval=56 when settings page saves sensitivity (and vice versa)', () => {
    const fromSettingsPage = mergeSettingsFields({ ...base, defaultSensitivity: 'high' }, base, {
      ...base,
      defaultIntervalSeconds: 56
    });
    expect(fromSettingsPage.patch).toEqual({ defaultSensitivity: 'high' });
    expect(fromSettingsPage.conflicts).toEqual([]);
    expect(fromSettingsPage.nextLocal.defaultIntervalSeconds).toBe(56);

    const fromQuickModal = mergeSettingsFields({ ...base, defaultIntervalSeconds: 56 }, base, {
      ...base,
      defaultSensitivity: 'high'
    });
    expect(fromQuickModal.patch).toEqual({ defaultIntervalSeconds: 56 });
    expect(fromQuickModal.conflicts).toEqual([]);
    expect(fromQuickModal.nextLocal.defaultSensitivity).toBe('high');
  });

  it('detects same-field conflict and never overwrites the already-saved external value', () => {
    const merged = mergeSettingsFields({ ...base, defaultIntervalSeconds: 20 }, base, {
      ...base,
      defaultIntervalSeconds: 56
    });
    expect(merged.patch).toEqual({});
    expect(merged.conflicts).toEqual(['defaultIntervalSeconds']);
    expect(merged.nextLocal.defaultIntervalSeconds).toBe(56);
  });
});

describe('platform-aware note shortcut labels & single-line CSS contract', () => {
  it('uses mac glyphs on darwin and Ctrl+Shift+T / Ctrl+V / Ctrl+S on win32', () => {
    expect(noteShortcutLabels({ platform: 'MacIntel' }).placeholder).toBe(
      '随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）'
    );
    expect(noteShortcutLabels({ platform: 'Win32' }).placeholder).toBe(
      '随手记（Ctrl+Shift+T 插时刻 · Ctrl+V 贴图 · Ctrl+S 保存）'
    );
  });

  it('keeps the hint to one line via nowrap + ellipsis instead of wrapping', () => {
    const css = fs.readFileSync(
      path.join(__dirname, '../../src/renderer/src/styles/live-markdown.css'),
      'utf8'
    );
    const rule = /\.live-md-empty-placeholder\s*\{[^}]*\}/.exec(css)?.[0] ?? '';
    const spanRule = /\.live-md-empty-placeholder\s*>\s*span\s*\{[^}]*\}/.exec(css)?.[0] ?? '';
    expect(rule).toContain('white-space: nowrap');
    expect(rule).not.toContain('white-space: pre-wrap');
    expect(spanRule).toContain('text-overflow: ellipsis');
    expect(spanRule).toContain('white-space: nowrap');
  });
});

describe('inline image insertion from local file path', () => {
  it('loads PNG files via parseInlineImageFilePath and stores studydesk-card image via handleCardInsertInlineImage', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-inline-path-unit-'));
    tmpDirs.push(tmp);
    const pngPath = path.join(tmp, 'clip.png');
    const png = new PNG({ width: 40, height: 24 });
    for (let i = 0; i < png.data.length; i += 4) {
      png.data[i] = 120;
      png.data[i + 1] = 60;
      png.data[i + 2] = 200;
      png.data[i + 3] = 255;
    }
    fs.writeFileSync(pngPath, PNG.sync.write(png));

    const parsed = parseInlineImageFilePath(pngPath);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.width).toBe(40);

    expect(parseInlineImageFilePath(path.join(tmp, 'missing.png')).ok).toBe(false);
    expect(parseInlineImageFilePath(path.join(tmp, 'evil.txt')).ok).toBe(false);

    let savedId = '';
    const fakeStore = {
      saveCard: (input: Record<string, unknown>) => {
        savedId = String(input.id);
        return {
          card: {
            id: input.id,
            day: input.day,
            created: input.created,
            source: 'webview',
            track: 'manual',
            course: input.course,
            courseUrl: input.courseUrl,
            anchor: '0:30',
            anchorSeconds: input.anchorSeconds,
            image: `2026-12-27/${input.id}.png`,
            audio: null,
            captions: [],
            width: 40,
            height: 24,
            note: input.note,
            transcript: [],
            captureSource: 'inline-image'
          }
        };
      }
    };
    const res = handleCardInsertInlineImage(
      {
        store: fakeStore as never,
        getDefaultDay: () => '2026-12-27',
        getPlayback: () => ({ found: true, currentTime: 30 }),
        getCourseState: () => ({ url: 'https://example.test/lesson/1', title: '示例课' })
      },
      { filePath: pngPath, courseUrl: 'https://example.test/lesson/1', anchorSeconds: 30 }
    );
    expect(res.ok).toBe(true);
    expect(res.card?.id).toBe(savedId);
    expect(savedId).not.toBe('');
  });
});
