import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadSettings,
  saveSettings,
  saveSettingsWithResult,
  toPublicSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';
import { pickSettingsExpectedBase } from '../../src/shared/settings';
import { mergeSettingsFields } from '../../src/shared/settingsMerge';
import {
  applyShortcutOverride,
  resolveEffectiveShortcuts
} from '../../src/shared/shortcutRegistry';

let tmpRoot: string;
let userDataDir: string;
let configDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-shortcut-persist-'));
  userDataDir = path.join(tmpRoot, 'user-data');
  configDir = path.join(tmpRoot, 'config');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  vi.stubEnv('STUDYDESK_CONFIG_DIR', configDir);
  delete process.env.STUDYDESK_CONFIG_PATH;
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('config.yaml shortcut overrides persistence', () => {
  it('persists custom binding, null (explicit unassign), default pruning and full reset', () => {
    // 1. Custom binding + explicit clear (null):
    const overrides = applyShortcutOverride(
      { 'notes.saveNote': null },
      'workbench.toggleBackgroundDistill',
      'Alt+Shift+D'
    );
    const saved = saveSettings(userDataDir, { shortcuts: overrides });
    expect(saved.shortcuts).toEqual({
      'notes.saveNote': null,
      'workbench.toggleBackgroundDistill': 'Alt+Shift+D'
    });

    const configFile = path.join(configDir, 'config.yaml');
    const rawYaml = fs.readFileSync(configFile, 'utf8');
    expect(rawYaml).toContain('shortcuts:');
    expect(rawYaml).toContain('"notes.saveNote": null');
    expect(rawYaml).toContain('"workbench.toggleBackgroundDistill": Alt+Shift+D');

    // 2. Reload from disk keeps custom & null and fills defaults elsewhere:
    const reloaded = loadSettings(userDataDir);
    const effective = resolveEffectiveShortcuts(reloaded.shortcuts);
    expect(effective['notes.saveNote']).toBeNull();
    expect(effective['workbench.toggleBackgroundDistill']).toBe('Alt+Shift+D');
    expect(effective['global.commandPalette']).toBe('Mod+K');

    // Public API & summary expose overrides without API keys leaking:
    const pub = toPublicSettings(reloaded, path.join(tmpRoot, 'vault'), { userDataDir });
    expect(pub.shortcuts).toEqual(reloaded.shortcuts);
    expect(toSettingsSummary(reloaded, 0).shortcuts).toEqual(reloaded.shortcuts);

    // 3. Restore single command to default -> entry pruned from overrides:
    const pruned = applyShortcutOverride(reloaded.shortcuts, 'notes.saveNote', 'Mod+S');
    expect(pruned).toEqual({ 'workbench.toggleBackgroundDistill': 'Alt+Shift+D' });
    const saved2 = saveSettings(userDataDir, { shortcuts: pruned });
    expect(saved2.shortcuts).toEqual({ 'workbench.toggleBackgroundDistill': 'Alt+Shift+D' });

    // 4. Reset all -> empty map removed from YAML completely:
    saveSettings(userDataDir, { shortcuts: {} });
    const afterResetYaml = fs.readFileSync(configFile, 'utf8');
    expect(afterResetYaml).not.toContain('shortcuts:');
    const afterReset = loadSettings(userDataDir);
    expect(afterReset.shortcuts).toEqual({});
    expect(resolveEffectiveShortcuts(afterReset.shortcuts)['workbench.toggleBackgroundDistill']).toBe('Mod+Shift+D');
    expect(resolveEffectiveShortcuts(afterReset.shortcuts)['notes.saveNote']).toBe('Mod+S');
  });

  it('ignores unrelated settings patches and filters unknown/invalid shortcut entries', () => {
    saveSettings(userDataDir, {
      shortcuts: { 'workbench.toggleBackgroundDistill': 'Mod+Alt+D' }
    });
    // Updating appearance preserves shortcuts:
    const afterLogo = saveSettings(userDataDir, { appearance: { brandLogo: 'owl' } });
    expect(afterLogo.appearance.brandLogo).toBe('owl');
    expect(afterLogo.shortcuts).toEqual({ 'workbench.toggleBackgroundDistill': 'Mod+Alt+D' });

    // Hand-edited YAML with garbage entries gets sanitized:
    fs.writeFileSync(
      path.join(configDir, 'config.yaml'),
      [
        'shortcuts:',
        '  "bogusId": "Mod+B"',
        '  "notes.newNote": 999',
        '  "global.openSettings": "Mod+,"',
        '  "notes.openInObsidian": "Mod+O"',
        'appearance:',
        '  brandLogo: owl',
        ''
      ].join('\n')
    );
    const cleaned = loadSettings(userDataDir);
    expect(cleaned.shortcuts).toEqual({ 'notes.openInObsidian': 'Mod+O' });
  });

  it('detects concurrent shortcut edits via expectedBase and merges independent edits via mergeSettingsFields', () => {
    saveSettings(userDataDir, { shortcuts: { 'notes.saveNote': null } });
    const basePublic = toPublicSettings(loadSettings(userDataDir), '/vault', { userDataDir });
    const expectedBase = pickSettingsExpectedBase(loadSettings(userDataDir));

    // External write changes shortcuts:
    saveSettings(userDataDir, { shortcuts: { 'notes.saveNote': null, 'notes.newNote': 'Mod+Alt+N' } });

    // Our stale patch touches shortcuts -> conflict reported, nothing overwritten:
    const stalePatch = {
      shortcuts: { 'notes.saveNote': 'Mod+Shift+S' },
      expectedBase: { shortcuts: expectedBase.shortcuts }
    };
    const res = saveSettingsWithResult(userDataDir, stalePatch);
    expect(res.ok).toBe(false);
    expect(res.persisted).toBe(false);
    expect(res.conflicts?.map((c) => c.path)).toContain('shortcuts');
    expect(loadSettings(userDataDir).shortcuts).toEqual({
      'notes.saveNote': null,
      'notes.newNote': 'Mod+Alt+N'
    });

    // Independent non-shortcut edits merge cleanly through mergeSettingsFields:
    const base = { brandLogo: 'fox', shortcuts: {} };
    const draft = { brandLogo: 'bear', shortcuts: {} };
    const fresh = { brandLogo: 'fox', shortcuts: { 'notes.newNote': 'Mod+O' } };
    const merged = mergeSettingsFields(draft, base, fresh);
    expect(merged.conflicts).toEqual([]);
    expect(merged.nextLocal).toEqual({ brandLogo: 'bear', shortcuts: { 'notes.newNote': 'Mod+O' } });
    expect(merged.patch).toEqual({ brandLogo: 'bear' });
    expect(basePublic.shortcuts).toEqual({ 'notes.saveNote': null });
  });
});
