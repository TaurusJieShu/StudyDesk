import { describe, expect, it } from 'vitest';
import { GlossaryOrganizer, PlaceholderOrganizer } from '../../src/main/organizer';
import { ORGANIZE_DISCLAIMER } from '../../src/shared/organize';

const organizer = new GlossaryOrganizer();

describe('GlossaryOrganizer (machine organize layer, local only)', () => {
  it('applies the study glossary in a CS context and marks every guess [待证]', async () => {
    const result = await organizer.organize({
      course: '12.2 二叉树的中序遍历 · 数据结构',
      note: '我的一句话',
      transcript: [
        { time: 0, text: '中序便利的口诀是先便利左子数,' },
        { time: 2, text: '再访问根节点,' },
        { time: 4, text: '最后便利右子数,' },
        { time: 6, text: '地规实现非常简洁' },
        { time: 8, text: '时间复杂度是 On' }
      ]
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unexpected placeholder');
    expect(result.source).toBe('machine');
    expect(result.disclaimer).toBe(ORGANIZE_DISCLAIMER);
    expect(result.text).toContain('中序遍历的口诀是先遍历左子树。');
    expect(result.text).toContain('最后遍历右子树。');
    expect(result.text).toContain('递归实现非常简洁。');
    expect(result.text).toContain('时间复杂度 O(n)。');
    const variant = await organizer.organize({
      course: '二叉树的中序遍历',
      note: '',
      transcript: [{ time: 0, text: '中序变例的口诀是先变例左子数' }]
    });
    if (variant.status !== 'ready') throw new Error('unexpected placeholder');
    expect(variant.text).toBe('中序遍历的口诀是先遍历左子树。');
    expect(result.corrections.every((correction) => correction.verified === false)).toBe(true);
    const labels = result.corrections.map((correction) => `${correction.from}→${correction.to}`);
    expect(labels).toContain('便利→遍历');
    expect(labels).toContain('左子数→左子树');
    expect(labels).toContain('地规/地龟/地归/比规→递归');
    expect(
      result.corrections.find(
        (correction) => correction.from === '便利' && correction.to === '遍历'
      )?.count
    ).toBe(3);
  });

  it('does not rewrite the evidence layer: input segments stay untouched', async () => {
    const transcript = [{ time: 0, text: '中序便利的口诀是' }];
    const snapshot = JSON.stringify(transcript);
    await organizer.organize({ course: '二叉树', note: '', transcript });
    expect(JSON.stringify(transcript)).toBe(snapshot);
    expect(transcript[0]?.text).toBe('中序便利的口诀是');
  });

  it('skips the CS glossary when the context has nothing to do with it', async () => {
    const result = await organizer.organize({
      course: '英语听力',
      note: '',
      transcript: [{ time: 0, text: '这样的生活真便利' }]
    });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('unexpected placeholder');
    expect(result.text).toBe('这样的生活真便利。');
    expect(result.corrections).toEqual([]);
  });

  it('adds question marks for question-like lines without punctuation', async () => {
    const result = await organizer.organize({
      course: '数据结构',
      note: '',
      transcript: [
        { time: 0, text: '为什么呢' },
        { time: 1, text: '因为要按顺序访问' }
      ]
    });
    if (result.status !== 'ready') throw new Error('unexpected placeholder');
    expect(result.text).toBe('为什么呢？\n因为要按顺序访问。');
  });

  it('returns an empty ready result when there is no transcript', async () => {
    const result = await organizer.organize({ course: '', note: '', transcript: [] });
    expect(result).toMatchObject({ status: 'ready', source: 'machine', text: '', corrections: [] });
  });
});

describe('PlaceholderOrganizer', () => {
  it('stays available for future key-based providers', async () => {
    const placeholder = await new PlaceholderOrganizer().organize();
    expect(placeholder.status).toBe('placeholder');
  });
});
