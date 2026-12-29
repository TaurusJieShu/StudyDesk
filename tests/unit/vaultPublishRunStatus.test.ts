import { describe, expect, it } from 'vitest';
import {
  assessVaultPublishRuns,
  isActiveVaultPublishRun,
  isVaultWritePhaseRun
} from '../../src/main/vaultPublishRunStatus';

describe('active vault publishing runs', () => {
  it.each(['running', 'queued', 'failed', 'interrupted', 'completed'])(
    'classifies %s',
    (status) => {
      const run = { taskId: 't', status, steps: [{ kind: 'write_vault' }] };
      expect(isActiveVaultPublishRun(run, 't')).toBe(['running', 'queued'].includes(status));
      expect(isActiveVaultPublishRun(run, 'other')).toBe(false);
    }
  );
  it('ignores runs that cannot publish and treats missing steps conservatively', () => {
    expect(isActiveVaultPublishRun({ taskId: 't', status: 'running', steps: [] }, 't')).toBe(false);
    expect(isActiveVaultPublishRun({ taskId: 't', status: 'queued' }, 't')).toBe(true);
    expect(
      isActiveVaultPublishRun(
        { taskId: 't', status: 'running', steps: [{ kind: 'write_vault', enabled: false }] },
        't'
      )
    ).toBe(false);
  });
});

describe('isVaultWritePhaseRun — only a live write_vault step locks notes', () => {
  const writeSteps = [
    { kind: 'transcribe', enabled: true },
    { kind: 'ai_draft', enabled: true },
    { kind: 'write_vault', enabled: true }
  ];

  it('is true only while the live run is executing its write_vault step', () => {
    expect(
      isVaultWritePhaseRun(
        {
          taskId: 'task-1',
          status: 'running',
          currentStepIndex: 2,
          steps: writeSteps,
          stepRuns: [
            { kind: 'transcribe', status: 'succeeded' },
            { kind: 'ai_draft', status: 'succeeded' },
            { kind: 'write_vault', status: 'running' }
          ]
        },
        'task-1'
      )
    ).toBe(true);
    // Transcribing/drafting is not writing the Vault.
    expect(
      isVaultWritePhaseRun(
        {
          taskId: 'task-1',
          status: 'running',
          currentStepIndex: 0,
          steps: writeSteps,
          stepRuns: [
            { kind: 'transcribe', status: 'running' },
            { kind: 'ai_draft', status: 'pending' },
            { kind: 'write_vault', status: 'pending' }
          ]
        },
        'task-1'
      )
    ).toBe(false);
  });

  it('ignores historical, terminal and other-task runs', () => {
    for (const status of ['succeeded', 'failed', 'interrupted']) {
      expect(
        isVaultWritePhaseRun(
          {
            taskId: 'task-1',
            status,
            currentStepIndex: 2,
            steps: writeSteps,
            stepRuns: [{ kind: 'write_vault', status: 'succeeded' }]
          },
          'task-1'
        )
      ).toBe(false);
    }
    expect(
      isVaultWritePhaseRun(
        {
          taskId: 'other-task',
          status: 'running',
          currentStepIndex: 2,
          steps: writeSteps,
          stepRuns: [{ kind: 'write_vault', status: 'running' }]
        },
        'task-1'
      )
    ).toBe(false);
  });
});

const HASH = 'a'.repeat(64);

function publishRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'run-1',
    taskId: 'task-1',
    pipelineId: 'pipeline-1',
    status: 'failed',
    packId: 'pack-1',
    generationSeq: 2,
    draftHash: HASH,
    relPath: 'notes/a.md',
    steps: [{ kind: 'write_vault', enabled: true }],
    stepRuns: [
      {
        kind: 'write_vault',
        status: 'failed',
        draftHash: HASH,
        draftGenerationSeq: 2,
        relPath: 'notes/a.md'
      }
    ],
    ...overrides
  };
}

