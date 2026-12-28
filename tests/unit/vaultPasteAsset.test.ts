import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_PASTE_IMAGE_BYTES,
  savePastedVaultImage
} from '../../src/entities/notes/vaultPasteAsset';
import { inlineVaultRelativeImages } from '../../src/main/notesAssetReader';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF87_MAGIC = Buffer.from('GIF87a', 'latin1');
const GIF89_MAGIC = Buffer.from('GIF89a', 'latin1');

function pngBytes(fill = 1, size = 64): Buffer {
  const body = Buffer.alloc(Math.max(0, size - PNG_MAGIC.length), fill);
  return Buffer.concat([PNG_MAGIC, body]);
}

function webpBytes(fill = 2): Buffer {
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, Buffer.alloc(24, fill)]);
}

let tmpRoot: string;
let vaultRoot: string;
let noteRelPath: string;
let noteAbsPath: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-paste-'));
  vaultRoot = path.join(tmpRoot, 'vault');
  noteRelPath = 'notes/数据结构/第 1 讲#重点.md';
  noteAbsPath = path.join(vaultRoot, ...noteRelPath.split('/'));
  fs.mkdirSync(path.dirname(noteAbsPath), { recursive: true });
  fs.writeFileSync(noteAbsPath, '# 笔记\n');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function assetsDirAbs(): string {
  return path.join(path.dirname(noteAbsPath), 'assets');
}

