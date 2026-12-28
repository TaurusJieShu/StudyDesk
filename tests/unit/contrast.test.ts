import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const TOKENS_PATH = path.resolve(__dirname, '../../src/renderer/src/styles/tokens.css');

function loadTokens(): Map<string, string> {
  const css = fs.readFileSync(TOKENS_PATH, 'utf8');
  const map = new Map<string, string>();
  const pattern = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match: RegExpExecArray | null = pattern.exec(css);
  while (match) {
    const name = match[1];
    const value = match[2];
    if (name && value) map.set(name, value.trim());
    match = pattern.exec(css);
  }
  return map;
}

function resolve(tokens: Map<string, string>, name: string, depth = 0): string {
  if (depth > 10) throw new Error(`token cycle at ${name}`);
  const raw = tokens.get(name);
  if (!raw) throw new Error(`missing token ${name}`);
  const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(raw);
  if (ref?.[1]) return resolve(tokens, ref[1], depth + 1);
  return raw;
}

function channelToLinear(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) throw new Error(`expected hex color, got ${hex}`);
  const value = match[1];
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

function contrast(tokens: Map<string, string>, foreground: string, background: string): number {
  const fg = luminance(resolve(tokens, foreground));
  const bg = luminance(resolve(tokens, background));
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

const tokens = loadTokens();

describe('paper light theme contrast (WCAG 2.1)', () => {
  const textPairs: Array<[string, string, string]> = [
    ['primary text on app bg', '--color-text', '--color-bg'],
    ['primary text on panel', '--color-text', '--panel-bg'],
    ['primary text on card', '--color-text', '--card-bg'],
    ['note input placeholder', '--input-placeholder', '--card-bg'],
    ['secondary text on card', '--color-text-secondary', '--card-bg'],
    ['muted text on card', '--color-text-muted', '--card-bg'],
    ['muted text on subtle surface', '--color-text-muted', '--color-surface-subtle'],
    ['transcript on card', '--transcript-text', '--card-bg'],
    ['evidence text on card', '--evidence-text', '--card-bg'],
    ['evidence time on card', '--evidence-time', '--card-bg'],
    ['evidence toggle on card', '--evidence-toggle-text', '--card-bg'],
    ['organize text on organize slot', '--organize-text', '--organize-bg'],
    ['organize tag on organize slot', '--organize-tag', '--organize-bg'],
    ['organize copy on organize slot', '--organize-copy', '--organize-bg'],
    ['nightly footer on panel', '--footer-text', '--panel-bg'],
    ['anchor text on card', '--anchor-text', '--card-bg'],
    ['brand text on brand soft', '--color-brand-text', '--color-brand-soft'],
    ['topbar secondary', '--color-text-secondary', '--topbar-bg'],
    ['topbar muted', '--color-text-muted', '--topbar-bg'],
    ['primary button text', '--primary-text', '--primary-bg'],
    ['solid primary text', '--on-solid', '--color-brand'],
    ['disabled primary text', '--on-solid', '--color-brand-disabled'],
    ['accent button text', '--color-accent-contrast', '--color-accent'],
    ['danger warning', '--color-danger', '--panel-bg'],
    ['success status', '--color-success', '--panel-bg'],
    ['warning status', '--color-warning', '--panel-bg'],
    ['keycap text', '--kbd-text', '--kbd-bg'],
    ['ghost button text', '--ghost-text', '--topbar-bg'],
    ['action button text', '--action-text', '--action-bg']
  ];

  for (const [label, foreground, background] of textPairs) {
    it(`${label} ≥ 4.5:1`, () => {
      const ratio = contrast(tokens, foreground, background);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('focus ring ≥ 3:1 against surfaces (WCAG 2.2 non-text)', () => {
    expect(contrast(tokens, '--color-focus', '--panel-bg')).toBeGreaterThanOrEqual(3);
    expect(contrast(tokens, '--color-focus', '--card-bg')).toBeGreaterThanOrEqual(3);
    expect(contrast(tokens, '--color-focus', '--input-bg')).toBeGreaterThanOrEqual(3);
  });

  it('current-card accent border ≥ 3:1 against card surface', () => {
    expect(contrast(tokens, '--card-current-border', '--card-bg')).toBeGreaterThanOrEqual(3);
  });
});