describe('assessVaultPublishRuns — strict stale-lock fail-closed evaluation', () => {
  it('marks running/queued write_vault runs active and ignores non-publishing runs', () => {
    expect(
      assessVaultPublishRuns([publishRun({ status: 'running' })], { taskId: 'task-1' })
    ).toEqual({ active: true, pending: true, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'queued' })], { taskId: 'task-1' })
    ).toEqual({ active: true, pending: true, malformed: false });
    expect(
      assessVaultPublishRuns(
        [publishRun({ status: 'running', steps: [{ kind: 'write_vault', enabled: false }] })],
        { taskId: 'task-1' }
      )
    ).toEqual({ active: false, pending: false, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'running' })], { taskId: 'other-task' })
    ).toEqual({ active: false, pending: false, malformed: false });
  });

  it.each([
    ['non-object record', null],
    ['missing taskId', { status: 'failed', steps: [{ kind: 'write_vault' }] }],
    ['unknown status', publishRun({ status: 'mystery' })],
    ['empty steps', publishRun({ steps: [] })],
    ['missing steps', publishRun({ steps: undefined })],
    ['malformed step', publishRun({ steps: ['write_vault'] })],
    ['malformed stepRuns', publishRun({ stepRuns: 'not-an-array' })],
    ['succeeded without succeeded write_vault', publishRun({ status: 'succeeded' })]
  ])('fails closed on %s', (_label, run) => {
    expect(assessVaultPublishRuns([run], { taskId: 'task-1' })).toEqual({
      active: true,
      pending: true,
      malformed: true
    });
  });

  it('blocks unresolved failed/interrupted runs, including null/unknown tasks', () => {
    expect(
      assessVaultPublishRuns([publishRun({ status: 'failed' })], {
        taskId: 'task-1',
        taskStatus: 'failed'
      })
    ).toEqual({ active: false, pending: true, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'interrupted' })], {
        taskId: 'task-1',
        taskStatus: 'failed'
      })
    ).toEqual({ active: false, pending: true, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'failed' })], {
        taskId: 'task-1',
        taskStatus: null
      })
    ).toEqual({ active: false, pending: true, malformed: false });
    // A distilled task still cannot mask a retryable failed run.
    expect(
      assessVaultPublishRuns([publishRun({ status: 'failed' })], {
        taskId: 'task-1',
        taskStatus: 'distilled'
      })
    ).toEqual({ active: false, pending: true, malformed: false });
  });

  it('allows only explicitly abandoned historical failures to stop blocking', () => {
    expect(
      assessVaultPublishRuns([publishRun({ status: 'failed', abandoned: true })], {
        taskId: 'task-1',
        taskStatus: 'failed'
      })
    ).toEqual({ active: false, pending: false, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'failed', recoveryAbandoned: true })], {
        taskId: 'task-1',
        taskStatus: 'failed'
      })
    ).toEqual({ active: false, pending: false, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'cancelled' })], {
        taskId: 'task-1',
        taskStatus: 'failed'
      })
    ).toEqual({ active: false, pending: false, malformed: false });
    expect(
      assessVaultPublishRuns([publishRun({ status: 'interrupted' })], {
        taskId: 'task-1',
        taskStatus: 'cancelled'
      })
    ).toEqual({ active: false, pending: false, malformed: false });
  });

  it('treats a same-generation success as superseding an old failed run only when the intent is bound to it', () => {
    const failed = publishRun({ id: 'run-old', status: 'failed' });
    const success = publishRun({
      id: 'run-new',
      status: 'succeeded',
      stepRuns: [
        {
          kind: 'write_vault',
          status: 'succeeded',
          draftHash: HASH,
          draftGenerationSeq: 2,
          relPath: 'notes/a.md'
        }
      ]
    });
    const intent = {
      taskId: 'task-1',
      runId: 'run-new',
      pipelineId: 'pipeline-1',
      packId: 'pack-1',
      generationSeq: 2,
      draftHash: HASH,
      relPath: 'notes/a.md',
      receipt: { fileHash: 'b'.repeat(64) }
    };
    expect(
      assessVaultPublishRuns([failed, success], {
        taskId: 'task-1',
        taskStatus: 'failed',
        intent
      })
    ).toEqual({ active: false, pending: false, malformed: false });

    // Intent still bound to the failed run: do not let an unrelated success unlock it.
    expect(
      assessVaultPublishRuns([failed, success], {
        taskId: 'task-1',
        taskStatus: 'failed',
        intent: { ...intent, runId: 'run-old' }
      })
    ).toEqual({ active: false, pending: true, malformed: false });

    // Different generation/draft is not a same-generation replacement.
    const differentGeneration = publishRun({
      id: 'run-new',
      status: 'succeeded',
      generationSeq: 3,
      stepRuns: [
        {
          kind: 'write_vault',
          status: 'succeeded',
          draftHash: HASH,
          draftGenerationSeq: 3,
          relPath: 'notes/a.md'
        }
      ]
    });
    expect(
      assessVaultPublishRuns([failed, differentGeneration], {
        taskId: 'task-1',
        taskStatus: 'failed',
        intent
      })
    ).toEqual({ active: false, pending: true, malformed: false });
  });
});