function listDirSafe(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

describe('savePastedVaultImage — magic-byte verification & return contract', () => {
  it('saves a real PNG into the sibling assets/ folder with Obsidian-compatible links', () => {
    const bytes = pngBytes(0x42, 128);
    const result = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.assetRelPath.startsWith('notes/数据结构/assets/')).toBe(true);
    expect(result.assetRelPath.endsWith('.png')).toBe(true);
    expect(result.markdownLink).toBe(`assets/${path.posix.basename(result.assetRelPath)}`);
    expect(result.markdownSnippet).toBe(`![图片](${result.markdownLink})`);
    expect(result.markdownLink).not.toContain('studydesk-card:');
    expect(result.markdownSnippet).not.toContain('studydesk-card:');
    expect(result.sha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    expect(result.bytes).toBe(bytes.length);
    expect(result.mimeType).toBe('image/png');

    const abs = path.join(vaultRoot, ...result.assetRelPath.split('/'));
    expect(fs.readFileSync(abs).equals(bytes)).toBe(true);
    expect(fs.lstatSync(abs).isFile()).toBe(true);
    expect(fs.lstatSync(abs).isSymbolicLink()).toBe(false);
    expect(fs.statSync(abs).mode & 0o777).toBe(0o644);
    // No leftover temp files.
    expect(listDirSafe(assetsDirAbs())).toEqual([path.basename(result.assetRelPath)]);
  });

  it('detects JPEG, WebP, GIF87a, and GIF89a by magic bytes regardless of name/mime hints', () => {
    const cases = [
      {
        bytes: Buffer.concat([JPG_MAGIC, Buffer.from([1, 2, 3])]),
        ext: '.jpg',
        mime: 'image/jpeg'
      },
      { bytes: webpBytes(), ext: '.webp', mime: 'image/webp' },
      { bytes: Buffer.concat([GIF87_MAGIC, Buffer.from([1])]), ext: '.gif', mime: 'image/gif' },
      { bytes: Buffer.concat([GIF89_MAGIC, Buffer.from([1])]), ext: '.gif', mime: 'image/gif' }
    ];
    for (const item of cases) {
      const result = savePastedVaultImage({
        vaultRoot,
        noteRelPath,
        bytes: item.bytes,
        suggestedName: 'totally-wrong.svg.png.html',
        mimeType: 'application/x-msdownload'
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.mimeType).toBe(item.mime);
      expect(result.assetRelPath.endsWith(item.ext)).toBe(true);
      const abs = path.join(vaultRoot, ...result.assetRelPath.split('/'));
      expect(fs.readFileSync(abs).equals(item.bytes)).toBe(true);
    }
  });

  it('forces true extension from magic even when suggestedName and mimeType claim PNG for JPEG', () => {
    const jpg = Buffer.concat([JPG_MAGIC, Buffer.from('jpeg-payload')]);
    const result = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes: jpg,
      suggestedName: 'fake.png',
      mimeType: 'image/png'
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assetRelPath.endsWith('.jpg')).toBe(true);
    expect(result.mimeType).toBe('image/jpeg');
  });

  it('works for a note at vault root and accepts Uint8Array input', () => {
    const rootNote = path.join(vaultRoot, 'Root.md');
    fs.writeFileSync(rootNote, 'hi');
    const bytes = pngBytes(7, 32);
    const result = savePastedVaultImage({
      vaultRoot,
      noteRelPath: 'Root.md',
      bytes: new Uint8Array(bytes)
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assetRelPath).toBe(result.markdownLink);
    expect(result.assetRelPath.startsWith('assets/')).toBe(true);
    expect(fs.readFileSync(path.join(vaultRoot, result.assetRelPath)).equals(bytes)).toBe(true);
  });
});

describe('savePastedVaultImage — strict rejection of unsafe formats & sizes', () => {
  it('rejects SVG, HTML, scripts, XML, and fake extensions without creating assets/', () => {
    const payloads = [
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        'utf8'
      ),
      Buffer.from('<?xml version="1.0"?><svg/>', 'utf8'),
      Buffer.from('   <!DOCTYPE html><html><body>hi</body></html>', 'utf8'),
      Buffer.from('console.log("evil")', 'utf8'),
      Buffer.from('MZ\x90\x00\x03', 'latin1'),
      // Truncated or near-miss headers
      Buffer.from('GIF8', 'latin1'),
      Buffer.from('RIFF\x04\x00\x00\x00AVI ', 'latin1'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      Buffer.from([0xff, 0xd8])
    ];
    for (const bytes of payloads) {
      const result = savePastedVaultImage({
        vaultRoot,
        noteRelPath,
        bytes,
        suggestedName: 'innocent.png',
        mimeType: 'image/png'
      });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.length).toBeGreaterThan(0);
    }
    expect(fs.existsSync(assetsDirAbs())).toBe(false);
  });

  it('rejects empty and non-binary payloads', () => {
    expect(savePastedVaultImage({ vaultRoot, noteRelPath, bytes: Buffer.alloc(0) }).ok).toBe(false);
    expect(
      savePastedVaultImage({
        vaultRoot,
        noteRelPath,
        bytes: 'not a buffer' as unknown as Buffer
      }).ok
    ).toBe(false);
  });

  it('enforces the 8 MiB hard ceiling (rejects 8 MiB + 1, accepts exactly 8 MiB, caps maxBytes)', () => {
    const max = DEFAULT_MAX_PASTE_IMAGE_BYTES;
    const oversized = Buffer.concat([PNG_MAGIC, Buffer.alloc(max + 1 - PNG_MAGIC.length, 1)]);
    const tooLarge = savePastedVaultImage({ vaultRoot, noteRelPath, bytes: oversized });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe('too_large');

    // maxBytes cannot be used to bypass the 8 MiB ceiling.
    const bypassAttempt = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes: oversized,
      maxBytes: max * 2
    });
    expect(bypassAttempt.ok).toBe(false);

    const exact = Buffer.concat([PNG_MAGIC, Buffer.alloc(max - PNG_MAGIC.length, 2)]);
    const exactResult = savePastedVaultImage({ vaultRoot, noteRelPath, bytes: exact });
    expect(exactResult.ok).toBe(true);
    if (exactResult.ok) expect(exactResult.bytes).toBe(max);

    const customLimit = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes: pngBytes(3, 200),
      maxBytes: 100
    });
    expect(customLimit.ok).toBe(false);
    if (!customLimit.ok) expect(customLimit.code).toBe('too_large');

    for (const badLimit of [0, -1, Number.NaN, 1.5]) {
      expect(
        savePastedVaultImage({ vaultRoot, noteRelPath, bytes: pngBytes(), maxBytes: badLimit }).ok
      ).toBe(false);
    }
  });
});

