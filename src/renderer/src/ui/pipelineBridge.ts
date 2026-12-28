import type {
  PipelineMutationResult,
  PipelineRunInput,
  PipelineRunResult,
  PipelineSaveInput,
  PipelineValidateInput,
  PipelineValidationResult
} from '../../../shared/pipeline';

const NOT_READY = '一键流水线接口尚未就绪';

function api(): Window['studydesk'] | undefined {
  return typeof window !== 'undefined' ? window.studydesk : undefined;
}

export const pipelineBridge = {
  async save(input: PipelineSaveInput): Promise<PipelineMutationResult> {
    const current = api();
    if (!current?.savePipeline) return { ok: false, error: NOT_READY };
    return current.savePipeline(input);
  },
  async remove(pipelineId: string): Promise<PipelineMutationResult> {
    const current = api();
    if (!current?.deletePipeline) return { ok: false, error: NOT_READY };
    return current.deletePipeline(pipelineId);
  },
  async select(pipelineId: string): Promise<PipelineMutationResult> {
    const current = api();
    if (!current?.selectPipeline) return { ok: false, error: NOT_READY };
    return current.selectPipeline(pipelineId);
  },
  async validate(input: PipelineValidateInput): Promise<PipelineValidationResult> {
    const current = api();
    if (!current?.validatePipeline) {
      return { ok: false, issues: [{ code: 'invalid_steps', message: NOT_READY }] };
    }
    return current.validatePipeline(input);
  },
  async run(input: PipelineRunInput): Promise<PipelineRunResult> {
    const current = api();
    if (!current?.runPipeline) return { ok: false, error: NOT_READY };
    return current.runPipeline(input);
  },
  async retry(runId: string): Promise<PipelineRunResult> {
    const current = api();
    if (!current?.retryPipelineRun) return { ok: false, error: NOT_READY };
    return current.retryPipelineRun(runId);
  }
};
