import { describe, expect, it } from 'vitest';
import {
  buildAnchorUrl,
  cardIdFor,
  dayKey,
  formatAnchor,
  formatLocalIso
} from '../../src/entities/card/time';

describe('formatAnchor', () => {
  it('formats sub-minute and minute-scale anchors', () => {
    expect(formatAnchor(0)).toBe('0:00');
    expect(formatAnchor(9)).toBe('0:09');
    expect(formatAnchor(59)).toBe('0:59');
    expect(formatAnchor(60)).toBe('1:00');
    expect(formatAnchor(754)).toBe('12:34');
    expect(formatAnchor(3599)).toBe('59:59');
  });

  it('adds hours only when needed', () => {
    expect(formatAnchor(3600)).toBe('1:00:00');
    expect(formatAnchor(3661)).toBe('1:01:01');
    expect(formatAnchor(7322.9)).toBe('2:02:02');
  });

  it('clamps invalid input to 0:00', () => {
    expect(formatAnchor(-5)).toBe('0:00');
    expect(formatAnchor(Number.NaN)).toBe('0:00');
    expect(formatAnchor(Number.POSITIVE_INFINITY)).toBe('0:00');
  });
});

describe('buildAnchorUrl', () => {
  it('uses ?t= for bilibili and youtube', () => {
    expect(buildAnchorUrl('https://www.bilibili.com/video/BV1cmUUzLEoY/', 754)).toBe(
      'https://www.bilibili.com/video/BV1cmUUzLEoY/?t=754'
    );
    expect(buildAnchorUrl('https://www.youtube.com/watch?v=abc', 60)).toBe(
      'https://www.youtube.com/watch?v=abc&t=60'
    );
  });

  it('uses #t= for other course sites such as icourse163', () => {
    expect(buildAnchorUrl('https://www.icourse163.org/course/ZJU-199001?tid=123', 90)).toBe(
      'https://www.icourse163.org/course/ZJU-199001?tid=123#t=90'
    );
  });

  it('falls back to a fragment for non-URLs', () => {
    expect(buildAnchorUrl('not a url', 12)).toBe('not a url#t=12');
    expect(buildAnchorUrl('', 5)).toBe('#t=5');
  });
});

describe('dayKey rollover', () => {
  it('keeps late-night study in the evening that started it', () => {
    const afterMidnight = new Date(2026, 11, 25, 1, 30, 0);
    expect(dayKey(afterMidnight)).toBe('2026-12-24');
    const earlyMorning = new Date(2026, 11, 25, 4, 59, 0);
    expect(dayKey(earlyMorning)).toBe('2026-12-24');
    const morning = new Date(2026, 11, 25, 5, 0, 0);
    expect(dayKey(morning)).toBe('2026-12-25');
    const evening = new Date(2026, 11, 24, 22, 15, 0);
    expect(dayKey(evening)).toBe('2026-12-24');
  });

  it('handles month boundaries', () => {
    const newYear = new Date(2027, 0, 1, 2, 0, 0);
    expect(dayKey(newYear)).toBe('2026-12-31');
  });
});

describe('formatLocalIso and cardIdFor', () => {
  it('writes an ISO timestamp with explicit local offset', () => {
    const date = new Date(2026, 11, 24, 20, 30, 45);
    const iso = formatLocalIso(date);
    expect(iso).toMatch(/^2026-12-24T20:30:45\.\d{3}[+-]\d{2}:\d{2}$/);
    expect(new Date(iso).getTime()).toBe(date.getTime());
  });

  it('builds a sortable, readable card id', () => {
    const date = new Date(2026, 11, 24, 20, 30, 45);
    expect(cardIdFor(date, 'a1b2')).toBe('20261224-203045-a1b2');
  });
});