describe('savePastedVaultImage — path traversal & symlink guards', () => {
  it('rejects traversal, absolute, backslash, empty/dot segments, non-.md, and missing notes', () => {
    const outsideNote = path.join(tmpRoot, 'outside.md');
    fs.writeFileSync(outsideNote, 'outside');
    const badPaths = [
      '../outside.md',
      'notes/../../outside.md',
      outsideNote,
      'notes\\..\\outside.md',
      'notes//a.md',
      'notes/./a.md',
      '',
      '/etc/passwd',
      'notes/readme.txt',
      'notes/missing.md',
      'notes/subdir.md/child.png'
    ];
    fs.mkdirSync(path.join(vaultRoot, 'notes/subdir.md'), { recursive: true });
    for (const bad of badPaths) {
      const result = savePastedVaultImage({ vaultRoot, noteRelPath: bad, bytes: pngBytes() });
      expect(result.ok, `expected rejection for ${bad}`).toBe(false);
    }
    expect(fs.existsSync(path.join(tmpRoot, 'assets'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'assets'))).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'notes/assets'))).toBe(false);
  });

  it('rejects a note whose parent segment is a symlink escaping the vault', () => {
    const outsideDir = path.join(tmpRoot, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'note.md'), '# outside');
    fs.symlinkSync(outsideDir, path.join(vaultRoot, 'notes/linked'));

    const result = savePastedVaultImage({
      vaultRoot,
      noteRelPath: 'notes/linked/note.md',
      bytes: pngBytes()
    });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'assets'))).toBe(false);
  });

  it('rejects a symlinked note file and a directory named *.md', () => {
    const realTarget = path.join(vaultRoot, 'notes/real-target.md');
    fs.writeFileSync(realTarget, '# real');
    const linkNote = path.join(vaultRoot, 'notes/link-note.md');
    fs.symlinkSync(realTarget, linkNote);
    fs.mkdirSync(path.join(vaultRoot, 'notes/dir-note.md'));

    expect(
      savePastedVaultImage({ vaultRoot, noteRelPath: 'notes/link-note.md', bytes: pngBytes() }).ok
    ).toBe(false);
    expect(
      savePastedVaultImage({ vaultRoot, noteRelPath: 'notes/dir-note.md', bytes: pngBytes() }).ok
    ).toBe(false);
    expect(fs.existsSync(path.join(vaultRoot, 'notes/assets'))).toBe(false);
  });

  it('rejects a symlinked assets/ pointing outside the vault and never writes through it', () => {
    const outsideAssets = path.join(tmpRoot, 'outside-assets');
    fs.mkdirSync(outsideAssets, { recursive: true });
    fs.symlinkSync(outsideAssets, assetsDirAbs());

    const result = savePastedVaultImage({ vaultRoot, noteRelPath, bytes: pngBytes() });
    expect(result.ok).toBe(false);
    expect(fs.readdirSync(outsideAssets)).toEqual([]);
  });

  it('rejects a symlinked assets/ even if it points inside the vault, and rejects a file named assets', () => {
    const realAssets = path.join(vaultRoot, 'real-assets-target');
    fs.mkdirSync(realAssets);
    fs.symlinkSync(realAssets, assetsDirAbs());
    expect(savePastedVaultImage({ vaultRoot, noteRelPath, bytes: pngBytes() }).ok).toBe(false);
    expect(fs.readdirSync(realAssets)).toEqual([]);

    fs.unlinkSync(assetsDirAbs());
    fs.writeFileSync(assetsDirAbs(), 'not a directory');
    expect(savePastedVaultImage({ vaultRoot, noteRelPath, bytes: pngBytes() }).ok).toBe(false);
    expect(fs.readFileSync(assetsDirAbs(), 'utf8')).toBe('not a directory');
  });

  it('reuses an existing real assets/ directory and works when vaultRoot itself is accessed via an alias', () => {
    fs.mkdirSync(assetsDirAbs(), { recursive: true });
    const realAsset = path.join(assetsDirAbs(), 'keep.txt');
    fs.writeFileSync(realAsset, 'keep');

    const vaultAlias = path.join(tmpRoot, 'vault-alias');
    fs.symlinkSync(vaultRoot, vaultAlias);
    const result = savePastedVaultImage({
      vaultRoot: vaultAlias,
      noteRelPath,
      bytes: pngBytes()
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assetRelPath.startsWith('notes/数据结构/assets/')).toBe(true);
    expect(fs.readFileSync(realAsset, 'utf8')).toBe('keep');
  });
});

