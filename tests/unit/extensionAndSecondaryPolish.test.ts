import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'postcss';

const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const channels = hex.match(/[\da-f]{2}/gi)!.map((part) => {
      const value = parseInt(part, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

describe('extension and secondary Paper polish', () => {
  it('keeps extension permissions narrow and presents neutral capture copy', () => {
    const manifest = JSON.parse(read('extension/manifest.json'));
    expect(manifest.permissions).toEqual([
      'activeTab',
      'scripting',
      'tabCapture',
      'offscreen',
      'storage'
    ]);
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*']);
    expect(manifest.optional_permissions).toEqual(['cookies']);
    expect(manifest.optional_host_permissions).toEqual(['https://*/*', 'http://*/*']);
    expect(manifest.content_scripts ?? []).toEqual([]);
    const copy = read('extension/popup.html') + read('extension/popup.js');
    expect(copy).not.toMatch(/录课|看课|课后|本课|课程页|课程网页|课程页面|老师原话|单录原话/);
    expect(copy).toContain('一键蒸馏当前视频');
    const css = read('extension/popup.css');
    for (const token of ['#faf6ef', '#fffdf9', '#1f6f5c', 'width: 380px'])
      expect(css).toContain(token);
    expect(read('extension/popup.html')).toContain('id="sealedStrip"');
    expect(read('extension/popup.html')).toContain('id="previewGrid"');
  });

  it('parses both scoped stylesheets and uses legible Paper colors and rounded surfaces', () => {
    for (const name of ['settings', 'practice']) {
      const css = read(`src/renderer/src/styles/${name}-polish.css`);
      expect(() => parse(css)).not.toThrow();
      expect(css).toContain(`.${name}-module`);
      for (const token of ['12px', '8px', '#fffdf9', '#1f6f5c', ':focus-visible'])
        expect(css).toContain(token);
    }
    expect(contrast('2a2318', 'fffdf9')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('5b503f', 'faf6ef')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('1f6f5c', 'fffdf9')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps practice placeholders general and imports its visual layer', () => {
    const source = read('src/renderer/src/modules/PracticeModule.tsx');
    expect(source).toContain("import '../styles/practice-polish.css'");
    expect(source).toContain('placeholder="分类标签（可选）"');
    expect(source).not.toMatch(/placeholder="[^"]*(数据结构|行测)/);
  });
});
