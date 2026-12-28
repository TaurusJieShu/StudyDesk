import { describe, expect, it } from 'vitest';
import { buildWebSourceJumpUrl, redactUrlForLog } from '../../src/shared/webSourceJump';

const DEMO_PASS = 'abc';

describe('buildWebSourceJumpUrl 平台时间戳拼接', () => {
  it('Bilibili 保留 p= 等查询参数并设置 t=<seconds>', () => {
    const result = buildWebSourceJumpUrl(
      'https://www.bilibili.com/video/BV1abc?p=2&vd_source=tracking&t=30',
      { seconds: 125 }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.platform).toBe('bilibili');
    expect(result.timestampApplied).toBe(true);
    const parsed = new URL(result.url);
    expect(parsed.searchParams.get('p')).toBe('2');
    expect(parsed.searchParams.get('vd_source')).toBe('tracking');
    expect(parsed.searchParams.get('t')).toBe('125');
    expect(parsed.pathname).toBe('/video/BV1abc');
  });

  it('Bilibili 子域与 b23.tv 短链识别为 bilibili', () => {
    for (const url of ['https://m.bilibili.com/video/BV1m?p=3', 'https://b23.tv/abc123']) {
      const result = buildWebSourceJumpUrl(url, { seconds: 42 });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.platform).toBe('bilibili');
      expect(result.timestampApplied).toBe(true);
      expect(new URL(result.url).searchParams.get('t')).toBe('42');
    }
  });

  it('YouTube 设置 t=<seconds>s 并保留视频参数', () => {
    const watch = buildWebSourceJumpUrl('https://www.youtube.com/watch?v=abc123&list=PL1&t=10s', {
      seconds: 90.9
    });
    expect(watch.ok).toBe(true);
    if (watch.ok) {
      expect(watch.platform).toBe('youtube');
      expect(watch.timestampApplied).toBe(true);
      const parsed = new URL(watch.url);
      expect(parsed.searchParams.get('v')).toBe('abc123');
      expect(parsed.searchParams.get('list')).toBe('PL1');
      expect(parsed.searchParams.get('t')).toBe('90s');
    }

    const short = buildWebSourceJumpUrl('https://youtu.be/xyz789', { seconds: 5 });
    expect(short.ok).toBe(true);
    if (short.ok) {
      expect(short.platform).toBe('youtube');
      expect(new URL(short.url).searchParams.get('t')).toBe('5s');
    }
  });

  it('通用 SPA 原样保留 URL、查询参数和 hash，不篡改未知参数', () => {
    const raw =
      'https://www.icourse163.org/course/SEU-1001?from=search#/learn/content?type=detail&id=2';
    const result = buildWebSourceJumpUrl(raw, { seconds: 73 });
    expect(result).toEqual({
      ok: true,
      url: raw,
      timestampApplied: false,
      platform: 'generic'
    });
  });

  it('不把伪装成 bilibili/youtube 的其他域名误判', () => {
    for (const raw of [
      'https://evilbilibili.com/video/BV1',
      'https://bilibili.com.evil.test/video/BV1',
      'https://notyoutube.com/watch?v=1'
    ]) {
      const result = buildWebSourceJumpUrl(raw, { seconds: 10 });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.platform).toBe('generic');
      expect(result.timestampApplied).toBe(false);
      expect(result.url).toBe(raw);
    }
  });
});

