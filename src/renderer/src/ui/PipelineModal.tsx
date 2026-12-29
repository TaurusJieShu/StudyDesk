import '../styles/overlays-polish.css';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import {
  PIPELINE_RUN_STATUS_LABELS,
  PIPELINE_STEP_DESCRIPTIONS,
  PIPELINE_STEP_KINDS,
  PIPELINE_STEP_LABELS,
  PIPELINE_STEP_RUN_STATUS_LABELS,
  PIPELINE_STEP_SHORT_DESCRIPTIONS,
  describePipelinePlan,
  enabledPipelineKinds,
  validatePipelineDefinition,
  validatePipelineForTask,
  type DistillPipelineRecord,
  type PipelineMutationResult,
  type PipelineRunInput,
  type PipelineRunRecord,
  type PipelineRunResult,
  type PipelineSaveInput,
  type PipelineSelfHealAction,
  type PipelineStep,
  type PipelineStepKind,
  type PipelineValidateInput,
  type PipelineValidationIssue,
  type PipelineValidationResult,
  pipelineSelfHealActions
} from '../../../shared/pipeline';
import type { DistillTask } from '../../../shared/tasks';
import { PIPELINE_QUICK_PRESETS } from '../../../shared/distillPolicy';
import { StableActionButton } from './StableActionButton';
import { ArrowLeftIcon, TrashIcon } from './Icons';
import '../styles/pipeline.css';

export interface PipelineModalProps {
  open: boolean;
  onClose: () => void;
  pipelines: DistillPipelineRecord[];
  selectedPipelineId: string | null;
  runs: PipelineRunRecord[];
  tasks: DistillTask[];
  hasLlmConfigured: boolean;
  initialTaskId?: string | null;
  onSavePipeline: (input: PipelineSaveInput) => Promise<PipelineMutationResult>;
  onDeletePipeline: (pipelineId: string) => Promise<PipelineMutationResult>;
  onSelectPipeline: (pipelineId: string) => Promise<PipelineMutationResult>;
  onValidatePipeline?: (input: PipelineValidateInput) => Promise<PipelineValidationResult>;
  onRunPipeline: (input: PipelineRunInput) => Promise<PipelineRunResult>;
  onRetryRun: (runId: string) => Promise<PipelineRunResult>;
  onToast?: (tone: 'info' | 'success' | 'error', text: string) => void;
}

const TASK_STATUS_LABEL: Record<DistillTask['status'], string> = {
  queued: '排队中',
  preparing: '备料中',
  ready_for_agent: '待蒸馏',
  distilled: '已完成',
  failed: '失败',
  cancelled: '已取消'
};

const PRIVATE_DEFAULT_STEPS: PipelineStep[] = [
  { kind: 'transcribe', enabled: true },
  { kind: 'ai_draft', enabled: true },
  { kind: 'write_vault', enabled: false }
];

function cloneSteps(steps: readonly PipelineStep[]): PipelineStep[] {
  return steps.map((step) => ({ kind: step.kind, enabled: step.enabled }));
}

function stepsEqual(left: readonly PipelineStep[], right: readonly PipelineStep[]): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (step, index) => step.kind === right[index]?.kind && step.enabled === right[index]?.enabled
  );
}

