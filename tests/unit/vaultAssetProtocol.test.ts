import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveVaultAssetProtocolRequest } from '../../src/main/vaultAssetProtocol';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF87 = Buffer.from('GIF87a....', 'ascii');
const GIF89 = Buffer.from('GIF89a....', 'ascii');
const WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');

let root = '';
let storeRoot = '';

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-protocol-'));
  root = path.join(base, 'vault');
  storeRoot = path.join(base, 'store');
  fs.mkdirSync(root);
  fs.mkdirSync(storeRoot);
});
afterEach(() => {
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

const makeDeps = (legacyResult: unknown = { legacy: true }) => {
  const legacyCalls: Array<{ url: string; store: string }> = [];
  return {
    calls: legacyCalls,
    deps: {
      getVaultRoot: () => root,
      getStoreRoot: () => storeRoot,
      resolveLegacyStoreTarget: (url: string, store: string) => {
        legacyCalls.push({ url, store });
        return legacyResult;
      }
    }
  };
};
const vaultUrl = (suffix: string) => `studydesk-asset://vault-file/${suffix}`;
const statusOf = (suffix: string) =>
  resolveVaultAssetProtocolRequest(vaultUrl(suffix), makeDeps().deps);

describe('vault asset protocol', () => {
  it('rejects hidden directory segments even when they contain a valid image', () => {
    fs.mkdirSync(path.join(root, '.obsidian'));
    fs.writeFileSync(path.join(root, '.obsidian', 'a.png'), PNG);
    expect(statusOf('%2Eobsidian/a.png')).toEqual({ status: 403 });
  });
  it('isolates the legacy hostname and rejects unknown hosts and credentials', () => {
    expect(resolveVaultAssetProtocolRequest('studydesk-asset://vault/x', makeDeps().deps)).toEqual({
      legacy: true
    });
    for (const url of [
      'studydesk-asset://other/x',
      'studydesk-asset://user@vault/x',
      'studydesk-asset://vault:7/x'
    ])
      expect(resolveVaultAssetProtocolRequest(url, makeDeps().deps)).toEqual({ status: 403 });
  });

  it('strictly routes vault to store legacy resolver and vault-file only to vault root, with no fallback', () => {
    fs.writeFileSync(path.join(root, 'same.png'), PNG);
    fs.writeFileSync(path.join(storeRoot, 'same.png'), JPEG);
    const storeOnly = path.join(storeRoot, 'store-only.png');
    fs.writeFileSync(storeOnly, PNG);

    const legacy = makeDeps({ status: 200, marker: 'store-handler' });
    const legacyRes = resolveVaultAssetProtocolRequest(
      'studydesk-asset://vault/same.png',
      legacy.deps
    );
    expect(legacyRes).toEqual({ status: 200, marker: 'store-handler' });
    expect(legacy.calls).toEqual([{ url: 'studydesk-asset://vault/same.png', store: storeRoot }]);

    const modern = makeDeps();
    const modernRes = resolveVaultAssetProtocolRequest(vaultUrl('same.png'), modern.deps) as {
      status: number;
      data: Buffer;
    };
    expect(modernRes.status).toBe(200);
    expect(Buffer.compare(modernRes.data, PNG)).toBe(0);
    expect(modern.calls).toEqual([]);

    // vault-file never falls back to storeRoot even when file exists only in storeRoot.
    expect(resolveVaultAssetProtocolRequest(vaultUrl('store-only.png'), modern.deps)).toEqual({
      status: 403
    });
    expect(modern.calls).toEqual([]);

    // vault never falls back to vault-file bytes even if legacy handler returns 403-like result.
    const legacyMiss = makeDeps({ status: 403 });
    expect(
      resolveVaultAssetProtocolRequest('studydesk-asset://vault/same.png', legacyMiss.deps)
    ).toEqual({ status: 403 });
    expect(legacyMiss.calls).toHaveLength(1);
  });

  it('rejects unknown hosts, case variants, trailing dots, credentials and ports without fallback', () => {
    const { deps, calls } = makeDeps();
    fs.writeFileSync(path.join(root, 'x.png'), PNG);
    const badUrls = [
      'studydesk-asset://other/x.png',
      'studydesk-asset://VAULT/x.png',
      'studydesk-asset://VAULT-FILE/x.png',
      'studydesk-asset://vault./x.png',
      'studydesk-asset://vault-file./x.png',
      'studydesk-asset://vault-file.evil/x.png',
      'studydesk-asset://vault-file%2eevil/x.png',
      'studydesk-asset://user@vault/x.png',
      'studydesk-asset://user:pass@vault-file/x.png',
      'studydesk-asset://vault-file:80/x.png',
      'studydesk-asset://vault:443/x.png',
      'studydesk-asset:///x.png',
      'studydesk-asset://',
      'studydesk-asset:///vault-file/x.png',
      'https://vault-file/x.png',
      'file:///x.png',
      'not a url'
    ];
    for (const url of badUrls) {
      expect(resolveVaultAssetProtocolRequest(url, deps)).toEqual({ status: 403 });
    }
    expect(calls).toEqual([]);
  });

  it('checks signatures and decodes each segment once', () => {
    fs.writeFileSync(path.join(root, '中文 空格.png'), PNG);
    fs.writeFileSync(path.join(root, '%2e.png'), PNG);
    fs.writeFileSync(path.join(root, 'fake.png'), 'not png');
    for (const name of ['中文%20空格.png', '%252e.png'])
      expect(resolveVaultAssetProtocolRequest(vaultUrl(name), makeDeps().deps)).toMatchObject({
        status: 200
      });
    for (const name of ['fake.png', '%2Fetc.png', '%2e%2e/foo.png', '%zz'])
      expect(resolveVaultAssetProtocolRequest(vaultUrl(name), makeDeps().deps)).toEqual({
        status: 403
      });
  });

  it('accepts PNG, JPEG, WebP and GIF only when extension matches real magic bytes', () => {
    const fixtures: Array<[string, Buffer, string]> = [
      ['a.png', PNG, 'image/png'],
      ['b.jpg', JPEG, 'image/jpeg'],
      ['c.jpeg', JPEG, 'image/jpeg'],
      ['d.webp', WEBP, 'image/webp'],
      ['e.gif', GIF87, 'image/gif'],
      ['f.gif', GIF89, 'image/gif'],
      ['UPPER.PNG', PNG, 'image/png'],
      ['photo.JPeG', JPEG, 'image/jpeg']
    ];
    for (const [name, buf, mime] of fixtures) {
      fs.writeFileSync(path.join(root, name), buf);
      const res = resolveVaultAssetProtocolRequest(vaultUrl(name), makeDeps().deps);
      expect(res).toMatchObject({ status: 200 });
      if ('data' in res) expect(Buffer.compare(res.data, buf)).toBe(0);
      if ('headers' in res) expect(res.headers['Content-Type']).toBe(mime);
    }
  });

  it('rejects SVG and mismatched or fake magic signatures', () => {
    const bad: Array<[string, Buffer | string]> = [
      ['vector.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
      ['vector.png', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
      ['sig.svg', PNG],
      ['html.png', '<!DOCTYPE html><script>alert(1)</script>'],
      ['fake.png', 'not png'],
      ['jpeg-as-png.png', JPEG],
      ['png-as-jpg.jpg', PNG],
      ['png-as-jpeg.jpeg', PNG],
      ['gif-as-webp.webp', GIF89],
      ['webp-as-gif.gif', WEBP],
      ['truncated.png', Buffer.from([137, 80, 78, 71])],
      ['short.jpg', Buffer.from([0xff, 0xd8])],
      ['short.gif', Buffer.from('GIF8', 'ascii')],
      ['riff-avi.webp', Buffer.from('RIFF\x24\x00\x00\x00AVI LIST', 'binary')],
      ['svg.txt', PNG],
      ['script.js', PNG],
      ['page.html', PNG],
      ['empty.png', Buffer.alloc(0)]
    ];
    for (const [name, content] of bad) fs.writeFileSync(path.join(root, name), content);
    for (const [name] of bad)
      expect(resolveVaultAssetProtocolRequest(vaultUrl(name), makeDeps().deps)).toEqual({
        status: 403
      });
  });

  it('rejects SVG and oversized files even with valid image signatures', () => {
    fs.writeFileSync(path.join(root, 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const large = Buffer.alloc(8 * 1024 * 1024 + 1);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(large);
    fs.writeFileSync(path.join(root, 'large.png'), large);
    for (const name of ['image.svg', 'large.png'])
      expect(
        resolveVaultAssetProtocolRequest(`studydesk-asset://vault-file/${name}`, makeDeps().deps)
      ).toEqual({ status: 403 });
  });

  it('enforces the exact 8 MiB boundary', () => {
    const exact = Buffer.alloc(8 * 1024 * 1024, 1);
    PNG.copy(exact, 0);
    fs.writeFileSync(path.join(root, 'exact.png'), exact);
    expect(statusOf('exact.png')).toMatchObject({ status: 200 });

    const over = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
    JPEG.copy(over, 0);
    fs.writeFileSync(path.join(root, 'over.jpg'), over);
    expect(statusOf('over.jpg')).toEqual({ status: 403 });
  });

  it('rejects symbolic links', () => {
    fs.symlinkSync(os.tmpdir(), path.join(root, 'escape'));
    expect(
      resolveVaultAssetProtocolRequest('studydesk-asset://vault-file/escape/x.png', makeDeps().deps)
    ).toEqual({ status: 403 });
  });

  it('rejects symlink files, symlink directories, internal symlinks and non-regular files', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-protocol-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
      fs.writeFileSync(path.join(root, 'inside.png'), PNG);
      fs.symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'link-file.png'));
      fs.symlinkSync(outside, path.join(root, 'link-dir'));
      fs.symlinkSync(path.join(root, 'inside.png'), path.join(root, 'internal-link.png'));
      fs.symlinkSync(path.join(root, 'loop-b.png'), path.join(root, 'loop-a.png'));
      fs.symlinkSync(path.join(root, 'loop-a.png'), path.join(root, 'loop-b.png'));
      fs.mkdirSync(path.join(root, 'folder.png'));
      fs.symlinkSync(path.join(root, 'folder.png'), path.join(root, 'folder-link.png'));

      for (const rel of [
        'link-file.png',
        'link-dir/secret.png',
        'internal-link.png',
        'loop-a.png',
        'folder.png',
        'folder-link.png'
      ])
        expect(statusOf(rel)).toEqual({ status: 403 });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('handles %2F, %252e, Chinese, spaces, dot segments and malformed escapes safely', () => {
    const nested = path.join(root, 'dir');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(root, 'secret.png'), PNG);
    fs.writeFileSync(path.join(nested, 'pic.png'), PNG);
    fs.writeFileSync(path.join(root, '中文 图.png'), PNG);
    fs.writeFileSync(path.join(root, '%2e%2e.png'), PNG);
    fs.writeFileSync(path.join(root, '100%.png'), PNG);

    // %2F and %5C must never act as path separators or escapes after decoding.
    for (const rel of [
      '%2Fsecret.png',
      'dir%2Fpic.png',
      '%252e%252e%252fsecret.png',
      'dir%5Cpic.png',
      '%2e%2e/secret.png',
      '%2E%2E/secret.png',
      'dir/%2e%2e/secret.png',
      '%2e/secret.png',
      './secret.png',
      '../secret.png',
      '..%2fsecret.png',
      '%00secret.png',
      'sec%00ret.png',
      '%0Asecret.png',
      'C%3A%5Csecret.png',
      '%zz.png',
      '%.png',
      '%2.png',
      '%FF.png',
      '%E0%A4%A.png',
      '//secret.png',
      '/dir//pic.png',
      'dir/',
      '',
      '%252e%252e%2fsecret.png'
    ]) {
      expect(statusOf(rel)).toEqual({ status: 403 });
    }

    // Segments are decoded exactly once.
    expect(statusOf('%252e%252e.png')).toMatchObject({ status: 200 });
    expect(statusOf('%2e%252e.png')).toEqual({ status: 403 }); // decodes once to '.%2e.png', which does not exist
    fs.writeFileSync(path.join(root, '%2e.png'), PNG);
    expect(statusOf('%252e.png')).toMatchObject({ status: 200 });

    // Valid Unicode, spaces, literal percent filename and query strings.
    expect(statusOf('%E4%B8%AD%E6%96%87%20%E5%9B%BE.png')).toMatchObject({ status: 200 });
    expect(statusOf(encodeURIComponent('中文 图.png') + '?v=42')).toMatchObject({ status: 200 });
    expect(statusOf('dir/pic.png?v=7#frag')).toMatchObject({ status: 200 });
    expect(statusOf(encodeURIComponent('100%.png'))).toMatchObject({ status: 200 });
    expect(statusOf(encodeURIComponent('中文 图.png'))).toMatchObject({ status: 200 });
    expect(statusOf('中文 图.png')).toMatchObject({ status: 200 });
  });

  it('returns nosniff and no-store headers on successful responses', () => {
    fs.writeFileSync(path.join(root, 'h.png'), PNG);
    const res = statusOf('h.png');
    expect(res).toMatchObject({
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      }
    });
  });
});
