import '../../../styles/practice-v2-focus.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type {
  ActivePaperSummaryV2,
  DashboardV2,
  DefaultBatchSizeV2,
  HesitateThresholdSecondsV2,
  PracticeV2Error,
  PracticeV2Prefs,
  RootCauseV2,
  SetPrefsV2Input,
  StartSessionV2Input
} from '../../../../../shared/practiceV2';
import {
  DEFAULT_BATCH_SIZES_V2,
  HESITATE_THRESHOLDS_V2,
  ROOT_CAUSES_V2,
  ROOT_CAUSE_LABELS_V2
} from '../../../../../shared/practiceV2';
import {
  PRACTICE_V2_TEST_IDS,
  isPracticeV2ShortcutAllowed,
  type PracticeV2ShortcutContext
} from '../ports';
import {
  PracticeV2ChevronRightIcon,
  PracticeV2PlayIcon,
  PracticeV2SettingsIcon,
  PracticeV2TargetIcon
} from './PracticeV2Icons';

export interface OverviewViewProps {
  dashboard: DashboardV2 | null;
  loading?: boolean;
  error?: PracticeV2Error | null;
  busy?: boolean;
  onResumePaper: (paperId: string) => void | Promise<unknown>;
  onStartSession: (input: StartSessionV2Input) => void | Promise<unknown>;
  onSavePrefs?: (input: SetPrefsV2Input) => void | Promise<unknown>;
  onRetryLoad?: () => void;
}

interface OverviewSettings {
  batch: DefaultBatchSizeV2;
  threshold: HesitateThresholdSecondsV2;
  examDate: string;
}

const BATCH_LABELS: Readonly<Record<string, string>> = {
  10: '10 题',
  15: '15 题',
  allDue: '全部到期'
};

const THRESHOLD_LABELS: Readonly<Record<number, string>> = {
  0: '关闭',
  30: '30 秒',
  45: '45 秒',
  60: '60 秒',
  90: '90 秒'
};

function settingsFromPrefs(prefs: PracticeV2Prefs): OverviewSettings {
  return {
    batch: prefs.defaultBatchSize,
    threshold: prefs.hesitateThresholdSeconds,
    examDate: ''
  };
}

export function mostRecentActivePaper(
  papers: readonly ActivePaperSummaryV2[]
): ActivePaperSummaryV2 | null {
  if (papers.length === 0) return null;
  return (
    [...papers].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ?? null
  );
}

export function resolveOverviewPrimaryAction(
  activePaper: ActivePaperSummaryV2 | null
): 'resume' | 'start' | 'none' {
  if (activePaper) return 'resume';
  return 'start';
}

export function recentAccuracyLine(dashboard: DashboardV2): string | null {
  const judged = dashboard.recent.judged;
  if (judged <= 0) return null;
  const correct = Math.max(0, Math.min(judged, dashboard.recent.correct));
  const rate =
    dashboard.recent.stableRate !== null
      ? Math.round(dashboard.recent.stableRate * 100)
      : Math.round((correct / judged) * 100);
  return `近 7 天自评正确率 ${correct}/${judged} · ${rate}%`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function isNativeControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
  );
}

function overviewShortcutContext(event: KeyboardEvent): PracticeV2ShortcutContext {
  return {
    scope: 'overview',
    editableTarget: isEditableTarget(event.target),
    imeComposing: event.isComposing || event.keyCode === 229,
    repeat: event.repeat,
    modifierPressed: event.metaKey || event.ctrlKey || event.altKey,
    nativeControlTarget: isNativeControl(event.target),
    shortcutsSuspended: false
  };
}

