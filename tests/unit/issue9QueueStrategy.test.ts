import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_DISTILL_INTERVAL_SECONDS,
  MIN_DISTILL_INTERVAL_SECONDS,
  clampDistillIntervalSeconds,
  isValidDistillIntervalSeconds
} from '../../src/shared/settings';
import {
  loadSettings,
  saveSettings,
  settingsPath,
  toSettingsSummary
} from '../../src/main/settingsStore';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-issue9-unit-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('issue #9 distill interval validation & persistence', () => {
  it('clamps invalid intervals to 3–120 whole seconds and validates strict integers', () => {
    expect(MIN_DISTILL_INTERVAL_SECONDS).toBe(3);
    expect(MAX_DISTILL_INTERVAL_SECONDS).toBe(120);
    expect(clampDistillIntervalSeconds('1')).toBe(3);
    expect(clampDistillIntervalSeconds('999')).toBe(120);
    expect(clampDistillIntervalSeconds('7.6')).toBe(8);
    expect(clampDistillIntervalSeconds('not-a-number')).toBe(10);
    expect(isValidDistillIntervalSeconds(3)).toBe(true);
    expect(isValidDistillIntervalSeconds(120)).toBe(true);
    expect(isValidDistillIntervalSeconds(2)).toBe(false);
    expect(isValidDistillIntervalSeconds(3.5)).toBe(false);
    expect(isValidDistillIntervalSeconds('7')).toBe(false);
  });

  it('persists defaultIntervalSeconds with the existing distill strategy and reloads it', () => {
    const userDataDir = path.join(tmpRoot, 'userdata');
    const saved = saveSettings(userDataDir, {
      distill: {
        defaultDetectionMode: 'interval',
        defaultSensitivity: 'high',
        defaultIntervalSeconds: 7,
        captureAudio: false,
        autoStartOnPlay: true,
        autoFinalizeOnLessonSwitch: false
      }
    });
    expect(saved.distill.defaultIntervalSeconds).toBe(7);
    const reloaded = loadSettings(userDataDir);
    expect(reloaded.distill).toMatchObject({
      defaultDetectionMode: 'interval',
      defaultSensitivity: 'high',
      defaultIntervalSeconds: 7,
      captureAudio: false,
      autoStartOnPlay: true,
      autoFinalizeOnLessonSwitch: false
    });
    const summary = toSettingsSummary(reloaded, 3);
    expect(summary.defaultIntervalSeconds).toBe(7);
    const yaml = fs.readFileSync(settingsPath(userDataDir), 'utf8');
    expect(yaml).toContain('defaultIntervalSeconds: 7');

    const clamped = saveSettings(userDataDir, {
      distill: { defaultIntervalSeconds: 1000 }
    });
    expect(clamped.distill.defaultIntervalSeconds).toBe(120);
    expect(loadSettings(userDataDir).distill.defaultIntervalSeconds).toBe(120);
  });
});

describe('issue #9 webops toolbar overlay and quick strategy entry contracts', () => {
  it('renders the toolbar inside the browser bar instead of a fixed layer under the native course view', () => {
    const video = readSource('src/renderer/src/modules/VideoCourseModule.tsx');
    const css = readSource('src/renderer/src/styles/app.css');
    expect(video).toContain('webops-bar sa-floating-bar webops-browser-bar');
    expect(video).toContain('data-testid="btn-open-distill-strategy"');
    expect(video).toContain('{toolsVisible ? (');
    expect(video.indexOf('{toolsVisible ? (')).toBeLessThan(
      video.indexOf('className="browser-nav-btns"')
    );
    expect(css).toMatch(
      /\.webops-bar\.webops-browser-bar\s*\{[\s\S]*?position:\s*static[\s\S]*?overflow-x:\s*auto/
    );
    expect(css).not.toMatch(/\.webops-bar\.webops-browser-bar\s*\{[^}]*position:\s*fixed/);
  });

  it('wires the strategy modal from the webops toolbar and queue page with portal keyboard close', () => {
    const workbench = readSource('src/renderer/src/pages/WorkbenchPage.tsx');
    const queue = readSource('src/renderer/src/modules/DistillQueueModule.tsx');
    const modal = readSource('src/renderer/src/ui/DistillStrategyModal.tsx');
    const topbar = readSource('src/renderer/src/ui/TopBar.tsx');
    const settings = readSource('src/renderer/src/modules/SettingsModule.tsx');

    expect(workbench).toContain('<DistillStrategyModal');
    expect(workbench).toContain('!strategyModalOpen');
    expect(workbench).toContain('intervalSeconds: summary.defaultIntervalSeconds');
    expect(queue).toContain('data-testid="open-distill-strategy"');
    expect(queue).toContain('data-testid="web-distill-interval"');
    expect(topbar).toContain('intervalSeconds: summary?.defaultIntervalSeconds');
    expect(settings).toContain('data-testid="default-distill-interval"');

    expect(modal).toContain('createPortal');
    expect(modal).toContain('aria-modal="true"');
    expect(modal).toContain("event.key === 'Escape'");
    expect(modal).toContain("event.key !== 'Tab'");
    expect(modal).toContain('当前任务运行中 · 修改仅对后续任务生效');
    expect(modal).toContain('取消不会写入配置');
    expect(modal).toContain('data-testid="strategy-interval-error"');
    expect(modal).toContain('data-testid="strategy-cancel"');
    expect(modal).toContain('data-testid="strategy-save"');
  });
});
