import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { NotesVault, rewriteCardImageRefs } from '../../src/entities/notes/notesVault';
import type { CardDto } from '../../src/shared/ipc';
import { NotesPanel, extractActiveCardRefs } from '../../src/renderer/src/ui/NotesPanel';
import {
  INLINE_IMAGE_MAX_BYTES,
  LiveMarkdownEditor,
  buildInlineImageMarkdown,
  indentActiveLine,
  insertSnippetAtOffset,
  isEligibleAutoInsertCaptureCard,
  isManualCropCaptureSource,
  markdownReferencesCard,
  mergeBlockWithPrevious,
  navigateBlockCaret,
  offsetForLineColumn,
  outdentActiveLine,
  parseLiveMarkdownBlocks,
  pasteMultilineText,
  planCaptureAutoInsert,
  shouldCommitLiveText,
  splitActiveLine,
  toggleTaskBlockInMarkdown,
  toggleTaskCheckboxLine,
  validateInlineImageDataUrl,
  validateInlineImageFile
} from '../../src/renderer/src/ui/LiveMarkdownEditor';
import {
  asCardDto,
  createStudyDeskCardCache,
  extractStudyDeskCardIds,
  getStudyDeskCompat,
  normalizeInlineImageInsertResult,
  parseMarkdownImageLine,
  parseTimestampFromText,
  parseTimestampSeconds,
  renderPaperMarkdown,
  resolveMarkdownImageJumpTarget,
  resolveStudyDeskCardById,
  resolveStudyDeskCardsForMarkdown,
  type CardJumpTarget
} from '../../src/renderer/src/ui/MarkdownRenderer';

const COURSE_URL = 'https://example.com/course/data-structures';
const OTHER_COURSE_URL = 'https://example.com/course/algorithms';

function makeCard(overrides: Partial<CardDto> = {}): CardDto {
  return {
    id: 'card-1',
    day: '2026-12-26',
    created: '2026-12-26T10:00:00+08:00',
    source: 'webview',
    track: 'manual',
    course: '数据结构',
    courseUrl: COURSE_URL,
    anchor: '0:12',
    anchorSeconds: 12,
    image: 'assets/2026-12-26/card-1.png',
    imageUrl: 'studydesk-asset://assets/2026-12-26/card-1.png',
    audio: null,
    audioUrl: null,
    captions: [],
    transcript: [],
    width: 640,
    height: 360,
    note: '关键画面',
    captureSource: 'manual-crop',
    hasImage: true,
    ...overrides
  };
}

const SAMPLE_MARKDOWN = [
  '# 标题一',
  '## 标题二',
  '### 标题三',
  '#### 标题四',
  '正文 **粗体** *斜体* `code` ~~删除线~~ [1:34]',
  '- 无序项',
  '* 星号项',
  '1. 有序项',
  '- [ ] 待办',
  '  - [x] 已完成',
  '> 引用一句话',
  '---',
  '```ts',
  'const answer = 42;',
  'console.log(answer);',
  '```',
  '![1:34 截图](data:image/png;base64,AAAA)',
  '![0:12 截图](studydesk-card:card-1)'
].join('\n');

const tempDirs: string[] = [];

