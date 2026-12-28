import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeAutoCaptureStartInput } from '../../src/shared/distillPolicy';
import {
  getSettingsDiagnostics,
  loadSettings,
  saveSettings,
  saveSettingsWithResult,
  toPublicSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempUserData(): {
  root: string;
  userDataDir: string;
  options: { env: Record<string, string>; homeDir: string };
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-settings-rollback-'));
  const userDataDir = path.join(root, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  const options = { env: {}, homeDir: root };
  cleanups.push(() => {
    fs.chmodSync(userDataDir, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, userDataDir, options };
}

describe('settings P2: failed persistence rolls back to persisted settings everywhere', () => {
  it('returns persisted settings on write failure so IPC state, summary, and next capture defaults match', () => {
    const { userDataDir, options } = tempUserData();
    const first = saveSettingsWithResult(
      userDataDir,
      {
        distill: {
          defaultIntervalSeconds: 56,
          defaultDetectionMode: 'interval',
          defaultSensitivity: 'high',
          captureAudio: true
        }
      },
      options
    );
    expect(first.ok).toBe(true);
    expect(first.persisted).toBe(true);
    const diskBefore = fs.readFileSync(path.join(userDataDir, 'config.yaml'));

    fs.chmodSync(userDataDir, 0o500);
    const failed = saveSettingsWithResult(
      userDataDir,
      {
        distill: {
          defaultIntervalSeconds: 33,
          defaultDetectionMode: 'scene',
          defaultSensitivity: 'low',
          captureAudio: false
        }
      },
      options
    );
    fs.chmodSync(userDataDir, 0o700);

    expect(failed.ok).toBe(false);
    expect(failed.persisted).toBe(false);
    expect(failed.error).toContain('写入配置失败');
    expect(failed.settings.distill).toEqual(first.settings.distill);
    expect(failed.settings).toEqual(loadSettings(userDataDir, options));
    expect(fs.readFileSync(path.join(userDataDir, 'config.yaml'))).toEqual(diskBefore);
    expect(getSettingsDiagnostics(userDataDir, options).persistError).toBeTruthy();

    const publicState = toPublicSettings(failed.settings, '/vault', { userDataDir });
    const summary = toSettingsSummary(failed.settings, 0);
    expect(publicState.distill.defaultIntervalSeconds).toBe(56);
    expect(getSettingsDiagnostics(userDataDir, options).persistError).toBeTruthy();
    expect(summary.defaultIntervalSeconds).toBe(56);
    expect(summary.defaultDetectionMode).toBe('interval');
    expect(summary.defaultSensitivity).toBe('high');
    expect(summary.captureAudio).toBe(true);

    const nextStart = mergeAutoCaptureStartInput(
      { mode: 'auto_capture' },
      { distill: failed.settings.distill, asr: failed.settings.asr }
    );
    expect(nextStart).toMatchObject({
      intervalSeconds: 56,
      detectionMode: 'interval',
      sensitivity: 'high',
      captureAudio: true
    });

    // A subsequent valid save still succeeds and clears persistError.
    const recovered = saveSettingsWithResult(
      userDataDir,
      { distill: { defaultIntervalSeconds: 40 } },
      options
    );
    expect(recovered.ok).toBe(true);
    expect(recovered.persisted).toBe(true);
    expect(recovered.settings.distill.defaultIntervalSeconds).toBe(40);
    expect(getSettingsDiagnostics(userDataDir, options).persistError).toBeNull();
  });

  it('legacy saveSettings wrapper also returns the persisted values on write failure', () => {
    const { userDataDir, options } = tempUserData();
    saveSettings(userDataDir, { distill: { defaultIntervalSeconds: 45 } }, options);
    fs.chmodSync(userDataDir, 0o500);
    const result = saveSettings(userDataDir, { distill: { defaultIntervalSeconds: 18 } }, options);
    fs.chmodSync(userDataDir, 0o700);
    expect(result.distill.defaultIntervalSeconds).toBe(45);
    expect(loadSettings(userDataDir, options).distill.defaultIntervalSeconds).toBe(45);
  });
});