describe('savePastedVaultImage — dedup, exclusive writes, naming & concurrency', () => {
  it('reuses the same content without rewriting or duplicating files (even with different suggestedName)', () => {
    const bytes = pngBytes(0x77, 256);
    const first = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes,
      suggestedName: '第一次截图.png'
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const abs = path.join(vaultRoot, ...first.assetRelPath.split('/'));
    const firstStat = fs.statSync(abs);

    const second = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes,
      suggestedName: 'other.png'
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.assetRelPath).toBe(first.assetRelPath);
    expect(second.sha256).toBe(first.sha256);
    expect(fs.statSync(abs).ino).toBe(firstStat.ino);
    expect(listDirSafe(assetsDirAbs())).toHaveLength(1);
  });

  it('never overwrites same-named files with different content (collision gets a distinct name)', () => {
    const a = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes: pngBytes(0x11, 100),
      suggestedName: '截图 1.png'
    });
    const b = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes: pngBytes(0x22, 100),
      suggestedName: '截图 1.png'
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.assetRelPath).not.toBe(b.assetRelPath);
    expect(path.basename(a.assetRelPath)).not.toContain('#');
    expect(fs.readFileSync(path.join(vaultRoot, ...a.assetRelPath.split('/')))[8]).toBe(0x11);
    expect(fs.readFileSync(path.join(vaultRoot, ...b.assetRelPath.split('/')))[8]).toBe(0x22);
    expect(listDirSafe(assetsDirAbs())).toHaveLength(2);
  });

  it('sanitizes hostile suggestedName values into safe link-friendly filenames', () => {
    const names = [
      '../../escape #1?%.png',
      'dir\\sub\\evil.svg',
      '.hidden.png',
      '..',
      '   ',
      'a[b](c)!d.png',
      'CON.jpg'
    ];
    let i = 0;
    for (const suggestedName of names) {
      const bytes = pngBytes(i + 10, 48);
      i += 1;
      const result = savePastedVaultImage({ vaultRoot, noteRelPath, bytes, suggestedName });
      expect(result.ok, suggestedName).toBe(true);
      if (!result.ok) continue;
      const filename = path.basename(result.assetRelPath);
      expect(filename).not.toMatch(/[\\/#?%[\]()!*<>"|:]/);
      expect(filename).not.toContain(' ');
      expect(filename.startsWith('.')).toBe(false);
      expect(filename.endsWith('.png')).toBe(true);
      expect(Buffer.byteLength(filename, 'utf8')).toBeLessThanOrEqual(120);
      expect(result.markdownLink).toBe(`assets/${filename}`);
      expect(fs.existsSync(path.join(assetsDirAbs(), filename))).toBe(true);
    }
    // Nothing escaped above the note directory.
    expect(fs.existsSync(path.join(vaultRoot, 'escape #1%25.png'))).toBe(false);
  });

  it('never overwrites a pre-existing colliding filename or follows a colliding symlink', async () => {
    const bytes = pngBytes(0x5a, 96);
    const sha8 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const stamp = (() => {
      const d = new Date();
      const p = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    })();
    fs.mkdirSync(assetsDirAbs(), { recursive: true });

    const victimOutside = path.join(tmpRoot, 'victim-outside.bin');
    fs.writeFileSync(victimOutside, 'DO NOT TOUCH');
    const exactCandidate = `pasted-${stamp}-${sha8}.png`;
    // Plant a symlink at the deterministic candidate pointing outside the vault.
    fs.symlinkSync(victimOutside, path.join(assetsDirAbs(), exactCandidate));

    const result = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.assetRelPath).not.toBe(`notes/数据结构/assets/${exactCandidate}`);
    expect(fs.readFileSync(victimOutside, 'utf8')).toBe('DO NOT TOUCH');
    expect(fs.lstatSync(path.join(assetsDirAbs(), exactCandidate)).isSymbolicLink()).toBe(true);
    expect(
      fs.readFileSync(path.join(vaultRoot, ...result.assetRelPath.split('/'))).equals(bytes)
    ).toBe(true);
  });

  it('handles concurrent parallel pastes with exclusive creation and zero temp leftovers', async () => {
    const payloads = Array.from({ length: 24 }, (_, idx) => pngBytes(idx + 30, 512 + idx));
    const results = await Promise.all(
      payloads.map((bytes, idx) =>
        Promise.resolve().then(() =>
          savePastedVaultImage({
            vaultRoot,
            noteRelPath,
            bytes,
            suggestedName: `batch-${idx % 3}.png`
          })
        )
      )
    );
    for (const r of results) expect(r.ok).toBe(true);
    const paths = new Set(results.map((r) => (r.ok ? r.assetRelPath : '')));
    expect(paths.size).toBe(payloads.length);

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i]!;
      if (!r.ok) throw new Error(r.error);
      const onDisk = fs.readFileSync(path.join(vaultRoot, ...r.assetRelPath.split('/')));
      expect(onDisk.equals(payloads[i]!)).toBe(true);
      expect(crypto.createHash('sha256').update(onDisk).digest('hex')).toBe(r.sha256);
    }

    const leftovers = listDirSafe(assetsDirAbs()).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });
});