function findElementByTestId(node: ReactNode, testId: string): ReactElement | null {
  let found: ReactElement | null = null;
  const visit = (child: ReactNode): void => {
    if (found || child === null || child === undefined || typeof child === 'boolean') return;
    if (Array.isArray(child)) {
      child.forEach(visit);
      return;
    }
    if (!isValidElement(child)) return;
    const props = child.props as { 'data-testid'?: string; children?: ReactNode };
    if (props['data-testid'] === testId) {
      found = child;
      return;
    }
    if (props.children !== undefined) visit(props.children);
  };
  visit(node);
  return found;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Item #243: live preview block / inline Markdown parsing', () => {
  it('parses headings, inline styles, lists, tasks, quotes, hr, code fences, timestamps and images', () => {
    const blocks = parseLiveMarkdownBlocks(SAMPLE_MARKDOWN);
    expect(blocks).toHaveLength(15);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1, text: '标题一' });
    expect(blocks[1]).toMatchObject({ kind: 'heading', level: 2, text: '标题二' });
    expect(blocks[2]).toMatchObject({ kind: 'heading', level: 3, text: '标题三' });
    expect(blocks[3]).toMatchObject({ kind: 'heading', level: 4, text: '标题四' });
    expect(blocks[4]).toMatchObject({
      kind: 'paragraph',
      text: '正文 **粗体** *斜体* `code` ~~删除线~~ [1:34]'
    });
    expect(blocks[5]).toMatchObject({ kind: 'bullet', text: '无序项', indent: 0 });
    expect(blocks[6]).toMatchObject({ kind: 'bullet', text: '星号项' });
    expect(blocks[7]).toMatchObject({ kind: 'ordered', orderedNumber: 1, text: '有序项' });
    expect(blocks[8]).toMatchObject({
      kind: 'task',
      checked: false,
      indent: 0,
      text: '待办'
    });
    expect(blocks[9]).toMatchObject({
      kind: 'task',
      checked: true,
      indent: 2,
      text: '已完成'
    });
    expect(blocks[10]).toMatchObject({ kind: 'quote', text: '引用一句话' });
    expect(blocks[11]).toMatchObject({ kind: 'hr' });
    expect(blocks[12]).toMatchObject({
      kind: 'code',
      startLine: 12,
      endLine: 15,
      lang: 'ts',
      closed: true,
      code: 'const answer = 42;\nconsole.log(answer);'
    });
    expect(blocks[12]?.raw).toBe('```ts\nconst answer = 42;\nconsole.log(answer);\n```');
    expect(blocks[13]).toMatchObject({
      kind: 'image',
      image: {
        alt: '1:34 截图',
        src: 'data:image/png;base64,AAAA',
        anchorSeconds: 94
      }
    });
    expect(blocks[14]).toMatchObject({
      kind: 'image',
      image: {
        alt: '0:12 截图',
        src: 'studydesk-card:card-1',
        cardId: 'card-1',
        anchorSeconds: 12
      }
    });
  });

  it('keeps unclosed fences as a code block and renders empty docs as a single empty block', () => {
    const unclosed = parseLiveMarkdownBlocks('```js\nconst a = 1;');
    expect(unclosed).toHaveLength(1);
    expect(unclosed[0]).toMatchObject({ kind: 'code', lang: 'js', closed: false, endLine: 1 });

    const empty = parseLiveMarkdownBlocks('');
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({ kind: 'empty', raw: '' });
  });

  it('renders unified Markdown with hidden heading markers, inline styles, tasks, timestamps and clickable images', () => {
    const cardsById = new Map<string, CardDto>([['card-1', makeCard()]]);
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        ...renderPaperMarkdown(SAMPLE_MARKDOWN, {
          cardsById,
          currentCourseUrl: COURSE_URL,
          onJumpCard: () => undefined
        })
      )
    );
    expect(html).toContain('md-heading md-h1');
    expect(html).toContain('标题一');
    expect(html).not.toContain('># 标题一<');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<em>斜体</em>');
    expect(html).toContain('<code class="md-inline-code">code</code>');
    expect(html).toContain('<del>删除线</del>');
    expect(html).toContain('data-anchor-seconds="94"');
    expect(html).toContain('1:34 ↗');
    expect(html).toContain('md-task-item');
    expect(html).toContain('data-checked="false"');
    expect(html).toContain('data-checked="true"');
    expect(html).toContain(
      '<pre class="md-code" data-lang="ts"><code>const answer = 42;\nconsole.log(answer);</code></pre>'
    );
    expect(html).toContain('<hr class="md-hr"/>');
    expect(html).toContain('data-testid="md-inline-card-image"');
    expect(html).toContain('data-card-id="card-1"');
    expect(html).toContain('studydesk-asset://assets/2026-12-26/card-1.png');
    expect(html).toContain('data-testid="md-inline-card-image-btn"');
    expect(html).toContain('data-testid="md-inline-data-image"');
    expect(html).toContain('data-testid="md-inline-data-image-btn"');

    // Backward compatibility: passing only onJumpSeconds still renders jumpable anchors.
    const legacyHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        ...renderPaperMarkdown('正文 [2:05]', { onJumpSeconds: () => undefined })
      )
    );
    expect(legacyHtml).toContain('data-anchor-seconds="125"');
    expect(legacyHtml).toContain('<button');
  });

  it('renders non-active Live Preview blocks as Paper markup with image cards and hidden syntax', () => {
    const cardsById = new Map<string, CardDto>([['card-1', makeCard()]]);
    const html = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: SAMPLE_MARKDOWN,
        onChange: () => undefined,
        currentCourseUrl: COURSE_URL,
        cardsById,
        onSeek: () => undefined
      })
    );
    expect(html).toContain('data-testid="live-md-editor"');
    expect(html).toContain('live-md-heading live-md-h1');
    expect(html).toContain('标题一');
    expect(html).not.toContain('># 标题一<');
    expect(html).toContain('live-md-list-item');
    expect(html).toContain('live-md-task-item');
    expect(html).toContain('data-testid="live-md-task-checkbox"');
    expect(html).toContain('live-md-code');
    expect(html).toContain('live-md-hr');
    expect(html).toContain('data-testid="live-md-card-image"');
    expect(html).toContain('data-testid="live-md-card-image-btn"');
    expect(html).toContain('data-testid="live-md-figure-edit"');
    expect(html).toContain('title="编辑源码"');
    expect(html).toContain('data-testid="live-md-data-image"');
    expect(html).toContain('data-testid="live-md-data-image-btn"');
    expect(html).not.toContain('live-md-figure-badge');
    expect(html).toContain('live-md-figure-meta');
    expect(html.match(/0:12 ↗/g)?.length).toBe(1);
    expect(html.match(/1:34 ↗/g)?.length).toBe(2); // 1 inline text timestamp + 1 figure caption timestamp
    expect(html).not.toContain('data-testid="lesson-markdown-input"');

    const emptyHtml = renderToStaticMarkup(
      createElement(LiveMarkdownEditor, {
        value: '',
        onChange: () => undefined,
        currentCourseUrl: COURSE_URL
      })
    );
    expect(emptyHtml).toContain('data-testid="live-md-empty-placeholder"');
    expect(emptyHtml).toContain('随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）');
    expect(emptyHtml).not.toContain('# 本课要点');
    expect(emptyHtml).not.toContain('后台蒸馏');
  });
});

