import { describe, expect, it } from 'vitest';
import {
  createCardRecord,
  nightlyIndexMarkdown,
  parseCardMarkdown,
  relativeAudioPath,
  relativeImagePath,
  serializeCardMarkdown,
  type CardRecord
} from '../../src/entities/card/model';

function fixtureCard(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    ...createCardRecord({
      id: '20261224-203045-a1b2',
      day: '2026-12-24',
      created: '2026-12-24T20:30:45+08:00',
      course: '数据结构 · 第 12 讲',
      courseUrl: 'https://www.icourse163.org/course/ZJU-199001?tid=123',
      anchorSeconds: 754,
      image: relativeImagePath('2026-12-24', '20261224-203045-a1b2'),
      width: 640,
      height: 360
    }),
    ...overrides
  };
}

describe('card markdown', () => {
  it('writes frontmatter, relative image, clickable anchor and timed transcript lines', () => {
    const card = fixtureCard({
      note: '中序遍历：左 → 根 → 右',
      transcript: [
        { time: 0, text: '老师先讲了左子树,' },
        { time: 3, text: '再讲右子树。' }
      ]
    });
    const md = serializeCardMarkdown(card);

    expect(md.startsWith('---\nstudydesk: card\n')).toBe(true);
    expect(md).toContain('source: "webview"');
    expect(md).toContain('course_url: "https://www.icourse163.org/course/ZJU-199001?tid=123"');
    expect(md).toContain('anchor: "12:34"');
    expect(md).toContain('anchor_seconds: 754');
    expect(md).toContain('image: "../../assets/2026-12-24/20261224-203045-a1b2.png"');
    expect(md).toContain('![12:34 课程截图](../../assets/2026-12-24/20261224-203045-a1b2.png)');
    expect(md).toContain('[12:34](https://www.icourse163.org/course/ZJU-199001?tid=123#t=754)');
    expect(md).toContain('中序遍历：左 → 根 → 右');
    expect(md).toContain('> 老师原话：\n> [0:00] 老师先讲了左子树,\n> [0:03] 再讲右子树。');
    expect(md).toContain('audio: null');
  });

  it('round-trips every field, including quotes, colons, captions and Chinese text', () => {
    const card = fixtureCard({
      source: 'extension',
      note: '老师说："先左，再根"。\n第二行也要保留',
      transcript: [
        { time: 0, text: '大家好，今天讲“二叉树”的中序遍历。' },
        { time: 12, text: '先看左子树。' }
      ],
      audio: relativeAudioPath('2026-12-24', '20261224-203045-a1b2', 'webm'),
      captions: ['[0:00] 同学们好', '[0:12] 今天讲二叉树的中序遍历']
    });
    const parsed = parseCardMarkdown(serializeCardMarkdown(card));
    expect(parsed).toEqual(card);
  });

  it('keeps an image-only card valid', () => {
    const card = fixtureCard();
    const parsed = parseCardMarkdown(serializeCardMarkdown(card));
    expect(parsed).not.toBeNull();
    expect(parsed?.note).toBe('');
    expect(parsed?.transcript).toEqual([]);
    expect(parsed?.image).toBe('../../assets/2026-12-24/20261224-203045-a1b2.png');
  });

  it('reads legacy single-line 老师原话 as one timestamped segment', () => {
    const md = `---
studydesk: card
id: "20261224-203045-a1b2"
day: "2026-12-24"
created: "2026-12-24T20:30:45+08:00"
course: "课"
course_url: ""
anchor: "12:34"
anchor_seconds: 754
image: "../../assets/2026-12-24/20261224-203045-a1b2.png"
audio: null
---

![12:34 课程截图](../../assets/2026-12-24/20261224-203045-a1b2.png)

[12:34](#t=754) · [课程页]()

> 老师原话：旧版本的一整段话
`;
    expect(parseCardMarkdown(md)?.transcript).toEqual([{ time: 0, text: '旧版本的一整段话' }]);
  });

  it('handles CRLF files edited on other machines', () => {
    const card = fixtureCard({ note: '笔记', transcript: [{ time: 2, text: '原话' }] });
    const crlf = serializeCardMarkdown(card).replace(/\n/g, '\r\n');
    expect(parseCardMarkdown(crlf)).toEqual(card);
  });

  it('rejects markdown that is not a studydesk card', () => {
    expect(parseCardMarkdown('# plain note')).toBeNull();
    expect(parseCardMarkdown('---\nstudydesk: nightly\n---\n')).toBeNull();
    expect(parseCardMarkdown('---\nstudydesk: card\nid: "x"\n---\n')).toBeNull();
  });

  it('builds the derived nightly index with transclusion links', () => {
    const card = fixtureCard();
    const index = nightlyIndexMarkdown('2026-12-24', [card]);
    expect(index).toContain('date: "2026-12-24"');
    expect(index).toContain('count: 1');
    expect(index).toContain('# 2026-12-24 速记');
    expect(index).toContain('![[cards/2026-12-24/20261224-203045-a1b2.md]]');
  });

  it('writes captions as a readable blockquote and keeps source in frontmatter', () => {
    const card = fixtureCard({
      source: 'extension',
      captions: ['[0:00] 同学们好', '[0:12] 递归定义']
    });
    const md = serializeCardMarkdown(card);
    expect(md).toContain('source: "extension"');
    expect(md).toContain('> 字幕：\n> - [0:00] 同学们好\n> - [0:12] 递归定义');
    expect(parseCardMarkdown(md)?.captions).toEqual(['[0:00] 同学们好', '[0:12] 递归定义']);
  });
});
