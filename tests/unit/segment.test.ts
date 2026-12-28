import { describe, expect, it } from 'vitest';
import {
  cuesToTranscriptSegments,
  segmentTranscript,
  transcriptPlainText,
  type TimedTextUnit
} from '../../src/entities/transcript/segment';

function charUnits(
  text: string,
  startAt = 0,
  step = 0.1,
  gapAfter?: { index: number; gap: number }
): TimedTextUnit[] {
  return Array.from(text).map((char, index) => {
    const start = startAt + index * step + (gapAfter && index > gapAfter.index ? gapAfter.gap : 0);
    return { start, end: start + step, text: char };
  });
}

describe('segmentTranscript', () => {
  it('breaks on a pause longer than 350ms and prefixes each line with its time', () => {
    const units: TimedTextUnit[] = [
      { start: 0.0, end: 0.4, text: '同' },
      { start: 0.4, end: 0.8, text: '学' },
      { start: 0.8, end: 1.2, text: '们' },
      { start: 1.2, end: 1.6, text: '好' },
      // 0.5s pause
      { start: 2.1, end: 2.5, text: '今' },
      { start: 2.5, end: 2.9, text: '天' },
      { start: 2.9, end: 3.3, text: '学' },
      { start: 3.3, end: 3.7, text: '习' }
    ];
    const segments = segmentTranscript(units);
    expect(segments).toEqual([
      { time: 0, text: '同学们好' },
      { time: 2, text: '今天学习' }
    ]);
  });

  it('does not break on a short gap (<=350ms)', () => {
    const units: TimedTextUnit[] = [
      { start: 0, end: 1, text: '先遍历' },
      { start: 1.3, end: 2, text: '左子树' }
    ];
    expect(segmentTranscript(units)).toEqual([{ time: 0, text: '先遍历左子树' }]);
  });

  it('breaks after sentence-final punctuation and keeps the text verbatim', () => {
    const units = charUnits('同学们好。今天学习。', 0, 0.2);
    const segments = segmentTranscript(units);
    expect(segments.map((segment) => segment.text)).toEqual(['同学们好。', '今天学习。']);
    expect(segments[1]?.time).toBe(1);
  });

  it('uses ASR phrase boundaries when timestamps have no silence gaps (whisper case)', () => {
    const units: TimedTextUnit[] = [
      { start: 0, end: 0.4, text: '中序遍历' },
      { start: 0.4, end: 1.7, text: '中序遍历的口诀是', boundaryAfter: true },
      { start: 1.7, end: 2.7, text: '先遍历左子树', boundaryAfter: true },
      { start: 2.7, end: 3.8, text: '再访问根节点', boundaryAfter: true }
    ];
    const segments = segmentTranscript(units);
    // "中序遍历" (4 chars) is shorter than MIN_PHRASE_CHARS and merges into the next phrase.
    expect(segments).toEqual([
      { time: 0, text: '中序遍历中序遍历的口诀是' },
      { time: 1, text: '先遍历左子树' },
      { time: 2, text: '再访问根节点' }
    ]);
  });

  it('breaks at ASR commas once a line is long enough', () => {
    const units: TimedTextUnit[] = [
      { start: 0, end: 2.5, text: '中序遍历的口诀是先遍历左子树,' },
      { start: 2.5, end: 5.0, text: '再访问根节点,' },
      { start: 5.0, end: 6.5, text: '最后遍历右子树,' }
    ];
    expect(segmentTranscript(units).map((segment) => segment.text)).toEqual([
      '中序遍历的口诀是先遍历左子树,',
      '再访问根节点,最后遍历右子树,'
    ]);
  });

  it('splits over-long lines at soft punctuation with interpolated times', () => {
    const long =
      '因为中序遍历要求按照从左到右的顺序访问每一个节点,我们来看一个例子,假设根节点是A,左子树包含B和D,右子树包含C和E,所以结果是D、B、A、C、E,递归实现非常简洁,先递归遍历左子树,再访问当前节点,最后递归遍历右子树。';
    const segments = segmentTranscript([{ start: 10, end: 20, text: long }]);
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(segments.every((segment) => segment.text.length <= 80)).toBe(true);
    expect(segments[0]?.time).toBe(10);
    expect(segments[1]?.time).toBeGreaterThan(10);
    expect(segments.map((segment) => segment.text).join('')).toBe(long);
  });

  it('drops empty units and sorts out-of-order timestamps', () => {
    const segments = segmentTranscript([
      { start: 3, end: 4, text: '第二句' },
      { start: 0, end: 1, text: '第一句' },
      { start: 1, end: 1.2, text: '   ' }
    ]);
    expect(segments.map((segment) => segment.text)).toEqual(['第一句', '第二句']);
  });
});

describe('captions', () => {
  it('prefers caption cues as transcript lines (subtitle punctuation and breaks win)', () => {
    expect(
      cuesToTranscriptSegments([
        { from: 40, text: '先遍历左子树。' },
        { from: 44, text: '再访问根节点。' }
      ])
    ).toEqual([
      { time: 40, text: '先遍历左子树。' },
      { time: 44, text: '再访问根节点。' }
    ]);
  });

  it('builds plain text for logs and comparisons', () => {
    expect(
      transcriptPlainText([
        { time: 0, text: '甲' },
        { time: 2, text: '乙' }
      ])
    ).toBe('甲 乙');
  });
});