describe('Item #244: inline image parsing, timestamp anchors and cross-day jump targets', () => {
  it('parses card refs and data-url images with timestamps in alt or title', () => {
    expect(parseMarkdownImageLine('![0:12 截图](studydesk-card:card-1)')).toMatchObject({
      alt: '0:12 截图',
      cardId: 'card-1',
      src: 'studydesk-card:card-1',
      anchorSeconds: 12
    });
    expect(parseMarkdownImageLine('![01:34](data:image/png;base64,AAAA)')).toMatchObject({
      alt: '01:34',
      anchorSeconds: 94
    });
    expect(parseMarkdownImageLine('![截图](data:image/png;base64,AAAA "1:34")')).toMatchObject({
      anchorSeconds: 94
    });
    expect(parseMarkdownImageLine('普通段落 [1:34] 不是图片')).toBeNull();

    expect(parseTimestampSeconds('1:34')).toBe(94);
    expect(parseTimestampSeconds('01:34')).toBe(94);
    expect(parseTimestampSeconds('1:02:03')).toBe(3723);
    expect(parseTimestampSeconds('1:99')).toBeNull();
    expect(parseTimestampSeconds('abc')).toBeNull();
    expect(parseTimestampFromText('[1:34] 截图')).toBe(94);
    expect(parseTimestampFromText('0:07 截图')).toBe(7);
    expect(parseTimestampFromText('没有时刻')).toBeNull();
  });

  it('builds CardSeek-compatible jump targets for cross-day cards and timestamped data images', () => {
    const crossDayCard = makeCard({
      id: 'yesterday-card-9',
      day: '2026-12-25',
      courseUrl: OTHER_COURSE_URL,
      course: '算法设计',
      anchor: '3:34',
      anchorSeconds: 214
    });
    const cardsById = new Map<string, CardDto>([['yesterday-card-9', crossDayCard]]);
    expect(
      resolveMarkdownImageJumpTarget({
        src: 'studydesk-card:yesterday-card-9',
        alt: '3:34 截图',
        cardsById,
        currentCourseUrl: COURSE_URL
      })
    ).toEqual({ seconds: 214, courseUrl: OTHER_COURSE_URL, cardId: 'yesterday-card-9' });

    expect(
      resolveMarkdownImageJumpTarget({
        src: 'data:image/png;base64,AAAA',
        alt: '[1:34] 手绘截图',
        currentCourseUrl: COURSE_URL
      })
    ).toEqual({ seconds: 94, courseUrl: COURSE_URL });

    expect(
      resolveMarkdownImageJumpTarget({
        src: 'data:image/png;base64,AAAA',
        alt: '无时刻截图',
        currentCourseUrl: COURSE_URL
      })
    ).toBeNull();
  });

  it('clicking rendered card / data images fires onJumpCard with courseUrl + seconds (and legacy fallback)', () => {
    const crossDayCard = makeCard({
      id: 'yesterday-card-9',
      day: '2026-12-25',
      courseUrl: OTHER_COURSE_URL,
      course: '算法设计',
      anchor: '3:34',
      anchorSeconds: 214
    });
    const cardsById = new Map<string, CardDto>([['yesterday-card-9', crossDayCard]]);
    const jumps: CardJumpTarget[] = [];
    const elements = renderPaperMarkdown(
      [
        '![3:34 截图](studydesk-card:yesterday-card-9)',
        '![1:34 截图](data:image/png;base64,AAAA)'
      ].join('\n'),
      {
        cardsById,
        currentCourseUrl: COURSE_URL,
        onJumpCard: (target) => jumps.push(target)
      }
    );
    const cardButton = findElementByTestId(elements, 'md-inline-card-image-btn');
    const dataButton = findElementByTestId(elements, 'md-inline-data-image-btn');
    expect(cardButton).not.toBeNull();
    expect(dataButton).not.toBeNull();
    (cardButton?.props as { onClick: () => void }).onClick();
    (dataButton?.props as { onClick: () => void }).onClick();
    expect(jumps).toEqual([
      { seconds: 214, courseUrl: OTHER_COURSE_URL, cardId: 'yesterday-card-9' },
      { seconds: 94, courseUrl: COURSE_URL }
    ]);

    const legacyJumps: number[] = [];
    const legacyElements = renderPaperMarkdown('![3:34 截图](studydesk-card:yesterday-card-9)', {
      cardsById,
      onJumpSeconds: (seconds) => legacyJumps.push(seconds)
    });
    const legacyButton = findElementByTestId(legacyElements, 'md-inline-card-image-btn');
    (legacyButton?.props as { onClick: () => void }).onClick();
    expect(legacyJumps).toEqual([214]);
  });

  it('extracts all unique studydesk-card refs (for syncLessonNoteRefs and ActiveNoteRefs)', () => {
    const markdown = [
      '![0:12 截图](studydesk-card:card-1)',
      '- [x] 引用同一张',
      '![1:34 截图](studydesk-card:algo-2)',
      '![0:12 截图](studydesk-card:card-1)',
      '文字 studydesk-card:inline-3 也计入'
    ].join('\n');
    expect(extractStudyDeskCardIds(markdown)).toEqual(['card-1', 'algo-2', 'inline-3']);
    expect(extractActiveCardRefs(markdown, '数据结构')).toEqual([
      { cardId: 'card-1', lessonLabel: '数据结构' },
      { cardId: 'algo-2', lessonLabel: '数据结构' },
      { cardId: 'inline-3', lessonLabel: '数据结构' }
    ]);
    expect(markdownReferencesCard('![x](studydesk-card:card-1)', 'card-1')).toBe(true);
    expect(markdownReferencesCard('![x](studydesk-card:card-10)', 'card-1')).toBe(false);
  });

  it('resolves cross-day cards through getCardById with dedupe and caching', async () => {
    const card = makeCard({
      id: 'yesterday-card-9',
      day: '2026-12-25',
      courseUrl: OTHER_COURSE_URL,
      anchor: '3:34',
      anchorSeconds: 214,
      imageUrl: 'studydesk-asset://assets/2026-12-25/yesterday-card-9.png'
    });
    const cache = createStudyDeskCardCache();
    let release: ((value: unknown) => void) | null = null;
    const fetcher = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          release = resolve;
        })
    );
    const first = resolveStudyDeskCardById('yesterday-card-9', cache, fetcher);
    const second = resolveStudyDeskCardById('yesterday-card-9', cache, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(typeof release).toBe('function');
    (release as unknown as (value: unknown) => void)({ ok: true, card });
    const [a, b] = await Promise.all([first, second]);
    expect(a?.id).toBe('yesterday-card-9');
    expect(a?.courseUrl).toBe(OTHER_COURSE_URL);
    expect(a?.imageUrl).toBe(card.imageUrl);
    expect(a?.anchorSeconds).toBe(214);
    expect(a?.anchor).toBe('3:34');
    expect(b).toBe(a);
    const third = await resolveStudyDeskCardById('yesterday-card-9', cache, fetcher);
    expect(third).toBe(a);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('returns null on fetch failure, allows retry, and ignores malformed payloads', async () => {
    const cache = createStudyDeskCardCache();
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ card: makeCard({ id: 'late-card' }) });
    expect(await resolveStudyDeskCardById('late-card', cache, fetcher)).toBeNull();
    expect(await resolveStudyDeskCardById('late-card', cache, fetcher)).toBeNull();
    expect((await resolveStudyDeskCardById('late-card', cache, fetcher))?.id).toBe('late-card');
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(asCardDto({ ok: false })).toBeNull();
    expect(asCardDto('not-an-object')).toBeNull();
    expect(asCardDto({ ok: true, card: { id: 'bare', imageUrl: 'x' } })).toMatchObject({
      id: 'bare',
      imageUrl: 'x'
    });
  });

  it('resolves every studydesk-card ref in a document while reusing local cards and the cache', async () => {
    const localCard = makeCard({ id: 'local-1' });
    const crossCard = makeCard({
      id: 'cross-1',
      day: '2026-12-25',
      courseUrl: OTHER_COURSE_URL,
      anchor: '2:00',
      anchorSeconds: 120
    });
    const cache = createStudyDeskCardCache();
    const getCardById = vi.fn(async (cardId: string) =>
      cardId === 'cross-1' ? { ok: true, card: crossCard } : null
    );
    const markdown = [
      '![0:12 截图](studydesk-card:local-1)',
      '![2:00 截图](studydesk-card:cross-1)',
      '![missing](studydesk-card:missing-9)'
    ].join('\n');
    const merged = await resolveStudyDeskCardsForMarkdown({
      markdown,
      cardsById: new Map([['local-1', localCard]]),
      cache,
      getCardById
    });
    expect(merged.get('local-1')?.id).toBe('local-1');
    expect(merged.get('cross-1')).toMatchObject({
      courseUrl: OTHER_COURSE_URL,
      anchorSeconds: 120,
      anchor: '2:00'
    });
    expect(merged.has('missing-9')).toBe(false);
    expect(getCardById).toHaveBeenCalledTimes(2);
    expect(cache.cards.has('cross-1')).toBe(true);

    const second = await resolveStudyDeskCardsForMarkdown({
      markdown,
      cardsById: new Map([['local-1', localCard]]),
      cache,
      getCardById
    });
    expect(second.get('cross-1')?.id).toBe('cross-1');
    expect(getCardById).toHaveBeenCalledTimes(3);
  });

  it('exposes the optional getCardById / insertInlineImageCard bridge when preload provides it', () => {
    const originalWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        studydesk: {
          getCardById: async () => makeCard(),
          insertInlineImageCard: async () => ({ ok: true, cardId: 'new-card' })
        }
      };
      const bridge = getStudyDeskCompat();
      expect(typeof bridge?.getCardById).toBe('function');
      expect(typeof bridge?.insertInlineImageCard).toBe('function');
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
    }
    expect(getStudyDeskCompat()).toBeUndefined();
  });

  it('keeps Vault export compatible: studydesk-card refs rewrite to assets/<cardId>.png', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-w72-vault-'));
    tempDirs.push(root);
    const vault = new NotesVault(root);
    vault.init();
    const markdown = '正文\n\n![0:12 截图](studydesk-card:card-1)\n';
    const result = rewriteCardImageRefs(vault, markdown, {
      subject: '数据结构',
      course: '二叉树',
      resolveCardImage: (cardId) =>
        cardId === 'card-1'
          ? { cardId, buffer: Buffer.from([137, 80, 78, 71]), extension: 'png' }
          : null
    });
    expect(result.ok).toBe(true);
    expect(result.rewritten).toBe(1);
    expect(result.markdown).toContain('![0:12 截图](assets/card-1.png)');
    const written = path.join(root, 'notes', '数据结构', '二叉树', 'assets', 'card-1.png');
    expect(fs.existsSync(written)).toBe(true);
  });
});

