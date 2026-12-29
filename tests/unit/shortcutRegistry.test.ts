import { describe, expect, it } from 'vitest';
import {
  BACKGROUND_DISTILL_COMMAND_ID,
  SHORTCUT_COMMANDS,
  SHORTCUT_SCOPES,
  applyShortcutOverride,
  buildShortcutRows,
  countShortcutStatuses,
  filterShortcutRows,
  findShortcutConflicts,
  formatShortcutKeycaps,
  formatShortcutLabel,
  isShortcutModified,
  matchesShortcutEvent,
  normalizeShortcut,
  resolveEffectiveShortcuts,
  sanitizeShortcutOverrides,
  shortcutFromKeyEvent,
  toElectronAccelerator
} from '../../src/shared/shortcutRegistry';

describe('shortcutRegistry — defaults, scopes and cross-platform keycaps', () => {
  it('covers all four scopes and includes required commands', () => {
    expect(SHORTCUT_SCOPES.map((s) => s.id)).toEqual([
      'global',
      'workbench',
      'notes',
      'practice'
    ]);
    for (const scope of SHORTCUT_SCOPES) {
      const inScope = SHORTCUT_COMMANDS.filter((c) => c.scope === scope.id);
      expect(inScope.length, scope.id).toBeGreaterThanOrEqual(5);
    }

    const defaults = resolveEffectiveShortcuts();
    expect(defaults['global.commandPalette']).toBe('Mod+K');
    expect(defaults['global.openSettings']).toBe('Mod+,');
    expect(defaults['global.toggleSidebar']).toBe('Mod+B');
    expect(defaults['global.shortcutHelp']).toBe('Mod+/');
    expect(defaults['workbench.toggleBackgroundDistill']).toBe('Mod+Shift+D');
    expect(defaults['workbench.toggleSplitOrientation']).toBe('Mod+Shift+L');
    expect(defaults['workbench.toggleOutputMute']).toBe('Mod+Shift+M');
    expect(defaults['workbench.courseZoomIn']).toBe('Mod+Alt+=');
    expect(defaults['notes.saveNote']).toBe('Mod+S');
    expect(defaults['notes.insertTimestamp']).toBe('Mod+Shift+T');
    expect(defaults['notes.newNote']).toBe('Mod+N');
    expect(defaults['practice.resolveIssue']).toBe('Mod+Enter');
  });

  it('has zero default conflicts within each scope and 3+ practical unassigned commands', () => {
    const effective = resolveEffectiveShortcuts();
    expect(findShortcutConflicts(effective)).toEqual({});

    // Also verify no duplicate default bindings globally except intentional cross-scope? Check globally too:
    const seenGlobal = new Map<string, string[]>();
    for (const command of SHORTCUT_COMMANDS) {
      const binding = command.defaultShortcut;
      if (!binding) continue;
      expect(binding).toBe(normalizeShortcut(binding));
      const list = seenGlobal.get(binding) ?? [];
      list.push(`${command.scope}:${command.id}`);
      seenGlobal.set(binding, list);
    }
    for (const [binding, owners] of seenGlobal) {
      expect(owners, `global duplicate for ${binding}`).toHaveLength(1);
    }

    const unassigned = buildShortcutRows().filter((row) => row.unassigned);
    expect(unassigned.length).toBeGreaterThanOrEqual(3);
    expect(unassigned.length).toBeLessThanOrEqual(5);
    const unassignedIds = unassigned.map((row) => row.command.id);
    expect(unassignedIds).toContain('workbench.detachCurrentModule');
    expect(unassignedIds).toContain('notes.openInObsidian');
    expect(unassignedIds).toContain('practice.newPaper');
  });

  it('formats Mac and Windows keycaps with correct modifier glyphs and labels', () => {
    expect(formatShortcutKeycaps('Mod+Shift+D', 'darwin')).toEqual(['⌘', '⇧', 'D']);
    expect(formatShortcutKeycaps('Mod+Shift+D', 'win32')).toEqual(['Ctrl', 'Shift', 'D']);
    expect(formatShortcutLabel('Mod+Shift+D', 'darwin')).toBe('⌘⇧D');
    expect(formatShortcutLabel('Mod+Shift+D', 'win32')).toBe('Ctrl+Shift+D');
    expect(formatShortcutKeycaps('Mod+Alt+=', 'darwin')).toEqual(['⌘', '⌥', '=']);
    expect(formatShortcutKeycaps('Mod+Alt+=', 'win32')).toEqual(['Ctrl', 'Alt', '=']);
    expect(formatShortcutKeycaps('Mod+Enter', 'darwin')).toEqual(['⌘', '↵']);
    expect(formatShortcutKeycaps('Mod+Enter', 'win32')).toEqual(['Ctrl', 'Enter']);
    expect(formatShortcutKeycaps(null, 'darwin')).toEqual(['未分配']);
    expect(formatShortcutKeycaps('Mod+N', 'darwin')).toEqual(['⌘', 'N']);
    expect(formatShortcutKeycaps('Mod+N', 'win32')).toEqual(['Ctrl', 'N']);
  });

  it('normalizes raw strings, glyph labels, plus key, and converts to Electron accelerators', () => {
    expect(normalizeShortcut('⌘⇧D')).toBe('Mod+Shift+D');
    expect(normalizeShortcut('ctrl+shift+d')).toBe('Ctrl+Shift+D');
    expect(normalizeShortcut('cmd+shift+d')).toBe('Meta+Shift+D');
    expect(normalizeShortcut('mod++')).toBe('Mod+=');
    expect(normalizeShortcut('CommandOrControl+,')).toBe('Mod+,');
    expect(normalizeShortcut('Mod+Escape')).toBe('Mod+Escape');
    expect(normalizeShortcut('Escape')).toBeNull();
    expect(normalizeShortcut('')).toBeNull();
    expect(normalizeShortcut('Mod+Shift+')).toBeNull();

    expect(toElectronAccelerator('Mod+Shift+D')).toBe('CommandOrControl+Shift+D');
    expect(toElectronAccelerator('Mod+Alt+=')).toBe('CommandOrControl+Alt+=');
    expect(toElectronAccelerator(null)).toBeUndefined();

    const macCombo = formatShortcutKeycaps('Mod+Shift+D', 'darwin').join('');
    expect(matchesShortcutEvent({ key: 'D', metaKey: true, shiftKey: true }, macCombo, 'darwin')).toBe(true);
  });

  it('matches strict platform modifier + physical code fallback for Alt combinations', () => {
    const altD = { key: '∂', code: 'KeyD', altKey: true, metaKey: true };
    expect(matchesShortcutEvent(altD, 'Mod+Alt+D', 'darwin')).toBe(true);
    expect(matchesShortcutEvent({ key: 'd', ctrlKey: true }, 'Mod+D', 'darwin')).toBe(false);
    expect(matchesShortcutEvent({ key: 'd', ctrlKey: true }, 'Mod+D', 'win32')).toBe(true);
    expect(matchesShortcutEvent({ key: '+', code: 'Equal', metaKey: true, shiftKey: true }, 'Mod+=', 'darwin')).toBe(true);
  });

  it('records modifier combinations from keyboard events and rejects bare letter presses', () => {
    expect(
      shortcutFromKeyEvent({ key: 'k', metaKey: true, shiftKey: false })
    ).toBe('Mod+K');
    expect(
      shortcutFromKeyEvent({ key: '+', code: 'Equal', ctrlKey: true, shiftKey: true })
    ).toBe('Mod+Shift+=');
    expect(shortcutFromKeyEvent({ key: 'a' })).toBeNull();
    expect(shortcutFromKeyEvent({ key: 'Meta', metaKey: true })).toBeNull();
  });

  it('applies overrides, prunes defaults, and computes self-consistent four-status counts', () => {
    const initial = buildShortcutRows();
    const counts = countShortcutStatuses(initial);
    expect(counts.all).toBe(SHORTCUT_COMMANDS.length);
    expect(counts.modified).toBe(0);
    expect(counts.conflict).toBe(0);
    expect(counts.unassigned).toBe(initial.filter((r) => r.unassigned).length);

    let overrides = applyShortcutOverride(undefined, 'workbench.toggleBackgroundDistill', 'Mod+Shift+G');
    overrides = applyShortcutOverride(overrides, 'global.openSettings', 'Mod+Shift+G'); // same scope conflict? No, different scopes!
    overrides = applyShortcutOverride(overrides, 'notes.insertTimestamp', 'Mod+K'); // conflicts with global? Different scope -> NO conflict, let's test same scope below!
    expect(isShortcutModified('workbench.toggleBackgroundDistill', overrides)).toBe(true);
    // Setting a value back to its default removes the override entry:
    overrides = applyShortcutOverride(overrides, 'notes.insertTimestamp', 'Mod+Shift+T');
    expect('notes.insertTimestamp' in overrides).toBe(false);
    expect(isShortcutModified('notes.insertTimestamp', overrides)).toBe(false);
    expect(overrides).not.toHaveProperty('notes.insertTimestamp');

    // Same-scope conflicts:
    overrides = applyShortcutOverride(overrides, 'workbench.toggleSplitOrientation', 'Mod+Shift+G');
    // Clearing save note:
    overrides = applyShortcutOverride(overrides, 'notes.saveNote', null);
    expect(resolveEffectiveShortcuts(overrides)['notes.saveNote']).toBeNull();
    expect(overrides['notes.saveNote']).toBeNull();

    const rows = buildShortcutRows(overrides);
    const c = countShortcutStatuses(rows);
    expect(c.modified).toBe(4); // distill, settings, split, saveNote
    expect(c.conflict).toBe(2); // distill + split in workbench scope only (settings is global scope!)
    expect(c.unassigned).toBe(initial.filter((r) => r.unassigned).length + 1);

    const conflictRows = filterShortcutRows(rows, 'conflict', '');
    expect(conflictRows.map((r) => r.command.id).sort()).toEqual(
      ['workbench.toggleBackgroundDistill', 'workbench.toggleSplitOrientation'].sort()
    );
    expect(filterShortcutRows(rows, 'modified', '')).toHaveLength(c.modified);
    expect(filterShortcutRows(rows, 'unassigned', '')).toHaveLength(c.unassigned);
    expect(filterShortcutRows(rows, 'all', '')).toHaveLength(c.all);
    // Search by keycap or Chinese text:
    expect(filterShortcutRows(rows, 'all', '后台蒸馏', 'darwin').length).toBeGreaterThanOrEqual(1);
    expect(filterShortcutRows(rows, 'all', '⌘⇧G', 'darwin').map((r) => r.command.id)).toContain(
      BACKGROUND_DISTILL_COMMAND_ID
    );
    expect(filterShortcutRows(rows, 'all', 'Ctrl+Shift+G', 'win32')).toHaveLength(3); // cross-scope shared combo is not a conflict
  });

  it('sanitizes invalid persisted shortcut entries and keeps only real non-default overrides', () => {
    const raw = {
      'workbench.toggleBackgroundDistill': 'ctrl+alt+p',
      'notes.saveNote': null,
      'notes.newNote': 'Mod+N', // equals default -> dropped
      unknownCommand: 'Mod+Q',
      'global.openSettings': 12345,
      'global.commandPalette': 'Escape', // invalid bare Escape
      'notes.openInObsidian': 'Mod+O',
      'practice.selectOption': 'Mod+Q' // readOnly cannot be overridden
    };
    const clean = sanitizeShortcutOverrides(raw);
    expect(clean).toEqual({
      'workbench.toggleBackgroundDistill': 'Ctrl+Alt+P',
      'notes.saveNote': null,
      'notes.openInObsidian': 'Mod+O'
    });
    expect(resolveEffectiveShortcuts(clean)['practice.selectOption']).toBeNull();
  });
});
