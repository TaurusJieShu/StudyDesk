import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import type * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopSystemLabels } from '../../src/shared/shortcutLabels';
import { SettingsModule } from '../../src/renderer/src/modules/SettingsModule';

const renderState = vi.hoisted(() => ({ system: false }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  return {
    ...actual,
    useState: (initial: unknown) =>
      actual.useState(renderState.system && initial === 'general' ? 'system' : initial)
  };
});

const read = (name: string): string => fs.readFileSync(path.resolve(name), 'utf8');

afterEach(() => {
  renderState.system = false;
  vi.unstubAllGlobals();
});

describe('Windows presentation and video portability', () => {
  it.each(['win32', 'darwin'] as const)('renders the appropriate ASR options on %s', (platform) => {
    vi.stubGlobal('window', { studydesk: { platform } });
    const html = renderToStaticMarkup(
      createElement(SettingsModule, { state: null, initialSection: 'asr' } as unknown as Parameters<
        typeof SettingsModule
      >[0])
    );
    expect(html).toContain('data-testid="asr-provider-local-whisper"');
    expect(html).toContain('data-testid="asr-provider-openai-api"');
    expect(html.includes('data-testid="asr-provider-macos-speech"')).toBe(platform === 'darwin');
  });

  it.each(['win32', 'darwin'] as const)(
    'renders the appropriate OCR description on %s',
    (platform) => {
      renderState.system = true;
      vi.stubGlobal('window', { studydesk: { platform } });
      const html = renderToStaticMarkup(
        createElement(SettingsModule, { state: null } as unknown as Parameters<
          typeof SettingsModule
        >[0])
      );
      expect(html.includes('macOS Vision')).toBe(platform === 'darwin');
      expect(html.includes('首版暂未内置本机免密钥 OCR')).toBe(platform === 'win32');
      expect(html).toContain('STUDYDESK_OCR_BIN');
    }
  );

  it('keeps the OCR descriptions platform-specific and warns about old ASR settings', () => {
    const source = read('src/renderer/src/modules/SettingsModule.tsx');
    expect(source).toContain("!isMacDesktop && asrProvider === 'macos-speech'");
    expect(source).toMatch(
      /isMacDesktop \? \([\s\S]*?macOS Vision[\s\S]*?\) : \([\s\S]*?首版暂未内置本机免密钥 OCR/
    );
    expect(source).toContain('STUDYDESK_OCR_BIN');
  });

  it('reserves overlay controls and positions the native select indicator', () => {
    const css = read('src/renderer/src/styles/app.css');
    expect(css).toMatch(
      /:root\[data-platform='win32'\] \.topbar,[\s\S]*?\.detached-titlebar\s*\{[^}]*padding-right:\s*max\(144px, calc\(100vw - env\(titlebar-area-width, calc\(100vw - 144px\)\)\)\)/
    );
    expect(css).toContain('env(titlebar-area-height, var(--topbar-height))');
    expect(css).toMatch(
      /select:not\(\[multiple\]\)\s*\{[^}]*padding-right:\s*30px;[^}]*background-image:\s*url\("data:image\/svg\+xml/
    );
    expect(css).toMatch(/background-position:\s*right 10px center/);
  });

  it('guards optional flags, Windows path aliases and hidden media commands', () => {
    const vault = read('src/entities/notes/vaultVideoStorage.ts');
    const material = read('src/plugins/video-distill/materialVersion.ts');
    const commands = read('src/plugins/video-distill/commands.ts');
    for (const source of [vault, material]) {
      expect(source).toContain('fs.constants.O_NOFOLLOW ?? 0');
      expect(source).toContain('path.win32.normalize(unprefixed)');
      expect(source).toContain('toLowerCase()');
      expect(source).toContain('path.relative(comparablePath(root');
    }
    expect(material).toContain('fs.constants.O_NONBLOCK ?? 0');
    expect(vault).toContain("errorCode(error) !== 'EBUSY'");
    expect(vault).toContain("'ENOTSUP'");
    expect(vault).toContain('已保留原视频');
    expect(commands).toContain('windowsHide: true');
    expect(commands).toContain('/^(ffmpeg|ffprobe|yt-dlp)$/i');
  });
});

describe('Windows window shell', () => {
  it('uses platform-scoped shell styles and clamps the sidebar menu', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain("app.setAppUserModelId('com.studydesk.app')");
    expect(main).toContain("color: '#fffdf9'");
    expect(main).toContain('autoHideMenuBar');
    expect(main).toContain('screen.getPrimaryDisplay().workArea');
    const css = read('src/renderer/src/styles/app.css');
    expect(css).toContain("[data-platform='win32'] .snav-top");
    expect(css).toContain('scrollbar-color: #d3c5ad transparent');
    expect(css).toContain('-webkit-font-smoothing: auto');
    const sidebar = read('src/renderer/src/ui/SidebarNav.tsx');
    expect(sidebar).toContain('window.innerWidth - rect.width');
    expect(sidebar).toContain('window.innerHeight - rect.height');
  });
});

describe('platform-specific desktop labels', () => {
  it('provides appropriate text and install commands on Windows and macOS', () => {
    expect(desktopSystemLabels('win32')).toMatchObject({
      fileManager: '文件资源管理器',
      trash: '回收站',
      paste: 'Ctrl+V',
      save: 'Ctrl+Enter',
      saveContinue: 'Ctrl+Shift+Enter',
      ytDlp: 'winget install yt-dlp.yt-dlp'
    });
    expect(desktopSystemLabels('darwin')).toMatchObject({
      fileManager: 'Finder',
      trash: '废纸篓',
      paste: '⌘V',
      ytDlp: 'brew install yt-dlp'
    });
  });
  it('keeps platform-specific wording in the shared helper', () => {
    for (const file of [
      'src/renderer/src/modules/vault/VaultDocumentMenu.tsx',
      'src/renderer/src/modules/vault/VaultTreeContextMenu.tsx',
      'src/renderer/src/modules/VaultNotesModule.tsx',
      'src/renderer/src/modules/DistillQueueModule.tsx',
      'src/renderer/src/ui/TaskMaterialDrawer.tsx',
      'src/renderer/src/modules/practice-v2/components/ExportSheetModal.tsx',
      'src/renderer/src/modules/practice-v2/components/FastCaptureModal.tsx',
      'src/renderer/src/modules/desk-home/StudyDeskHomeView.tsx',
      'src/renderer/src/modules/SettingsModule.tsx',
      'src/main/main.ts',
      'src/entities/notes/vaultVideoStorage.ts',
      'src/plugins/video-distill/localSplit.ts',
      'src/plugins/video-distill/service.ts',
      'src/plugins/pdf-ppt/renderer.ts'
    ])
      expect(read(file)).not.toMatch(/Finder|废纸篓|⌘|brew install/);
  });
});
