import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isInsideStorePath, StudyStore } from '../../src/entities/store/studyStore';
import { createLocalOcrProvider } from '../../src/entities/vpm/localOcr';
import { desktopShortcutLabels, noteShortcutLabels } from '../../src/shared/shortcutLabels';

describe('Windows compatibility', () => {
  it('compares Windows paths by components, case and extended prefix', () => {
    expect(isInsideStorePath('C:\\Store', '\\\\?\\c:\\STORE\\assets\\a.png', 'win32')).toBe(true);
    expect(isInsideStorePath('C:\\Store', 'c:\\store-other\\a.png', 'win32')).toBe(false);
    expect(isInsideStorePath('C:\\Store', 'c:\\store\\..\\escape', 'win32')).toBe(false);
    expect(isInsideStorePath('C:\\Store', 'D:\\store\\a', 'win32')).toBe(false);
    expect(
      isInsideStorePath('\\\\server\\share\\store', '\\\\?\\UNC\\server\\share\\store\\a', 'win32')
    ).toBe(true);
  });

  it('rejects symlink escapes and retries transient Windows rename locks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-win-store-'));
    const store = new StudyStore(path.join(root, 'store'), { platform: 'win32' });
    try {
      store.init();
      fs.symlinkSync(root, path.join(store.root, 'assets', 'escape'));
      expect(() => store.resolveAsset('assets/escape/outside')).toThrow();
      expect(() => store.resolveAsset('../outside')).toThrow();
      const original = fs.renameSync;
      const rename = vi.spyOn(fs, 'renameSync');
      let count = 0;
      rename.mockImplementation((...args) => {
        if (count++ < 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return original(...args);
      });
      store.writeAudio('2026-12-24', 'test', Buffer.from('audio'));
      expect(count).toBe(3);
      rename.mockRestore();
    } finally {
      vi.restoreAllMocks();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not discover the macOS OCR helper outside macOS', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-win-ocr-'));
    try {
      fs.mkdirSync(path.join(root, 'resources'));
      fs.writeFileSync(path.join(root, 'resources', 'ocr-macos'), '', { mode: 0o755 });
      for (const platform of ['win32', 'linux'] as const) {
        const provider = createLocalOcrProvider({ platform, appRoot: root, env: {} });
        expect(provider.status()).toMatchObject({
          configured: false,
          reason:
            platform === 'win32'
              ? 'Windows 首版暂未内置本机 OCR，可通过 STUDYDESK_OCR_BIN 配置外部 OCR 工具，或交由 Agent 直接看图核证'
              : 'Linux 暂未内置本机 OCR，可通过 STUDYDESK_OCR_BIN 配置 tesseract 等外部 OCR 工具，或交由 Agent 直接看图核证'
        });
        expect(await provider.recognizeFile('missing')).toMatchObject({ configured: false });
      }
      const exe = path.join(root, 'external.exe');
      const cmd = path.join(root, 'external.cmd');
      fs.writeFileSync(exe, '');
      fs.writeFileSync(cmd, '');
      for (const binary of [exe, cmd])
        expect(
          createLocalOcrProvider({ platform: 'win32', env: { STUDYDESK_OCR_BIN: binary } }).status()
            .configured
        ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses platform-neutral help and Windows/Linux shortcut labels', () => {
    for (const platform of ['win32', 'linux']) {
      const labels = desktopShortcutLabels(platform);
      expect(JSON.stringify(labels)).not.toContain('⌘');
      expect(JSON.stringify(noteShortcutLabels({ platform }))).not.toContain('⌘');
      expect(labels).toMatchObject({
        search: 'Ctrl+K',
        toggleSidebar: 'Ctrl+B',
        settings: 'Ctrl+,',
        zoomIn: 'Ctrl+=',
        zoomOut: 'Ctrl+-',
        resetZoom: 'Ctrl+0',
        toggleSplit: 'Ctrl+Shift+L'
      });
      expect(noteShortcutLabels({ platform })).toMatchObject({
        insertTimestamp: 'Ctrl+Shift+T',
        save: 'Ctrl+S'
      });
    }
    const help = fs.readFileSync('src/renderer/src/ui/ShortcutHelpModal.tsx', 'utf8');
    expect(help).toContain("keys: ['[', ']'], label: '切换文档左栏 / 右栏'");
  });

  it('ships a Windows guide without personal paths', () => {
    const guide = fs.readFileSync('docs/Windows安装与使用指南.md', 'utf8');
    expect(guide).toContain('SmartScreen');
    expect(guide).toContain('ELECTRON_RUN_AS_NODE');
    expect(guide).toContain('whisper-cli.exe');
    expect(guide).toContain('GPLv3');
    expect(guide).not.toMatch(/\/Users\/|C:\\\\Users\\\\[^%]/i);
  });
});
