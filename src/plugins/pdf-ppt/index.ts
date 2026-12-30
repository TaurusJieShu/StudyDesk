import type { StudyDeskPlugin } from '../../core/contracts';
import type {
  DocumentActionResult,
  DocumentExcerpt,
  DocumentPageRender,
  DocumentRecord,
  ExcerptActionResult,
  ImportDocumentInput,
  PdfPptApi,
  PickDocumentResult,
  PromoteExcerptToPracticeV3Result,
  SaveDocumentExcerptInput
} from '../../shared/pdfPpt';
import { createPdfPptRoutes } from './routes';
import { PdfPptService } from './service';

export { PdfPptService } from './service';
export type { PdfPptApi } from '../../shared/pdfPpt';

export interface PdfPptPlugin extends StudyDeskPlugin {
  readonly service: PdfPptService;
}

export const PDF_PPT_IPC_CHANNELS = {
  pick: 'pdf:pick',
  importDocument: 'pdf:import',
  listDocuments: 'pdf:list',
  deleteDocument: 'pdf:delete',
  renderPage: 'pdf:render-page',
  saveExcerpt: 'pdf:save-excerpt',
  listExcerpts: 'pdf:list-excerpts',
  deleteExcerpt: 'pdf:delete-excerpt',
  promoteToDistillTask: 'pdf:promote-task',
  promoteExcerptToPracticeV3: 'pdf:promote-excerpt-v3'
} as const;

/**
 * Cut-2 plugin: local PDF / PPT reading, page rendering, normalized 0..1 bbox
 * excerpts (private store only, never the vault) and one-click promotion into
 * the unified pending-distill task queue.
 */
export function createPdfPptPlugin(): PdfPptPlugin {
  const service = new PdfPptService();

  return {
    manifest: {
      id: 'pdf-ppt',
      name: 'PDF / PPT 阅读与摘录',
      version: '0.4.0',
      description:
        '本机 PDF / PPT 页面渲染、文本提取、归一化 bbox 框选摘录与页码文本锚点，一键汇入待蒸馏任务队列',
      optional: true,
      capabilities: [
        'pdf-reader',
        'ppt-reader',
        'page-bbox-anchor',
        'page-text-extract',
        'distill-tasks'
      ]
    },
    service,
    init(ctx) {
      service.setContext(ctx);
      ctx.routes.registerRoute('pdf-ppt', createPdfPptRoutes(service, ctx));
      ctx.log('plugin-init', { id: 'pdf-ppt' });
    },
    dispose() {
      return service.dispose();
    }
  };
}

export interface IpcMainHandleLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

export type PickDocumentDialogFn = () => Promise<PickDocumentResult>;

/**
 * P1-4: per-window render queue scope. Every Electron window (`win:<id>`) gets
 * its own queue so page flips in one window never supersede another's; HTTP
 * route callers fall back to `'http'` inside `PdfPptService.renderPage`.
 */
export function pdfRenderScopeFromEvent(event: unknown): string {
  const sender =
    event && typeof event === 'object' ? (event as { sender?: unknown }).sender : undefined;
  const id = sender && typeof sender === 'object' ? (sender as { id?: unknown }).id : undefined;
  if (typeof id === 'number' && Number.isFinite(id)) return `win:${id}`;
  if (typeof id === 'string' && id.trim()) return `win:${id.trim()}`;
  return 'win:unknown';
}

function renderPageWithScope(
  service: PdfPptApi,
  docId: string,
  page: number,
  scope: string
): Promise<DocumentPageRender> {
  const scoped = service as PdfPptApi & {
    renderPage(
      docId: string,
      page: number,
      options?: { scope?: string }
    ): Promise<DocumentPageRender>;
  };
  return scoped.renderPage(docId, page, { scope });
}

/**
 * One-line Electron main-process wiring for the `window.studydesk.pdf` API
 * exposed by `src/preload/app.ts`:
 *
 *   registerPdfPptIpc(ipcMain, pdfPlugin.service, async () => {
 *     const result = await dialog.showOpenDialog({ ... });
 *     return { canceled: result.canceled, filePath, fileName };
 *   });
 */
export function registerPdfPptIpc(
  ipcMain: IpcMainHandleLike,
  service: PdfPptApi,
  pickDialogFn?: PickDocumentDialogFn
): void {
  if (pickDialogFn && service instanceof PdfPptService) {
    service.setPickHandler(pickDialogFn);
  }
  ipcMain.handle(PDF_PPT_IPC_CHANNELS.pick, async (): Promise<PickDocumentResult> => {
    if (pickDialogFn) return pickDialogFn();
    return service.pickDocument();
  });
  ipcMain.handle(
    PDF_PPT_IPC_CHANNELS.importDocument,
    (_event, input): Promise<DocumentActionResult> =>
      service.importDocument((input ?? {}) as ImportDocumentInput)
  );
  ipcMain.handle(PDF_PPT_IPC_CHANNELS.listDocuments, (): Promise<DocumentRecord[]> =>
    service.listDocuments()
  );
  ipcMain.handle(
    PDF_PPT_IPC_CHANNELS.deleteDocument,
    (_event, docId): Promise<{ ok: boolean; error?: string }> =>
      service.deleteDocument(typeof docId === 'string' ? docId : '')
  );
  ipcMain.handle(PDF_PPT_IPC_CHANNELS.renderPage, (event, payload): Promise<DocumentPageRender> => {
    const record =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const docId = typeof record.docId === 'string' ? record.docId : '';
    const page = typeof record.page === 'number' ? record.page : Number(record.page);
    const scope = pdfRenderScopeFromEvent(event);
    return renderPageWithScope(service, docId, page, scope);
  });
  ipcMain.handle(PDF_PPT_IPC_CHANNELS.saveExcerpt, (_event, input): Promise<ExcerptActionResult> =>
    service.saveExcerpt((input ?? {}) as SaveDocumentExcerptInput)
  );
  ipcMain.handle(PDF_PPT_IPC_CHANNELS.listExcerpts, (_event, docId): Promise<DocumentExcerpt[]> =>
    service.listExcerpts(typeof docId === 'string' && docId.trim() ? docId : undefined)
  );
  ipcMain.handle(
    PDF_PPT_IPC_CHANNELS.deleteExcerpt,
    (_event, excerptId): Promise<{ ok: boolean; error?: string }> =>
      service.deleteExcerpt(typeof excerptId === 'string' ? excerptId : '')
  );
  ipcMain.handle(
    PDF_PPT_IPC_CHANNELS.promoteToDistillTask,
    (_event, docId): Promise<{ ok: boolean; taskId?: string; error?: string }> =>
      service.promoteToDistillTask(typeof docId === 'string' ? docId : '')
  );
  ipcMain.handle(
    PDF_PPT_IPC_CHANNELS.promoteExcerptToPracticeV3,
    (_event, excerptId): Promise<PromoteExcerptToPracticeV3Result> =>
      service.promoteExcerptToPracticeV3(typeof excerptId === 'string' ? excerptId : '')
  );
}