describe('Live editor cursor, line editing, multiline paste and IME helpers', () => {
  it('splits and merges lines while preserving surrounding Markdown', () => {
    const split = splitActiveLine('line1\nline2', { startLine: 0, endLine: 0 }, 'line1', 2, 2);
    expect(split).toEqual({ markdown: 'li\nne1\nline2', line: 1, column: 0 });

    const merged = mergeBlockWithPrevious('abc\ndef', { startLine: 1, endLine: 1 }, 'def');
    expect(merged).toEqual({ markdown: 'abcdef', line: 0, column: 3 });
    expect(mergeBlockWithPrevious('abc', { startLine: 0, endLine: 0 }, 'abc')).toBeNull();

    const mergedCode = mergeBlockWithPrevious(
      'intro\n```ts\nconst a = 1;\n```',
      { startLine: 1, endLine: 3 },
      '```ts\nconst a = 1;\n```'
    );
    expect(mergedCode).toEqual({
      markdown: 'intro```ts\nconst a = 1;\n```',
      line: 0,
      column: 5
    });
  });

  it('pastes multiline Markdown at the caret and renders remaining text on the last pasted line', () => {
    const pasted = pasteMultilineText(
      'head\ntail',
      { startLine: 0, endLine: 0 },
      'head',
      2,
      2,
      'A\nB\nC'
    );
    expect(pasted).toEqual({ markdown: 'heA\nB\nCad\ntail', line: 2, column: 1 });

    const single = pasteMultilineText(
      'head\ntail',
      { startLine: 0, endLine: 0 },
      'head',
      2,
      2,
      'X'
    );
    expect(single).toEqual({ markdown: 'heXad\ntail', line: 0, column: 3 });
    const blocks = parseLiveMarkdownBlocks(pasted.markdown);
    expect(blocks.map((block) => block.kind)).toEqual([
      'paragraph',
      'paragraph',
      'paragraph',
      'paragraph'
    ]);
  });

  it('indents / outdents list lines and moves caret columns across blocks', () => {
    const indented = indentActiveLine(
      '  - item',
      { startLine: 0, endLine: 0, kind: 'bullet' },
      '  - item',
      4,
      4
    );
    expect(indented).toEqual({ markdown: '    - item', line: 0, column: 6 });

    const outdented = outdentActiveLine(
      '    - item',
      { startLine: 0, endLine: 0, kind: 'bullet' },
      '    - item',
      8,
      8
    );
    expect(outdented).toEqual({ markdown: '  - item', line: 0, column: 6 });
    expect(
      outdentActiveLine('plain', { startLine: 0, endLine: 0, kind: 'paragraph' }, 'plain', 2, 2)
    ).toBeNull();

    const blocks = parseLiveMarkdownBlocks('abcdef\nxy\n12345');
    expect(
      navigateBlockCaret({
        blocks,
        activeLine: 0,
        draft: 'abcdef',
        selectionStart: 4,
        direction: 1
      })
    ).toEqual({ line: 1, column: 2 });
    expect(
      navigateBlockCaret({
        blocks,
        activeLine: 2,
        draft: '12345',
        selectionStart: 4,
        direction: -1
      })
    ).toEqual({ line: 1, column: 2 });
    expect(
      navigateBlockCaret({
        blocks,
        activeLine: 0,
        draft: 'abcdef',
        selectionStart: 4,
        direction: -1
      })
    ).toBeNull();
    expect(
      navigateBlockCaret({ blocks, activeLine: 2, draft: '12345', selectionStart: 4, direction: 1 })
    ).toBeNull();
    expect(offsetForLineColumn('ab\ncdef', 1, 3)).toBe(6);
  });

  it('toggles task checkboxes in place and keeps the Markdown source as the only data source', () => {
    expect(toggleTaskCheckboxLine('- [ ] 待办')).toBe('- [x] 待办');
    expect(toggleTaskCheckboxLine('  - [x] 已完成')).toBe('  - [ ] 已完成');
    expect(toggleTaskCheckboxLine('1. [X] 有序任务')).toBe('1. [ ] 有序任务');
    expect(toggleTaskBlockInMarkdown('标题\n- [ ] 待办\n正文', { startLine: 1, endLine: 1 })).toBe(
      '标题\n- [x] 待办\n正文'
    );
  });

  it('never commits during IME composition and ignores duplicate compositionend commits', () => {
    expect(shouldCommitLiveText({ composing: true, lastCommitted: '拼音', next: 'pin yin' })).toBe(
      false
    );
    expect(shouldCommitLiveText({ composing: false, lastCommitted: '你好', next: '你好' })).toBe(
      false
    );
    expect(shouldCommitLiveText({ composing: false, lastCommitted: '你好', next: '你好！' })).toBe(
      true
    );
  });

  it('inserts card snippets on their own line with block-level cursor insertion', () => {
    expect(insertSnippetAtOffset('abc', 3, 3, 'X', { blockLevel: true })).toEqual({
      markdown: 'abc\nX',
      cursor: 5
    });
    expect(insertSnippetAtOffset('abc\ndef', 4, 4, 'X', { blockLevel: true })).toEqual({
      markdown: 'abc\nX\ndef',
      cursor: 5
    });
    expect(insertSnippetAtOffset('', 0, 0, 'X', { blockLevel: true })).toEqual({
      markdown: 'X',
      cursor: 1
    });
  });
});

