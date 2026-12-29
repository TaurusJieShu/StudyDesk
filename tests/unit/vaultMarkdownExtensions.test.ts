import { createElement, Fragment, isValidElement, type ReactNode, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  extractMarkdownHeadings,
  renderPaperMarkdown
} from '../../src/renderer/src/ui/MarkdownRenderer';
import { LiveMarkdownEditor } from '../../src/renderer/src/ui/LiveMarkdownEditor';
import { resolveSafeMarkdownImage } from '../../src/renderer/src/ui/markdownSyntax';
import { readFileSync } from 'node:fs';

const resolve = (src: string): string | null =>
  src.startsWith('assets/') || src === '../assets/a.png' || src === 'img.png'
    ? `studydesk-asset://vault-file/${src.replace('../', '')}`
    : null;
const render = (markdown: string): string =>
  renderToStaticMarkup(
    createElement(Fragment, null, renderPaperMarkdown(markdown, { resolveImageSrc: resolve }))
  );

describe('Vault Markdown extensions', () => {
  it('resolves block, inline, and reference images without allowing remote or unsafe mappings', () => {
    const html = render(
      '![a](assets/a.png)\n\ninline ![b](../assets/a.png)\n\n![c][ref]\n\n[ref]: assets/c.png'
    );
    expect(html.match(/<img /g)).toHaveLength(3);
    expect(html).toContain('studydesk-asset://vault-file/assets/a.png');
    const resolver = vi.fn(() => 'studydesk-asset://vault-file/a.png');
    expect(
      renderToStaticMarkup(
        createElement(
          Fragment,
          null,
          renderPaperMarkdown('![x](https://example.com/x.png)', { resolveImageSrc: resolver })
        )
      )
    ).not.toContain('<img');
    expect(resolver).not.toHaveBeenCalled();
    expect(resolveSafeMarkdownImage('assets/a', () => 'javascript:alert(1)')).toBeUndefined();
    expect(
      resolveSafeMarkdownImage('assets/a', () => 'studydesk-asset://vault-file.evil/a')
    ).toBeUndefined();
  });
  it('rejects raw protocol URLs and encoded separators before resolution', () => {
    const resolver = vi.fn(() => 'studydesk-asset://vault-file/a.png');
    expect(
      resolveSafeMarkdownImage('studydesk-asset://vault-file/a.png', resolver)
    ).toBeUndefined();
    expect(resolveSafeMarkdownImage('a%2Fb.png', resolver)).toBeUndefined();
    expect(resolver).not.toHaveBeenCalled();
    expect(render('![x](studydesk-asset://vault-file/a.png)')).not.toContain('<img');
    const markup = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        renderPaperMarkdown('![x](a%2Fb.png)', { resolveImageSrc: resolver })
      )
    );
    expect(markup).not.toContain('<img');
    expect(resolver).not.toHaveBeenCalled();
    renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        renderPaperMarkdown('![[a%2Fb.png]]', { resolveImageSrc: resolver })
      )
    );
    expect(resolver).toHaveBeenCalledWith('a%252Fb.png');
  });
  it('renders wikilinks and embeds, while preserving code and math', () => {
    const html = render(
      '[[Note]] [[Note|alias]] [[Note#H]] ![[img.png|120]] ![[missing.png]]\n\n`[[Code]]`\n\n```\n[[Fence]]\n```'
    );
    expect(html).toContain('class="md-wikilink">Note</span>');
    expect(html).toContain('class="md-wikilink">alias</span>');
    expect(html).toContain('class="md-wikilink">Note#H</span>');
    expect(html).toContain('width="120"');
    expect(html).toContain('附图：missing.png');
    expect(html).toContain('<code>[[Fence]]</code>');
    expect(html).toContain('[[Code]]</code>');
    const handler = vi.fn();
    const tree = renderPaperMarkdown('[[Note#H|alias]]', { onClickWikilink: handler });
    type ButtonProps = {
      children?: ReactNode;
      onClick?: (event: { stopPropagation: () => void }) => void;
    };
    const findButton = (node: ReactNode): ReactElement<ButtonProps> | undefined => {
      if (Array.isArray(node)) return node.map(findButton).find(Boolean);
      if (!isValidElement<ButtonProps>(node)) return undefined;
      if (node.type === 'button') return node;
      return findButton(node.props.children);
    };
    const button = findButton(tree);
    const stopPropagation = vi.fn();
    expect(button).toBeDefined();
    button?.props.onClick?.({ stopPropagation });
    expect(handler).toHaveBeenCalledWith('Note#H');
    expect(stopPropagation).toHaveBeenCalledOnce();
  });
  it('extracts stable unique heading ids with source lines and skips fenced code', () => {
    const markdown = '# Hello *world*\n## Hello world\n```\n# Hidden\n```\n# Hello world\n';
    expect(extractMarkdownHeadings(markdown, 'v-')).toEqual([
      { level: 1, text: 'Hello world', id: 'v-hello-world', line: 1 },
      { level: 2, text: 'Hello world', id: 'v-hello-world-2', line: 2 },
      { level: 1, text: 'Hello world', id: 'v-hello-world-3', line: 6 }
    ]);
    const html = renderToStaticMarkup(
      createElement(Fragment, null, renderPaperMarkdown(markdown, { headingIdPrefix: 'v-' }))
    );
    expect(html).toContain('id="v-hello-world-2"');
    expect(html).not.toContain('id="v-hidden"');
  });
  it('renders readonly source and disables task controls, while mapping live images', () => {
    const source = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: 'abc',
        onChange: () => {},
        sourceMode: true,
        readOnly: true
      })
    );
    expect(source).toContain('readOnly=""');
    const live = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: '- [ ] task\n![[img.png|120]]',
        onChange: () => {},
        readOnly: true,
        resolveImageSrc: resolve
      })
    );
    expect(live).toContain('disabled=""');
    expect(live).toContain('studydesk-asset://vault-file/img.png');
    expect(live).toContain('width="120"');
    expect(live).not.toContain('live-md-figure-edit');
  });
  it('guards edit entry points and timestamp shortcuts in both modes', () => {
    const code = readFileSync('src/renderer/src/ui/LiveMarkdownEditor.tsx', 'utf8');
    expect(code).toMatch(/if \(readOnly\) return false;\s*if \(sourceMode\)/);
    expect(code.match(/if \(readOnly \|\| composingRef.current\) return false/g)).toHaveLength(2);
    expect(code).not.toMatch(/lower === 't'/);
    expect(code).not.toMatch(/lower === 's'/);
    expect(code).toContain('disableTimestamp: disableTimestampShortcut');
    expect(code).toContain('resolveNoteEditorShortcutCommand');
    expect(code).toContain('onCompositionStateChange?.(true)');
    expect(code).toContain('onCompositionStateChange?.(false)');
  });
});
