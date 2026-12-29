import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotesVault } from '../../src/entities/notes/notesVault';
import { resolveEffectiveVaultDir } from '../../src/entities/vault/resolveVaultPath';
import {
  loadSettings,
  saveSettingsWithResult,
  toPublicSettings
} from '../../src/main/settingsStore';
import {
  VaultDirectoryActions,
  pickVaultDirectory
} from '../../src/renderer/src/modules/VaultDirectoryActions';
import type { ReactElement } from 'react';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function homeDir(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-dir-test-'));
  homes.push(home);
  return home;
}

describe('vault directory settings', () => {
  it('uses environment, saved configuration, legacy directory, then new default in order', () => {
    const home = homeDir();
    const legacy = path.join(home, 'StudyDeskVault');
    fs.mkdirSync(path.join(legacy, '.obsidian'), { recursive: true });
    const args = { homeDir: home, configuredVaultDir: '~/chosen', envVault: '~/environment' };
    expect(resolveEffectiveVaultDir(args)).toBe(path.join(home, 'environment'));
    expect(resolveEffectiveVaultDir({ ...args, envVault: ' ' })).toBe(path.join(home, 'chosen'));
    expect(resolveEffectiveVaultDir({ homeDir: home })).toBe(legacy);
    new NotesVault(resolveEffectiveVaultDir({ homeDir: home })).init();
    expect(fs.existsSync(path.join(home, 'StudyDeskNotes'))).toBe(false);
    fs.rmSync(legacy, { recursive: true });
    expect(resolveEffectiveVaultDir({ homeDir: home })).toBe(path.join(home, 'StudyDeskNotes'));
  });
  it('persists a selected path and retains it across later settings changes', () => {
    const home = homeDir();
    const options = { env: { STUDYDESK_CONFIG_DIR: path.join(home, '.studydesk') }, homeDir: home };
    const target = path.join(home, 'my # vault');
    expect(saveSettingsWithResult(home, { vaultDir: target }, options).ok).toBe(true);
    expect(loadSettings(home, options).vaultDir).toBe(target);
    expect(saveSettingsWithResult(home, { appearance: { brandLogo: 'cat' } }, options).ok).toBe(
      true
    );
    const loaded = loadSettings(home, options);
    expect(loaded.vaultDir).toBe(target);
    const current = path.join(home, 'old');
    expect(toPublicSettings(loaded, current).pendingVaultDir).toBe(target);
    expect(toPublicSettings(loaded, target).pendingVaultDir).toBeNull();
  });
  it('wires selection and restart buttons and handles cancellation and errors', async () => {
    const pick = vi.fn();
    const restart = vi.fn();
    const reveal = vi.fn();
    const tree = VaultDirectoryActions({
      pending: '/new',
      revealLabel: '在 Finder 打开',
      onReveal: reveal,
      onPick: pick,
      onRestart: restart,
      disabled: false
    });
    const children = tree.props.children as [ReactElement, ReactElement];
    expect(children[0].props.className).toBe('settings-inline-actions');
    const [revealButton, pickButton] = children[0].props.children as [ReactElement, ReactElement];
    const statusChildren = children[1].props.children as [ReactElement, ReactElement];
    expect(revealButton.props.className).toBe(pickButton.props.className);
    statusChildren[1].props.onClick();
    revealButton.props.onClick();
    pickButton.props.onClick();
    expect(restart).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledOnce();
    expect(pick).toHaveBeenCalledOnce();
    const selected = vi.fn();
    const error = vi.fn();
    await pickVaultDirectory(async () => ({ ok: true, vaultDir: '/new' }), selected, error);
    await pickVaultDirectory(async () => ({ ok: false, canceled: true }), selected, error);
    expect(selected).toHaveBeenCalledExactlyOnceWith('/new');
    expect(error).not.toHaveBeenCalled();
    await pickVaultDirectory(async () => ({ ok: false, error: 'failed' }), selected, error);
    expect(error).toHaveBeenCalledWith('failed');
  });
});
