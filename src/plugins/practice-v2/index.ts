import type { PluginKernelContext } from '../../core/contracts';
import { PracticeService } from '../practice/service';
import { PracticeV2Service, type PracticeV2ServiceOptions } from './serviceV2';
import type { PdfPrinterV2 } from './exportV2';
import {
  registerPracticeV2Ipc,
  type PracticeV2IpcInvoker,
  type PracticeV2SenderCheck
} from './ipcV2';

export type { PracticeV2ServiceOptions } from './serviceV2';
export { PracticeV2Service, type PracticeV2ServiceOptions as PracticeV2Options } from './serviceV2';
export { PracticeV2AssetStore, PRACTICE_V2_ASSET_LIMITS } from './assetsV2';
export {
  PracticeV2Exporter,
  PRACTICE_V2_EXPORT_LIMITS,
  escapeHtmlV2,
  escapeMarkdownTextV2,
  validateExportIdV2,
  validateExportSheetSourceInput
} from './exportV2';
export type { PdfPrinterV2, PreparedExportSheetV2 } from './exportV2';
export { resolveEvidenceV2FromSources, sanitizeHttpUrl, validateVaultNotePath } from './evidenceV2';
export { initPracticeV2Schema } from './storeV2';
export { registerPracticeV2Ipc } from './ipcV2';
export { PracticeV2ErrorCode } from '../../shared/practiceV2';

export interface PracticeV2ExtensionOptions {
  pdfPrinter?: PdfPrinterV2 | null;
  log?: (type: string, data?: object) => void;
}

export interface PracticeV2Extension {
  readonly service: PracticeV2Service;
  readonly baseService: PracticeService;
  init(ctx: PluginKernelContext): void;
  dispose(): void;
}

/**
 * Practice V2 is an internal extension of the existing `practice` plugin. It
 * never registers an eighth plugin and does not mount HTTP routes.
 */
export function createPracticeV2Extension(
  options: PracticeV2ExtensionOptions = {}
): PracticeV2Extension {
  const baseService = new PracticeService();
  let service: PracticeV2Service | null = null;
  return {
    get service(): PracticeV2Service {
      if (!service) throw new Error('Practice V2 extension is not initialized');
      return service;
    },
    baseService,
    init(ctx: PluginKernelContext) {
      baseService.configure({
        dbPath: ctx.store.dbPath,
        userDataDir: ctx.userDataDir,
        log: (type, data) => ctx.log(`practice:${type}`, data)
      });
      try {
        const resolved: PracticeV2ServiceOptions = {
          dbPath: ctx.store.dbPath,
          userDataDir: ctx.userDataDir,
          baseService,
          pdfPrinter: options.pdfPrinter ?? null,
          log: (type, data) => {
            options.log?.(type, data);
            ctx.log(`practice-v2:${type}`, data);
          }
        };
        service = new PracticeV2Service(resolved);
      } catch (error) {
        ctx.log('practice-v2:degraded', {
          reason: error instanceof Error ? error.message : String(error)
        });
        throw error;
      }
      ctx.log('practice-v2-ready', { dbPath: ctx.store.dbPath });
    },
    dispose() {
      service?.close();
      service = null;
      baseService.close();
    }
  };
}

export function registerPracticeV2ExtensionIpc(
  ipcMain: PracticeV2IpcInvoker,
  extension: PracticeV2Extension,
  isTrustedSender: PracticeV2SenderCheck
): () => void {
  return registerPracticeV2Ipc(ipcMain, extension.service, { isTrustedSender });
}
