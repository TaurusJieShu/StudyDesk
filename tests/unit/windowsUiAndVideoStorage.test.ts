import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import type * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsModule } from '../../src/renderer/src/modules/SettingsModule';

const renderState = vi.hoisted(() => ({ system: false }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  return {
    ...actual,
    useState: (initial: unknown) =>
      actual.useState(renderState.system && initial === 'asr' ? 'system' : initial)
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
      createElement(SettingsModule, { state: null } as unknown as Parameters<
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
      /:root\[data-platform='win32'\] \.topbar,[\s\S]*?\.detached-titlebar\s*\{\s*padding-right:\s*144px/
    );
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
