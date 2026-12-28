import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSilentTestGuard, isSilentTestMode } from '../../src/main/silentTestGuard';

const silentEnv = { STUDYDESK_E2E_SILENT: '1' };

function mockDesktop() {
  return {
    showItemInFolder: vi.fn(),
    revealWithOpen: vi.fn(async () => undefined),
    openPath: vi.fn(async () => 'synthetic error'),
    openExternal: vi.fn(async () => undefined),
    trashItem: vi.fn(async () => undefined),
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/tmp/chosen.pdf'] })),
    showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: true }))
  };
}

describe('silent desktop guard', () => {
  it('blocks all desktop effects and records intent in memory and in the optional log', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-silent-guard-'));
    const logPath = path.join(root, 'desktop.jsonl');
    try {
      const desktop = mockDesktop();
      const guard = createSilentTestGuard(desktop, {
        env: { ...silentEnv, STUDYDESK_E2E_DESKTOP_LOG: logPath }
      });

      expect(guard.showItemInFolder('/tmp/work.md')).toBeUndefined();
      await expect(guard.revealWithOpen('/tmp/note.md')).resolves.toBeUndefined();
      await expect(guard.openPath('/tmp/extension')).resolves.toBe('');
      await expect(
        guard.openExternal('https://example.test/?value=synthetic')
      ).resolves.toBeUndefined();
      await expect(guard.showOpenDialog({ title: 'Pick a video' })).resolves.toEqual({
        canceled: true,
        filePaths: []
      });
      await expect(guard.showMessageBox({ title: 'Confirm', cancelId: 1 })).resolves.toEqual({
        response: 1,
        checkboxChecked: false
      });
      await expect(guard.showMessageBox({})).resolves.toEqual({
        response: -1,
        checkboxChecked: false
      });

      for (const operation of Object.values(desktop)) expect(operation).not.toHaveBeenCalled();
      const intents = [
        { operation: 'showItemInFolder', target: '/tmp/work.md' },
        { operation: 'open -R', target: '/tmp/note.md' },
        { operation: 'openPath', target: '/tmp/extension' },
        { operation: 'openExternal' },
        { operation: 'showOpenDialog', title: 'Pick a video' },
        { operation: 'showMessageBox', title: 'Confirm' },
        { operation: 'showMessageBox' }
      ];
      expect(guard.getIntents()).toEqual(intents);
      expect(
        fs
          .readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      ).toEqual(intents);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes arguments and results through when silent mode is disabled', async () => {
    const desktop = mockDesktop();
    const env = { STUDYDESK_E2E: '1', STUDYDESK_E2E_SILENT: '0' };
    const guard = createSilentTestGuard(desktop, { env });
    const openOptions = { title: 'Pick a PDF' };
    const messageOptions = { message: 'Example' };
    expect(isSilentTestMode(silentEnv)).toBe(true);
    expect(isSilentTestMode(env)).toBe(false);

    guard.showItemInFolder('/tmp/work.md');
    await guard.revealWithOpen('/tmp/note.md');
    await expect(guard.openPath('/tmp/extension')).resolves.toBe('synthetic error');
    await guard.openExternal('https://example.test/');
    await expect(guard.showOpenDialog(openOptions)).resolves.toEqual({
      canceled: false,
      filePaths: ['/tmp/chosen.pdf']
    });
    await expect(guard.showMessageBox(messageOptions)).resolves.toEqual({
      response: 0,
      checkboxChecked: true
    });

    expect(desktop.showItemInFolder).toHaveBeenCalledWith('/tmp/work.md');
    expect(desktop.revealWithOpen).toHaveBeenCalledWith('/tmp/note.md');
    expect(desktop.openPath).toHaveBeenCalledWith('/tmp/extension');
    expect(desktop.openExternal).toHaveBeenCalledWith('https://example.test/');
    expect(desktop.showOpenDialog).toHaveBeenCalledWith(openOptions);
    expect(desktop.showMessageBox).toHaveBeenCalledWith(messageOptions);
    expect(guard.getIntents()).toEqual([]);
  });

  it('suppresses activation in silent mode even if a platform API throws', () => {
    const app = {
      setActivationPolicy: vi.fn(() => {
        throw new Error('not ready');
      }),
      dock: { hide: vi.fn() }
    };
    const silent = createSilentTestGuard(mockDesktop(), { env: silentEnv });
    const normal = createSilentTestGuard(mockDesktop(), { env: {} });

    expect(() => silent.suppressActivation(app)).not.toThrow();
    expect(() => silent.suppressActivation({})).not.toThrow();
    normal.suppressActivation(app);

    expect(app.setActivationPolicy).toHaveBeenCalledExactlyOnceWith('accessory');
    expect(app.dock.hide).toHaveBeenCalledTimes(1);
  });
});
