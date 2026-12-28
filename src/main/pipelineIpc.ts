import type { IpcMain } from 'electron';
import type { DistillPipelineService } from '../plugins/video-distill/pipelineService';
import { IPC } from '../shared/ipc';

function rawId(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as { id?: unknown; runId?: unknown };
    if (typeof record.id === 'string') return record.id.trim();
    if (typeof record.runId === 'string') return record.runId.trim();
  }
  return '';
}

export function registerPipelineIpc(
  ipcMain: Pick<IpcMain, 'handle'>,
  service: DistillPipelineService,
  options: {
    isQuitting: () => boolean;
    log?: (event: string, detail?: Record<string, unknown>) => void;
  }
): void {
  ipcMain.handle(IPC.PipelineList, () => service.getCatalogSnapshot());
  ipcMain.handle(IPC.PipelineSave, (_event, raw: unknown) => {
    if (options.isQuitting()) return { ok: false, error: '应用正在退出，设置未写入' };
    try {
      return service.savePipeline(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-save-error', { message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle(IPC.PipelineDelete, (_event, raw: unknown) => {
    if (options.isQuitting()) return { ok: false, error: '应用正在退出，暂不接受修改' };
    try {
      return service.deletePipeline(rawId(raw));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-delete-error', { message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle(IPC.PipelineSelect, (_event, raw: unknown) => {
    try {
      return service.selectPipeline(rawId(raw));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-select-error', { message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle(IPC.PipelineValidate, (_event, raw: unknown) => {
    try {
      return service.validatePipeline(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-validate-error', { message });
      return { ok: false, issues: [{ code: 'invalid_steps', message }] };
    }
  });
  ipcMain.handle(IPC.PipelineRun, async (_event, raw: unknown) => {
    if (options.isQuitting()) return { ok: false, error: '应用正在退出，暂不接受新任务' };
    try {
      return await service.startRun(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-run-error', { message });
      return { ok: false, error: message };
    }
  });
  ipcMain.handle(IPC.PipelineRetry, async (_event, raw: unknown) => {
    if (options.isQuitting()) return { ok: false, error: '应用正在退出，暂不接受流水线重试' };
    try {
      return await service.retryRun(rawId(raw));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log?.('pipeline-ipc-retry-error', { message });
      return { ok: false, error: message };
    }
  });
}