describe('Item #244: manual S capture auto-insert & idempotency', () => {
  it('classifies manual crop / viewport capture sources only', () => {
    expect(isManualCropCaptureSource('manual-crop')).toBe(true);
    expect(isManualCropCaptureSource('manual-rect')).toBe(true);
    expect(isManualCropCaptureSource('viewport')).toBe(true);
    expect(isManualCropCaptureSource('crop')).toBe(true);
    expect(isManualCropCaptureSource('auto-distill')).toBe(false);
    expect(isManualCropCaptureSource('extension-manual')).toBe(false);
    expect(isManualCropCaptureSource('video-canvas')).toBe(false);
    expect(isManualCropCaptureSource('heartbeat')).toBe(false);
    expect(isManualCropCaptureSource('')).toBe(false);
    expect(isManualCropCaptureSource(undefined)).toBe(false);
  });

  it('only accepts manual, image-bearing cards for the current course', () => {
    expect(isEligibleAutoInsertCaptureCard(makeCard(), COURSE_URL)).toBe(true);
    expect(
      isEligibleAutoInsertCaptureCard(makeCard({ courseUrl: OTHER_COURSE_URL }), COURSE_URL)
    ).toBe(false);
    expect(isEligibleAutoInsertCaptureCard(makeCard({ source: 'extension' }), COURSE_URL)).toBe(
      false
    );
    expect(isEligibleAutoInsertCaptureCard(makeCard({ track: 'distill' }), COURSE_URL)).toBe(false);
    expect(isEligibleAutoInsertCaptureCard(makeCard({ imageUrl: '' }), COURSE_URL)).toBe(false);
    expect(
      isEligibleAutoInsertCaptureCard(makeCard({ captureSource: 'auto-distill' }), COURSE_URL)
    ).toBe(false);
    // Legacy main-process S captures may not carry captureSource yet; still webview + manual.
    expect(
      isEligibleAutoInsertCaptureCard(makeCard({ captureSource: undefined }), COURSE_URL)
    ).toBe(true);
    expect(
      isEligibleAutoInsertCaptureCard(
        makeCard({ source: 'extension', captureSource: undefined }),
        COURSE_URL
      )
    ).toBe(false);
  });

  it('plans an auto-insert at the caret and is strictly idempotent across reloads', () => {
    const captured = makeCard({
      id: 'capture-new',
      anchor: '1:34',
      anchorSeconds: 94,
      captureSource: 'manual-crop'
    });
    const base = '# 笔记\n\n正文';
    const first = planCaptureAutoInsert({
      markdown: base,
      cards: [captured],
      newCardIds: ['capture-new'],
      currentCardId: 'capture-new',
      currentCourseUrl: COURSE_URL,
      insertedCardIds: new Set()
    });
    expect(first.inserted).toBe(true);
    expect(first.snippet).toBe('![1:34 截图](studydesk-card:capture-new)');
    expect(first.markdown).toBe('# 笔记\n\n正文\n![1:34 截图](studydesk-card:capture-new)');
    expect(first.cursor).toBe(first.markdown.length);

    const inserted = new Set<string>(first.insertedCardId ? [first.insertedCardId] : []);
    const second = planCaptureAutoInsert({
      markdown: first.markdown,
      cards: [captured],
      newCardIds: ['capture-new'],
      currentCardId: 'capture-new',
      currentCourseUrl: COURSE_URL,
      insertedCardIds: inserted
    });
    expect(second.inserted).toBe(false);
    expect(second.markdown).toBe(first.markdown);

    // Reload cards list: no newCardIds, no inserted-set memory — the Markdown ref still blocks duplicates.
    const reload = planCaptureAutoInsert({
      markdown: first.markdown,
      cards: [captured],
      currentCourseUrl: COURSE_URL,
      insertedCardIds: new Set()
    });
    expect(reload.inserted).toBe(false);
    expect(reload.markdown).toBe(first.markdown);

    // Mid-line caret insertion keeps the card on its own line block.
    const mid = planCaptureAutoInsert({
      markdown: '正文',
      cards: [captured],
      newCardIds: ['capture-new'],
      currentCardId: 'capture-new',
      currentCourseUrl: COURSE_URL,
      insertedCardIds: new Set(),
      selection: { start: 1, end: 1 }
    });
    expect(mid.inserted).toBe(true);
    expect(mid.markdown).toBe('正\n![1:34 截图](studydesk-card:capture-new)\n文');
  });

  it('ignores unrelated captures and handles stale focus ids by falling back to the fresh current card', () => {
    const captured = makeCard({ id: 'fresh-card', anchor: '0:44', anchorSeconds: 44 });
    const extensionCard = makeCard({
      id: 'extension-card',
      source: 'extension',
      captureSource: 'extension-manual'
    });
    const staleFocus = planCaptureAutoInsert({
      markdown: '',
      cards: [captured, extensionCard],
      newCardIds: ['fresh-card'],
      focusedCardId: 'old-stale-card',
      currentCardId: 'fresh-card',
      currentCourseUrl: COURSE_URL,
      insertedCardIds: new Set()
    });
    expect(staleFocus.inserted).toBe(true);
    expect(staleFocus.card?.id).toBe('fresh-card');
    expect(staleFocus.snippet).toBe('![0:44 截图](studydesk-card:fresh-card)');

    const focusedIneligible = planCaptureAutoInsert({
      markdown: '',
      cards: [captured, extensionCard],
      newCardIds: ['fresh-card', 'extension-card'],
      focusedCardId: 'extension-card',
      currentCardId: 'extension-card',
      currentCourseUrl: COURSE_URL,
      insertedCardIds: new Set()
    });
    expect(focusedIneligible.inserted).toBe(false);

    const wrongCourse = planCaptureAutoInsert({
      markdown: '',
      cards: [captured],
      newCardIds: ['fresh-card'],
      currentCardId: 'fresh-card',
      currentCourseUrl: OTHER_COURSE_URL,
      insertedCardIds: new Set()
    });
    expect(wrongCourse.inserted).toBe(false);
    expect(buildInlineImageMarkdown(captured)).toBe('![0:44 截图](studydesk-card:fresh-card)');
  });
});

