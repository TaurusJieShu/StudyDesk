import { expect, it } from 'vitest';
import fs from 'node:fs';

it('removes source editor borders and focus outlines inside the vault', () => {
  const css = fs.readFileSync('src/renderer/src/styles/live-markdown.css', 'utf8');
  for (const selector of [
    '.vault-editor-host .live-md-source-area {',
    '.vault-editor-host .live-md-editor.is-source {'
  ]) {
    const rule = css.split(selector)[1]?.split('}')[0];
    expect(rule).toContain('border: none');
    expect(rule).toContain('outline: none');
    expect(rule).toContain('box-shadow: none');
  }
  expect(css).toContain('.vault-editor-host .live-md-source-area:focus-visible');
});
