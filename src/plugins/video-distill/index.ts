import type { PluginKernelContext, VideoDistillPlugin } from '../../core/contracts';
import { createVideoDistillRoutes } from './routes';
import { VideoDistillServiceImpl, type VideoDistillServiceOptions } from './service';

export { VideoDistillServiceImpl } from './service';
export type { CaptureFrameFn, VideoDistillServiceOptions } from './service';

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
    init(kernelCtx: PluginKernelContext) {
      impl.setContext(kernelCtx);
      kernelCtx.routes.registerRoute('video-distill', createVideoDistillRoutes(impl, kernelCtx));
      kernelCtx.log('plugin-init', { id: 'video-distill' });
    },
    stop() {
      impl.clearAutoCapture();
    },
    dispose() {
      return impl.dispose();
    }
  };
}