describe('buildWebSourceJumpUrl 安全与边界校验', () => {
  it.each([
    'file:///Users/me/secret.mp4',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'studydesk-asset://vault/assets/a.png',
    'chrome://settings',
    'about:blank',
    'ftp://example.com/video.mp4',
    'mailto:user@example.com'
  ])('拒绝非 http/https 协议：%s', (raw) => {
    const result = buildWebSourceJumpUrl(raw, { seconds: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('http/https');
  });

  it.each([
    `https://user:${DEMO_PASS}@example.com/watch?v=1`,
    'https://user@example.com/watch?v=1',
    `https://:${DEMO_PASS}@example.com/watch?v=1`,
    'https://@example.com/watch?v=1',
    'https:@example.com/watch?v=1',
    `https://user:${DEMO_PASS}@www.bilibili.com/video/BV1`
  ])('拒绝带 userinfo 的 URL：%s', (raw) => {
    const result = buildWebSourceJumpUrl(raw, { seconds: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('账号或密码');
  });

  it('拒绝空链接、相对链接和含控制字符的链接', () => {
    expect(buildWebSourceJumpUrl('').ok).toBe(false);
    expect(buildWebSourceJumpUrl('   ').ok).toBe(false);
    expect(buildWebSourceJumpUrl('/relative/path').ok).toBe(false);
    expect(buildWebSourceJumpUrl('https://example.com/a\nb').ok).toBe(false);
    expect(buildWebSourceJumpUrl('https://example.com/a\0b').ok).toBe(false);
  });

  it('seconds 取整并按 durationSeconds clamp，非法 seconds 拒绝', () => {
    const bilibili = buildWebSourceJumpUrl('https://www.bilibili.com/video/BV1', {
      seconds: 9999.8,
      durationSeconds: 292.9
    });
    expect(bilibili.ok).toBe(true);
    if (bilibili.ok) {
      expect(new URL(bilibili.url).searchParams.get('t')).toBe('292');
      expect(bilibili.timestampApplied).toBe(true);
    }

    const youtube = buildWebSourceJumpUrl('https://www.youtube.com/watch?v=abc', {
      seconds: 12.9
    });
    expect(youtube.ok).toBe(true);
    if (youtube.ok) expect(new URL(youtube.url).searchParams.get('t')).toBe('12s');

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = buildWebSourceJumpUrl('https://www.bilibili.com/video/BV1', {
        seconds: bad
      });
      expect(result.ok).toBe(false);
    }
  });

  it('seconds 为 0 或未提供时不强行设置时间参数', () => {
    const zero = buildWebSourceJumpUrl('https://www.bilibili.com/video/BV1?p=2&t=30', {
      seconds: 0
    });
    expect(zero.ok).toBe(true);
    if (zero.ok) {
      expect(zero.timestampApplied).toBe(false);
      const parsed = new URL(zero.url);
      expect(parsed.searchParams.get('p')).toBe('2');
      expect(parsed.searchParams.get('t')).toBeNull();
    }

    const none = buildWebSourceJumpUrl('https://www.youtube.com/watch?v=abc&t=10s');
    expect(none.ok).toBe(true);
    if (none.ok) {
      expect(none.timestampApplied).toBe(false);
      expect(new URL(none.url).searchParams.get('t')).toBe('10s');
    }
  });
});

describe('redactUrlForLog 脱敏', () => {
  it('只保留 protocol + host + pathname，剥离凭据、query 和 hash', () => {
    expect(
      redactUrlForLog(
        `https://user:${DEMO_PASS}@example.com:8443/course/lesson-1?token=query-token`
      )
    ).toBe('https://example.com:8443/course/lesson-1');
    expect(redactUrlForLog('http://www.bilibili.com/video/BV1?vd_source=abc#time=30')).toBe(
      'http://www.bilibili.com/video/BV1'
    );
    expect(redactUrlForLog('https://example.com')).toBe('https://example.com/');
  });

  it('非法 URL 返回静态占位符而不回显原始敏感串', () => {
    for (const invalid of [
      'http://[::1',
      `https://user:${DEMO_PASS}@ host/path?token=abc`,
      'not a url with spaces'
    ]) {
      const result = redactUrlForLog(invalid);
      expect(result).toBe('[invalid-url]');
      expect(result).not.toContain(DEMO_PASS);
    }
    expect(redactUrlForLog('')).toBe('[invalid-url]');
  });
});