describe('Item #244: inline image validation & insert result normalization', () => {
  it('validates PNG / JPG / WebP and enforces the 10 MiB limit', () => {
    expect(validateInlineImageFile({ type: 'image/png', size: 1024 })).toEqual({ ok: true });
    expect(validateInlineImageFile({ type: 'image/jpeg', size: INLINE_IMAGE_MAX_BYTES })).toEqual({
      ok: true
    });
    expect(validateInlineImageFile({ type: 'image/webp', size: 10 }).ok).toBe(true);
    expect(validateInlineImageFile({ type: 'image/gif', size: 10 })).toMatchObject({ ok: false });
    expect(
      validateInlineImageFile({ type: 'image/png', size: INLINE_IMAGE_MAX_BYTES + 1 })
    ).toMatchObject({ ok: false, error: '图片不能超过 10 MiB' });
  });

  it('validates data URLs and computes decoded byte size', () => {
    expect(validateInlineImageDataUrl('data:image/png;base64,iVBORw0KGgo=')).toMatchObject({
      ok: true,
      mime: 'image/png',
      bytes: 8
    });
    expect(validateInlineImageDataUrl('data:image/jpeg;base64,AAAA').ok).toBe(true);
    expect(validateInlineImageDataUrl('data:text/html;base64,AAAA')).toMatchObject({ ok: false });
    expect(validateInlineImageDataUrl('not-a-data-url')).toMatchObject({ ok: false });
  });

  it('normalizes backend insert responses or falls back to data URL metadata', () => {
    const fallback = {
      dataUrl: 'data:image/png;base64,AAAA',
      courseUrl: COURSE_URL,
      courseTitle: '数据结构',
      anchorSeconds: 94,
      anchorLabel: '1:34'
    };
    const idOnly = normalizeInlineImageInsertResult({ ok: true, cardId: 'insert-1' }, fallback);
    expect(idOnly.ok).toBe(true);
    expect(idOnly.cardId).toBe('insert-1');
    expect(idOnly.card).toMatchObject({
      id: 'insert-1',
      courseUrl: COURSE_URL,
      imageUrl: fallback.dataUrl,
      anchorSeconds: 94,
      anchor: '1:34'
    });

    const fullCard = normalizeInlineImageInsertResult(
      { ok: true, card: makeCard({ id: 'insert-2', anchor: '2:00', anchorSeconds: 120 }) },
      fallback
    );
    expect(fullCard.card).toMatchObject({
      id: 'insert-2',
      anchorSeconds: 120,
      anchor: '2:00',
      imageUrl: 'studydesk-asset://assets/2026-12-26/card-1.png'
    });

    expect(
      normalizeInlineImageInsertResult({ ok: false, error: '磁盘写入失败' }, fallback)
    ).toEqual({ ok: false, error: '磁盘写入失败' });
    expect(normalizeInlineImageInsertResult(null, fallback).ok).toBe(false);
  });
});

