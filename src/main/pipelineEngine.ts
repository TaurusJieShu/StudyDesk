import fs from 'node:fs';
import path from 'node:path';
import type { VideoDistillServiceApi } from '../core/contracts';
import type { NotesVault } from '../entities/notes/notesVault';
import type { DistillPipelineEngine } from '../plugins/video-distill/pipelineService';
import type { PipelineLlmStatus, PipelineVaultTarget } from '../shared/pipeline';
import type { StudyDeskSettings } from '../shared/settings';
import type { DistillTask, DistillTaskActionResult } from '../shared/tasks';
import { defaultDraftsDir } from '../plugins/video-distill/aiDraft';
import { createVaultPublishRecoveryHooks } from '../plugins/video-distill/vaultPublishJournal';

export interface MainPipelineEngineDeps {
  getService: () => VideoDistillServiceApi | null;
  getTask: (taskId: string) => DistillTask | null;
  updateTaskProgressLabel?: (taskId: string, label: string) => void;
  restoreTaskStatus?: (taskId: string) => void;
  restoreTaskFailureStatus?: (taskId: string, error: string | null) => void;
  markDistilled: (
    taskId: string,
    expectedPackId?: string | null,
    expectedDraftHash?: string
  ) => DistillTaskActionResult | Promise<DistillTaskActionResult>;
  notesVault: NotesVault;
  storeRoot?: string;
  draftsDir?: string;
  getSettings: () => StudyDeskSettings;
  onVaultWritten?: () => void;
}

export function resolvePipelineLlmStatus(settings: StudyDeskSettings): PipelineLlmStatus {
  const llm = settings.llm;
  if (!llm.enabled) {
    return {
      configured: false,
      message:
        '未启用 AI 模型：请在「设置 → AI 模型与蒸馏」开启并配置 OpenAI 兼容接口（仅「转写」步骤不需要模型）'
    };
  }
  if (!llm.baseUrl.trim()) {
    return {
      configured: false,
      message:
        'AI 模型 Base URL 未配置：请在「设置 → AI 模型与蒸馏」填写（仅「转写」步骤不需要模型）'
    };
  }
  if (!llm.apiKey.trim()) {
    return {
      configured: false,
      message:
        'AI 模型 API Key 未配置：请在「设置 → AI 模型与蒸馏」填写（仅「转写」步骤不需要模型）'
    };
  }
  if (!llm.model.trim()) {
    return {
      configured: false,
      message: 'AI 模型名称未配置：请在「设置 → AI 模型与蒸馏」填写（仅「转写」步骤不需要模型）'
    };
  }
  return { configured: true };
}

function vaultTargetForTask(
  notesVault: NotesVault,
  task: Pick<DistillTask, 'subject' | 'course' | 'lesson' | 'title'>
): PipelineVaultTarget | null {
  try {
    const subject = task.subject.trim() || '未分类';
    const course = task.course.trim() || '未命名课程';
    const lesson = task.lesson.trim() || task.title.trim() || '未命名讲次';
    const relPath = notesVault.noteRelPath(subject, course, lesson, 'other');
    const absPath = path.join(notesVault.root, ...relPath.split('/'));
    return { relPath, exists: fs.existsSync(absPath) };
  } catch {
    return null;
  }
}

/**
 * Bridges the independent pipeline orchestrator to the live video-distill
 * service, task store, settings and Vault. Keeping this adapter in main lets
 * the pipeline service be exercised with an isolated fake engine in tests.
 */
