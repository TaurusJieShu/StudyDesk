import { describe, expect, it } from 'vitest';
import {
  isPathInsideRoot,
  sanitizeWindowsSegment,
  withWindowsRetrySync
} from '../../src/shared/winPathCompat';
import { enrichGuiPath, windowsExecutableCandidates } from '../../src/main/pathEnv';
import { findOnPath } from '../../src/main/transcriber';
import { NotesVault } from '../../src/entities/notes/notesVault';
import path from 'node:path';
import { buildObsidianOpenFileUri } from '../../src/entities/notes/obsidianUri';
import { buildIcoBuffer } from '../../scripts/build-win-icon.mjs';
import { isPackagedAppRoot } from '../../scripts/mcp.mjs';
import fs from 'node:fs';

describe('Windows compatibility', () => {
  it('protects device names and respects byte limits', () => {
    for (const name of ['CON', 'NUL.md', 'COM1', 'LPT9'])
      expect(sanitizeWindowsSegment(name)).not.toMatch(/^(con|nul|com1|lpt9)(?:\.|$)/i);
    expect(Buffer.byteLength(sanitizeWindowsSegment('中'.repeat(200), 40))).toBeLessThanOrEqual(40);
  });
  it('fits long Windows note paths with a stable hash and fails when the directory is too long', () => {
    const vault = new NotesVault(`/${'a'.repeat(145)}`);
    const first = vault.noteRelPath(
      'subject',
      'course',
      'long-😀-lesson'.repeat(4),
      'review',
      1,
      'win32'
    );
    const second = vault.noteRelPath(
      'subject',
      'course',
      'long-😀-lesson'.repeat(4),
      'review',
      2,
      'win32'
    );
    expect(path.win32.join(vault.root, first).length).toBeLessThanOrEqual(220);
    expect(first).toMatch(/-[0-9a-f]{8}\.md$/);
    expect(first).not.toEqual(second);
    expect(
      vault.noteRelPath('subject', 'course', 'long-😀-lesson'.repeat(4), 'review', 1, 'win32')
    ).toBe(first);
    expect(() =>
      new NotesVault(`/${'a'.repeat(210)}`).noteRelPath(
        'subject',
        'course',
        'lesson',
        'review',
        1,
        'win32'
      )
    ).toThrow(/路径过长/);
    expect(vault.noteRelPath('subject', 'course', 'short', 'other', 1, 'darwin')).toBe(
      'notes/subject/course/short.md'
    );
  });
  it('normalizes drive, extended and UNC paths without permitting escapes', () => {
    expect(isPathInsideRoot('C:\\Vault', '\\\\?\\c:\\VAULT\\a.md', 'win32')).toBe(true);
    expect(
      isPathInsideRoot('\\\\server\\share\\vault', '\\\\?\\UNC\\SERVER\\SHARE\\vault\\x', 'win32')
    ).toBe(true);
    expect(isPathInsideRoot('C:\\Vault', 'c:\\vault-other\\x', 'win32')).toBe(false);
    expect(isPathInsideRoot('C:\\Vault', 'c:\\vault\\..\\x', 'win32')).toBe(false);
  });
  it('retries only transient Windows errors', () => {
    let attempts = 0;
    expect(
      withWindowsRetrySync(
        () => {
          if (++attempts < 3) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
          return 7;
        },
        { platform: 'win32', delayMs: 0 }
      )
    ).toBe(7);
    expect(attempts).toBe(3);
    expect(() =>
      withWindowsRetrySync(
        () => {
          throw Object.assign(new Error('no'), { code: 'ENOENT' });
        },
        { platform: 'win32', delayMs: 0 }
      )
    ).toThrow('no');
  });
  it('recognizes Windows executables and packaged roots', () => {
    expect(windowsExecutableCandidates('whisper-cli', '.EXE;.CMD')).toContain('whisper-cli.exe');
    expect(
      findOnPath(
        'whisper-cli',
        { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' },
        { platform: 'win32', exists: (candidate) => candidate === 'C:\\bin\\whisper-cli.exe' }
      )
    ).toBe('C:\\bin\\whisper-cli.exe');
    expect(isPackagedAppRoot('C:\\Program Files\\StudyDesk\\resources\\app.asar.unpacked')).toBe(
      true
    );
    const env = { PATH: 'C:\\existing', USERPROFILE: 'C:\\Users\\test' };
    expect(
      enrichGuiPath(env, {
        platform: 'win32',
        resourcesDir: 'C:\\app\\resources',
        exists: (p) => p === 'C:\\app\\resources\\bin'
      })
    ).toBe('C:\\app\\resources\\bin;C:\\existing');
  });
  it('encodes Windows Obsidian paths and builds ICO entries', () => {
    expect(buildObsidianOpenFileUri('C:\\Vault\\note.md', 'win32')).toEqual({
      ok: true,
      uri: 'obsidian://open?path=C%3A%5CVault%5Cnote.md'
    });
    expect(buildObsidianOpenFileUri('C:\\Vault\\..\\x', 'win32').ok).toBe(false);
    const png = fs.readFileSync('extension/icons/icon16.png');
    const ico = buildIcoBuffer([png]);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(1);
    expect(ico.readUInt32LE(18)).toBe(22);
  });
});
