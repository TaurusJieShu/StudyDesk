import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmptyState } from '../../src/renderer/src/ui/EmptyState';

const read = (file: string): string => readFileSync(file, 'utf8');
const notes = read('src/renderer/src/ui/NotesPanel.tsx');
const card = read('src/renderer/src/ui/CardItem.tsx');
const video = read('src/renderer/src/modules/VideoCourseModule.tsx');
const css = read('src/renderer/src/styles/workbench-polish.css');

describe('workbench paper polish', () => {
  it('uses neutral labels and offers three keyboard steps', () => {
    const empty = renderToStaticMarkup(createElement(EmptyState));
    expect(empty).toContain('框选画面');
    expect(empty).toContain('记一句');
    expect(empty).toContain('抓取最近 30 秒语音转写');
    expect(empty.match(/<li>/g)).toHaveLength(3);
    expect(notes + card + video + empty).not.toMatch(/老师原话|深度学习|课程网页|刷课/);
    expect(card).toContain('语音转写');
  });

  it('keeps edge scrollports and constrains their reading contents', () => {
    expect(css).toMatch(/\.notes-panel\.is-focused \.cards-scroll/);
    expect(css).toMatch(/\.notes-panel\.is-detached \.cards-scroll/);
    expect(css).toMatch(/\.notes-panel\.notes-panel\.is-focused > \.md-notebook/);
    expect(css).toMatch(/\.notes-panel\.notes-panel\.is-detached > \.md-notebook/);
    expect(css).toContain('max-width: 1000px');
    expect(css).toContain('border-radius: 10px');
    expect(css).toContain('border-radius: 12px');
  });

  it('preserves accessible labels, card actions and modal form labels', () => {
    expect(card).toContain('aria-expanded={expanded}');
    expect(card).toContain('card-hover-action');
    expect(card).toContain('alt={`${card.anchor} 媒体截图`}');
    expect(css).toContain('.notes-panel .card:focus-within');
    expect(notes).toContain('<label className="vault-field">');
    expect(notes).toContain('分类（可选）');
    expect(notes).toContain('role="dialog"');
    expect(video).toContain('aria-label="媒体页地址栏"');
  });
});
