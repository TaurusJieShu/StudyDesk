import { describe, expect, it } from 'vitest';
import {
  canonicalizeLessonUrl,
  formatLessonLabel,
  isSameLessonUrl,
  normalizeCourseUrl
} from '../../src/shared/url';

describe('normalizeCourseUrl', () => {
  it('adds https when the scheme is missing', () => {
    expect(normalizeCourseUrl('www.bilibili.com/video/BV1cmUUzLEoY/')).toBe(
      'https://www.bilibili.com/video/BV1cmUUzLEoY/'
    );
  });

  it('keeps http and https urls', () => {
    expect(normalizeCourseUrl('http://127.0.0.1:8080/course.html')).toBe(
      'http://127.0.0.1:8080/course.html'
    );
    expect(normalizeCourseUrl(' https://www.icourse163.org/course/ZJU-199001 ')).toBe(
      'https://www.icourse163.org/course/ZJU-199001'
    );
  });

  it('rejects empty, javascript: and file: inputs', () => {
    expect(normalizeCourseUrl('')).toBeNull();
    expect(normalizeCourseUrl('   ')).toBeNull();
    expect(normalizeCourseUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeCourseUrl('file:///etc/passwd')).toBeNull();
  });
});

describe('canonicalizeLessonUrl & isSameLessonUrl', () => {
  it('treats Bilibili URLs with tracking params, trailing slashes, and p=1 as the same lesson', () => {
    const bare = 'https://www.bilibili.com/video/BV1oX4y137bC/';
    const tracked =
      'https://www.bilibili.com/video/BV1oX4y137bC?spm_id_from=333.788.player.switch&vd_source=abc123&t=42&p=1';
    expect(canonicalizeLessonUrl(bare)).toBe('https://www.bilibili.com/video/BV1oX4y137bC');
    expect(canonicalizeLessonUrl(tracked)).toBe('https://www.bilibili.com/video/BV1oX4y137bC');
    expect(isSameLessonUrl(bare, tracked)).toBe(true);
  });

  it('distinguishes different Bilibili BV videos and different multi-part ?p=N episodes', () => {
    const lesson1 = 'https://www.bilibili.com/video/BV1oX4y137bC/';
    const lesson2 = 'https://www.bilibili.com/video/BV1J54y18/?spm_id_from=333.788';
    const part2 = 'https://www.bilibili.com/video/BV1oX4y137bC/?p=2&vd_source=xyz';
    const part3 = 'https://www.bilibili.com/video/BV1oX4y137bC/?p=3';

    expect(isSameLessonUrl(lesson1, lesson2)).toBe(false);
    expect(isSameLessonUrl(lesson1, part2)).toBe(false);
    expect(isSameLessonUrl(part2, part3)).toBe(false);
    expect(canonicalizeLessonUrl(part2)).toBe('https://www.bilibili.com/video/BV1oX4y137bC?p=2');
  });

  it('preserves icourse163 SPA hash routes and lesson query IDs', () => {
    const c1 =
      'https://www.icourse163.org/learn/ZJU-199001?tid=1465521445#/learn/content?type=detail&id=123&cid=1';
    const c2 =
      'https://www.icourse163.org/learn/ZJU-199001?tid=1465521445#/learn/content?type=detail&id=123&cid=2';
    expect(isSameLessonUrl(c1, c2)).toBe(false);
    expect(isSameLessonUrl(c1, `${c1.replace('?tid=', '?utm_source=x&tid=')}`)).toBe(true);
  });

  it('normalizes YouTube short links and strips seek timestamps', () => {
    expect(
      isSameLessonUrl(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=123s&si=abc',
        'https://youtu.be/dQw4w9WgXcQ?t=45'
      )
    ).toBe(true);
    expect(
      isSameLessonUrl(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://www.youtube.com/watch?v=anotherVid1'
      )
    ).toBe(false);
  });

  it('distinguishes local course pages and preserves file:// URIs', () => {
    expect(
      isSameLessonUrl(
        'http://127.0.0.1:8080/lesson-1.html?t=10',
        'http://127.0.0.1:8080/lesson-1.html'
      )
    ).toBe(true);
    expect(
      isSameLessonUrl('http://127.0.0.1:8080/lesson-1.html', 'http://127.0.0.1:8080/lesson-2.html')
    ).toBe(false);
    expect(canonicalizeLessonUrl('file:///tmp/lecture1.mp4')).toBe('file:///tmp/lecture1.mp4');
    expect(isSameLessonUrl('', '')).toBe(false);
  });

  it('formats concise lesson labels without platform suffixes', () => {
    expect(
      formatLessonLabel(
        '01 课程安排【动手学深度学习v2】_哔哩哔哩_bilibili',
        'https://www.bilibili.com/video/BV1oX4y137bC/'
      )
    ).toBe('01 课程安排【动手学深度学习v2】');
  });
});
