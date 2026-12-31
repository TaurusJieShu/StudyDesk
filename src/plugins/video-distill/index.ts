import type { PluginKernelContext, VideoDistillPlugin } from '../../core/contracts';
import { createVideoDistillRoutes } from './routes';
import { VideoDistillServiceImpl, type VideoDistillServiceOptions } from './service';

export { VideoDistillServiceImpl, classifyDownloadFailure } from './service';
export type {
  CaptureFrameFn,
  DownloadFailureClassification,
  QueuePreparedResult,
  VideoDistillServiceOptions
} from './service';
export { PrepareQueueScheduler, platformKeyForSource, platformLabelForKey } from './prepareQueue';
export type {
  BackgroundWebPrepareRunResult,
  BackgroundWebPrepareRunner,
  PrepareQueueDeskResolver,
  PrepareQueueDownloadRequest,
  PrepareQueueSchedulerDeps
} from './prepareQueue';

/**
 * Frozen plugin entrypoint for `video-distill`.
 *
 * Pathways (all converge into the unified "用户区待蒸馏任务" queue):
 *   - local_video  : FFprobe duration → FFmpeg sampled frames + 16k mono WAV → local ASR
 *   - web_distill  : interval auto-capture (with dedupe) OR yt-dlp download_url → split pipeline
 *   - manual_notes : promote a manual S/A session into a ready task
 *
 * HTTP routes registered against the kernel RouteRegistry:
 *   GET /api/tasks, POST /api/tasks/{local-video,web-distill,promote},
 *   PATCH /api/tasks/:id, DELETE /api/tasks/:id
 */
export function createVideoDistillPlugin(
  options: VideoDistillServiceOptions = {}
): VideoDistillPlugin {
  const impl = new VideoDistillServiceImpl(options);
  let kernelCtx: PluginKernelContext | null = null;

  return {
    manifest: {
      id: 'video-distill',
      name: '视频蒸馏与本地拆分',
      version: '0.4.0',
      description: '支持本地视频 FFmpeg 拆分、Web 自动截图与可选视频/音频下载，汇入待蒸馏任务队列',
      optional: true,
      capabilities: [
        'local-video-split',
        'web-auto-capture',
        'url-download-distill',
        'distill-tasks'
      ]
    },
    service: impl,
    init(context: PluginKernelContext) {
      kernelCtx = context;
      impl.setContext(context);
      context.routes.registerRoute('video-distill', createVideoDistillRoutes(impl, context));
      context.log('plugin-init', { id: 'video-distill' });
    },
    start() {
      // Item 301: re-label orphaned `preparing` tasks that outlived the last
      // process so the queue can show「已暂停」/continue instead of a fake run.
      try {
        impl.recoverInterruptedTasksOnStartup();
      } catch (error) {
        kernelCtx?.log('video-distill-startup-recover-error', {
          message: error instanceof Error ? error.message : String(error)
        });
      }
    },
    stop() {
      impl.clearAutoCapture();
      kernelCtx?.events.emit('tasks:changed', {});
    },
    dispose() {
      return impl.dispose();
    }
  };
}