export function OverviewView({
  dashboard,
  loading = false,
  error = null,
  busy = false,
  onResumePaper,
  onStartSession,
  onSavePrefs,
  onRetryLoad
}: OverviewViewProps): ReactElement {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<OverviewSettings>(() =>
    dashboard
      ? settingsFromPrefs(dashboard.prefs)
      : settingsFromPrefs({
          hesitateThresholdSeconds: 45,
          defaultBatchSize: 10
        })
  );
  const [launching, setLaunching] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;

  useEffect(() => {
    if (dashboard) {
      setSettings((current) => ({
        ...settingsFromPrefs(dashboard.prefs),
        examDate: current.examDate
      }));
    }
  }, [dashboard?.prefs.defaultBatchSize, dashboard?.prefs.hesitateThresholdSeconds]);

  const activePaper = useMemo(
    () => mostRecentActivePaper(dashboard?.activePapers ?? []),
    [dashboard?.activePapers]
  );
  const primaryAction = resolveOverviewPrimaryAction(activePaper);

  const launch = useCallback(
    async (input: StartSessionV2Input): Promise<void> => {
      if (launching || busy) return;
      setLaunching(true);
      try {
        await onStartSession(input);
      } finally {
        setLaunching(false);
      }
    },
    [busy, launching, onStartSession]
  );

  const resume = useCallback(async (): Promise<void> => {
    if (!activePaper || launching || busy) return;
    setLaunching(true);
    try {
      await onResumePaper(activePaper.paperId);
    } finally {
      setLaunching(false);
    }
  }, [activePaper, busy, launching, onResumePaper]);

  const startDaily = useCallback((): void => {
    if (!dashboard) return;
    void launch({
      mode: 'daily',
      batch: settings.batch,
      hesitateThresholdSeconds: settings.threshold,
      examDate: settings.examDate.trim() ? settings.examDate.trim() : null
    });
  }, [dashboard, launch, settings]);

  const startWeakMode = useCallback(
    (mode: 'hesitant' | 'unpracticed' | 'root_cause', rootCause?: RootCauseV2): void => {
      if (!dashboard) return;
      const common = {
        examDate: settings.examDate.trim() ? settings.examDate.trim() : null,
        hesitateThresholdSeconds: settings.threshold
      };
      if (mode === 'root_cause' && rootCause) {
        void launch({ mode, rootCause, ...common });
      } else if (mode === 'hesitant') {
        void launch({ mode, ...common });
      } else if (mode === 'unpracticed') {
        void launch({ mode, ...common });
      }
    },
    [dashboard, launch, settings.examDate, settings.threshold]
  );

  useEffect(() => {
    if (!activePaper) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter') return;
      if (settingsOpenRef.current) return;
      if (!isPracticeV2ShortcutAllowed('open-detail', overviewShortcutContext(event))) return;
      event.preventDefault();
      void resume();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePaper, resume]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSettingsOpen(false);
        settingsButtonRef.current?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target)) return;
      if (settingsButtonRef.current?.contains(target)) return;
      setSettingsOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [settingsOpen]);

  const savePrefs = useCallback(async (): Promise<void> => {
    if (!onSavePrefs || savingPrefs) return;
    setSavingPrefs(true);
    try {
      await onSavePrefs({
        hesitateThresholdSeconds: settings.threshold,
        defaultBatchSize: settings.batch
      });
    } finally {
      setSavingPrefs(false);
    }
  }, [onSavePrefs, savingPrefs, settings.batch, settings.threshold]);

  if (!dashboard) {
    return (
      <section
        className="pv2-overview"
        data-testid={PRACTICE_V2_TEST_IDS.overview}
        aria-busy={loading}
      >
        <div className="pv2-overview__inner">
          {error ? (
            <div className="pv2-island pv2-overview__state" role="alert">
              <p className="pv2-overview__state-title">概览暂时没有载入</p>
              <p className="pv2-overview__state-copy">{error.message}</p>
              {onRetryLoad ? (
                <button
                  type="button"
                  className="pv2-button pv2-button--quiet"
                  onClick={onRetryLoad}
                >
                  重新载入
                </button>
              ) : null}
            </div>
          ) : (
            <div className="pv2-island pv2-overview__state" aria-live="polite">
              <p className="pv2-overview__state-copy">正在整理今日复练安排…</p>
            </div>
          )}
        </div>
      </section>
    );
  }

  const suggestedCount = dashboard.daily.suggestedCount;
  const accuracy = recentAccuracyLine(dashboard);
  const recentAttempts = dashboard.recent.attempts;
  const activeRootCauses = ROOT_CAUSES_V2.filter(
    (cause) => dashboard.weakPoints.rootCauses[cause] > 0
  );
  const primary = launching || busy;

  return (
    <section
      className="pv2-overview"
      data-testid={PRACTICE_V2_TEST_IDS.overview}
      aria-busy={loading || primary}
    >
      <div className="pv2-overview__inner">
        <div className="pv2-island pv2-overview-card pv2-overview-card--practice">
          <div className="pv2-overview-card__head">
            <div>
              <p className="pv2-kicker">今日复练</p>
              <h2 className="pv2-overview-card__title">
                {activePaper
                  ? activePaper.title
                  : suggestedCount > 0
                    ? `今日建议复练 ${suggestedCount} 题`
                    : '今日排期已完成'}
              </h2>
            </div>
            <button
              ref={settingsButtonRef}
              type="button"
              className="pv2-icon-button pv2-overview__settings-trigger"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              aria-controls="pv2-overview-settings"
              aria-label="练习设置"
              title="练习设置"
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <PracticeV2SettingsIcon size={17} />
            </button>
          </div>

          {activePaper ? (
            <>
              <p className="pv2-overview-card__copy">
                上次练到 {activePaper.answeredCount}/{activePaper.totalCount}，接着刚才的位置继续。
                {suggestedCount > 0 ? ` 今日另有建议复练 ${suggestedCount} 题。` : ''}
              </p>
              <div className="pv2-overview-card__actions" data-primary-action={primaryAction}>
                <button
                  type="button"
                  className="pv2-button pv2-button--primary pv2-overview__continue"
                  onClick={() => void resume()}
                  disabled={primary}
                  aria-keyshortcuts="Enter"
                  data-primary-cta="resume"
                >
                  <PracticeV2PlayIcon size={15} />
                  <span>{`继续 ${activePaper.answeredCount}/${activePaper.totalCount}`}</span>
                  <kbd className="pv2-kbd">Enter</kbd>
                </button>
                <button
                  type="button"
                  className="pv2-link-button pv2-overview__new"
                  onClick={startDaily}
                  disabled={primary || suggestedCount === 0}
                  data-primary-cta="new"
                >
                  <span>新开练习</span>
                  {suggestedCount > 0 ? (
                    <span className="pv2-muted">· {suggestedCount} 题</span>
                  ) : null}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="pv2-overview-card__copy">
                {suggestedCount > 0
                  ? '按到期、近期犹豫与未初练自动排好一批，完成后安静记录。'
                  : '今天没有需要补的练习，随时可以回来。'}
              </p>
              <div className="pv2-overview-card__actions" data-primary-action={primaryAction}>
                <button
                  type="button"
                  className="pv2-button pv2-button--primary pv2-overview__start"
                  onClick={startDaily}
                  disabled={primary || suggestedCount === 0}
                  data-primary-cta="start"
                >
                  <PracticeV2PlayIcon size={15} />
                  <span>
                    {suggestedCount > 0 ? `开始复练 ${suggestedCount} 题` : '暂无待练题目'}
                  </span>
                </button>
              </div>
            </>
          )}

          {settingsOpen ? (
            <div
              id="pv2-overview-settings"
              ref={popoverRef}
              className="pv2-settings-popover"
              role="dialog"
              aria-label="练习设置"
              data-testid={PRACTICE_V2_TEST_IDS.settingsPopover}
            >
              <div className="pv2-settings-popover__head">
                <p className="pv2-settings-popover__title">练习设置</p>
                <button
                  type="button"
                  className="pv2-link-button"
                  onClick={() => {
                    setSettingsOpen(false);
                    settingsButtonRef.current?.focus();
                  }}
                >
                  关闭
                </button>
              </div>
              <div className="pv2-settings-row">
                <span className="pv2-settings-row__label">本批数量</span>
                <div className="pv2-segmented" role="group" aria-label="本批数量">
                  {DEFAULT_BATCH_SIZES_V2.map((batch) => (
                    <button
                      key={String(batch)}
                      type="button"
                      className={`pv2-segmented__item${settings.batch === batch ? ' is-selected' : ''}`}
                      aria-pressed={settings.batch === batch}
                      onClick={() => setSettings((current) => ({ ...current, batch }))}
                    >
                      {BATCH_LABELS[String(batch)] ?? String(batch)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pv2-settings-row">
                <label className="pv2-settings-row__label" htmlFor="pv2-hesitate-threshold">
                  自动犹豫阈值
                </label>
                <select
                  id="pv2-hesitate-threshold"
                  className="pv2-select"
                  value={settings.threshold}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      threshold: Number(event.target.value) as HesitateThresholdSecondsV2
                    }))
                  }
                >
                  {HESITATE_THRESHOLDS_V2.map((threshold) => (
                    <option key={threshold} value={threshold}>
                      {THRESHOLD_LABELS[threshold] ?? `${threshold} 秒`}
                    </option>
                  ))}
                </select>
              </div>
              <div className="pv2-settings-row">
                <label className="pv2-settings-row__label" htmlFor="pv2-exam-date">
                  考期（可选）
                </label>
                <input
                  id="pv2-exam-date"
                  className="pv2-input"
                  type="date"
                  value={settings.examDate}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      examDate: event.target.value
                    }))
                  }
                />
              </div>
              <p className="pv2-settings-popover__note">
                设置只影响下一张练习卷，不会改动已冻结的卷。
              </p>
              {onSavePrefs ? (
                <div className="pv2-settings-popover__foot">
                  <button
                    type="button"
                    className="pv2-button pv2-button--quiet"
                    onClick={() => void savePrefs()}
                    disabled={savingPrefs}
                  >
                    {savingPrefs ? '保存中…' : '保存为默认'}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {error ? (
            <p className="pv2-error-text pv2-overview__error" role="alert">
              {error.message}
            </p>
          ) : null}
        </div>

        <div className="pv2-island pv2-overview-card pv2-overview-card--weak">
          <div className="pv2-overview-card__head">
            <div>
              <p className="pv2-kicker">薄弱点专项</p>
              <h2 className="pv2-overview-card__title">从卡住的地方开练</h2>
            </div>
            <PracticeV2TargetIcon size={18} className="pv2-overview-card__mark" />
          </div>
          <ul className="pv2-weak-list">
            <li className="pv2-weak-row">
              <span className="pv2-weak-row__label">近期犹豫与卡壳</span>
              <button
                type="button"
                className="pv2-weak-row__action"
                disabled={dashboard.weakPoints.hesitant === 0 || primary}
                onClick={() => startWeakMode('hesitant')}
              >
                <span>{dashboard.weakPoints.hesitant} 题</span>
                <PracticeV2ChevronRightIcon size={14} />
              </button>
            </li>
            <li className="pv2-weak-row">
              <span className="pv2-weak-row__label">按错因专项</span>
              {activeRootCauses.length > 0 ? (
                <span className="pv2-weak-causes">
                  {activeRootCauses.map((cause) => (
                    <button
                      key={cause}
                      type="button"
                      className="pv2-weak-cause"
                      disabled={primary}
                      onClick={() => startWeakMode('root_cause', cause)}
                    >
                      {ROOT_CAUSE_LABELS_V2[cause]}
                      <span className="pv2-muted"> {dashboard.weakPoints.rootCauses[cause]}</span>
                    </button>
                  ))}
                </span>
              ) : (
                <span className="pv2-muted">暂无记录</span>
              )}
            </li>
            <li className="pv2-weak-row">
              <span className="pv2-weak-row__label">近期新增未初练</span>
              <button
                type="button"
                className="pv2-weak-row__action"
                disabled={dashboard.weakPoints.unpracticed === 0 || primary}
                onClick={() => startWeakMode('unpracticed')}
              >
                <span>{dashboard.weakPoints.unpracticed} 题</span>
                <PracticeV2ChevronRightIcon size={14} />
              </button>
            </li>
          </ul>
        </div>

        {accuracy ? (
          <p className="pv2-overview__footnote">
            {accuracy}
            {recentAttempts > dashboard.recent.judged ? ` · 共练习 ${recentAttempts} 次` : ''}
          </p>
        ) : null}
      </div>
    </section>
  );
}