export function createMainPipelineEngine(deps: MainPipelineEngineDeps): DistillPipelineEngine {
  const draftsDir = deps.draftsDir ?? (deps.storeRoot ? defaultDraftsDir(deps.storeRoot) : null);
  const getMaterialVersion = (task: DistillTask): string | null => {
    const service = deps.getService() as
      | (VideoDistillServiceApi & { getDraftMaterialVersion?: (t: DistillTask) => string | null })
      | null;
    if (!service || typeof service.getDraftMaterialVersion !== 'function') return null;
    try {
      return service.getDraftMaterialVersion(task);
    } catch {
      return null;
    }
  };
  const journalHooks = draftsDir
    ? createVaultPublishRecoveryHooks({
        draftsDir,
        vault: deps.notesVault,
        getTask: deps.getTask,
        getMaterialVersion
      })
    : null;
  return {
    getTask: (taskId) => deps.getTask(taskId),
    getLlmStatus: () => resolvePipelineLlmStatus(deps.getSettings()),
    findExistingVaultNote: (taskId) => {
      try {
        return deps.notesVault.findDistillNote(taskId)?.relPath ?? null;
      } catch {
        return null;
      }
    },
    vaultTargetForTask: (task) => vaultTargetForTask(deps.notesVault, task),
    transcribe: async (taskId) => {
      const service = deps.getService();
      if (!service || typeof service.runOfflineAsr !== 'function') {
        return { ok: false, error: '离线转写接口尚未就绪' };
      }
      return service.runOfflineAsr(taskId);
    },
    generateAiDraft: async (taskId, expectedPackId) => {
      const service = deps.getService();
      if (!service || typeof service.generateAiDraft !== 'function') {
        return { ok: false, taskId, error: 'AI 私有初稿接口尚未就绪' };
      }
      return service.generateAiDraft(
        taskId,
        expectedPackId !== undefined ? { expectedPackId } : undefined
      );
    },
    publishAiDraft: async ({
      taskId,
      expectedDraftHash,
      expectedDraftId,
      expectedPackId,
      runId,
      pipelineId
    }) => {
      const service = deps.getService();
      if (!service || typeof service.publishAiDraft !== 'function') {
        return { ok: false, taskId, error: 'Vault 写入接口尚未就绪' };
      }
      const request = {
        taskId,
        expectedDraftHash,
        expectedDraftId,
        runId,
        pipelineId,
        ...(expectedPackId !== undefined ? { expectedPackId } : {})
      };
      const result = await service.publishAiDraft(request);
      if (result.ok) deps.onVaultWritten?.();
      return result;
    },
    markDistilled: (taskId, expectedPackId, expectedDraftHash) => {
      // A cancelled task (or pack-rebound task) must never be registered as
      // completed by a late pipeline write_vault completion callback.
      const live = deps.getTask(taskId);
      if (!live) return { ok: false, error: '任务不存在，无法登记完成' };
      if (live.status === 'cancelled') {
        return { ok: false, error: '任务已取消，拒绝将迟到的流水线结果登记为完成' };
      }
      if (expectedPackId !== undefined && (live.packId ?? null) !== expectedPackId) {
        return { ok: false, error: '任务素材包绑定与流水线运行绑定不一致，已拒绝标记完成' };
      }
      return deps.markDistilled(taskId, expectedPackId, expectedDraftHash);
    },
    markPublishNeedsReview: (taskId, reason) => {
      const task = deps.getTask(taskId);
      if (!task || task.status !== 'ready_for_agent') return;
      const label = `材料已更新，待复核：${reason}`.slice(0, 200);
      if (task.progressLabel !== label) {
        deps.updateTaskProgressLabel?.(taskId, label);
      }
    },
    restoreReadyForCompletion: (taskId) => {
      const task = deps.getTask(taskId);
      if (task?.status === 'failed') deps.restoreTaskStatus?.(taskId);
    },
    restoreFailedStatus: (taskId, error) => {
      const task = deps.getTask(taskId);
      if (task?.status === 'ready_for_agent') deps.restoreTaskFailureStatus?.(taskId, error);
    },
    ...journalHooks,
    readLatestDraft: async (taskId) => {
      const service = deps.getService();
      if (!service || typeof service.readAiDraft !== 'function') return null;
      try {
        const result = await service.readAiDraft(taskId);
        return result.ok && result.requiresConfirm && result.draftHash && result.draftId
          ? { draftHash: result.draftHash, draftId: result.draftId }
          : null;
      } catch {
        return null;
      }
    }
  };
}
