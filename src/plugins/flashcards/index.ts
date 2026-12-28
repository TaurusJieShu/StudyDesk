import type { PluginKernelContext, StudyDeskPlugin } from '../../core/contracts';
import { createFlashcardsRoutes } from './routes';
import { FlashcardsService } from './service';

export type { FlashcardsServiceOptions } from './service';
export {
  ANKI_TSV_HEADER_LINES,
  buildAnkiDeckTag,
  buildAnkiTags,
  escapeTsvField,
  FlashcardsService,
  formatAnchorTag
} from './service';
export { FlashcardsStore, type FlashcardsSyncOperations } from './store';
export {
  contentHashForCard,
  deriveDeckFromPath,
  extractAnchorSeconds,
  extractFlashcardTags,
  findColonSeparator,
  normalizeDeck,
  normalizeFront,
  normalizeSourceRelPath,
  parseFlashcardsFromFile,
  parseFlashcardsFromMarkdown,
  stableCardId,
  stripFlashcardTags,
  type FlashcardTagMatch,
  type ParseFlashcardsOptions
} from './parser';
export {
  AGAIN_STEP_MINUTES,
  clampDifficulty,
  clampStability,
  DAY_MS,
  DEFAULT_DESIRED_RETENTION,
  forgetStability,
  forgettingCurve,
  formatInterval,
  FSRS_45_WEIGHTS,
  FSRS_DECAY,
  FSRS_FACTOR,
  HARD_STEP_MINUTES,
  HOUR_MS,
  initialDifficulty,
  initialFsrsState,
  initialStability,
  intervalDaysForStability,
  isMasteredCard,
  MAX_DIFFICULTY,
  MAX_STABILITY_DAYS,
  MIN_DIFFICULTY,
  MIN_STABILITY_DAYS,
  MINUTE_MS,
  previewIntervals,
  reviewIntervalDays,
  scheduleCard,
  successStability,
  updatedDifficulty,
  type FsrsOptions,
  type FsrsScheduleResult
} from './fsrs';
export * from '../../shared/flashcards';
export { createFlashcardsRoutes } from './routes';
export {
  FLASHCARDS_IPC_CHANNELS,
  registerFlashcardsIpc,
  type FlashcardsIpcMain,
  type FlashcardsSyncIpcInput
} from './ipc';

export interface FlashcardsPlugin extends StudyDeskPlugin {
  readonly service: FlashcardsService;
}

/**
 * Microkernel plugin: Obsidian Spaced-Repetition native flashcards parsed from
 * the Vault (read-only), FSRS-4.5 scheduling in the shared sidecar SQLite WAL,
 * append-only review audit, HTTP routes, IPC handlers and Anki TSV export.
 */
export function createFlashcardsPlugin(): FlashcardsPlugin {
  const service = new FlashcardsService();

  return {
    manifest: {
      id: 'flashcards',
      name: '闪卡与 FSRS 复习',
      version: '0.1.0',
      description:
        'Obsidian Spaced-Repetition 原生闪卡解析、FSRS-4.5 间隔复习、append-only 复习日志与 Anki TSV 导出',
      optional: true,
      capabilities: [
        'vault-flashcards',
        'obsidian-spaced-repetition',
        'fsrs-4.5',
        'spaced-repetition',
        'anki-tsv-export',
        'http-routes',
        'ipc'
      ]
    },
    service,
    init(kernelCtx: PluginKernelContext) {
      service.configure({
        dbPath: kernelCtx.store.dbPath,
        userDataDir: kernelCtx.userDataDir,
        log: (type, data) => kernelCtx.log(`flashcards:${type}`, data)
      });
      if (kernelCtx.routes && typeof kernelCtx.routes.registerRoute === 'function') {
        kernelCtx.routes.registerRoute(
          'flashcards',
          createFlashcardsRoutes(service, () => kernelCtx.vaultRoot)
        );
      }
      kernelCtx.log('flashcards-plugin-ready', {
        dbPath: kernelCtx.store.dbPath,
        routes: '/api/flashcards/*'
      });
    },
    dispose() {
      service.close();
    }
  };
}
