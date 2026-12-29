import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WindowManager,
  type BoundsRect,
  type ViewLike,
  type WindowLike
} from '../../src/core/windowManager';
import {
  loadSettings,
  saveSettingsWithResult,
  settingsPath,
  toSettingsSummary
} from '../../src/main/settingsStore';
import { pickSettingsExpectedBase } from '../../src/shared/settings';

function makeFakeView(): {
  view: ViewLike;
  bounds: () => BoundsRect | null;
  visible: () => boolean | null;
} {
  let lastBounds: BoundsRect | null = null;
  let lastVisible: boolean | null = null;
  return {
    view: {
      setBounds(next) {
        lastBounds = { ...next };
      },
      setVisible(next) {
        lastVisible = next;
      },
      getBounds() {
        return lastBounds ? { ...lastBounds } : { x: 0, y: 0, width: 0, height: 0 };
      },
      getVisible() {
        return lastVisible;
      }
    },
    bounds: () => (lastBounds ? { ...lastBounds } : null),
    visible: () => lastVisible
  };
}

describe('WindowManager native course visibility gates', () => {
  it('stays hidden until a real visible DOM slot is reported, and hidden survives layout/zoom', () => {
    const course = makeFakeView();
    const selector = makeFakeView();
    const manager = new WindowManager({
      window: {
        getContentBounds: () => ({ width: 1200, height: 800 }),
        isDestroyed: () => false
      } satisfies WindowLike,
      courseView: course.view,
      selectorView: selector.view,
      topbarHeight: 48,
      courseRatio: 0.56
    });

    expect(manager.isCourseVisible()).toBe(false);
    expect(course.visible()).toBe(false);

    manager.layout();
    manager.setUiZoomFactor(1.25);
    manager.setSelectionActive(true);
    expect(manager.isCourseVisible()).toBe(false);
    expect(course.visible()).toBe(false);
    expect(selector.visible()).toBe(false);

    manager.setCourseBounds({ x: 80, y: 100, width: 500, height: 300, visible: true });
    expect(manager.isCourseVisible()).toBe(true);
    expect(course.visible()).toBe(true);
    expect(selector.visible()).toBe(true);
    expect(manager.getCourseBounds()).toEqual({ x: 100, y: 125, width: 625, height: 375 });

    manager.setCourseBounds({ x: 80, y: 100, width: 500, height: 300, visible: false });
    expect(manager.isCourseVisible()).toBe(false);
    expect(course.visible()).toBe(false);
    expect(selector.visible()).toBe(false);

    manager.layout();
    manager.setSelectionActive(true);
    expect(manager.isCourseVisible()).toBe(false);
    expect(selector.visible()).toBe(false);

    manager.setCourseBounds({ x: 40, y: 90, width: 600, height: 320, visible: true });
    expect(manager.isCourseVisible()).toBe(true);
    expect(manager.getCourseBounds()).toEqual({ x: 50, y: 113, width: 750, height: 400 });
  });
});

describe('settings field-level merge, expectedBase conflicts and summary fields', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-kimi-settings-unit-'));
    vi.stubEnv('STUDYDESK_CONFIG_DIR', path.join(tmpRoot, 'config'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('exposes autoFinalizeOnLessonSwitch in SettingsSummary', () => {
    const loaded = loadSettings(path.join(tmpRoot, 'u1'));
    loaded.distill.autoFinalizeOnLessonSwitch = false;
    expect(toSettingsSummary(loaded, 0).autoFinalizeOnLessonSwitch).toBe(false);
  });

  it('keeps other-window defaultIntervalSeconds when saving an unrelated field (56s not reset to 10s)', () => {
    const userDataDir = path.join(tmpRoot, 'u2');
    const firstWindowBase = loadSettings(userDataDir);
    expect(firstWindowBase.distill.defaultIntervalSeconds).toBe(10);

    const shortcutSave = saveSettingsWithResult(userDataDir, {
      expectedBase: pickSettingsExpectedBase(firstWindowBase),
      distill: { defaultIntervalSeconds: 56 }
    });
    expect(shortcutSave.ok).toBe(true);
    expect(shortcutSave.persisted).toBe(true);
    expect(shortcutSave.settings?.distill.defaultIntervalSeconds).toBe(56);

    const settingsPageSave = saveSettingsWithResult(userDataDir, {
      expectedBase: pickSettingsExpectedBase(firstWindowBase),
      distill: { defaultSensitivity: 'high' },
      llm: { enabled: true, model: 'mock-model' }
    });
    expect(settingsPageSave.ok).toBe(true);
    expect(settingsPageSave.settings?.distill.defaultIntervalSeconds).toBe(56);
    expect(settingsPageSave.settings?.distill.defaultSensitivity).toBe('high');
    expect(settingsPath(userDataDir)).toContain('config.yaml');
    expect(loadSettings(userDataDir).distill.defaultIntervalSeconds).toBe(56);
  });

  it('merges cross-field concurrent writes but rejects same-field conflict without writing disk', () => {
    const userDataDir = path.join(tmpRoot, 'u3');
    const base = loadSettings(userDataDir);
    saveSettingsWithResult(userDataDir, { distill: { defaultIntervalSeconds: 30 } });

    const afterOtherWindow = loadSettings(userDataDir);
    const conflict = saveSettingsWithResult(userDataDir, {
      expectedBase: pickSettingsExpectedBase(base),
      distill: { defaultIntervalSeconds: 56 }
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.persisted).toBe(false);
    expect(conflict.conflicts?.some((item) => item.path === 'distill.defaultIntervalSeconds')).toBe(
      true
    );
    expect(loadSettings(userDataDir).distill.defaultIntervalSeconds).toBe(30);

    const nonConflict = saveSettingsWithResult(userDataDir, {
      expectedBase: pickSettingsExpectedBase(afterOtherWindow),
      distill: { defaultSensitivity: 'low' }
    });
    expect(nonConflict.ok).toBe(true);
    expect(loadSettings(userDataDir).distill).toMatchObject({
      defaultIntervalSeconds: 30,
      defaultSensitivity: 'low'
    });
  });
});
