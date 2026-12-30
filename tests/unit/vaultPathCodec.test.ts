import { describe, expect, it } from 'vitest';
import {
  decodeVaultAssetPathname,
  decodeMarkdownLinkPath,
  encodeMarkdownLinkPath,
  encodeMarkdownLinkSegment,
  encodeVaultAssetUrl,
  isManagedNotesRelPath,
  resolveMarkdownRelativeTarget,
  validateVaultRelPath
} from '../../src/entities/notes/vaultPathCodec';
describe('vault paths', () => {
  it('encodes segments once and preserves plus and punctuation', () => {
    const name = 'notes/assets/中文 #?%+.png';
    const url = encodeVaultAssetUrl(name, 3);
    expect(decodeVaultAssetPathname(url.split('/').slice(3).join('/').split('?')[0])).toBe(name);
  });
  it('rejects traversal and encoded separators', () => {
    for (const x of ['/%2Fetc', '/%00', '/a//b', '/%xx', '/../a', '/C%3A/a'])
      expect(decodeVaultAssetPathname(x)).toBeNull();
    expect(decodeVaultAssetPathname('/%252e%252e/a')).toBe('%2e%2e/a');
    expect(validateVaultRelPath('notes/../a')).toBe(false);
    expect(validateVaultRelPath('notes/.tmp-a', { allowHidden: true })).toBe(false);
    expect(isManagedNotesRelPath('notes2/a')).toBe(false);
    for (const name of ['assets', 'ASSETS', 'Assets']) {
      expect(validateVaultRelPath(`notes/course/${name}/secret.md`)).toBe(false);
    }
  });
  it('resolves relative destinations and suffixes safely', () => {
    expect(
      resolveMarkdownRelativeTarget('notes/a/n.md', '../assets/%E4%B8%AD%20%23%3F%25%2B.png?x#y')
    ).toBe('notes/assets/中 #?%+.png');
    expect(resolveMarkdownRelativeTarget('n.md', '../a')).toBeNull();
    expect(resolveMarkdownRelativeTarget('n.md', 'https://x')).toBeNull();
    expect(resolveMarkdownRelativeTarget('n.md', 'a%2Fb')).toBeNull();
    expect(resolveMarkdownRelativeTarget('notes/n.md', '.obsidian/a.png')).toBeNull();
    expect(decodeVaultAssetPathname('/notes/%2Egit/a.png')).toBeNull();
  });
  it('encodes markdown link destinations per segment with spaces, parentheses, # and %', () => {
    const raw = 'notes/复习 (一) #100%.png';
    const encoded = encodeMarkdownLinkPath(raw);
    expect(encoded).toBe('notes/%E5%A4%8D%E4%B9%A0%20%28%E4%B8%80%29%20%23100%25.png');
    // Re-encoding is avoided by encoding only raw filesystem paths once.
    expect(encoded).not.toContain('%2528');
    expect(decodeMarkdownLinkPath(encoded)).toBe(raw);
    expect(encodeMarkdownLinkSegment('a b(1)#2%.png')).toBe('a%20b%281%29%232%25.png');
    expect(resolveMarkdownRelativeTarget('notes/n.md', '复习%20%28%E4%B8%80%29.md')).toBe(
      'notes/复习 (一).md'
    );
    expect(decodeMarkdownLinkPath('%E0%A4%A')).toBeNull();
  });
});