describe('Item #242 / #249: NotesPanel structure, stability and no inline top insertion', () => {
  const notesPanelSource = fs.readFileSync(
    path.resolve(__dirname, '../../src/renderer/src/ui/NotesPanel.tsx'),
    'utf8'
  );
  const liveEditorSource = fs.readFileSync(
    path.resolve(__dirname, '../../src/renderer/src/ui/LiveMarkdownEditor.tsx'),
    'utf8'
  );
  const markdownRendererSource = fs.readFileSync(
    path.resolve(__dirname, '../../src/renderer/src/ui/MarkdownRenderer.tsx'),
    'utf8'
  );
  const liveCss = fs.readFileSync(
    path.resolve(__dirname, '../../src/renderer/src/styles/live-markdown.css'),
    'utf8'
  );

  it('keeps only 伴看笔记 + 摘录 tabs and removes the 纯文档 / 编辑 / 预览 switches', () => {
    expect(notesPanelSource).not.toContain('纯文档');
    expect(notesPanelSource).not.toContain('notes-mode-md');
    expect(notesPanelSource).not.toContain('notes-mode-both');
    expect(notesPanelSource).not.toContain('btn-toggle-md-preview');
    expect(notesPanelSource).not.toContain('mdPreview');
    expect(notesPanelSource).toContain('data-testid="notes-mode-notes"');
    expect(notesPanelSource).toContain('data-testid="notes-mode-cards"');
    expect(notesPanelSource).toContain('伴看笔记');
    expect(notesPanelSource).toContain('摘录 <span className="mono note-count">');
  });

  it('removes the toolbar 转写中 chip and keeps 原话 A in-place via inline-grid layers', () => {
    expect(notesPanelSource).not.toContain('inline-status-chip');
    expect(notesPanelSource).not.toContain('audio-status-chip');
    const toolbarLeft = notesPanelSource.slice(
      notesPanelSource.indexOf('<div className="toolbar-left">'),
      notesPanelSource.indexOf('<div className="toolbar-actions">')
    );
    expect(toolbarLeft).not.toContain('grabbing');
    expect(toolbarLeft).not.toContain('转写中');
    expect(toolbarLeft).not.toContain('spinner');
    expect(toolbarLeft).toContain('notes-mode-notes');
    expect(toolbarLeft).toContain('notes-mode-cards');

    const audioButtonStart = notesPanelSource.indexOf('data-testid="btn-audio"');
    expect(audioButtonStart).toBeGreaterThan(0);
    const audioButtonSlice = notesPanelSource.slice(
      notesPanelSource.lastIndexOf('<button', audioButtonStart),
      notesPanelSource.indexOf('</button>', audioButtonStart) + '</button>'.length
    );
    expect(audioButtonSlice).toContain('note-lock-btn');
    expect(audioButtonSlice).toContain('audio-grab-btn');
    expect(audioButtonSlice).toContain('note-lock-layer');
    expect(audioButtonSlice).toContain('note-lock-status-sizer');
    expect(audioButtonSlice).toContain('录音中…');
    expect(audioButtonSlice).toContain('转写中…');
    expect(audioButtonSlice).toContain('spinner');
    expect(notesPanelSource).toContain('data-testid="btn-select"');
    expect(notesPanelSource).toContain('data-testid="btn-insert-image"');
    expect(notesPanelSource).toContain('data-testid="btn-promote-quick"');
    expect(notesPanelSource).toContain('note-lock-btn');
  });

  it('renders recent notes / Vault / 课后整理 as fixed modals, never inline above the editor', () => {
    expect(notesPanelSource).toContain('notes-modal-overlay');
    expect(notesPanelSource).toContain("activeModal === 'recent'");
    expect(notesPanelSource).toContain("activeModal === 'vault'");
    expect(notesPanelSource).toContain("activeModal === 'afterclass'");
    const notebookStart = notesPanelSource.indexOf('data-testid="lesson-markdown-notebook"');
    const notebookEnd = notesPanelSource.indexOf('</section>', notebookStart);
    expect(notebookStart).toBeGreaterThan(0);
    const notebookSlice = notesPanelSource.slice(notebookStart, notebookEnd);
    expect(notebookSlice).not.toContain('recent-notes-drawer');
    expect(notebookSlice).not.toContain('vault-save-inline');
    expect(notebookSlice).not.toContain('afterclass-panel');
    expect(notebookSlice).not.toContain('lesson-note-recovery-banner');
    expect(notebookSlice).not.toContain('lesson-note-conflict-banner');
    expect(notesPanelSource).toContain('notes-floating-notice');
    expect(notesPanelSource.indexOf('<AfterClassPanel')).toBeGreaterThan(
      notesPanelSource.indexOf('testId="afterclass-modal"')
    );
    expect(notesPanelSource).toContain('<LiveMarkdownEditor');
    expect(notesPanelSource).toContain('onPasteImageFile={handlePasteImageFile}');
    expect(notesPanelSource).toContain('useResolvedStudyDeskCards');
    expect(notesPanelSource).toContain('getCardById');
    expect(notesPanelSource).toContain('insertInlineImageCard');
    expect(notesPanelSource).toContain('syncLessonNoteRefsNow');
    expect(notesPanelSource).toContain("import '../styles/live-markdown.css';");
  });

  it('fixes the NotesPanel -> .md-notebook -> .live-md-editor height chain in live-markdown.css', () => {
    const panelRule = /\.notes-panel\.notes-panel\s*\{[^}]*\}/.exec(liveCss)?.[0] ?? '';
    expect(panelRule).toContain('display: flex');
    expect(panelRule).toContain('flex-direction: column');
    expect(panelRule).toContain('min-height: 0');

    const notebookRule = /\.notes-panel\.notes-panel > \.md-notebook\s*\{[^}]*\}/.exec(
      liveCss
    )?.[0];
    expect(notebookRule ?? '').toContain('display: flex');
    expect(notebookRule ?? '').toContain('flex-direction: column');
    expect(notebookRule ?? '').toContain('flex: 1 1 auto');
    expect(notebookRule ?? '').toContain('min-height: 0');

    const editorRule = /\.notes-panel > \.md-notebook > \.live-md-editor\s*\{[^}]*\}/.exec(
      liveCss
    )?.[0];
    expect(editorRule ?? '').toContain('display: flex');
    expect(editorRule ?? '').toContain('flex-direction: column');
    expect(editorRule ?? '').toContain('flex: 1 1 auto');
    expect(editorRule ?? '').toContain('min-height: 0');
    expect(liveCss).not.toContain('min-height: 190px');

    const modalRule = /\.notes-modal-overlay\s*\{[^}]*\}/.exec(liveCss)?.[0] ?? '';
    expect(modalRule).toContain('position: fixed');
    expect(modalRule).toContain('inset: 0');
    const noticeRule = /\.notes-floating-notice\s*\{[^}]*\}/.exec(liveCss)?.[0] ?? '';
    expect(noticeRule).toContain('position: fixed');
    expect(liveCss).toContain('note-lock-status-sizer');
    expect(liveCss).toContain('grid-template-areas');
  });

  it('shows the single-line writing hint only when the whole document is blank', () => {
    const hint = '随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）';
    const render = (value: string, sourceMode = false): string =>
      renderToStaticMarkup(
        createElement(LiveMarkdownEditor, {
          value,
          sourceMode,
          onChange: () => undefined,
          currentCourseUrl: COURSE_URL
        })
      );

    const empty = render('');
    expect(empty).toContain('data-testid="live-md-empty-placeholder"');
    expect(empty.match(new RegExp(hint, 'g'))?.length).toBe(1);

    const whitespaceOnly = render('\n  \n');
    expect(whitespaceOnly).toContain('data-testid="live-md-empty-placeholder"');
    expect(whitespaceOnly.match(new RegExp(hint, 'g'))?.length).toBe(1);

    const textWithTrailingBlank = render('第一段\n');
    expect(textWithTrailingBlank).not.toContain('data-testid="live-md-empty-placeholder"');
    expect(textWithTrailingBlank).not.toContain(hint);

    const imageWithTrailingBlank = render('![0:04 截图](data:image/png;base64,AAAA)\n');
    expect(imageWithTrailingBlank).not.toContain('data-testid="live-md-empty-placeholder"');
    expect(imageWithTrailingBlank).not.toContain(hint);

    const sourceEmpty = render('', true);
    expect(sourceEmpty).toContain(`placeholder="${hint}"`);
    const sourceWithContent = render('第一段\n', true);
    expect(sourceWithContent).not.toContain(`placeholder="${hint}"`);
  });

  it('removes the green active-block fill and border while keeping the editor live', () => {
    const activeRule = /\.live-md-active-block\s*\{([^}]*)\}/.exec(liveCss)?.[1] ?? '';
    expect(activeRule).toContain('background: transparent');
    expect(activeRule).toContain('box-shadow: none');
    expect(activeRule).not.toContain('--color-brand-soft');
    expect(activeRule).not.toContain('--color-brand');
    expect(liveCss).toContain('.live-md-editor .live-md-input:focus-visible');
    expect(liveCss).toMatch(
      /\.live-md-editor \.live-md-input:focus,[\s\S]*?:focus-visible\s*\{[^}]*outline:\s*none/
    );
    expect(liveEditorSource).toContain('data-testid="lesson-markdown-input"');
    expect(liveEditorSource).toContain('onCompositionStart={handleCompositionStart}');
    expect(notesPanelSource).not.toContain('# 本课要点');
    expect(notesPanelSource).not.toContain('后台蒸馏');
    expect(notesPanelSource).toContain('随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）');
  });

  it('wires IME-safe composition, keyboard ergonomics and clipboard image paste in LiveMarkdownEditor', () => {
    expect(liveEditorSource).toContain('onCompositionStart={handleCompositionStart}');
    expect(liveEditorSource).toContain('onCompositionEnd={handleCompositionEnd}');
    expect(liveEditorSource).toContain('composingRef.current');
    expect(liveEditorSource).toContain('shouldCommitLiveText');
    expect(liveEditorSource).toContain('event.nativeEvent.isComposing');
    expect(liveEditorSource).toContain('handleTextareaPaste');
    expect(liveEditorSource).toContain('onPasteImageFile');
    expect(liveEditorSource).toContain("item.type.startsWith('image/')");
    expect(liveEditorSource).toContain("event.key === 'Enter'");
    expect(liveEditorSource).toContain("event.key === 'Backspace'");
    expect(liveEditorSource).toContain("event.key === 'ArrowUp'");
    expect(liveEditorSource).toContain("event.key === 'ArrowDown'");
    expect(liveEditorSource).toContain("event.key === 'Tab'");
    expect(liveEditorSource).toContain('insertCurrentTimestampAtCaret');
    expect(liveEditorSource).toContain('data-testid="live-md-editor"');
    expect(liveEditorSource).toContain('data-testid="lesson-markdown-input"');
    expect(liveEditorSource).toContain('编辑源码');
    // v0.7.6 #243: losing focus must commit + re-render the active Markdown block.
    expect(liveEditorSource).toContain('handleTextareaBlur');
    expect(liveEditorSource).toContain('onBlur={handleTextareaBlur}');
    expect(liveEditorSource).toContain('onBlur={handleSourceBlur}');
    // v0.7.6 #242: clicking 原话 A must not leave the in-place button permanently busy.
    expect(notesPanelSource).toContain('Promise.resolve(onRequestAudio())');
    expect(notesPanelSource).toContain('setAudioPending(false)');
    expect(notesPanelSource).toContain('if (audio?.grabbing) setAudioPending(false)');
    expect(liveEditorSource).toContain('pasteMultilineText');
    expect(liveEditorSource).toContain('toggleTaskBlockInMarkdown');
    expect(liveEditorSource).toContain('mergeBlockWithPrevious');
    expect(liveEditorSource).toContain('splitActiveLine');

    expect(markdownRendererSource).toContain('onJumpCard?: (target: CardJumpTarget) => void');
    expect(markdownRendererSource).toContain('onJumpSeconds?: (seconds: number) => void');
    expect(markdownRendererSource).toContain('useResolvedStudyDeskCards');
    expect(markdownRendererSource).toContain('getCardById');
    expect(markdownRendererSource).toContain('resolveStudyDeskCardById');
    expect(markdownRendererSource).toContain('parseTimestampFromText');
  });

  it('renders NotesPanel with only the clean two-tab top bar and no inline secondary panels', () => {
    const html = renderToStaticMarkup(
      createElement(NotesPanel, {
        state: null,
        cardsState: {
          day: '2026-12-26',
          cards: [],
          currentCardId: null,
          drafts: {},
          expanded: {}
        },
        surfaceMode: 'focused',
        focusRequest: null,
        onStartSelection: () => undefined,
        onRequestAudio: () => undefined,
        onDraft: () => undefined,
        onSaveNote: () => undefined,
        onDeleteCard: async () => ({ ok: true }),
        onSelectDay: async () => undefined,
        onOrganize: async () => ({
          status: 'placeholder',
          source: 'machine',
          disclaimer: 'test'
        }),
        onClearDraft: () => undefined,
        onSetCurrent: () => undefined,
        onToggleExpanded: () => undefined,
        onSeek: () => undefined,
        onExportNotes: async () => ({ ok: false }),
        onPromoteManual: async () => ({ ok: false, error: 'test' }) as never,
        onDeleteAnnotation: async () => true,
        onCopyText: async () => true,
        onRevealPath: () => undefined,
        onToast: () => undefined,
        onToggleFocus: () => undefined,
        onGetLessonNote: async () => null,
        onSaveLessonNote: async () => ({ ok: true }),
        onSaveLessonNoteToVault: async () => ({ ok: true })
      })
    );
    expect(html).toContain('data-testid="notes-mode-notes"');
    expect(html).toContain('data-testid="notes-mode-cards"');
    expect(html).not.toContain('纯文档');
    expect(html).not.toContain('notes-mode-md');
    expect(html).not.toContain('inline-status-chip');
    expect(html).not.toContain('audio-status-chip');
    expect(html).not.toContain('recent-notes-drawer');
    expect(html).not.toContain('vault-save-inline');
    expect(html).not.toContain('afterclass-panel');
    expect(html).toContain('data-testid="btn-audio"');
    expect(html).toContain('data-testid="btn-select"');
    expect(html).toContain('data-testid="btn-insert-image"');
    expect(html).toContain('data-testid="lesson-markdown-notebook"');
    expect(html).toContain('data-testid="live-md-editor"');
    expect(html).toContain('data-testid="live-md-empty-placeholder"');
    expect(html).toContain('随手记（⌘⇧T 插时刻 · ⌘V 贴图 · ⌘S 保存）');
    expect(html).not.toContain('# 本课要点');
    expect(html).not.toContain('后台蒸馏');
    expect(html).toContain('data-testid="btn-toggle-md-source"');
    expect(html).toContain('data-testid="btn-save-md-vault"');
  });
});
