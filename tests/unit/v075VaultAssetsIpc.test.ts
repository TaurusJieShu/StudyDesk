import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const noop = (): void => undefined;
  const app = {
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/studydesk-v075-mock',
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

import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  inlineVaultRelativeImages
} from '../../src/main/notesAssetReader';
import { isCourseBoundsSender } from '../../src/main/main';
import { IPC } from '../../src/shared/ipc';
import { PRACTICE_V2_IPC } from '../../src/shared/practiceV2';
import { PRACTICE_V3_IPC } from '../../src/shared/practiceV3Contract';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PRELOAD_APP = path.join(REPO_ROOT, 'src/preload/app.ts');
const PRELOAD_SELECTOR = path.join(REPO_ROOT, 'src/preload/selector.ts');
const MAIN_SOURCE = path.join(REPO_ROOT, 'src/main/main.ts');

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const WEBP_BYTES = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary');
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');

const STANDARD_NOTE = 'notes/数据结构/第3章/12.2 二叉树-预习.md';
const NOTE_DIR = 'notes/数据结构/第3章';

function dataUrl(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

let tmpRoot: string;
let vaultRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-v075-ipc-'));
  vaultRoot = path.join(tmpRoot, 'vault');
  fs.mkdirSync(vaultRoot, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeVaultFile(relPath: string, data: Buffer | string): string {
  const abs = path.join(vaultRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return abs;
}

describe('inlineVaultRelativeImages', () => {
  it('inlines relative PNG / JPG / WebP / GIF screenshots as data URLs', () => {
    writeVaultFile(`${NOTE_DIR}/assets/tree.png`, PNG_BYTES);
    writeVaultFile(`${NOTE_DIR}/assets/photo.jpg`, JPG_BYTES);
    writeVaultFile(`${NOTE_DIR}/assets/diagram.webp`, WEBP_BYTES);
    writeVaultFile(`${NOTE_DIR}/assets/anim.gif`, GIF_BYTES);
    const markdown = [
      '![树](assets/tree.png)',
      '![照片](./assets/photo.jpg)',
      '![图](assets/diagram.webp)',
      '![动图](assets/anim.gif)'
    ].join('\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(4);
    expect(result.skippedCount).toBe(0);
    expect(result.markdown).toContain(`![树](${dataUrl('image/png', PNG_BYTES)})`);
    expect(result.markdown).toContain(`![照片](${dataUrl('image/jpeg', JPG_BYTES)})`);
    expect(result.markdown).toContain(`![图](${dataUrl('image/webp', WEBP_BYTES)})`);
    expect(result.markdown).toContain(`![动图](${dataUrl('image/gif', GIF_BYTES)})`);
  });

  it('supports URL-encoded spaces and Chinese filenames', () => {
    writeVaultFile(`${NOTE_DIR}/assets/二叉树 示例.png`, PNG_BYTES);
    writeVaultFile(`${NOTE_DIR}/assets/中文图.jpg`, JPG_BYTES);
    const markdown = [
      '![空格](assets/%E4%BA%8C%E5%8F%89%E6%A0%91%20%E7%A4%BA%E4%BE%8B.png)',
      '![中文](assets/中文图.jpg)'
    ].join('\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(2);
    expect(result.skippedCount).toBe(0);
    expect(result.markdown).toContain(`![空格](${dataUrl('image/png', PNG_BYTES)})`);
    expect(result.markdown).toContain(`![中文](${dataUrl('image/jpeg', JPG_BYTES)})`);
  });

  it('preserves markdown image titles and angle-bracket destinations', () => {
    writeVaultFile(`${NOTE_DIR}/assets/tree.png`, PNG_BYTES);
    const markdown = ['![树](assets/tree.png "树形图")', '![角](<assets/tree.png>)'].join('\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(2);
    expect(result.markdown).toContain(`![树](${dataUrl('image/png', PNG_BYTES)} "树形图")`);
    expect(result.markdown).toContain(`![角](${dataUrl('image/png', PNG_BYTES)})`);
  });

  it('never rewrites markdown images inside fenced code blocks (``` and ~~~)', () => {
    writeVaultFile(`${NOTE_DIR}/assets/tree.png`, PNG_BYTES);
    const markdown = [
      '![可见](assets/tree.png)',
      '',
      '```md',
      '![代码块内](assets/tree.png)',
      '```',
      '',
      '~~~',
      '![波浪围栏内](assets/tree.png)',
      '~~~'
    ].join('\r\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(result.markdown).toContain(`![可见](${dataUrl('image/png', PNG_BYTES)})`);
    expect(result.markdown).toContain('![代码块内](assets/tree.png)');
    expect(result.markdown).toContain('![波浪围栏内](assets/tree.png)');
    expect(result.markdown).toContain('\r\n');
  });

  it('does not rewrite markdown image syntax inside inline code spans', () => {
    writeVaultFile(`${NOTE_DIR}/assets/tree.png`, PNG_BYTES);
    const markdown = '写法 `![示例](assets/tree.png)` 与真实图片 ![真图](assets/tree.png)';

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(1);
    expect(result.markdown).toContain('`![示例](assets/tree.png)`');
    expect(result.markdown).toContain(`![真图](${dataUrl('image/png', PNG_BYTES)})`);
  });

  it('rejects ../../ traversal and absolute paths, keeping every target verbatim', () => {
    const outsideAsset = path.join(tmpRoot, 'secret.png');
    fs.writeFileSync(outsideAsset, PNG_BYTES);
    // A shallow note (notes/…) needs two `..` to leave the vault.
    const shallowMarkdown = [
      '![逃逸](../../secret.png)',
      `![绝对](${outsideAsset})`,
      '![系统](/etc/passwd)'
    ].join('\n');
    const shallow = inlineVaultRelativeImages(shallowMarkdown, 'notes/浅层笔记.md', vaultRoot);
    expect(shallow.inlinedCount).toBe(0);
    expect(shallow.skippedCount).toBe(3);
    expect(shallow.markdown).toBe(shallowMarkdown);

    // The standard note path is deeper, so escaping needs more `..` segments.
    const deepMarkdown = '![深逃逸](../../../../secret.png)';
    const deep = inlineVaultRelativeImages(deepMarkdown, STANDARD_NOTE, vaultRoot);
    expect(deep.inlinedCount).toBe(0);
    expect(deep.skippedCount).toBe(1);
    expect(deep.markdown).toBe(deepMarkdown);
  });

  it('rejects a symlink inside the vault that resolves outside the vault', () => {
    const outsideAsset = path.join(tmpRoot, 'secret.png');
    fs.writeFileSync(outsideAsset, PNG_BYTES);
    const linkAbs = path.join(vaultRoot, ...NOTE_DIR.split('/'), 'assets', 'escape.png');
    fs.mkdirSync(path.dirname(linkAbs), { recursive: true });
    fs.symlinkSync(outsideAsset, linkAbs);
    const markdown = '![软链逃逸](assets/escape.png)';

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(result.markdown).toBe(markdown);
    expect(result.markdown).not.toContain('data:image');
  });

  it('never inlines .svg files, including a .png symlink that resolves to an in-vault .svg', () => {
    writeVaultFile(
      `${NOTE_DIR}/assets/vector.svg`,
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    );
    const linkAbs = path.join(vaultRoot, ...NOTE_DIR.split('/'), 'assets', 'disguised.png');
    fs.symlinkSync(path.join(vaultRoot, ...NOTE_DIR.split('/'), 'assets', 'vector.svg'), linkAbs);
    const markdown = ['![矢量](assets/vector.svg)', '![伪装](assets/disguised.png)'].join('\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(0);
    expect(result.skippedCount).toBe(2);
    expect(result.markdown).toBe(markdown);
    expect(result.markdown).not.toContain('data:image');
  });

  it('skips missing images gracefully and counts them', () => {
    const markdown = '![缺失](assets/missing.png)';

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.inlinedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(result.markdown).toBe(markdown);
  });

  it('skips a single image larger than maxImageBytes', () => {
    expect(MAX_INLINE_IMAGE_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_INLINE_TOTAL_BYTES).toBe(16 * 1024 * 1024);
    writeVaultFile(`${NOTE_DIR}/assets/big.png`, Buffer.alloc(64, 7));
    const markdown = '![大图](assets/big.png)';

    const rejected = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot, {
      maxImageBytes: 32
    });
    expect(rejected.inlinedCount).toBe(0);
    expect(rejected.skippedCount).toBe(1);
    expect(rejected.markdown).toBe(markdown);

    const accepted = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot, {
      maxImageBytes: 64
    });
    expect(accepted.inlinedCount).toBe(1);
    expect(accepted.markdown).toContain(`![大图](${dataUrl('image/png', Buffer.alloc(64, 7))})`);
  });

  it('stops inlining once maxTotalBytes would be exceeded', () => {
    writeVaultFile(`${NOTE_DIR}/assets/a.png`, Buffer.alloc(40, 1));
    writeVaultFile(`${NOTE_DIR}/assets/b.png`, Buffer.alloc(40, 2));
    writeVaultFile(`${NOTE_DIR}/assets/c.png`, Buffer.alloc(40, 3));
    const markdown = ['![一](assets/a.png)', '![二](assets/b.png)', '![三](assets/c.png)'].join(
      '\n'
    );

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot, {
      maxTotalBytes: 90
    });

    expect(result.inlinedCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(result.markdown).toContain('![一](data:image/png;base64,');
    expect(result.markdown).toContain('![二](data:image/png;base64,');
    expect(result.markdown).toContain('![三](assets/c.png)');
  });

  it('ignores external http/https/data/studydesk-card links without counting them as skipped', () => {
    const markdown = [
      '![网络](https://example.com/a.png)',
      '![明文](http://example.com/b.png)',
      '![内嵌](data:image/png;base64,AAAA)',
      '![卡片](studydesk-card:card-001)'
    ].join('\n');

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.markdown).toBe(markdown);
    expect(result.inlinedCount).toBe(0);
    expect(result.skippedCount).toBe(0);
  });

  it('returns the exact original markdown when it has no image syntax', () => {
    const markdown = '# 标题\n\n没有图片的笔记。\n';

    const result = inlineVaultRelativeImages(markdown, STANDARD_NOTE, vaultRoot);

    expect(result.markdown).toBe(markdown);
    expect(result.inlinedCount).toBe(0);
    expect(result.skippedCount).toBe(0);
  });
});

describe('W30 preload IPC channel unification', () => {
  const channelLiteral = /['"`][a-z][a-z0-9-]*:[a-z0-9-]+['"`]/;
  const bareIpcRendererCall =
    /ipcRenderer\s*\.\s*(?:invoke|send|on|sendSync|removeListener)\s*\(\s*['"`]/;
  const bareSubscribeCall = /\bsubscribe(?:\s*<[^()]*>)?\s*\(\s*['"`]/;

  it('contains no bare string channel in ipcRenderer.invoke/send/on/removeListener calls', () => {
    for (const file of [PRELOAD_APP, PRELOAD_SELECTOR]) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source, `${path.basename(file)} still has a bare ipcRenderer channel`).not.toMatch(
        bareIpcRendererCall
      );
      expect(
        source,
        `${path.basename(file)} still has a channel-shaped string literal`
      ).not.toMatch(channelLiteral);
    }
  });

  it('routes every subscription and IPC.* reference through the shared constants', () => {
    const appSource = fs.readFileSync(PRELOAD_APP, 'utf8');
    const selectorSource = fs.readFileSync(PRELOAD_SELECTOR, 'utf8');
    expect(appSource).not.toMatch(bareSubscribeCall);

    const ipcKeys = new Set(Object.keys(IPC));
    const practiceV2Keys = new Set(Object.keys(PRACTICE_V2_IPC));
    const practiceV3Keys = new Set(Object.keys(PRACTICE_V3_IPC));
    const ipcReference = /(?<![A-Za-z0-9_])IPC\.([A-Za-z0-9_]+)/g;
    const practiceV2Reference = /(?<![A-Za-z0-9_])PRACTICE_V2_IPC\.([A-Za-z0-9_]+)/g;
    const practiceV3Reference = /(?<![A-Za-z0-9_])PRACTICE_V3_IPC\.([A-Za-z0-9_]+)/g;
    for (const source of [appSource, selectorSource]) {
      for (const match of source.matchAll(ipcReference)) {
        expect(ipcKeys.has(match[1] ?? ''), `unknown IPC constant IPC.${match[1]}`).toBe(true);
      }
      for (const match of source.matchAll(practiceV2Reference)) {
        expect(
          practiceV2Keys.has(match[1] ?? ''),
          `unknown PRACTICE_V2_IPC constant ${match[1]}`
        ).toBe(true);
      }
      for (const match of source.matchAll(practiceV3Reference)) {
        expect(
          practiceV3Keys.has(match[1] ?? ''),
          `unknown PRACTICE_V3_IPC constant ${match[1]}`
        ).toBe(true);
      }
    }
    expect([...appSource.matchAll(practiceV3Reference)].length).toBeGreaterThanOrEqual(24);
    // 81 former hardcoded app channels + selector's 3 channels all moved to IPC.*.
    expect([...appSource.matchAll(ipcReference)].length).toBeGreaterThanOrEqual(81);
    for (const key of ['SelectionComplete', 'SelectionCancel', 'SelectorReset']) {
      expect(selectorSource).toContain(`IPC.${key}`);
    }
  });

  it('keeps every IPC constant value unique and aligned with the plugin channel tables', () => {
    const values = Object.values(IPC);
    expect(new Set(values).size).toBe(values.length);

    const pdfPlugin = fs.readFileSync(path.join(REPO_ROOT, 'src/plugins/pdf-ppt/index.ts'), 'utf8');
    const practiceIpc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/plugins/practice/ipc.ts'),
      'utf8'
    );
    const pdfChannels = [...new Set([...pdfPlugin.matchAll(/'(pdf:[a-z-]+)'/g)].map((m) => m[1]))];
    const practiceChannels = [
      ...new Set([...practiceIpc.matchAll(/'(practice:[a-z-]+)'/g)].map((m) => m[1]))
    ];
    expect(pdfChannels.length).toBe(9);
    expect(practiceChannels.length).toBe(13);
    const known = new Set(values);
    for (const channel of [...pdfChannels, ...practiceChannels]) {
      expect(known.has(channel ?? ''), `IPC constants missing channel ${channel}`).toBe(true);
    }
  });

  it('preserves the original channel strings for the moved pdf/practice/core entries', () => {
    expect(IPC.PdfPick).toBe('pdf:pick');
    expect(IPC.PdfImport).toBe('pdf:import');
    expect(IPC.PdfList).toBe('pdf:list');
    expect(IPC.PdfDelete).toBe('pdf:delete');
    expect(IPC.PdfRenderPage).toBe('pdf:render-page');
    expect(IPC.PdfSaveExcerpt).toBe('pdf:save-excerpt');
    expect(IPC.PdfListExcerpts).toBe('pdf:list-excerpts');
    expect(IPC.PdfDeleteExcerpt).toBe('pdf:delete-excerpt');
    expect(IPC.PdfPromoteTask).toBe('pdf:promote-task');
    expect(IPC.PracticeSummary).toBe('practice:summary');
    expect(IPC.PracticeListQuestions).toBe('practice:list-questions');
    expect(IPC.PracticeCreateQuestion).toBe('practice:create-question');
    expect(IPC.PracticeUpdateQuestion).toBe('practice:update-question');
    expect(IPC.PracticeDeleteQuestion).toBe('practice:delete-question');
    expect(IPC.PracticeGeneratePaper).toBe('practice:generate-paper');
    expect(IPC.PracticeListPapers).toBe('practice:list-papers');
    expect(IPC.PracticeGetPaper).toBe('practice:get-paper');
    expect(IPC.PracticeSubmitAttempt).toBe('practice:submit-attempt');
    expect(IPC.PracticeCorrectAttempt).toBe('practice:correct-attempt');
    expect(IPC.PracticeListAttempts).toBe('practice:list-attempts');
    expect(IPC.PracticeCompletePaper).toBe('practice:complete-paper');
    expect(IPC.PracticeExportPaper).toBe('practice:export-paper');
    expect(IPC.NotesRead).toBe('notes:read');
    expect(IPC.CourseSetBounds).toBe('course:set-bounds');
    expect(IPC.SelectorReset).toBe('selector:reset');
  });
});

describe('W30 main process wiring guards', () => {
  it('only accepts course:set-bounds from the main window webContents', () => {
    const mainContents = { id: 'main-window' };
    const detachedContents = { id: 'detached-module-window' };
    expect(isCourseBoundsSender(mainContents, mainContents)).toBe(true);
    expect(isCourseBoundsSender(detachedContents, mainContents)).toBe(false);
    expect(isCourseBoundsSender(null, mainContents)).toBe(false);
    expect(isCourseBoundsSender(mainContents, undefined)).toBe(false);
  });

  it('guards the IPC.CourseSetBounds listener with isCourseBoundsSender', () => {
    const source = fs.readFileSync(MAIN_SOURCE, 'utf8');
    const start = source.indexOf('trustedIpc.on(IPC.CourseSetBounds');
    const end = source.indexOf('trustedIpc.handle(IPC.CourseWebOp');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handler = source.slice(start, end);
    expect(handler).toContain('isCourseBoundsSender(event.sender, runtime?.win.webContents)');
    expect(handler).toContain('return;');
  });

  it('wires IPC.NotesRead through inlineVaultRelativeImages', () => {
    const source = fs.readFileSync(MAIN_SOURCE, 'utf8');
    const start = source.indexOf('trustedIpc.handle(IPC.NotesRead');
    const end = source.indexOf('trustedIpc.handle(IPC.NotesCopyText');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handler = source.slice(start, end);
    expect(handler).toContain('inlineVaultRelativeImages(');
    expect(handler).toContain('content');
    expect(source).toContain("import { inlineVaultRelativeImages } from './notesAssetReader'");
  });
});
