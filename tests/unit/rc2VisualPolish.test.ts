import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(path, 'utf8');

describe('RC2 visual polish', () => {
  it('keeps the welcome action white against the brand background in every interactive state', () => {
    const css = read('src/renderer/src/styles/vault-workspace.css');
    expect(css).toMatch(
      /button\.vault-primary-button:focus-visible\s*\{[^}]*color:\s*var\(--color-vault-primary-contrast\);[^}]*background:\s*var\(--color-brand\)/
    );
    expect(css).toContain('button.vault-primary-button:hover:not(:disabled)');
    expect(read('src/renderer/src/styles/tokens.css')).toContain(
      '--color-vault-primary-contrast: #ffffff;'
    );
    // White against #1f6f5c has a contrast ratio above WCAG AA 4.5:1.
    const linear = (value: number): number =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    const luminance =
      0.2126 * linear(31 / 255) + 0.7152 * linear(111 / 255) + 0.0722 * linear(92 / 255);
    expect(1.05 / (luminance + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('uses neutral welcome and ASR copy', () => {
    const welcome = read('resources/start.html');
    expect(welcome).toContain('把要观看的网页视频放进来');
    expect(welcome).toContain('抓最近 30 秒语音并本机转写');
    expect(welcome).not.toMatch(/把正在学的课程放进来|老师讲解/);
    const settings = read('src/renderer/src/modules/SettingsModule.tsx');
    expect(settings).toContain('观看过程中即可随时查看文字覆盖');
    expect(settings).toContain('例如：专有名词、缩写或行业术语');
    expect(settings).not.toContain('课中即可');
  });

  it('keeps source buttons horizontal and removes the old card rule', () => {
    const drawer = read('src/renderer/src/ui/TaskMaterialDrawer.tsx');
    const css = read('src/renderer/src/styles/distill-subview.css');
    expect(drawer).toMatch(/material-source-action[\s\S]*?<PlayIcon size=\{14\}/);
    expect(drawer).toMatch(/material-source-action[\s\S]*?<OpenExternalIcon size=\{14\}/);
    expect(css).toMatch(
      /button\.material-source-action\s*\{[^}]*display:\s*inline-flex;[^}]*white-space:\s*nowrap/
    );
    expect(read('src/renderer/src/styles/app.css')).not.toContain(
      '.paper-card.has-top-rule::before'
    );
  });

  it('keeps compact toolbar actions accessible and styles settings controls', () => {
    const notes = read('src/renderer/src/ui/NotesPanel.tsx');
    expect(notes).toContain('aria-label="自由框选插帧"');
    expect(notes).toContain('aria-label="语音转写"');
    expect(notes).toContain('aria-label="更多"');
    expect(read('src/renderer/src/styles/workbench-polish.css')).toContain('padding-inline: 5px');
    const settings = read('src/renderer/src/styles/settings-polish.css');
    expect(settings).toContain('button.settings-gitignore-button');
    expect(settings).toContain('button.settings-advanced-trigger');
  });
});
