import type { PluginKernelContext, StudyDeskPlugin } from '../../core/contracts';
import { createPracticeRoutes } from './routes';
import { PracticeService } from './service';
import { PracticeV2Service, type PdfPrinterV2 } from '../practice-v2/index';

export type { PracticeServiceOptions } from './service';
export { PracticeService, RECENT_ATTEMPT_WINDOW_DAYS, RECENT_CORRECT_WINDOW_DAYS } from './service';
export {
  buildImageUrl,
  PracticeStore,
  type QuestionContentUpdate,
  type QuestionRevisionRecord,
  type QuestionScheduleUpdate,
  type QuestionSchedulingMeta,
  type PracticeSyncReadCtx,
  type PracticeSyncWriteCtx,
  type StoredQuestion
} from './store';
export {
  computeHesitant,
  compressIntervalForExam,
  CONFIDENT_INTERVALS,
  daysUntilExam,
  DAY_MS,
  DEFAULT_EASE_FACTOR,
  DEFAULT_HESITATE_THRESHOLD_SECONDS,
  DEFAULT_RECENT_CORRECT_WINDOW_DAYS,
  determineReviewBucket,
  emptySchedulingState,
  EXAM_WINDOW_DAYS,
  examUrgency,
  HESITANT_BOX_CAP,
  INTENSITY_COUNTS,
  MASTERED_BOX,
  MAX_BOX,
  MIN_EASE_FACTOR,
  normalizeHesitateThreshold,
  parseExamDate,
  replayScheduleFromAttempts,
  resolvePaperCount,
  selectQuestionsForPaper,
  updateScheduleAfterAttempt,
  type HesitationInput,
  type PaperCandidate,
  type ReplayAttempt,
  type ReplayOutcome,
  type ReviewBucketState,
  type ScheduleOptions,
  type SchedulingOutcome,
  type SchedulingState,
  type SelectQuestionsOptions,
  type TimeInput
} from './scheduler';
export { intensityLabel, renderPaperMarkdown, safePaperFileName } from './markdown';
export { createPracticeRoutes } from './routes';
export {
  createPracticeV2Extension,
  registerPracticeV2ExtensionIpc,
  PracticeV2AssetStore,
  PracticeV2Service,
  initPracticeV2Schema,
  registerPracticeV2Ipc,
  escapeHtmlV2,
  escapeMarkdownTextV2,
  resolveEvidenceV2FromSources,
  sanitizeHttpUrl,
  validateVaultNotePath,
  PRACTICE_V2_ASSET_LIMITS,
  PRACTICE_V2_EXPORT_LIMITS,
  PracticeV2ErrorCode
} from '../practice-v2/index';
export type { PracticeV2Extension, PracticeV2ExtensionOptions } from '../practice-v2/index';
export { PRACTICE_IPC_CHANNELS, registerPracticeIpc, type PracticeIpcMain } from './ipc';

export interface PracticePlugin extends StudyDeskPlugin {
  readonly service: PracticeService;
  readonly v2: PracticeV2Service;
  readonly v2UnavailableReason: string | null;
}

/**
 * Cut-3 plugin: wrong-question evidence chain, frozen paper snapshots,
 * append-only attempt/correction audit, unified spaced review and Markdown
 * drill-sheet export. Reuses the main `studydesk.db` (SQLite WAL).
 */
export interface PracticePluginOptions {
  /** Optional main-process print adapter for V2 export. */
  pdfPrinter?: PdfPrinterV2 | null;
}

export function createPracticePlugin(options: PracticePluginOptions = {}): PracticePlugin {
  const service = new PracticeService();
  let v2: PracticeV2Service | null = null;
  let v2Error: string | null = null;

  return {
    manifest: {
      id: 'practice',
      name: '错题整理与复练',
      version: '0.4.0',
      description: '错题证据链、冻结组卷、按次作答审计、append-only 判分纠正与统一间隔复习调度',
      optional: true,
      capabilities: [
        'wrong-questions',
        'spaced-review',
        'attempt-evidence',
        'frozen-papers',
        'markdown-export',
        'http-routes',
        'ipc'
      ]
    },
    service,
    get v2(): PracticeV2Service {
      if (!v2) throw new Error('practice V2 extension is not initialized');
      return v2;
    },
    get v2UnavailableReason(): string | null {
      return v2 ? v2.degraded().reason : v2Error;
    },
    init(kernelCtx: PluginKernelContext) {
      service.configure({
        dbPath: kernelCtx.store.dbPath,
        userDataDir: kernelCtx.userDataDir,
        log: (type, data) => kernelCtx.log(`practice:${type}`, data)
      });
      try {
        v2 = new PracticeV2Service({
          dbPath: kernelCtx.store.dbPath,
          userDataDir: kernelCtx.userDataDir,
          baseService: service,
          pdfPrinter: options.pdfPrinter ?? null,
          log: (type, data) => kernelCtx.log(`practice-v2:${type}`, data)
        });
      } catch (error) {
        v2Error = error instanceof Error ? error.message : 'Practice V2 initialization failed';
        kernelCtx.log('practice-v2:degraded', { reason: v2Error });
      }
      if (kernelCtx.routes && typeof kernelCtx.routes.registerRoute === 'function') {
        kernelCtx.routes.registerRoute(
          'practice',
          createPracticeRoutes(service, (type, data) => kernelCtx.log(`practice:${type}`, data))
        );
      }
      kernelCtx.log('practice-plugin-ready', {
        dbPath: kernelCtx.store.dbPath,
        routes: '/api/practice/*',
        practiceV2Ready: v2 !== null && v2.health().ready
      });
    },
    dispose() {
      v2?.close();
      v2 = null;
      service.close();
    }
  };
}
