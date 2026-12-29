import { beforeEach, describe, expect, it, vi } from 'vitest';

const command = vi.hoisted(() => vi.fn());
vi.mock('../../src/plugins/video-distill/commands', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/plugins/video-distill/commands')>();
  return { ...original, runCommand: command };
});

describe('yt-dlp preflight', () => {
  beforeEach(() => { vi.resetModules(); command.mockReset(); });
  it('shares in-flight checks and caches success for five minutes', async () => {
    vi.useFakeTimers();
    try {
      command.mockResolvedValue({ stdout: 'version', stderr: '' });
      const { isYtDlpMissing } = await import('../../src/plugins/video-distill/service');
      expect(await Promise.all([isYtDlpMissing(), isYtDlpMissing()])).toEqual([false, false]);
      await isYtDlpMissing();
      expect(command).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(300001);
      await isYtDlpMissing();
      expect(command).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('caches only a definite missing result for fifteen seconds', async () => {
    vi.useFakeTimers();
    try {
      const { CommandError } = await import('../../src/plugins/video-distill/commands');
      command.mockRejectedValue(new CommandError('yt-dlp', 'not_found', 'missing'));
      const { isYtDlpMissing } = await import('../../src/plugins/video-distill/service');
      expect(await isYtDlpMissing()).toBe(true);
      expect(await isYtDlpMissing()).toBe(true);
      expect(command).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(15001);
      expect(await isYtDlpMissing()).toBe(true);
      expect(command).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('rejects a missing executable before creating a task', async () => {
    const { CommandError } = await import('../../src/plugins/video-distill/commands');
    command.mockRejectedValue(new CommandError('yt-dlp', 'not_found', 'missing'));
    const { VideoDistillServiceImpl } = await import('../../src/plugins/video-distill/service');
    const createTask = vi.fn();
    const service = new VideoDistillServiceImpl();
    service.setContext({ tasks: { createTask } } as never);
    const result = await service.startWebDistill({ mode: 'download_url', url: 'https://example.com/video' });
    expect(result).toMatchObject({ ok: false, code: 'YTDLP_MISSING' });
    expect(createTask).not.toHaveBeenCalled();
  });
  it('reuses a failed empty task and its pack on consecutive retries', async () => {
    command.mockResolvedValue({ stdout: 'version', stderr: '' });
    const { VideoDistillServiceImpl } = await import('../../src/plugins/video-distill/service');
    const task = { id: 'task-1', packId: 'pack-1', kind: 'web_distill', status: 'failed', sourceUrl: 'https://example.com/video', frameCount: 0, segmentCount: 0, audioChunkCount: 0, error: 'failed' };
    const createTask = vi.fn();
    const tasks = { listTasks: () => [task], getTask: () => task, createTask, updateTask: (patch: object) => Object.assign(task, patch) };
    const service = new VideoDistillServiceImpl();
    service.setContext({ tasks, transcriber: { name: 'stub', detail: '' }, getDay: () => '2026-12-29', events: { emit: vi.fn() }, safeRun: async (_a: unknown, _b: unknown, fn: () => Promise<void>) => { try { await fn(); } catch {} }, log: vi.fn() } as never);
    for (let i = 0; i < 2; i++) {
      const result = await service.startWebDistill({ mode: 'download_url', url: task.sourceUrl });
      expect(result.task?.id).toBe('task-1');
      expect(result.task?.packId).toBe('pack-1');
      await new Promise((resolve) => setTimeout(resolve, 10));
      task.status = 'failed';
    }
    expect(createTask).not.toHaveBeenCalled();
  });

});
