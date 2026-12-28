import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  DashboardV2,
  PracticeV2Error,
  StartSessionV2Input,
  SubmitAttemptV2Result
} from '../../src/shared/practiceV2';
import {
  practiceV2Failure,
  practiceV2Success,
  type PaperProgressV2,
  type PracticeV2Client
} from '../../src/shared/practiceV2';
import { createMemoryPracticeV2Client } from '../../src/renderer/src/modules/practice-v2/data/practiceV2Client';
import {
  PRACTICE_V2_FIXTURE_NOW,
  clonePracticeV2Fixture,
  createPracticeV2FixtureClient,
  practiceV2FixtureDashboard,
  practiceV2FixturePaperProgress
} from '../../src/renderer/src/modules/practice-v2/fixtures';
import {
  PRACTICE_V2_TEST_IDS,
  isPracticeV2ShortcutAllowed,
  type PracticeV2ShortcutContext
} from '../../src/renderer/src/modules/practice-v2/ports';
import {
  PracticeV2Controller,
  type UsePracticeV2Result
} from '../../src/renderer/src/modules/practice-v2/state/usePracticeV2';
import {
  QuietDwellClock,
  formatQuietDwell
} from '../../src/renderer/src/modules/practice-v2/state/useQuietDwellTimer';
import {
  OverviewView,
  mostRecentActivePaper,
  recentAccuracyLine,
  resolveOverviewPrimaryAction
} from '../../src/renderer/src/modules/practice-v2/components/OverviewView';
import {
  FocusPracticeView,
  resolveFocusShortcut,
  type FocusShortcutContext
} from '../../src/renderer/src/modules/practice-v2/components/FocusPracticeView';
import { SessionSummaryView } from '../../src/renderer/src/modules/practice-v2/components/SessionSummaryView';
import {
  describeEvidenceFootnote,
  EvidenceFootnote
} from '../../src/renderer/src/modules/practice-v2/components/EvidenceFootnote';
import { PracticeV2ArrowLeftIcon } from '../../src/renderer/src/modules/practice-v2/components/PracticeV2Icons';

