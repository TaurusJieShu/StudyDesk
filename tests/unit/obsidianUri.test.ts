import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildObsidianOpenFileUri,
  buildObsidianOpenVaultUri,
  openNoteInObsidian
} from '../../src/entities/notes/obsidianUri';

let tmpRoot: string;
let vaultRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-obsidian-uri-'));
  vaultRoot = path.join(tmpRoot, '测试 Vault');
  fs.mkdirSync(path.join(vaultRoot, 'notes/数学 #1'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('buildObsidianOpenFileUri / buildObsidianOpenVaultUri', () => {
  it('uses exact obsidian://open?path=${encodeURIComponent(absPath)} format', () => {
    const file = '/Users/example/My Vault/notes/plain.md';
    expect(buildObsidianOpenFileUri(file)).toEqual({
      ok: true,
      uri: `obsidian://open?path=${encodeURIComponent(file)}`
    });
    expect(buildObsidianOpenVaultUri('/Users/example/My Vault')).toEqual({
      ok: true,
      uri: `obsidian://open?path=${encodeURIComponent('/Users/example/My Vault')}`
    });
  });

  it('fully encodes Chinese, spaces, #, ?, &, %, + and never leaves raw query delimiters', () => {
    const tricky = '/Users/fictional/测试/笔记 库 #专题/第?1&2=3+4%25%20 (副本).md';
    const result = buildObsidianOpenFileUri(tricky);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.uri).toBe(`obsidian://open?path=${encodeURIComponent(tricky)}`);
    const queryValue = result.uri.slice('obsidian://open?path='.length);
    expect(queryValue).not.toMatch(/[ #?&+]/);
    expect(queryValue).not.toMatch(/%(?![0-9A-F]{2})/);
    expect(queryValue).toContain('%23'); // #
    expect(queryValue).toContain('%3F'); // ?
    expect(queryValue).toContain('%26'); // &
    expect(queryValue).toContain('%25'); // %
    expect(queryValue).toContain('%2B'); // +
    expect(queryValue).toContain('%20'); // space
    expect(decodeURIComponent(queryValue)).toBe(tricky);
  });

  it('rejects relative paths, empty strings, NUL, newlines, tabs, and control characters', () => {
    const bad = [
      '',
      'notes/relative.md',
      './note.md',
      'C:\\notes\\a.md',
      '/tmp/a\0b.md',
      '/tmp/a\nb.md',
      '/tmp/a\rb.md',
      '/tmp/a\tb.md',
      '/tmp/a\x1bb.md',
      '/tmp/a\x7fb.md',
      '/tmp/a\x85b.md'
    ];
    for (const candidate of bad) {
      expect(buildObsidianOpenFileUri(candidate).ok, JSON.stringify(candidate)).toBe(false);
      expect(buildObsidianOpenVaultUri(candidate).ok, JSON.stringify(candidate)).toBe(false);
    }
    expect(buildObsidianOpenFileUri(123 as unknown as string).ok).toBe(false);
    expect(buildObsidianOpenFileUri(null as unknown as string).ok).toBe(false);
  });

  it('handles unpaired surrogates without throwing (encodeURIComponent URIError caught)', () => {
    expect(() => buildObsidianOpenFileUri('/tmp/\uD800.md')).not.toThrow();
    const result = buildObsidianOpenFileUri('/tmp/\uD800.md');
    expect(result.ok).toBe(false);
  });
});

describe('openNoteInObsidian — filesystem validation & injected opener', () => {
  it('resolves a real vault note with Chinese/special chars and calls injected openExternal once', async () => {
    const rel = 'notes/数学 #1/第 1 讲?&+ 100%.md';
    const abs = path.join(vaultRoot, ...rel.split('/'));
    fs.writeFileSync(abs, '# Hello');
    const realAbs = fs.realpathSync(abs);

    const openExternal = vi.fn(async (uri: string) => uri.length);
    const result = await openNoteInObsidian({ vaultRoot, noteRelPath: rel, openExternal });
    expect(result).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(
      `obsidian://open?path=${encodeURIComponent(realAbs)}`
    );
    // Must not use file:// or studydesk-asset:// or double-encode '%'.
    const calledUri = openExternal.mock.calls[0]![0] as string;
    expect(calledUri.startsWith('obsidian://open?path=')).toBe(true);
    expect(calledUri).not.toContain('file://');
    expect(decodeURIComponent(calledUri.slice('obsidian://open?path='.length))).toBe(realAbs);
  });

  it('supports a synchronous fake openExternal and resolves canonical root via realpath', async () => {
    fs.writeFileSync(path.join(vaultRoot, 'root-note.md'), 'ok');
    const linkRoot = path.join(tmpRoot, 'vault-link');
    fs.symlinkSync(vaultRoot, linkRoot);
    const uris: string[] = [];
    const result = await openNoteInObsidian({
      vaultRoot: linkRoot,
      noteRelPath: 'root-note.md',
      openExternal: (uri) => {
        uris.push(uri);
      }
    });
    expect(result).toEqual({ ok: true });
    expect(uris).toEqual([
      `obsidian://open?path=${encodeURIComponent(path.join(fs.realpathSync(vaultRoot), 'root-note.md'))}`
    ]);
  });

  it('rejects out-of-vault relative paths and absolute paths without calling openExternal', async () => {
    const outside = path.join(tmpRoot, 'outside.md');
    fs.writeFileSync(outside, 'outside');
    const openExternal = vi.fn();

    const badRels = [
      '../outside.md',
      'notes/../../outside.md',
      outside,
      '/etc/passwd',
      'notes/./ok.md',
      'notes//x.md',
      'notes\\..\\..\\outside.md',
      ''
    ];
    for (const noteRelPath of badRels) {
      const result = await openNoteInObsidian({ vaultRoot, noteRelPath, openExternal });
      expect(result.ok, noteRelPath).toBe(false);
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('rejects symlink note files and symlink directory segments (even pointing inside vault)', async () => {
    const insideDir = path.join(vaultRoot, 'inside-dir');
    fs.mkdirSync(insideDir);
    const realNote = path.join(insideDir, 'real.md');
    fs.writeFileSync(realNote, 'real');

    fs.symlinkSync(realNote, path.join(vaultRoot, 'notes/link.md'));
    fs.symlinkSync(insideDir, path.join(vaultRoot, 'notes/linked-dir'));

    const outsideDir = path.join(tmpRoot, 'outside-dir');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'escape.md'), 'escape');
    fs.symlinkSync(outsideDir, path.join(vaultRoot, 'notes/escape-dir'));

    const openExternal = vi.fn();
    for (const noteRelPath of [
      'notes/link.md',
      'notes/linked-dir/real.md',
      'notes/escape-dir/escape.md'
    ]) {
      const result = await openNoteInObsidian({ vaultRoot, noteRelPath, openExternal });
      expect(result.ok, noteRelPath).toBe(false);
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('rejects missing files and directories, and reports opener errors cleanly', async () => {
    fs.mkdirSync(path.join(vaultRoot, 'notes/folder.md'));
    const openExternal = vi.fn();
    expect(
      (await openNoteInObsidian({ vaultRoot, noteRelPath: 'notes/nope.md', openExternal })).ok
    ).toBe(false);
    expect(
      (await openNoteInObsidian({ vaultRoot, noteRelPath: 'notes/folder.md', openExternal })).ok
    ).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    fs.writeFileSync(path.join(vaultRoot, 'notes/ok.md'), 'ok');
    const throwingOpener = vi.fn(async () => {
      throw new Error('Obsidian not installed');
    });
    const failed = await openNoteInObsidian({
      vaultRoot,
      noteRelPath: 'notes/ok.md',
      openExternal: throwingOpener
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain('Obsidian not installed');
  });
});