function normalizeNameInput(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function makeDefaultSteps(): PipelineStep[] {
  return cloneSteps(PRIVATE_DEFAULT_STEPS);
}

function uniqueSchemeName(pipelines: readonly DistillPipelineRecord[]): string {
  const used = new Set(pipelines.map((pipeline) => pipeline.name.trim().toLowerCase()));
  for (let index = pipelines.length + 1; index < pipelines.length + 1000; index += 1) {
    const candidate = `新方案 ${index}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return '新方案';
}

function formatStamp(iso: string | undefined | null): string {
  if (!iso) return '';
  const text = iso.replace('T', ' ');
  return text.length >= 19 ? text.slice(0, 19) : text;
}

function taskSortWeight(task: DistillTask): number {
  if (task.status === 'ready_for_agent') return 0;
  if (task.status === 'failed') return 1;
  if (task.status === 'preparing' || task.status === 'queued') return 2;
  if (task.status === 'distilled') return 3;
  return 4;
}

function issueKey(issue: PipelineValidationIssue, index: number): string {
  return `${issue.code}-${issue.stepKind ?? 'all'}-${issue.stepIndex ?? index}`;
}

export function PipelineModal({
  open,
  onClose,
  pipelines,
  selectedPipelineId,
  runs,
  tasks,
  hasLlmConfigured,
  initialTaskId,
  onSavePipeline,
  onDeletePipeline,
  onSelectPipeline,
  onValidatePipeline,
  onRunPipeline,
  onRetryRun,
  onToast
}: PipelineModalProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const validateRef = useRef(onValidatePipeline);
  validateRef.current = onValidatePipeline;
  const runInFlightRef = useRef(false);
  const retryInFlightRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const deleteInFlightRef = useRef(false);

  const [draft, setDraft] = useState<{
    id: string | null;
    name: string;
    steps: PipelineStep[];
    dirty: boolean;
  } | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveDone, setSaveDone] = useState(false);
  const [running, setRunning] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [serverValidation, setServerValidation] = useState<{
    key: string;
    result: PipelineValidationResult;
  } | null>(null);

  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  const selectedTaskSig = selectedTask
    ? `${selectedTask.id}:${selectedTask.status}:${selectedTask.packId ?? ''}:${selectedTask.updatedAt}:${selectedTask.pendingAudioChunks ?? 0}:${selectedTask.failedAudioChunks ?? 0}`
    : '';
  const draftKey = draft
    ? JSON.stringify({
        name: draft.name,
        steps: draft.steps,
        taskId: selectedTaskId,
        taskSig: selectedTaskSig,
        llm: hasLlmConfigured
      })
    : '';

  const applyPipeline = (pipeline: DistillPipelineRecord | null | undefined): void => {
    if (!pipeline) {
      setDraft(null);
      return;
    }
    setDraft({
      id: pipeline.id,
      name: pipeline.name,
      steps: cloneSteps(pipeline.steps),
      dirty: false
    });
    setSaveDone(false);
    setConfirmDelete(false);
    setActionError(null);
  };

  const loadSelectedScheme = (): void => {
    const chosen =
      pipelines.find((pipeline) => pipeline.id === selectedPipelineId) ?? pipelines[0] ?? null;
    applyPipeline(chosen);
  };

  useEffect(() => {
    if (!open) return;
    loadSelectedScheme();
    // Reset only when the modal opens or the persisted selection changes.
  }, [open, selectedPipelineId]);

  useEffect(() => {
    if (!open || draft || pipelines.length === 0) return;
    loadSelectedScheme();
  }, [open, draft, pipelines.length]);

  useEffect(() => {
    if (!open) return;
    setSelectedTaskId((current) => {
      if (current && tasks.some((task) => task.id === current)) return current;
      if (initialTaskId && tasks.some((task) => task.id === initialTaskId)) return initialTaskId;
      const ordered = [...tasks].sort(
        (left, right) => taskSortWeight(left) - taskSortWeight(right)
      );
      return ordered[0]?.id ?? '';
    });
  }, [open, tasks, initialTaskId]);

  useEffect(() => {
    if (!open || !draft) return undefined;
    if (typeof window === 'undefined') return undefined;
    const validate = validateRef.current;
    if (!validate) return undefined;
    let alive = true;
    const key = draftKey;
    const timer = window.setTimeout(() => {
      void validate({
        ...(draft.id ? { pipelineId: draft.id } : {}),
        name: draft.name,
        steps: draft.steps,
        ...(selectedTaskId ? { taskId: selectedTaskId } : {})
      })
        .then((result) => {
          if (alive) setServerValidation({ key, result });
        })
        .catch(() => undefined);
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, draftKey, draft?.id]);

  useEffect(() => {
    if (!open) return undefined;
    if (typeof window === 'undefined') return undefined;
    if (typeof document === 'undefined' || !document.body) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const dialog = dialogRef.current;
    const first = dialog?.querySelector<HTMLElement>(
      'input:not([type="hidden"]), select, button:not(:disabled)'
    );
    first?.focus();
  }, [open]);

  const duplicateName = useMemo(() => {
    if (!draft) return false;
    const normalized = normalizeNameInput(draft.name).toLowerCase();
    if (!normalized) return false;
    return pipelines.some(
      (pipeline) => pipeline.id !== draft.id && pipeline.name.trim().toLowerCase() === normalized
    );
  }, [draft, pipelines]);

  const localIssues = useMemo(() => {
    if (!draft) return [];
    const base = { name: draft.name, steps: draft.steps };
    const ctx = {
      llm: { configured: hasLlmConfigured },
      duplicateName
    };
    if (selectedTaskId) {
      return validatePipelineForTask(base, selectedTask, ctx);
    }
    return validatePipelineDefinition(base, ctx);
  }, [draft, hasLlmConfigured, duplicateName, selectedTaskId, selectedTask]);

  const issues =
    serverValidation && serverValidation.key === draftKey
      ? serverValidation.result.issues
      : localIssues;

  const taskRuns = useMemo(
    () =>
      runs
        .filter((run) => run.taskId === selectedTaskId)
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)),
    [runs, selectedTaskId]
  );
  const latestRun = taskRuns[0] ?? null;
  const activeRun = taskRuns.find((run) => run.status === 'running') ?? null;

  const localBusy = saving || running || retrying || deleting;
  const busy = localBusy || Boolean(activeRun);
  const editable = !localBusy;
  const dirty = draft?.dirty === true;
  const savedScheme = draft?.id
    ? (pipelines.find((pipeline) => pipeline.id === draft.id) ?? null)
    : null;
  const draftMatchesSaved =
    Boolean(savedScheme) &&
    !dirty &&
    normalizeNameInput(draft?.name ?? '') === savedScheme!.name &&
    stepsEqual(draft?.steps ?? [], savedScheme!.steps);

  const canRun = Boolean(draft) && Boolean(selectedTaskId) && issues.length === 0 && !busy;
  const selfHealActions = draft ? pipelineSelfHealActions(draft.steps, issues, selectedTask) : [];

  const missingSteps = PIPELINE_STEP_KINDS.filter(
    (kind) => !(draft?.steps ?? []).some((step) => step.kind === kind)
  );

  if (!open || typeof document === 'undefined' || !document.body) return null;

  const updateDraftSteps = (mutate: (steps: PipelineStep[]) => PipelineStep[]): void => {
    setDraft((previous) => {
      if (!previous) return previous;
      setSaveDone(false);
      setConfirmDelete(false);
      setActionError(null);
      return { ...previous, steps: mutate(cloneSteps(previous.steps)), dirty: true };
    });
  };

  const quickStepsFor = (preset: (typeof PIPELINE_QUICK_PRESETS)[number]): PipelineStep[] => [
    { kind: 'transcribe', enabled: preset.transcribe },
    { kind: 'ai_draft', enabled: true },
    { kind: 'write_vault', enabled: preset.writeVault }
  ];

  const savePresetDraft = async (
    current: NonNullable<typeof draft>,
    options: { run?: boolean } = {}
  ): Promise<void> => {
    if (saveInFlightRef.current || runInFlightRef.current || localBusy || activeRun) return;
    const shouldRun = options.run !== false;
    setDraft(current);
    setServerValidation(null);
    setActionError(null);
    saveInFlightRef.current = true;
    runInFlightRef.current = true;
    setSaving(true);
    try {
      const result = await onSavePipeline({
        ...(current.id ? { id: current.id } : {}),
        name: current.name,
        steps: current.steps
      });
      if (!result.ok || !result.pipeline) throw new Error(result.error || '保存方案失败，请重试');
      setDraft({
        id: result.pipeline.id,
        name: result.pipeline.name,
        steps: cloneSteps(result.pipeline.steps),
        dirty: false
      });
      setSaveDone(true);
      const saved = result.pipeline;
      const key = JSON.stringify({
        name: saved.name,
        steps: saved.steps,
        taskId: selectedTaskId,
        taskSig: selectedTaskSig,
        llm: hasLlmConfigured
      });
      const fallbackIssues = validatePipelineForTask(
        { name: saved.name, steps: saved.steps },
        selectedTask,
        { llm: { configured: hasLlmConfigured } }
      );
      const validation = validateRef.current
        ? await validateRef.current({
            pipelineId: saved.id,
            name: saved.name,
            steps: saved.steps,
            ...(selectedTaskId ? { taskId: selectedTaskId } : {})
          })
        : { ok: fallbackIssues.length === 0, issues: fallbackIssues };
      setServerValidation({ key, result: validation });
      if (!shouldRun) {
        onToast?.('success', `已保存方案「${saved.name}」`);
        return;
      }
      if (!selectedTaskId || !validation.ok || validation.issues.length) return;
      setSaving(false);
      setRunning(true);
      const run = await onRunPipeline({
        pipelineId: saved.id,
        taskId: selectedTaskId,
        clientRequestId: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      });
      if (!run.ok) {
        setActionError(run.error || '流水线运行失败');
        if (run.issues?.length)
          setServerValidation({ key, result: { ok: false, issues: run.issues } });
      } else {
        onToast?.(
          'success',
          run.run?.relPath
            ? `流水线完成，已写入 Vault：${run.run.relPath}`
            : '流水线完成（默认私有，未写入 Vault）'
        );
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      runInFlightRef.current = false;
      saveInFlightRef.current = false;
      setSaving(false);
      setRunning(false);
    }
  };

  const saveRecovery = async (
    steps: PipelineStep[],
    options: { run?: boolean } = {}
  ): Promise<void> => {
    if (!draft || saveInFlightRef.current || runInFlightRef.current || localBusy || activeRun)
      return;
    const current = { ...draft, steps: cloneSteps(steps), dirty: true };
    await savePresetDraft(current, options);
  };

  const handleQuickPreset = async (preset: (typeof PIPELINE_QUICK_PRESETS)[number]) => {
    if (!draft || localBusy) return;
    const existing = pipelines.find((pipeline) => pipeline.name === preset.name);
    const steps = quickStepsFor(preset);
    setServerValidation(null);
    setActionError(null);
    await savePresetDraft(
      {
        id: existing?.id ?? null,
        name: preset.name,
        steps,
        dirty: true
      },
      { run: false }
    );
  };

  const handleSave = async (): Promise<void> => {
    if (!draft || saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveDone(false);
    setActionError(null);
    try {
      const result = await onSavePipeline({
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name,
        steps: draft.steps
      });
      if (result.ok && result.pipeline) {
        setDraft({
          id: result.pipeline.id,
          name: result.pipeline.name,
          steps: cloneSteps(result.pipeline.steps),
          dirty: false
        });
        setConfirmDelete(false);
        setSaveDone(true);
        if (result.issues) {
          setServerValidation({
            key: JSON.stringify({
              name: result.pipeline.name,
              steps: result.pipeline.steps,
              taskId: selectedTaskId,
              taskSig: selectedTaskSig,
              llm: hasLlmConfigured
            }),
            result: { ok: result.issues.length === 0, issues: result.issues }
          });
        }
        onToast?.('success', `已保存方案「${result.pipeline.name}」`);
      } else {
        const message = result.error || '保存方案失败';
        setActionError(message);
        if (result.issues?.length) {
          setServerValidation({
            key: draftKey,
            result: {
              ok: false,
              issues: result.issues,
              llmConfigured: hasLlmConfigured
            }
          });
        }
        onToast?.('error', message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      onToast?.('error', message);
    } finally {
      saveInFlightRef.current = false;
      setSaving(false);
    }
  };

  const handleNewScheme = (): void => {
    if (localBusy) return;
    setDraft({
      id: null,
      name: uniqueSchemeName(pipelines),
      steps: makeDefaultSteps(),
      dirty: true
    });
    setSaveDone(false);
    setConfirmDelete(false);
    setActionError(null);
    setServerValidation(null);
  };

  const handleSelectScheme = (pipelineId: string): void => {
    const scheme = pipelines.find((pipeline) => pipeline.id === pipelineId) ?? null;
    if (!scheme) return;
    applyPipeline(scheme);
    void onSelectPipeline(pipelineId)
      .then((result) => {
        if (!result.ok) onToast?.('error', result.error || '切换方案失败');
      })
      .catch((error: unknown) => {
        onToast?.('error', error instanceof Error ? error.message : String(error));
      });
  };

  const handleDeleteScheme = async (): Promise<void> => {
    if (!draft?.id || deleteInFlightRef.current || localBusy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    deleteInFlightRef.current = true;
    setDeleting(true);
    setActionError(null);
    try {
      const result = await onDeletePipeline(draft.id);
      if (!result.ok) {
        setActionError(result.error || '删除方案失败');
        onToast?.('error', result.error || '删除方案失败');
        setConfirmDelete(false);
        return;
      }
      const nextPipelines = result.pipelines ?? [];
      const next =
        nextPipelines.find((pipeline) => pipeline.id === result.selectedPipelineId) ??
        nextPipelines[0] ??
        null;
      applyPipeline(next);
      setSaveDone(false);
      onToast?.('success', '已删除方案');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      onToast?.('error', message);
    } finally {
      deleteInFlightRef.current = false;
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const handleRun = async (): Promise<void> => {
    if (!canRun || busy || !draft || runInFlightRef.current || retryInFlightRef.current) return;
    runInFlightRef.current = true;
    setRunning(true);
    setActionError(null);
    try {
      let pipelineId = draft.id;
      if (!draftMatchesSaved || !pipelineId) {
        const saved = await onSavePipeline({
          ...(pipelineId ? { id: pipelineId } : {}),
          name: draft.name,
          steps: draft.steps
        });
        if (!saved.ok || !saved.pipeline)
          throw new Error(saved.error || '保存方案失败，未开始运行');
        pipelineId = saved.pipeline.id;
        setDraft({
          id: saved.pipeline.id,
          name: saved.pipeline.name,
          steps: cloneSteps(saved.pipeline.steps),
          dirty: false
        });
      }
      const result = await onRunPipeline({
        pipelineId,
        taskId: selectedTaskId,
        clientRequestId: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      });
      if (result.ok) {
        const label = result.run?.relPath
          ? `流水线完成，已写入 Vault：${result.run.relPath}`
          : '流水线完成（默认私有，未写入 Vault）';
        onToast?.('success', label);
      } else {
        const message = result.error || '流水线运行失败';
        setActionError(message);
        if (result.issues?.length) {
          setServerValidation({
            key: draftKey,
            result: { ok: false, issues: result.issues, llmConfigured: hasLlmConfigured }
          });
        }
        onToast?.('error', message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      onToast?.('error', message);
    } finally {
      runInFlightRef.current = false;
      setRunning(false);
    }
  };

  const handleRetry = async (): Promise<void> => {
    if (!latestRun || retryInFlightRef.current || busy) return;
    if (latestRun.status !== 'failed' && latestRun.status !== 'interrupted') return;
    retryInFlightRef.current = true;
    setRetrying(true);
    setActionError(null);
    try {
      const result = await onRetryRun(latestRun.id);
      if (result.ok) {
        const label = result.run?.relPath
          ? `重试完成，已写入 Vault：${result.run.relPath}`
          : '重试完成';
        onToast?.('success', label);
      } else {
        const message = result.error || '重试失败';
        setActionError(message);
        if (result.issues?.length) {
          setServerValidation({
            key: draftKey,
            result: { ok: false, issues: result.issues, llmConfigured: hasLlmConfigured }
          });
        }
        onToast?.('error', message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionError(message);
      onToast?.('error', message);
    } finally {
      retryInFlightRef.current = false;
      setRetrying(false);
    }
  };

  const moveStep = (index: number, direction: -1 | 1): void => {
    if (!editable) return;
    updateDraftSteps((steps) => {
      const target = index + direction;
      if (target < 0 || target >= steps.length) return steps;
      const next = [...steps];
      const [moved] = next.splice(index, 1);
      if (moved) next.splice(target, 0, moved);
      return next;
    });
  };

  const toggleStep = (kind: PipelineStepKind, enabled: boolean): void => {
    if (!editable) return;
    updateDraftSteps((steps) =>
      steps.map((step) => (step.kind === kind ? { ...step, enabled } : step))
    );
  };

  const removeStep = (kind: PipelineStepKind): void => {
    if (!editable) return;
    updateDraftSteps((steps) => steps.filter((step) => step.kind !== kind));
  };

  const addStep = (kind: PipelineStepKind): void => {
    if (!editable) return;
    updateDraftSteps((steps) =>
      steps.some((step) => step.kind === kind) ? steps : [...steps, { kind, enabled: true }]
    );
  };

  const writeEnabled = enabledPipelineKinds(draft?.steps ?? []).includes('write_vault');
  const plan = describePipelinePlan(draft?.steps ?? []);
  const runButtonPhase = running || activeRun ? 'busy' : 'idle';

  return createPortal(
    <div
      className="sa-overlay-veil pipeline-overlay"
      role="presentation"
      data-testid="pipeline-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="sa-overlay-card pipeline-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="一键蒸馏流水线"
        data-testid="pipeline-modal"
      >
        <div className="sa-overlay-head pipeline-head">
          <div>
            <h2 className="sa-overlay-title">一键蒸馏流水线</h2>
            <p className="sa-overlay-subtitle">
              命名并保存多条方案，按顺序等待每一步真实完成。默认只生成私有初稿；只有明确开启「写入
              Vault」才会自动入库，且每课只写一份、不覆盖、不重复、不写旧稿。
            </p>
          </div>
          <StableActionButton
            className="ghost-button compact"
            idleLabel="关闭"
            onClick={onClose}
            data-testid="pipeline-close"
          />
        </div>

        <div className="pipeline-body">
          <div
            className="pipeline-quick-schemes"
            role="group"
            aria-label="快捷预设（保存当前方案，不立即运行）"
          >
            {PIPELINE_QUICK_PRESETS.map((preset) => {
              const steps = quickStepsFor(preset);
              const pressed =
                normalizeNameInput(draft?.name ?? '') === preset.name &&
                stepsEqual(draft?.steps ?? [], steps);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="paper-button compact pipeline-quick-pill"
                  disabled={!editable}
                  title={preset.description}
                  aria-pressed={pressed}
                  onClick={() => void handleQuickPreset(preset)}
                  data-testid={`pipeline-quick-${preset.id}`}
                >
                  {preset.name}
                </button>
              );
            })}
          </div>
          <p className="pipeline-quick-hint" data-testid="pipeline-quick-hint">
            三颗快捷预设互斥：点击即切换步骤并保存为当前方案（不运行）；自行命名的方案在下方「自定义与管理方案」中管理。
          </p>
          <details className="pipeline-management">
            <summary>
              自定义与管理方案
              {pipelines.length > 0 ? `（已保存 ${pipelines.length}）` : ''}
            </summary>
            <div className="pipeline-scheme-bar">
              {pipelines.length > 0 ? (
                <div
                  className="pipeline-saved-schemes"
                  role="group"
                  aria-label="已保存的自定义方案"
                  data-testid="pipeline-saved-schemes"
                >
                  {pipelines.map((pipeline) => (
                    <button
                      key={pipeline.id}
                      type="button"
                      className="ghost-button compact pipeline-saved-scheme"
                      aria-pressed={pipeline.id === draft?.id}
                      disabled={!editable}
                      onClick={() => handleSelectScheme(pipeline.id)}
                      data-testid={`pipeline-saved-${pipeline.id}`}
                    >
                      {pipeline.name}
                    </button>
                  ))}
                </div>
              ) : null}
              <label className="pipeline-field">
                <span>选择方案</span>
                <select
                  className="paper-select"
                  value={draft?.id ?? ''}
                  disabled={!editable || pipelines.length === 0}
                  onChange={(event) => handleSelectScheme(event.target.value)}
                  data-testid="pipeline-select"
                >
                  {!draft?.id ? <option value="">新方案（未保存）</option> : null}
                  {pipelines.map((pipeline) => (
                    <option key={pipeline.id} value={pipeline.id}>
                      {pipeline.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pipeline-field pipeline-name-field">
                <span>方案名称</span>
                <input
                  className="paper-input"
                  type="text"
                  value={draft?.name ?? ''}
                  maxLength={64}
                  placeholder="例如：睡前私有初稿"
                  disabled={!editable}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((previous) =>
                      previous ? { ...previous, name: value, dirty: true } : previous
                    );
                    setSaveDone(false);
                    setConfirmDelete(false);
                    setActionError(null);
                  }}
                  data-testid="pipeline-name-input"
                />
              </label>
              <div className="pipeline-scheme-actions">
                <StableActionButton
                  className="paper-button compact"
                  idleLabel="新建方案"
                  disabled={!editable}
                  onClick={handleNewScheme}
                  data-testid="pipeline-new"
                />
                <StableActionButton
                  className="paper-button compact"
                  idleLabel={confirmDelete ? '确认删除？' : '删除方案'}
                  busyLabel="删除中…"
                  reserveLabels={['删除方案', '确认删除？']}
                  phase={deleting ? 'busy' : 'idle'}
                  disabled={
                    !editable ||
                    !draft?.id ||
                    pipelines.length <= 1 ||
                    (activeRun !== null && activeRun.pipelineId === draft.id)
                  }
                  onClick={() => void handleDeleteScheme()}
                  data-testid="pipeline-delete"
                />
              </div>
            </div>
            {confirmDelete ? (
              <p className="pipeline-confirm-note" role="alert">
                再次点击「删除方案」确认删除当前方案（不会删除已写入 Vault 的笔记）。
              </p>
            ) : null}

            <div className="pipeline-save-row">
              <StableActionButton
                className="paper-button primary compact"
                idleLabel="保存方案"
                busyLabel="保存中…"
                doneLabel="已保存"
                failedLabel="保存失败"
                phase={saving ? 'busy' : saveDone ? 'done' : 'idle'}
                disabled={!editable || !draft}
                onClick={() => void handleSave()}
                data-testid="pipeline-save"
              />
              <span className="pipeline-dirty-hint" data-testid="pipeline-dirty-hint">
                {!draft
                  ? '暂无方案'
                  : !draft.id
                    ? '新方案尚未保存'
                    : draftMatchesSaved
                      ? '已保存'
                      : '有未保存修改（运行时自动保存）'}
              </span>
            </div>

            <section className="pipeline-section" aria-label="步骤编排">
              <div className="pipeline-section-head">
                <h3>步骤（按顺序执行，等待上一步真实完成）</h3>
                <span className="pipeline-plan-pill" data-testid="pipeline-plan">
                  {plan}
                </span>
              </div>
              <ol className="pipeline-step-list" data-testid="pipeline-steps">
                {(draft?.steps ?? []).map((step, index) => (
                  <li
                    key={step.kind}
                    className={`pipeline-step${step.enabled ? '' : ' is-disabled'}`}
                    data-step-kind={step.kind}
                    data-testid={`pipeline-step-${step.kind}`}
                  >
                    <span className="pipeline-step-index mono">{index + 1}</span>
                    <label className="pipeline-step-toggle">
                      <input
                        type="checkbox"
                        checked={step.enabled}
                        disabled={!editable}
                        onChange={(event) => toggleStep(step.kind, event.target.checked)}
                        data-testid={`pipeline-step-toggle-${step.kind}`}
                      />
                      <span>{step.enabled ? '启用' : '停用'}</span>
                    </label>
                    <div className="pipeline-step-copy">
                      <div className="pipeline-step-title">
                        <strong>{PIPELINE_STEP_LABELS[step.kind]}</strong>
                        <span className="pipeline-step-short">
                          {PIPELINE_STEP_SHORT_DESCRIPTIONS[step.kind]}
                        </span>
                      </div>
                      <p>{PIPELINE_STEP_DESCRIPTIONS[step.kind]}</p>
                    </div>
                    <div className="pipeline-step-actions">
                      <button
                        type="button"
                        className="pipeline-mini-btn"
                        disabled={!editable || index === 0}
                        onClick={() => moveStep(index, -1)}
                        aria-label={`上移 ${PIPELINE_STEP_LABELS[step.kind]}`}
                        data-testid={`pipeline-step-up-${step.kind}`}
                      >
                        <ArrowLeftIcon size={14} className="pipeline-arrow-up" />
                      </button>
                      <button
                        type="button"
                        className="pipeline-mini-btn"
                        disabled={!editable || index === (draft?.steps.length ?? 1) - 1}
                        onClick={() => moveStep(index, 1)}
                        aria-label={`下移 ${PIPELINE_STEP_LABELS[step.kind]}`}
                        data-testid={`pipeline-step-down-${step.kind}`}
                      >
                        <ArrowLeftIcon size={14} className="pipeline-arrow-down" />
                      </button>
                      <button
                        type="button"
                        className="pipeline-mini-btn danger"
                        disabled={!editable}
                        onClick={() => removeStep(step.kind)}
                        aria-label={`移除 ${PIPELINE_STEP_LABELS[step.kind]}`}
                        data-testid={`pipeline-step-remove-${step.kind}`}
                      >
                        <TrashIcon size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
              {missingSteps.length > 0 ? (
                <div className="pipeline-add-row">
                  <span>添加步骤：</span>
                  {missingSteps.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className="paper-button compact"
                      disabled={!editable || !draft}
                      onClick={() => addStep(kind)}
                      data-testid={`pipeline-step-add-${kind}`}
                    >
                      + {PIPELINE_STEP_LABELS[kind]}
                    </button>
                  ))}
                </div>
              ) : null}
            </section>
          </details>

          {writeEnabled ? (
            <div
              className="pipeline-write-warning"
              role="note"
              data-testid="pipeline-write-warning"
            >
              <strong>已明确开启「写入 Vault」：</strong>
              运行后只会把本轮刚生成的私有初稿写入每课一份自由笔记；若同名笔记已存在、任务已有成品笔记或初稿版本已变化，会停止并报错，不会静默覆盖、重复写入或误写旧稿。写入成功后会校验成品并把任务标记为已完成。
            </div>
          ) : (
            <div className="pipeline-private-note" role="note" data-testid="pipeline-private-note">
              <strong>默认私有：</strong>当前方案不会写入
              Vault，只生成应用私有草稿，仍可在队列中手动审阅后发布。
            </div>
          )}

          <section className="pipeline-section" aria-label="目标任务">
            <div className="pipeline-section-head">
              <h3>目标任务</h3>
              {selectedTask ? (
                <span className="pipeline-task-meta">
                  <span className={`status-badge is-${selectedTask.status}`}>
                    {TASK_STATUS_LABEL[selectedTask.status]}
                  </span>
                  <span className="mono">
                    帧 {selectedTask.frameCount} · 转写 {selectedTask.segmentCount} · 待转写{' '}
                    {(selectedTask.pendingAudioChunks ?? 0) + (selectedTask.failedAudioChunks ?? 0)}
                  </span>
                </span>
              ) : null}
            </div>
            {tasks.length === 0 ? (
              <p className="pipeline-empty">
                任务队列为空。请先在「蒸馏池」提交本地视频、链接或摘录入池。
              </p>
            ) : (
              <select
                className="paper-select pipeline-task-select"
                value={selectedTaskId}
                disabled={!editable}
                onChange={(event) => setSelectedTaskId(event.target.value)}
                aria-label="选择目标任务"
                data-testid="pipeline-task-select"
              >
                {[...tasks]
                  .sort((left, right) => taskSortWeight(left) - taskSortWeight(right))
                  .map((task) => (
                    <option key={task.id} value={task.id}>
                      [{TASK_STATUS_LABEL[task.status]}] {task.title || task.lesson || task.id}
                    </option>
                  ))}
              </select>
            )}
          </section>

          <section
            className={`pipeline-validation${issues.length > 0 ? ' has-issues' : ' is-ok'}`}
            aria-live="polite"
            data-testid="pipeline-validation"
          >
            <div className="pipeline-validation-head">
              <strong>{issues.length > 0 ? '前置条件未通过' : '前置条件通过'}</strong>
              <span className="mono">{plan}</span>
            </div>
            {issues.length > 0 ? (
              <ul className="pipeline-issue-list">
                {issues.map((issue, index) => (
                  <li key={issueKey(issue, index)} data-testid="pipeline-issue">
                    {issue.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pipeline-validation-copy">
                {writeEnabled
                  ? '将按顺序执行并等待每步完成；写入 Vault 是显式选择的步骤，每课一份、不覆盖、不重复、不写旧稿。'
                  : '将按顺序执行并等待每步完成；本方案只生成私有初稿，不会自动写入 Vault。'}
              </p>
            )}
            {issues.length > 0 && selfHealActions.length > 0 ? (
              <div className="pipeline-self-heal" data-testid="pipeline-self-heal">
                <strong>一键自救：</strong>
                {selfHealActions.map((action: PipelineSelfHealAction) => (
                  <button
                    key={action.id}
                    type="button"
                    className="paper-button compact"
                    disabled={!editable || !draft}
                    onClick={() => void saveRecovery(action.steps)}
                    data-testid={`pipeline-heal-${action.id}`}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            ) : null}
            {dirty ? <p className="pipeline-action-hint">运行时会先保存当前方案。</p> : null}
            {actionError ? (
              <p className="pipeline-action-error" role="alert" data-testid="pipeline-action-error">
                {actionError}
              </p>
            ) : null}
          </section>

          {latestRun ? (
            <section
              className={`pipeline-run-card is-${latestRun.status}`}
              aria-label="最近运行"
              data-testid="pipeline-latest-run"
            >
              <div className="pipeline-run-head">
                <div>
                  <h3>最近运行</h3>
                  <p className="pipeline-run-sub">
                    {latestRun.pipelineName} · {formatStamp(latestRun.createdAt)}
                    {taskRuns.length > 1 ? ` · 共 ${taskRuns.length} 条记录` : ''}
                  </p>
                </div>
                <span
                  className={`status-badge is-run-${latestRun.status}`}
                  data-testid="pipeline-run-status"
                >
                  {PIPELINE_RUN_STATUS_LABELS[latestRun.status]}
                </span>
              </div>
              <ol className="pipeline-run-steps">
                {latestRun.stepRuns.map((stepRun) => (
                  <li
                    key={`${latestRun.id}-${stepRun.index}`}
                    className={`pipeline-run-step is-${stepRun.status}`}
                    data-testid={`pipeline-run-step-${stepRun.kind}`}
                  >
                    <span className="pipeline-run-step-index mono">{stepRun.index + 1}</span>
                    <strong>{PIPELINE_STEP_LABELS[stepRun.kind]}</strong>
                    <span className={`pipeline-step-status is-${stepRun.status}`}>
                      {PIPELINE_STEP_RUN_STATUS_LABELS[stepRun.status]}
                    </span>
                    <span className="pipeline-run-step-message">
                      {stepRun.error || stepRun.message || ''}
                    </span>
                  </li>
                ))}
              </ol>
              {latestRun.error ? (
                <p className="pipeline-run-error" role="alert">
                  {latestRun.error}
                </p>
              ) : null}
              <div className="pipeline-run-foot">
                {latestRun.relPath ? (
                  <span className="pipeline-run-path mono">Vault: {latestRun.relPath}</span>
                ) : latestRun.draftHash ? (
                  <span className="pipeline-run-path mono">
                    私有初稿版本：{latestRun.draftHash.slice(0, 12)}（未写入 Vault）
                  </span>
                ) : (
                  <span />
                )}
                {latestRun.status === 'failed' || latestRun.status === 'interrupted' ? (
                  <StableActionButton
                    className="paper-button compact"
                    idleLabel="重试失败步骤"
                    busyLabel="重试中…"
                    phase={retrying ? 'busy' : 'idle'}
                    disabled={busy}
                    onClick={() => void handleRetry()}
                    data-testid="pipeline-retry"
                  />
                ) : null}
              </div>
            </section>
          ) : (
            <p className="pipeline-empty pipeline-no-run">该任务还没有流水线运行记录。</p>
          )}
        </div>
        <div className="pipeline-run-row">
          <StableActionButton
            className="paper-button primary compact"
            idleLabel="立即运行"
            busyLabel="流水线运行中…"
            doneLabel="已完成"
            failedLabel="运行失败"
            phase={runButtonPhase}
            disabled={!canRun}
            onClick={() => void handleRun()}
            data-testid="pipeline-run"
          />
          <span className="pipeline-run-hint">
            {activeRun
              ? `正在执行第 ${(activeRun.currentStepIndex ?? 0) + 1}/${activeRun.stepRuns.length} 步…`
              : draft?.id
                ? issues.length > 0
                  ? '请先修复上述前置条件'
                  : '按顺序逐步执行，每步确认完成后才进入下一步'
                : '运行时会先保存方案'}
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
}
