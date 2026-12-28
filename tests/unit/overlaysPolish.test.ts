import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(path, 'utf8');
const ui = (name: string): string => read(`src/renderer/src/ui/${name}.tsx`);

describe('Paper overlay polish', () => {
  it('uses neutral language in the search and shortcut surfaces', () => {
    const text = `${ui('CommandPalette')}\n${ui('ShortcutHelpModal')}`;
    for (const term of ['老师原话', '刷课', '课件', '随堂', '课程地址栏']) {
      expect(text).not.toContain(term);
    }
    expect(text).toContain('伴看笔记');
    expect(text).toContain('文档');
  });

  it('keeps fixed overlay chrome and scrollable content within the viewport', () => {
    const css = read('src/renderer/src/styles/overlays-polish.css');
    for (const rule of [
      'border-radius: 14px',
      'border-radius: 10px',
      'border-radius: 8px',
      'border-radius: 6px',
      'max-height: calc(100vh - 32px)',
      'scrollbar-gutter: stable',
      'overflow-y: auto',
      'prefers-reduced-motion'
    ]) {
      expect(css).toContain(rule);
    }
    expect(ui('PipelineModal')).toContain('className="pipeline-body"');
    expect(ui('FlashcardsReviewDrawer')).toContain('className="flashcards-body"');
  });

  it('exports accessible dialogs and a live toast region', () => {
    for (const name of [
      'CommandPalette',
      'ShortcutHelpModal',
      'PipelineModal',
      'DistillStrategyModal',
      'FlashcardsReviewDrawer'
    ]) {
      const text = ui(name);
      expect(text).toContain(`export function ${name}`);
      expect(text).toContain('role="dialog"');
      expect(text).toContain('aria-modal="true"');
      expect(text).toMatch(/aria-label(?:ledby)?=/);
    }
    expect(ui('ToastStack')).toContain('export function ToastStack');
    expect(ui('ToastStack')).toContain('aria-live="polite"');
  });
});
