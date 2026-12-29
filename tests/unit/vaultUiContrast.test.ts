import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

function loadTokens(): Map<string, string> {
  const css = read('src/renderer/src/styles/tokens.css');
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
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) throw new Error(`expected hex color, got ${hex}`);
  const value = match[1];
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return (
    0.2126 * channelToLinear(red) + 0.7152 * channelToLinear(green) + 0.0722 * channelToLinear(blue)
  );
}

function contrast(tokens: Map<string, string>, foreground: string, background: string): number {
  const front = luminance(resolve(tokens, foreground));
  const back = luminance(resolve(tokens, background));
  return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
}

const tokens = loadTokens();

describe('vault Paper contrast and visual tokens', () => {
  const pairs: Array<[string, string, string]> = [
    ['primary text on paper', '--color-text', '--color-surface'],
    ['secondary text on warm tree', '--color-text-secondary', '--color-surface-subtle'],
    ['muted text on warm tree', '--color-text-muted', '--color-surface-subtle'],
    ['brand text on brand soft', '--color-brand-text', '--color-brand-soft'],
    ['tab bar secondary text', '--color-text-secondary', '--color-bg'],
    ['warning banner text', '--color-warning', '--color-warning-soft'],
    ['danger banner text', '--color-danger', '--color-danger-soft'],
    ['success banner text', '--color-success', '--color-success-soft'],
    ['primary action text', '--color-accent-contrast', '--color-brand']
  ];

  for (const [label, foreground, background] of pairs) {
    it(`${label} meets 4.5:1`, () => {
      expect(contrast(tokens, foreground, background)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('keeps the focus ring at least 3:1 against vault surfaces', () => {
    expect(contrast(tokens, '--color-focus', '--color-surface')).toBeGreaterThanOrEqual(3);
    expect(contrast(tokens, '--color-focus', '--color-surface-subtle')).toBeGreaterThanOrEqual(3);
  });

  it('uses the Paper radius ladder and semantic tokens without raw hex colors', () => {
    const workspaceCss = read('src/renderer/src/styles/vault-workspace.css');
    const treeCss = read('src/renderer/src/styles/vault-tree.css');
    for (const radius of ['12px', '10px', '8px', '6px']) {
      expect(workspaceCss).toContain(`border-radius: ${radius};`);
    }
    expect(treeCss).toContain('border-radius: 8px;');
    expect(treeCss).toContain('border-radius: 10px;');
    expect(treeCss).toContain('border-radius: 6px;');

    const vaultDir = path.join(root, 'src/renderer/src/modules/vault');
    const vaultSources = [
      read('src/renderer/src/modules/VaultNotesModule.tsx'),
      ...fs
        .readdirSync(vaultDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .map((name) => fs.readFileSync(path.join(vaultDir, name), 'utf8'))
    ];
    for (const source of [workspaceCss, treeCss, ...vaultSources]) {
      expect(source).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });

  it('provides one consistent 1.6px monochrome SVG icon family', () => {
    const icons = read('src/renderer/src/modules/vault/VaultIcons.tsx');
    expect(icons).toContain('size = 16');
    expect(icons).toContain('strokeWidth = 1.6');
    expect(icons).toContain("fill: 'none'");
    expect(icons).toContain("stroke: 'currentColor'");
    expect(icons).not.toContain('fill="currentColor"');
    for (const icon of [
      'NewNoteIcon',
      'NewFolderIcon',
      'SidebarCollapseIcon',
      'SidebarExpandIcon',
      'ChevronRightIcon',
      'SearchIcon',
      'FileTextIcon',
      'FolderIcon',
      'EditIcon',
      'ReadingIcon',
      'SourceIcon',
      'OutlineIcon',
      'ObsidianIcon',
      'FileManagerIcon',
      'RefreshIcon',
      'MoreIcon',
      'TrashIcon',
      'LockIcon',
      'ArrowLeftIcon',
      'ArrowRightIcon',
      'CloseIcon',
      'FlashcardIcon',
      'PopoutWindowIcon'
    ]) {
      expect(icons).toContain(`export function ${icon}`);
    }
  });

  it('contains no emoji or legacy unicode glyph controls in the vault UI', () => {
    const vaultDir = path.join(root, 'src/renderer/src/modules/vault');
    const sources = [
      read('src/renderer/src/modules/VaultNotesModule.tsx'),
      ...fs
        .readdirSync(vaultDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .map((name) => fs.readFileSync(path.join(vaultDir, name), 'utf8'))
    ];
    for (const glyph of [
      '🔒',
      '◇',
      '▣',
      '✦',
      '≡',
      '◈',
      '↗',
      '↻',
      '⌫',
      '↕',
      '↘',
      '☰',
      '⇲',
      '›',
      '‹',
      '＋',
      '×',
      '•',
      '☷',
      '⌄',
      '←',
      '→',
      '⌖'
    ]) {
      for (const source of sources) expect(source).not.toContain(glyph);
    }
  });
});