const REPO_ROOT = path.resolve(__dirname, '../..');
const readSource = (relativePath: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
const noop = (): void => undefined;

interface FocusBindingCalls {
  submit: number[];
  reveal: number;
  exit: number;
  evidence: number;
  selectOption: string[];
}

function makeClock(): {
  clock: QuietDwellClock;
  advance: (milliseconds: number) => void;
  now: () => number;
} {
  let time = 0;
  const clock = new QuietDwellClock({ now: () => time });
  return {
    clock,
    advance: (milliseconds) => {
      time += milliseconds;
    },
    now: () => time
  };
}

function focusShortcutContext(
  key: string,
  overrides: Partial<FocusShortcutContext> = {}
): FocusShortcutContext {
  return {
    key,
    isComposing: false,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    editableTarget: false,
    contentEditableTarget: false,
    nativeControlTarget: false,
    shortcutsSuspended: false,
    ...overrides
  };
}

function focusBindingFixture(
  paper: PaperProgressV2 = clonePracticeV2Fixture(practiceV2FixturePaperProgress)
): { calls: FocusBindingCalls; binding: UsePracticeV2Result } {
  const item = paper.items.find((entry) => entry.questionId === paper.nextQuestionId) ?? null;
  const calls = {
    submit: [] as number[],
    reveal: 0,
    exit: 0,
    evidence: 0,
    selectOption: [] as string[]
  };
  return {
    calls,
    binding: {
      paper,
      currentItem: item,
      currentQuestion: item?.question ?? null,
      currentQuestionId: item?.questionId ?? null,
      currentAttemptId: item?.attemptId ?? null,
      phase: 'prompt' as const,
      paused: false,
      pauseReasons: [],
      elapsedMs: 0,
      formattedElapsed: '0:00',
      thresholdReached: false,
      saveState: 'idle' as const,
      saveError: null,
      submitting: false,
      pendingSubmitRequestId: null,
      submitError: null,
      skipping: false,
      skipError: null,
      finishError: null,
      lastSubmit: null,
      lastCorrection: null,
      correctionError: null,
      lastEvidence: null,
      evidenceError: null,
      evidenceActive: false,
      autoHesitationVisible: false,
      userDismissedHesitation: false,
      draftAnswer: '',
      draftScratchpad: '',
      selectedOptions: [],
      returnToOverview: async () => {
        calls.exit += 1;
        return true;
      },
      togglePaused: () => false,
      reveal: () => {
        calls.reveal += 1;
      },
      selectOption: (option: string) => {
        calls.selectOption.push(option);
      },
      selectOptionByCode: () => false,
      updateDraftAnswer: noop,
      updateDraftScratchpad: noop,
      submitCurrent: async (grade: number) => {
        calls.submit.push(grade);
        return null;
      },
      retrySubmit: async () => null,
      dismissAutoHesitation: noop,
      skipCurrent: async () => true,
      finishEarly: async () => true,
      goPreviousQuestion: async () => true,
      goNextQuestion: async () => true,
      goToQuestion: async () => true,
      rejudge: async () => null,
      openEvidence: async () => {
        calls.evidence += 1;
        return null;
      }
    }
  };
}

describe('Practice V2 quiet dwell timer', () => {
  it('accumulates only the visible + focused + unpaused + unrevealed intersection', () => {
    const fixture = makeClock();
    fixture.advance(500);
    expect(fixture.clock.elapsedMs()).toBe(500);
    fixture.advance(44000);
    expect(fixture.clock.elapsedMs()).toBe(44500);
    fixture.clock.setFocused(false);
    fixture.advance(10000);
    expect(fixture.clock.elapsedMs()).toBe(44500);
    expect(fixture.clock.pauseReasons()).toEqual(['blur']);
    fixture.clock.setFocused(true);
    fixture.advance(500);
    expect(fixture.clock.elapsedMs()).toBe(45000);
  });

  it('treats 44.9s as under threshold and 45s as exactly reached', () => {
    const fixture = makeClock();
    fixture.advance(44900);
    expect(fixture.clock.thresholdReached(45)).toBe(false);
    expect(formatQuietDwell(fixture.clock.elapsedMs())).toBe('0:44');
    fixture.clock.setVisible(false);
    fixture.advance(100);
    expect(fixture.clock.thresholdReached(45)).toBe(false);
    fixture.clock.setVisible(true);
    fixture.advance(100);
    expect(fixture.clock.elapsedMs()).toBe(45000);
    expect(fixture.clock.thresholdReached(45)).toBe(true);
  });

  it('removes only the matching automatic reason; a manual pause survives refocus and tab return', () => {
    const fixture = makeClock();
    fixture.clock.setManualPaused(true);
    fixture.clock.setFocused(false);
    fixture.clock.setVisible(false);
    fixture.clock.setOverlayActive(true);
    fixture.clock.setEvidenceActive(true);
    expect(fixture.clock.pauseReasons()).toEqual([
      'blur',
      'visibilitychange',
      'overlay',
      'manual',
      'evidence'
    ]);
    fixture.advance(12000);
    fixture.clock.setFocused(true);
    fixture.clock.setVisible(true);
    fixture.clock.setOverlayActive(false);
    fixture.clock.setEvidenceActive(false);
    expect(fixture.clock.isRunning()).toBe(false);
    expect(fixture.clock.pauseReasons()).toEqual(['manual']);
    fixture.advance(12000);
    expect(fixture.clock.elapsedMs()).toBe(0);
    expect(fixture.clock.toggleManualPaused()).toBe(false);
    fixture.advance(1000);
    expect(fixture.clock.elapsedMs()).toBe(1000);
  });

  it('stops at reveal even if the tab remains visible, focused and unpaused', () => {
    const fixture = makeClock();
    fixture.advance(2000);
    fixture.clock.setRevealed(true);
    fixture.advance(30000);
    expect(fixture.clock.elapsedMs()).toBe(2000);
    expect(fixture.clock.isRunning()).toBe(false);
    fixture.clock.setManualPaused(false);
    expect(fixture.clock.isRunning()).toBe(false);
  });

  it('formats hours without using wall-clock reads', () => {
    expect(formatQuietDwell(0)).toBe('0:00');
    expect(formatQuietDwell(44900)).toBe('0:44');
    expect(formatQuietDwell(45000)).toBe('0:45');
    expect(formatQuietDwell(3661000)).toBe('1:01:01');
  });
});

describe('Practice V2 focus shortcut isolation', () => {
  it('maps prompt keys only in the prompt layer', () => {
    expect(resolveFocusShortcut(focusShortcutContext(' '), 'prompt')).toEqual({
      kind: 'reveal'
    });
    expect(resolveFocusShortcut(focusShortcutContext('t'), 'prompt')).toEqual({
      kind: 'scratchpad'
    });
    expect(resolveFocusShortcut(focusShortcutContext('p'), 'prompt')).toEqual({
      kind: 'pause'
    });
    expect(resolveFocusShortcut(focusShortcutContext('o'), 'prompt')).toBeNull();
    expect(resolveFocusShortcut(focusShortcutContext('2'), 'prompt')).toEqual({
      kind: 'select-option-index',
      index: 1
    });
    expect(resolveFocusShortcut(focusShortcutContext('B'), 'prompt')).toEqual({
      kind: 'select-option-code',
      code: 'B'
    });
    expect(resolveFocusShortcut(focusShortcutContext('['), 'prompt')).toEqual({
      kind: 'previous'
    });
    expect(resolveFocusShortcut(focusShortcutContext(']'), 'prompt')).toEqual({ kind: 'next' });
    expect(resolveFocusShortcut(focusShortcutContext('1'), 'prompt')).not.toEqual({
      kind: 'grade',
      grade: 1
    });
  });

  it('maps revealed keys to scoring and note focus but never reveal again', () => {
    expect(resolveFocusShortcut(focusShortcutContext('3'), 'revealed')).toEqual({
      kind: 'grade',
      grade: 3
    });
    expect(resolveFocusShortcut(focusShortcutContext('n'), 'revealed')).toEqual({
      kind: 'note'
    });
    expect(resolveFocusShortcut(focusShortcutContext('o'), 'revealed')).toEqual({
      kind: 'evidence'
    });
    expect(resolveFocusShortcut(focusShortcutContext('5'), 'revealed')).toBeNull();
    expect(resolveFocusShortcut(focusShortcutContext(' '), 'revealed')).toBeNull();
  });

  it('suppresses IME, repeat, modifiers, inputs and contenteditable', () => {
    for (const context of [
      focusShortcutContext(' ', { isComposing: true }),
      focusShortcutContext(' ', { keyCode: 229 }),
      focusShortcutContext(' ', { repeat: true }),
      focusShortcutContext(' ', { metaKey: true }),
      focusShortcutContext(' ', { ctrlKey: true }),
      focusShortcutContext(' ', { altKey: true }),
      focusShortcutContext(' ', { shiftKey: true }),
      focusShortcutContext(' ', { editableTarget: true }),
      focusShortcutContext(' ', { contentEditableTarget: true }),
      focusShortcutContext(' ', { shortcutsSuspended: true })
    ]) {
      expect(resolveFocusShortcut(context, 'prompt')).toBeNull();
    }
    expect(
      resolveFocusShortcut(focusShortcutContext('1', { nativeControlTarget: true }), 'revealed')
    ).toBeNull();
    expect(
      resolveFocusShortcut(focusShortcutContext('Escape', { editableTarget: true }), 'prompt')
    ).toEqual({ kind: 'exit' });
  });

  it('guards the shared shortcut matrix against IME and input targets', () => {
    const base: PracticeV2ShortcutContext = {
      scope: 'focus-prompt',
      editableTarget: false,
      imeComposing: false,
      repeat: false,
      modifierPressed: false,
      nativeControlTarget: false,
      shortcutsSuspended: false
    };
    expect(isPracticeV2ShortcutAllowed('confirm-answer', base)).toBe(true);
    expect(isPracticeV2ShortcutAllowed('confirm-answer', { ...base, imeComposing: true })).toBe(
      false
    );
    expect(isPracticeV2ShortcutAllowed('confirm-answer', { ...base, repeat: true })).toBe(false);
    expect(isPracticeV2ShortcutAllowed('confirm-answer', { ...base, modifierPressed: true })).toBe(
      false
    );
    expect(isPracticeV2ShortcutAllowed('confirm-answer', { ...base, editableTarget: true })).toBe(
      false
    );
    expect(
      isPracticeV2ShortcutAllowed('confirm-answer', { ...base, nativeControlTarget: true })
    ).toBe(false);
    expect(
      isPracticeV2ShortcutAllowed('note', {
        ...base,
        scope: 'focus-revealed',
        editableTarget: true
      })
    ).toBe(true);
    expect(isPracticeV2ShortcutAllowed('close-layer', { ...base, editableTarget: true })).toBe(
      true
    );
  });

  it('defers to the frozen ports whitelist for shared shortcuts', () => {
    const context: PracticeV2ShortcutContext = {
      scope: 'focus-prompt',
      editableTarget: false,
      imeComposing: false,
      repeat: false,
      modifierPressed: false,
      nativeControlTarget: false,
      shortcutsSuspended: false
    };
    expect(isPracticeV2ShortcutAllowed('confirm-answer', context)).toBe(true);
    expect(isPracticeV2ShortcutAllowed('score-1', context)).toBe(false);
    expect(isPracticeV2ShortcutAllowed('score-1', { ...context, scope: 'focus-revealed' })).toBe(
      true
    );
  });
});

describe('Practice V2 overview CTA and subtraction', () => {
  it('makes a resume card the only primary action and labels it with answered progress', () => {
    const html = renderToStaticMarkup(
      createElement(OverviewView, {
        dashboard: practiceV2FixtureDashboard,
        onResumePaper: noop,
        onStartSession: noop
      })
    );
    expect(html).toContain('继续 1/4');
    expect(html).toContain('data-primary-cta="resume"');
    expect(html).toContain('data-primary-cta="new"');
    expect(html).toContain('Enter');
    const primaryActions = html.match(/pv2-button--primary/g) ?? [];
    expect(primaryActions).toHaveLength(1);
    expect(html).toContain('今日另有建议复练 2 题');
    expect(html).toContain('近 7 天自评正确率 5/7 · 71%');
    expect(html).toContain('共练习 8 次');
  });

  it('renders exactly one primary CTA for resume when an active paper exists', () => {
    const html = renderToStaticMarkup(
      createElement(OverviewView, {
        dashboard: practiceV2FixtureDashboard,
        onResumePaper: noop,
        onStartSession: noop
      })
    );
    const primaryMatches = html.match(/class="[^"]*pv2-button--primary[^"]*"/g) ?? [];
    expect(primaryMatches).toHaveLength(1);
    expect(primaryMatches[0]).toContain('pv2-overview__continue');
  });

  it('shows the suggested count when there is no active paper', () => {
    const dashboard: DashboardV2 = {
      ...practiceV2FixtureDashboard,
      activePapers: []
    };
    const html = renderToStaticMarkup(
      createElement(OverviewView, {
        dashboard,
        onResumePaper: noop,
        onStartSession: noop
      })
    );
    expect(html).toContain('今日建议复练 2 题');
    expect(html).toContain('开始复练 2 题');
    expect(html).not.toContain('继续 1/4');
    expect(resolveOverviewPrimaryAction(null)).toBe('start');
    expect(resolveOverviewPrimaryAction(mostRecentActivePaper(dashboard.activePapers))).toBe(
      'start'
    );
  });

  it('starts a daily session from the overview through the injected client', async () => {
    const client = createMemoryPracticeV2Client();
    let requested: StartSessionV2Input | null = null;
    const wrapped: PracticeV2Client = {
      ...client,
      startSessionV2: async (input) => {
        requested = input;
        return client.startSessionV2(input);
      }
    };
    const controller = new PracticeV2Controller(wrapped, { draftDebounceMs: 0 });
    const dashboard = await wrapped.getDashboardV2();
    if (!dashboard.ok) throw new Error(dashboard.error.message);
    const started = await controller.startSession({
      mode: 'daily',
      batch: 10,
      hesitateThresholdSeconds: 45,
      examDate: null
    });
    expect(started?.ok).toBe(true);
    expect(requested).toMatchObject({
      mode: 'daily',
      batch: 10,
      hesitateThresholdSeconds: 45,
      examDate: null
    });
    expect(controller.getState().route.name).toBe('focus');
    expect(controller.currentItem()).not.toBeNull();
    controller.dispose();
  });

  it('reuses the same start requestId after a retryable start failure', async () => {
    const client = createMemoryPracticeV2Client();
    const requestIds: string[] = [];
    let attempts = 0;
    const wrapped: PracticeV2Client = {
      ...client,
      startSessionV2: async (input) => {
        requestIds.push(input.requestId ?? '');
        attempts += 1;
        if (attempts === 1) {
          return practiceV2Failure('NOT_READY', '尚未就绪');
        }
        return client.startSessionV2(input);
      }
    };
    const controller = new PracticeV2Controller(wrapped, { draftDebounceMs: 0 });
    const first = await controller.startSession({ mode: 'daily', batch: 10 });
    expect(first?.ok).toBe(false);
    expect(controller.getState().startError?.code).toBe('NOT_READY');
    const retried = await controller.retryStartSession();
    expect(retried?.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(1);
    controller.dispose();
  });

  it('hides the 7-day line without judged samples', () => {
    const dashboard: DashboardV2 = {
      ...practiceV2FixtureDashboard,
      recent: { ...practiceV2FixtureDashboard.recent, judged: 0, correct: 0, stableRate: null }
    };
    expect(recentAccuracyLine(dashboard)).toBeNull();
    const html = renderToStaticMarkup(
      createElement(OverviewView, {
        dashboard,
        onResumePaper: noop,
        onStartSession: noop
      })
    );
    expect(html).not.toContain('近 7 天自评正确率');
  });

  it('keeps batch/threshold/exam settings inside a popover instead of flowing down the page', () => {
    const source = readSource('src/renderer/src/modules/practice-v2/components/OverviewView.tsx');
    expect(source).toContain('pv2-settings-popover');
    expect(source).toContain('role="dialog"');
    expect(source).toContain('本批数量');
    expect(source).toContain('自动犹豫阈值');
    expect(source).toContain('考期（可选）');
    expect(source).toContain('PRACTICE_V2_TEST_IDS.settingsPopover');
  });

  it('renders the three-line weak-point list and keeps the two-island single column', () => {
    const html = renderToStaticMarkup(
      createElement(OverviewView, {
        dashboard: practiceV2FixtureDashboard,
        onResumePaper: noop,
        onStartSession: noop
      })
    );
    expect(html.match(/class="pv2-weak-row"/g) ?? []).toHaveLength(3);
    expect(html.match(/class="pv2-island pv2-overview-card/g) ?? []).toHaveLength(2);
    expect(html).toContain(`data-testid="${PRACTICE_V2_TEST_IDS.overview}"`);
  });
});

describe('Practice V2 evidence and icons', () => {
  it('never turns a degraded source into a fabricated success', () => {
    expect(
      describeEvidenceFootnote({
        questionId: 'q',
        paperId: null,
        status: 'missing',
        source: 'v2',
        evidenceRevision: 2,
        target: null,
        displayLabel: '来源已移除',
        displayDetail: '仅保留文字',
        safeUrl: null,
        reason: 'removed',
        resolveToken: 'token',
        checkedAt: PRACTICE_V2_FIXTURE_NOW
      })
    ).toEqual({
      label: '来源已移除',
      detail: '仅保留文字',
      degraded: true,
      canOpen: true
    });
    const html = renderToStaticMarkup(
      createElement(EvidenceFootnote, {
        resolution: null,
        loading: true,
        onOpenEvidence: noop
      })
    );
    expect(html).toContain('正在核对来源');
    expect(html).toContain('data-status="loading"');
    expect(html).toContain('disabled=""');
  });

  it('uses a single monochrome 1.6px line SVG icon language', () => {
    const html = renderToStaticMarkup(createElement(PracticeV2ArrowLeftIcon, { size: 18 }));
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('stroke-width="1.6"');
    expect(html).toContain('fill="none"');
    const source = readSource(
      'src/renderer/src/modules/practice-v2/components/PracticeV2Icons.tsx'
    );
    expect(source).not.toMatch(/emoji|🎉|🔥|🏆/);
  });
});

describe('Practice V2 controller flow', () => {
  it('resumes the dashboard paper and restores its pending position, draft and timer base', async () => {
    const client = createMemoryPracticeV2Client({
      papers: [
        {
          ...clonePracticeV2Fixture(practiceV2FixturePaperProgress),
          items: clonePracticeV2Fixture(practiceV2FixturePaperProgress).items.map((item) =>
            item.questionId === 'q_fixture_pending'
              ? {
                  ...item,
                  draftAnswer: 'B',
                  draftScratchpad: '先写贝叶斯公式',
                  elapsedMs: 12000
                }
              : item
          )
        }
      ]
    });
    const controller = new PracticeV2Controller(client, { draftDebounceMs: 0 });
    await controller.loadDashboard();
    const resumed = await controller.resumePaper('paper_fixture_active');
    expect(resumed).toBe(true);
    expect(controller.getState().route).toEqual({
      name: 'focus',
      paperId: 'paper_fixture_active'
    });
    expect(controller.currentItem()?.questionId).toBe('q_fixture_pending');
    expect(controller.getState().draftAnswer).toBe('B');
    expect(controller.getState().draftScratchpad).toBe('先写贝叶斯公式');
    expect(controller.currentItemElapsedMs()).toBe(12000);
    controller.dispose();
  });

  it('debounces draft saves, flushes before submit and keeps the version current', async () => {
    const fixtureClient = createPracticeV2FixtureClient();
    const saveCalls: number[] = [];
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const originalSave = client.saveItemProgressV2;
    const wrapped: PracticeV2Client = {
      ...client,
      saveItemProgressV2: async (input) => {
        saveCalls.push(input.expectedVersion);
        return originalSave(input);
      },
      submitAttemptV2: fixtureClient.submitAttemptV2,
      getPaperReviewV2: fixtureClient.getPaperReviewV2
    };
    const controller = new PracticeV2Controller(wrapped, { draftDebounceMs: 10 });
    await controller.resumePaper('paper_fixture_active');
    controller.updateDraftAnswer('B');
    controller.updateDraftScratchpad('思路');
    expect(saveCalls).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(saveCalls).toEqual([1]);
    controller.reveal();
    await controller.flushDraftSave();
    expect(saveCalls.length).toBeGreaterThanOrEqual(2);
    const item = controller.currentItem();
    expect(item?.draftStage).toBe('revealed');
    controller.dispose();
  });

  it('rejects submission before reveal and keeps failure on the same question', async () => {
    const failure: PracticeV2Error = {
      code: 'STALE_VERSION',
      message: '版本冲突',
      retryable: true
    };
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const wrapped: PracticeV2Client = {
      ...client,
      submitAttemptV2: async () => practiceV2Failure(failure.code, failure.message)
    };
    const controller = new PracticeV2Controller(wrapped, { draftDebounceMs: 0 });
    await controller.resumePaper('paper_fixture_active');
    expect(await controller.submitCurrent(3)).toBeNull();
    expect(controller.getState().submitError).toBeNull();
    controller.reveal();
    expect(await controller.submitCurrent(3)).toBeNull();
    expect(controller.getState().submitError).toEqual(failure);
    expect(controller.currentItem()?.questionId).toBe('q_fixture_pending');
    expect(controller.currentItem()?.status).toBe('pending');
    expect(controller.getState().pendingSubmitRequestId).toMatch(/^submit_/);
    controller.dispose();
  });

  it('single-flights concurrent submits and reuses one requestId on retry', async () => {
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const released = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const gateResolvers: Array<(value: SubmitAttemptV2Result) => void> = [];
    let calls = 0;
    const requestIds: string[] = [];
    const wrapped: PracticeV2Client = {
      ...client,
      submitAttemptV2: async (input) => {
        calls += 1;
        requestIds.push(input.requestId);
        if (calls === 1) {
          return new Promise((resolve) => {
            gateResolvers.push((value) => resolve(practiceV2Success(value)));
          });
        }
        return client.submitAttemptV2(input);
      }
    };
    const recorder = new PracticeV2Controller(released, {
      draftDebounceMs: 0,
      createRequestId: (prefix) => `${prefix}_record`
    });
    await recorder.resumePaper('paper_fixture_active');
    recorder.reveal();
    const recorded = await recorder.submitCurrent(3);
    if (!recorded) throw new Error('fixture submit failed');
    recorder.dispose();
    const controller = new PracticeV2Controller(wrapped, {
      draftDebounceMs: 0,
      createRequestId: (prefix) => `${prefix}_fixed_${calls}`
    });
    await controller.resumePaper('paper_fixture_active');
    controller.reveal();
    const first = controller.submitCurrent(3);
    const second = controller.submitCurrent(3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    gateResolvers[0]?.(recorded);
    await first;
    await second;
    expect(calls).toBe(1);
    expect(new Set(requestIds).size).toBe(1);
    const after = controller.getState();
    expect(after.lastSubmit?.attemptId).toBeTruthy();
    expect(after.submitError).toBeNull();
    expect(after.route.name).toBe('focus');
    controller.dispose();
  });

  it('preserves the reviewed question when a stale submit is retried with a fresh version', async () => {
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const baseSave = client.saveItemProgressV2;
    const baseSubmit = client.submitAttemptV2;
    let calls = 0;
    const wrapped: PracticeV2Client = {
      ...client,
      saveItemProgressV2: (input) => baseSave(input),
      submitAttemptV2: async (input) => {
        calls += 1;
        if (calls === 1) {
          await baseSave({
            paperId: input.paperId,
            questionId: input.questionId,
            expectedVersion: input.expectedVersion,
            draftAnswer: input.userAnswer
          });
          return practiceV2Failure('STALE_VERSION', 'version changed');
        }
        return baseSubmit(input);
      }
    };
    const controller = new PracticeV2Controller(wrapped, {
      draftDebounceMs: 0,
      getElapsedMs: () => 5000
    });
    await controller.resumePaper('paper_fixture_active');
    controller.reveal();
    const requestIds: string[] = [];
    controller.subscribe(() => {
      const id = controller.getState().pendingSubmitRequestId;
      if (id && !requestIds.includes(id)) requestIds.push(id);
    });
    const submitted = await controller.submitCurrent(3);
    expect(submitted?.attemptId).toBeTruthy();
    expect(calls).toBe(2);
    expect(requestIds).toHaveLength(1);
    expect(controller.getState().submitError).toBeNull();
    controller.dispose();
  });

  it('records auto hesitation dismissal in the submit telemetry', async () => {
    let seen: {
      manualHesitant: boolean;
      userDismissedHesitation: boolean;
    } | null = null;
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const wrapped: PracticeV2Client = {
      ...client,
      submitAttemptV2: async (input) => {
        seen = {
          manualHesitant: input.manualHesitant,
          userDismissedHesitation: input.userDismissedHesitation
        };
        return client.submitAttemptV2(input);
      }
    };
    const controller = new PracticeV2Controller(wrapped, {
      draftDebounceMs: 0,
      getElapsedMs: () => 46000
    });
    await controller.resumePaper('paper_fixture_active');
    controller.markAutoHesitation();
    expect(controller.getState().autoHesitationVisible).toBe(true);
    controller.dismissAutoHesitation();
    expect(controller.getState().userDismissedHesitation).toBe(true);
    controller.reveal();
    await controller.submitCurrent(3);
    expect(seen).toEqual({
      manualHesitant: false,
      userDismissedHesitation: true
    });
    const submitted = controller.getState().lastSubmit;
    expect(submitted?.reflection.userDismissedHesitation).toBe(true);
    expect(submitted?.reflection.effectiveHesitant).toBe(false);
    controller.dispose();
  });

  it('refuses evidence lookup in stage A and permits it only after reveal', async () => {
    let resolved = 0;
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const wrapped: PracticeV2Client = {
      ...client,
      resolveEvidenceV2: async (input) => {
        resolved += 1;
        return createPracticeV2FixtureClient().resolveEvidenceV2(input);
      }
    };
    const controller = new PracticeV2Controller(wrapped, { draftDebounceMs: 0 });
    await controller.resumePaper('paper_fixture_active');
    expect(await controller.openEvidence()).toBeNull();
    expect(resolved).toBe(0);
    controller.reveal();
    const result = await controller.openEvidence();
    expect(result?.ok).toBe(true);
    expect(resolved).toBe(1);
    controller.dispose();
  });

  it('shows the stage-B prompt only after reveal and never in stage A markup', () => {
    const { binding } = focusBindingFixture();
    const promptMarkup = renderToStaticMarkup(
      createElement(FocusPracticeView, { practice: binding })
    );
    expect(promptMarkup).not.toContain('自动·犹豫');
    const lateBinding = {
      ...binding,
      phase: 'revealed' as const,
      autoHesitationVisible: true
    };
    const revealedMarkup = renderToStaticMarkup(
      createElement(FocusPracticeView, { practice: lateBinding })
    );
    expect(revealedMarkup).toContain('自动·犹豫');
    expect(revealedMarkup).toContain('取消标记');
  });

  it('replays a correction once, refreshes the paper and loads the summary', async () => {
    const client = createMemoryPracticeV2Client({
      papers: [clonePracticeV2Fixture(practiceV2FixturePaperProgress)]
    });
    const correctionCalls: string[] = [];
    const wrapped: PracticeV2Client = {
      ...client,
      correctAttemptV2: async (input) => {
        correctionCalls.push(input.requestId ?? '');
        return client.correctAttemptV2(input);
      }
    };
    let requestSequence = 0;
    const controller = new PracticeV2Controller(wrapped, {
      draftDebounceMs: 0,
      createRequestId: (prefix) => {
        requestSequence += 1;
        return `${prefix}_replay_${requestSequence}`;
      }
    });
    await controller.resumePaper('paper_fixture_active');
    controller.reveal();
    const submitted = await controller.submitCurrent(2, {
      reflectionNote: '先写出事件划分'
    });
    expect(submitted?.attemptId).toBeTruthy();
    const attemptId = submitted?.attemptId ?? '';
    await controller.rejudge(attemptId, true, '复核确认');
    await controller.rejudge(attemptId, true, '复核确认');
    expect(correctionCalls).toHaveLength(2);
    expect(new Set(correctionCalls).size).toBe(2);
    expect(controller.getState().lastCorrection?.correction.reason).toBe('复核确认');
    expect(controller.getState().correctionError).toBeNull();
    controller.dispose();
  });
});

describe('Practice V2 view rendering', () => {
  it('renders the focus phase A without answer leakage and phase B with four grades', () => {
    const { binding } = focusBindingFixture();
    const promptHtml = renderToStaticMarkup(
      createElement(FocusPracticeView, { practice: binding })
    );
    expect(promptHtml).toContain(`data-testid="${PRACTICE_V2_TEST_IDS.focus}"`);
    expect(promptHtml).toContain('核对答案');
    expect(promptHtml).toContain('返回并暂停');
    expect(promptHtml).not.toContain('参考答案');
    expect(promptHtml).not.toContain('由条件概率定义与全概率分解可得');
    const revealed = {
      ...binding,
      phase: 'revealed' as const
    };
    const revealedHtml = renderToStaticMarkup(
      createElement(FocusPracticeView, { practice: revealed })
    );
    expect(revealedHtml).toContain('参考答案');
    expect(revealedHtml).toContain('1 没想起');
    expect(revealedHtml).toContain('2 模糊·卡壳');
    expect(revealedHtml).toContain('3 想起了');
    expect(revealedHtml).toContain('4 很熟练');
    expect(revealedHtml).toContain('补一句／标错因');
  });

  it('renders the quiet summary with retry, export and return actions', () => {
    const progress = clonePracticeV2Fixture(practiceV2FixturePaperProgress);
    const review = {
      paper: progress.paper,
      meta: progress.meta,
      items: progress.items.map((item) => ({
        ...item,
        attempts: [],
        questionAttempts: [],
        corrections: [],
        timeline: [],
        evidence: {
          questionId: item.questionId,
          paperId: progress.paper.id,
          status: 'missing' as const,
          source: 'none' as const,
          evidenceRevision: 0,
          target: null,
          displayLabel: '暂无来源',
          displayDetail: '',
          safeUrl: null,
          reason: 'not-recorded',
          resolveToken: 'token',
          checkedAt: PRACTICE_V2_FIXTURE_NOW
        }
      })),
      answeredCount: 1,
      correctCount: 1,
      wrongCount: 0,
      totalElapsedMs: 52000,
      hesitantCount: 1,
      gradeDistribution: { 1: 0, 2: 0, 3: 1, 4: 0 },
      primaryRootCause: 'concept_confusion' as const,
      retryQuestionIds: ['q_fixture_answered'],
      completed: true,
      isLegacy: false
    };
    const html = renderToStaticMarkup(
      createElement(SessionSummaryView, {
        review,
        onRetryStuck: noop,
        onExport: noop,
        onBackOverview: noop
      })
    );
    expect(html).toContain('重练本次卡壳 1 题');
    expect(html).toContain('导出练习纸');
    expect(html).toContain('返回概览');
    expect(html).toContain('0:52');
    expect(html).toContain(`data-testid="${PRACTICE_V2_TEST_IDS.summary}"`);
  });
});

describe('Practice V2 stylesheet contract', () => {
  it('scopes every color and radius to theme tokens under .practice-v2', () => {
    const css = readSource('src/renderer/src/styles/practice-v2-focus.css');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/);
    expect(css).not.toMatch(/\bhsla?\(/);
    const selectors = css
      .split('\n')
      .filter((line) => line.includes('{') && !line.trim().startsWith('@'))
      .map((line) => line.trim());
    for (const selector of selectors) {
      expect(selector.startsWith('.practice-v2')).toBe(true);
    }
    expect(css).toContain('var(--color-surface)');
    expect(css).toContain('var(--radius-island)');
    expect(css).not.toMatch(/(^|[,\s])button(\s|,|:)/);
    expect(css).not.toContain('.bucket-card');
    expect(css).not.toContain('.drill-card');
  });
});