describe('savePastedVaultImage — renamed reuse link encoding (P2-04)', () => {
  it('reuses a renamed Chinese/parentheses asset with encoded links and inline preview', () => {
    const bytes = pngBytes(0x66, 256);
    const sha8 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const first = savePastedVaultImage({
      vaultRoot,
      noteRelPath,
      bytes,
      suggestedName: '截图.png'
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const renamed = `复习 (一)-${sha8}.png`;
    fs.renameSync(
      path.join(vaultRoot, ...first.assetRelPath.split('/')),
      path.join(assetsDirAbs(), renamed)
    );

    const second = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.assetRelPath).toBe(`notes/数据结构/assets/${renamed}`);
    expect(second.markdownLink).toBe(`assets/%E5%A4%8D%E4%B9%A0%20%28%E4%B8%80%29-${sha8}.png`);
    expect(second.markdownSnippet).toBe(`![图片](${second.markdownLink})`);

    // Second reuse must not double-encode the already encoded link.
    const third = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.markdownLink).toBe(second.markdownLink);
    expect(third.markdownLink).not.toContain('%2528');
    expect(third.markdownLink).not.toContain('%2520');

    const inlined = inlineVaultRelativeImages(
      `正文\n\n${second.markdownSnippet}\n`,
      noteRelPath,
      vaultRoot
    );
    expect(inlined.inlinedCount).toBe(1);
    expect(inlined.skippedCount).toBe(0);
    expect(inlined.markdown).toContain('data:image/png;base64,');
  });

  it('encodes # and % in reused filenames without breaking inline preview', () => {
    const bytes = pngBytes(0x67, 256);
    const sha8 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const first = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const renamed = `复习 #1 (100%)-${sha8}.png`;
    fs.renameSync(
      path.join(vaultRoot, ...first.assetRelPath.split('/')),
      path.join(assetsDirAbs(), renamed)
    );

    const reused = savePastedVaultImage({ vaultRoot, noteRelPath, bytes });
    expect(reused.ok).toBe(true);
    if (!reused.ok) return;
    expect(reused.markdownLink).toBe(`assets/%E5%A4%8D%E4%B9%A0%20%231%20%28100%25%29-${sha8}.png`);
    expect(reused.assetRelPath).toBe(`notes/数据结构/assets/${renamed}`);

    const withQuery = inlineVaultRelativeImages(
      `![插图](${reused.markdownLink}?v=1)`,
      noteRelPath,
      vaultRoot
    );
    expect(withQuery.inlinedCount).toBe(1);
    expect(withQuery.markdown).toContain('data:image/png;base64,');
  });
});
