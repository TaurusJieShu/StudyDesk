function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/'/g, '&#39;');
}

function renderInline(text: string, resolveImage: (src: string) => string | null): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    tokens.push(html);
    return `@@STUDYDESK_TOKEN_${tokens.length - 1}@@`;
  };
  let value = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, src: string) => {
    const resolved = resolveImage(src);
    if (!resolved)
      return stash(`<span class="missing-image">[图片缺失：${escapeHtml(alt)}]</span>`);
    return stash(`<img src="${escapeAttr(resolved)}" alt="${escapeAttr(alt)}" />`);
  });
  value = value.replace(/`([^`]+)`/g, (_match, code: string) =>
    stash(`<code>${escapeHtml(code)}</code>`)
  );
  value = escapeHtml(value);
  value = value.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  value = value.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  value = value.replace(
    /@@STUDYDESK_TOKEN_(\d+)@@/g,
    (_match, index: string) => tokens[Number(index)] ?? ''
  );
  return value;
}

function stripFrontmatter(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

/**
 * Tiny Markdown renderer for evidence screenshots only. It is not a full
 * Markdown engine: it covers the constructs used by finished notes (headings,
 * code fences, blockquotes, tables, lists, bold, inline code, images).
 */
export function renderNoteHtml(
  markdown: string,
  options: {
    title: string;
    banner: string;
    resolveImage: (src: string) => string | null;
  }
): string {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const html: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }
    if (trimmed.startsWith('```')) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').trim().startsWith('```')) {
        code.push(lines[index] ?? '');
        index += 1;
      }
      index += 1;
      html.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      html.push(`<h${level}>${renderInline(heading[2] ?? '', options.resolveImage)}</h${level}>`);
      index += 1;
      continue;
    }
    if (trimmed.startsWith('>')) {
      const quote: string[] = [];
      while (index < lines.length && (lines[index] ?? '').trim().startsWith('>')) {
        quote.push((lines[index] ?? '').trim().replace(/^>\s?/, ''));
        index += 1;
      }
      html.push(
        `<blockquote>${quote.map((part) => `<p>${renderInline(part, options.resolveImage)}</p>`).join('')}</blockquote>`
      );
      continue;
    }
    if (trimmed.startsWith('|')) {
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) {
        const row = (lines[index] ?? '')
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim());
        if (!row.every((cell) => /^:?-{2,}:?$/.test(cell))) rows.push(row);
        index += 1;
      }
      const [header, ...body] = rows;
      if (header) {
        html.push(
          `<table><thead><tr>${header.map((cell) => `<th>${renderInline(cell, options.resolveImage)}</th>`).join('')}</tr></thead><tbody>${body
            .map(
              (row) =>
                `<tr>${row.map((cell) => `<td>${renderInline(cell, options.resolveImage)}</td>`).join('')}</tr>`
            )
            .join('')}</tbody></table>`
        );
      }
      continue;
    }
    if (/^(\s*)(- |\d+\. )/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^(\s*)(- |\d+\. )/.test(lines[index] ?? '')) {
        const item = (lines[index] ?? '').replace(/^(\s*)(- |\d+\. )/, '');
        items.push(`<li>${renderInline(item, options.resolveImage)}</li>`);
        index += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    const paragraph: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? '').trim() &&
      !/^(#{1,6}\s|```|>|\||\s*(- |\d+\. ))/.test(lines[index] ?? '')
    ) {
      paragraph.push((lines[index] ?? '').trim());
      index += 1;
    }
    html.push(`<p>${renderInline(paragraph.join(' '), options.resolveImage)}</p>`);
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(options.title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0d10; color: #e6e8eb; font-family: -apple-system, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif; font-size: 16px; line-height: 1.75; }
  .page { max-width: 900px; margin: 0 auto; padding: 32px 48px 72px; }
  .banner { font-size: 12px; line-height: 1.6; color: #9aa3ad; border: 1px solid #2a3038; background: #12161b; padding: 8px 12px; border-radius: 6px; margin-bottom: 28px; }
  h1 { font-size: 28px; line-height: 1.35; color: #f2f4f7; border-bottom: 1px solid #2a3038; padding-bottom: 12px; margin: 0 0 24px; }
  h2 { font-size: 20px; color: #f0c674; margin: 34px 0 12px; }
  h3 { font-size: 17px; color: #dfe3e8; margin: 24px 0 8px; }
  p { margin: 10px 0; }
  a { color: #8ab4f8; }
  strong { color: #ffffff; }
  code { background: #181d23; border: 1px solid #262c34; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 0.88em; }
  pre { background: #12161b; border: 1px solid #262c34; border-radius: 8px; padding: 16px 18px; overflow: auto; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 13.5px; line-height: 1.65; color: #d8dde3; }
  pre code { background: transparent; border: 0; padding: 0; font-size: inherit; }
  blockquote { margin: 16px 0; padding: 8px 14px; border-left: 3px solid #c7953f; background: #11151a; color: #b7c0ca; }
  blockquote p { margin: 4px 0; }
  table { border-collapse: collapse; width: 100%; margin: 14px 0; font-size: 14px; }
  th, td { border: 1px solid #2a3038; padding: 8px 10px; text-align: left; vertical-align: top; }
  th { background: #14181e; color: #dfe3e8; }
  img { max-width: 100%; border: 1px solid #2a3038; border-radius: 6px; display: block; margin: 10px 0; }
  ul { margin: 8px 0; padding-left: 24px; }
  li { margin: 5px 0; }
  .missing-image { color: #f28b82; }
</style>
</head>
<body>
<main class="page">
<div class="banner">${escapeHtml(options.banner)}</div>
${html.join('\n')}
</main>
</body>
</html>`;
}
